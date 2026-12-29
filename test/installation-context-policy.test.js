import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { createApplication } from '../server/index.js';
import {
  effectiveContext,
  readPolicy,
  savePolicy,
  userInstallCapability,
  assertUserInstallAllowed,
} from '../server/installation-context.js';
import { recordKinds, volatileRecordKinds } from '../server/record-kinds.js';
import { tempDir } from './temp.js';

const a = { id: 'customer-a', directoryId: '11111111-1111-4111-8111-111111111111' },
  b = { id: 'customer-b', directoryId: '22222222-2222-4222-8222-222222222222' },
  local = { id: 'local' };
const policy = (overrides = {}) => ({
  id: 'platform',
  schemaVersion: 1,
  revision: 0,
  userInstallationsEnabled: true,
  enabledCustomers: [{ tenantId: a.id, directoryId: a.directoryId }],
  localPackagingEnabled: false,
  ...overrides,
});
function fixture(t) {
  const store = new Store(join(tempDir('installation-policy-'), 'db.sqlite'));
  t.after(() => store.close());
  for (const tenant of [a, b, local]) store.put('tenant', tenant);
  return store;
}
test('missing, malformed and unreadable policy fail closed without throwing', (t) => {
  const store = fixture(t);
  assert.equal(effectiveContext({}), 'system');
  assert.equal(effectiveContext({ installContext: 'user' }), 'user');
  assert.equal(readPolicy(store).policy.userInstallationsEnabled, false);
  assert.match(userInstallCapability(store, a).reason, /Platform off/);
  for (const invalid of [
    { ...policy(), userInstallationsEnabled: 'true' },
    { ...policy(), tenantId: 'a' },
    { ...policy(), unexpected: true },
    { ...policy(), enabledCustomers: [{ tenantId: a.id, directoryId: 'invalid' }] },
    { ...policy(), schemaVersion: 2 },
  ]) {
    store.remove('installationContextPolicy', invalid.id);
    store.put('installationContextPolicy', invalid);
    assert.equal(userInstallCapability(store, a).enabled, false);
    assert.match(readPolicy(store).reason, /invalid/);
  }
  assert.match(
    readPolicy({
      get() {
        throw Error('bad database');
      },
    }).reason,
    /could not be read/,
  );
  assert.doesNotThrow(() => assertUserInstallAllowed(store, a, 'system'));
});
test('platform switch, customer directory pairs and local opt-in are all required', (t) => {
  const store = fixture(t);
  savePolicy(store, policy(), 'admin');
  assert.equal(userInstallCapability(store, a).enabled, true);
  assert.doesNotThrow(() => assertUserInstallAllowed(store, a, { installContext: 'user' }));
  assert.throws(() => assertUserInstallAllowed(store, b, 'user'), {
    status: 403,
    code: 'USER_INSTALLATIONS_DISABLED',
    message: 'Customer not enabled for user installations',
  });
  assert.match(userInstallCapability(store, local).reason, /Local packaging off/);
  store.put('tenant', { ...a, directoryId: b.directoryId });
  assert.match(userInstallCapability(store, a).reason, /Directory changed/);
  savePolicy(
    store,
    policy({ revision: 1, localPackagingEnabled: true, enabledCustomers: [] }),
    'admin',
  );
  assert.equal(userInstallCapability(store, local).enabled, true);
  savePolicy(
    store,
    policy({
      revision: 2,
      userInstallationsEnabled: false,
      localPackagingEnabled: true,
      enabledCustomers: [],
    }),
    'admin',
  );
  for (const tenant of [a, b, local])
    assert.throws(() => assertUserInstallAllowed(store, tenant, 'user'), /Platform off/);
});
test('policy is durable, audited, strict and revision checked', () => {
  const path = join(tempDir('installation-durable-'), 'db.sqlite');
  let store = new Store(path);
  try {
    store.put('tenant', a);
    const saved = savePolicy(store, policy(), 'admin');
    assert.equal(saved.revision, 1);
    assert.equal(store.get('installationContextPolicy', 'platform').tenantId, undefined);
    assert.equal(recordKinds.has('installationContextPolicy'), true);
    assert.equal(volatileRecordKinds.has('installationContextPolicy'), false);
    assert.equal(store.events('')[0].action, 'installationContext.policy.updated');
    assert.throws(() => savePolicy(store, policy(), 'admin'), { status: 409 });
    assert.throws(() =>
      savePolicy(store, policy({ revision: 1, tenantId: 'customer-a' }), 'admin'),
    );
    store.close();
    store = new Store(path);
    assert.deepEqual(readPolicy(store), { policy: saved, reason: null });
  } finally {
    store.close();
  }
});

for (const stale of ['deleted customer', 'changed directory'])
  test(`a ${stale} cannot block disabling or removing an unchanged policy entry`, (t) => {
    const store = fixture(t);
    let saved = savePolicy(store, policy(), 'admin');
    const entry = saved.enabledCustomers[0];
    if (stale === 'deleted customer') store.remove('tenant', a.id);
    else store.put('tenant', { ...a, directoryId: b.directoryId });
    const denied = () => assert.equal(userInstallCapability(store, a).enabled, false);
    denied();
    saved = savePolicy(store, { ...saved, userInstallationsEnabled: false }, 'admin');
    assert.equal(saved.userInstallationsEnabled, false);
    assert.deepEqual(saved.enabledCustomers, [entry]);
    denied();
    assert.equal(store.events('')[0].detail.userInstallationsEnabled, false);
    // Keeping stale entries never restores access, including when the switch is turned back on.
    saved = savePolicy(store, { ...saved, userInstallationsEnabled: true }, 'admin');
    denied();
    for (const duplicate of [entry, { ...entry, directoryId: b.directoryId }]) {
      assert.throws(
        () =>
          savePolicy(
            store,
            { ...saved, userInstallationsEnabled: false, enabledCustomers: [entry, duplicate] },
            'admin',
          ),
        { status: 400, message: 'Choose each customer once' },
      );
      assert.deepEqual(readPolicy(store).policy, saved);
      denied();
    }
    saved = savePolicy(store, { ...saved, enabledCustomers: [] }, 'admin');
    assert.deepEqual(saved.enabledCustomers, []);
    denied();
    for (const userInstallationsEnabled of [true, false]) {
      const auditCount = store.events('').length;
      assert.throws(
        () =>
          savePolicy(
            store,
            { ...saved, userInstallationsEnabled, enabledCustomers: [entry] },
            'admin',
          ),
        { status: 400 },
      );
      assert.deepEqual(readPolicy(store).policy, saved);
      assert.equal(store.events('').length, auditCount);
      denied();
    }
    saved = savePolicy(store, { ...saved, userInstallationsEnabled: false }, 'admin');
    assert.equal(saved.userInstallationsEnabled, false);
    denied();
  });

test('changing an existing policy entry directory requires the current tenant directory', (t) => {
  const store = fixture(t);
  let saved = savePolicy(store, policy(), 'admin');
  const changed = { tenantId: a.id, directoryId: b.directoryId };
  for (const userInstallationsEnabled of [true, false]) {
    assert.throws(
      () =>
        savePolicy(
          store,
          { ...saved, userInstallationsEnabled, enabledCustomers: [changed] },
          'admin',
        ),
      { status: 400 },
    );
    assert.deepEqual(readPolicy(store).policy, saved);
  }
  store.put('tenant', { ...a, directoryId: b.directoryId });
  assert.equal(userInstallCapability(store, a).enabled, false);
  saved = savePolicy(store, { ...saved, enabledCustomers: [changed] }, 'admin');
  assert.deepEqual(saved.enabledCustomers, [changed]);
  assert.equal(userInstallCapability(store, a).enabled, true);
});

test('policy API requires admin, scoped capability hides allowlist, and errors retain safe codes', async (t) => {
  const { app, store } = createApplication({
    dataDir: tempDir('installation-api-'),
    password: 'Installation policy fixture 2026',
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    store.close();
  });
  for (const tenant of [a, b]) store.put('tenant', tenant);
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api` + path, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (username, password) => {
    const result = await api('/login', 'POST', { username, password });
    assert.equal(result.status, 200);
    cookie = result.headers.get('set-cookie').split(';')[0];
    csrf = result.data.csrf;
  };
  await login('admin', 'Installation policy fixture 2026');
  assert.equal(
    (await api('/installation-context/policy')).data.policy.userInstallationsEnabled,
    false,
  );
  assert.equal((await api('/installation-context/policy', 'PUT', policy())).status, 200);
  const stale = await api('/installation-context/policy', 'PUT', policy());
  assert.equal(stale.status, 409);
  assert.equal(stale.data.code, 'INSTALL_CONTEXT_POLICY_CHANGED');
  assert.equal(
    (await api('/installation-context/policy', 'PUT', policy({ revision: 1, extra: 1 }))).status,
    400,
  );
  await api('/users', 'POST', {
    username: 'context-operator',
    name: 'Operator',
    password: 'Context operator password 2026',
    role: 'operator',
    tenantIds: [a.id],
  });
  await login('context-operator', 'Context operator password 2026');
  assert.equal((await api('/installation-context/policy')).status, 403);
  assert.equal(
    (await api('/installation-context/policy', 'PUT', policy({ revision: 1 }))).status,
    403,
  );
  const capability = await api(`/tenants/${a.id}/installation-context/capability`);
  assert.equal(capability.status, 200);
  assert.deepEqual(capability.data, { enabled: true, reason: 'Customer and directory enabled' });
  assert.equal((await api(`/tenants/${b.id}/installation-context/capability`)).status, 404);
});
