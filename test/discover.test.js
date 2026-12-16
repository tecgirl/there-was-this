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
const { resolveFeed, findFeedLinks } = await import('../lib/discover.js');

const feed = (title) => `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>http://x/</link>
<item><title>Hello ${title}</title><link>http://x/1</link><guid>1</guid><pubDate>${new Date().toUTCString()}</pubDate><description>d</description></item></channel></rss>`;

const srv = http.createServer((req, res) => {
  const xml = (t) => { res.setHeader('content-type', 'application/rss+xml'); res.end(feed(t)); };
  const html = (body) => { res.setHeader('content-type', 'text/html'); res.end(`<html><head>${body}</head><body>hi</body></html>`); };
  switch (req.url) {
    case '/linked/': return html('<link rel="alternate" type="application/rss+xml" title="Posts" href="/linked/posts.xml"><link rel="alternate" type="application/rss+xml" href="/linked/comments/feed">');
    case '/linked/posts.xml': return xml('Linked');
    case '/linked/comments/feed': return xml('Comments');
    case '/plain/': return html('<title>no link tags</title>');
    case '/plain/feed': return xml('Guessed'); // not found at /plain/feed on the root, see below
    case '/feed': return xml('Common');
    case '/dead/': return html('<link rel=alternate type="application/atom+xml" href=\'/dead/new.atom\'>');
    case '/dead/new.atom': return xml('Moved');
    case '/dead/old.xml': res.statusCode = 404; return res.end();
    default: res.statusCode = 404; return res.end();
  }
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${srv.address().port}`;

test('finds feed links in page markup, plain feeds first', () => {
  const html = `<link rel="alternate" type="application/rss+xml" href="/comments/feed"><link rel="stylesheet" href="/a.css">
    <link rel='alternate' type='application/atom+xml' href='/atom.xml'><link rel="alternate" type="text/html" href="/fr/">`;
  assert.deepEqual(findFeedLinks(html, 'https://e.com/blog/'), ['https://e.com/atom.xml', 'https://e.com/comments/feed']);
});

test('a site address leads to its advertised feed', async () => {
  const r = await resolveFeed(`${ORIGIN}/linked/`);
  assert.equal(r.url, `${ORIGIN}/linked/posts.xml`);
  assert.equal(r.parsed.title, 'Linked');
  assert.equal(r.discovered, true);
});

test('falls back to common feed locations', async () => {
  const r = await resolveFeed(`${ORIGIN}/plain/`);
  assert.equal(r.url, `${ORIGIN}/feed`);
});

test('a real feed address is used as given', async () => {
  const r = await resolveFeed(`${ORIGIN}/linked/posts.xml`);
  assert.equal(r.discovered, false);
});

test('an unknown address with no feed anywhere gives a clear error', async () => {
  const s2 = http.createServer((q, res) => { res.statusCode = 404; res.end(); });
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  await assert.rejects(resolveFeed(`http://127.0.0.1:${s2.address().port}/nope`), /no feed could be found/);
  s2.close();
});

test('adding a site address follows its feed, and a dead feed can be repaired', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twt-d-'));
  const db = openDb(path.join(dir, 'r.sqlite'));
  const app = createApp(db).listen(0, '127.0.0.1');
  await new Promise((r) => app.once('listening', r));
  const BASE = `http://127.0.0.1:${app.address().port}/api`;
  let cookie = '';
  const call = async (method, p, body) => {
    const r = await fetch(BASE + p, { method, headers: { 'x-requested-with': 'twt', ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const s = r.headers.get('set-cookie'); if (s) cookie = s.split(';')[0];
    const t = await r.text(); let out; try { out = JSON.parse(t); } catch { out = t; }
    return { status: r.status, body: out };
  };
  await call('POST', '/auth/signup', { username: 'disco', password: 'discopassword1' });

  const added = await call('POST', '/feeds', { url: `${ORIGIN}/linked/` });
  assert.equal(added.status, 201);
  assert.equal(added.body.feedUrl, `${ORIGIN}/linked/posts.xml`);
  const list = (await call('GET', '/feeds')).body;
  assert.equal(list.unfiled.length, 1);
  assert.equal(list.unfiled[0].xmlUrl, `${ORIGIN}/linked/posts.xml`);

  // A feed whose address died, on a site that still advertises one.
  db.prepare('INSERT INTO feeds (xml_url, html_url, title, last_error) VALUES (?, ?, ?, ?)').run(`${ORIGIN}/dead/old.xml`, `${ORIGIN}/dead/`, 'Old', 'HTTP 404');
  const fid = db.prepare('SELECT id FROM feeds WHERE title = ?').get('Old').id;
  const uid = db.prepare('SELECT id FROM users').get().id;
  const sid = Number(db.prepare('INSERT INTO subscriptions (user_id, feed_id, title, position) VALUES (?, ?, ?, 99)').run(uid, fid, 'Old').lastInsertRowid);

  const fixed = await call('POST', `/feeds/${sid}/rediscover`);
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.url, `${ORIGIN}/dead/new.atom`);
  assert.equal(db.prepare('SELECT xml_url, last_error FROM feeds WHERE id = ?').get(fid).last_error, null);
  assert.equal(db.prepare('SELECT xml_url FROM feeds WHERE id = ?').get(fid).xml_url, `${ORIGIN}/dead/new.atom`);

  // Running it again finds nothing new and says so.
  assert.equal((await call('POST', `/feeds/${sid}/rediscover`)).status, 422);
  // Not your feed.
  assert.equal((await call('POST', '/feeds/999999/rediscover')).status, 404);
  app.close();
});

test.after(() => srv.close());
