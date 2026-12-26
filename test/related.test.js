// Related coverage should only link stories about the same event, not stories that share everyday words.
process.env.ALLOW_PRIVATE_FETCH = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { openDb } = await import('../lib/db.js');
const { findRelated, coverageCounts } = await import('../lib/items.js');

const db = openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'twt-rel-')), 'r.sqlite'));
const now = Date.now();
const uid = Number(db.prepare('INSERT INTO users (username, pass_hash, created) VALUES (?, ?, ?)').run('rel', 'x', now).lastInsertRowid);
const feedA = Number(db.prepare('INSERT INTO feeds (xml_url, title) VALUES (?, ?)').run('http://a/', 'Alpha').lastInsertRowid);
const feedB = Number(db.prepare('INSERT INTO feeds (xml_url, title) VALUES (?, ?)').run('http://b/', 'Beta').lastInsertRowid);
db.prepare('INSERT INTO subscriptions (user_id, feed_id, title, position) VALUES (?, ?, ?, 0)').run(uid, feedA, 'Alpha');
db.prepare('INSERT INTO subscriptions (user_id, feed_id, title, position) VALUES (?, ?, ?, 0)').run(uid, feedB, 'Beta');

let guid = 0;
function story(feed, title) {
  guid++;
  const id = Number(db.prepare('INSERT INTO items (feed_id, guid, url, title, summary, published, fetched) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(feed, `g${guid}`, `http://x/${guid}`, title, '', now - guid * 1000, now).lastInsertRowid);
  return { id, feed_id: feed, title, published: now - guid * 1000 };
}

// Everyday holiday words appear in many headlines; the specific show name appears in only a few.
const looking = story(feedA, "It's beginning to look a lot like our last Christmas");
const netflix = story(feedB, 'Netflix Drops Christmas Day Look at Bridgerton Season 5, Announces Premiere Date');
const bridgerton = story(feedA, 'Bridgerton season 5 premiere date announced by Netflix');
for (let i = 0; i < 80; i++) story(feedB, `Christmas look story number ${i}`);

test('a headline that only shares everyday words is not related', () => {
  const related = findRelated(db, uid, looking).map((r) => r.id);
  assert.ok(!related.includes(netflix.id), 'Christmas and look alone do not link the stories');
});

test('a headline sharing a specific name and words is related', () => {
  const related = findRelated(db, uid, bridgerton).map((r) => r.id);
  assert.ok(related.includes(netflix.id));
});

test('coverage counts follow the same rule', () => {
  const counts = coverageCounts(db, uid, [looking, bridgerton]);
  assert.equal(counts.get(looking.id), 0);
  assert.ok(counts.get(bridgerton.id) >= 1);
});
