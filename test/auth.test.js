import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, makeLimiter, parseCookies } from '../lib/auth.js';

test('password hashing', async () => {
  const h = await hashPassword('correct horse');
  assert.ok(await verifyPassword('correct horse', h));
  assert.equal(await verifyPassword('wrong', h), false);
  assert.notEqual(h, await hashPassword('correct horse'), 'salted');
  assert.equal(await verifyPassword('x', 'garbage'), false);
});

test('limiter and cookies', () => {
  const l = makeLimiter(2, 1000);
  assert.ok(l.take('k')); assert.ok(l.take('k')); assert.equal(l.take('k'), false);
  assert.ok(l.take('other'));
  assert.equal(parseCookies('a=1; twt_session=abc%20d').twt_session, 'abc d');
});
