import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { CustomerReports } from '../server/customer-reports.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { deviceReportingFixture, reportingAppId } from './device-reporting-fixture.js';
import { tempDir } from './temp.js';

const day = 86400000;
const kind = 'deploymentVersionObservation';

function setup(t) {
  let time = Date.parse('2026-07-01T12:00:00Z');
  const now = () => time;
  const store = new Store(join(tempDir('factory-report-age-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: randomUUID(),
    name: 'Customer',
  });
  const fake = deviceReportingFixture({ now: new Date(now()).toISOString() });
  fake.rows = [fake.rows[1]];
  const request = fake.graph.request;
  let version = '2.0';
  fake.graph.request = async (...args) => {
    const value = await request(...args);
    return value.id === reportingAppId ? { ...value, displayVersion: version } : value;
  };
  const collector = new DeviceReporting(store, fake.graph, { ...fake.options, now });
  const reports = new CustomerReports(store, { deviceReporting: collector }, { now });
  const collect = (customer = tenant) => {
    fake.rows[0].LastModifiedDateTime = new Date(now()).toISOString();
    return collector.collect(customer, reportingAppId, 'operator');
  };
  return {
    store,
    tenant,
    collector,
    reports,
    collect,
    now,
    advance: (ms) => {
      time += ms;
    },
    setVersion: (value) => {
      version = value;
    },
  };
}

test('the 30-day patch target becomes overdue across 91 collections despite pruning', async (t) => {
  const f = setup(t);
  for (let i = 0; i < 91; i++) {
    if (i) f.advance(day / 2);
    await f.collect();
  }
  assert.equal(f.collector.history(f.tenant.id, reportingAppId, { full: false }).length, 30);
  const report = f.reports.report(f.tenant.id);
  assert.equal(report.apps[0].ageDays, 45);
  assert.equal(report.apps[0].ageOriginAt, '2026-07-01T12:00:00.000Z');
  assert.equal(report.apps[0].ageIsLowerBound, false);
  assert.equal(report.devices[0].targetDays, 30);
  assert.equal(report.devices[0].status, 'overdue');

  f.setVersion('3.0');
  f.advance(day / 2);
  await f.collect();
  const current = f.reports.report(f.tenant.id);
  assert.equal(current.apps[0].requiredVersion, '3.0');
  assert.equal(current.apps[0].ageDays, 0);
  assert.equal(current.apps[0].ageIsLowerBound, false);
  assert.equal(current.devices[0].status, 'outstanding');
  assert.equal(f.store.all(kind, f.tenant.id).length, 2);
});

test('the first report seeds pruned legacy evidence and preserves the lower bound through later collections', async (t) => {
  const f = setup(t);
  for (let i = 0; i < 30; i++) {
    f.store.put('deploymentTelemetryHistory', {
      id: 'legacy-' + i,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: reportingAppId,
      name: 'Reporting test app',
      requiredVersion: '2.0',
      collectedAt: new Date(f.now()).toISOString(),
      sequence: i + 42,
      appStatus: 'available',
      devices: { complete: true, rows: [] },
    });
    if (i < 29) f.advance(day / 2);
  }
  const seeded = f.reports.report(f.tenant.id);
  assert.equal(seeded.apps[0].ageDays, 14);
  assert.equal(seeded.apps[0].ageIsLowerBound, true);
  assert.equal(f.store.all(kind, f.tenant.id)[0].firstObservedAt, '2026-07-01T12:00:00.000Z');
  f.advance(day);
  await f.collect();
  assert.equal(f.reports.report(f.tenant.id).apps[0].ageIsLowerBound, true);
  assert.equal(f.reports.report(f.tenant.id).apps[0].ageDays, 15);
});

test('version observations are isolated by customer and directory and deleted with that app report', async (t) => {
  const f = setup(t);
  await f.collect();
  f.advance(45 * day);
  const other = f.store.put('tenant', { ...f.tenant, id: 'other', directoryId: randomUUID() });
  await f.collect(other);
  assert.equal(f.reports.report(other.id).apps[0].ageDays, 0);
  const replacement = f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
  assert.deepEqual(f.reports.report(replacement.id).apps, []);
  await f.collect(replacement);
  const [current] = f.reports.report(replacement.id).apps;
  assert.equal(current.ageDays, 0);
  assert.equal(current.ageOriginAt, new Date(f.now()).toISOString());
  const preview = f.collector.deletionPreview(replacement, reportingAppId);
  f.collector.remove(
    replacement,
    reportingAppId,
    {
      revision: preview.revision,
      expectedDirectoryId: replacement.directoryId,
      confirmAppId: reportingAppId,
    },
    'operator',
  );
  assert.equal(f.reports.report(replacement.id).apps.length, 0);
  assert.deepEqual(
    f.store
      .all(kind)
      .map((r) => r.directoryId)
      .sort(),
    [f.tenant.directoryId, other.directoryId].sort(),
  );
});

test('reports require a customer even when its old observations still exist in storage', async (t) => {
  const f = setup(t);
  await f.collect();
  assert.equal(f.reports.report(f.tenant.id).apps.length, 1);
  // Remove the raw fixture row to simulate an absent customer.
  f.store.remove('tenant', f.tenant.id);
  assert.equal(f.store.all(kind, f.tenant.id).length, 1);
  assert.throws(() => f.reports.report(f.tenant.id), { status: 404 });
});
