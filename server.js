import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './lib/db.js';
import { fetchFeed, refreshFeed, refreshAll } from './lib/feeds.js';
import { parseOpml, buildOpml } from './lib/opml.js';
import { excerpt, findRelated, isMuted, loadMutes, markMutedRead, readerView } from './lib/items.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = process.env.DATA_DIR || path.join(here, 'data');
const REFRESH_MINUTES = Number(process.env.REFRESH_MINUTES || 30);
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS || 120);
const PASSWORD = process.env.READER_PASSWORD || '';

export function createApp(db) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(express.text({ type: ['text/xml', 'application/xml', 'text/x-opml', 'text/plain'], limit: '5mb' }));

  // Lets a cron job trigger a refresh without the password: GET /cron/refresh?token=...
  const CRON_TOKEN = process.env.CRON_TOKEN || '';
  app.get('/cron/refresh', (req, res) => {
    const a = Buffer.from(String(req.query.token || ''));
    const b = Buffer.from(CRON_TOKEN);
    if (!CRON_TOKEN || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(404).end();
    app.locals.refresh().catch((e) => console.error('Cron refresh failed', e));
    res.json({ started: true });
  });

  // Optional HTTP basic auth. Set READER_PASSWORD before exposing the app beyond your own machine.
  if (PASSWORD) {
    const want = Buffer.from(PASSWORD);
    app.use((req, res, next) => {
      const [scheme, token] = (req.headers.authorization || '').split(' ');
      if (scheme === 'Basic' && token) {
        const given = Buffer.from(token, 'base64').toString().split(':').slice(1).join(':');
        const g = Buffer.from(given);
        if (g.length === want.length && crypto.timingSafeEqual(g, want)) return next();
      }
      res.set('WWW-Authenticate', 'Basic realm="There Was This"').status(401).end();
    });
  }

  app.use(express.static(path.join(here, 'public')));

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
  const id = (v) => Number(v);

  // Scope strings: all | unread | starred | feed:<id> | folder:<id>
  function scopeSql(scope = 'all') {
    const [type, rawId] = String(scope).split(':');
    if (type === 'unread') return { sql: 'i.is_read = 0', params: [] };
    if (type === 'starred') return { sql: 'i.starred = 1', params: [] };
    if (type === 'feed') return { sql: 'i.feed_id = ?', params: [id(rawId)] };
    if (type === 'folder') return { sql: 'i.feed_id IN (SELECT id FROM feeds WHERE folder_id = ?)', params: [id(rawId)] };
    return { sql: '1 = 1', params: [] };
  }

  const itemOut = (r) => ({
    id: r.id,
    feedId: r.feed_id,
    feedTitle: r.feed_title,
    title: r.title,
    author: r.author || '',
    url: r.url,
    excerpt: excerpt(r.summary),
    published: r.published,
    read: !!r.is_read,
    starred: !!r.starred,
  });

  // ----- Feeds, folders and totals -----

  app.get('/api/feeds', (req, res) => {
    const folders = db.prepare('SELECT id, name FROM folders ORDER BY position, name COLLATE NOCASE').all();
    const feeds = db
      .prepare(
        `SELECT f.id, f.folder_id, f.title, f.xml_url, f.html_url, f.last_fetched, f.last_error,
                (SELECT COUNT(*) FROM items i WHERE i.feed_id = f.id AND i.is_read = 0) AS unread
         FROM feeds f ORDER BY f.position, f.id`
      )
      .all()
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
    const totals = {
      unread: db.prepare('SELECT COUNT(*) AS n FROM items WHERE is_read = 0').get().n,
      starred: db.prepare('SELECT COUNT(*) AS n FROM items WHERE starred = 1').get().n,
    };
    res.json({
      totals,
      folders: folders.map((fo) => ({
        id: fo.id,
        name: fo.name,
        unread: feeds.filter((f) => f.folderId === fo.id).reduce((s, f) => s + f.unread, 0),
        feeds: feeds.filter((f) => f.folderId === fo.id),
      })),
      unfiled: feeds.filter((f) => f.folderId == null),
      mutes: db.prepare('SELECT id, phrase, whole_word, feed_id FROM mutes ORDER BY phrase').all().map((m) => ({
        id: m.id,
        phrase: m.phrase,
        wholeWord: !!m.whole_word,
        feedId: m.feed_id,
      })),
    });
  });

  app.post('/api/folders', (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Folder name is required' });
    try {
      const r = db.prepare('INSERT INTO folders (name, position) VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM folders))').run(name);
      res.status(201).json({ id: Number(r.lastInsertRowid), name });
    } catch {
      res.status(409).json({ error: 'A folder with that name already exists' });
    }
  });

  app.patch('/api/folders/:id', (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Folder name is required' });
    db.prepare('UPDATE folders SET name = ? WHERE id = ?').run(name, id(req.params.id));
    res.status(204).end();
  });

  app.delete('/api/folders/:id', (req, res) => {
    db.prepare('DELETE FROM folders WHERE id = ?').run(id(req.params.id)); // feeds fall back to "unfiled"
    res.status(204).end();
  });

  app.post(
    '/api/feeds',
    wrap(async (req, res) => {
      let url = String(req.body?.url || '').trim();
      if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
      try {
        new URL(url);
      } catch {
        return res.status(400).json({ error: 'That does not look like a web address' });
      }
      if (db.prepare('SELECT id FROM feeds WHERE xml_url = ?').get(url)) {
        return res.status(409).json({ error: 'You already follow that feed' });
      }
      let parsed;
      try {
        parsed = await fetchFeed(url);
      } catch (e) {
        return res.status(422).json({ error: `Could not read that feed: ${e.message}` });
      }
      const folderId = req.body?.folderId ? id(req.body.folderId) : null;
      const r = db
        .prepare('INSERT INTO feeds (folder_id, title, xml_url, html_url, last_fetched, position) VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM feeds))')
        .run(folderId, (req.body?.title || parsed.title || url).trim(), url, parsed.htmlUrl || '', Date.now());
      const feed = db.prepare('SELECT * FROM feeds WHERE id = ?').get(Number(r.lastInsertRowid));
      await refreshFeed(db, feed, RETENTION_DAYS);
      res.status(201).json({ id: feed.id });
    })
  );

  app.patch('/api/feeds/:id', (req, res) => {
    const f = db.prepare('SELECT * FROM feeds WHERE id = ?').get(id(req.params.id));
    if (!f) return res.status(404).json({ error: 'Not found' });
    const title = req.body?.title !== undefined ? String(req.body.title).trim() || f.title : f.title;
    const folderId = req.body?.folderId !== undefined ? (req.body.folderId ? id(req.body.folderId) : null) : f.folder_id;
    const moved = folderId !== f.folder_id;
    db.prepare('UPDATE feeds SET title = ?, folder_id = ?, position = CASE WHEN ? THEN (SELECT COALESCE(MAX(position), 0) + 1 FROM feeds) ELSE position END WHERE id = ?')
      .run(title, folderId, moved ? 1 : 0, f.id);
    res.status(204).end();
  });

  app.delete('/api/feeds/:id', (req, res) => {
    db.prepare('DELETE FROM feeds WHERE id = ?').run(id(req.params.id));
    res.status(204).end();
  });

  app.post(
    '/api/feeds/:id/refresh',
    wrap(async (req, res) => {
      const f = db.prepare('SELECT * FROM feeds WHERE id = ?').get(id(req.params.id));
      if (!f) return res.status(404).json({ error: 'Not found' });
      res.json(await refreshFeed(db, f, RETENTION_DAYS));
    })
  );

  // Refresh runs queue one after another, so each one reads the feed list as it is when it starts.
  let queue = Promise.resolve();
  const runRefresh = () => {
    const run = queue.then(() => refreshAll(db, RETENTION_DAYS));
    queue = run.catch(() => {});
    return run;
  };
  app.post('/api/refresh', wrap(async (req, res) => res.json(await runRefresh())));
  app.locals.refresh = runRefresh;

  // Hosts like GoDaddy idle the app between visits, so timers can't be relied on.
  // Opening the reader refreshes feeds in the background if the last refresh is stale.
  let lastRefresh = 0;
  app.use('/api/feeds', (req, res, next) => {
    if (req.method === 'GET' && Date.now() - lastRefresh > REFRESH_MINUTES * 60_000) {
      lastRefresh = Date.now();
      runRefresh().catch((e) => console.error('Refresh failed', e));
    }
    next();
  });

  // Save a new manual order. body: { folders: [folderId...], feeds: { "<folderId>|unfiled": [feedId...] } }
  app.put('/api/order', (req, res) => {
    const { folders = [], feeds = {} } = req.body || {};
    const setFolder = db.prepare('UPDATE folders SET position = ? WHERE id = ?');
    const setFeed = db.prepare('UPDATE feeds SET position = ? WHERE id = ?');
    db.exec('BEGIN');
    try {
      folders.forEach((fid, i) => setFolder.run(i + 1, id(fid)));
      for (const list of Object.values(feeds)) list.forEach((fid, i) => setFeed.run(i + 1, id(fid)));
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return res.status(400).json({ error: e.message });
    }
    res.status(204).end();
  });

  // ----- OPML import and export -----

  app.post('/api/import', (req, res) => {
    let groups;
    try {
      groups = parseOpml(String(req.body || ''));
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    let folders = 0;
    let feeds = 0;
    let skipped = 0;
    db.exec('BEGIN');
    try {
      const findFolder = db.prepare('SELECT id FROM folders WHERE name = ?');
      const newFolder = db.prepare('INSERT INTO folders (name, position) VALUES (?, (SELECT COALESCE(MAX(position), 0) + 1 FROM folders))');
      const newFeed = db.prepare('INSERT OR IGNORE INTO feeds (folder_id, title, xml_url, html_url, position) VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM feeds))');
      for (const g of groups) {
        let fid = findFolder.get(g.name)?.id;
        if (!fid) {
          fid = Number(newFolder.run(g.name).lastInsertRowid);
          folders++;
        }
        for (const f of g.feeds) {
          const r = newFeed.run(fid, f.title || f.xmlUrl, f.xmlUrl, f.htmlUrl);
          if (r.changes) feeds++;
          else skipped++;
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      return res.status(500).json({ error: e.message });
    }
    runRefresh(); // fetch in the background; the library fills in as feeds respond
    res.json({ folders, feeds, skipped });
  });

  app.get('/api/export', (req, res) => {
    const folders = db.prepare('SELECT id, name FROM folders ORDER BY position, name').all().map((f) => ({
      name: f.name,
      feeds: db.prepare('SELECT title, xml_url, html_url FROM feeds WHERE folder_id = ? ORDER BY position, id').all(f.id).map((x) => ({
        title: x.title,
        xml_url: x.xml_url,
        html_url: x.html_url,
      })),
    }));
    res.type('text/x-opml').attachment('therewasthis.opml').send(buildOpml(folders));
  });

  // ----- Items -----

  app.get('/api/items', (req, res) => {
    const scope = scopeSql(req.query.scope);
    const rows = db
      .prepare(
        `SELECT i.id, i.feed_id, f.title AS feed_title, i.title, i.author, i.url, i.summary, i.published, i.is_read, i.starred
         FROM items i JOIN feeds f ON f.id = i.feed_id
         WHERE ${scope.sql}
         ORDER BY i.published DESC LIMIT 400`
      )
      .all(...scope.params);
    const mutes = loadMutes(db);
    res.json({ items: rows.filter((r) => !isMuted(r, mutes)).slice(0, 200).map(itemOut) });
  });

  app.get('/api/items/:id', (req, res) => {
    const r = db
      .prepare(
        `SELECT i.*, f.title AS feed_title FROM items i JOIN feeds f ON f.id = i.feed_id WHERE i.id = ?`
      )
      .get(id(req.params.id));
    if (!r) return res.status(404).json({ error: 'Not found' });
    res.json({ ...itemOut(r), related: findRelated(db, { id: r.id, feed_id: r.feed_id, title: r.title, published: r.published }) });
  });

  app.get(
    '/api/items/:id/reader',
    wrap(async (req, res) => {
      const out = await readerView(db, id(req.params.id));
      if (!out) return res.status(404).json({ error: 'Not found' });
      res.json(out);
    })
  );

  app.post('/api/items/:id/read', (req, res) => {
    db.prepare('UPDATE items SET is_read = ? WHERE id = ?').run(req.body?.read === false ? 0 : 1, id(req.params.id));
    res.status(204).end();
  });

  app.post('/api/items/:id/star', (req, res) => {
    db.prepare('UPDATE items SET starred = ? WHERE id = ?').run(req.body?.starred ? 1 : 0, id(req.params.id));
    res.status(204).end();
  });

  app.post('/api/read-all', (req, res) => {
    const scope = scopeSql(req.body?.scope);
    const r = db.prepare(`UPDATE items SET is_read = 1 WHERE is_read = 0 AND id IN (SELECT i.id FROM items i WHERE ${scope.sql})`).run(...scope.params);
    res.json({ marked: Number(r.changes) });
  });

  // ----- Mute filters -----

  app.post('/api/mutes', (req, res) => {
    const phrase = String(req.body?.phrase || '').trim();
    if (phrase.length < 2) return res.status(400).json({ error: 'Enter at least two characters' });
    const feedId = req.body?.feedId ? id(req.body.feedId) : null;
    const wholeWord = req.body?.wholeWord === false ? 0 : 1;
    const r = db.prepare('INSERT INTO mutes (phrase, whole_word, feed_id, created) VALUES (?, ?, ?, ?)').run(phrase, wholeWord, feedId, Date.now());
    const hidden = markMutedRead(db);
    res.status(201).json({ id: Number(r.lastInsertRowid), hidden });
  });

  app.delete('/api/mutes/:id', (req, res) => {
    db.prepare('DELETE FROM mutes WHERE id = ?').run(id(req.params.id));
    res.status(204).end();
  });

  // ----- Errors -----
  app.use((err, req, res, _next) => {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong on the server' });
  });

  return app;
}
