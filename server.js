import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { refreshFeed, refreshAll } from './lib/feeds.js';
import { resolveFeed } from './lib/discover.js';
import { parseOpml, buildOpml } from './lib/opml.js';
import { readFileSync } from 'node:fs';
import { decodeEntities, excerpt, findRelated, isMuted, loadMutes, recheckMutes, matchesQuery, matchingMutes, readerView, uniqueByLink, coverageCounts, fillFullText, attachBodies } from './lib/items.js';
import {
  COOKIE, SESSION_DAYS, createSession, destroyOtherSessions, destroySession,
  hashPassword, makeLimiter, parseCookies, userForToken, verifyPassword,
} from './lib/auth.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REFRESH_MINUTES = Number(process.env.REFRESH_MINUTES || 30);
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS || 120);
const SIGNUP_CODE = process.env.SIGNUP_CODE || '';
const SIGNUPS_CLOSED = process.env.SIGNUPS_CLOSED === '1';
const MAX_USERS = Number(process.env.MAX_USERS || 200);
const MAX_FEEDS = Number(process.env.MAX_FEEDS_PER_USER || 1000);
const MAX_MUTES = 200;
const CRON_TOKEN = process.env.CRON_TOKEN || '';
const ADMINS = new Set((process.env.ADMIN_USERS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
const isAdminName = (n) => ADMINS.has(String(n).toLowerCase());
const TRUST_PROXY = process.env.TRUST_PROXY ?? '1';

const DUMMY_HASH = await hashPassword('not-a-real-password'); // keeps unknown-user logins as slow as real ones
const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

export function createApp(db) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', TRUST_PROXY === 'true' ? true : TRUST_PROXY === 'false' ? false : Number(TRUST_PROXY));

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "font-src 'self'",
        "img-src * data:",
        "media-src *",
        "object-src 'none'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
        "form-action 'self'",
      ].join('; '),
    });
    next();
  });

  // Lets a cron job refresh everyone's feeds: GET /cron/refresh?token=...
  app.get('/cron/refresh', (req, res) => {
    if (!CRON_TOKEN || !safeEqual(req.query.token || '', CRON_TOKEN)) return res.status(404).end();
    app.locals.refresh().catch((e) => console.error('Cron refresh failed', e));
    res.json({ started: true });
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(express.text({ type: ['text/xml', 'application/xml', 'text/x-opml', 'text/plain'], limit: '3mb' }));
  // The page links its scripts and styles with the version number, so a new release is always a new
  // address and a browser or proxy cache can't pair the new page with an old script.
  const page = readFileSync(path.join(here, 'public', 'index.html'), 'utf8')
    .replace(/(src|href)="(theme\.js|app\.js|style\.css|fonts\.css)"/g, `$1="$2?v=${VERSION}"`);
  app.get(['/', '/index.html'], (req, res) => res.setHeader('Cache-Control', 'no-cache').type('html').send(page));
  // Browsers must check for a newer copy each time, so an update never leaves a mix of old and new files.
app.use(express.static(path.join(here, 'public'), { setHeaders: (res, p) => res.setHeader('Cache-Control', p.includes(`${path.sep}fonts${path.sep}`) ? 'public, max-age=2592000' : 'no-cache') }));

  // Refresh runs queue one after another, so each reads the feed list as it is when it starts.
  let queue = Promise.resolve();
  let fullTextBusy = false;
  // Full article text is fetched after a refresh, in the background, so the refresh itself returns quickly.
  const startFullText = () => {
    if (fullTextBusy) return;
    fullTextBusy = true;
    fillFullText(db)
      // New article text can match a mute that only mentions a phrase in the body, so re-check flags.
      .then(async ({ ids }) => {
        if (!ids.length) return;
        for (const { user_id } of db.prepare('SELECT DISTINCT user_id FROM mutes').all()) await recheckMutes(db, user_id, ids);
      })
      .catch((e) => console.error('Full text failed', e))
      .finally(() => { fullTextBusy = false; });
  };
  const runRefresh = (opts) => {
    const run = queue.then(() => refreshAll(db, RETENTION_DAYS, opts));
    queue = run.catch(() => {});
    return run.then((r) => { startFullText(); return r; });
  };
  app.locals.refresh = () => runRefresh();

  const api = express.Router();
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const num = (v) => Number(v);
  const loginLimit = makeLimiter(10, 15 * 60_000);
  const loginIpLimit = makeLimiter(40, 15 * 60_000);
  const signupLimit = makeLimiter(Number(process.env.SIGNUP_LIMIT_PER_HOUR || 8), 60 * 60_000);
  const refreshLimit = makeLimiter(1, 60_000);

  // Browsers can't send this header from another site without our permission, which blocks
  // cross-site form posts and requests made on a signed-in person's behalf.
  api.use((req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('x-requested-with') !== 'twt') {
      return res.status(403).json({ error: 'Request not allowed' });
    }
    next();
  });

  const setSessionCookie = (req, res, session) =>
    res.cookie(COOKIE, session.token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      maxAge: SESSION_DAYS * 864e5,
      path: '/',
    });

  // ----- Accounts -----

  // Who may create an account. A choice saved from the Admin screen wins; otherwise the
  // SIGNUPS_CLOSED / SIGNUP_CODE settings from the host apply.
  const setting = (k) => db.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value;
  const signupCode = () => (setting('signup_mode') ? setting('signup_code') || '' : SIGNUP_CODE);
  const signupMode = () => {
    const saved = setting('signup_mode');
    if (saved) return saved === 'code' && !signupCode() ? 'closed' : saved;
    return SIGNUPS_CLOSED ? 'closed' : SIGNUP_CODE ? 'code' : 'open';
  };

  api.get('/auth/config', (req, res) => res.json({ signup: signupMode() }));

  api.get('/auth/me', (req, res) => {
    const user = userForToken(db, parseCookies(req.headers.cookie)[COOKIE]);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    res.json({ user: { ...user, isAdmin: isAdminName(user.username) } });
  });

  const validUsername = (u) => /^[A-Za-z0-9_.-]{3,32}$/.test(u);

  api.post(
    '/auth/signup',
    wrap(async (req, res) => {
      if (signupMode() === 'closed') return res.status(403).json({ error: 'New accounts are not being accepted right now' });
      if (!signupLimit.take(req.ip)) return res.status(429).json({ error: 'Too many sign-ups from this connection. Try again later.' });
      const username = String(req.body?.username || '').trim();
      const password = String(req.body?.password || '');
      if (signupMode() === 'code' && !safeEqual(req.body?.code || '', signupCode())) return res.status(403).json({ error: 'That invitation code is not right' });
      if (!validUsername(username)) return res.status(400).json({ error: 'Choose a username of 3 to 32 letters, numbers, dots, dashes or underscores' });
      if (password.length < 8 || password.length > 200) return res.status(400).json({ error: 'Use a password of at least 8 characters' });
      if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n >= MAX_USERS) return res.status(403).json({ error: 'This reader is full' });
      if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) return res.status(409).json({ error: 'That username is taken' });
      const r = db.prepare('INSERT INTO users (username, pass_hash, created) VALUES (?, ?, ?)').run(username, await hashPassword(password), Date.now());
      setSessionCookie(req, res, createSession(db, Number(r.lastInsertRowid)));
      res.status(201).json({ user: { id: Number(r.lastInsertRowid), username } });
    })
  );

  api.post(
    '/auth/login',
    wrap(async (req, res) => {
      const username = String(req.body?.username || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      if (!loginIpLimit.take(req.ip) || !loginLimit.take(`${req.ip}|${username}`)) {
        return res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
      }
      const user = db.prepare('SELECT id, username, pass_hash FROM users WHERE username = ?').get(username);
      const ok = await verifyPassword(password.slice(0, 200), user ? user.pass_hash : DUMMY_HASH);
      if (!user || !ok) return res.status(401).json({ error: 'Wrong username or password' });
      loginLimit.reset(`${req.ip}|${username}`);
      setSessionCookie(req, res, createSession(db, user.id));
      res.json({ user: { id: user.id, username: user.username } });
    })
  );

  api.post('/auth/logout', (req, res) => {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token) destroySession(db, token);
    res.clearCookie(COOKIE, { path: '/' });
    res.status(204).end();
  });

  // Everything below needs a signed-in person.
  api.use((req, res, next) => {
    const user = userForToken(db, parseCookies(req.headers.cookie)[COOKIE]);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = { ...user, isAdmin: isAdminName(user.username) };
    next();
  });

  api.post(
    '/account/password',
    wrap(async (req, res) => {
      const row = db.prepare('SELECT pass_hash FROM users WHERE id = ?').get(req.user.id);
      const next = String(req.body?.next || '');
      if (!(await verifyPassword(String(req.body?.current || '').slice(0, 200), row.pass_hash))) return res.status(403).json({ error: 'Your current password is not right' });
      if (next.length < 8 || next.length > 200) return res.status(400).json({ error: 'Use a new password of at least 8 characters' });
      db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(await hashPassword(next), req.user.id);
      destroyOtherSessions(db, req.user.id, parseCookies(req.headers.cookie)[COOKIE]); // sign out other devices
      res.status(204).end();
    })
  );

  // Removes the account and everything personal. Feeds nobody follows any more are dropped too.
  api.delete(
    '/account',
    wrap(async (req, res) => {
      const row = db.prepare('SELECT pass_hash FROM users WHERE id = ?').get(req.user.id);
      if (!(await verifyPassword(String(req.body?.password || '').slice(0, 200), row.pass_hash))) return res.status(403).json({ error: 'Your password is not right' });
      db.prepare('DELETE FROM users WHERE id = ?').run(req.user.id);
      dropOrphanFeeds();
      res.clearCookie(COOKIE, { path: '/' });
      res.status(204).end();
    })
  );

  // A feed nobody follows goes away, unless someone still has one of its stories starred.
  function dropOrphanFeeds() {
    db.exec(`DELETE FROM feeds
      WHERE id NOT IN (SELECT feed_id FROM subscriptions)
        AND id NOT IN (SELECT i.feed_id FROM items i JOIN item_state s ON s.item_id = i.id WHERE s.starred = 1)`);
  }

  // ----- Admin (only usernames listed in ADMIN_USERS) -----
  // Admins manage accounts. They never see anyone's feeds, folders or reading.

  const requireAdmin = (req, res, next) => (req.user.isAdmin ? next() : res.status(404).json({ error: 'Not found' }));

  api.get('/admin/users', requireAdmin, (req, res) => {
    const users = db
      .prepare(
        `SELECT u.id, u.username, u.created, (SELECT COUNT(*) FROM sessions s WHERE s.user_id = u.id AND s.expires > ?) AS sessions
         FROM users u ORDER BY u.created`
      )
      .all(Date.now())
      .map((u) => ({ id: u.id, username: u.username, created: u.created, signedIn: u.sessions > 0, admin: isAdminName(u.username), you: u.id === req.user.id }));
    res.json({ users, total: users.length, max: MAX_USERS, signup: signupMode(), signupCode: signupMode() === 'code' ? signupCode() : '', fromHost: !setting('signup_mode') });
  });

  // Open, invite-only or closed, without touching the host's settings.
  api.put('/admin/signup', requireAdmin, (req, res) => {
    const mode = String(req.body?.mode || '');
    const code = String(req.body?.code || '').trim().slice(0, 100);
    if (!['open', 'code', 'closed'].includes(mode)) return res.status(400).json({ error: 'Choose open, invitation code or closed' });
    if (mode === 'code' && code.length < 4) return res.status(400).json({ error: 'Use an invitation code of at least 4 characters' });
    const put = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    put.run('signup_mode', mode);
    put.run('signup_code', mode === 'code' ? code : '');
    res.json({ signup: signupMode() });
  });

  // Sets a new random password and returns it once, to pass on to the person. Signs them out everywhere.
  api.post(
    '/admin/users/:id/password',
    requireAdmin,
    wrap(async (req, res) => {
      const id = num(req.params.id);
      if (!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id)) return res.status(404).json({ error: 'Not found' });
      if (id === req.user.id) return res.status(400).json({ error: 'Use Change password on your own account' });
      const temp = crypto.randomBytes(9).toString('base64url');
      db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(await hashPassword(temp), id);
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
      res.json({ password: temp });
    })
  );

  api.delete('/admin/users/:id', requireAdmin, (req, res) => {
    const id = num(req.params.id);
    if (id === req.user.id) return res.status(400).json({ error: 'Use Delete account on your own account' });
    const target = db.prepare('SELECT username FROM users WHERE id = ?').get(id);
    if (!target) return res.status(204).end();
    if (isAdminName(target.username)) return res.status(400).json({ error: 'Other admins cannot be removed here' });
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
    dropOrphanFeeds();
    res.status(204).end();
  });

  // ----- Helpers scoped to the signed-in person -----

  const ownsFolder = (uid, fid) => !!db.prepare('SELECT 1 FROM folders WHERE id = ? AND user_id = ?').get(fid, uid);
  const ownsSub = (uid, sid) => db.prepare('SELECT * FROM subscriptions WHERE id = ? AND user_id = ?').get(sid, uid);

  // Scope strings: all | unread | starred | feed:<subscriptionId> | folder:<folderId>
  // Rows are `items i` + `sub` (their subscription, may be null for starred strays) + `s` (their state).
  function scopeSql(scope = 'all') {
    const [type, rawId] = String(scope).split(':');
    // Stories dated in the future (feeds sometimes get dates wrong) stay hidden until their time comes.
    const notFuture = `i.published <= ${Date.now()}`;
    if (type === 'starred') return { sql: `s.starred = 1 AND ${notFuture}`, params: [] };
    const follow = `sub.id IS NOT NULL AND ${notFuture}`;
    if (type === 'unread') return { sql: `${follow} AND COALESCE(s.is_read, 0) = 0 AND COALESCE(s.is_muted, 0) = 0`, params: [] };
    if (type === 'feed') return { sql: 'sub.id = ?', params: [num(rawId)] };
    if (type === 'folder') return { sql: 'sub.folder_id = ?', params: [num(rawId)] };
    return { sql: follow, params: [] };
  }

  const FROM_ITEMS = `FROM items i
    JOIN feeds f ON f.id = i.feed_id
    LEFT JOIN subscriptions sub ON sub.feed_id = i.feed_id AND sub.user_id = :u
    LEFT JOIN item_state s ON s.item_id = i.id AND s.user_id = :u`;

  const itemOut = (r) => ({
    id: r.id,
    feedId: r.sub_id,
    feedTitle: decodeEntities(r.feed_title),
    title: decodeEntities(r.title),
    author: decodeEntities(r.author || ''),
    url: r.url,
    excerpt: excerpt(r.summary),
    published: r.published,
    read: !!r.is_read,
    starred: !!r.starred,
  });

  const SELECT_ITEM = `SELECT i.id, i.feed_id, sub.folder_id, sub.id AS sub_id, COALESCE(sub.title, f.title) AS feed_title,
    i.title, i.author, i.url, i.summary, i.published, COALESCE(s.is_read, 0) AS is_read, COALESCE(s.starred, 0) AS starred`;

  // The story, only if this person follows its feed or has starred it.
  const visibleItem = (uid, itemId) =>
    db
      .prepare(`${SELECT_ITEM} ${FROM_ITEMS} WHERE i.id = :i AND (sub.id IS NOT NULL OR s.starred = 1)`)
      .get({ u: uid, i: itemId });

  // ----- Feeds, folders and totals -----

  api.get('/feeds', (req, res) => {
    const uid = req.user.id;
    const folders = db.prepare('SELECT id, name FROM folders WHERE user_id = ? ORDER BY position, name').all(uid);
    const feeds = db
      .prepare(
        `SELECT sub.id, sub.folder_id, sub.title, f.xml_url, f.html_url, f.last_fetched, f.last_error,
           (SELECT COUNT(*) FROM items i LEFT JOIN item_state s ON s.item_id = i.id AND s.user_id = sub.user_id
            WHERE i.feed_id = sub.feed_id AND COALESCE(s.is_read, 0) = 0 AND COALESCE(s.is_muted, 0) = 0) AS unread
         FROM subscriptions sub JOIN feeds f ON f.id = sub.feed_id
         WHERE sub.user_id = ? ORDER BY sub.position, sub.id`
      )
      .all(uid)
      .map((f) => ({
        id: f.id,
        folderId: f.folder_id,
        title: f.title,
        xmlUrl: f.xml_url,
        htmlUrl: f.html_url || '',
        lastFetched: f.last_fetched,
        lastError: f.last_error,
        unread: f.unread,
      }));

    // Refresh quietly in the background when everyone's feeds have gone stale.
    if (Date.now() - lastAutoRefresh > REFRESH_MINUTES * 60_000) {
      lastAutoRefresh = Date.now();
      runRefresh().catch((e) => console.error('Refresh failed', e));
    }

    res.json({
      version: VERSION,
      saved: db
        .prepare('SELECT id, query, field, include_muted FROM saved_searches WHERE user_id = ? ORDER BY position, id')
        .all(uid)
        .map((s) => ({ id: s.id, query: s.query, field: s.field, includeMuted: !!s.include_muted })),
      user: { username: req.user.username, isAdmin: req.user.isAdmin },
      totals: {
        unread: feeds.reduce((n, f) => n + f.unread, 0),
        starred: db.prepare('SELECT COUNT(*) AS n FROM item_state WHERE user_id = ? AND starred = 1').get(uid).n,
      },
      folders: folders.map((fo) => ({
        id: fo.id,
        name: fo.name,
        unread: feeds.filter((f) => f.folderId === fo.id).reduce((s, f) => s + f.unread, 0),
        feeds: feeds.filter((f) => f.folderId === fo.id),
      })),
      unfiled: feeds.filter((f) => f.folderId == null),
      mutes: db
        .prepare(
          `SELECT m.id, m.phrase, m.whole_word, m.folder_id, sub.id AS sub_id FROM mutes m
           LEFT JOIN subscriptions sub ON sub.feed_id = m.feed_id AND sub.user_id = m.user_id
           WHERE m.user_id = ? ORDER BY m.phrase`
        )
        .all(uid)
        .map((m) => ({ id: m.id, phrase: m.phrase, wholeWord: !!m.whole_word, feedId: m.sub_id, folderId: m.folder_id })),
    });
  });
  let lastAutoRefresh = Date.now();

  api.post('/folders', (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 80);
    if (!name) return res.status(400).json({ error: 'Folder name is required' });
    try {
      const r = db
        .prepare('INSERT INTO folders (user_id, name, position) VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM folders WHERE user_id = ?))')
        .run(req.user.id, name, req.user.id);
      res.status(201).json({ id: Number(r.lastInsertRowid), name });
    } catch {
      res.status(409).json({ error: 'A folder with that name already exists' });
    }
  });

  api.patch('/folders/:id', (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 80);
    if (!name) return res.status(400).json({ error: 'Folder name is required' });
    try {
      db.prepare('UPDATE folders SET name = ? WHERE id = ? AND user_id = ?').run(name, num(req.params.id), req.user.id);
    } catch {
      return res.status(409).json({ error: 'A folder with that name already exists' });
    }
    res.status(204).end();
  });

  api.delete('/folders/:id', (req, res) => {
    db.prepare('DELETE FROM folders WHERE id = ? AND user_id = ?').run(num(req.params.id), req.user.id); // feeds fall back to "unfiled"
    res.status(204).end();
  });

  api.post(
    '/feeds',
    wrap(async (req, res) => {
      const uid = req.user.id;
      let url = String(req.body?.url || '').trim();
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
      try {
        new URL(url);
      } catch {
        return res.status(400).json({ error: 'That does not look like a web address' });
      }
      if (db.prepare('SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = ?').get(uid).n >= MAX_FEEDS) {
        return res.status(403).json({ error: `You can follow up to ${MAX_FEEDS} feeds` });
      }
      const folderId = req.body?.folderId ? num(req.body.folderId) : null;
      if (folderId && !ownsFolder(uid, folderId)) return res.status(400).json({ error: 'Unknown folder' });

      let feed = db.prepare('SELECT * FROM feeds WHERE xml_url = ?').get(url);
      let parsed = null;
      let foundAt = null;
      if (!feed) {
        let found;
        try {
          found = await resolveFeed(url); // also works when given a site address instead of the feed's
        } catch (e) {
          return res.status(422).json({ error: `Could not read that feed: ${e.message}` });
        }
        parsed = found.parsed;
        if (found.url !== url) foundAt = found.url;
        feed = db.prepare('SELECT * FROM feeds WHERE xml_url = ?').get(found.url);
        if (feed) parsed = null; // someone already follows it; it is already filled
        else {
          db.prepare('INSERT OR IGNORE INTO feeds (xml_url, html_url, title, last_fetched) VALUES (?, ?, ?, ?)').run(found.url, parsed.htmlUrl || '', (parsed.title || found.url).slice(0, 200), Date.now());
          feed = db.prepare('SELECT * FROM feeds WHERE xml_url = ?').get(found.url);
        }
      }
      if (db.prepare('SELECT 1 FROM subscriptions WHERE user_id = ? AND feed_id = ?').get(uid, feed.id)) {
        return res.status(409).json({ error: 'You already follow that feed' });
      }
      const title = String(req.body?.title || feed.title || url).trim().slice(0, 200);
      const r = db
        .prepare(
          `INSERT INTO subscriptions (user_id, feed_id, folder_id, title, position)
           VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM subscriptions WHERE user_id = ?))`
        )
        .run(uid, feed.id, folderId, title, uid);
      if (parsed) await refreshFeed(db, feed, RETENTION_DAYS); // first fill; existing feeds already have stories
      await recheckMutes(db, uid);
      res.status(201).json({ id: Number(r.lastInsertRowid), feedUrl: foundAt });
    })
  );

  // A feed that stopped working: look for where the site's feed lives now.
  api.post(
    '/feeds/:id/rediscover',
    wrap(async (req, res) => {
      const uid = req.user.id;
      const sub = ownsSub(uid, num(req.params.id));
      if (!sub) return res.status(404).json({ error: 'Not found' });
      const feed = db.prepare('SELECT * FROM feeds WHERE id = ?').get(sub.feed_id);
      let start = feed.html_url || '';
      try { new URL(start); } catch { start = new URL(feed.xml_url).origin + '/'; }
      let found;
      try {
        found = await resolveFeed(start);
      } catch (e) {
        return res.status(422).json({ error: e.message });
      }
      if (found.url === feed.xml_url) return res.status(422).json({ error: 'The feed address is already the one the site advertises, so the site itself may be down or blocking us' });
      const existing = db.prepare('SELECT * FROM feeds WHERE xml_url = ?').get(found.url);
      let target = feed;
      if (existing) {
        if (db.prepare('SELECT 1 FROM subscriptions WHERE user_id = ? AND feed_id = ?').get(uid, existing.id)) {
          return res.status(409).json({ error: 'You already follow the new address of this feed. You can remove this old one.' });
        }
        db.prepare('UPDATE subscriptions SET feed_id = ? WHERE id = ?').run(existing.id, sub.id);
        db.prepare('UPDATE mutes SET feed_id = ? WHERE user_id = ? AND feed_id = ?').run(existing.id, uid, feed.id);
        target = existing;
      } else {
        db.prepare('UPDATE feeds SET xml_url = ?, last_error = NULL, html_url = COALESCE(NULLIF(?, \'\'), html_url) WHERE id = ?').run(found.url, found.parsed.htmlUrl || '', feed.id);
        target = { ...feed, xml_url: found.url };
      }
      const r = await refreshFeed(db, target, RETENTION_DAYS);
      await recheckMutes(db, uid);
      res.json({ url: found.url, added: r.added || 0 });
    })
  );

  api.patch('/feeds/:id', async (req, res) => {
    const uid = req.user.id;
    const sub = ownsSub(uid, num(req.params.id));
    if (!sub) return res.status(404).json({ error: 'Not found' });
    const title = req.body?.title !== undefined ? String(req.body.title).trim().slice(0, 200) || sub.title : sub.title;
    let folderId = sub.folder_id;
    if (req.body?.folderId !== undefined) {
      folderId = req.body.folderId ? num(req.body.folderId) : null;
      if (folderId && !ownsFolder(uid, folderId)) return res.status(400).json({ error: 'Unknown folder' });
    }
    const moved = folderId !== sub.folder_id;
    db.prepare(
      `UPDATE subscriptions SET title = ?, folder_id = ?,
         position = CASE WHEN ? THEN (SELECT COALESCE(MAX(position), 0) + 1 FROM subscriptions WHERE user_id = ?) ELSE position END
       WHERE id = ?`
    ).run(title, folderId, moved ? 1 : 0, uid, sub.id);
    if (moved) await recheckMutes(db, uid);
    res.status(204).end();
  });

  api.delete('/feeds/:id', (req, res) => {
    const uid = req.user.id;
    const sub = ownsSub(uid, num(req.params.id));
    if (!sub) return res.status(204).end();
    db.prepare('DELETE FROM subscriptions WHERE id = ?').run(sub.id);
    db.prepare('DELETE FROM mutes WHERE user_id = ? AND feed_id = ?').run(uid, sub.feed_id);
    dropOrphanFeeds();
    res.status(204).end();
  });

  api.post(
    '/feeds/:id/refresh',
    wrap(async (req, res) => {
      const sub = ownsSub(req.user.id, num(req.params.id));
      if (!sub) return res.status(404).json({ error: 'Not found' });
      res.json(await refreshFeed(db, db.prepare('SELECT * FROM feeds WHERE id = ?').get(sub.feed_id), RETENTION_DAYS));
    })
  );

  // Refreshes this person's feeds, at most once a minute.
  api.post(
    '/refresh',
    wrap(async (req, res) => {
      if (!refreshLimit.take(`u${req.user.id}`)) return res.json({ feeds: 0, added: 0, throttled: true });
      res.json(await runRefresh({ userId: req.user.id }));
    })
  );

  api.put('/order', (req, res) => {
    const uid = req.user.id;
    const { folders = [], feeds = {} } = req.body || {};
    const setFolder = db.prepare('UPDATE folders SET position = ? WHERE id = ? AND user_id = ?');
    const setSub = db.prepare('UPDATE subscriptions SET position = ? WHERE id = ? AND user_id = ?');
    db.exec('BEGIN');
    try {
      folders.forEach((fid, i) => setFolder.run(i + 1, num(fid), uid));
      for (const list of Object.values(feeds)) list.forEach((sid, i) => setSub.run(i + 1, num(sid), uid));
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return res.status(400).json({ error: e.message });
    }
    res.status(204).end();
  });

  // ----- OPML import and export -----

  api.post('/import', (req, res) => {
    const uid = req.user.id;
    let groups;
    try {
      groups = parseOpml(String(req.body || ''));
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    let folders = 0;
    let feeds = 0;
    let skipped = 0;
    let have = db.prepare('SELECT COUNT(*) AS n FROM subscriptions WHERE user_id = ?').get(uid).n;
    db.exec('BEGIN');
    try {
      const findFolder = db.prepare('SELECT id FROM folders WHERE user_id = ? AND name = ?');
      const newFolder = db.prepare('INSERT INTO folders (user_id, name, position) VALUES (?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM folders WHERE user_id = ?))');
      const addFeed = db.prepare('INSERT OR IGNORE INTO feeds (xml_url, html_url, title) VALUES (?, ?, ?)');
      const findFeed = db.prepare('SELECT id FROM feeds WHERE xml_url = ?');
      const addSub = db.prepare(
        `INSERT OR IGNORE INTO subscriptions (user_id, feed_id, folder_id, title, position)
         VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM subscriptions WHERE user_id = ?))`
      );
      for (const g of groups) {
        let fid = findFolder.get(uid, g.name.slice(0, 80))?.id;
        if (!fid) {
          fid = Number(newFolder.run(uid, g.name.slice(0, 80), uid).lastInsertRowid);
          folders++;
        }
        for (const f of g.feeds) {
          if (!/^https?:\/\//i.test(f.xmlUrl) || have >= MAX_FEEDS) { skipped++; continue; }
          const title = (f.title || f.xmlUrl).slice(0, 200);
          addFeed.run(f.xmlUrl, f.htmlUrl || '', title);
          const feedId = findFeed.get(f.xmlUrl).id;
          const r = addSub.run(uid, feedId, fid, title, uid);
          if (r.changes) { feeds++; have++; } else skipped++;
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return res.status(500).json({ error: e.message });
    }
    runRefresh({ unfetched: true }).catch((e) => console.error('Import refresh failed', e)); // fills in as feeds respond
    res.json({ folders, feeds, skipped });
  });

  api.get('/export', (req, res) => {
    const uid = req.user.id;
    const subsIn = (folderId) =>
      db
        .prepare(
          `SELECT sub.title, f.xml_url, f.html_url FROM subscriptions sub JOIN feeds f ON f.id = sub.feed_id
           WHERE sub.user_id = ? AND sub.folder_id ${folderId == null ? 'IS NULL' : '= ?'} ORDER BY sub.position, sub.id`
        )
        .all(...(folderId == null ? [uid] : [uid, folderId]));
    const folders = db.prepare('SELECT id, name FROM folders WHERE user_id = ? ORDER BY position, name').all(uid).map((f) => ({ name: f.name, feeds: subsIn(f.id) }));
    const loose = subsIn(null);
    if (loose.length) folders.push({ name: 'Unsorted', feeds: loose });
    res.type('text/x-opml').attachment('therewasthis.opml').send(buildOpml(folders));
  });

  // ----- Saved searches (listed under Sections) -----
  const SEARCH_FIELDS = ['all', 'title', 'content'];
  api.post('/searches', (req, res) => {
    const uid = req.user.id;
    const query = String(req.body?.query || '').trim().slice(0, 200);
    if (query.length < 2) return res.status(400).json({ error: 'Type a word or phrase to save' });
    const count = db.prepare('SELECT COUNT(*) AS n FROM saved_searches WHERE user_id = ?').get(uid).n;
    if (count >= 50) return res.status(400).json({ error: 'You can save up to 50 searches' });
    const field = SEARCH_FIELDS.includes(req.body?.field) ? req.body.field : 'all';
    const r = db
      .prepare(
        `INSERT INTO saved_searches (user_id, query, field, include_muted, position, created)
         VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM saved_searches WHERE user_id = ?), ?)`
      )
      .run(uid, query, field, req.body?.includeMuted === false ? 0 : 1, uid, Date.now());
    res.status(201).json({ id: Number(r.lastInsertRowid) });
  });

  api.delete('/searches/:id', (req, res) => {
    db.prepare('DELETE FROM saved_searches WHERE id = ? AND user_id = ?').run(num(req.params.id), req.user.id);
    res.status(204).end();
  });

  // ----- Items -----

  api.get('/items', (req, res) => {
    const uid = req.user.id;
    const scopeText = String(req.query.scope || '');
    if (scopeText === 'muted' || scopeText.startsWith('muted:')) {
      // Everything your filters are hiding, newest first, from the feeds you follow.
      // "muted:feed:ID" or "muted:folder:ID" narrows it to one feed or section.
      const mutes = loadMutes(db, uid);
      if (!mutes.length) return res.json({ items: [], hidden: 0 });
      const now = Date.now();
      const all = db
        .prepare(`${SELECT_ITEM} ${FROM_ITEMS} WHERE sub.id IS NOT NULL AND i.published >= :since AND i.published <= :now ORDER BY i.published DESC LIMIT 2000`)
        .all({ u: uid, since: now - 14 * 864e5, now });
      attachBodies(db, all);
      const [, within, withinId] = scopeText.split(':');
      let held = uniqueByLink(all.filter((r) => isMuted(r, mutes)));
      if (within === 'feed') held = held.filter((r) => r.feed_id === num(withinId));
      if (within === 'folder') held = held.filter((r) => r.folder_id === num(withinId));
      return res.json({
        items: held.slice(0, 500).map((r) => ({ ...itemOut(r), mutedBy: [...new Set(matchingMutes(r, mutes).map((m) => m.phrase))] })),
        hidden: 0,
      });
    }
    if (req.query.scope === 'top') {
      // The most talked-about unread stories from the last two days: five per section,
      // ranked by how many other feeds cover the same story.
      const mutes = loadMutes(db, uid);
      const now = Date.now();
      const rows = db
        .prepare(
          `${SELECT_ITEM} ${FROM_ITEMS} WHERE sub.id IS NOT NULL AND COALESCE(s.is_read, 0) = 0 AND COALESCE(s.is_muted, 0) = 0
           AND i.published BETWEEN :from AND :now ORDER BY i.published DESC LIMIT 150`
        )
        .all({ u: uid, from: now - 2 * 864e5, now });
      attachBodies(db, rows);
      const candidates = uniqueByLink(rows).filter((r) => !isMuted(r, mutes));
      const folderRows = db.prepare('SELECT id, name FROM folders WHERE user_id = ? ORDER BY position, name').all(uid);
      const folderName = new Map(folderRows.map((f) => [f.id, f.name]));
      const folderOrder = new Map(folderRows.map((f, i) => [f.id, i]));
      const cover = coverageCounts(db, uid, candidates.map((r) => ({ id: r.id, feed_id: r.feed_id, title: r.title, published: r.published })));
      const bySection = new Map();
      for (const r of candidates) {
        const key = r.folder_id == null ? 'unfiled' : r.folder_id;
        if (!bySection.has(key)) bySection.set(key, []);
        bySection.get(key).push({ r, coverage: cover.get(r.id) || 0 });
      }
      const keys = [...bySection.keys()].sort(
        (a, b) => (a === 'unfiled') - (b === 'unfiled') || (folderOrder.get(a) ?? 0) - (folderOrder.get(b) ?? 0)
      );
      const items = [];
      for (const key of keys) {
        const section = key === 'unfiled' ? 'Unfiled' : folderName.get(key) || 'Section';
        const top = bySection
          .get(key)
          .sort((a, b) => b.coverage - a.coverage || b.r.published - a.r.published)
          .slice(0, 5);
        for (const { r, coverage } of top) items.push({ ...itemOut(r), section, coverage });
      }
      return res.json({ items, hidden: 0 });
    }
    if (String(req.query.scope || '').startsWith('search:')) {
      const q = String(req.query.scope).slice(7).trim().slice(0, 200);
      if (!q) return res.json({ items: [], hidden: 0 });
      const mutes = loadMutes(db, uid);
      const all = db
        .prepare(`${SELECT_ITEM} ${FROM_ITEMS} WHERE sub.id IS NOT NULL AND i.published <= ${Date.now()} ORDER BY i.published DESC LIMIT 4000`)
        .all({ u: uid });
      attachBodies(db, all);
      // Muted stories are included, tagged with the keyword(s) that hide them elsewhere.
      const hideMuted = req.query.muted === '0'; // the search form's "include muted stories" box
      const field = ['title', 'content'].includes(req.query.in) ? req.query.in : 'all';
      const found = uniqueByLink(all.filter((r) => matchesQuery(r, q, field) && (!hideMuted || !isMuted(r, mutes))));
      return res.json({
        items: found.slice(0, 200).map((r) => {
          const by = [...new Set(matchingMutes(r, mutes).map((m) => m.phrase))];
          return by.length ? { ...itemOut(r), mutedBy: by } : itemOut(r);
        }),
        hidden: 0,
      });
    }
    const scope = scopeSql(req.query.scope);
    const rows = db
      .prepare(`${SELECT_ITEM} ${FROM_ITEMS} WHERE ${scope.sql.replace(/\?/g, ':p')} ORDER BY i.published DESC LIMIT 400`)
      .all({ u: uid, ...(scope.params.length ? { p: scope.params[0] } : {}) });
    const mutes = loadMutes(db, uid);
    attachBodies(db, rows);
    const unmuted = rows.filter((r) => !isMuted(r, mutes));
    const kept = uniqueByLink(unmuted);
    res.json({ items: kept.slice(0, 200).map(itemOut), hidden: rows.length - unmuted.length });
  });

  api.get('/items/:id', (req, res) => {
    const uid = req.user.id;
    const r = visibleItem(uid, num(req.params.id));
    if (!r) return res.status(404).json({ error: 'Not found' });
    res.json({ ...itemOut(r), related: findRelated(db, uid, { id: r.id, feed_id: r.feed_id, title: r.title, published: r.published }) });
  });

  api.get(
    '/items/:id/reader',
    wrap(async (req, res) => {
      if (!visibleItem(req.user.id, num(req.params.id))) return res.status(404).json({ error: 'Not found' });
      const out = await readerView(db, num(req.params.id));
      if (!out) return res.status(404).json({ error: 'Not found' });
      res.json(out);
    })
  );

  const setState = (uid, itemId, column, value) =>
    db
      .prepare(`INSERT INTO item_state (user_id, item_id, ${column}) VALUES (?, ?, ?) ON CONFLICT(user_id, item_id) DO UPDATE SET ${column} = excluded.${column}`)
      .run(uid, itemId, value);

  api.post('/items/:id/read', (req, res) => {
    if (!visibleItem(req.user.id, num(req.params.id))) return res.status(404).json({ error: 'Not found' });
    setState(req.user.id, num(req.params.id), 'is_read', req.body?.read === false ? 0 : 1);
    res.status(204).end();
  });

  api.post('/items/:id/star', (req, res) => {
    if (!visibleItem(req.user.id, num(req.params.id))) return res.status(404).json({ error: 'Not found' });
    setState(req.user.id, num(req.params.id), 'starred', req.body?.starred ? 1 : 0);
    res.status(204).end();
  });

  api.post('/read-all', (req, res) => {
    const uid = req.user.id;
    const raw = String(req.body?.scope || 'all');
    const scope = raw === 'unread' ? scopeSql('all') : scopeSql(raw);
    if (raw === 'starred') return res.json({ marked: 0 });
    // Only folders, feeds and All stories can be marked read in one go.
    if (raw.startsWith('muted') || raw === 'top' || raw.startsWith('search:')) {
      return res.status(400).json({ error: 'Mark read works on folders, feeds and all stories' });
    }
    const r = db
      .prepare(
        `INSERT INTO item_state (user_id, item_id, is_read)
         SELECT :u, i.id, 1 ${FROM_ITEMS} WHERE ${scope.sql.replace(/\?/g, ':p')} AND COALESCE(s.is_muted, 0) = 0
         ON CONFLICT(user_id, item_id) DO UPDATE SET is_read = 1 WHERE is_read = 0`
      )
      .run({ u: uid, ...(scope.params.length ? { p: scope.params[0] } : {}) });
    res.json({ marked: Number(r.changes) });
  });

  // ----- Mute filters -----

  api.post('/mutes', async (req, res) => {
    const uid = req.user.id;
    const phrase = String(req.body?.phrase || '').trim().slice(0, 100);
    if (phrase.length < 2) return res.status(400).json({ error: 'Enter at least two characters' });
    if (db.prepare('SELECT COUNT(*) AS n FROM mutes WHERE user_id = ?').get(uid).n >= MAX_MUTES) return res.status(403).json({ error: 'That is the most mute filters allowed' });
    let feedId = null;
    let folderId = null;
    if (req.body?.folderId) {
      folderId = num(req.body.folderId);
      if (!ownsFolder(uid, folderId)) return res.status(400).json({ error: 'Unknown folder' });
    } else if (req.body?.feedId) {
      const sub = ownsSub(uid, num(req.body.feedId));
      if (!sub) return res.status(400).json({ error: 'Unknown feed' });
      feedId = sub.feed_id;
    }
    const r = db.prepare('INSERT INTO mutes (user_id, phrase, whole_word, feed_id, folder_id, created) VALUES (?, ?, ?, ?, ?, ?)').run(uid, phrase, req.body?.wholeWord === false ? 0 : 1, feedId, folderId, Date.now());
    res.status(201).json({ id: Number(r.lastInsertRowid), hidden: await recheckMutes(db, uid) });
  });

  // How much each filter has hidden among the last two weeks of stories from feeds you follow.
  api.get('/mutes/stats', (req, res) => {
    const uid = req.user.id;
    const DAYS = 14;
    const mutes = loadMutes(db, uid);
    const perMute = Object.fromEntries(mutes.map((m) => [m.id, 0]));
    let total = 0;
    if (mutes.length) {
      const rows = db
        .prepare(
          `SELECT i.id, i.feed_id, sub.folder_id, i.title, i.author, i.summary
           FROM items i JOIN subscriptions sub ON sub.feed_id = i.feed_id AND sub.user_id = ?
           WHERE i.published >= ? ORDER BY i.published DESC LIMIT 8000`
        )
        .all(uid, Date.now() - DAYS * 864e5);
      for (const r of rows) {
        const hit = matchingMutes(r, mutes);
        if (hit.length) total++;
        for (const m of hit) perMute[m.id]++;
      }
    }
    res.json({ days: DAYS, total, perMute });
  });

  api.delete('/mutes/:id', async (req, res) => {
    db.prepare('DELETE FROM mutes WHERE id = ? AND user_id = ?').run(num(req.params.id), req.user.id);
    await recheckMutes(db, req.user.id); // stories it was hiding come back
    res.status(204).end();
  });

  app.use('/api', api);
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  // ----- Errors -----
  app.use((err, req, res, _next) => {
    console.error(err);
    res.status(err.status === 400 || err.type === 'entity.parse.failed' ? 400 : 500).json({ error: err.status === 400 ? 'Bad request' : 'Something went wrong on the server' });
  });

  return app;
}
