// Runs on its own thread: turning a web page into a clean article is heavy work, and doing it here
// keeps the site answering while it happens.
import { parentPort } from 'node:worker_threads';
import { parseArticle } from './items.js';

parentPort.on('message', ({ id, html, url }) => {
  let out = null;
  let error = null;
  try { out = parseArticle(html, url); } catch (e) { error = String(e?.message || e); }
  parentPort.postMessage({ id, out, error });
});
