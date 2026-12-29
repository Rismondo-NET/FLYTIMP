import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { StatusAutomation } from '../server/status-automation.js';
import { tempDir } from './temp.js';

const tenantId = 'customer',
  appId = 'app',
  now = () => Date.parse('2026-09-14T08:00:00Z'),
  key = JSON.stringify([tenantId, appId]);

function fixture(t, size = 1) {
  const store = new Store(join(tempDir('factory-reporting-context-'), 'db.sqlite'), { now }),
    reporting = new DeviceReporting(store, {}, { now }),
    automation = new StatusAutomation(store, { deviceReporting: reporting, now }),
    tenant = store.put('tenant', { id: tenantId, directoryId: 'directory' });
  t.after(() => store.close());
  for (let index = 0; index < size; index++) {
    const id = index ? `app-${index}` : appId,
      scope = { tenantId, directoryId: tenant.directoryId, appId: id },
      recordKey = JSON.stringify([tenantId, id]);
    store.put('deploymentTelemetry', {
      id: recordKey,
      ...scope,
      name: id,
      collectedAt: new Date(now()).toISOString(),
      complete: true,
      appStatus: 'available',
      devices: {
        complete: true,
        rows: [
          { deviceId: 'installed', state: 'installed', reportedAt: new Date(now()).toISOString() },
          { deviceId: 'failed', state: 'failed', reportedAt: new Date(now()).toISOString() },
        ],
      },
      users: { complete: true, independent: true, rows: [] },
      assignments: { complete: true, rows: [] },
    });
    store.put('deploymentReportRun', {
      id: `run-${index}`,
      ...scope,
      status: 'running',
      leaseUntil: now() - 1,
      startedAt: new Date(now() - 60000).toISOString(),
    });
    store.put('deploymentReportSchedule', {
      id: recordKey,
      ...scope,
      enabled: true,
      intervalHours: 12,
    });
  }
  return { store, reporting, automation, tenant };
}

function tenantReads(store) {
  const get = store.get.bind(store);
  let reads = 0;
  store.get = (kind, ...args) => {
    if (kind === 'tenant') reads++;
    return get(kind, ...args);
  };
  return () => reads;
}

function assertTenantReadControl(reporting, reads) {
  const before = reads();
  reporting.currentDirectory({ directoryId: 'directory' }, tenantId);
  assert.ok(reads() > before, 'control: a live directory lookup must count a tenant read');
}

// Dropping a context argument from any helper restores the per-app tenant parses.
test('a supplied reporting context avoids full tenant reads in each synchronous helper', (t) => {
  const { store, reporting, tenant } = fixture(t),
    record = store.get('deploymentTelemetry', key, tenantId),
    decorated = reporting.decorate(record),
    context = { tenantId, tenant },
    reads = tenantReads(store),
    counts = {};
  for (const [name, run] of [
    ['currentDirectory', () => reporting.currentDirectory(record, tenantId, context)],
    ['runs', () => reporting.runs(tenantId, appId, context)],
    ['scheduleStatus', () => reporting.scheduleStatus(tenantId, appId, context)],
    ['outcomes', () => reporting.outcomes(tenantId, appId, undefined, context)],
    ['decorated outcomes', () => reporting.outcomes(tenantId, appId, decorated, context)],
    ['dashboard', () => reporting.dashboard(tenantId, { brief: true }, context)],
  ]) {
    const before = reads();
    run();
    counts[name] = reads() - before;
  }
  assert.deepEqual(counts, {
    currentDirectory: 0,
    runs: 0,
    scheduleStatus: 0,
    outcomes: 0,
    'decorated outcomes': 0,
    dashboard: 0,
  });
  assertTenantReadControl(reporting, reads);
});

// Resolving the dashboard directory inside its map makes this count grow with apps.
for (const size of [1, 4])
  test(`reporting dashboard and status summaries each resolve one tenant for ${size} apps`, (t) => {
    const { store, reporting, automation } = fixture(t, size),
      reads = tenantReads(store);
    const dashboard = reporting.dashboard(tenantId, { brief: true });
    assert.equal(dashboard.apps.length, size);
    assert.equal(dashboard.apps[0].latestRunStatus, 'interrupted');
    const dashboardReads = reads(),
      before = reads(),
      summaries = automation.summaries(tenantId);
    assert.equal(summaries.length, size);
    assert.deepEqual(
      { dashboard: dashboardReads, summaries: reads() - before },
      { dashboard: 1, summaries: 1 },
    );
    assert.deepEqual(reporting.outcomes(tenantId, dashboard.apps[0].appId), [
      { deviceId: 'installed', state: 'installed' },
      { deviceId: 'failed', state: 'failed' },
    ]);
  });

// Removing the owner check leaks the other directory into runs and schedule filtering.
test('reporting contexts preserve live directory filtering, null handling and customer ownership', (t) => {
  const { store, reporting, tenant } = fixture(t),
    record = store.get('deploymentTelemetry', key, tenantId),
    checks = [
      ['currentDirectory', (context) => reporting.currentDirectory(record, tenantId, context)],
      ['runs', (context) => reporting.runs(tenantId, appId, context)],
      ['scheduleStatus', (context) => reporting.scheduleStatus(tenantId, appId, context)],
      ['outcomes', (context) => reporting.outcomes(tenantId, appId, undefined, context)],
      [
        'decorated outcomes',
        (context) => reporting.outcomes(tenantId, appId, reporting.decorate(record), context),
      ],
      ['dashboard', (context) => reporting.dashboard(tenantId, { brief: true }, context)],
    ];
  store.put('deploymentReportRun', {
    id: 'other-directory',
    tenantId,
    directoryId: 'other-directory',
    appId,
    status: 'completed',
    startedAt: new Date(now()).toISOString(),
  });
  for (const directoryId of ['', null, undefined])
    store.put('deploymentReportRun', {
      id: `unconnected-${String(directoryId)}`,
      tenantId,
      directoryId,
      appId,
      status: 'completed',
      startedAt: new Date(now()).toISOString(),
    });
  store.put('deploymentReportOptOut', {
    id: key,
    tenantId,
    directoryId: tenant.directoryId,
    appId,
    optedOut: true,
  });
  const variants = [
    ['current', tenant],
    ['changed directory', { ...tenant, directoryId: 'other-directory' }],
    ['null directory', { ...tenant, directoryId: null }],
    ['missing directory', { id: tenantId }],
    ['missing tenant', null],
  ];
  for (const [variant, current] of variants) {
    if (current) store.put('tenant', current);
    else store.remove('tenant', tenantId);
    for (const [name, check] of checks) {
      const live = check();
      assert.deepEqual(check({ tenantId, tenant: current }), live, `${variant}: ${name}`);
      assert.deepEqual(
        check({ tenantId, tenant: { id: 'other-customer', directoryId: 'other-directory' } }),
        live,
        `${variant}: wrong owner: ${name}`,
      );
      assert.deepEqual(check({}), live, `${variant}: absent context tenant: ${name}`);
      assert.deepEqual(
        check({
          tenantId: 'other-customer',
          tenant: { id: tenantId, directoryId: current?.directoryId ? null : 'directory' },
        }),
        live,
        `${variant}: wrong context owner: ${name}`,
      );
      assert.deepEqual(
        check({ tenantId }),
        live,
        `${variant}: missing context tenant property: ${name}`,
      );
      assert.deepEqual(
        check({ tenantId, tenant: undefined }),
        live,
        `${variant}: undefined context tenant: ${name}`,
      );
      assert.deepEqual(
        check(Object.assign(Object.create({ tenant: null }), { tenantId })),
        live,
        `${variant}: inherited context tenant: ${name}`,
      );
    }
    assert.deepEqual(
      reporting.runs(tenantId, appId, { tenantId, tenant: current }).map((r) => r.id),
      current?.directoryId === 'directory'
        ? ['run-0']
        : current?.directoryId === 'other-directory'
          ? ['other-directory']
          : ['unconnected-'],
      `${variant}: scoped runs preserve the empty-string directory fallback`,
    );
  }
});

test('schedule contexts preserve opt-outs when a schedule directory is absent or changed', (t) => {
  const { store, reporting, tenant } = fixture(t),
    context = { tenantId, tenant };
  store.put('deploymentReportOptOut', {
    id: key,
    tenantId,
    appId,
    directoryId: tenant.directoryId,
    optedOut: true,
  });
  for (const directoryId of [null, undefined, '', 'other-directory']) {
    store.put('deploymentReportSchedule', { id: key, tenantId, appId, directoryId });
    const expected = {
      enabled: false,
      intervalHours: 24,
      nextRunAt: null,
      failureCount: 0,
      optedOut: true,
    };
    assert.deepEqual(reporting.scheduleStatus(tenantId, appId), expected);
    assert.deepEqual(reporting.scheduleStatus(tenantId, appId, context), expected);
  }
});

test('reporting helpers keep missing and null record directories outside the current directory', (t) => {
  const { store, reporting, tenant } = fixture(t),
    reads = tenantReads(store);
  for (const record of [null, {}, { directoryId: null }, { directoryId: '' }]) {
    assert.equal(reporting.currentDirectory(record, tenantId), false);
    assert.equal(reporting.currentDirectory(record, tenantId, { tenantId, tenant }), false);
  }
  assert.equal(reads(), 0, 'invalid record directories do not require a tenant');
  assertTenantReadControl(reporting, reads);
});

test('an explicitly owned missing-tenant snapshot performs no live tenant reads', (t) => {
  const { store, reporting } = fixture(t),
    context = { tenantId, tenant: null };
  store.remove('tenant', tenantId);
  const expected = reporting.dashboard(tenantId, { brief: true }),
    reads = tenantReads(store);
  assert.deepEqual(reporting.dashboard(tenantId, { brief: true }, context), expected);
  assert.deepEqual(reporting.runs(tenantId, appId, context), []);
  assert.equal(reads(), 0);
  assertTenantReadControl(reporting, reads);
});
