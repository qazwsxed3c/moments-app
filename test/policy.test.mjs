import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPublicIPv4, checkAccess } from '../lib/policy.mjs';

test('URL policy accepts ordinary public IPv4 and rejects non-public ranges without connecting', () => {
  assert.equal(isPublicIPv4('8.8.8.8'), true);
  for (const address of ['127.0.0.1', '10.1.1.1', '192.168.3.4', '198.51.100.10', '224.0.0.1', '::1']) {
    assert.equal(isPublicIPv4(address), false);
  }
});

test('local and single-operator network access policies', () => {
  const local = { headers: { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787' } };
  assert.equal(checkAccess(local, ''), 200);
  const remote = { headers: { host: 'moments.example', origin: 'https://moments.example' } };
  const secret = 'fixture-token-not-for-production';
  assert.equal(checkAccess(remote, ''), 403);
  assert.equal(checkAccess(remote, secret), 401);
  remote.headers.authorization = 'Basic ' + Buffer.from('moments:' + secret).toString('base64');
  assert.equal(checkAccess(remote, secret), 200);
  assert.equal(checkAccess({ headers: { ...local.headers, origin: 'https://example.org' } }, ''), 403);
});
