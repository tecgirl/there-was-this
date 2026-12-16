import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import createDOMPurify from 'dompurify';

export const USER_AGENT = 'Mozilla/5.0 (compatible; TheWasThisReader/1.0; +self-hosted)';

const purify = createDOMPurify(new JSDOM('').window);

export function sanitize(html) {
  return purify.sanitize(html || '', { FORBID_TAGS: ['style', 'script', 'form', 'input', 'button', 'iframe', 'object', 'embed'] });
}

export function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export const excerpt = (html, max = 260) => {
  const t = stripHtml(html);
  return t.length > max ? t.slice(0, max).replace(/\s+\S*$/, '') + '…' : t;
};

// ---------- Mute filters ----------

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function compileMute(row) {
  const phrase = row.phrase.trim().toLowerCase();
  const test = row.whole_word
    ? (() => {
        const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(phrase)}($|[^\\p{L}\\p{N}])`, 'iu');
        return (hay) => re.test(hay);
      })()
    : (hay) => hay.includes(phrase);
  return { feedId: row.feed_id, test };
}

export function loadMutes(db) {
  return db.prepare('SELECT * FROM mutes').all().map(compileMute);
}

const haystack = (item) => `${item.title} ${item.author || ''} ${stripHtml(item.summary)}`.toLowerCase();

export function isMuted(item, mutes) {
  if (!mutes.length) return false;
  const hay = haystack(item);
  return mutes.some((m) => (m.feedId == null || m.feedId === item.feed_id) && m.test(hay));
}

// Muted stories are marked read as they arrive, so unread counts stay honest.
// Pass ids to limit the check to newly inserted items; omit to check every unread item.
export function markMutedRead(db, ids = null) {
  const mutes = loadMutes(db);
  if (!mutes.length) return 0;
  let rows;
  if (ids) {
    if (!ids.length) return 0;
    rows = db
      .prepare(`SELECT id, feed_id, title, author, summary FROM items WHERE is_read = 0 AND id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids);
  } else {
    rows = db.prepare('SELECT id, feed_id, title, author, summary FROM items WHERE is_read = 0').all();
  }
  const hit = rows.filter((r) => isMuted(r, mutes)).map((r) => r.id);
  if (hit.length) {
    const upd = db.prepare('UPDATE items SET is_read = 1 WHERE id = ?');
    db.exec('BEGIN');
    try {
      for (const id of hit) upd.run(id);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return hit.length;
}

// ---------- Related stories ----------

const STOP = new Set(
  'about above after again against also another around because been before being below between both could does doing down during each even every from further have having here into just like made make many more most much must only other over same should since some such than that their them then there these they this those through today under until very what when where which while whom will with would your says said new year years week first last show news report reports state'.split(' ')
);

const tokens = (title) =>
  new Set(
    title
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length > 3 && !STOP.has(w))
  );

// Stories from other sources, within four days, that share at least two meaningful title words
// and a good share of the smaller headline's vocabulary.
export function findRelated(db, item, limit = 6) {
  const mine = tokens(item.title);
  if (mine.size < 2) return [];
  const WINDOW = 4 * 864e5;
  const rows = db
    .prepare(
      `SELECT i.id, i.feed_id, f.title AS feed_title, i.title, i.url, i.published, i.author, i.summary
       FROM items i JOIN feeds f ON f.id = i.feed_id
       WHERE i.id != ? AND i.published BETWEEN ? AND ?
       ORDER BY i.published DESC LIMIT 2000`
    )
    .all(item.id, item.published - WINDOW, item.published + WINDOW);
  const mutes = loadMutes(db);
  const scored = [];
  for (const r of rows) {
    if (r.feed_id === item.feed_id || isMuted(r, mutes)) continue;
    const theirs = tokens(r.title);
    let shared = 0;
    for (const w of theirs) if (mine.has(w)) shared++;
    if (shared >= 2 && shared / Math.min(mine.size, theirs.size) >= 0.5) {
      scored.push({ shared, r });
    }
  }
  scored.sort((a, b) => b.shared - a.shared || b.r.published - a.r.published);
  return scored.slice(0, limit).map(({ r }) => ({
    id: r.id,
    title: r.title,
    feedTitle: r.feed_title,
    url: r.url,
    published: r.published,
  }));
}

// ---------- Reader view ----------

async function extractArticle(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const dom = new JSDOM(html, { url: res.url || url });
  try {
    const article = new Readability(dom.window.document).parse();
    if (!article?.content) return null;
    return {
      title: article.title || '',
      byline: article.byline || '',
      html: sanitize(article.content),
    };
  } finally {
    dom.window.close();
  }
}

// Full article for the reader pane: extracted once and cached. Falls back to the feed's own
// content when the page can't be fetched or read.
export async function readerView(db, itemId) {
  const cached = db.prepare('SELECT title, byline, html FROM reader_cache WHERE item_id = ?').get(itemId);
  if (cached) return { ...cached, source: 'article' };

  const item = db.prepare('SELECT url, title, summary FROM items WHERE id = ?').get(itemId);
  if (!item) return null;

  if (item.url && /^https?:\/\//i.test(item.url)) {
    try {
      const out = await extractArticle(item.url);
      if (out) {
        db.prepare('INSERT OR REPLACE INTO reader_cache (item_id, title, byline, html, fetched) VALUES (?, ?, ?, ?, ?)')
          .run(itemId, out.title, out.byline, out.html, Date.now());
        return { ...out, source: 'article' };
      }
    } catch {
      /* fall through to the feed's own content */
    }
  }
  return {
    title: item.title,
    byline: '',
    html: sanitize(item.summary || '<p>No preview is available for this story.</p>'),
    source: 'feed',
  };
}
