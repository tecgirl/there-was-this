import { XMLParser } from 'fast-xml-parser';

// Handles RSS 2.0, Atom and RSS 1.0 (RDF). Namespaces are stripped so content:encoded becomes "encoded".
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  // Real-world feeds sometimes nest markup deeply or contain thousands of character codes.
  // These limits are generous but still stop entity-bomb tricks (the body is also capped at 5 MB).
  maxNestedTags: 1000,
  processEntities: { enabled: true, maxEntitySize: 10000, maxExpansionDepth: 10, maxTotalExpansions: 100000, maxExpandedLength: 5_000_000, maxEntityCount: 1000 },
  parseTagValue: false,
  trimValues: true,
});

const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

function text(v) {
  if (v == null) return '';
  // Namespaces are stripped, so <title> and <media:title> (or <dc:title>) land in one list.
  // Use the first one that has any text.
  if (Array.isArray(v)) {
    for (const x of v) {
      const t = text(x);
      if (t) return t;
    }
    return '';
  }
  if (typeof v === 'object') return text(v['#text'] ?? '');
  return String(v).trim();
}

function atomLink(links) {
  const list = arr(links);
  const alt = list.find((l) => (l['@_rel'] || 'alternate') === 'alternate');
  return (alt ?? list[0])?.['@_href'] ?? '';
}

function toTime(s) {
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : t;
}

export function parseFeed(xml) {
  const doc = parser.parse(xml);

  if (doc.rss?.channel) {
    const ch = doc.rss.channel;
    return {
      title: text(ch.title),
      htmlUrl: text(ch.link),
      items: arr(ch.item).map((it) => {
        const url = text(it.link);
        return {
          guid: text(it.guid) || url || text(it.title),
          url,
          title: text(it.title) || '(untitled)',
          author: text(it.creator ?? it.author),
          summary: (text(it.encoded) || text(it.description)),
          published: toTime(text(it.pubDate)) ?? Date.now(),
        };
      }),
    };
  }

  if (doc.feed) {
    const f = doc.feed;
    return {
      title: text(f.title),
      htmlUrl: atomLink(f.link),
      items: arr(f.entry).map((e) => {
        const url = atomLink(e.link);
        return {
          guid: text(e.id) || url || text(e.title),
          url,
          title: text(e.title) || '(untitled)',
          author: text(e.author?.name),
          summary: (text(e.content) || text(e.summary)),
          published: toTime(text(e.published || e.updated)) ?? Date.now(),
        };
      }),
    };
  }

  if (doc.RDF) {
    const r = doc.RDF;
    return {
      title: text(r.channel?.title),
      htmlUrl: text(r.channel?.link),
      items: arr(r.item).map((it) => {
        const url = text(it.link);
        return {
          guid: text(it.about) || url || text(it.title),
          url,
          title: text(it.title) || '(untitled)',
          author: text(it.creator),
          summary: (text(it.encoded) || text(it.description)),
          published: toTime(text(it.date)) ?? Date.now(),
        };
      }),
    };
  }

  throw new Error('Not a recognised RSS, Atom or RDF feed');
}
