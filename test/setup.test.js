import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { encrypt } from '../server/security.js';
import { Notifications } from '../server/notifications.js';
import { Store } from '../server/store.js';
import { Setup } from '../server/setup.js';
import { tempDir } from './temp.js';
function fixture(fresh = true) {
  const dir = tempDir('flytimp-setup-'),
    store = new Store(join(dir, 'db.sqlite'));
  store.put('user', { id: 'admin' });
  store.put('tenant', {
    id: 'local',
    name: 'Local packaging',
    settings: { companyName: 'Existing brand' },
  });
  const setup = new Setup(store, dir, dir, fresh, {
    checks: () => [{ name: 'Fixture tools', ready: true }],
  });
  return {
    store,
    setup,
    advance: (action, extra = {}) =>
      setup.advance({ revision: setup.progress().revision, action, ...extra }, 'admin'),
  };
}
test('fresh setup resumes, requires password rotation and preserves optional settings', () => {
  const f = fixture();
  try {
    const { store, setup, advance } = f;
    assert.equal(setup.status().status, 'active');
    assert.equal(setup.status().permissionGuide.delivery.length, 8);
    assert.equal(setup.status().permissionGuide.email[0].permission, 'Mail.Send');
    advance('continue');
    assert.throws(() => advance('continue'), /password/);
    store.put('user', { id: 'admin', passwordChangedAt: new Date().toISOString() });
    advance('continue');
    advance('continue');
    advance('continue');
    advance('skip');
    advance('skip');
    advance('skip');
    assert.equal(setup.progress().step, 7);
    assert.deepEqual(setup.progress().skipped, [4, 5, 6]);
    const resumed = new Setup(store, '.', '.', false, { checks: () => [{ ready: true }] });
    assert.equal(resumed.progress().step, 7);
    advance('finish');
    assert.equal(setup.progress().status, 'completed');
    assert.equal(store.get('tenant', 'local').settings.companyName, 'Existing brand');
  } finally {
    f.store.close();
  }
});
test('upgrades are offered setup without creating or resetting configuration', () => {
  const f = fixture(false);
  try {
    assert.equal(f.setup.status().status, 'available');
    assert.equal(f.store.get('platformSetup', 'installation'), null);
    f.advance('start');
    f.advance('later');
    assert.equal(f.setup.progress().status, 'paused');
    f.advance('start');
    assert.equal(f.setup.progress().status, 'active');
    assert.throws(
      () => f.setup.advance({ revision: 0, action: 'continue' }, 'admin'),
      /another session/,
    );
  } finally {
    f.store.close();
  }
});
test('customer connection and provider-only recovery cannot be marked complete blindly', () => {
  const f = fixture();
  try {
    f.store.put('user', { id: 'admin', passwordChangedAt: 'now' });
    for (let i = 0; i < 3; i++) f.advance('continue');
    f.store.put('tenant', { id: 'customer', connectionStatus: 'error' });
    f.advance('select', { tenantId: 'customer' });
    assert.equal(f.setup.status().tenantId, 'customer');
    assert.equal(f.setup.status().step, 3);
    assert.throws(() => f.advance('continue', { tenantId: 'customer' }), /connection/);
    f.advance('skip');
    f.advance('skip');
    f.advance('skip');
    f.store.put('authPolicy', {
      id: 'console',
      mode: 'single',
      providerId: 'sso',
      localEnabled: false,
    });
    assert.throws(() => f.advance('continue'), /host recovery/);
    f.advance('continue', { recoveryAcknowledged: true });
    f.advance('finish');
  } finally {
    f.store.close();
  }
});

test('existing setup keeps its selected workspace but belongs to the installation after reopening', (t) => {
  const dir = tempDir('setup-owner-');
  const path = join(dir, 'db.sqlite');
  const now = () => Date.parse('2026-10-20T12:00:00Z');
  const original = new Store(path, { now });
  let saved;
  try {
    original.put('tenant', { id: 'local' });
    original.put('tenant', { id: 'customer' });
    saved = original.put('platformSetup', {
      id: 'installation',
      tenantId: 'customer',
      status: 'active',
      step: 3,
      revision: 5,
      fresh: true,
      completed: [0, 1, 2],
      skipped: [],
    });
    original.db.exec(
      "UPDATE records SET tenant='customer' WHERE kind='platformSetup' AND id='installation'",
    );
  } finally {
    original.close();
  }
  const store = new Store(path, { now });
  t.after(() => store.close());
  const setup = new Setup(store, dir, dir, false, { checks: () => [] });
  assert.deepEqual(store.get('platformSetup', 'installation', ''), saved);
  assert.equal(store.get('platformSetup', 'installation', 'customer'), null);
  assert.equal(setup.status().tenantId, 'customer');
  assert.equal(setup.advance({ action: 'skip', revision: 5 }, 'admin').tenantId, 'local');
  assert.equal(store.get('platformSetup', 'installation', '').revision, 6);
});
test('optional setup remembers dismissal across instances and detects saved configuration', (t) => {
  const { store, setup } = fixture();
  t.after(() => store.close());
  assert.deepEqual(setup.optionalTasks(), ['notifications', 'sign-in', 'backup', 'logo']);
  setup.dismiss('backup', 'admin');
  assert.deepEqual(
    { ...store.db.prepare('SELECT actor,action,detail FROM audit ORDER BY seq DESC').get() },
    { actor: 'admin', action: 'platform.setup.dismiss', detail: '{"task":"backup"}' },
  );
  store.put('authProvider', { id: 'one', enabled: true });
  assert.deepEqual(new Setup(store, '.', '.', false).optionalTasks(), ['notifications', 'logo']);
  store.put('tenant', { id: 'one', settings: { psadtBranding: { logoBase64: '' } } });
  assert.ok(setup.optionalTasks().includes('logo'));
  store.put('tenant', { id: 'one', settings: { psadtBranding: { logoDarkBase64: 'fixture' } } });
  assert.deepEqual(setup.optionalTasks(), ['notifications']);
});

test('notifications count as set up for one customer, for all customers, but not for a former directory', (t) => {
  const { store } = fixture();
  t.after(() => store.close());
  const now = store.now;
  const key = Buffer.alloc(32, 7);
  const notifications = new Notifications(store, null, key, { now });
  const setup = new Setup(store, '.', '.', false, {
    notificationsReady: () => notifications.configured(),
  });
  const save = (id, directoryId, enabled) =>
    store.put('notificationConfig', {
      id,
      tenantId: id,
      directoryId,
      encrypted: encrypt(JSON.stringify({ enabled }), key),
    });
  const open = () => setup.optionalTasks().includes('notifications');
  store.put('tenant', { id: 'one', directoryId: 'current' });
  save('one', 'current', false);
  assert.equal(open(), true);
  save('one', 'former', true);
  assert.equal(open(), true);
  save('one', 'current', true);
  assert.equal(open(), false);
  store.remove('notificationConfig', 'one');
  save('*', null, true);
  assert.equal(notifications.config('*').enabled, true);
  assert.equal(open(), false);
});
