// Top Stories, saved searches, muted-by-feed views, future dates and duplicate links.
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

const now = Date.now();
const rfc = (t) => new Date(t).toUTCString();
const item = (n, title, link, t) => `<item><title>${title}</title><link>${link}</link><guid>${n}</guid><pubDate>${rfc(t)}</pubDate><description>${title} text</description></item>`;
const rssA = `<?xml version="1.0"?><rss version="2.0"><channel><title>Wire</title><link>http://x/</link>
${item('a1', 'Storm batters coastal city overnight', 'http://x/1', now - 3600e3)}
${item('a2', 'Council debates new bike lanes', 'http://x/2', now - 7200e3)}
${item('a3', 'Future story about the moon', 'http://x/3', now + 5 * 864e5)}
</channel></rss>`;
const rssB = `<?xml version="1.0"?><rss version="2.0"><channel><title>Other</title><link>http://y/</link>
${item('b1', 'Coastal city storm leaves streets flooded', 'http://x/1', now - 5400e3)}
</channel></rss>`;

const feedSrv = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/rss+xml');
  if (req.url === '/a') return res.end(rssA);
  if (req.url === '/b') return res.end(rssB);
  res.statusCode = 404; res.end();
});
await new Promise((r) => feedSrv.listen(0, '127.0.0.1', r));
const port = feedSrv.address().port;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twt-sec-'));
const db = openDb(path.join(dir, 'r.sqlite'));
const app = createApp(db);
const srv = app.listen(0, '127.0.0.1');
await new Promise((r) => srv.once('listening', r));
const BASE = `http://127.0.0.1:${srv.address().port}/api`;

function client() {
  let cookie = '';
  return {
    get cookie() { return cookie; },
    async call(method, p, body) {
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
    },
  };
}

const me = client();
test.after(() => { srv.close(); feedSrv.close(); db.close?.(); });

test('set up a library with a future-dated story and a duplicate link', async () => {
  assert.equal((await me.call('POST', '/auth/signup', { username: 'sam', password: 'longenough1' })).status, 201);
  const opml = `<opml version="2.0"><body><outline text="News">
<outline type="rss" text="Wire" xmlUrl="http://127.0.0.1:${port}/a"/>
<outline type="rss" text="Other" xmlUrl="http://127.0.0.1:${port}/b"/></outline></body></opml>`;
  const imp = await fetch(BASE + '/import', { method: 'POST', headers: { 'x-requested-with': 'twt', 'content-type': 'text/x-opml', cookie: me.cookie }, body: opml });
  assert.equal(imp.status, 200);
  await me.call('POST', '/refresh');
  await new Promise((r) => setTimeout(r, 500));
});

test('future-dated stories are hidden and a repeated link shows once', async () => {
  const r = await me.call('GET', '/items?scope=all');
  const titles = r.body.items.map((i) => i.title);
  assert.ok(!titles.some((t) => t.includes('moon')), 'future story hidden');
  assert.equal(r.body.items.filter((i) => i.url === 'http://x/1').length, 1, 'duplicate link once');
});

test('Top Stories groups by section with at most five per section', async () => {
  const r = await me.call('GET', '/items?scope=top');
  assert.equal(r.status, 200);
  assert.ok(r.body.items.length > 0);
  assert.ok(r.body.items.every((i) => typeof i.section === 'string' && i.section.length > 0));
  const counts = {};
  for (const i of r.body.items) counts[i.section] = (counts[i.section] || 0) + 1;
  assert.ok(Object.values(counts).every((n) => n <= 5));
});

test('search can look in title, content or all, and can be saved', async () => {
  assert.equal((await me.call('GET', '/items?scope=' + encodeURIComponent('search:storm') + '&in=title')).body.items.length, 1, 'same link shows once');
  assert.equal((await me.call('GET', '/items?scope=' + encodeURIComponent('search:moon') + '&in=title')).body.items.length, 0, 'future story still not searchable');
  const saved = await me.call('POST', '/searches', { query: 'storm', field: 'title', includeMuted: false });
  assert.equal(saved.status, 201);
  const feeds = await me.call('GET', '/feeds');
  assert.equal(feeds.body.saved.length, 1);
  assert.equal(feeds.body.saved[0].field, 'title');
  assert.equal(feeds.body.saved[0].includeMuted, false);
  assert.equal((await me.call('DELETE', `/searches/${feeds.body.saved[0].id}`)).status, 204);
  assert.equal((await me.call('GET', '/feeds')).body.saved.length, 0);
});

test('muted view can narrow to one feed, and mark-all is refused for muted views', async () => {
  const feeds = await me.call('GET', '/feeds');
  const wire = feeds.body.folders.flatMap((f) => f.feeds).concat(feeds.body.unfiled).find((f) => f.title === 'Wire');
  assert.ok(wire);
  assert.equal((await me.call('POST', '/mutes', { phrase: 'bike', wholeWord: true })).status, 201);
  const all = await me.call('GET', '/items?scope=muted');
  assert.equal(all.body.items.length, 1);
  const narrowed = await me.call('GET', `/items?scope=${encodeURIComponent(`muted:feed:${wire.id}`)}`);
  assert.equal(narrowed.body.items.length, 1);
  const otherFeed = await me.call('GET', '/items?scope=' + encodeURIComponent('muted:feed:999999'));
  assert.equal(otherFeed.body.items.length, 0);
  assert.equal((await me.call('POST', '/read-all', { scope: 'muted' })).status, 400);
});

test('muted stories stay unread, leave unread counts, and return when the mute is removed', async () => {
  const feeds = await me.call('GET', '/feeds');
  const wire = feeds.body.folders.flatMap((f) => f.feeds).concat(feeds.body.unfiled).find((f) => f.title === 'Wire');
  const mute = feeds.body.mutes.find((m) => m.phrase === 'bike');
  assert.ok(mute);
  const muted = (await me.call('GET', '/items?scope=muted')).body.items;
  assert.equal(muted.length, 1);
  assert.equal(muted[0].read, false, 'a muted story is not marked read');
  const unreadIds = () => me.call('GET', '/items?scope=unread').then((r) => r.body.items.map((i) => i.id));
  assert.ok(!(await unreadIds()).includes(muted[0].id), 'muted story is left out of the unread list');
  assert.equal(wire.unread, feeds.body.folders.flatMap((f) => f.feeds).concat(feeds.body.unfiled).find((f) => f.title === 'Wire').unread);
  // Marking the feed read does not touch the muted story.
  await me.call('POST', '/read-all', { scope: `feed:${wire.id}` });
  const afterReadAll = (await me.call('GET', '/items?scope=muted')).body.items;
  assert.equal(afterReadAll[0].read, false);
  // Removing the mute brings it back as an unread story.
  assert.equal((await me.call('DELETE', `/mutes/${mute.id}`)).status, 204);
  assert.ok((await unreadIds()).includes(muted[0].id), 'removing the mute restores the story as unread');
  assert.equal((await me.call('GET', '/items?scope=muted')).body.items.length, 0);
});
