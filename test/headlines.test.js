process.env.ALLOW_PRIVATE_FETCH = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { openDb } = await import('../lib/db.js');
const { refreshFeed, headlineFromHtml } = await import('../lib/feeds.js');

test('reads a headline from the page title or social title', () => {
  assert.equal(headlineFromHtml('<head><meta property="og:title" content="Bucky &amp; the Bucs"><title>x | Site</title></head>'), 'Bucky & the Bucs');
  assert.equal(headlineFromHtml("<head><meta content='Single quoted' property='og:title'></head>"), 'Single quoted');
  assert.equal(headlineFromHtml('<title>A long story headline here | Complex</title>'), 'A long story headline here');
  assert.equal(headlineFromHtml('<title>Plain</title>'), 'Plain');
  assert.equal(headlineFromHtml('<p>nothing</p>'), '');
});

test('stories with no headline in the feed get one from the article page', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/feed') {
      res.setHeader('content-type', 'application/rss+xml');
      const port = srv.address().port;
      return res.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Blank Titles</title>
        <item><link>http://127.0.0.1:${port}/a1</link><guid>a1</guid><pubDate>${new Date().toUTCString()}</pubDate><description>one</description></item>
        <item><title>Has a title</title><link>http://127.0.0.1:${port}/a2</link><guid>a2</guid><pubDate>${new Date().toUTCString()}</pubDate><description>two</description></item></channel></rss>`);
    }
    res.setHeader('content-type', 'text/html');
    // Real article pages are big; the headline is near the top.
    res.end('<html><head><meta property="og:title" content="Real headline from the page"></head><body>' + 'x'.repeat(900_000) + '</body></html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const db = openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'twt-h-')), 'r.sqlite'));
  db.prepare('INSERT INTO feeds (xml_url, title) VALUES (?, ?)').run(`http://127.0.0.1:${srv.address().port}/feed`, 'Blank Titles');
  const feed = db.prepare('SELECT * FROM feeds').get();
  const r = await refreshFeed(db, feed, 120);
  assert.equal(r.error, undefined);
  const titles = Object.fromEntries(db.prepare('SELECT guid, title FROM items').all().map((x) => [x.guid, x.title]));
  assert.equal(titles.a1, 'Real headline from the page');
  assert.equal(titles.a2, 'Has a title');
  srv.close();
});
