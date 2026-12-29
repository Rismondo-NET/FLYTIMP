import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../server/store.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { StatusAutomation } from '../server/status-automation.js';
import { SoftwareDiscovery } from '../server/software-discovery.js';
import { deviceReportingFixture, reportingAppId } from './device-reporting-fixture.js';
import { tempDir } from './temp.js';
const reportKey = (tenantId, appId) => JSON.stringify([tenantId, appId]);
function fixture(t) {
  const store = new Store(join(tempDir('factory-slice6-reporting-'), 'db'));
  t.after(() => store.close());
  let now = Date.parse('2026-09-20T12:00:00Z');
  const tenant = store.put('tenant', {
      id: 'lab',
      directoryId: 'directory',
      connectionStatus: 'connected',
    }),
    f = deviceReportingFixture({ now: new Date(now).toISOString() }),
    options = { ...f.options, now: () => now },
    service = new DeviceReporting(store, f.graph, options),
    automation = new StatusAutomation(store, { deviceReporting: service, now: () => now });
  store.put('recipe', { id: 'recipe', tenantId: tenant.id, name: 'App' });
  store.put('publication', {
    id: 'publication',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: 'recipe',
    appId: reportingAppId,
    createdAt: new Date(now).toISOString(),
  });
  return {
    store,
    tenant,
    f,
    service,
    automation,
    options,
    now: () => now,
    advance: (ms) => (now += ms),
  };
}
test('B1 detail and deletion preview never scan or parse full history bodies', async (t) => {
  const f = fixture(t);
  await f.service.collect(f.tenant, reportingAppId);
  const all = f.store.all.bind(f.store);
  f.store.all = (kind, ...args) => {
    assert.notEqual(kind, 'deploymentTelemetryHistory', 'full history table read');
    return all(kind, ...args);
  };
  const history = f.service.detail('lab', reportingAppId).history;
  assert.equal(history.length, 1);
  assert.equal(history[0].summary.counts.installed, 1);
  assert.equal(history[0].devices, undefined);
  assert.equal(f.service.deletionPreview(f.tenant, reportingAppId).collections, 1);
  assert.equal(f.service.device('lab', reportingAppId, 'device-failed').snapshots.length, 1);
});
test('B2 manual saves override automation and report deletion persists an opt-out', async (t) => {
  const f = fixture(t);
  f.automation.reconcile(f.tenant);
  await f.service.saveSchedule(
    f.tenant,
    reportingAppId,
    { expectedDirectoryId: f.tenant.directoryId, enabled: false, intervalHours: 48 },
    'operator',
  );
  f.automation.reconcile(f.tenant);
  let schedule = f.service.scheduleStatus('lab', reportingAppId);
  assert.equal(schedule.enabled, false);
  assert.equal(schedule.automatic, false);
  assert.equal(schedule.intervalHours, 48);
  const p = f.service.deletionPreview(f.tenant, reportingAppId);
  f.service.remove(
    f.tenant,
    reportingAppId,
    {
      revision: p.revision,
      expectedDirectoryId: f.tenant.directoryId,
      confirmAppId: reportingAppId,
    },
    'operator',
  );
  f.automation.reconcile(f.tenant);
  schedule = f.service.scheduleStatus('lab', reportingAppId);
  assert.equal(schedule.enabled, false);
  assert.equal(schedule.optedOut, true);
  await f.service.saveSchedule(
    f.tenant,
    reportingAppId,
    { expectedDirectoryId: f.tenant.directoryId, enabled: true, intervalHours: 24 },
    'operator',
  );
  assert.equal(f.service.scheduleStatus('lab', reportingAppId).optedOut, false);
});
test('B2 automatic schedules do not consume the manual schedule cap', async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 100; i++) {
    const appId = randomUUID();
    f.store.put('deploymentReportSchedule', {
      id: reportKey('lab', appId),
      tenantId: 'lab',
      directoryId: f.tenant.directoryId,
      appId,
      enabled: true,
      automatic: true,
      intervalHours: 12,
    });
  }
  assert.equal(
    (
      await f.service.saveSchedule(
        f.tenant,
        reportingAppId,
        { expectedDirectoryId: f.tenant.directoryId, enabled: true, intervalHours: 24 },
        'operator',
      )
    ).enabled,
    true,
  );
});
test('B3 restart interrupts foreign runs, keeps export IDs and schedules immediate resumption', async (t) => {
  const f = fixture(t);
  f.automation.reconcile(f.tenant);
  f.store.put('deploymentReportRun', {
    id: 'orphan',
    tenantId: 'lab',
    directoryId: f.tenant.directoryId,
    appId: reportingAppId,
    status: 'running',
    owner: f.service.owner,
    startedAt: new Date(f.now()).toISOString(),
    leaseUntil: f.now() + 100000,
    exports: {
      DeviceInstallStatusByApp: 'report_fixture',
      UserInstallStatusAggregateByApp: 'user_report_fixture',
    },
  });
  const next = new DeviceReporting(f.store, f.f.graph, f.options);
  next.recover();
  assert.equal(next.detail('lab', reportingAppId).runs[0].status, 'interrupted');
  assert.match(
    next.detail('lab', reportingAppId).runs[0].error.message,
    /not.*installation failure/i,
  );
  assert.ok(Date.parse(next.scheduleStatus('lab', reportingAppId).nextRunAt) <= f.now());
  const report = await next.collect(f.tenant, reportingAppId);
  assert.equal(report.complete, true);
  assert.equal(
    f.f.calls.filter((c) => c.method === 'POST' && c.path.includes('/exportJobs')).length,
    0,
  );
});
test('B3 expired leases are never displayed as collecting', (t) => {
  const f = fixture(t);
  f.store.put('deploymentReportRun', {
    id: 'expired',
    tenantId: 'lab',
    directoryId: f.tenant.directoryId,
    appId: reportingAppId,
    status: 'running',
    owner: 'gone',
    startedAt: new Date(f.now()).toISOString(),
    leaseUntil: f.now() - 1,
  });
  assert.equal(f.service.detail('lab', reportingAppId).runs[0].status, 'interrupted');
});
test('B8 installed software explicit off and intervals win over daily status refresh', async (t) => {
  const f = fixture(t);
  let refreshed = 0;
  const software = new SoftwareDiscovery(f.store, {}, null, { now: f.now });
  software.refresh = async () => {
    refreshed++;
  };
  f.automation.softwareDiscovery = software;
  f.automation.inventoryPermitted = () => true;
  software.configure(f.tenant, { enabled: false, intervalHours: 48 }, 'operator');
  await f.automation.tick();
  assert.equal(refreshed, 0);
  software.configure(f.tenant, { enabled: true, intervalHours: 48 }, 'operator');
  f.store.put('softwareDiscoverySync', {
    id: 'lab',
    tenantId: 'lab',
    directoryId: f.tenant.directoryId,
    checkedAt: new Date(f.now() - 30 * 3600000).toISOString(),
  });
  f.advance(1800000);
  await f.automation.tick();
  assert.equal(refreshed, 0);
  f.advance(24 * 3600000);
  await f.automation.tick();
  assert.equal(refreshed, 1);
});
test('B12 reporting scheduling is fair with two slots per customer and an overdue count', async (t) => {
  const f = fixture(t),
    started = [],
    pending = [];
  f.service.collectNow = async (tenant, appId) => {
    started.push(tenant.id);
    await new Promise((r) => pending.push(r));
    return { complete: true };
  };
  for (const id of ['lab', 'second', 'third']) {
    f.store.put('tenant', { ...f.tenant, id });
    for (let i = 0; i < 3; i++) {
      const appId = randomUUID();
      f.store.put('deploymentReportSchedule', {
        id: reportKey(id, appId),
        tenantId: id,
        directoryId: f.tenant.directoryId,
        appId,
        enabled: true,
        intervalHours: 12,
        nextRunAt: new Date(f.now() - 25 * 3600000).toISOString(),
      });
    }
  }
  try {
    f.service.schedule();
    assert.equal(started.length, 6);
    assert.deepEqual(started.slice(0, 3), ['lab', 'second', 'third']);
    assert.equal(f.automation.view('lab').overdueCount, 3);
  } finally {
    pending.forEach((r) => r());
    await Promise.all([...f.service.collecting.values()]);
  }
});
test('B13 software schedule skips retry windows without constructing a view and backs off failures', async (t) => {
  const f = fixture(t),
    s = new SoftwareDiscovery(
      f.store,
      {
        request: async () => {
          throw Error('Unavailable');
        },
      },
      { entries: [] },
      { now: f.now },
    );
  s.configure(f.tenant, { enabled: true, intervalHours: 1 }, 'test');
  f.store.put('softwareDiscoverySync', {
    id: 'lab',
    tenantId: 'lab',
    directoryId: f.tenant.directoryId,
    error: 'Unavailable',
    attemptedAt: new Date(f.now() - 10000).toISOString(),
    failureCount: 8,
  });
  let views = 0;
  s.view = () => {
    views++;
    return { sync: {} };
  };
  s.schedule();
  await Promise.all([...s.pending.values()]);
  assert.equal(views, 0);
  f.advance(3600000);
  s.schedule();
  await Promise.all([...s.pending.values()]);
  assert.equal(views, 0);
  f.advance(6 * 3600000);
  s.schedule();
  await Promise.all([...s.pending.values()]);
  assert.equal(views, 1);
  assert.equal(f.store.get('softwareDiscoverySync', 'lab').failureCount, 9);
  f.store.put('tenant', { ...f.tenant, connectionStatus: 'disconnected' });
  f.advance(7 * 3600000);
  s.schedule();
  await Promise.all([...s.pending.values()]);
  assert.equal(views, 1);
});
test('B14 status summaries read stored overviews and never decode device rows', async (t) => {
  const f = fixture(t);
  await f.service.collect(f.tenant, reportingAppId);
  let calls = 0;
  const decorate = f.service.decorate.bind(f.service);
  f.service.decorate = (r) => {
    calls++;
    return decorate(r);
  };
  const read = t.mock.method(f.store, 'decode');
  const rows = f.automation.summaries('lab');
  assert.equal(rows[0].observedDevices, 2);
  assert.equal('deviceOutcomes' in rows[0], false);
  assert.equal(calls, 0);
  assert.equal(
    read.mock.calls.some(({ arguments: [kind] }) => kind === 'deploymentTelemetry'),
    false,
  );
});
test('B1 legacy history migrates atomically once, keeps IDs and isolates directory and app reads', (t) => {
  const file = join(tempDir('factory-slice6-migration-'), 'db'),
    db = new DatabaseSync(file);
  db.exec('CREATE TABLE records(kind TEXT,id TEXT,tenant TEXT,body TEXT,PRIMARY KEY(kind,id))');
  const row = {
    id: 'legacy',
    tenantId: 'lab',
    directoryId: 'old',
    appId: reportingAppId,
    collectedAt: '2026-09-20T12:00:00Z',
    updatedAt: '2026-09-20T12:00:00Z',
    devices: {
      complete: true,
      rows: [{ deviceId: 'd', state: 'installed', reportedAt: '2026-09-20T12:00:00Z' }],
    },
    users: { rows: [] },
  };
  db.prepare('INSERT INTO records VALUES(?,?,?,?)').run(
    'deploymentTelemetryHistory',
    row.id,
    'lab',
    JSON.stringify(row),
  );
  db.close();
  let store = new Store(file);
  const marker = store.get('migration', 'report-history-summary-v1').updatedAt;
  assert.equal(store.reportHistory('lab', 'old', reportingAppId)[0].summary.counts.installed, 1);
  assert.equal(store.reportHistory('lab', 'new', reportingAppId).length, 0);
  assert.equal(store.reportHistory('other', 'old', reportingAppId).length, 0);
  assert.equal(store.reportHistory('lab', 'old', 'other').length, 0);
  assert.equal(store.reportHistory('lab', 'old', reportingAppId, { full: true })[0].id, 'legacy');
  store.close();
  store = new Store(file);
  t.after(() => store.close());
  assert.equal(store.get('migration', 'report-history-summary-v1').updatedAt, marker);
  assert.throws(
    () =>
      store.transaction(() => {
        store.remove('deploymentTelemetryHistory', 'legacy');
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(store.reportHistory('lab', 'old', reportingAppId).length, 1);
  store.remove('deploymentTelemetryHistory', 'legacy');
  assert.equal(store.reportHistory('lab', 'old', reportingAppId).length, 0);
});
test('B1 compact historical freshness matches full decoration as observations age', async (t) => {
  const f = fixture(t);
  await f.service.collect(f.tenant, reportingAppId);
  const compare = () =>
    assert.deepEqual(
      f.service.detail('lab', reportingAppId).history[0].summary,
      f.service.decorate(f.service.history('lab', reportingAppId)[0]).summary,
    );
  compare();
  f.advance(25 * 3600000);
  compare();
});
