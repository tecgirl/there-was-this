// Sends pages to the article thread. The thread has its own memory ceiling and time limit, so one
// enormous or broken page can't take the site down. It closes itself when there is nothing to do.
import { Worker } from 'node:worker_threads';

const TIMEOUT_MS = 20_000;
const IDLE_MS = 5_000;
const RENEW_AFTER = 10; // a fresh thread every few pages hands their memory back
let worker = null;
let idle = null;
let nextId = 1;
let done = 0;
let current = null;
const waiting = [];

function stop(reason) {
  const w = worker;
  const job = current;
  worker = null;
  current = null;
  clearTimeout(idle);
  if (w) { w.removeAllListeners(); w.on('error', () => {}); w.terminate(); }
  if (job) { clearTimeout(job.timer); job.reject(new Error(reason)); }
}

function start() {
  const w = new Worker(new URL('./article-worker.js', import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 16 } });
  const failed = (reason) => { if (worker === w) { stop(reason); pump(); } };
  w.on('message', ({ id, out, error }) => {
    if (worker !== w || !current || current.id !== id) return;
    const job = current;
    current = null;
    clearTimeout(job.timer);
    if (error) job.reject(new Error(error)); else job.resolve(out);
    pump();
  });
  w.on('error', (e) => failed(`Could not read the article (${e.message})`));
  w.on('exit', () => failed('Could not read the article'));
  w.unref();
  return w;
}

function pump() {
  if (current) return;
  clearTimeout(idle);
  if (!waiting.length) {
    if (worker) { idle = setTimeout(() => stop('idle'), IDLE_MS); idle.unref(); }
    return;
  }
  if (worker && done >= RENEW_AFTER) stop('renew');
  current = waiting.shift();
  if (!worker) { worker = start(); done = 0; }
  done++;
  current.timer = setTimeout(() => { stop('The article took too long to read'); pump(); }, TIMEOUT_MS);
  worker.postMessage({ id: current.id, html: current.html, url: current.url });
}

// urgent: someone is waiting for this article in the reader, so it goes ahead of background work.
export function parseInThread(html, url, { urgent = false } = {}) {
  return new Promise((resolve, reject) => {
    const job = { id: nextId++, html, url, resolve, reject };
    if (urgent) waiting.unshift(job); else waiting.push(job);
    pump();
  });
}
