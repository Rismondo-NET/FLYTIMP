import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { StatusAutomation } from '../server/status-automation.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { Attention } from '../server/attention.js';
import { connectionFingerprint } from '../server/connection-identity.js';
import { PermissionCheck } from '../server/permissions.js';
import { Remediations, remediationPermission } from '../server/remediations.js';
import { saveUpdateHealthSettings } from '../server/update-health-settings.js';
import { FakeRemediationsGraph } from './fake-remediations-graph.js';
import { tempDir } from './temp.js';

const key = (tenantId, appId) => JSON.stringify([tenantId, appId]);
function fixture(options = {}) {
  let now = Date.parse('2026-09-14T08:00:00Z');
  const store = new Store(join(tempDir('factory-status-'), 'db.sqlite'), { now: () => now });
  const tenant = store.put('tenant', {
    id: 'customer',
    name: 'Customer',
    directoryId: randomUUID(),
    clientId: randomUUID(),
    secretEncrypted: 'x',
    connectionStatus: 'connected',
  });
  const recipe = store.put('recipe', {
    id: randomUUID(),
    tenantId: 'customer',
    name: 'App',
    publisher: 'Vendor',
  });
  const pub = (version, hours, extra = {}) =>
    store.put('publication', {
      id: randomUUID(),
      tenantId: 'customer',
      recipeId: recipe.id,
      appId: randomUUID(),
      version,
      updatesOnly: false,
      createdAt: new Date(now - hours * 3600000).toISOString(),
      ...extra,
    });
  const calls = { permissions: 0, inventory: 0, software: 0 };
  const permissions = {
    stale: () => true,
    latest: () => ({ roles: ['DeviceManagementManagedDevices.Read.All'] }),
    check: async () => {
      calls.permissions++;
    },
  };
  const softwareDiscovery = {
    status: () => ({ stale: true }),
    refresh: async () => {
      calls.software++;
    },
  };
  const inventory = {
    sync: async () => {
      calls.inventory++;
    },
  };
  const service = new StatusAutomation(store, {
    permissions,
    softwareDiscovery,
    inventory,
    now: () => now,
    reconcileMs: 0,
    retryMs: 0,
    ...options,
  });
  return {
    store,
    tenant,
    recipe,
    pub,
    calls,
    service,
    now: () => now,
    observe: (apps, checkedAt = new Date(now).toISOString(), complete = true) =>
      store.put('inventory', {
        id: tenant.id,
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        checkedAt,
        complete,
        apps: apps.map(([p, assigned]) => ({
          id: p.appId,
          assignmentKnown: typeof assigned === 'boolean',
          assigned,
        })),
      }),
    advance: (ms) => {
      now += ms;
    },
  };
}

test('the newest app of each purpose gets an automatic report schedule; older apps and removed profiles do not', () => {
  const f = fixture();
  try {
    const old = f.pub('1.0', 50),
      current = f.pub('2.0', 2),
      update = f.pub('2.0', 1, { updatesOnly: true });
    f.pub('3.0', 0, { configurationStatus: 'failed' });
    f.pub('4.0', 0, { deletedAt: new Date(f.now()).toISOString() });
    f.store.put('publication', {
      id: randomUUID(),
      tenantId: 'customer',
      recipeId: randomUUID(),
      appId: randomUUID(),
      version: '9',
      createdAt: new Date(f.now()).toISOString(),
    });
    assert.deepEqual(f.service.reconcile(f.tenant), { created: 2, updated: 0, disabled: 0 });
    const schedules = f.store.all('deploymentReportSchedule', 'customer');
    assert.deepEqual(schedules.map((s) => s.appId).sort(), [current.appId, update.appId].sort());
    assert.ok(
      schedules.every(
        (s) =>
          s.automatic &&
          s.enabled &&
          s.intervalHours === 12 &&
          s.directoryId === f.tenant.directoryId,
      ),
    );
    assert.equal(f.store.get('deploymentReportSchedule', key('customer', old.appId)), null);
    assert.deepEqual(f.service.reconcile(f.tenant), { created: 0, updated: 0, disabled: 0 });
  } finally {
    f.store.close();
  }
});

test('saved reporting limits control automatic and manual scheduling and survive older clients', async (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  const current = f.pub('2.0', 1),
    update = f.pub('2.0', 1, { updatesOnly: true });
  const input = { enabled: true, intervalHours: 12, expectedDirectoryId: f.tenant.directoryId };
  const reporting = new DeviceReporting(f.store, { request: async () => ({}) }, { now: f.now });
  assert.equal(f.service.save(f.tenant, { ...input, maxApps: 1 }, 'operator').apps, 1);
  assert.equal(f.service.save(f.tenant, input, 'operator').maxApps, 1);
  assert.throws(() => f.service.save(f.tenant, { ...input, maxApps: 501 }, 'operator'));
  await reporting.saveSchedule(f.tenant, current.appId, input, 'operator');
  await assert.rejects(reporting.saveSchedule(f.tenant, update.appId, input, 'operator'), {
    status: 409,
  });
  assert.equal(f.service.save(f.tenant, { ...input, maxApps: 2 }, 'operator').apps, 2);
  assert.equal(
    (await reporting.saveSchedule(f.tenant, update.appId, input, 'operator')).enabled,
    true,
  );
});

test('a newer upload is monitored alongside the assignment holder until a takeover is confirmed', () => {
  const f = fixture();
  try {
    const first = f.pub('1.0', 10);
    f.service.reconcile(f.tenant);
    const second = f.pub('2.0', 1);
    const schedule = (p) => f.store.get('deploymentReportSchedule', key(f.tenant.id, p.appId));
    assert.deepEqual(f.service.reconcile(f.tenant), { created: 1, updated: 0, disabled: 0 });
    assert.equal(schedule(first).enabled, true, 'missing evidence retains coverage');
    f.observe([
      [first, true],
      [second, false],
    ]);
    assert.deepEqual(
      f.service.targets(f.tenant.id).map((t) => t.appId),
      [first.appId, second.appId],
    );
    f.observe(
      [
        [first, false],
        [second, true],
      ],
      new Date(f.now() - 25 * 3600000).toISOString(),
    );
    assert.equal(f.service.reconcile(f.tenant).disabled, 0, 'stale evidence retains coverage');
    f.store.put('deploymentTelemetry', {
      id: key(f.tenant.id, first.appId),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: first.appId,
      collectedAt: new Date(f.now()).toISOString(),
      assignments: { complete: false, rows: [] },
    });
    assert.equal(
      f.service.reconcile(f.tenant).disabled,
      0,
      'a partial report cannot prove no assignments',
    );
    f.observe([
      [first, true],
      [second, true],
    ]);
    f.advance(1);
    const collectedAt = new Date(f.now()).toISOString();
    f.store.put('deploymentTelemetry', {
      id: key(f.tenant.id, first.appId),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: first.appId,
      startedAt: collectedAt,
      collectedAt,
      assignments: { complete: true, rows: [] },
    });
    assert.equal(f.service.reconcile(f.tenant).disabled, 1);
    assert.equal(schedule(first).enabled, false);
    assert.equal(schedule(second).enabled, true);
  } finally {
    f.store.close();
  }
});

test('manual reporting survives a confirmed takeover on the same deployment line', () => {
  const f = fixture();
  try {
    const manual = f.pub('1.0', 20),
      second = f.pub('2.0', 1);
    f.store.put('deploymentReportSchedule', {
      id: key('customer', manual.appId),
      tenantId: 'customer',
      directoryId: f.tenant.directoryId,
      appId: manual.appId,
      enabled: true,
      intervalHours: 48,
      nextRunAt: null,
    });
    f.observe([[second, true]]);
    f.service.reconcile(f.tenant);
    const saved = f.store.get('deploymentReportSchedule', key('customer', manual.appId));
    assert.equal(saved.enabled, true);
    assert.equal(saved.intervalHours, 48);
  } finally {
    f.store.close();
  }
});

test('the automatic report cap favors assignment holders and deterministically breaks upload ties', () => {
  const f = fixture({ maxApps: 2 });
  try {
    const holder = f.pub('1.0', 30),
      upload = f.pub('2.0', 1, { id: 'upload-a' }),
      otherUpload = f.pub('2.0', 1, { id: 'upload-b', updatesOnly: true });
    f.observe([
      [holder, true],
      [upload, false],
      [otherUpload, false],
    ]);
    assert.deepEqual(
      f.service.targets(f.tenant.id).map((t) => t.appId),
      [holder.appId, upload.appId],
    );
  } finally {
    f.store.close();
  }
});

test('a confirmed holder can take the only slot from an already-monitored app with unknown assignments', () => {
  const f = fixture({ maxApps: 1 });
  try {
    const monitored = f.pub('1.0', 10);
    f.service.reconcile(f.tenant);
    const holder = f.pub('1.0', 20, { updatesOnly: true }),
      head = f.pub('2.0', 1);
    f.observe([
      [monitored, null],
      [holder, true],
      [head, false],
    ]);
    assert.deepEqual(
      f.service.targets(f.tenant.id).map((p) => p.appId),
      [holder.appId],
    );
    assert.deepEqual(f.service.reconcile(f.tenant), { created: 1, updated: 0, disabled: 1 });
  } finally {
    f.store.close();
  }
});

test('confirmed assignments rank first and unknown apps with open issues rank ahead of other unknown apps', (t) => {
  const f = fixture({ maxApps: 2 });
  t.after(() => f.store.close());
  const olderHolder = f.pub('1.0', 30),
    unknown = f.pub('2.0', 20),
    monitored = f.pub('2.1', 12),
    unassigned = f.pub('3.0', 10),
    holder = f.pub('4.0', 5),
    head = f.pub('5.0', 1);
  f.observe([
    [olderHolder, true],
    [unknown, null],
    [monitored, null],
    [unassigned, false],
    [holder, true],
    [head, false],
  ]);
  f.store.put('deploymentReportSchedule', {
    id: key(f.tenant.id, monitored.appId),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: monitored.appId,
    enabled: true,
    automatic: true,
    intervalHours: 12,
  });
  for (const app of [unknown, olderHolder, unassigned])
    f.store.put('updateHealthIssue', {
      id: app.id,
      appId: app.appId,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      status: 'open',
    });
  const enabled = () =>
    f.store
      .all('deploymentReportSchedule', f.tenant.id)
      .filter((row) => row.enabled)
      .map((row) => row.appId);
  f.service.reconcile(f.tenant);
  assert.deepEqual(new Set(enabled()), new Set([holder.appId, olderHolder.appId]));
  f.service.maxApps = 3;
  f.store.put('deploymentReportSchedule', {
    ...f.store.get('deploymentReportSchedule', key(f.tenant.id, monitored.appId)),
    enabled: true,
  });
  f.service.reconcile(f.tenant);
  assert.deepEqual(new Set(enabled()), new Set([holder.appId, olderHolder.appId, unknown.appId]));
  f.store.put('updateHealthIssue', {
    ...f.store.get('updateHealthIssue', unknown.id),
    status: 'resolved',
  });
  f.store.remove('deploymentReportSchedule', key(f.tenant.id, unknown.appId));
  f.store.put('deploymentReportSchedule', {
    ...f.store.get('deploymentReportSchedule', key(f.tenant.id, monitored.appId)),
    enabled: true,
  });
  f.service.reconcile(f.tenant);
  assert.deepEqual(new Set(enabled()), new Set([holder.appId, olderHolder.appId, monitored.appId]));
});

test('replacement preserves a manual schedule and an opt-out for confirmed unassigned older apps', (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  f.service.deviceReporting = new DeviceReporting(f.store, {}, { now: f.now });
  const manual = f.pub('1.0', 30),
    optedOut = f.pub('2.0', 20),
    head = f.pub('3.0', 1);
  const manualSchedule = f.store.put('deploymentReportSchedule', {
    id: key(f.tenant.id, manual.appId),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: manual.appId,
    enabled: true,
    intervalHours: 48,
    nextRunAt: new Date(f.now()).toISOString(),
  });
  const preference = f.store.put('deploymentReportOptOut', {
    id: key(f.tenant.id, optedOut.appId),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: optedOut.appId,
  });
  f.observe([
    [manual, false],
    [optedOut, false],
    [head, true],
  ]);
  for (const app of [manual, optedOut])
    f.store.put('updateHealthIssue', {
      id: app.id,
      appId: app.appId,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      status: 'open',
    });
  f.service.reconcile(f.tenant);
  assert.deepEqual(f.store.get('deploymentReportSchedule', manualSchedule.id), manualSchedule);
  assert.deepEqual(f.store.get('deploymentReportOptOut', preference.id), preference);
  assert.equal(f.store.get('deploymentReportSchedule', preference.id), null);
  assert.equal(
    f.service.deviceReporting.scheduleStatus(f.tenant.id, optedOut.appId).optedOut,
    true,
  );
});

test('fresh partial device reports with observed failures remain eligible for Overview', (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  f.service.deviceReporting = new DeviceReporting(f.store, {}, { now: f.now });
  const app = f.pub('1.0', 10);
  f.observe([[app, true]]);
  const at = new Date(f.now()).toISOString();
  f.store.put('deploymentTelemetry', {
    id: key(f.tenant.id, app.appId),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: app.appId,
    name: 'Example application',
    collectedAt: at,
    appStatus: 'available',
    complete: false,
    devices: {
      complete: false,
      pages: 1,
      rows: [{ deviceId: 'device', state: 'failed', reportedAt: at }],
    },
    users: { complete: true, rows: [] },
  });
  const items = new Attention(f.store, { statusAutomation: f.service, now: f.now }).forTenant(
    f.tenant.id,
  );
  assert.equal(items.find((item) => item.id === 'failures:' + app.appId)?.severity, 'critical');
});

test('Overview retains saved failures for assigned and unknown apps and omits inactive apps', (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  f.service.deviceReporting = new DeviceReporting(f.store, {}, { now: f.now });
  const replaced = f.pub('1.0', 250);
  const unknown = f.pub('2.0', 200);
  const assigned = f.pub('3.0', 180);
  const unassigned = f.pub('1.0', 240, { updatesOnly: true });
  const update = f.pub('2.0', 150, { updatesOnly: true });
  f.observe([
    [replaced, false],
    [unknown, null],
    [assigned, true],
    [unassigned, false],
    [update, false],
  ]);
  f.store.put('deploymentReportSchedule', {
    id: key(f.tenant.id, unknown.appId),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: unknown.appId,
    enabled: true,
    automatic: true,
    intervalHours: 12,
  });
  for (const app of [replaced, unknown, assigned, unassigned]) {
    const at = new Date(
      f.now() - ([unknown, assigned].includes(app) ? 72 : 1) * 3600000,
    ).toISOString();
    f.store.put('deploymentTelemetry', {
      id: key(f.tenant.id, app.appId),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: app.appId,
      name: 'Example application',
      collectedAt: at,
      appStatus: 'available',
      complete: true,
      devices: {
        complete: true,
        rows: ['failed', 'installed'].map((state) => ({ deviceId: state, state, reportedAt: at })),
      },
      users: { complete: true, rows: [] },
    });
  }
  const current = f.service.summaries(f.tenant.id);
  assert.deepEqual(
    new Set(current.map((app) => app.appId)),
    new Set([assigned.appId, unknown.appId]),
  );
  assert.ok(current.every((app) => app.freshness === 'stale'));
  const all = f.service.summaries(f.tenant.id, { includeInactive: true });
  assert.equal(all.length, 4);
  const items = new Attention(f.store, { statusAutomation: f.service, now: f.now }).forTenant(
    f.tenant.id,
  );
  assert.deepEqual(
    new Set(items.filter((item) => item.kind === 'failures').map((item) => item.id)),
    new Set(['failures:' + assigned.appId, 'failures:' + unknown.appId]),
  );
});

test('one roster miss skips a superseded assignment source without disabling its schedule', () => {
  const f = fixture();
  try {
    const reporting = new DeviceReporting(f.store, {}, { now: f.now });
    const old = f.pub('1.0', 10);
    f.service.reconcile(f.tenant);
    const head = f.pub('2.0', 1);
    const checkedAt = new Date(f.now()).toISOString();
    f.observe([[head, true]], checkedAt, false);
    assert.equal(f.service.reconcile(f.tenant).disabled, 0);
    f.observe([[head, true]], new Date(f.now() - 25 * 3600000).toISOString());
    assert.equal(f.service.reconcile(f.tenant).disabled, 0);
    f.observe([], new Date(f.now() - 15 * 3600000).toISOString());
    assert.equal(f.service.reconcile(f.tenant).disabled, 0, 'inventory predates the app');
    f.observe([
      [old, null],
      [head, true],
    ]);
    assert.equal(f.service.reconcile(f.tenant).disabled, 0, 'present app with unknown assignments');
    f.observe([[head, true]]);
    reporting.reportRetention.tick();
    assert.equal(f.service.reconcile(f.tenant).disabled, 0);
    assert.ok(f.service.targets(f.tenant.id).every((target) => target.appId !== old.appId));
    assert.equal(
      f.store.get('deploymentReportSchedule', key(f.tenant.id, old.appId)).enabled,
      true,
    );
    assert.equal(
      f.store.get('deploymentReportSchedule', key(f.tenant.id, head.appId)).enabled,
      true,
    );
  } finally {
    f.store.close();
  }
});

test('a usable roster miss retires an unwanted automatic schedule when too few lines are visible', () => {
  const f = fixture();
  try {
    const old = f.pub('1.0', 10);
    f.service.reconcile(f.tenant);
    const head = f.pub('2.0', 1);
    f.pub('1.0', 2, { recipeId: 'missing-line-1' });
    f.pub('1.0', 2, { recipeId: 'missing-line-2' });
    f.observe([[head, true]]);
    assert.equal(f.service.reconcile(f.tenant).disabled, 1);
    assert.equal(
      f.store.get('deploymentReportSchedule', key(f.tenant.id, old.appId)).enabled,
      false,
    );
  } finally {
    f.store.close();
  }
});

test('a fresh roster that shows a returning app preserves its schedule before retention clears the marker', () => {
  const f = fixture();
  try {
    const reporting = new DeviceReporting(f.store, {}, { now: f.now });
    const returning = f.pub('1.0', 10);
    f.service.reconcile(f.tenant);
    const newer = f.pub('2.0', 1);
    const first = f.pub('1.0', 2, { recipeId: 'first-invisible-line' });
    const second = f.pub('1.0', 2, { recipeId: 'second-invisible-line' });
    for (const age of [0, 86400000]) {
      f.advance(age);
      f.observe([
        [newer, true],
        [first, true],
        [second, true],
      ]);
      reporting.reportRetention.tick();
    }
    assert.ok(reporting.reportRetention.marker(f.tenant, returning.appId)?.confirmedAt);
    const scheduleId = key(f.tenant.id, returning.appId);
    const schedule = f.store.get('deploymentReportSchedule', scheduleId);
    assert.equal(schedule.enabled, true);
    f.advance(1);
    f.observe([[returning, true]]);
    assert.ok(f.service.targets(f.tenant.id).some((target) => target.appId === returning.appId));
    assert.equal(f.service.reconcile(f.tenant).disabled, 0);
    assert.deepEqual(f.store.get('deploymentReportSchedule', scheduleId), schedule);
    assert.ok(reporting.reportRetention.marker(f.tenant, returning.appId)?.confirmedAt);
    f.observe([
      [returning, true],
      [first, true],
      [second, true],
    ]);
    assert.ok(f.service.targets(f.tenant.id).some((target) => target.appId === returning.appId));
    reporting.reportRetention.tick();
    assert.equal(reporting.reportRetention.marker(f.tenant, returning.appId), null);
  } finally {
    f.store.close();
  }
});

test('a retention marker preserves the old automatic schedule even after the publication is marked deleted', () => {
  const f = fixture();
  try {
    const reporting = new DeviceReporting(f.store, {}, { now: f.now });
    const old = f.pub('1.0', 10);
    f.service.reconcile(f.tenant);
    const head = f.pub('2.0', 1);
    f.store.put('publication', { ...old, deletedAt: new Date(f.now()).toISOString() });
    f.observe([[head, true]]);
    reporting.reportRetention.tick();
    assert.equal(reporting.reportRetention.marker(f.tenant, old.appId)?.source, 'deletion');
    assert.equal(f.service.reconcile(f.tenant).disabled, 0);
    assert.equal(
      f.store.get('deploymentReportSchedule', key(f.tenant.id, old.appId)).enabled,
      true,
    );
  } finally {
    f.store.close();
  }
});

test('the newest app stays monitored when a complete inventory contains none of the live publications', () => {
  const f = fixture();
  try {
    const only = f.pub('1.0', 10);
    f.service.reconcile(f.tenant);
    assert.equal(
      f.store.get('deploymentReportSchedule', key(f.tenant.id, only.appId)).enabled,
      true,
    );
    f.observe([], new Date(f.now()).toISOString(), false);
    assert.equal(f.service.reconcile(f.tenant).disabled, 0, 'incomplete inventory proves nothing');
    f.observe([[only, false]]);
    assert.equal(
      f.service.reconcile(f.tenant).disabled,
      0,
      'present but unassigned stays monitored',
    );
    f.observe([]);
    assert.equal(f.service.reconcile(f.tenant).disabled, 0);
    assert.equal(
      f.store.get('deploymentReportSchedule', key(f.tenant.id, only.appId)).enabled,
      true,
    );
  } finally {
    f.store.close();
  }
});

test('an opt-out stays in effect when assignment evidence makes an older app the target', () => {
  const f = fixture();
  try {
    f.service.deviceReporting = new DeviceReporting(f.store, {}, { now: f.now });
    const holder = f.pub('1.0', 10),
      upload = f.pub('2.0', 1);
    f.observe([
      [holder, true],
      [upload, false],
    ]);
    f.store.put('deploymentReportOptOut', {
      id: key(f.tenant.id, holder.appId),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: holder.appId,
      optedOut: true,
    });
    f.service.reconcile(f.tenant);
    assert.deepEqual(
      f.store.all('deploymentReportSchedule').map((r) => r.appId),
      [upload.appId],
    );
  } finally {
    f.store.close();
  }
});

test('turning automatic status off disables only automatic schedules and stops scheduled reads', async () => {
  const f = fixture();
  try {
    const current = f.pub('2.0', 1);
    f.service.reconcile(f.tenant);
    assert.throws(
      () =>
        f.service.save(
          f.tenant,
          { enabled: false, intervalHours: 24, expectedDirectoryId: randomUUID() },
          'operator',
        ),
      /connection changed/,
    );
    const view = f.service.save(
      f.tenant,
      { enabled: false, intervalHours: 24, expectedDirectoryId: f.tenant.directoryId },
      'operator',
    );
    assert.equal(view.enabled, false);
    assert.equal(
      f.store.get('deploymentReportSchedule', key('customer', current.appId)).enabled,
      false,
    );
    await f.service.tick();
    assert.deepEqual(f.calls, { permissions: 0, inventory: 0, software: 0 });
    f.service.save(
      f.tenant,
      { enabled: true, intervalHours: 6, expectedDirectoryId: f.tenant.directoryId },
      'operator',
    );
    assert.equal(
      f.store.get('deploymentReportSchedule', key('customer', current.appId)).intervalHours,
      6,
    );
  } finally {
    f.store.close();
  }
});

test('scheduled reads refresh permissions, assignments and installed software, and skip what is not allowed or fresh', async () => {
  const f = fixture();
  try {
    await f.service.tick();
    assert.deepEqual(f.calls, { permissions: 1, inventory: 1, software: 1 });
    f.store.put('inventory', {
      id: 'customer',
      tenantId: 'customer',
      directoryId: f.tenant.directoryId,
      apps: [],
      checkedAt: new Date(Date.parse('2026-09-14T08:00:00Z')).toISOString(),
      complete: true,
    });
    f.service.permissions.stale = () => false;
    f.service.softwareDiscovery.status = () => ({ stale: false });
    await f.service.tick();
    assert.deepEqual(f.calls, { permissions: 1, inventory: 1, software: 1 });
    f.service.softwareDiscovery.status = () => ({ stale: true });
    f.service.permissions.latest = () => ({ roles: ['Group.Read.All'] });
    await f.service.tick();
    assert.equal(f.calls.software, 1, 'installed software needs the managed devices permission');
    f.store.put('tenant', { ...f.tenant, clientId: null, connectionStatus: 'connected' });
    f.service.permissions.stale = () => true;
    await f.service.tick();
    assert.equal(f.calls.permissions, 1, 'no stored credentials, no token request');
    f.store.put('tenant', { ...f.store.get('tenant', 'customer'), connectionStatus: 'error' });
    f.advance(13 * 3600000);
    await f.service.tick();
    assert.equal(f.calls.inventory, 1, 'disconnected customers are skipped');
  } finally {
    f.store.close();
  }
});

test('status automation upgrades unbound 0.41.0 permissions without a Home warning or an unverified write', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const now = () => Date.parse('2026-10-01T12:00:00Z');
  const tenant = store.put('tenant', {
    id: 'customer',
    name: 'Example customer',
    directoryId: '11111111-1111-4111-8111-111111111111',
    clientId: '22222222-2222-4222-8222-222222222222',
    authType: 'secret',
    secretEncrypted: 'fixture-credential',
    connectionStatus: 'connected',
  });
  // The legacy row has a recent scripts grant, but lacks both basic permissions.
  // It must neither authorize a write nor appear as missing consent on Home.
  store.put('permissionCheck', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    roles: [remediationPermission],
    checkedAt: new Date(now()).toISOString(),
    error: null,
  });
  const graph = new FakeRemediationsGraph();
  let tokenChecks = 0;
  graph.accessToken = async () => {
    tokenChecks++;
    return (
      'e30.' +
      Buffer.from(
        JSON.stringify({
          tid: tenant.directoryId,
          roles: ['DeviceManagementApps.ReadWrite.All', 'Group.Read.All', remediationPermission],
        }),
      ).toString('base64url') +
      '.fixture'
    );
  };
  const permissions = new PermissionCheck(store, graph, { now });
  const remediations = new Remediations(store, graph, { permissions, now });
  saveUpdateHealthSettings(
    store,
    tenant,
    {
      revision: 0,
      expectedDirectoryId: tenant.directoryId,
      remediation: {
        mode: 'repair',
        scope: 'all',
        groupIds: [],
        schedule: { kind: 'daily', interval: 1 },
      },
    },
    'admin',
  );
  const statusAutomation = new StatusAutomation(store, { permissions, now });
  const attention = new Attention(store, { permissions, statusAutomation, now });
  const unchecked = permissions.view(tenant.id);
  assert.equal(permissions.latest(tenant.id), null);
  assert.equal(permissions.stale(tenant.id), true);
  assert.equal(unchecked.checkedAt, null);
  assert.equal(unchecked.error, null);
  assert.ok(unchecked.results.every((r) => r.status === 'unknown' && r.granted === null));
  assert.equal(
    attention.forTenant(tenant.id).some((r) => r.kind === 'permissions'),
    false,
  );
  assert.equal(remediations.granted(tenant), false);
  await assert.rejects(
    remediations.ensureScript(tenant, remediations.context(tenant)),
    /permission is not verified/,
  );
  assert.equal(tokenChecks, 0);
  assert.equal(graph.writes.length, 0);

  await statusAutomation.tick();
  assert.equal(tokenChecks, 1);
  assert.equal(permissions.latest(tenant.id).connectionFingerprint, connectionFingerprint(tenant));
  assert.equal(permissions.view(tenant.id).checkedAt, new Date(now()).toISOString());
  assert.equal(permissions.stale(tenant.id), false);
  assert.equal(
    attention.forTenant(tenant.id).some((r) => r.kind === 'permissions'),
    false,
  );
  assert.equal(graph.writes.length, 0);
  assert.ok(store.events(tenant.id).some((e) => e.actor === 'status-automation'));
  assert.equal((await remediations.reconcile(tenant)).state, 'active');
  assert.deepEqual(
    graph.writes.map((r) => r.method),
    ['POST', 'POST'],
  );
  assert.equal(tokenChecks, 1, 'reconciliation uses the permission check renewed by automation');
});
