import { parseFeed } from './parse.js';
import { fetchText } from './net.js';
import { decodeEntities, markMutedRead } from './items.js';

export async function fetchFeed(url) {
  const { text } = await fetchText(url, {
    accept: 'application/rss+xml, application/atom+xml, application/rdf+xml, application/xml;q=0.9, */*;q=0.5',
  });
  return parseFeed(text);
}


// Some feeds send stories without a usable headline. For those, read the headline from the
// article page itself (its social title, or its page title minus the site name).
export function headlineFromHtml(html) {
  const head = String(html || '').slice(0, 200_000);
  const meta = (key) => {
    const m = head.match(new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*>`, 'i'));
    const c = m && m[0].match(/content=("([^"]*)"|'([^']*)')/i);
    return c ? decodeEntities(c[2] ?? c[3]).trim() : '';
  };
  const og = meta('og:title') || meta('twitter:title');
  if (og) return og;
  const t = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!t) return '';
  let title = decodeEntities(t[1]).replace(/\s+/g, ' ').trim();
  const parts = title.split(/\s+[|\u2013\u2014-]\s+/);
  if (parts.length > 1 && parts[0].length >= parts[parts.length - 1].length) title = parts.slice(0, -1).join(' - ');
  return title;
}

async function fillMissingHeadlines(db, feedId, now) {
  const rows = db
    .prepare("SELECT id, url FROM items WHERE feed_id = ? AND title = '(untitled)' AND url != '' AND fetched > ? ORDER BY published DESC LIMIT 12")
    .all(feedId, now - 3 * 864e5);
  let next = 0;
  let failure = '';
  const worker = async () => {
    while (next < rows.length) {
      const row = rows[next++];
      try {
        const page = await fetchText(row.url, { accept: 'text/html,*/*;q=0.5', timeoutMs: 10000, maxBytes: 400_000, partial: true });
        const title = headlineFromHtml(page.text).slice(0, 400);
        if (title) db.prepare("UPDATE items SET title = ? WHERE id = ? AND title = '(untitled)'").run(title, row.id);
        else failure = failure || 'the article page has no headline';
      } catch (e) {
        failure = failure || String(e?.message || e); // leave it as it is; the next refresh tries again
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
  return failure;
}

// Pulls one shared feed and stores anything new. Returns { added } or { error }.
export async function refreshFeed(db, feed, retentionDays) {
  const now = Date.now();
  const cutoff = now - retentionDays * 864e5;
  try {
    const parsed = await fetchFeed(feed.xml_url);
    const insert = db.prepare(
      `INSERT OR IGNORE INTO items (feed_id, guid, url, title, author, summary, published, fetched)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const retitle = db.prepare("UPDATE items SET title = ? WHERE feed_id = ? AND guid = ? AND title = '(untitled)'");
    const newIds = [];
    db.exec('BEGIN');
    try {
      for (const it of parsed.items.slice(0, 200)) {
        if (it.published < cutoff) continue;
        const r = insert.run(feed.id, it.guid.slice(0, 500), it.url, it.title.slice(0, 400), it.author.slice(0, 200), it.summary.slice(0, 8000), it.published, now);
        if (r.changes) newIds.push(Number(r.lastInsertRowid));
        else if (it.title !== '(untitled)') retitle.run(it.title.slice(0, 400), feed.id, it.guid.slice(0, 500)); // heal stories saved before titles were read properly
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    const headlineProblem = await fillMissingHeadlines(db, feed.id, now);
    db.prepare('UPDATE feeds SET last_fetched = ?, last_error = ?, html_url = COALESCE(NULLIF(html_url, \'\'), ?) WHERE id = ?').run(now, headlineProblem ? `Some headlines could not be read (${headlineProblem.slice(0, 120)})` : null, parsed.htmlUrl || '', feed.id);
    if (newIds.length) {
      // Each follower's own mute filters apply to the new stories.
      const followers = db.prepare('SELECT DISTINCT s.user_id FROM subscriptions s JOIN mutes m ON m.user_id = s.user_id WHERE s.feed_id = ?').all(feed.id);
      for (const { user_id } of followers) markMutedRead(db, user_id, newIds);
    }
    return { added: newIds.length };
  } catch (err) {
    const message = String(err?.message || err).slice(0, 300);
    db.prepare('UPDATE feeds SET last_fetched = ?, last_error = ? WHERE id = ?').run(now, message, feed.id);
    return { error: message };
  }
}

// Refreshes feeds that at least one person follows, four at a time, then trims old stories that
// nobody has starred. Options: { userId } for one person's feeds, { unfetched } for feeds never fetched.
export async function refreshAll(db, retentionDays, { userId = null, unfetched = false, concurrency = 4 } = {}) {
  const where = [];
  const params = [];
  if (userId != null) { where.push('s.user_id = ?'); params.push(userId); }
  if (unfetched) where.push('f.last_fetched IS NULL');
  const feeds = db
    .prepare(`SELECT DISTINCT f.id, f.xml_url FROM feeds f JOIN subscriptions s ON s.feed_id = f.id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`)
    .all(...params);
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
  db.prepare('DELETE FROM items WHERE published < ? AND id NOT IN (SELECT item_id FROM item_state WHERE starred = 1)').run(Date.now() - retentionDays * 864e5);
  return { feeds: feeds.length, added };
}
