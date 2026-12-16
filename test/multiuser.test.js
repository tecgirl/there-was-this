// End-to-end: two people share a server but never see each other's library.
process.env.ALLOW_PRIVATE_FETCH = '1'; // the test feeds live on 127.0.0.1
process.env.MAX_FEEDS_PER_USER = '1000';
process.env.ADMIN_USERS = 'boss';
process.env.SIGNUP_LIMIT_PER_HOUR = '1000'; // the tests create many accounts from one address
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
const rss = `<?xml version="1.0"?><rss version="2.0"><channel><title>Wire Desk</title><link>http://x/</link>
<item><title>Storm batters coastal city overnight</title><link>http://x/1</link><guid>w1</guid><pubDate>${rfc(now - 3600e3)}</pubDate><description>Flooding across the city.</description></item>
<item><title>Council debates new bike lanes</title><link>http://x/2</link><guid>w2</guid><pubDate>${rfc(now - 7200e3)}</pubDate><description>Bike lanes plan.</description></item>
<item><title>Celebrity cat wins talent show</title><link>http://x/3</link><guid>w3</guid><pubDate>${rfc(now - 9000e3)}</pubDate><description>Cat.</description></item></channel></rss>`;
const rss2 = `<?xml version="1.0"?><rss version="2.0"><channel><title>Other Paper</title><link>http://y/</link>
<item><title>Coastal city storm leaves streets flooded</title><link>http://y/1</link><guid>o1</guid><pubDate>${rfc(now - 5400e3)}</pubDate><description>Rain.</description></item></channel></rss>`;

let hits = 0;
const feedSrv = http.createServer((req, res) => {
  if (req.url === '/a') { hits++; res.setHeader('content-type', 'application/rss+xml'); return res.end(rss); }
  if (req.url === '/b') { res.setHeader('content-type', 'application/rss+xml'); return res.end(rss2); }
  res.statusCode = 404; res.end();
});
await new Promise((r) => feedSrv.listen(0, '127.0.0.1', r));
const FEED_A = `http://127.0.0.1:${feedSrv.address().port}/a`;
const FEED_B = `http://127.0.0.1:${feedSrv.address().port}/b`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twt-'));
const db = openDb(path.join(dir, 'r.sqlite'));
const app = createApp(db);
const srv = app.listen(0, '127.0.0.1');
await new Promise((r) => srv.once('listening', r));
const BASE = `http://127.0.0.1:${srv.address().port}/api`;

function client() {
  let cookie = '';
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(BASE + p, {
      method,
      headers: { 'x-requested-with': 'twt', ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const t = await r.text();
    let out = null; try { out = JSON.parse(t); } catch { out = t; }
    return { status: r.status, body: out };
  };
  return { call, get cookie() { return cookie; } };
}

const ann = client();
const bob = client();

test.after(() => { srv.close(); feedSrv.close(); db.close?.(); });

test('signed-out requests are refused', async () => {
  const c = client();
  assert.equal((await c.call('GET', '/feeds')).status, 401);
  assert.equal((await c.call('GET', '/items')).status, 401);
  assert.equal((await c.call('GET', '/export')).status, 401);
});

test('state-changing requests need the CSRF header', async () => {
  const r = await fetch(BASE + '/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
});

test('signup rules and login', async () => {
  assert.equal((await ann.call('POST', '/auth/signup', { username: 'a', password: 'longenough1' })).status, 400);
  assert.equal((await ann.call('POST', '/auth/signup', { username: 'ann', password: 'short' })).status, 400);
  assert.equal((await ann.call('POST', '/auth/signup', { username: 'ann', password: 'longenough1' })).status, 201);
  assert.equal((await bob.call('POST', '/auth/signup', { username: 'ANN', password: 'longenough1' })).status, 409, 'usernames are case-insensitive');
  assert.equal((await bob.call('POST', '/auth/signup', { username: 'bob', password: 'bobspassword' })).status, 201);
  const again = client();
  assert.equal((await again.call('POST', '/auth/login', { username: 'ann', password: 'wrong-password' })).status, 401);
  assert.equal((await again.call('POST', '/auth/login', { username: 'Ann', password: 'longenough1' })).status, 200);
  assert.equal((await again.call('GET', '/auth/me')).body.user.username, 'ann');
});

test('passwords and session tokens are not stored in the clear', () => {
  const u = db.prepare("SELECT pass_hash FROM users WHERE username = 'ann'").get();
  assert.ok(u.pass_hash.startsWith('scrypt$') && !u.pass_hash.includes('longenough1'));
  const tok = ann.cookie.split('=')[1];
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE token_hash = ?').get(tok).n, 0);
});

test('libraries are isolated', async () => {
  const opml = `<opml version="2.0"><body><outline text="News"><outline type="rss" text="Wire" xmlUrl="${FEED_A}"/></outline></body></opml>`;
  const imp = await fetch(BASE + '/import', { method: 'POST', headers: { 'x-requested-with': 'twt', 'content-type': 'text/x-opml', cookie: ann.cookie }, body: opml });
  assert.equal(imp.status, 200);
  await ann.call('POST', '/refresh');
  await new Promise((r) => setTimeout(r, 300));

  const annFeeds = (await ann.call('GET', '/feeds')).body;
  assert.equal(annFeeds.folders[0].feeds.length, 1);
  const bobFeeds = (await bob.call('GET', '/feeds')).body;
  assert.equal(bobFeeds.folders.length + bobFeeds.unfiled.length, 0, 'Bob sees nothing of Ann');
  assert.equal((await bob.call('GET', '/items?scope=all')).body.items.length, 0);

  const annItems = (await ann.call('GET', '/items?scope=all')).body.items;
  assert.equal(annItems.length, 3);
  const id = annItems[0].id;
  // Bob can't read, star, or open Ann's stories by guessing ids
  assert.equal((await bob.call('GET', `/items/${id}`)).status, 404);
  assert.equal((await bob.call('POST', `/items/${id}/star`, { starred: true })).status, 404);
  assert.equal((await bob.call('GET', `/items/${id}/reader`)).status, 404);
  // Bob can't touch Ann's subscription or folder
  const subId = annFeeds.folders[0].feeds[0].id;
  const folderId = annFeeds.folders[0].id;
  await bob.call('DELETE', `/feeds/${subId}`);
  await bob.call('PATCH', `/feeds/${subId}`, { title: 'hacked' });
  await bob.call('DELETE', `/folders/${folderId}`);
  const after = (await ann.call('GET', '/feeds')).body;
  assert.equal(after.folders[0].feeds[0].title, 'Wire');
  assert.equal(after.folders.length, 1);
  assert.equal((await bob.call('GET', '/export')).body.includes('127.0.0.1'), false);
});

test('a shared feed is fetched once and state is per person', async () => {
  const before = hits;
  const added = await bob.call('POST', '/feeds', { url: FEED_A });
  assert.equal(added.status, 201);
  assert.equal(hits, before, 'already-known feed is not fetched again');
  assert.equal((await bob.call('POST', '/feeds', { url: FEED_A })).status, 409);

  const annItems = (await ann.call('GET', '/items?scope=all')).body.items;
  const bobItems = (await bob.call('GET', '/items?scope=all')).body.items;
  assert.equal(bobItems.length, 3);
  await ann.call('POST', `/items/${annItems[0].id}/read`, { read: true });
  await ann.call('POST', `/items/${annItems[0].id}/star`, { starred: true });
  assert.equal((await ann.call('GET', '/items?scope=unread')).body.items.length, 2);
  assert.equal((await bob.call('GET', '/items?scope=unread')).body.items.length, 3, 'Bob still has everything unread');
  assert.equal((await bob.call('GET', '/items?scope=starred')).body.items.length, 0);
  assert.equal((await ann.call('GET', '/items?scope=starred')).body.items.length, 1);
});

test('mute filters only affect their owner', async () => {
  assert.equal((await ann.call('POST', '/mutes', { phrase: 'cat' })).status, 201);
  const a = (await ann.call('GET', '/items?scope=all')).body.items;
  const b = (await bob.call('GET', '/items?scope=all')).body.items;
  assert.equal(a.some((i) => /cat/i.test(i.title)), false);
  assert.equal(b.some((i) => /cat/i.test(i.title)), true);
  assert.equal((await bob.call('GET', '/feeds')).body.mutes.length, 0);
  const muteId = (await ann.call('GET', '/feeds')).body.mutes[0].id;
  await bob.call('DELETE', `/mutes/${muteId}`);
  assert.equal((await ann.call('GET', '/feeds')).body.mutes.length, 1, "Bob can't delete Ann's mute");
});

test('related stories come only from your own feeds', async () => {
  await ann.call('POST', '/feeds', { url: FEED_B });
  const a = (await ann.call('GET', '/items?scope=all')).body.items;
  const storm = a.find((i) => i.title.startsWith('Storm'));
  const rel = (await ann.call('GET', `/items/${storm.id}`)).body.related;
  assert.equal(rel.length, 1);
  const b = (await bob.call('GET', '/items?scope=all')).body.items;
  const bStorm = b.find((i) => i.title.startsWith('Storm'));
  assert.equal((await bob.call('GET', `/items/${bStorm.id}`)).body.related.length, 0, 'Bob does not follow the other paper');
});

test('starred stories survive unsubscribing', async () => {
  const feeds = (await ann.call('GET', '/feeds')).body;
  const wire = feeds.folders[0].feeds.find((f) => f.title === 'Wire');
  await ann.call('DELETE', `/feeds/${wire.id}`);
  const starred = (await ann.call('GET', '/items?scope=starred')).body.items;
  assert.equal(starred.length, 1);
  assert.equal((await ann.call('GET', `/items/${starred[0].id}`)).status, 200);
});

test('changing a password signs out other devices; wrong password refused', async () => {
  const phone = client();
  await phone.call('POST', '/auth/login', { username: 'bob', password: 'bobspassword' });
  assert.equal((await bob.call('POST', '/account/password', { current: 'nope-nope', next: 'brandnewpass' })).status, 403);
  assert.equal((await bob.call('POST', '/account/password', { current: 'bobspassword', next: 'brandnewpass' })).status, 204);
  assert.equal((await phone.call('GET', '/feeds')).status, 401);
  assert.equal((await bob.call('GET', '/feeds')).status, 200);
});

test('deleting an account removes its data and orphaned feeds', async () => {
  assert.equal((await bob.call('DELETE', '/account', { password: 'wrong' })).status, 403);
  assert.equal((await bob.call('DELETE', '/account', { password: 'brandnewpass' })).status, 204);
  assert.equal((await bob.call('GET', '/feeds')).status, 401);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'bob'").get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM subscriptions WHERE user_id NOT IN (SELECT id FROM users)').get().n, 0);
  // Feed A still has one of Ann's starred stories, so it is kept; Feed B is still followed by Ann.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feeds').get().n, 2);
});

test('login is rate limited', async () => {
  const c = client();
  let last = 0;
  for (let i = 0; i < 12; i++) last = (await c.call('POST', '/auth/login', { username: 'ann', password: 'bad-password-' + i })).status;
  assert.equal(last, 429);
});

test('admin can manage accounts but ordinary users cannot', async () => {
  const boss = client();
  assert.equal((await boss.call('POST', '/auth/signup', { username: 'boss', password: 'bosspassword' })).status, 201);
  const cat = client();
  await cat.call('POST', '/auth/signup', { username: 'cat', password: 'catspassword' });
  await cat.call('POST', '/feeds', { url: FEED_B });

  assert.equal((await boss.call('GET', '/auth/me')).body.user.isAdmin, true);
  assert.equal((await cat.call('GET', '/auth/me')).body.user.isAdmin, false);
  assert.equal((await cat.call('GET', '/admin/users')).status, 404);
  assert.equal((await cat.call('DELETE', '/admin/users/1')).status, 404);
  assert.equal((await client().call('GET', '/admin/users')).status, 401);

  const list = (await boss.call('GET', '/admin/users')).body;
  assert.ok(list.users.some((u) => u.username === 'cat'));
  assert.equal(JSON.stringify(list).includes('127.0.0.1'), false, 'no feed data in the admin list');
  const catRow = list.users.find((u) => u.username === 'cat');
  const annRow = list.users.find((u) => u.username === 'ann');

  const reset = await boss.call('POST', `/admin/users/${catRow.id}/password`, {});
  assert.equal(reset.status, 200);
  assert.ok(reset.body.password.length >= 10);
  assert.equal((await cat.call('GET', '/feeds')).status, 401, 'signed out everywhere');
  const back = client();
  assert.equal((await back.call('POST', '/auth/login', { username: 'cat', password: reset.body.password })).status, 200);

  assert.equal((await boss.call('DELETE', `/admin/users/${list.users.find((u) => u.you).id}`)).status, 400, 'cannot delete yourself');
  assert.equal((await boss.call('DELETE', `/admin/users/${catRow.id}`)).status, 204);
  assert.equal((await back.call('GET', '/feeds')).status, 401);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE username = 'cat'").get().n, 0);
  assert.equal((await boss.call('GET', '/admin/users')).body.users.some((u) => u.id === annRow.id), true);
});

test('mutes can be scoped to a folder, and follow feeds moved in or out of it', async () => {
  const u = client();
  await u.call('POST', '/auth/signup', { username: 'dana', password: 'danaspassword' });
  const news = (await u.call('POST', '/folders', { name: 'News' })).body.id;
  const fun = (await u.call('POST', '/folders', { name: 'Fun' })).body.id;
  const wire = (await u.call('POST', '/feeds', { url: FEED_A, folderId: news })).body.id;
  const other = (await u.call('POST', '/feeds', { url: FEED_B, folderId: fun })).body.id;

  // "storm" appears in both feeds; mute it only inside News.
  const r = await u.call('POST', '/mutes', { phrase: 'storm', folderId: news });
  assert.equal(r.status, 201);
  const titles = async () => (await u.call('GET', '/items?scope=all')).body.items.map((i) => i.title);
  let t = await titles();
  assert.equal(t.some((x) => x.startsWith('Storm')), false, 'muted in News');
  assert.equal(t.some((x) => x.startsWith('Coastal city storm')), true, 'still shown in Fun');
  assert.equal((await u.call('GET', '/feeds')).body.mutes[0].folderId, news);

  // Another person's folder id is refused
  assert.equal((await bob.call('POST', '/mutes', { phrase: 'storm', folderId: news })).status === 201, false);

  // Moving the other feed into News brings it under the mute; moving Wire out frees it.
  await u.call('PATCH', `/feeds/${other}`, { folderId: news });
  t = await titles();
  assert.equal(t.some((x) => x.startsWith('Coastal city storm')), false);
  await u.call('PATCH', `/feeds/${wire}`, { folderId: fun });
  t = await titles();
  assert.equal(t.some((x) => x.startsWith('Storm')), true, 'Wire left News so it is no longer muted');

  // Deleting the folder removes its mute filters
  await u.call('DELETE', `/folders/${news}`);
  assert.equal((await u.call('GET', '/feeds')).body.mutes.length, 0);
});

test('static files are revalidated, never served from a stale cache', async () => {
  for (const f of ['/', '/app.js', '/style.css', '/theme.js']) {
    const r = await fetch(BASE.replace('/api', '') + f);
    assert.equal(r.status, 200, f);
    assert.equal(r.headers.get('cache-control'), 'no-cache', f);
  }
});

test('admin can open, close or set an invitation code for sign-ups', async () => {
  const boss = client();
  await boss.call('POST', '/auth/login', { username: 'boss', password: 'bosspassword' });
  const anon = () => client();
  const cfg = async () => (await anon().call('GET', '/auth/config')).body.signup;
  const join = (name, code) => anon().call('POST', '/auth/signup', { username: name, password: 'password-' + name, code });

  assert.equal(await cfg(), 'open');
  assert.equal((await client().call('PUT', '/admin/signup', { mode: 'closed' })).status, 401);
  assert.equal((await ann.call('PUT', '/admin/signup', { mode: 'closed' })).status, 404, 'ordinary users cannot change it');

  assert.equal((await boss.call('PUT', '/admin/signup', { mode: 'closed' })).status, 200);
  assert.equal(await cfg(), 'closed');
  assert.equal((await join('late1')).status, 403);

  assert.equal((await boss.call('PUT', '/admin/signup', { mode: 'code', code: 'abc' })).status, 400, 'code too short');
  assert.equal((await boss.call('PUT', '/admin/signup', { mode: 'code', code: 'open-sesame' })).status, 200);
  assert.equal(await cfg(), 'code');
  assert.equal((await join('late2', 'wrong')).status, 403);
  assert.equal((await join('late3', 'open-sesame')).status, 201);
  assert.equal((await boss.call('GET', '/admin/users')).body.signupCode, 'open-sesame');

  assert.equal((await boss.call('PUT', '/admin/signup', { mode: 'open' })).status, 200);
  assert.equal(await cfg(), 'open');
  assert.equal((await join('late4')).status, 201);
  assert.equal((await boss.call('PUT', '/admin/signup', { mode: 'nonsense' })).status, 400);
});

test('mute stats and the hidden count show that filters are working', async () => {
  const u = client();
  await u.call('POST', '/auth/signup', { username: 'erin', password: 'erinspassword' });
  const news = (await u.call('POST', '/folders', { name: 'News' })).body.id;
  await u.call('POST', '/feeds', { url: FEED_A, folderId: news });
  await u.call('POST', '/feeds', { url: FEED_B });

  assert.equal((await u.call('GET', '/items?scope=all')).body.hidden, 0);
  assert.deepEqual((await u.call('GET', '/mutes/stats')).body.perMute, {});

  const storm = (await u.call('POST', '/mutes', { phrase: 'storm' })).body.id;      // 2 stories (one per feed)
  const cat = (await u.call('POST', '/mutes', { phrase: 'cat', folderId: news })).body.id; // 1 story, News only
  const none = (await u.call('POST', '/mutes', { phrase: 'zzzyyyxxx' })).body.id;
  const stats = (await u.call('GET', '/mutes/stats')).body;
  assert.equal(stats.perMute[storm], 2);
  assert.equal(stats.perMute[cat], 1);
  assert.equal(stats.perMute[none], 0);
  assert.equal(stats.total, 3);

  const all = (await u.call('GET', '/items?scope=all')).body;
  assert.equal(all.hidden, 3);
  assert.equal(all.items.length, 1);
  assert.equal((await u.call('GET', `/items?scope=folder:${news}`)).body.hidden, 2, 'hidden count follows the current view');

  assert.equal((await client().call('GET', '/mutes/stats')).status, 401);
});

test('the Muted view lists exactly what the filters hide', async () => {
  const u = client();
  await u.call('POST', '/auth/signup', { username: 'frank', password: 'franksecret1' });
  await u.call('POST', '/feeds', { url: FEED_A });
  await u.call('POST', '/feeds', { url: FEED_B });
  assert.equal((await u.call('GET', '/items?scope=muted')).body.items.length, 0, 'no filters, nothing muted');
  await u.call('POST', '/mutes', { phrase: 'storm' });
  const muted = (await u.call('GET', '/items?scope=muted')).body.items;
  const shown = (await u.call('GET', '/items?scope=all')).body;
  assert.equal(muted.length, 2);
  assert.ok(muted.every((i) => /storm/i.test(i.title + (i.summary || ''))));
  assert.equal(muted.length, shown.hidden, 'muted view matches the hidden count');
  assert.ok(!shown.items.some((i) => muted.find((m) => m.id === i.id)), 'muted stories are not in All');
});

test('search, muted-by keywords and the version number', async () => {
  const u = client();
  await u.call('POST', '/auth/signup', { username: 'gina', password: 'ginaspassword1' });
  await u.call('POST', '/feeds', { url: FEED_A });
  const feeds = (await u.call('GET', '/feeds')).body;
  assert.match(feeds.version, /^\d+\.\d+\.\d+$/);

  const all = (await u.call('GET', '/items?scope=all')).body.items;
  assert.ok(all.length > 0);
  const word = all[0].title.split(/\s+/).find((w) => w.length > 3).toLowerCase();
  const hit = (await u.call('GET', `/items?scope=${encodeURIComponent('search:' + word)}`)).body.items;
  assert.ok(hit.some((i) => i.id === all[0].id), 'finds a story by a word in its title');
  assert.equal((await u.call('GET', `/items?scope=${encodeURIComponent('search:zzzqqqnomatch')}`)).body.items.length, 0);
  assert.equal((await u.call('GET', '/items?scope=search:')).body.items.length, 0);

  await u.call('POST', '/mutes', { phrase: 'storm' });
  const muted = (await u.call('GET', '/items?scope=muted')).body.items;
  assert.ok(muted.length > 0);
  assert.ok(muted.every((i) => i.mutedBy.includes('storm')), 'each muted story says which keyword hid it');
  const found = (await u.call('GET', `/items?scope=${encodeURIComponent('search:storm')}`)).body.items;
  assert.ok(found.length > 0, 'search includes muted stories');
  assert.ok(found.every((i) => i.mutedBy?.includes('storm')), 'and tags them with the keyword');
  const plain = (await u.call('GET', `/items?scope=${encodeURIComponent('search:' + word)}`)).body.items.find((i) => !/storm/i.test(i.title));
  if (plain) assert.equal(plain.mutedBy, undefined, 'unmuted results carry no tag');

  // another person's search never sees your feeds
  const v = client();
  await v.call('POST', '/auth/signup', { username: 'hank', password: 'hankspassword1' });
  assert.equal((await v.call('GET', `/items?scope=${encodeURIComponent('search:' + word)}`)).body.items.length, 0);
});
