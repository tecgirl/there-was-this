import { parseFeed } from './parse.js';
import { markMutedRead, USER_AGENT } from './items.js';

export async function fetchFeed(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'application/rss+xml, application/atom+xml, application/rdf+xml, application/xml;q=0.9, */*;q=0.5' },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseFeed(await res.text());
}

// Pulls one feed and stores anything new. Returns { added } or { error }.
export async function refreshFeed(db, feed, retentionDays) {
  const now = Date.now();
  const cutoff = now - retentionDays * 864e5;
  try {
    const parsed = await fetchFeed(feed.xml_url);
    const insert = db.prepare(
      `INSERT OR IGNORE INTO items (feed_id, guid, url, title, author, summary, published, fetched)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const newIds = [];
    db.exec('BEGIN');
    try {
      for (const it of parsed.items.slice(0, 200)) {
        if (it.published < cutoff) continue;
        const r = insert.run(feed.id, it.guid.slice(0, 500), it.url, it.title.slice(0, 400), it.author.slice(0, 200), it.summary.slice(0, 8000), it.published, now);
        if (r.changes) newIds.push(Number(r.lastInsertRowid));
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    db.prepare('UPDATE feeds SET last_fetched = ?, last_error = NULL WHERE id = ?').run(now, feed.id);
    markMutedRead(db, newIds);
    return { added: newIds.length };
  } catch (err) {
    const message = String(err?.message || err).slice(0, 300);
    db.prepare('UPDATE feeds SET last_fetched = ?, last_error = ? WHERE id = ?').run(now, message, feed.id);
    return { error: message };
  }
}

// Refreshes every feed, four at a time, then trims old unstarred stories.
export async function refreshAll(db, retentionDays, concurrency = 4) {
  const feeds = db.prepare('SELECT id, xml_url FROM feeds').all();
  let next = 0;
  let added = 0;
  const worker = async () => {
    while (next < feeds.length) {
      const feed = feeds[next++];
      const r = await refreshFeed(db, feed, retentionDays);
      added += r.added || 0;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, feeds.length) }, worker));
  db.prepare('DELETE FROM items WHERE starred = 0 AND published < ?').run(Date.now() - retentionDays * 864e5);
  return { feeds: feeds.length, added };
}
