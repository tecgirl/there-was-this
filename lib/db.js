// Prefer Node's built-in SQLite (Node 22.5+). If the host's Node is older, fall back to better-sqlite3,
// which has the same calls for everything this app uses.
let Database;
try {
  if (process.env.SQLITE_DRIVER === 'better-sqlite3') throw new Error('forced');
  ({ DatabaseSync: Database } = await import('node:sqlite'));
} catch {
  Database = (await import('better-sqlite3')).default;
}
import fs from 'node:fs';
import path from 'node:path';

// One SQLite file holds everything: folders, feeds, items, mute rules and cached reader views.
export function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS folders (
      id       INTEGER PRIMARY KEY,
      name     TEXT NOT NULL UNIQUE,
      position INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS feeds (
      id           INTEGER PRIMARY KEY,
      folder_id    INTEGER REFERENCES folders(id) ON DELETE SET NULL,
      title        TEXT NOT NULL,
      xml_url      TEXT NOT NULL UNIQUE,
      html_url     TEXT,
      last_fetched INTEGER,
      last_error   TEXT
    );

    CREATE TABLE IF NOT EXISTS items (
      id        INTEGER PRIMARY KEY,
      feed_id   INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
      guid      TEXT NOT NULL,
      url       TEXT,
      title     TEXT NOT NULL,
      author    TEXT,
      summary   TEXT,
      published INTEGER NOT NULL,
      fetched   INTEGER NOT NULL,
      is_read   INTEGER NOT NULL DEFAULT 0,
      starred   INTEGER NOT NULL DEFAULT 0,
      UNIQUE (feed_id, guid)
    );
    CREATE INDEX IF NOT EXISTS items_published ON items(published DESC);
    CREATE INDEX IF NOT EXISTS items_unread ON items(is_read, published DESC);

    CREATE TABLE IF NOT EXISTS mutes (
      id         INTEGER PRIMARY KEY,
      phrase     TEXT NOT NULL,
      whole_word INTEGER NOT NULL DEFAULT 1,
      feed_id    INTEGER REFERENCES feeds(id) ON DELETE CASCADE,
      created    INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reader_cache (
      item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
      title   TEXT,
      byline  TEXT,
      html    TEXT NOT NULL,
      fetched INTEGER NOT NULL
    );
  `);

  // Older databases predate manual feed ordering: add the column and keep the current A-Z order.
  const cols = db.prepare('PRAGMA table_info(feeds)').all().map((c) => c.name);
  if (!cols.includes('position')) {
    db.exec('ALTER TABLE feeds ADD COLUMN position INTEGER NOT NULL DEFAULT 0');
    db.exec(`UPDATE feeds SET position = (
      SELECT COUNT(*) FROM feeds f2
      WHERE f2.title COLLATE NOCASE < feeds.title COLLATE NOCASE
         OR (f2.title COLLATE NOCASE = feeds.title COLLATE NOCASE AND f2.id < feeds.id))`);
  }
  return db;
}
