import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeEntities, excerpt } from '../lib/items.js';

test('numeric and named character codes become real characters', () => {
  assert.equal(decodeEntities('&#8220;Let&#8217;s just ask the users.&#8221;'), '“Let’s just ask the users.”');
  assert.equal(decodeEntities('Tom &amp; Jerry &mdash; &hellip; &#x2014;'), 'Tom & Jerry — … —');
});

test('double-encoded codes are undone', () => {
  assert.equal(decodeEntities('It&amp;#8217;s'), 'It’s');
});

test('unknown or invalid codes are left alone', () => {
  assert.equal(decodeEntities('&notacode; &#xD800; &#0;'), '&notacode; &#xD800; &#0;');
});

test('excerpts show quotes, not codes', () => {
  assert.equal(excerpt('<p>&#8220;Let&#8217;s go.&#8221;</p>'), '“Let’s go.”');
});
