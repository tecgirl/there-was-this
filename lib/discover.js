// Finds a site's feed when the address you have is a web page, moved, or no longer works.
import { fetchText } from './net.js';
import { parseFeed } from './parse.js';

const ACCEPT = 'application/rss+xml, application/atom+xml, application/rdf+xml, application/xml;q=0.9, text/html;q=0.8, */*;q=0.5';

// Places feeds usually live when a page does not advertise one.
export const COMMON_PATHS = ['/feed', '/feed/', '/rss', '/rss/', '/rss.xml', '/atom.xml', '/feed.xml', '/index.xml', '/feeds/posts/default', '/?feed=rss2'];

const FEED_TYPE = /(rss|atom|rdf)\+xml|application\/xml|text\/xml/i;

// <link rel="alternate" type="application/rss+xml" href="..."> tags, best guesses first.
export function findFeedLinks(html, base) {
  const out = [];
  for (const m of String(html || '').matchAll(/<link\b[^>]*>/gi)) {
    const tag = m[0];
    const attr = (name) => {
      const m2 = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i'));
      return m2 ? (m2[1] ?? m2[2] ?? m2[3]) : undefined;
    };
    const rel = (attr('rel') || '').toLowerCase();
    const type = attr('type') || '';
    const href = attr('href');
    if (!href || !rel.split(/\s+/).includes('alternate') || !FEED_TYPE.test(type)) continue;
    try {
      const url = new URL(href.replace(/&amp;/g, '&'), base).href;
      if (!out.includes(url)) out.push(url);
    } catch { /* ignore bad links */ }
  }
  // Plain feeds before comment feeds.
  return out.sort((a, b) => /comment/i.test(a) - /comment/i.test(b)).slice(0, 8);
}

const tryParse = (text) => {
  try {
    const p = parseFeed(text);
    return p;
  } catch {
    return null;
  }
};

// Returns { url, parsed, discovered } where url is the address that really is a feed.
// Throws with a plain message when nothing is found.
export async function resolveFeed(input) {
  const start = new URL(input);
  const tried = new Set();

  const attempt = async (u, timeoutMs = 12000) => {
    if (tried.has(u)) return null;
    tried.add(u);
    try {
      const r = await fetchText(u, { accept: ACCEPT, timeoutMs });
      const parsed = tryParse(r.text);
      return parsed ? { url: r.url, parsed } : { html: r.text, url: r.url };
    } catch {
      return null;
    }
  };

  // 1. The address itself.
  let firstError = null;
  let first = null;
  try {
    const r = await fetchText(start.href, { accept: ACCEPT });
    tried.add(start.href);
    const parsed = tryParse(r.text);
    if (parsed) return { url: r.url, parsed, discovered: false };
    first = { html: r.text, url: r.url };
  } catch (e) {
    tried.add(start.href);
    firstError = e;
  }

  // 2. Feed links advertised by that page, or by the site's home page.
  const pages = [];
  if (first) pages.push(first);
  const home = `${start.origin}/`;
  if (!first || first.url !== home) {
    const h = await attempt(home);
    if (h?.parsed) return { url: h.url, parsed: h.parsed, discovered: true };
    if (h?.html) pages.push(h);
  }
  const links = [...new Set(pages.flatMap((p) => findFeedLinks(p.html, p.url)))].slice(0, 8);
  for (const link of links) {
    const r = await attempt(link);
    if (r?.parsed) return { url: r.url, parsed: r.parsed, discovered: true };
  }

  // 3. The usual places, checked together.
  const guesses = COMMON_PATHS.map((p) => new URL(p, home).href);
  const results = await Promise.all(guesses.map((g) => attempt(g, 8000)));
  const hit = results.find((r) => r?.parsed);
  if (hit) return { url: hit.url, parsed: hit.parsed, discovered: true };

  throw new Error(
    firstError
      ? `${firstError.message}, and no feed could be found on that site`
      : 'That page is not a feed, and no feed could be found on that site'
  );
}
