import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';
import createDOMPurify from 'dompurify';

import { fetchText } from './net.js';
import { parseInThread } from './article-thread.js';

const purify = createDOMPurify(new JSDOM('').window);

export function sanitize(html) {
  return purify.sanitize(html || '', { FORBID_TAGS: ['style', 'script', 'form', 'input', 'button', 'iframe', 'object', 'embed'] });
}

// Feeds often send text with HTML character codes still in it (&#8220; &rsquo; &amp;amp; …).
// Turn them back into the characters they stand for. Runs twice to undo double-encoding.
const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201C', rdquo: '\u201D', sbquo: '\u201A', bdquo: '\u201E',
  ndash: '\u2013', mdash: '\u2014', hellip: '\u2026', bull: '\u2022', middot: '\u00B7',
  laquo: '\u00AB', raquo: '\u00BB', lsaquo: '\u2039', rsaquo: '\u203A',
  copy: '\u00A9', reg: '\u00AE', trade: '\u2122', deg: '\u00B0', times: '\u00D7', divide: '\u00F7',
  euro: '\u20AC', pound: '\u00A3', yen: '\u00A5', cent: '\u00A2', sect: '\u00A7', para: '\u00B6',
  prime: '\u2032', Prime: '\u2033', frac12: '\u00BD', frac14: '\u00BC', frac34: '\u00BE',
  thinsp: '\u2009', ensp: '\u2002', emsp: '\u2003', zwj: '', zwnj: '', shy: '',
};
const decodeOnce = (s) =>
  s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : m;
    }
    return Object.hasOwn(NAMED, code) ? NAMED[code] : Object.hasOwn(NAMED, code.toLowerCase()) ? NAMED[code.toLowerCase()] : m;
  });
export function decodeEntities(text) {
  const s = String(text ?? '');
  return s.includes('&') ? decodeOnce(decodeOnce(s)) : s;
}

export function stripHtml(html) {
  return decodeEntities(String(html || '').replace(/<[^>]*>/g, ' '))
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
  return { id: row.id, phrase: row.phrase.trim(), feedId: row.feed_id ?? null, folderId: row.folder_id ?? null, test };
}

export function loadMutes(db, userId) {
  return db.prepare('SELECT * FROM mutes WHERE user_id = ?').all(userId).map(compileMute);
}

// Title, author, feed summary and, once fetched, the full article text (body_text, lowercase).
const haystack = (item) => invisible(`${decodeEntities(item.title)} ${decodeEntities(item.author || '')} ${stripHtml(item.summary)} ${item.body_text || ''}`.toLowerCase());

// Adds the cached full text (body_text) to a list of stories, for mute checks and search.
export function attachBodies(db, rows) {
  const byId = new Map();
  for (let i = 0; i < rows.length; i += 500) {
    const ids = rows.slice(i, i + 500).map((r) => r.id);
    if (!ids.length) continue;
    const found = db
      .prepare(`SELECT item_id, text FROM reader_cache WHERE item_id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids);
    for (const f of found) byId.set(f.item_id, f.text);
  }
  for (const r of rows) r.body_text = byId.get(r.id) || '';
  return rows;
}

function inScope(m, item) {
  if (m.feedId != null && m.feedId !== item.feed_id) return false;
  if (m.folderId != null && m.folderId !== item.folder_id) return false;
  return true;
}

// Does a story contain every word of a search? Looks at title, author, feed name and text.
// "Quoted phrases" must match as whole words; other words match anywhere in a word.
export function parseQuery(query) {
  const out = [];
  // Straight and curly double quotes both mark a phrase (phone keyboards turn " into “ ”).
  const re = /["“”„]([^"“”„]+)["“”„]|(\S+)/g;
  let m;
  while ((m = re.exec(String(query || '')))) {
    const whole = m[1] !== undefined;
    const text = (whole ? m[1] : m[2].replace(/["“”„]/g, '')).trim().toLowerCase();
    if (text) out.push({ text, whole });
  }
  return out;
}


// Which part of a story a search looks in: the title, the text, or everything.
// body_text is the full article text when it has been fetched (lowercase, plain).
const FIELD_HAY = {
  title: (i) => decodeEntities(i.title || '').toLowerCase(),
  content: (i) => `${stripHtml(i.summary)} ${i.body_text || ''}`.toLowerCase(),
  all: (i) => `${haystack(i)} ${decodeEntities(i.feed_title || '').toLowerCase()}`,
};

// Invisible characters (soft hyphens, zero-width spaces) can sit inside a name in article HTML
// and would stop a phrase from matching, so they are removed before comparing.
const invisible = (s) => s.replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/g, '');

export function matchesQuery(item, query, field = 'all') {
  const terms = parseQuery(query);
  if (!terms.length) return false;
  const hay = invisible((FIELD_HAY[field] || FIELD_HAY.all)(item));
  return terms.every((t) => (t.whole
    ? new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(t.text)}(?![\\p{L}\\p{N}])`, 'u').test(hay)
    : hay.includes(t.text)));
}

// Which of the person's mutes match this story (used for the "hid N" counts).
export function matchingMutes(item, mutes) {
  if (!mutes.length) return [];
  const hay = haystack(item);
  return mutes.filter((m) => inScope(m, item) && m.test(hay));
}

// A mute applies everywhere, to one feed (item.feed_id is the shared feed's id), or to one of the
// person's folders (item.folder_id is the folder their subscription sits in).
export function isMuted(item, mutes) {
  if (!mutes.length) return false;
  const hay = haystack(item);
  return mutes.some((m) => inScope(m, item) && m.test(hay));
}

// Flags stories that match one of the user's mutes (is_muted = 1). Read state is never touched:
// a muted story stays unread underneath, is hidden from lists and unread counts, and reappears
// if its mute is removed. Pass ids to check only newly arrived stories (cheap, run on refresh).
// Omit ids after a mute changes: every unread or flagged story they follow is checked, so flags
// are also cleared. Returns how many stories the check flagged.
export function flagMuted(db, userId, ids = null) {
  const mutes = loadMutes(db, userId);
  if (!mutes.length) {
    if (!ids) db.prepare('UPDATE item_state SET is_muted = 0 WHERE user_id = ? AND is_muted = 1').run(userId);
    return 0;
  }
  let rows;
  const base = `SELECT i.id, i.feed_id, sub.folder_id, i.title, i.author, i.summary, COALESCE(s.is_muted, 0) AS was
     FROM items i JOIN subscriptions sub ON sub.feed_id = i.feed_id AND sub.user_id = ?
     LEFT JOIN item_state s ON s.item_id = i.id AND s.user_id = ?`;
  if (ids) {
    if (!ids.length) return 0;
    rows = db.prepare(`${base} WHERE i.id IN (${ids.map(() => '?').join(',')})`).all(userId, userId, ...ids);
  } else {
    rows = db.prepare(`${base} WHERE COALESCE(s.is_read, 0) = 0 OR COALESCE(s.is_muted, 0) = 1`).all(userId, userId);
  }
  attachBodies(db, rows);
  const upd = db.prepare(
    `INSERT INTO item_state (user_id, item_id, is_muted) VALUES (?, ?, ?)
     ON CONFLICT(user_id, item_id) DO UPDATE SET is_muted = excluded.is_muted`
  );
  let flagged = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const hit = isMuted(r, mutes) ? 1 : 0;
      if (hit) flagged++;
      if (hit !== r.was) upd.run(userId, r.id, hit);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return flagged;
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

// Two headlines are about the same story when they share at least two meaningful words, at least
// half of the smaller headline, and at least one word that is uncommon in the window. Without that
// last check, everyday words ("christmas", "look", "games") linked unrelated stories.
const RARE_SHARE = 0.01; // a word in under 1% of the window's headlines (and at least 3) counts as uncommon
function sameStory(sharedWords, mineSize, theirSize, docFreq, total) {
  if (sharedWords.length < 2) return false;
  if (sharedWords.length / Math.min(mineSize, theirSize) < 0.5) return false;
  const rare = Math.max(3, Math.floor(total * RARE_SHARE));
  return sharedWords.some((w) => docFreq(w) <= rare);
}

// Stories from other sources, within four days, that are about the same story (see sameStory).
export function findRelated(db, userId, item, limit = 6) {
  const mine = tokens(item.title);
  if (mine.size < 2) return [];
  const WINDOW = 4 * 864e5;
  const rows = db
    .prepare(
      `SELECT i.id, i.feed_id, sub.folder_id, sub.title AS feed_title, i.title, i.url, i.published, i.author, i.summary
       FROM items i JOIN subscriptions sub ON sub.feed_id = i.feed_id AND sub.user_id = ?
       WHERE i.id != ? AND i.feed_id != ? AND i.published BETWEEN ? AND ?
       ORDER BY i.published DESC LIMIT 2000`
    )
    .all(userId, item.id, item.feed_id, item.published - WINDOW, item.published + WINDOW);
  const mutes = loadMutes(db, userId);
  const docs = rows.map((r) => ({ r, toks: tokens(r.title) }));
  const df = new Map();
  for (const { toks } of docs) for (const w of toks) df.set(w, (df.get(w) || 0) + 1);
  const scored = [];
  for (const { r, toks: theirs } of docs) {
    if (isMuted(r, mutes)) continue;
    const shared = [...theirs].filter((w) => mine.has(w));
    if (sameStory(shared, mine.size, theirs.size, (w) => df.get(w) || 0, rows.length)) scored.push({ shared: shared.length, r });
  }
  scored.sort((a, b) => b.shared - a.shared || b.r.published - a.r.published);
  return scored.slice(0, limit).map(({ r }) => ({
    id: r.id,
    title: decodeEntities(r.title),
    feedTitle: decodeEntities(r.feed_title),
    url: r.url,
    published: r.published,
  }));
}

// ---------- Reader view ----------

async function extractArticle(url, opts) {
  const { url: finalUrl, text: html } = await fetchText(url, {
    accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
    maxBytes: 8_000_000,
  });
  return parseInThread(html, finalUrl, opts);
}

// The heavy part of extractArticle. Called from the article thread (article-worker.js).
export function parseArticle(html, url) {
  // Scripts, styles and drawings never reach the article and cost a lot of memory to load.
  // Structured data (ld+json) stays: it often holds the headline and byline.
  const lean = html
    .replace(/<script\b(?![^>]*ld\+json)[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<(style|svg|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const dom = new JSDOM(lean, { url });
  try {
    const article = new Readability(dom.window.document).parse();
    if (!article?.content) return null;
    return {
      title: article.title || '',
      byline: article.byline || '',
      html: sanitize(article.content),
      text: stripHtml(article.content).toLowerCase(),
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
      const out = await extractArticle(item.url, { urgent: true });
      if (out) {
        db.prepare('INSERT OR REPLACE INTO reader_cache (item_id, title, byline, html, text, fetched) VALUES (?, ?, ?, ?, ?, ?)')
          .run(itemId, out.title, out.byline, out.html, out.text, Date.now());
        return { title: out.title, byline: out.byline, html: out.html, source: 'article' };
      }
    } catch {
      /* fall through to the feed's own content */
    }
  }
  return {
    title: decodeEntities(item.title),
    byline: '',
    html: sanitize(item.summary || '<p>No preview is available for this story.</p>'),
    source: 'feed',
  };
}

// The same story can arrive through two feeds. Keep the first copy (rows are newest first).
export function uniqueByLink(rows) {
  const seen = new Set();
  return rows.filter((r) => {
    const link = String(r.url || '').trim();
    if (!link) return true;
    if (seen.has(link)) return false;
    seen.add(link);
    return true;
  });
}

// How many other feeds carry each candidate story, computed in one pass over the window.
// Same rule as findRelated, but indexed by word so Top Stories stays fast on large libraries.
export function coverageCounts(db, userId, candidates) {
  const WINDOW = 4 * 864e5;
  const out = new Map();
  if (!candidates.length) return out;
  const lo = Math.min(...candidates.map((c) => c.published)) - WINDOW;
  const hi = Math.max(...candidates.map((c) => c.published)) + WINDOW;
  const rows = db
    .prepare(
      `SELECT i.id, i.feed_id, i.title, i.author, i.summary, i.url, i.published, sub.folder_id, sub.title AS feed_title
       FROM items i JOIN subscriptions sub ON sub.feed_id = i.feed_id AND sub.user_id = ?
       WHERE i.published BETWEEN ? AND ? ORDER BY i.published DESC LIMIT 20000`
    )
    .all(userId, lo, hi);
  const mutes = loadMutes(db, userId);
  const docs = [];
  const index = new Map();
  for (const r of rows) {
    if (isMuted(r, mutes)) continue;
    const toks = tokens(r.title);
    const k = docs.length;
    docs.push({ id: r.id, feed_id: r.feed_id, published: r.published, size: toks.size });
    for (const w of toks) {
      let list = index.get(w);
      if (!list) index.set(w, (list = []));
      list.push(k);
    }
  }
  const docFreq = (w) => (index.get(w) || []).length;
  for (const c of candidates) {
    const mine = tokens(c.title);
    let n = 0;
    if (mine.size >= 2) {
      const shared = new Map(); // doc -> the words it shares with this headline
      for (const w of mine) for (const k of index.get(w) || []) {
        if (!shared.has(k)) shared.set(k, []);
        shared.get(k).push(w);
      }
      for (const [k, words] of shared) {
        const d = docs[k];
        if (d.id === c.id || d.feed_id === c.feed_id) continue;
        if (Math.abs(d.published - c.published) > WINDOW) continue;
        if (sameStory(words, mine.size, d.size, docFreq, docs.length)) n++;
      }
    }
    out.set(c.id, n);
  }
  return out;
}

// Fetch the full text of recent stories in the background, so search can find names that only
// appear in the article body. Stories that fail are retried after two days, not on every refresh.
// Lets waiting page requests be answered between batches of work.
const breathe = () => new Promise((r) => setImmediate(r));

// Re-checks mutes in small batches, so the site keeps answering. Without ids it covers every unread
// or already-muted story (after a filter or folder changes); with ids, only those stories.
export async function recheckMutes(db, userId, ids = null) {
  if (!db.prepare('SELECT 1 FROM mutes WHERE user_id = ?').get(userId)) return flagMuted(db, userId);
  const todo = ids || db.prepare(
    `SELECT i.id FROM items i JOIN subscriptions sub ON sub.feed_id = i.feed_id AND sub.user_id = ?
     LEFT JOIN item_state s ON s.item_id = i.id AND s.user_id = ?
     WHERE COALESCE(s.is_read, 0) = 0 OR COALESCE(s.is_muted, 0) = 1`
  ).all(userId, userId).map((r) => r.id);
  let flagged = 0;
  for (let i = 0; i < todo.length; i += 100) {
    flagged += flagMuted(db, userId, todo.slice(i, i + 100));
    await breathe();
  }
  return flagged;
}

export async function fillFullText(db, { days = 3, limit = 150, concurrency = 3 } = {}) {
  const now = Date.now();
  // Articles cached before search covered their text have an empty text column. Fill it from the
  // cached HTML; no network needed.
  const setText = db.prepare('UPDATE reader_cache SET text = ? WHERE item_id = ?');
  const ids = []; // stories that gained text, so mutes can be re-checked for just those
  for (const r of db.prepare("SELECT item_id, html FROM reader_cache WHERE text = '' LIMIT 1000").all()) {
    setText.run(stripHtml(r.html).toLowerCase() || ' ', r.item_id);
    ids.push(r.item_id);
    if (ids.length % 25 === 0) await breathe();
  }
  const rows = db
    .prepare(
      `SELECT i.id, i.url FROM items i
       WHERE i.published BETWEEN ? AND ? AND i.url LIKE 'http%'
         AND i.feed_id IN (SELECT feed_id FROM subscriptions)
         AND NOT EXISTS (SELECT 1 FROM reader_cache rc WHERE rc.item_id = i.id)
         AND NOT EXISTS (SELECT 1 FROM fulltext_attempts a WHERE a.item_id = i.id AND a.tried > ?)
       ORDER BY i.published DESC LIMIT ?`
    )
    .all(now - days * 864e5, now, now - 2 * 864e5, limit);
  const save = db.prepare('INSERT OR REPLACE INTO reader_cache (item_id, title, byline, html, text, fetched) VALUES (?, ?, ?, ?, ?, ?)');
  const attempt = db.prepare('INSERT OR REPLACE INTO fulltext_attempts (item_id, tried) VALUES (?, ?)');
  let next = 0;
  let got = 0;
  const worker = async () => {
    while (next < rows.length) {
      const row = rows[next++];
      try {
        const out = await extractArticle(row.url);
        if (out) {
          save.run(row.id, out.title, out.byline, out.html, out.text, Date.now());
          ids.push(row.id);
          got++;
        } else {
          attempt.run(row.id, Date.now());
        }
      } catch {
        attempt.run(row.id, Date.now());
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, worker));
  return { tried: rows.length, got, ids };
}
