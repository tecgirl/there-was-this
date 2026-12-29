// The page must link its scripts and styles by version, so caches can't mix old and new files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const { openDb } = await import('../lib/db.js');
const { createApp } = await import('../server.js');
const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('page links carry the version and resolve', async () => {
  const srv = createApp(openDb(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'twt-page-')), 'r.sqlite'))).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const base = `http://127.0.0.1:${srv.address().port}/`;
  const html = await (await fetch(base)).text();
  for (const f of ['theme.js', 'app.js', 'style.css', 'fonts.css']) {
    assert.ok(html.includes(`"${f}?v=${version}"`), f);
    assert.equal((await fetch(`${base}${f}?v=${version}`)).status, 200);
  }
  srv.close();
});
