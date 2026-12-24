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

// Feeds, their stories and cached reader views are shared by everyone who follows them, so each
// feed is fetched once. Everything personal (folders, subscriptions, read/starred state, mute
// filters) hangs off a user and is deleted with the account.
const SCHEMA = `
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id        INTEGER PRIMARY KEY,
    username  TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pass_hash TEXT NOT NULL,
    created   INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS folders (
    id       INTEGER PRIMARY KEY,
    user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name     TEXT NOT NULL COLLATE NOCASE,
    position INTEGER NOT NULL DEFAULT 0,
    UNIQUE (user_id, name)
  );

  CREATE TABLE IF NOT EXISTS feeds (
    id           INTEGER PRIMARY KEY,
    xml_url      TEXT NOT NULL UNIQUE,
    html_url     TEXT,
    title        TEXT NOT NULL,
    last_fetched INTEGER,
    last_error   TEXT
  );

  CREATE TABLE IF NOT EXISTS subscriptions (
    id        INTEGER PRIMARY KEY,
    user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    feed_id   INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
    title     TEXT NOT NULL,
    position  INTEGER NOT NULL DEFAULT 0,
    UNIQUE (user_id, feed_id)
  );
  CREATE INDEX IF NOT EXISTS subs_feed ON subscriptions(feed_id);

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
    UNIQUE (feed_id, guid)
  );
  CREATE INDEX IF NOT EXISTS items_feed ON items(feed_id, published DESC);
  CREATE INDEX IF NOT EXISTS items_published ON items(published DESC);

  CREATE TABLE IF NOT EXISTS item_state (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    is_read INTEGER NOT NULL DEFAULT 0,
    starred INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, item_id)
  );
  CREATE INDEX IF NOT EXISTS item_state_starred ON item_state(user_id, starred);

  CREATE TABLE IF NOT EXISTS mutes (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    phrase     TEXT NOT NULL,
    whole_word INTEGER NOT NULL DEFAULT 1,
    feed_id    INTEGER REFERENCES feeds(id) ON DELETE CASCADE,
    folder_id  INTEGER REFERENCES folders(id) ON DELETE CASCADE,
    created    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS saved_searches (
    id              INTEGER PRIMARY KEY,
    user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    query           TEXT NOT NULL,
    field           TEXT NOT NULL DEFAULT 'all',
    include_muted   INTEGER NOT NULL DEFAULT 1,
    position        INTEGER NOT NULL DEFAULT 0,
    created         INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS reader_cache (
    item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    title   TEXT,
    byline  TEXT,
    html    TEXT NOT NULL,
    text    TEXT NOT NULL DEFAULT '',
    fetched INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS fulltext_attempts (
    item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
    tried   INTEGER NOT NULL
  );
`;

export function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });

  // A database from the earlier single-user version has no accounts. Keep it as a backup and
  // start clean; the feed list can be re-imported from OPML.
  if (fs.existsSync(file)) {
    const probe = new Database(file);
    const hasFeeds = probe.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='feeds'").get();
    const hasUsers = probe.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get();
    probe.close();
    if (hasFeeds && !hasUsers) {
      const backup = `${file}.single-user.bak`;
      for (const ext of ['', '-wal', '-shm']) {
        if (fs.existsSync(file + ext)) fs.renameSync(file + ext, backup + ext);
      }
      console.warn(`Old single-user database moved to ${backup}. Starting with accounts; re-import your OPML.`);
    }
  }

  const db = new Database(file);
  // WAL is faster but needs a normal local disk. On a mounted private-storage folder, or when
  // JOURNAL_MODE says otherwise, use the plain rollback journal, which works everywhere.
  const mode = String(process.env.JOURNAL_MODE || (file.startsWith('/private/') ? 'DELETE' : 'WAL')).toUpperCase();
  db.exec(`PRAGMA journal_mode = ${mode === 'WAL' ? 'WAL' : 'DELETE'}`);
  db.exec(SCHEMA);
  // Databases created before folder-scoped mutes gain the column.
  if (!db.prepare('PRAGMA table_info(mutes)').all().some((c) => c.name === 'folder_id')) {
    db.exec('ALTER TABLE mutes ADD COLUMN folder_id INTEGER REFERENCES folders(id) ON DELETE CASCADE');
  }
  // Databases created before muted stories were flagged (instead of marked read) gain the flag.
  if (!db.prepare('PRAGMA table_info(item_state)').all().some((c) => c.name === 'is_muted')) {
    db.exec('ALTER TABLE item_state ADD COLUMN is_muted INTEGER NOT NULL DEFAULT 0');
  }
  // Databases created before search covered full articles gain the searchable text column.
  if (!db.prepare('PRAGMA table_info(reader_cache)').all().some((c) => c.name === 'text')) {
    db.exec("ALTER TABLE reader_cache ADD COLUMN text TEXT NOT NULL DEFAULT ''");
  }
  return db;
}
