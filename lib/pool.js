// banjo-nx-installer: jobs on several workers (Pyodide, DXC and uam are single threaded: one instance per worker).
// workers: objects with post(message, transfer) and onMessage(callback), over Web Workers (the page) or
// worker_threads (the Node tests). A worker answers { id, ... } to { id, ... } (glsl_worker.js, uam_worker.js).
// tekken6-nx-installer (2026-12-01): a worker that dies (an uncaught error: on a computer short of memory a GLSL worker,
// about 0.5 GB with Pyodide and DXC, can be stopped by the browser mid-job, "Uncaught #<ExitStatus>") no longer stops
// the build. Workers that can report it (onError) are dropped and their jobs go to the others; with none left, one new
// worker is started (spawn), so a weak computer ends with fewer workers, more slowly, instead of failing. A job that
// was running on 3 workers that died is answered { error } (the build counts it as a failed shader). Jobs that transfer their
// buffers (the packing workers) cannot be sent again: those pools are built without spawn and only fail as before.
// options: { spawn() -> Promise<worker> (a new one, started and ready), onLost(message) (for the log) }.
export function workerPool(workers, { spawn, onLost } = {}) {
  const pending = new Map();  // id -> { resolve, message, transfer, worker, crashes }
  const live = [];            // { w, load }
  let nextId = 0, sent = 0;
  let spawning = null;
  const MAX_CRASHES = 3;

  const send = (job, id) => {
    let best = null;
    for (const x of live) if (!best || x.load < best.load) best = x;
    if (!best) { queue.push(id); refill(); return; }
    best.load++;
    job.worker = best;
    job.order = sent++;
    best.w.post({ ...job.message, id }, job.transfer);
  };
  const queue = [];
  const refill = () => {
    if (spawning || live.length || !spawn) {
      if (!spawn && !live.length) {
        for (const id of queue.splice(0)) answer(id, { id, error: 'no worker left' });
      }
      return;
    }
    spawning = spawn().then((w) => { spawning = null; add(w); for (const id of queue.splice(0)) send(pending.get(id), id); },
      (e) => {
        spawning = null;
        for (const id of queue.splice(0)) answer(id, { id, error: `a worker could not start: ${e.message || e}` });
      });
  };
  const answer = (id, reply) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    job.resolve(reply);
  };
  const lost = (x, why) => {
    const i = live.indexOf(x);
    if (i < 0) return;
    live.splice(i, 1);
    try { x.w.terminate?.(); } catch { /* already gone */ }
    onLost?.(`a worker stopped (${why}); ${live.length} left`);
    // A worker runs its jobs in the order they were sent: only the oldest was running when it died, and only that
    // one counts the death. The others were waiting and are sent again as they are.
    const mine = [...pending].filter(([, job]) => job.worker === x).sort((a, b) => a[1].order - b[1].order);
    mine.forEach(([id, job], k) => {
      job.worker = null;
      if (k === 0 && ++job.crashes >= MAX_CRASHES) answer(id, { id, error: `stopped ${MAX_CRASHES} workers (${why})` });
      else send(job, id);
    });
  };
  const add = (w) => {
    const x = { w, load: 0 };
    live.push(x);
    w.onMessage((reply) => {
      if (reply.id === undefined) return;  // the worker's "ready"
      x.load--;
      answer(reply.id, reply);
    });
    w.onError?.((why) => lost(x, why));
  };
  workers.forEach(add);

  return {
    get size() { return live.length; },
    run(message, transfer = []) {
      const id = nextId++;
      return new Promise((resolve) => {
        const job = { resolve, message, transfer, worker: null, crashes: 0 };
        pending.set(id, job);
        send(job, id);
      });
    },
  };
}

// uam_worker.js's jobs: compile(stage, text) -> { dksh } or { error }
export const uamCompile = (pool) => (stage, text) => pool.run({ stage, text })
  .then((r) => (r.error !== undefined ? { error: r.error } : { dksh: r.dksh }));

// glsl_worker.js's jobs: glsl(name, hlsl) -> UTF-8 GLSL, or throws
export const glslMaker = (pool) => (name, hlsl) => pool.run({ name, hlsl }).then((r) => {
  if (r.error !== undefined) throw new Error(r.error);
  return r.glsl;
});
