import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { UpdateHealth } from '../server/update-health.js';
import { DeviceReporting } from '../server/device-reporting.js';

function pollingFixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let clock = Date.parse('2026-10-02T12:00:00Z');
  const now = () => clock;
  const tenant = store.put('tenant', {
    id: 'fixture',
    directoryId: 'directory-1',
    connectionStatus: 'connected',
  });
  const report = store.put('deploymentTelemetry', {
    id: 'report',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: 'app-1',
    collectedAt: new Date(now()).toISOString(),
    devices: {
      rows: Array.from({ length: 10000 }, (_, n) => ({
        deviceId: 'device-' + n,
        state: 'installed',
        reportedAt: new Date(now()).toISOString(),
      })),
    },
  });
  const reporting = new DeviceReporting(store, {}, { now });
  const health = new UpdateHealth(store, { deviceReporting: reporting, now });
  const counts = { listReads: 0, reportsRead: 0, metadataReads: 0, evaluations: 0 };
  const columns = store.reportColumns.bind(store),
    overviews = store.reportOverviews.bind(store),
    all = store.all.bind(store);
  store.all = (kind, ...args) => {
    assert.notEqual(kind, 'deploymentTelemetry', 'A page or poll never parses whole reports');
    return all(kind, ...args);
  };
  store.reportOverviews = (...args) => {
    counts.listReads++;
    return overviews(...args);
  };
  store.reportColumns = (...args) => {
    counts.reportsRead++;
    return columns(...args);
  };
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = (sql) => {
    if (sql.includes("AS collectedAt FROM records WHERE kind='deploymentTelemetry'"))
      counts.metadataReads++;
    return prepare(sql);
  };
  const evaluate = health.evaluate.bind(health);
  health.evaluate = (customer) => {
    counts.evaluations++;
    return evaluate(customer);
  };
  return {
    store,
    tenant,
    report,
    health,
    counts,
    now,
    advance: (ms) => {
      clock += ms;
    },
  };
}

test('six throttled polls read no telemetry bodies or metadata', async (t) => {
  const f = pollingFixture(t);
  f.health.evaluations.set(f.tenant.id, { at: f.now(), key: 'unchanged' });
  f.health.evaluate = () => assert.fail('Must remain throttled');
  for (let n = 0; n < 6; n++) {
    f.advance(10000);
    await f.health.tick();
  }
  assert.deepEqual(f.counts, { listReads: 0, reportsRead: 0, metadataReads: 0, evaluations: 0 });
});

test('unchanged collections load bodies only when the six-hour evaluation is due', async (t) => {
  const f = pollingFixture(t);
  await f.health.tick();
  assert.deepEqual(f.counts, { listReads: 1, reportsRead: 1, metadataReads: 1, evaluations: 1 });
  for (let n = 0; n < 23; n++) {
    f.advance(15 * 60000);
    await f.health.tick();
  }
  assert.deepEqual(f.counts, { listReads: 1, reportsRead: 1, metadataReads: 1, evaluations: 1 });
  f.advance(15 * 60000);
  await f.health.tick();
  assert.deepEqual(f.counts, { listReads: 2, reportsRead: 2, metadataReads: 1, evaluations: 2 });
});

test('changed collections wait for fifteen minutes and other customers do not force evaluations', async (t) => {
  const f = pollingFixture(t);
  await f.health.tick();
  f.advance(10000);
  f.store.put('deploymentTelemetry', { ...f.report, collectedAt: new Date(f.now()).toISOString() });
  await f.health.tick();
  assert.equal(f.counts.listReads, 1);
  assert.equal(f.counts.metadataReads, 1);
  f.advance(15 * 60000 - 10000);
  await f.health.tick();
  assert.equal(f.counts.listReads, 2);
  assert.equal(f.counts.metadataReads, 2);
  f.store.put('deploymentTelemetry', {
    ...f.report,
    id: 'other-report',
    tenantId: 'other-customer',
  });
  f.advance(15 * 60000);
  await f.health.tick();
  assert.equal(f.counts.listReads, 2);
  assert.equal(f.counts.metadataReads, 3);
});

test('a report that is removed during the evaluation does not stop it', async (t) => {
  const f = pollingFixture(t),
    { reportOverviews } = f.store;
  f.store.reportOverviews = (...args) => {
    const rows = reportOverviews(...args);
    f.store.remove('deploymentTelemetry', f.report.id);
    return rows;
  };
  await f.health.evaluate(f.tenant);
  assert.equal(f.counts.reportsRead, 1);
});
