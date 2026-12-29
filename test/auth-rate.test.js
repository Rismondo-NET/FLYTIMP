import { tempDir } from './temp.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Authentication } from '../server/auth.js';
import { Store } from '../server/store.js';
import { passwordHash, passwordMatches, digest } from '../server/security.js';

const password = 'Access control fixture password',
  hash = passwordHash(password);
const request = (ip = '192.0.2.1', username = 'admin', secret = password) => ({
  ip,
  body: { username, password: secret },
  headers: {},
  secure: true,
  protocol: 'https',
  get: () => 'console.example',
});
const response = () => ({
  cookies: [],
  cookie(name, value, options) {
    this.cookies.push({ name, value, options });
  },
  clearCookie() {},
  json(value) {
    this.data = value;
  },
  redirect(status, url) {
    this.status = status;
    this.url = url;
  },
});
function fixture(t, options = {}) {
  t.mock.method(Date, 'now', () => Date.parse('2026-11-01T00:00:00Z'));
  const store = new Store(join(tempDir('factory-auth-rate-'), 'factory.sqlite'));
  t.after(() => store.close());
  store.put('user', { id: 'admin', role: 'admin', tenantIds: ['*'], passwordHash: hash });
  store.put('authPolicy', { id: 'console', publicUrl: 'https://console.example' });
  const auth = new Authentication({ store, key: Buffer.alloc(32), ...options }),
    delays = [];
  t.mock.method(auth, 'delay', async (ms) => {
    delays.push(ms);
  });
  return { store, auth, delays };
}

test('local failures refuse only their source; another source and a trusted device work', async (t) => {
  const { auth } = fixture(t),
    trusted = response();
  await auth.local(request(), trusted);
  const value = trusted.cookies.find((c) => c.name === 'factory_device').value;
  for (let i = 0; i < 10; i++)
    await assert.rejects(
      auth.local(request('192.0.2.10', i % 2 ? 'ADMIN' : 'admin', 'wrong'), response()),
      { status: 401 },
    );
  await assert.rejects(auth.local(request('192.0.2.10'), response()), { status: 429 });
  await auth.local(request('192.0.2.20'), response());
  await assert.rejects(auth.local(request('192.0.2.10'), response()), { status: 429 });
  const res = response();
  await auth.local(
    { ...request('192.0.2.10'), headers: { cookie: 'factory_device=' + value } },
    res,
  );
  assert.ok(res.data.csrf);
});

test('LDAP global ceiling is one hundred; a trusted device has its own ten-attempt budget', async (t) => {
  let binds = 0;
  const { store, auth } = fixture(t, {
    protocols: {
      ldap: async (_p, username, secret) => {
        binds++;
        if (secret !== password) throw Error('Invalid credentials');
        return { subject: username, name: username, groups: [] };
      },
    },
  });
  const p = store.put('authProvider', {
      id: 'directory',
      type: 'ldap',
      enabled: true,
      revision: 1,
      defaultRole: 'viewer',
      accessTenantIds: ['local'],
      rules: [],
    }),
    trusted = response();
  await auth.ldap(request('trusted', 'alice'), trusted, p);
  const cookie = 'factory_device=' + trusted.cookies.find((c) => c.name === 'factory_device').value;
  for (let i = 0; i < 100; i++)
    await assert.rejects(auth.ldap(request('192.0.2.' + i, 'alice', 'wrong'), response(), p), {
      status: 401,
    });
  await assert.rejects(auth.ldap(request('fresh', 'ALICE'), response(), p), { status: 429 });
  assert.equal(binds, 101);
  for (let i = 0; i < 10; i++)
    await assert.rejects(
      auth.ldap(
        { ...request('device-' + i, 'alice', 'wrong'), headers: { cookie } },
        response(),
        p,
      ),
      { status: 401 },
    );
  await assert.rejects(
    auth.ldap({ ...request('device-fresh', 'alice'), headers: { cookie } }, response(), p),
    { status: 429 },
  );
  assert.equal(binds, 111);
});

test('LDAP refuses only the exhausted source network and refunds a different source success', async (t) => {
  const { store, auth } = fixture(t, {
    protocols: {
      ldap: async (_p, username, secret) => {
        if (secret !== password) throw Error('Invalid credentials');
        return { subject: username, name: username, groups: [] };
      },
    },
  });
  const p = store.put('authProvider', {
    id: 'directory',
    type: 'ldap',
    enabled: true,
    revision: 1,
    defaultRole: 'viewer',
    accessTenantIds: ['local'],
    rules: [],
  });
  for (let i = 0; i < 10; i++)
    await assert.rejects(
      auth.ldap(request('2001:db8:12:34::' + i, 'alice', 'wrong'), response(), p),
      { status: 401 },
    );
  await assert.rejects(auth.ldap(request('2001:db8:12:34::ffff', 'alice'), response(), p), {
    status: 429,
  });
  await auth.ldap(request('2001:db8:12:35::1', 'alice'), response(), p);
  await assert.rejects(auth.ldap(request('2001:db8:12:34::ffff', 'alice'), response(), p), {
    status: 429,
  });
});

test('distributed account and IP budgets expire after fifteen minutes', async (t) => {
  const { auth } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 100; i++)
    await assert.rejects(auth.local(request('192.0.2.' + i, 'admin', 'wrong'), response()), {
      status: 401,
    });
  await assert.rejects(auth.local(request('fresh'), response()), { status: 429 });
  for (let i = 0; i < 100; i++) await auth.rate(request('shared-ip'), 'local:person-' + i);
  await assert.rejects(auth.rate(request('shared-ip'), 'local:new-person'), { status: 429 });
  now += 900000;
  const res = response();
  await auth.local(request('fresh'), res);
  assert.ok(res.data.csrf);
  await auth.rate(request('shared-ip'), 'local:new-person');
});

test('successful password login resets only its own account and source budget', async (t) => {
  const { store, auth } = fixture(t);
  store.put('user', { id: 'other', role: 'viewer', passwordHash: hash });
  for (let i = 0; i < 5; i++)
    await assert.rejects(auth.local(request('caller', 'admin', 'wrong'), response()), {
      status: 401,
    });
  await auth.local(request('caller'), response());
  for (let i = 0; i < 10; i++)
    await assert.rejects(auth.local(request('attacker', 'admin', 'wrong'), response()), {
      status: 401,
    });
  await auth.local(request('attacker', 'other'), response());
  await assert.rejects(auth.local(request('attacker'), response()), { status: 429 });
  for (let i = 0; i < 10; i++)
    await assert.rejects(auth.local(request('caller', 'admin', 'wrong'), response()), {
      status: 401,
    });
  await assert.rejects(auth.local(request('caller'), response()), { status: 429 });
});

test('parallel reservations cannot exceed source or global ceilings', async (t) => {
  const { auth } = fixture(t);
  const source = await Promise.allSettled(
    Array.from({ length: 30 }, () => auth.rate(request('same'), 'local:admin')),
  );
  assert.equal(source.filter((r) => r.status === 'fulfilled').length, 10);
  assert.ok(source.filter((r) => r.status === 'rejected').every((r) => r.reason.status === 429));
  const global = await Promise.allSettled(
    Array.from({ length: 120 }, (_, i) => auth.rate(request('source-' + i), 'local:admin')),
  );
  assert.equal(global.filter((r) => r.status === 'fulfilled').length, 90);
  assert.ok(global.filter((r) => r.status === 'rejected').every((r) => r.reason.status === 429));
});

test('host recovery clears attempts on a running Authentication instance', async (t) => {
  const { store, auth } = fixture(t);
  for (let i = 0; i < 10; i++) await auth.rate(request('locked'), 'local:admin');
  await assert.rejects(auth.local(request('locked'), response()), { status: 429 });
  execFileSync(process.execPath, [
    fileURLToPath(new URL('../tools/recover-auth.mjs', import.meta.url)),
    '--data',
    dirname(store.db.location()),
    '--confirm-local-recovery',
  ]);
  await auth.local(request('locked'), response());
  assert.equal(auth.attempts.size, 0);
});

test('directory checks retain one fixed ten-attempt budget across sources and successful checks', async (t) => {
  const { store, auth } = fixture(t, {
    protocols: { probeDirectory: async () => ({ ok: true, steps: [] }) },
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const provider = store.put('authProvider', { id: 'directory', tenantId: 'local', type: 'ldap' });
  const check = (id, ip) =>
    auth.checkDirectory({ ...request(ip), user: { id: 'admin' } }, { ...provider, id });
  for (let i = 0; i < 10; i++) assert.equal((await check(provider.id, 'source-' + i)).ok, true);
  await assert.rejects(check(provider.id, 'new-source'), { status: 429 });
  assert.equal((await check('another-directory', 'new-source')).ok, true);
  now += 900000;
  assert.equal((await check(provider.id, 'new-source')).ok, true);
});

test('parallel directory checks reserve the fixed budget before awaiting the probe', async (t) => {
  const gate = Promise.withResolvers();
  const { auth } = fixture(t, {
    protocols: {
      probeDirectory: async () => {
        await gate.promise;
        return { ok: true, steps: [] };
      },
    },
  });
  const checks = Array.from({ length: 20 }, (_, i) =>
    auth.checkDirectory(
      { ...request('source-' + i), user: { id: 'admin' } },
      { id: 'directory', type: 'ldap' },
    ),
  );
  const settled = Promise.allSettled(checks);
  gate.resolve();
  const results = await settled;
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 10);
  assert.ok(results.filter((r) => r.status === 'rejected').every((r) => r.reason.status === 429));
});

test('a delayed LDAP success cannot refund replacement budgets after expiry', async (t) => {
  const gate = Promise.withResolvers();
  const { store, auth } = fixture(t, {
    protocols: {
      ldap: async (_p, username) => {
        await gate.promise;
        return { subject: username, name: username, groups: [] };
      },
    },
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const p = store.put('authProvider', {
    id: 'directory',
    type: 'ldap',
    enabled: true,
    revision: 1,
    defaultRole: 'viewer',
    accessTenantIds: ['local'],
    rules: [],
  });
  const pending = auth.ldap(request('shared', 'alice'), response(), p);
  try {
    await Promise.resolve();
    now += 900000;
    await auth.rate(request('shared'), 'directory:alice');
    const replacement = [...auth.attempts];
    assert.equal(replacement.length, 3);
    gate.resolve();
    await pending;
    for (const [key, item] of replacement) {
      assert.equal(auth.attempts.get(key), item);
      assert.equal(item.count, 1);
    }
  } finally {
    gate.resolve();
    await pending;
  }
});

for (const method of ['local', 'ldap'])
  test(method + ' successful logins refund the shared NAT budget', async (t) => {
    const { store, auth } = fixture(t, {
      protocols: {
        ldap: async (_p, username, secret) => {
          if (secret !== password) throw Error('Invalid credentials');
          return { subject: username, name: username, groups: [] };
        },
      },
    });
    const p = store.put('authProvider', {
      id: 'directory',
      type: 'ldap',
      enabled: true,
      revision: 1,
      defaultRole: 'viewer',
      accessTenantIds: ['local'],
      rules: [],
    });
    for (let i = 0; i < 5; i++)
      await assert.rejects(auth[method](request('shared-nat', 'admin', 'wrong'), response(), p), {
        status: 401,
      });
    for (let i = 0; i < 101; i++) await auth[method](request('shared-nat'), response(), p);
    assert.equal(auth.attempt('ip:shared-nat').count, 5);
  });

test('unknown, disabled, federated and wrong-password users each run one password verification', async (t) => {
  const calls = [],
    { store, auth } = fixture(t, {
      verifyPassword: (...args) => {
        calls.push(args);
        return passwordMatches(...args);
      },
    });
  store.put('user', { id: 'disabled', disabled: true, passwordHash: hash });
  store.put('user', { id: 'federated', providerId: 'oidc', passwordHash: hash });
  const dummy = [];
  for (const username of ['unknown', 'disabled', 'federated', 'admin']) {
    calls.length = 0;
    await assert.rejects(auth.local(request('192.0.2.1', username, 'wrong'), response()), {
      status: 401,
      message: 'Incorrect username or password',
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'wrong');
    if (username === 'admin') assert.equal(calls[0][1], hash);
    else dummy.push(calls[0][1]);
  }
  assert.equal(new Set(dummy).size, 1);
  assert.notEqual(dummy[0], hash);
  t.mock.method(auth, 'verifyPassword', () => true);
  for (const username of ['unknown', 'disabled', 'federated'])
    await assert.rejects(auth.local(request('192.0.2.1', username), response()), { status: 401 });
});

test('policy changes while the rate check yields cannot create a local session', async (t) => {
  const { store, auth } = fixture(t);
  t.mock.method(auth, 'rate', async () => {
    store.put('authPolicy', { id: 'console', mode: 'single', providerId: 'oidc' });
  });
  await assert.rejects(auth.local(request(), response()), { status: 403 });
  assert.equal(store.all('session').length, 0);
});

test('unique username spray keeps the rate table bounded without sweeping every request', async (t) => {
  const { auth } = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let sweeps = 0;
  const iterate = auth.attempts[Symbol.iterator].bind(auth.attempts);
  t.mock.method(auth.attempts, Symbol.iterator, () => {
    sweeps++;
    return iterate();
  });
  let blocked = 0;
  for (let i = 0; i < 12000; i++) {
    try {
      await auth.rate(request('spray-' + i), 'local:user-' + i);
    } catch (error) {
      assert.equal(error.status, 429);
      blocked++;
    }
    assert.ok(auth.attempts.size <= 10000);
  }
  assert.equal(blocked, 0);
  assert.equal(auth.attempts.size, 10000);
  assert.equal(sweeps, 1);
  assert.equal(auth.attempts.has('ip:spray-0'), false);
  now += 60000;
  await auth.rate(request('new-client'), 'local:new-user');
  assert.equal(sweeps, 2);
  now += 900000;
  await auth.rate(request('new-client'), 'local:new-user');
  assert.equal(auth.attempts.size, 3);
});

test('SSO reserves at most fifty outstanding flows per IP before protocol setup awaits', async (t) => {
  const gate = Promise.withResolvers(),
    { store, auth } = fixture(t, {
      protocols: {
        begin: async () => {
          await gate.promise;
          return 'https://idp.example/authorize';
        },
      },
    }),
    p = { id: 'oidc', type: 'oidc', revision: 1 };
  const starts = Array.from({ length: 50 }, () => auth.begin(request(), response(), p));
  try {
    assert.equal(store.all('authFlow').length, 50);
    assert.ok(store.all('authFlow').every((flow) => flow.pending));
    await assert.rejects(auth.begin(request(), response(), p), { status: 429 });
    const other = auth.begin(request('192.0.2.2'), response(), p);
    gate.resolve();
    await Promise.all([...starts, other]);
    assert.equal(store.all('authFlow').length, 51);
    assert.ok(store.all('authFlow').every((flow) => !flow.pending));
  } finally {
    gate.resolve();
    await Promise.allSettled(starts);
  }
});

test('failed SSO setup frees its flow slot but retains the hundred-start IP budget', async (t) => {
  const { store, auth } = fixture(t, {
      protocols: {
        begin: async () => {
          throw Error('Discovery failed');
        },
      },
    }),
    p = { id: 'oidc', type: 'oidc', revision: 1 };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 100; i++)
    await assert.rejects(auth.begin(request(), response(), p), /Discovery failed/);
  assert.equal(store.all('authFlow').length, 0);
  await assert.rejects(auth.begin(request(), response(), p), { status: 429 });
  now += 900000;
  await assert.rejects(auth.begin(request(), response(), p), /Discovery failed/);
});

test('expired SSO reservations free slots and late setup cannot resurrect an expired flow', async (t) => {
  const gate = Promise.withResolvers(),
    { store, auth } = fixture(t, {
      protocols: {
        begin: async () => {
          await gate.promise;
          return 'https://idp.example/authorize';
        },
      },
    }),
    p = { id: 'oidc', type: 'oidc', revision: 1 };
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const old = auth.begin(request(), response(), p),
    rejected = assert.rejects(old, /expired/);
  now += 300001;
  const fresh = auth.begin(request(), response(), p);
  assert.equal(store.all('authFlow').length, 1);
  gate.resolve();
  await rejected;
  await fresh;
  assert.equal(store.all('authFlow').length, 1);
});

test('SSO refunds only the original start budget, including callbacks from a different IP', async (t) => {
  const { store, auth } = fixture(t, {
      protocols: {
        begin: async () => 'https://idp.example/authorize',
        complete: async () => ({ subject: 'alice', name: 'Alice', groups: [] }),
      },
    }),
    p = store.put('authProvider', {
      id: 'oidc',
      type: 'oidc',
      revision: 1,
      enabled: true,
      defaultRole: 'viewer',
      accessTenantIds: ['local'],
      rules: [],
    });
  const cookies = [];
  await auth.begin(request(), { cookie: (_name, value) => cookies.push(value) }, p);
  const [flow] = store.all('authFlow'),
    res = response();
  await auth.callback(
    {
      ...request('192.0.2.2'),
      method: 'GET',
      params: { id: p.id },
      query: { state: flow.state },
      headers: { cookie: 'factory_auth=' + cookies[0] },
      originalUrl: '/auth/p/oidc/callback?state=' + flow.state,
    },
    res,
  );
  assert.equal(res.url, '/');
  assert.equal(store.all('authFlow').length, 0);
  assert.equal(auth.attempts.has('start:' + digest('192.0.2.1')), false);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await auth.begin(request(), response(), p);
  const old = store.all('authFlow')[0];
  auth.attempts.delete(old.startKey);
  await auth.begin(request(), response(), p);
  auth.refundStart(old);
  assert.equal(auth.attempt(old.startKey).count, 1);
  now += 900000;
  await auth.begin(request(), response(), p);
  auth.refundStart(old);
  assert.equal(auth.attempt(old.startKey).count, 1);
  assert.doesNotThrow(() => auth.refundStart({}));
});
