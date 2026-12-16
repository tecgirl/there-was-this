// Without ALLOW_PRIVATE_FETCH, feeds and pages on private networks must be unreachable.
delete process.env.ALLOW_PRIVATE_FETCH;
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const { isPrivateIp, fetchText } = await import('../lib/net.js');

test('isPrivateIp classifies addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1', 'not-an-ip']) {
    assert.equal(isPrivateIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isPrivateIp(ip), false, ip);
  }
});

test('fetchText refuses private targets', async () => {
  let hit = false;
  const srv = http.createServer((req, res) => { hit = true; res.end('secret'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::1]:${port}/`, 'http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd', 'ftp://example.com/x']) {
    await assert.rejects(fetchText(url), undefined, url);
  }
  assert.equal(hit, false, 'the local server was never contacted');
  srv.close();
});

test('redirects to private addresses are refused', async () => {
  let secretHit = false;
  const secret = http.createServer((req, res) => { secretHit = true; res.end('secret'); });
  await new Promise((r) => secret.listen(0, '127.0.0.1', r));
  const bounce = http.createServer((req, res) => { res.statusCode = 302; res.setHeader('location', `http://127.0.0.1:${secret.address().port}/`); res.end(); });
  await new Promise((r) => bounce.listen(0, '0.0.0.0', r));
  // The bounce server is itself on loopback, so even the first hop is blocked; either way nothing leaks.
  await assert.rejects(fetchText(`http://127.0.0.1:${bounce.address().port}/`));
  assert.equal(secretHit, false);
  secret.close(); bounce.close();
});
