import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { Authentication } from '../server/auth.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';

function fixture(t) {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-01T00:00:00Z'));
  const store = new Store(join(tempDir('review-f-auth-'), 'db.sqlite'));
  t.after(() => store.close());
  store.put('user', { id: 'admin', role: 'admin' });
  return new Authentication({
    store,
    key: Buffer.alloc(32, 3),
    verifyPassword: (p) => p === 'correct',
  });
}
const request = (ip, password = 'correct', value = '') => ({
  ip,
  body: { username: 'admin', password },
  headers: { cookie: 'factory_device=' + value },
  secure: true,
  protocol: 'https',
  get: () => 'fixture.invalid',
});
test('F1 capacity spray cannot block fresh-IP or trusted-device administrator login or erase the account budget', async (t) => {
  const auth = fixture(t),
    cookies = [],
    res = {
      cookie: (name, value) => {
        if (name === 'factory_device') cookies.push(value);
      },
      json() {},
    };
  await auth.local(request('trusted'), res);
  const device = cookies[0];
  await assert.rejects(auth.local(request('old', 'wrong'), res), { status: 401 });
  for (let ip = 0; ip < 101; ip++)
    for (let name = 0; name < 100; name++)
      await auth.rate(request('spray-' + ip), 'local:unknown-' + ip + '-' + name);
  assert.equal(auth.attempts.size, 10000);
  await auth.local(request('trusted', 'correct', device), res);
  assert.equal(auth.attempt(auth.accountKey(request('x'), 'local:admin')).count, 1);
  await auth.local(request('fresh'), res);
  // The earlier failure from another source remains in the global ceiling.
  for (let i = 0; i < 99; i++)
    await assert.rejects(auth.local(request('guess-' + i, 'wrong'), res), { status: 401 });
  for (let i = 0; i < 1000; i++)
    await auth.rate(request('new-spray-' + i), 'local:unknown-new-' + i);
  await assert.rejects(auth.local(request('fresh-locked'), res), { status: 429 });
  assert.ok(auth.attempts.size <= 10000);
});
test('F1 IPv6 privacy addresses share the /64 IP budget', async (t) => {
  const auth = fixture(t);
  for (let i = 0; i < 100; i++)
    await auth.rate(request('2001:db8:12:34::' + i.toString(16)), 'local:unknown-' + i);
  await assert.rejects(
    auth.rate(request('2001:0db8:0012:0034:0:0:1:ffff'), 'local:unknown-final'),
    { status: 429 },
  );
  await auth.rate(request('2001:db8:12:35::1'), 'local:unknown-next');
});
test('F9 device cookies use a domain-separated HMAC key', (t) => {
  const auth = fixture(t);
  let value;
  auth.trustDevice(
    {
      cookie: (_name, v) => {
        value = v;
      },
    },
    'local:admin',
  );
  const [account, issued, signature] = value.split('.'),
    payload = account + '.' + issued,
    derived = createHmac('sha256', auth.key).update('flytimp-device-cookie-v1').digest();
  assert.equal(signature, createHmac('sha256', derived).update(payload).digest('hex'));
  assert.equal(auth.device(request('x', 'correct', value), 'local:admin'), value);
  const legacy = payload + '.' + createHmac('sha256', auth.key).update(payload).digest('hex');
  assert.equal(auth.device(request('x', 'correct', legacy), 'local:admin'), null);
});
