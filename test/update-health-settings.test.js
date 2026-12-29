import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { createApplication } from '../server/index.js';
import {
  effectiveUpdateHealthSettings,
  updateHealthPlatformSettings,
  saveUpdateHealthSettings,
  updateHealthCodeDefaults,
} from '../server/update-health-settings.js';
import { recordKinds, volatileRecordKinds } from '../server/record-kinds.js';
import { tempDir } from './temp.js';

const tenant = { id: 'customer-a', directoryId: '11111111-1111-4111-8111-111111111111' };
const group = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function fixture(t) {
  const path = join(tempDir('update-health-settings-'), 'db.sqlite'),
    store = new Store(path);
  t.after(() => store.close());
  store.put('tenant', tenant);
  return store;
}
const input = (revision, extra = {}) => ({
  revision,
  expectedDirectoryId: tenant.directoryId,
  ...extra,
});
test('code defaults are centralized, settings inherit per top-level field and writes are audited', (t) => {
  const store = fixture(t);
  assert.deepEqual(effectiveUpdateHealthSettings(store, tenant), {
    ...structuredClone(updateHealthCodeDefaults),
    source: {
      remediation: 'platform',
      fixWorkflow: 'platform',
      contentRefresh: 'platform',
      staleRebuilds: 'platform',
    },
    directoryId: tenant.directoryId,
    revision: 0,
    platformRevision: 0,
  });
  assert.equal(store.all('updateHealthPolicy').length, 0);
  let platform = saveUpdateHealthSettings(
    store,
    null,
    {
      revision: 0,
      fixWorkflow: 'approve-first',
      remediation: { ...structuredClone(updateHealthCodeDefaults.remediation), mode: 'report' },
    },
    'admin',
  );
  assert.equal(platform.revision, 1);
  assert.equal(effectiveUpdateHealthSettings(store, tenant).fixWorkflow, 'approve-first');
  let own = saveUpdateHealthSettings(store, tenant, input(0, { fixWorkflow: 'off' }), 'admin');
  assert.equal(own.source.remediation, 'platform');
  assert.equal(own.source.fixWorkflow, 'customer');
  assert.equal(own.revision, 1);
  platform = saveUpdateHealthSettings(
    store,
    null,
    { revision: 1, fixWorkflow: 'auto-apply' },
    'admin',
  );
  assert.equal(effectiveUpdateHealthSettings(store, tenant).fixWorkflow, 'off');
  assert.equal(
    effectiveUpdateHealthSettings(store, tenant).remediation.mode,
    updateHealthCodeDefaults.remediation.mode,
  );
  own = saveUpdateHealthSettings(
    store,
    tenant,
    input(1, { fixWorkflow: null, remediation: null }),
    'admin',
  );
  assert.equal(own.fixWorkflow, platform.fixWorkflow);
  assert.equal(own.revision, 2);
  assert.deepEqual(own.source, {
    remediation: 'platform',
    fixWorkflow: 'platform',
    contentRefresh: 'platform',
    staleRebuilds: 'platform',
  });
  const events = store.events(tenant.id);
  assert.equal(events[0].action, 'updateHealth.settings.changed');
  assert.equal(events[0].detail.before.fixWorkflow, 'off');
  assert.equal(events[0].detail.after.fixWorkflow, 'auto-apply');
  assert.equal(store.events('')[0].detail.scope, 'platform');
  assert.throws(() => saveUpdateHealthSettings(store, tenant, input(1), 'admin'), { status: 409 });
  assert.equal(store.events(tenant.id).length, events.length);
});
test('customer directory change hides overrides and rebinds only on an explicitly matching write', (t) => {
  const store = fixture(t);
  saveUpdateHealthSettings(store, tenant, input(0, { fixWorkflow: 'off' }), 'admin');
  const changed = store.put('tenant', {
    ...tenant,
    directoryId: '22222222-2222-4222-8222-222222222222',
  });
  assert.equal(
    effectiveUpdateHealthSettings(store, tenant).fixWorkflow,
    updateHealthCodeDefaults.fixWorkflow,
  );
  assert.equal(effectiveUpdateHealthSettings(store, tenant).revision, 0);
  assert.throws(() => saveUpdateHealthSettings(store, tenant, input(0), 'admin'), { status: 409 });
  assert.throws(() => saveUpdateHealthSettings(store, changed, input(0), 'admin'), { status: 409 });
  const saved = saveUpdateHealthSettings(
    store,
    changed,
    { revision: 0, expectedDirectoryId: changed.directoryId, fixWorkflow: 'off' },
    'admin',
  );
  assert.equal(saved.revision, 2);
  assert.equal(saved.directoryId, changed.directoryId);
});
test('strict validation rejects invalid groups, schedules, modes and fields without audit or record writes', (t) => {
  const store = fixture(t),
    remediation = structuredClone(updateHealthCodeDefaults.remediation);
  for (const extra of [
    { extra: true },
    { fixWorkflow: 'invalid' },
    { remediation: { ...remediation, extra: 1 } },
    { remediation: { ...remediation, mode: 'invalid' } },
    { remediation: { ...remediation, scope: 'groups' } },
    { remediation: { ...remediation, scope: 'groups', groupIds: ['invalid'] } },
    { remediation: { ...remediation, groupIds: [group, group.toUpperCase()] } },
    ...[0, 24, 1.5].map((interval) => ({
      remediation: { ...remediation, schedule: { kind: 'hourly', interval } },
    })),
    { remediation: { ...remediation, schedule: { kind: 'daily', interval: 2 } } },
    { remediation: { ...remediation, schedule: { kind: 'daily', interval: 1, extra: true } } },
  ])
    assert.throws(() => saveUpdateHealthSettings(store, tenant, input(0, extra), 'admin'));
  assert.equal(store.events(tenant.id).length, 0);
  assert.equal(store.all('updateHealthPolicy').length, 0);
  for (const interval of [1, 23]) {
    const revision = effectiveUpdateHealthSettings(store, tenant).revision;
    const saved = saveUpdateHealthSettings(
      store,
      tenant,
      input(revision, {
        remediation: {
          ...remediation,
          scope: 'groups',
          groupIds: [group],
          schedule: { kind: 'hourly', interval },
        },
      }),
      'admin',
    );
    assert.equal(saved.remediation.schedule.interval, interval);
  }
});
test('new settings kinds are durable release-integrity inputs', (t) => {
  const store = fixture(t);
  for (const kind of ['updateHealthDefaults', 'updateHealthPolicy']) {
    assert.equal(recordKinds.has(kind), true);
    assert.equal(volatileRecordKinds.has(kind), false);
  }
  saveUpdateHealthSettings(store, null, { revision: 0, fixWorkflow: 'off' }, 'admin');
  assert.equal(store.get('updateHealthDefaults', 'platform').tenantId, undefined);
  assert.equal(updateHealthPlatformSettings(store).fixWorkflow, 'off');
});

async function apiFixture(t, options = {}) {
  const c = createApplication({
    dataDir: tempDir('update-health-api-'),
    password: 'Update health fixture password 2026',
    ...options,
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  c.store.put('tenant', tenant);
  c.store.put('tenant', { ...tenant, id: 'customer-b' });
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (username) => {
    const r = await api('/login', 'POST', {
      username,
      password: 'Update health fixture password 2026',
    });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  await login('admin');
  for (const role of ['operator', 'viewer'])
    assert.equal(
      (
        await api('/users', 'POST', {
          username: role,
          name: role,
          role,
          password: 'Update health fixture password 2026',
          tenantIds: [tenant.id],
        })
      ).status,
      200,
    );
  return { ...c, api, login };
}
test('API enforces settings roles and customer scope; issues expose effective settings, counts and guarded audited actions', async (t) => {
  const f = await apiFixture(t),
    path = '/tenants/' + tenant.id + '/update-health';
  for (const [settingsPath, body] of [
    [path + '/settings', input(0, { contentRefresh: 'automatic' })],
    ['/update-health/defaults', { revision: 0, contentRefresh: 'automatic' }],
  ]) {
    const refused = await f.api(settingsPath, 'PUT', body);
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /Automatic content refresh is not available in this release/);
  }
  const issue = f.store.put('updateHealthIssue', {
    id: tenant.id + ':app-a:installer:2.0',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: 'app-a',
    version: '2.0',
    status: 'open',
    sampleDevices: [],
    fingerprint: 'a'.repeat(64),
    evidenceAt: new Date().toISOString(),
    class: 'installer',
  });
  const issuePath = path + '/issues/' + encodeURIComponent(issue.id);
  const action = { expectedDirectoryId: tenant.directoryId, fingerprint: issue.fingerprint };
  const view = await f.api(path);
  assert.equal(view.status, 200);
  assert.equal(view.data.remediation.state, 'needs-permission');
  assert.deepEqual(view.data.remediation.permission.missing, [
    'DeviceManagementScripts.ReadWrite.All',
  ]);
  assert.deepEqual(view.data.counts, { open: 1, decision: 0, dismissed: 0, resolved: 0 });
  const pendingFix = f.store.put('updateHealthFix', {
    id: 'pending-fix',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    issueId: issue.id,
    status: 'proposed',
    createdAt: new Date().toISOString(),
  });
  assert.equal((await f.api(path)).data.counts.decision, 1);
  f.store.put('updateHealthIssue', { ...issue, status: 'dismissed' });
  assert.equal((await f.api(path)).data.counts.decision, 0);
  f.store.put('updateHealthIssue', { ...issue, status: 'resolved' });
  assert.equal((await f.api(path)).data.counts.decision, 0);
  f.store.put('updateHealthIssue', issue);
  f.store.put('updateHealthFix', { ...pendingFix, status: 'approved' });
  assert.equal((await f.api(path)).data.counts.decision, 0);
  assert.equal((await f.api(issuePath)).data.evidenceLabel, issue.evidenceLabel);
  assert.equal(
    (await f.api('/update-health/defaults', 'PUT', { revision: 0, fixWorkflow: 'off' })).status,
    200,
  );
  assert.equal(
    (await f.api(path + '/settings', 'PUT', input(0, { fixWorkflow: 'approve-first' }))).status,
    200,
  );
  assert.equal((await f.api(path + '/settings', 'PUT', input(0))).status, 409);
  assert.equal(
    (await f.api(path + '/settings', 'PUT', input(1, { unexpected: true }))).status,
    400,
  );
  await f.login('viewer');
  assert.equal((await f.api(path)).status, 200);
  assert.equal((await f.api(path + '/settings')).status, 200);
  assert.equal((await f.api(issuePath)).status, 200);
  assert.equal((await f.api(path + '/settings', 'PUT', input(1))).status, 403);
  assert.equal((await f.api(issuePath + '/dismiss', 'POST', action)).status, 403);
  assert.equal((await f.api('/update-health/defaults')).status, 403);
  await f.login('operator');
  assert.equal((await f.api(path + '/settings', 'PUT', input(1))).status, 403);
  assert.equal((await f.api('/update-health/defaults', 'PUT', { revision: 1 })).status, 403);
  assert.equal(
    (await f.api(issuePath + '/dismiss', 'POST', { ...action, fingerprint: 'b'.repeat(64) }))
      .status,
    409,
  );
  assert.equal((await f.api(issuePath + '/dismiss', 'POST', action)).data.status, 'dismissed');
  assert.equal((await f.api(issuePath + '/reopen', 'POST', action)).data.status, 'open');
  for (const suffix of ['', '/settings', '/issues/' + encodeURIComponent(issue.id)])
    assert.equal((await f.api('/tenants/customer-b/update-health' + suffix)).status, 404);
  assert.equal(
    (await f.api('/tenants/customer-b/update-health/settings', 'PUT', input(0))).status,
    404,
  );
  assert.equal(
    (
      await f.api(
        '/tenants/customer-b/update-health/issues/' + encodeURIComponent(issue.id) + '/dismiss',
        'POST',
        action,
      )
    ).status,
    404,
  );
  f.store.put('tenant', { ...tenant, directoryId: '22222222-2222-4222-8222-222222222222' });
  assert.equal((await f.api(issuePath)).status, 404);
  assert.equal((await f.api(issuePath + '/dismiss', 'POST', action)).status, 409);
  assert.equal((await f.api(path + '/settings')).data.source.fixWorkflow, 'platform');
  assert.ok(
    f.store.events(tenant.id).some((event) => event.action === 'updateHealth.issue.dismissed'),
  );
  assert.ok(
    f.store.events(tenant.id).some((event) => event.action === 'updateHealth.issue.reopened'),
  );
});
test('issue detail route preserves underscore and tilde version tokens without changing the displayed version', async (t) => {
  const f = await apiFixture(t);
  const connected = f.store.put('tenant', { ...tenant, connectionStatus: 'connected' });
  const version = '24.8.0 Build 4';
  f.store.put('recipe', { id: 'app-a', tenantId: tenant.id, name: 'Example application' });
  f.store.put('publication', {
    id: 'publication-a',
    tenantId: tenant.id,
    recipeId: 'app-a',
    appId: 'app-a',
    version,
  });
  const at = new Date().toISOString();
  f.store.put('deploymentTelemetry', {
    id: JSON.stringify([tenant.id, 'app-a']),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: 'app-a',
    name: 'Example application',
    requiredVersion: version,
    collectedAt: at,
    appStatus: 'available',
    devices: {
      complete: true,
      rows: [
        {
          deviceId: 'device-a',
          deviceName: 'Example device',
          state: 'failed',
          errorCode: 1603,
          reportedAt: at,
        },
      ],
    },
    users: { complete: true, rows: [] },
    assignments: { complete: true, rows: [] },
  });
  f.updateHealth.evaluate(connected);
  const issue = f.updateHealth.issues(connected)[0];
  assert.match(issue.id, /:24\.8\.0_Build_4~[a-f0-9]{8}$/);
  await f.login('viewer');
  const prefix = '/tenants/' + tenant.id + '/update-health/issues/';
  for (const id of [issue.id, encodeURIComponent(issue.id)]) {
    const response = await f.api(prefix + id);
    assert.equal(response.status, 200);
    assert.equal(response.data.id, issue.id);
    assert.equal(response.data.version, version);
    assert.deepEqual(response.data.samples, [
      { deviceId: 'device-a', deviceName: 'Example device', reportedAt: at },
    ]);
  }
  assert.equal(
    (await f.api('/tenants/customer-b/update-health/issues/' + encodeURIComponent(issue.id)))
      .status,
    404,
  );
});
test('status API accepts the future remediation service and rejects a directory change during its read', async (t) => {
  let change = false,
    store;
  const f = await apiFixture(t, {
    remediations: {
      tick: async () => {},
      status: async (customer) => {
        if (change) store.put('tenant', { ...customer, directoryId: group });
        return { status: 'needs-permission', detail: 'Consent required' };
      },
    },
  });
  store = f.store;
  assert.deepEqual((await f.api('/tenants/customer-a/update-health')).data.remediation, {
    status: 'needs-permission',
    detail: 'Consent required',
  });
  change = true;
  assert.equal((await f.api('/tenants/customer-a/update-health')).status, 409);
});

test('stored automatic content refresh reads as approval without rewriting durable settings', (t) => {
  const store = fixture(t);
  const platform = store.put('updateHealthDefaults', {
    id: 'platform',
    revision: 1,
    contentRefresh: 'automatic',
  });
  assert.equal(updateHealthPlatformSettings(store).contentRefresh, 'approve-first');
  assert.equal(effectiveUpdateHealthSettings(store, tenant).contentRefresh, 'approve-first');
  const own = store.put('updateHealthPolicy', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    revision: 1,
    contentRefresh: 'automatic',
  });
  assert.equal(effectiveUpdateHealthSettings(store, tenant).contentRefresh, 'approve-first');
  assert.deepEqual(store.get('updateHealthDefaults', 'platform'), platform);
  assert.deepEqual(store.get('updateHealthPolicy', tenant.id), own);
});
