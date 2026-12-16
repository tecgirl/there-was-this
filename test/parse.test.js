import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFeed } from '../lib/parse.js';
import { parseOpml, buildOpml } from '../lib/opml.js';
import { compileMute, isMuted, stripHtml, sanitize } from '../lib/items.js';

test('parses RSS 2.0 with content:encoded and creator', () => {
  const xml = `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
    <channel><title>Example &amp; Co</title><link>https://example.com</link>
    <item><title>Hello &amp; welcome</title><link>https://example.com/a</link><guid>g-1</guid>
      <pubDate>Tue, 15 Dec 2026 10:00:00 GMT</pubDate><dc:creator>Ann</dc:creator>
      <description>Short</description><content:encoded><![CDATA[<p>Full <b>body</b></p>]]></content:encoded></item>
  </channel></rss>`;
  const f = parseFeed(xml);
  assert.equal(f.title, 'Example & Co');
  assert.equal(f.items.length, 1);
  assert.equal(f.items[0].title, 'Hello & welcome');
  assert.equal(f.items[0].guid, 'g-1');
  assert.equal(f.items[0].author, 'Ann');
  assert.equal(f.items[0].summary, '<p>Full <b>body</b></p>');
  assert.equal(f.items[0].published, Date.parse('Tue, 15 Dec 2026 10:00:00 GMT'));
});

test('parses Atom with alternate links and content', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom">
    <title>Atom Site</title><link rel="self" href="https://x.test/feed"/><link rel="alternate" href="https://x.test/"/>
    <entry><title>One</title><id>tag:x,1</id><link rel="alternate" href="https://x.test/1"/>
      <updated>2026-12-14T09:00:00Z</updated><author><name>Bo</name></author><content type="html">&lt;p&gt;Hi&lt;/p&gt;</content></entry>
  </feed>`;
  const f = parseFeed(xml);
  assert.equal(f.htmlUrl, 'https://x.test/');
  assert.equal(f.items[0].url, 'https://x.test/1');
  assert.equal(f.items[0].author, 'Bo');
  assert.equal(f.items[0].summary, '<p>Hi</p>');
});

test('rejects non-feed XML', () => {
  assert.throws(() => parseFeed('<html><body>nope</body></html>'), /Not a recognised/);
});

test('reads Feedly-style OPML into folders, flattening stray feeds into Unsorted', () => {
  const opml = `<?xml version="1.0"?><opml version="1.0"><body>
    <outline text="Etc." title="Etc."><outline type="rss" text="A" title="A" xmlUrl="https://a.test/rss"/></outline>
    <outline text="Empty" title="Empty"/>
    <outline type="rss" text="Loose" title="Loose" xmlUrl="https://l.test/rss"/>
    <outline text="Art &amp; Design" title="Art &amp; Design"><outline type="rss" title="Design daily" xmlUrl="http://d.test/feed/"/></outline>
  </body></opml>`;
  const groups = parseOpml(opml);
  assert.deepEqual(groups.map((g) => g.name), ['Etc.', 'Empty', 'Unsorted', 'Art & Design']);
  assert.equal(groups[0].feeds[0].xmlUrl, 'https://a.test/rss');
  assert.equal(groups[1].feeds.length, 0);
  assert.equal(groups[3].feeds[0].title, 'Design daily');
});

test('OPML export round-trips through the importer', () => {
  const xml = buildOpml([{ name: 'Tech & Gadgets', feeds: [{ title: 'Wired "x"', xml_url: 'https://w.test/feed', html_url: 'https://w.test' }] }]);
  const groups = parseOpml(xml);
  assert.equal(groups[0].name, 'Tech & Gadgets');
  assert.equal(groups[0].feeds[0].title, 'Wired "x"');
});

test('whole-word mutes match words, not substrings', () => {
  const cat = compileMute({ phrase: 'cat', whole_word: 1, feed_id: null });
  const sub = compileMute({ phrase: 'cat', whole_word: 0, feed_id: null });
  const item = (title, feed_id = 1) => ({ title, author: '', summary: '', feed_id });
  assert.equal(isMuted(item('The cat sat'), [cat]), true);
  assert.equal(isMuted(item('Catalogue of things'), [cat]), false);
  assert.equal(isMuted(item('Catalogue of things'), [sub]), true);
});

test('feed-scoped mutes only hide that feed', () => {
  const m = compileMute({ phrase: 'crypto', whole_word: 1, feed_id: 7 });
  assert.equal(isMuted({ title: 'Crypto rally', author: '', summary: '', feed_id: 7 }, [m]), true);
  assert.equal(isMuted({ title: 'Crypto rally', author: '', summary: '', feed_id: 8 }, [m]), false);
});

test('mutes match phrases that include punctuation safely', () => {
  const m = compileMute({ phrase: 'c++ (beta)', whole_word: 1, feed_id: null });
  assert.equal(isMuted({ title: 'Release of c++ (beta) today', author: '', summary: '', feed_id: 1 }, [m]), true);
});

test('stripHtml and sanitize remove markup and scripts', () => {
  assert.equal(stripHtml('<p>Tom &amp; Jerry</p>'), 'Tom & Jerry');
  assert.ok(!sanitize('<p>ok</p><script>alert(1)</script>').includes('script'));
});

test('feeds with deeply nested markup or thousands of character codes still parse', () => {
  const deep = '<div>'.repeat(300) + 'deep' + '</div>'.repeat(300);
  const codes = '&#8220;quoted&#8221; '.repeat(3000);
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Big</title>
    <item><title>One</title><link>https://e.com/1</link><guid>1</guid><description>${codes}</description><content:encoded xmlns:content="http://purl.org/rss/1.0/modules/content/">${deep}</content:encoded></item></channel></rss>`;
  const f = parseFeed(xml);
  assert.equal(f.items.length, 1);
  assert.ok(f.items[0].summary.includes('quoted'), 'falls back to the description when the body is nested markup');
});

test('an entity bomb is still refused', () => {
  const xml = `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;&b;&b;"><!ENTITY d "&c;&c;&c;&c;&c;&c;&c;&c;&c;&c;"><!ENTITY e "&d;&d;&d;&d;&d;&d;&d;&d;&d;&d;"><!ENTITY f "&e;&e;&e;&e;&e;&e;&e;&e;&e;&e;"><!ENTITY g "&f;&f;&f;&f;&f;&f;&f;&f;&f;&f;">]>
    <rss version="2.0"><channel><title>x</title><item><title>&g;&g;&g;&g;&g;&g;&g;&g;&g;&g;</title><link>https://e.com</link></item></channel></rss>`;
  let out = null;
  try { out = parseFeed(xml); } catch { out = 'refused'; }
  assert.ok(out === 'refused' || !String(out.items?.[0]?.title || '').length || String(out.items[0].title).length < 5_000_001);
});

test('a media:title next to the real title does not blank the headline', () => {
  const xml = `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>C</title>
    <item><title>Real headline</title><link>https://e.com/1</link><guid>1</guid><media:title></media:title><media:content url="https://e.com/i.jpg"><media:title>Photo caption</media:title></media:content></item>
    <item><media:title></media:title><title>Headline after an empty one</title><link>https://e.com/2</link><guid>2</guid></item></channel></rss>`;
  const f = parseFeed(xml);
  assert.equal(f.items[0].title, 'Real headline');
  assert.equal(f.items[1].title, 'Headline after an empty one');
});
