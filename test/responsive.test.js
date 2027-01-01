// Background article work must not stop the site from answering (hosts mark a silent app unhealthy).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseInThread } from '../lib/article-thread.js';

const page = (n) => `<html><head><title>T</title><style>.a{color:red}</style></head><body><nav>${'<div><ul><li><a href="/a">link</a></li></ul></div>'.repeat(n)}</nav>
<article><h1>T</h1>${'<p>Some words, in a paragraph, that go on for a while to look real enough to keep.</p>'.repeat(40)}</article></body></html>`;

test('a heavy page is read without freezing the main thread', async () => {
  let worst = 0;
  let last = performance.now();
  const iv = setInterval(() => { const n = performance.now(); worst = Math.max(worst, n - last); last = n; }, 5);
  const out = await parseInThread(page(8000), 'http://x.test/');
  clearInterval(iv);
  assert.match(out.text, /some words, in a paragraph/);
  assert.ok(worst < 300, `longest pause was ${Math.round(worst)} ms`);
});

test('many pages queue up, and the thread renews itself along the way', async () => {
  const all = await Promise.all(Array.from({ length: 23 }, () => parseInThread(page(5), 'http://x.test/')));
  assert.equal(all.filter((o) => o?.html.includes('Some words')).length, 23);
});

test('a page with no article fails quietly and the next one still works', async () => {
  await parseInThread('', 'http://x.test/').catch(() => null);
  await assert.rejects(parseInThread('<p>x</p>', 'not a url'));
  assert.ok(await parseInThread(page(1), 'http://x.test/'));
});
