// renut_nx_ultimate_installer: makes the package off the page's thread (lib/install.js) and streams the zip to the
// download service worker (sw.js). From rr6-nx-installer's and kameo-nx-installer's worker.js (bejeweled3-nx-installer's,
// nfsmw-nx-installer's download stream, GPL-3.0).
import createRenutHlslModule from './wasm/renut_hlsl.mjs';
import createLzxModule from './wasm/lzx.mjs';
import createXexpModule from './wasm/xexp.mjs';
import { buildPackage } from './lib/install.js';
import { CODECS } from './lib/lz4b.js';
import { glslMaker, uamCompile, workerPool } from './lib/pool.js';

const quiet = () => ({ print: () => {}, printErr: () => {} });

async function fetchBytes(url) {
  // no-cache (blur-nx-installer, 2026-11-19): the browser asks the server whether its copy is still current (an
  // unchanged NRO still comes from its cache), so an old copy (GitHub Pages allows 10 minutes) never meets a newer
  // manifest
  const response = await fetch(url, { cache: 'no-cache' });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function sha256(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

// A release file, checked against the SHA-256 the manifest gives for it.
async function fetchRelease(name, hash) {
  const bytes = await fetchBytes(`./release/${name}`);
  const got = await sha256(bytes);
  if (hash && got !== hash) throw new Error(`release/${name} is not the one the manifest names (${got})`);
  return bytes;
}

// Sends every write as one chunk, and only when the download has asked for more ("pull").
function portSink(port) {
  let credits = 0, cancelled = false, waiting = null;
  port.onmessage = ({ data }) => {
    if (data.type === 'pull') credits++;
    else if (data.type === 'cancel') cancelled = true;
    if (waiting) { const wake = waiting; waiting = null; wake(); }
  };
  return {
    async write(bytes) {
      while (!credits) {
        if (cancelled) throw new Error('the download was cancelled');
        await new Promise((resolve) => (waiting = resolve));
      }
      if (cancelled) throw new Error('the download was cancelled');
      credits--;
      const copy = bytes.slice();
      port.postMessage({ type: 'chunk', buffer: copy.buffer }, [copy.buffer]);
    },
    async close() { port.postMessage({ type: 'end' }); },
    fail(message) { port.postMessage({ type: 'error', message }); },
  };
}

// The game's files: { path (in the game folder), size, read(offset, length) } from the page's Files, or for
// test/browser.html from the test server (HTTP range requests). A file inside a disc image has the image as its file
// and its offset there (lib/xiso.js).
function gameFiles(entries) {
  return entries.map((e) => ({
    path: e.path,
    size: e.size,
    read: e.file
      ? async (offset, length) => {
          const at = (e.offset || 0) + offset;
          return new Uint8Array(await e.file.slice(at, at + length).arrayBuffer());
        }
      : async (offset, length) => {
          const r = await fetch(e.url, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
          if (!r.ok) throw new Error(`${e.url}: HTTP ${r.status}`);
          return new Uint8Array(await r.arrayBuffer());
        },
  }));
}

// One Web Worker of a script, started and ready, as lib/pool.js takes it. 2026-12-01: an uncaught error in it after it
// is ready goes to onError (lib/pool.js drops the worker and moves its jobs) instead of ending the whole build.
function startWorker(script) {
  return new Promise((resolve, reject) => {
    const w = new Worker(script, { type: 'module' });
    let ready = false, onError = null;
    w.addEventListener('error', (e) => {
      e.preventDefault();
      const why = e.message || 'uncaught error';
      if (!ready) { w.terminate(); reject(new Error(`${script}: ${why}`)); } else onError?.(why);
    });
    w.addEventListener('message', ({ data }) => {
      if (!data.ready) return;
      ready = true;
      resolve({ w, version: data.version, zxcVersion: data.zxcVersion, post: (m, t) => w.postMessage(m, t),
                onMessage: (cb) => w.addEventListener('message', ({ data: d }) => cb(d)),
                onError: (cb) => { onError = cb; }, terminate: () => w.terminate() });
    }, { once: true });
  });
}

// count workers of a script. 2026-12-01: those that fail to start (short of memory) are left out; it fails only when
// none starts.
async function startWorkers(script, count) {
  const started = await Promise.allSettled(Array.from({ length: count }, () => startWorker(script)));
  const workers = started.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  if (!workers.length) throw started[0].reason;
  return workers;
}

// One kind of worker as lib/install.js takes it: { run, version, stop() }. resilient: the jobs can be sent again (no
// transferred buffers), so a worker that dies is replaced as lib/pool.js says.
async function tool(script, count, wrap, resilient = false) {
  const workers = await startWorkers(script, count);
  const all = [...workers];
  const spawn = resilient ? () => startWorker(script).then((w) => { all.push(w); return w; }) : undefined;
  const onLost = (m) => console.warn(`${script}: ${m}`);
  return { run: wrap(workerPool(workers, { spawn, onLost })), version: workers[0].version,
           zxcVersion: workers[0].zxcVersion, stop: () => all.forEach((x) => x.w.terminate()) };
}

self.onmessage = async ({ data }) => {
  const sink = portSink(data.port);
  try {
    const [game, manifest] = (await Promise.all([fetchBytes('./game.json'), fetchBytes('./release/manifest.json')]))
      .map((b) => JSON.parse(new TextDecoder().decode(b)));
    const cores = Math.max(1, Math.min(16, (navigator.hardwareConcurrency || 4) - 1));
    // A GLSL worker (Pyodide, numpy, DXC) holds about 0.5 GB. 2026-12-01: one per 2 GB of the device's memory, at
    // most 4 (navigator.deviceMemory, in GB, Chromium only; 4 GB assumed elsewhere). One per GB, at most 8, took about
    // 4 GB on an 8 GB computer, and with the browser and the system around it some computers ran out ("Uncaught
    // #<ExitStatus>" from glsl_worker.js). uam and LZ4 workers are small: one per core.
    const glslThreads = Math.max(1, Math.min(cores, 4, Math.floor((navigator.deviceMemory || 4) / 2)));
    const tools = {
      cores,
      glslThreads,
      translator: game.shaders ? await createRenutHlslModule(quiet()) : null,
      lzx: game.shaders ? await createLzxModule(quiet()) : null,
      xexp: game.shaders && game.update ? await createXexpModule(quiet()) : null,  // the title update's patch
      startGlsl: (n) => tool('./glsl_worker.js', n, glslMaker, true),
      startUam: (n) => tool('./uam_worker.js', n, uamCompile, true),
      // 2026-11-23: LZ4 and ZXC (pack_worker.js, lib/lz4b.js CODECS), and the re-encodes' decoders (lib/media.js)
      startPack: (n) => tool('./pack_worker.js', n, (pool) => (bytes, codec) =>
        pool.run({ bytes, codec, level: CODECS[codec].level, block: CODECS[codec].block }, [bytes.buffer]).then((r) => r.bytes)),
      loadWmv3: async () => (await import('./wasm/wmv3.mjs')).default(quiet()),
      loadXma: async () => (await import('./wasm/xma.mjs')).default(quiet()),
    };
    const report = await buildPackage({
      game, manifest, files: gameFiles(data.entries), dlc: gameFiles(data.dlc || []), update: gameFiles(data.update || []),
      fetchRelease, tools, sink,
      compile: data.compile !== false,
      options: data.options || {},
      events: {
        log: (text) => postMessage({ type: 'log', text }),
        progress: (fraction) => postMessage({ type: 'progress', fraction }),
        start: (estimate) => postMessage({ type: 'start', estimate }),
      },
    });
    postMessage({ type: 'done', seconds: report.seconds, size: report.size });
  } catch (error) {
    const message = error.message || String(error);
    sink.fail(message);
    postMessage({ type: 'error', message });
  }
};
