import { XMLParser, XMLBuilder } from 'fast-xml-parser';

const parserOpts = {
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  processEntities: true,
};
const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

// Returns [{ name, feeds: [{ title, xmlUrl, htmlUrl }] }].
// Feeds sitting directly under <body> (no folder) go into "Unsorted".
export function parseOpml(xml) {
  const doc = new XMLParser(parserOpts).parse(xml);
  const body = doc.opml?.body;
  if (!body) throw new Error('Not an OPML file');

  const groups = new Map();
  const add = (name, feed) => {
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(feed);
  };
  const feedOf = (o) => ({
    title: (o['@_title'] || o['@_text'] || o['@_xmlUrl']).trim(),
    xmlUrl: o['@_xmlUrl'].trim(),
    htmlUrl: (o['@_htmlUrl'] || '').trim(),
  });
  // Collect every feed under a node, flattening any deeper nesting.
  const collect = (node, out) => {
    for (const child of arr(node.outline)) {
      if (child['@_xmlUrl']) out.push(feedOf(child));
      else collect(child, out);
    }
    return out;
  };

  for (const top of arr(body.outline)) {
    if (top['@_xmlUrl']) {
      add('Unsorted', feedOf(top));
      continue;
    }
    const name = (top['@_title'] || top['@_text'] || 'Untitled').trim();
    if (!groups.has(name)) groups.set(name, []);
    for (const f of collect(top, [])) add(name, f);
  }

  return [...groups.entries()].map(([name, feeds]) => ({ name, feeds }));
}

export function buildOpml(folders, title = 'There Was This subscriptions') {
  const outline = folders.map((folder) => ({
    '@_text': folder.name,
    '@_title': folder.name,
    outline: folder.feeds.map((f) => ({
      '@_type': 'rss',
      '@_text': f.title,
      '@_title': f.title,
      '@_xmlUrl': f.xml_url,
      '@_htmlUrl': f.html_url || '',
    })),
  }));
  const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: '@_', format: true, suppressEmptyNode: false });
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    builder.build({ opml: { '@_version': '1.0', head: { title }, body: { outline } } })
  );
}
