// Search finds names that appear only in the full article, once the article has been fetched.
process.env.ALLOW_PRIVATE_FETCH = '1';
process.env.SIGNUP_LIMIT_PER_HOUR = '1000';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { openDb } = await import('../lib/db.js');
const { createApp } = await import('../server.js');
const { fillFullText } = await import('../lib/items.js');

const now = Date.now();
const para = '<p>The sound team spent months on the final mix, working through every reel with care and patience.</p>';
const articleHtml = `<!doctype html><html><head><title>Sound design for the new film</title></head><body><article>
<h1>Sound design for the new film</h1>
${para}${para}${para}
<p>Credits: the mix was led by Gary A. Rizzo, with Kevin O'Connell on the final pass.</p>
${para}
</article></body></html>`;

const site = http.createServer((req, res) => {
  if (req.url === '/article') { res.setHeader('content-type', 'text/html'); return res.end(articleHtml); }
  if (req.url === '/feed') {
    res.setHeader('content-type', 'application/rss+xml');
    return res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Sound</title><link>http://x/</link>
<item><title>Sound design for the new film</title><link>http://127.0.0.1:${site.address().port}/article</link><guid>s1</guid><pubDate>${new Date(now - 3600e3).toUTCString()}</pubDate><description>A short preview of the sound work.</description></item>
</channel></rss>`);
  }
  res.statusCode = 404; res.end();
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twt-ft-'));
const db = openDb(path.join(dir, 'r.sqlite'));
const srv = createApp(db).listen(0, '127.0.0.1');
await new Promise((r) => srv.once('listening', r));
const BASE = `http://127.0.0.1:${srv.address().port}/api`;
let cookie = '';
async function call(method, p, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: { 'x-requested-with': 'twt', ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const set = r.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const t = await r.text();
  let out = null; try { out = JSON.parse(t); } catch { out = t; }
  return { status: r.status, body: out };
}
test.after(() => { srv.close(); site.close(); db.close?.(); });

test('a name that only appears in the article is found after the article is fetched', async () => {
  assert.equal((await call('POST', '/auth/signup', { username: 'ada', password: 'longenough1' })).status, 201);
  const opml = `<opml version="2.0"><body><outline type="rss" text="Sound" xmlUrl="http://127.0.0.1:${site.address().port}/feed"/></body></opml>`;
  await fetch(BASE + '/import', { method: 'POST', headers: { 'x-requested-with': 'twt', 'content-type': 'text/x-opml', cookie }, body: opml });
  await call('POST', '/refresh');
  await new Promise((r) => setTimeout(r, 400));

  // The refresh has already started the background fetch; wait for it to finish, then search.
  for (let i = 0; i < 50 && !db.prepare('SELECT 1 FROM reader_cache').get(); i++) await new Promise((r) => setTimeout(r, 100));
  await fillFullText(db); // a second pass finds nothing new and must not fail
  const q = encodeURIComponent('search:Gary A. Rizzo');
  const found = await call('GET', `/items?scope=${q}`);
  assert.equal(found.body.items.length, 1, 'found once the article text is stored');
  assert.equal(found.body.items[0].title, 'Sound design for the new film');
  assert.equal(found.body.items[0].body_text, undefined, 'article text is not sent to the browser');
});

test('articles cached before search covered their text are filled in', async () => {
  db.exec("UPDATE reader_cache SET text = ''");
  await fillFullText(db);
  const found = await call('GET', `/items?scope=${encodeURIComponent('search:Gary A. Rizzo')}`);
  assert.equal(found.body.items.length, 1);
});

test('invisible characters inside a name do not stop a phrase search', async () => {
  const { matchesQuery } = await import('../lib/items.js');
  const item = { title: 'x', summary: '', body_text: 'the mix was led by gary a.\u200b rizzo, with kevin.' };
  assert.equal(matchesQuery(item, '"Gary A. Rizzo"', 'content'), true);
});

test('a mute hides a story when the term appears only in the full article', async () => {
  const mute = await call('POST', '/mutes', { phrase: 'rizzo' });
  assert.equal(mute.status, 201);
  const shown = await call('GET', '/items?scope=all');
  assert.equal(shown.body.items.filter((i) => i.title === 'Sound design for the new film').length, 0, 'hidden by the body match');
  assert.ok(shown.body.hidden >= 1);
});
