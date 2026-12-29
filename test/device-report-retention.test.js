import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { Store } from '../server/store.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { StatusAutomation } from '../server/status-automation.js';
import { CustomerReports } from '../server/customer-reports.js';
import { UpdateHealth } from '../server/update-health.js';
import { Attention } from '../server/attention.js';
import { profileRemovalPreview, removeProfile } from '../server/management-removal.js';
import { storedRetentionContext } from '../server/report-retention.js';
import { rememberVersionObservation } from '../server/report-version-observations.js';
import { browserSource, consoleFormatSource } from './browser-source.js';
import { tempDir } from './temp.js';

const day = 86400000;
const grace = 7 * day;
const key = (tenant, appId) => JSON.stringify([tenant.id, appId]);
const auditAction = 'deployment.reporting.retention';

function fixture(t) {
  let time = Date.parse('2026-10-01T12:00:00Z');
  const now = () => time,
    at = (offset = 0) => new Date(now() + offset).toISOString(),
    database = join(tempDir('device-report-retention-'), 'db.sqlite'),
    store = new Store(database, { now });
  t.after(() => store.close());
  const customer = (id) =>
    store.put('tenant', {
      id,
      directoryId: randomUUID(),
      name: 'Example customer',
      connectionStatus: 'connected',
    });
  const tenant = customer('a');
  const reporting = new DeviceReporting(
    store,
    {
      request() {
        assert.fail('Retention must not contact Graph');
      },
    },
    { now },
  );
  const publication = (appId, target = tenant, extra = {}) =>
    store.put('publication', {
      id: randomUUID(),
      appId,
      tenantId: target.id,
      createdAt: at(-120 * day),
      version: '1.0',
      recipeId: 'fixture-unmanaged',
      ...extra,
    });
  const seed = (target = tenant, extra = {}) => {
    const appId = randomUUID();
    const report = store.put('deploymentTelemetry', {
      id: key(target, appId),
      tenantId: target.id,
      directoryId: target.directoryId,
      appId,
      name: 'Example application',
      requiredVersion: '1.0',
      collectedAt: at(-90 * day),
      complete: true,
      appStatus: 'available',
      devices: {
        complete: true,
        rows: [{ deviceId: 'test-device', state: 'failed', reportedAt: at(-90 * day) }],
      },
      users: { complete: true, rows: [] },
      ...extra,
    });
    return report;
  };
  const inventory = (apps, options = {}, target = tenant) => {
    return store.put('inventory', {
      id: target.id,
      tenantId: target.id,
      directoryId: target.directoryId,
      checkedAt: at(),
      complete: true,
      apps: apps.map((id) => ({
        id,
        assignmentKnown: true,
        assigned: false,
      })),
      ...options,
    });
  };
  const marker = (report) => store.get('deploymentReportRetention', report.id, report.tenantId);
  const saved = (report) => store.get('deploymentTelemetry', report.id, report.tenantId);
  const audits = () => store.events('').filter((event) => event.action === auditAction);
  return {
    now,
    at,
    advance: (ms) => {
      time += ms;
    },
    store,
    database,
    tenant,
    customer,
    reporting,
    publication,
    seed,
    inventory,
    marker,
    saved,
    audits,
  };
}

test('confirmed absence starts a seven-day hold and then removes the same report records as manual deletion', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId);
  const current = f.publication(randomUUID(), f.tenant, { createdAt: f.at(-day) });
  f.store.put('deploymentTelemetryHistory', { ...report, id: 'snapshot' });
  const observation = rememberVersionObservation(f.store, report);
  const shared = { tenantId: f.tenant.id, directoryId: f.tenant.directoryId, appId: report.appId };
  f.store.put('deploymentReportRun', {
    ...shared,
    id: 'run',
    status: 'completed',
    startedAt: report.collectedAt,
  });
  f.store.put('deploymentReportSchedule', {
    ...shared,
    id: report.id,
    enabled: true,
    automatic: false,
    nextRunAt: f.at(30 * day),
  });
  f.store.put('deploymentReportOptOut', { ...shared, id: report.id, optedOut: true });
  f.store.put('updateHealthWaiting', { ...shared, id: report.id });
  f.inventory([current.appId]);
  f.reporting.schedule();
  assert.equal(f.marker(report).goneAt, f.at());
  assert.equal(f.reporting.detail(f.tenant.id, report.appId).reportKeptUntil, f.at(grace));
  assert.equal(f.reporting.collecting.size, 0);
  assert.equal(f.audits().length, 0);
  f.advance(day);
  f.inventory([current.appId]);
  f.reporting.schedule();
  assert.equal(f.store.get('deploymentReportSchedule', report.id).automatic, false);
  assert.equal(f.store.get('deploymentReportOptOut', report.id).optedOut, true);
  f.advance(grace - day - 1);
  f.inventory([current.appId]);
  f.reporting.schedule();
  assert.ok(f.saved(report));
  f.advance(1);
  f.reporting.schedule();
  const removed = f.reporting.detail(f.tenant.id, report.appId);
  assert.equal(removed.reportRemovedAt, f.at());
  assert.equal(removed.reportRetentionBlocker, undefined);
  assert.equal(removed.reportKeptUntil, undefined);
  const view = createContext({ removed });
  runInContext(
    readFileSync(new URL('../public/device-reporting-ui.js', import.meta.url), 'utf8'),
    view,
  );
  assert.equal(
    runInContext('reportRetentionDate(removed)', view),
    '<small>Saved report removed</small>',
  );
  for (const [kind, id] of [
    ['deploymentTelemetry', report.id],
    ['deploymentTelemetryHistory', 'snapshot'],
    ['deploymentVersionObservation', observation.id],
    ['deploymentReportRun', 'run'],
    ['deploymentReportSchedule', report.id],
    ['deploymentReportOptOut', report.id],
    ['updateHealthWaiting', report.id],
  ])
    assert.equal(f.store.get(kind, id, f.tenant.id), null);
  assert.deepEqual(f.store.reportHistory(f.tenant.id, f.tenant.directoryId, report.appId), []);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM report_index').get().n, 0);
  assert.deepEqual(
    f.audits().map(({ detail }) => detail.customers),
    [[{ customerId: 'a', reports: 1, records: 7 }]],
  );
  f.reporting.schedule();
  assert.equal(f.audits().length, 1);
});

test('stale and incomplete inventory cannot start or trigger retention and reappearance resets the hold', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId);
  const current = f.publication(randomUUID(), f.tenant, { createdAt: f.at(-day) });
  for (const options of [{ checkedAt: f.at(-2 * day) }, { complete: false }]) {
    f.inventory([current.appId], options);
    f.reporting.schedule();
    assert.equal(f.marker(report), null);
  }
  f.inventory([current.appId]);
  f.reporting.schedule();
  const first = f.marker(report).goneAt;
  f.advance(grace);
  for (const options of [{ checkedAt: f.at(-2 * day) }, { complete: false }]) {
    f.inventory([current.appId], options);
    f.reporting.schedule();
    assert.equal(f.marker(report).goneAt, first);
    assert.ok(f.saved(report));
    assert.equal(
      f.reporting.detail(f.tenant.id, report.appId).reportRetentionBlocker,
      'inventory-untrusted',
    );
  }
  f.inventory([report.appId, current.appId]);
  f.reporting.schedule();
  assert.equal(f.marker(report), null);
  f.advance(day);
  f.inventory([current.appId]);
  f.reporting.schedule();
  assert.equal(f.marker(report).goneAt, f.at());
  assert.ok(f.saved(report));
});

test('old reports for apps still in Intune and reports from a previous directory are preserved', (t) => {
  const f = fixture(t);
  const replaced = f.seed(),
    unassigned = f.seed();
  const firstLine = f.store.put('recipe', {
    id: 'first-line',
    name: 'Example application',
    tenantId: f.tenant.id,
    source: 'custom',
    customSourceId: 'first',
  });
  const secondLine = f.store.put('recipe', {
    id: 'second-line',
    name: 'Example utility',
    tenantId: f.tenant.id,
    source: 'custom',
    customSourceId: 'second',
  });
  const replacement = f.publication(randomUUID(), f.tenant, {
    recipeId: firstLine.id,
    createdAt: f.at(-day),
  });
  const head = f.publication(randomUUID(), f.tenant, {
    recipeId: secondLine.id,
    createdAt: f.at(-day),
  });
  f.publication(replaced.appId, f.tenant, { recipeId: firstLine.id });
  f.publication(unassigned.appId, f.tenant, { recipeId: secondLine.id });
  const foreign = { ...f.tenant, directoryId: 'previous-directory' };
  const oldDirectory = f.seed(foreign);
  f.publication(oldDirectory.appId, foreign, {
    directoryId: foreign.directoryId,
    deletedAt: f.at(-100 * day),
  });
  f.advance(365 * day);
  f.inventory([replaced.appId, unassigned.appId, replacement.appId, head.appId]);
  f.reporting.schedule();
  for (const report of [replaced, unassigned, oldDirectory]) {
    assert.ok(f.saved(report));
    assert.equal(f.marker(report), null);
  }
  assert.equal(f.audits().length, 0);
});

test('Win32 inventory covers only known Win32 apps and the grace period begins when the marker is written', (t) => {
  const f = fixture(t);
  const covered = f.seed(f.tenant, { appType: '#microsoft.graph.win32LobApp' });
  const otherType = f.seed(f.tenant, { appType: '#microsoft.graph.windowsMobileMSI' });
  const catalog = f.seed(f.tenant, { appType: '#microsoft.graph.win32CatalogApp' });
  const unknownType = f.seed();
  f.store.put('deploymentLink', {
    id: 'external-link',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: otherType.appId,
    createdAt: f.at(-120 * day),
  });
  const current = f.publication(randomUUID());
  const check = f.inventory([current.appId], { checkedAt: f.at(-3600000) });
  f.reporting.schedule();
  assert.equal(f.marker(covered).goneAt, f.at());
  assert.equal(f.marker(covered).firstCheckedAt, check.checkedAt);
  assert.equal(f.marker(otherType), null);
  assert.equal(f.marker(catalog), null);
  assert.equal(f.marker(unknownType), null);
  f.advance(day - 3600000);
  f.inventory([current.appId]);
  f.reporting.schedule();
  assert.equal(f.marker(covered).confirmedAt, f.at());
  f.advance(grace - day + 3600000 - 1);
  f.inventory([current.appId]);
  f.reporting.schedule();
  assert.ok(f.saved(covered));
  f.advance(1);
  f.reporting.schedule();
  assert.equal(f.saved(covered), null);
  assert.ok(f.saved(otherType));
  assert.ok(f.saved(unknownType));
  assert.ok(f.saved(catalog));
  f.inventory([covered.appId, current.appId]);
  f.reporting.schedule();
  assert.equal(f.marker(covered), null);
});

test('a FLYTIMP removal starts the hold without inventory and saved documents keep the same bytes', async (t) => {
  const f = fixture(t);
  const report = f.seed(f.tenant, {
    collectedAt: f.at(),
    devices: {
      complete: true,
      rows: [
        { deviceId: 'test-device', state: 'installed', reportedAt: f.at(), reportedVersion: '1.0' },
      ],
    },
  });
  const reports = new CustomerReports(f.store, { deviceReporting: f.reporting }, { now: f.now });
  const document = reports.create(
    f.tenant.id,
    { startDate: '2026-10-01', endDate: '2026-10-01', timezone: 'UTC' },
    'operator',
  );
  const render = () =>
    Promise.all(
      ['html', 'csv', 'pdf'].map(
        async (format) => (await reports.artifact(f.tenant.id, document.id, format)).bytes,
      ),
    );
  const before = await render();
  const pub = f.publication(report.appId, f.tenant, { deletedAt: f.at() });
  f.reporting.schedule();
  assert.equal(f.marker(report).goneAt, f.at());
  f.advance(grace);
  f.reporting.schedule();
  assert.equal(f.saved(report), null);
  assert.ok(f.store.get('publication', pub.id));
  assert.deepEqual(await render(), before);
});

test('an unconfirmed deletion leaves reports intact and an old local deletion gets a full new grace period', (t) => {
  const f = fixture(t);
  const report = f.seed();
  const removal = {
    id: f.tenant.id + ':' + report.appId,
    tenantId: f.tenant.id,
    appId: report.appId,
    deletedAt: f.at(-8 * day),
  };
  for (const status of ['pending', 'uncertain']) {
    f.store.put('appRemoval', { ...removal, status });
    f.reporting.schedule();
    assert.equal(f.marker(report), null);
  }
  f.store.put('appRemoval', { ...removal, status: 'deleted' });
  f.reporting.schedule();
  assert.equal(f.marker(report).goneAt, f.at());
  assert.equal(f.reporting.detail(f.tenant.id, report.appId).reportKeptUntil, f.at(grace));
  assert.ok(f.saved(report));
  f.advance(grace - 1);
  f.reporting.schedule();
  assert.ok(f.saved(report));
  f.advance(1);
  f.reporting.schedule();
  assert.equal(f.saved(report), null);
});

test('purging gone report data resolves open issues and preserves previously resolved incidents', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId);
  const current = f.publication(randomUUID(), f.tenant, { createdAt: f.at(-day) });
  const issue = {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: report.appId,
    status: 'open',
    lastSeenAt: f.at(-2 * day),
    class: 'detection',
    version: '1.0',
  };
  f.store.put('updateHealthIssue', { ...issue, id: 'open' });
  const settled = f.store.put('updateHealthIssue', {
    ...issue,
    id: 'resolved',
    status: 'resolved',
    resolutionReason: 'replaced',
    resolvedAt: f.at(),
  });
  f.inventory([current.appId]);
  f.reporting.schedule();
  f.advance(grace);
  f.inventory([current.appId]);
  f.reporting.schedule();
  assert.equal(f.saved(report), null);
  assert.equal(f.store.get('updateHealthIssue', 'open').resolutionReason, 'unpublished');
  const health = new UpdateHealth(f.store, { deviceReporting: f.reporting, now: f.now });
  health.evaluate(f.tenant);
  assert.equal(f.store.get('updateHealthIssue', 'open').status, 'resolved');
  assert.deepEqual(f.store.get('updateHealthIssue', 'resolved'), settled);
});

test('the scheduler scans bounded batches and aggregates each pass by customer', (t) => {
  const f = fixture(t);
  const other = f.customer('b');
  const samples = Array.from({ length: 42 }, (_, i) => {
    const target = i % 2 ? other : f.tenant;
    const report = f.seed(target);
    f.publication(report.appId, target, { deletedAt: f.at(-30 * day) });
    return report;
  });
  f.reporting.schedule();
  assert.equal(samples.filter(f.marker).length, 20);
  f.reporting.schedule();
  f.reporting.schedule();
  assert.equal(samples.filter(f.marker).length, samples.length);
  assert.ok(samples.every(f.saved));
  f.advance(grace);
  for (let i = 0; i < 7 && samples.some(f.saved); i++) f.reporting.schedule();
  assert.equal(samples.filter(f.saved).length, 0);
  const audit = f.audits();
  assert.equal(audit.length, 3);
  assert.ok(
    audit.every(({ detail }) => detail.customers.reduce((sum, row) => sum + row.reports, 0) <= 20),
  );
  for (const customerId of [f.tenant.id, other.id]) {
    assert.equal(
      audit
        .flatMap(({ detail }) => detail.customers)
        .filter((row) => row.customerId === customerId)
        .reduce((sum, row) => sum + row.reports, 0),
      21,
    );
  }
});

test('gone reports leave the figures and the list, and cannot collect', async (t) => {
  const f = fixture(t);
  const recipe = f.store.put('recipe', {
    id: 'recipe',
    name: 'Example application',
    tenantId: f.tenant.id,
  });
  const report = f.seed();
  f.publication(report.appId, f.tenant, { recipeId: recipe.id });
  const current = f.publication(randomUUID(), f.tenant, {
    recipeId: recipe.id,
    createdAt: f.at(-day),
  });
  f.inventory([current.appId]);
  f.reporting.schedule();
  const provisional = f.reporting.dashboard(f.tenant.id).apps[0];
  assert.equal(provisional.assignmentDisposition, 'removed-from-intune');
  assert.equal(provisional.reportKeptUntil, f.at(grace));
  assert.doesNotThrow(() => f.reporting.assertReportCollectable(f.tenant, report.appId));
  f.advance(day);
  f.inventory([current.appId]);
  f.reporting.schedule();
  await assert.rejects(f.reporting.collect(f.tenant, report.appId), { status: 409 });
  f.advance(2 * day);
  const status = new StatusAutomation(f.store, { deviceReporting: f.reporting, now: f.now });
  assert.deepEqual(
    status.targets(f.tenant.id).map((target) => target.appId),
    [current.appId],
  );
  const [visible] = f.reporting.dashboard(f.tenant.id).apps;
  assert.equal(provisional.versionStatus, 'superseded', 'a previous version until it is confirmed');
  assert.equal(visible.versionStatus, 'removed');
  assert.equal(visible.applications, undefined);
  const context = createContext({ visible, provisional });
  runInContext(consoleFormatSource + browserSource('device-reporting-ui.js'), context);
  const rows = (app) => runInContext(`reportRows([${app}], true).length`, context);
  assert.deepEqual([rows('provisional'), rows('visible')], [1, 0]);
});

for (const failedPublication of [false, true])
  test(`retention cannot infer absence from an unrelated roster with ${failedPublication ? 'a failed current publication' : 'linked apps only'}`, (t) => {
    const f = fixture(t);
    const report = f.seed(f.tenant, { appType: '#microsoft.graph.win32LobApp' });
    if (failedPublication) f.publication(report.appId, f.tenant, { configurationStatus: 'failed' });
    else
      f.store.put('deploymentLink', {
        ...report,
        id: 'external-link',
        createdAt: report.collectedAt,
      });
    const visible = failedPublication ? [randomUUID()] : [];
    for (const step of [0, day, grace - day]) {
      f.advance(step);
      f.inventory(visible);
      f.reporting.reportRetention.tick();
      assert.equal(f.marker(report), null);
      assert.ok(f.saved(report));
    }
    const home = new Attention(f.store, { now: f.now });
    assert.equal(
      home.forTenant(f.tenant.id).filter((item) => item.id === 'report-retention-hold').length,
      Number(failedPublication),
    );
  });

test('untrusted inventory neither pauses nor purges schedule-only apps', (t) => {
  const f = fixture(t);
  const schedules = Array.from({ length: 10 }, (_, i) => {
    const appId = f.publication(randomUUID(), f.tenant, { recipeId: 'line-' + i }).appId;
    const schedule = f.store.put('deploymentReportSchedule', {
      id: key(f.tenant, appId),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId,
      enabled: true,
      automatic: false,
      nextRunAt: f.at(30 * day),
    });
    f.store.put('deploymentReportOptOut', { ...schedule, optedOut: true });
    return schedule;
  });
  for (const step of [0, day, grace - day]) {
    f.advance(step);
    f.inventory([schedules[0].appId]);
    f.reporting.reportRetention.tick();
    for (const schedule of schedules) {
      assert.equal(f.marker(schedule), null);
      assert.deepEqual(f.store.get('deploymentReportSchedule', schedule.id), schedule);
      assert.equal(f.store.get('deploymentReportOptOut', schedule.id).optedOut, true);
      assert.doesNotThrow(() => f.reporting.assertReportCollectable(f.tenant, schedule.appId));
    }
  }
  for (const step of [0, day, grace - day]) {
    f.advance(step);
    f.inventory(schedules.slice(0, 5).map((schedule) => schedule.appId));
    f.reporting.reportRetention.tick();
    if (step === day) {
      const paused = schedules.at(-1);
      assert.equal(f.reporting.detail(f.tenant.id, paused.appId).reportCollectionPaused, true);
      assert.equal(
        f.reporting.dashboard(f.tenant.id).schedules.find((row) => row.id === paused.id)
          .reportCollectionPaused,
        true,
      );
      assert.deepEqual(f.store.get('deploymentReportSchedule', paused.id), paused);
    }
  }
  for (const schedule of schedules.slice(5)) {
    assert.ok(f.marker(schedule).purgedAt);
    assert.equal(f.store.get('deploymentReportSchedule', schedule.id), null);
    assert.equal(f.store.get('deploymentReportOptOut', schedule.id), null);
  }
  assert.ok(
    schedules.slice(0, 5).every((schedule) => f.store.get('deploymentReportSchedule', schedule.id)),
  );
});

test('a trusted roster purges eight missing old-version reports without an Overview warning', (t) => {
  const f = fixture(t);
  const reports = Array.from({ length: 8 }, (_, i) => {
    const report = f.seed();
    f.publication(report.appId, f.tenant, { createdAt: f.at((-120 - i) * day) });
    return report;
  });
  const install = f.publication(randomUUID(), f.tenant, { createdAt: f.at(-day) });
  const update = f.publication(randomUUID(), f.tenant, { updatesOnly: true });
  const visible = [install.appId, update.appId];
  const home = new Attention(f.store, { now: f.now });
  f.inventory(visible);
  f.reporting.reportRetention.tick();
  assert.ok(reports.every(f.marker));
  f.advance(day);
  f.inventory(visible);
  f.reporting.reportRetention.tick();
  assert.ok(reports.every((report) => f.marker(report).confirmedAt));
  f.advance(grace - day);
  f.inventory(visible);
  f.reporting.reportRetention.tick();
  assert.ok(reports.every((report) => !f.saved(report)));
  assert.ok(home.forTenant(f.tenant.id).every((item) => item.id !== 'report-retention-hold'));
});

test('new uploads after the inventory read do not change its trust or raise an Overview warning', (t) => {
  const f = fixture(t);
  const existing = f.publication(randomUUID());
  f.inventory([existing.appId]);
  const visible = () => storedRetentionContext(f.store, f.tenant, f.now()).trusted;
  assert.equal(visible(), true);
  f.advance(1);
  f.publication(randomUUID(), f.tenant, { createdAt: f.at() });
  for (let i = 0; i < 6; i++)
    f.publication(randomUUID(), f.tenant, { recipeId: 'new-' + i, createdAt: f.at() });
  assert.equal(visible(), true);
  const home = new Attention(f.store, { now: f.now });
  assert.equal(
    home.forTenant(f.tenant.id).find((item) => item.id === 'report-retention-hold'),
    undefined,
  );
});

test('an older visible app makes its line trusted and the missing newest version is purged', (t) => {
  const f = fixture(t);
  const older = f.publication(randomUUID());
  const newest = f.seed();
  f.publication(newest.appId, f.tenant, { createdAt: f.at(-day) });
  for (const elapsed of [0, day, grace - day]) {
    f.advance(elapsed);
    f.inventory([older.appId]);
    f.reporting.reportRetention.tick();
    assert.ok(f.marker(newest));
    if (elapsed === day) assert.equal(f.marker(newest).confirmedAt, f.at());
  }
  assert.equal(f.saved(newest), null);
});

test('a missing sole publication needs an explicit FLYTIMP removal to clean up its reports', (t) => {
  const f = fixture(t);
  const report = f.seed();
  const publication = f.publication(report.appId);
  const home = new Attention(f.store, { now: f.now });
  const warning = () =>
    home.forTenant(f.tenant.id).find((item) => item.id === 'report-retention-hold');
  f.inventory([], { complete: false });
  assert.equal(warning(), undefined);
  for (const elapsed of [0, day, grace - day]) {
    f.advance(elapsed);
    f.inventory([]);
    f.reporting.reportRetention.tick();
    assert.equal(f.marker(report), null);
    assert.ok(f.saved(report));
    assert.ok(warning());
  }
  f.store.put('publication', { ...publication, deletedAt: f.at() });
  f.reporting.reportRetention.tick();
  assert.equal(warning(), undefined);
  assert.equal(f.marker(report).source, 'deletion');
  f.advance(grace);
  f.reporting.reportRetention.tick();
  assert.equal(f.saved(report), null);
});

test('ordinary unbound publications support a first miss, confirmation and purge', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId);
  const visible = f.publication(randomUUID(), f.tenant, { createdAt: f.at(-day) });
  assert.ok(
    f.store.all('publication', f.tenant.id).every((pub) => !Object.hasOwn(pub, 'directoryId')),
  );
  f.inventory([visible.appId]);
  f.reporting.reportRetention.tick();
  assert.equal(f.marker(report)?.firstCheckedAt, f.at());
  assert.ok(f.saved(report));
  f.advance(day);
  f.inventory([visible.appId]);
  f.reporting.reportRetention.tick();
  assert.equal(f.marker(report)?.confirmedAt, f.at());
  assert.ok(f.saved(report));
  f.advance(grace - day - 1);
  f.inventory([visible.appId]);
  f.reporting.reportRetention.tick();
  assert.ok(f.saved(report));
  f.advance(1);
  f.reporting.reportRetention.tick();
  assert.equal(f.saved(report), null);
  assert.equal(f.marker(report)?.purgedAt, f.at());
});

test('publications bound to another directory neither count nor make the line visible', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId);
  const directoryId = randomUUID();
  const foreign = f.publication(randomUUID(), f.tenant, { directoryId });
  f.inventory([foreign.appId]);
  f.reporting.reportRetention.tick();
  assert.equal(storedRetentionContext(f.store, f.tenant, f.now()).trusted, false);
  assert.equal(f.marker(report), null);
  for (let i = 0; i < 3; i++)
    f.publication(randomUUID(), f.tenant, { directoryId, recipeId: 'bound-elsewhere-' + i });
  const current = f.publication(randomUUID(), f.tenant, { directoryId: f.tenant.directoryId });
  f.inventory([current.appId]);
  f.reporting.reportRetention.tick();
  assert.equal(storedRetentionContext(f.store, f.tenant, f.now()).trusted, true);
  assert.ok(f.marker(report));
});

test('a legacy inventory marker restarts grace and confirmation at the next trusted miss', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId);
  const current = f.publication(randomUUID());
  f.store.put('deploymentReportRetention', {
    id: report.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: report.appId,
    source: 'inventory',
    goneAt: f.at(-10 * day),
    confirmedAt: f.at(-9 * day),
  });
  f.inventory([current.appId]);
  f.reporting.reportRetention.tick();
  assert.equal(f.marker(report).goneAt, f.at());
  assert.equal(f.marker(report).firstCheckedAt, f.at());
  assert.equal(f.marker(report).confirmedAt, undefined);
  assert.ok(f.saved(report));
});

test('presence in an older roster does not clear a newer recorded absence', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId);
  const current = f.publication(randomUUID());
  const prior = f.inventory([report.appId, current.appId]);
  f.advance(1);
  f.inventory([current.appId]);
  f.reporting.reportRetention.tick();
  const pending = f.marker(report);
  assert.ok(pending);
  f.store.put('inventory', prior);
  f.reporting.reportRetention.tick();
  assert.deepEqual(f.marker(report), pending);
});

test('Overview follows current roster trust at exactly half, below half, and after expiry', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId, f.tenant, { updatesOnly: true });
  const sameRecipeInstall = f.publication(randomUUID());
  const otherInstall = f.publication(randomUUID(), f.tenant, { recipeId: 'other' });
  const otherUpdate = f.publication(randomUUID(), f.tenant, {
    recipeId: 'other',
    updatesOnly: true,
  });
  f.publication(randomUUID(), f.tenant, { recipeId: 'deleted', deletedAt: f.at() });
  f.publication(
    randomUUID(),
    { ...f.tenant, directoryId: 'previous-directory' },
    { recipeId: 'previous', directoryId: 'previous-directory' },
  );
  const home = new Attention(f.store, { now: f.now });
  const warning = () =>
    home.forTenant(f.tenant.id).find((item) => item.id === 'report-retention-hold');
  f.inventory([sameRecipeInstall.appId]);
  assert.equal(warning()?.severity, 'warning');
  assert.equal(warning().title, 'Report clean-up is on hold. Intune app list is missing apps');
  assert.equal(warning().action.page, 'deployments?missing=1');
  f.reporting.reportRetention.tick();
  assert.equal(f.marker(report), null);
  f.advance(1);
  f.inventory([sameRecipeInstall.appId, otherInstall.appId]);
  assert.equal(warning(), undefined);
  f.reporting.reportRetention.tick();
  assert.ok(f.marker(report));
  f.advance(1);
  f.inventory([otherUpdate.appId]);
  assert.ok(warning());
  f.advance(day + 1);
  assert.equal(warning(), undefined);
});

test('the roster warning names up to five profiles and explains intentional removal', (t) => {
  const f = fixture(t);
  for (const suffix of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) {
    const profile = f.store.put('recipe', {
      id: 'profile-' + suffix,
      tenantId: f.tenant.id,
      name: 'Example ' + suffix,
      source: 'custom',
      customSourceId: 'profile-' + suffix,
    });
    f.publication(randomUUID(), f.tenant, { recipeId: profile.id });
    if (suffix === 'A')
      f.publication(randomUUID(), f.tenant, { recipeId: profile.id, updatesOnly: true });
  }
  f.inventory([]);
  const home = new Attention(f.store, { now: f.now });
  const item = home.forTenant(f.tenant.id).find((row) => row.id === 'report-retention-hold');
  assert.ok(item);
  assert.match(item.detail, /Example A, Example B, Example C, Example D, Example E …and 2 more/);
  assert.doesNotMatch(item.detail, /Example [FG]|checked automatically/);
  assert.match(item.detail, /reappear in the next Intune app list/);
  assert.match(
    item.detail,
    /remove every remaining missing version of each affected line in FLYTIMP/,
  );
  assert.equal(item.action.page, 'deployments?missing=1');
});

test('removing a profile leaves its live app in the trust denominator and preserves both reports on a faulty roster', (t) => {
  const f = fixture(t);
  const tenant = f.tenant;
  const samples = ['visible', 'active-omitted', 'removed-omitted'].map((id) => {
    const profile = f.store.put('recipe', {
      id,
      tenantId: tenant.id,
      name: id === 'removed-omitted' ? 'Retained application' : 'Example ' + id,
      source: 'custom',
      customSourceId: id,
    });
    const report = f.seed();
    const publication = f.publication(report.appId, tenant, { recipeId: profile.id });
    return { profile, report, publication };
  });
  const [visible, active, removed] = samples;
  const preview = profileRemovalPreview(f.store, tenant, removed.profile.id, { now: f.now });
  removeProfile(f.store, tenant, removed.profile.id, { revision: preview.revision }, 'operator', {
    now: f.now,
  });
  assert.equal(f.store.get('recipe', removed.profile.id, tenant.id), null);
  assert.equal(f.store.get('publication', removed.publication.id, tenant.id).deletedAt, undefined);
  for (const elapsed of [0, day, grace - day]) {
    f.advance(elapsed);
    // Intune still has all three apps. Its apparently complete list leaves out two live apps.
    f.inventory([visible.report.appId]);
    assert.equal(storedRetentionContext(f.store, tenant, f.now()).trusted, false);
    f.reporting.reportRetention.tick();
    for (const sample of [active, removed]) {
      assert.equal(f.marker(sample.report), null);
      assert.deepEqual(f.saved(sample.report), sample.report);
    }
  }
  const home = new Attention(f.store, { now: f.now });
  const warning = home.forTenant(tenant.id).find((item) => item.id === 'report-retention-hold');
  assert.match(warning.detail, /Retained application \(removed profile\)/);
  assert.doesNotMatch(warning.detail, /removed-omitted/);
});

test('a roster warning recovers removed-profile names from audit, publication or build and uses version as a fallback', (t) => {
  const f = fixture(t);
  const tenant = f.tenant;
  f.publication(randomUUID(), tenant, { recipeId: 'removed-audit' });
  f.store.audit('operator', tenant.id, 'application.removed', {
    recipeId: 'removed-audit',
    name: 'Audit name',
  });
  f.publication(randomUUID(), tenant, {
    recipeId: 'removed-publication',
    name: 'Publication name',
  });
  f.publication(randomUUID(), tenant, { recipeId: 'removed-build' });
  f.store.put('build', {
    id: 'fixture-build',
    tenantId: tenant.id,
    recipeId: 'removed-build',
    recipe: { name: 'Build name' },
  });
  f.publication(randomUUID(), tenant, { recipeId: 'removed-unknown', version: '4.2' });
  f.inventory([]);
  const home = new Attention(f.store, { now: f.now });
  const warning = home.forTenant(tenant.id).find((item) => item.id === 'report-retention-hold');
  for (const name of ['Audit name', 'Publication name', 'Build name'])
    assert.ok(warning.detail.includes(name + ' (removed profile)'));
  assert.match(warning.detail, /a removed deployment profile, version 4\.2/);
  assert.doesNotMatch(warning.detail, /removed-(audit|publication|build|unknown)/);
});

test('a fresh complete roster with zero counted lines raises no retention warning', (t) => {
  const f = fixture(t);
  f.publication(randomUUID(), f.tenant, { deletedAt: f.at() });
  f.publication(randomUUID(), f.tenant, { createdAt: f.at(1) });
  f.inventory([]);
  const context = storedRetentionContext(f.store, f.tenant, f.now());
  assert.equal(context.inventory.fresh, true);
  assert.equal(context.trusted, false);
  assert.equal(context.invisibleProfiles.length, 0);
  const home = new Attention(f.store, { now: f.now });
  assert.ok(home.forTenant(f.tenant.id).every((item) => item.id !== 'report-retention-hold'));
});

test('retention reuses the roster context between passes and invalidates it when a peer replaces the list', (t) => {
  const f = fixture(t);
  const current = f.publication(randomUUID());
  const roster = f.inventory([current.appId]);
  const read = () => storedRetentionContext(f.store, f.tenant, f.now());
  const original = read();
  assert.equal(original.trusted, true);
  f.seed();
  f.advance(10000);
  f.reporting.reportRetention.tick();
  assert.equal(read(), original);
  const peer = new Store(f.database, { now: f.now });
  t.after(() => peer.close());
  peer.put('inventory', { ...roster, apps: [] });
  const replaced = read();
  assert.notEqual(replaced, original);
  assert.equal(replaced.invisibleProfiles.length, 1);
  f.advance(day);
  assert.equal(read().invisibleProfiles.length, 0);
});

test('retention ignores bindings predating a recorded directory reconnection', (t) => {
  const f = fixture(t);
  const old = [0, 1].map((i) =>
    f.publication(randomUUID(), f.tenant, { recipeId: 'old-line-' + i }),
  );
  const current = f.publication(randomUUID(), f.tenant, {
    recipeId: 'current-line',
    directoryId: f.tenant.directoryId,
    createdAt: f.at(-day),
  });
  f.inventory([current.appId]);
  const before = storedRetentionContext(f.store, f.tenant, f.now());
  assert.equal(before.trusted, false);

  const reconnected = { ...f.tenant, directoryChangedAt: f.at(-2 * day) };
  const context = storedRetentionContext(f.store, reconnected, f.now());
  assert.equal(context.trusted, true);
  assert.deepEqual(context.invisibleProfiles, []);
  assert.ok(old.every((pub) => !context.bindings.has(pub.appId)));

  f.store.put('tenant', reconnected);
  const lightweight = { id: reconnected.id, directoryId: reconnected.directoryId };
  assert.equal(storedRetentionContext(f.store, lightweight, f.now()).trusted, true);
});

test('trust loss blocks confirmation and purge until a trusted inventory returns', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId);
  const current = f.publication(randomUUID(), f.tenant, { createdAt: f.at(-day) });
  const show = (apps) => {
    f.inventory(apps);
    f.reporting.reportRetention.tick();
  };
  show([current.appId]);
  f.advance(day);
  show([]);
  assert.equal(f.marker(report).confirmedAt, undefined);
  f.advance(grace - day);
  show([current.appId, report.appId]);
  assert.equal(f.marker(report), null);
  show([current.appId]);
  f.advance(day);
  show([]);
  assert.equal(f.marker(report).confirmedAt, undefined);
  f.advance(grace - day - 1);
  f.reporting.reportRetention.tick();
  assert.ok(f.saved(report));
  f.advance(1);
  f.inventory([current.appId]);
  assert.equal(
    f.reporting.detail(f.tenant.id, report.appId).reportRetentionBlocker,
    'awaiting-confirmation',
  );
  f.reporting.reportRetention.tick();
  assert.equal(f.saved(report), null);

  const confirmed = f.seed();
  f.publication(confirmed.appId);
  show([current.appId]);
  f.advance(day);
  show([current.appId]);
  assert.ok(f.marker(confirmed).confirmedAt);
  f.advance(grace - day);
  show([]);
  assert.ok(f.saved(confirmed));
  assert.equal(
    f.reporting.detail(f.tenant.id, confirmed.appId).reportRetentionBlocker,
    'inventory-untrusted',
  );
  show([current.appId]);
  assert.equal(f.saved(confirmed), null);
});

test('a first absence only labels the report and absence confirmed a day later pauses collection until return', (t) => {
  const f = fixture(t);
  const report = f.seed(f.tenant, {
    collectedAt: f.at(),
    devices: {
      complete: true,
      rows: [{ deviceId: 'device', state: 'failed', errorCode: 1603, reportedAt: f.at() }],
    },
  });
  const recipe = f.store.put('recipe', {
    id: 'recipe',
    tenantId: f.tenant.id,
    name: 'Example application',
  });
  f.publication(report.appId, f.tenant, { recipeId: recipe.id });
  const health = new UpdateHealth(f.store, { deviceReporting: f.reporting, now: f.now });
  health.evaluate(f.tenant);
  const [issue] = health.issues(f.tenant);
  assert.ok(issue);
  const automation = new StatusAutomation(f.store, { deviceReporting: f.reporting, now: f.now });
  automation.reconcile(f.tenant);
  const schedule = f.store.get('deploymentReportSchedule', report.id);
  assert.equal(schedule.enabled, true);
  const collect = t.mock.method(f.reporting, 'collect', async () => {});
  const collected = () =>
    collect.mock.calls.some(({ arguments: [, appId] }) => appId === report.appId);
  f.store.put('deploymentReportSchedule', { ...schedule, nextRunAt: f.at() });
  const newer = f.publication(randomUUID(), f.tenant, {
    recipeId: recipe.id,
    version: '2.0',
    createdAt: f.at(-day),
  });
  const other = f.publication(randomUUID(), f.tenant, { recipeId: 'other-current' });
  f.publication(randomUUID(), f.tenant, { recipeId: 'third-current' });
  const visible = [newer.appId, other.appId];
  const manual = f.seed(),
    optedOut = f.seed();
  f.publication(manual.appId);
  f.publication(optedOut.appId);
  const manualSchedule = f.store.put('deploymentReportSchedule', {
    id: manual.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: manual.appId,
    enabled: true,
    automatic: false,
    intervalHours: 48,
    nextRunAt: f.at(30 * day),
  });
  const optOut = f.store.put('deploymentReportOptOut', {
    id: optedOut.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: optedOut.appId,
    optedOut: true,
  });
  f.inventory(visible);
  f.reporting.schedule();
  assert.ok(collected());
  automation.reconcile(f.tenant);
  health.evaluate(f.tenant);
  assert.equal(
    f.reporting.dashboard(f.tenant.id).apps[0].assignmentDisposition,
    'removed-from-intune',
  );
  assert.doesNotThrow(() => f.reporting.assertReportCollectable(f.tenant, report.appId));
  assert.equal(f.store.get('deploymentReportSchedule', report.id).enabled, true);
  assert.equal(health.issues(f.tenant)[0].status, 'open');
  assert.equal(health.issues(f.tenant)[0].evidenceStale, false);
  f.advance(day - 1);
  f.inventory(visible);
  f.reporting.schedule();
  assert.doesNotThrow(() => f.reporting.assertReportCollectable(f.tenant, report.appId));
  f.advance(1);
  f.inventory(visible);
  collect.mock.resetCalls();
  f.reporting.schedule();
  assert.equal(collected(), false);
  automation.reconcile(f.tenant);
  health.evaluate(f.tenant);
  assert.throws(() => f.reporting.assertReportCollectable(f.tenant, report.appId), { status: 409 });
  assert.deepEqual(f.store.get('deploymentReportSchedule', manual.id), manualSchedule);
  assert.deepEqual(f.store.get('deploymentReportOptOut', optedOut.id), optOut);
  assert.equal(health.issues(f.tenant)[0].status, 'resolved');
  f.advance(1);
  f.inventory([], {
    apps: [
      { id: report.appId, assignmentKnown: true, assigned: true },
      { id: newer.appId, assignmentKnown: true, assigned: false },
      { id: other.appId, assignmentKnown: true, assigned: false },
    ],
  });
  f.reporting.schedule();
  automation.reconcile(f.tenant);
  assert.equal(f.marker(report), null);
  assert.doesNotThrow(() => f.reporting.assertReportCollectable(f.tenant, report.appId));
  assert.equal(f.store.get('deploymentReportSchedule', report.id).enabled, true);
  f.store.put('deploymentReportSchedule', {
    ...f.store.get('deploymentReportSchedule', report.id),
    nextRunAt: f.at(),
  });
  f.reporting.schedule();
  assert.ok(collected());
});

test('a failing retention record is skipped, other records progress, and scheduling still runs', (t) => {
  const f = fixture(t);
  const reports = [f.seed(), f.seed()];
  for (const report of reports) f.publication(report.appId, f.tenant, { deletedAt: f.at() });
  const healthy = randomUUID();
  f.store.put('deploymentReportSchedule', {
    id: key(f.tenant, healthy),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: healthy,
    enabled: true,
    nextRunAt: f.at(),
  });
  const collect = t.mock.method(f.reporting, 'collect', async () => {});
  f.reporting.schedule();
  f.advance(grace);
  const remove = f.reporting.removeReportData.bind(f.reporting);
  let failing = true;
  t.mock.method(f.reporting, 'removeReportData', (tenant, id) => {
    if (failing && id === reports[0].appId) throw Error('fixture data error');
    return remove(tenant, id);
  });
  f.reporting.schedule();
  f.reporting.schedule();
  const home = new Attention(f.store, { now: f.now });
  const warnings = () =>
    home.forTenant(f.tenant.id).filter((item) => item.id === 'report-retention-failure');
  assert.equal(warnings().length, 0);
  assert.equal(
    f.reporting.detail(f.tenant.id, reports[0].appId).reportRetentionBlocker,
    'removal-failed',
  );
  f.reporting.schedule();
  assert.equal(warnings().length, 1);
  assert.equal(warnings()[0].action.page, 'reporting');
  assert.ok(f.saved(reports[0]));
  assert.equal(f.saved(reports[1]), null);
  assert.ok(collect.mock.calls.some(({ arguments: [, id] }) => id === healthy));
  assert.equal(
    f.store.events('').filter((event) => event.action === 'deployment.reporting.retention.failed')
      .length,
    1,
  );
  failing = false;
  f.reporting.schedule();
  assert.equal(f.saved(reports[0]), null);
  assert.equal(warnings().length, 0);
});

for (const blockedBy of ['rollout', 'inventory-untrusted'])
  test(`a ${blockedBy} deferral clears consecutive removal failures and takes priority in the report`, (t) => {
    const f = fixture(t);
    const report = f.seed();
    f.publication(report.appId);
    const current = f.publication(randomUUID(), f.tenant, { createdAt: f.at(-day) });
    f.inventory([current.appId]);
    f.reporting.reportRetention.tick();
    f.advance(day);
    f.inventory([current.appId]);
    f.reporting.reportRetention.tick();
    f.advance(grace - day);
    f.inventory([current.appId]);
    const remove = t.mock.method(f.reporting, 'removeReportData', () => {
      throw Error('fixture removal error');
    });
    const home = new Attention(f.store, { now: f.now });
    const warning = () =>
      home.forTenant(f.tenant.id).find((item) => item.id === 'report-retention-failure');
    for (let i = 0; i < 3; i++) f.reporting.reportRetention.tick();
    assert.ok(warning());
    if (blockedBy === 'rollout')
      f.store.put('rollout', {
        id: 'blocker',
        tenantId: f.tenant.id,
        appId: report.appId,
        status: 'active',
        rings: [],
      });
    else f.inventory([]);
    assert.equal(f.reporting.detail(f.tenant.id, report.appId).reportRetentionBlocker, blockedBy);
    f.reporting.reportRetention.tick();
    assert.equal(warning(), undefined);
    assert.equal(f.marker(report).removalFailureCount, undefined);
    assert.equal(remove.mock.calls.length, 3);
    if (blockedBy === 'rollout') f.store.remove('rollout', 'blocker');
    else f.inventory([current.appId]);
    f.reporting.reportRetention.tick();
    assert.equal(f.marker(report).removalFailureCount, 1);
    assert.equal(warning(), undefined);
  });

test('a record that fails purge eligibility leaves the other eligible records processable', (t) => {
  const f = fixture(t);
  const reports = Array.from({ length: 10 }, () => f.seed());
  reports.forEach((report, i) => f.publication(report.appId, f.tenant, { recipeId: 'line-' + i }));
  const visible = reports.slice(5).map((report) => report.appId);
  f.inventory(visible);
  f.reporting.schedule();
  f.advance(day);
  f.inventory(visible);
  f.reporting.schedule();
  f.store.remove('deploymentTelemetry', reports.at(-1).id);
  f.advance(grace - day);
  f.inventory(visible);
  const check = f.reporting.reportRemovalBlockers.bind(f.reporting);
  t.mock.method(f.reporting, 'reportRemovalBlockers', (tenant, id) => {
    if (id === reports[0].appId) throw Error('fixture eligibility error');
    return check(tenant, id);
  });
  f.reporting.schedule();
  assert.ok(f.saved(reports[0]));
  assert.ok(reports.slice(1, 5).every((report) => !f.saved(report)));
  assert.equal(
    f.store.events('').filter((event) => event.action === 'deployment.reporting.retention.failed')
      .length,
    1,
  );
});

test('a due report displays the update-health deferral until its open issue is 24 hours old', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId, f.tenant, { deletedAt: f.at() });
  f.reporting.reportRetention.tick();
  f.advance(grace);
  f.store.put('updateHealthIssue', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: report.appId,
    id: 'recent-open-issue',
    status: 'open',
    lastSeenAt: f.at(-day + 1),
    class: 'detection',
    version: '1.0',
  });
  f.reporting.reportRetention.tick();
  assert.ok(f.saved(report));
  assert.equal(
    f.reporting.detail(f.tenant.id, report.appId).reportRetentionBlocker,
    'update-health',
  );
  f.advance(1);
  f.reporting.reportRetention.tick();
  assert.equal(f.saved(report), null);
  assert.equal(
    f.store.get('updateHealthIssue', 'recent-open-issue').resolutionReason,
    'unpublished',
  );
});

for (const [kind, state, reason] of [
  ['deploymentReportRun', 'running', 'collection'],
  ['rollout', 'paused', 'rollout'],
  ['versionTransition', 'active', 'version-transition'],
])
  test(`retention defers an expired report during a ${reason} and displays the blocker`, (t) => {
    const f = fixture(t);
    const report = f.seed();
    f.publication(report.appId, f.tenant, { deletedAt: f.at() });
    f.reporting.schedule();
    f.advance(grace);
    const blocker = f.store.put(kind, {
      id: 'blocker',
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      [kind === 'versionTransition' ? 'targetAppId' : 'appId']: report.appId,
      status: state,
      leaseUntil: f.now() + day,
      startedAt: f.at(),
    });
    f.reporting.schedule();
    assert.ok(f.saved(report));
    assert.equal(f.reporting.dashboard(f.tenant.id).apps[0].reportRetentionBlocker, reason);
    assert.equal(f.reporting.detail(f.tenant.id, report.appId).reportRetentionBlocker, reason);
    const context = createContext({
      item: f.reporting.detail(f.tenant.id, report.appId),
      esc: String,
      date: String,
    });
    runInContext(
      readFileSync(new URL('../public/device-reporting-ui.js', import.meta.url), 'utf8'),
      context,
    );
    assert.equal(
      runInContext('reportRetentionDate(item)', context),
      `<small>Kept: ${reason.replace('-', ' ')} in progress</small>`,
    );
    assert.deepEqual(f.store.get(kind, blocker.id, f.tenant.id), blocker);
    f.store.remove(kind, blocker.id);
    f.reporting.schedule();
    assert.equal(f.saved(report), null);
  });

test('a directory change during grace leaves the previous directory records intact', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.publication(report.appId, f.tenant, { deletedAt: f.at() });
  f.reporting.schedule();
  const marker = f.marker(report);
  f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
  f.advance(grace);
  f.reporting.schedule();
  assert.deepEqual(f.marker(report), marker);
  assert.ok(f.saved(report));
  assert.equal(f.audits().length, 0);
});

test('old unbound lines hold inventory retention after a directory change until locally removed', (t) => {
  const f = fixture(t);
  const oldReports = [f.seed(), f.seed()];
  const oldPublications = oldReports.map((report, i) =>
    f.publication(report.appId, f.tenant, { recipeId: 'old-line-' + i }),
  );
  f.inventory(oldReports.map((report) => report.appId));
  assert.equal(storedRetentionContext(f.store, f.tenant, f.now()).trusted, true);

  const tenant = f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
  const report = f.seed(tenant, { collectedAt: f.at() });
  f.publication(report.appId, tenant, { createdAt: f.at() });
  const visible = f.publication(randomUUID(), tenant, { createdAt: f.at() });
  const observe = () => {
    f.inventory([visible.appId], {}, tenant);
    f.reporting.reportRetention.tick();
    return storedRetentionContext(f.store, tenant, f.now());
  };
  for (const elapsed of [0, day, grace - day]) {
    f.advance(elapsed);
    const context = observe();
    assert.equal(context.trusted, false);
    assert.deepEqual(context.invisibleProfiles.map((profile) => profile.recipeId).toSorted(), [
      'old-line-0',
      'old-line-1',
    ]);
    assert.ok(f.saved(report));
    assert.equal(f.marker(report), null);
  }
  for (const publication of oldPublications)
    f.store.put('publication', { ...publication, deletedAt: f.at() });
  assert.equal(observe().trusted, true);
  assert.equal(f.marker(report)?.goneAt, f.at());
  f.advance(day);
  observe();
  f.advance(grace - day);
  observe();
  assert.equal(f.saved(report), null);
  assert.ok(oldReports.every(f.saved));
  assert.ok(oldReports.every((oldReport) => !f.marker(oldReport)));
});

test('manual removal returns the preview count and removes report data through the shared action', (t) => {
  const f = fixture(t);
  const report = f.seed();
  f.store.put('deploymentTelemetryHistory', { ...report, id: 'snapshot' });
  f.store.put('updateHealthWaiting', { ...report, id: report.id });
  f.store.put('deploymentReportSchedule', {
    id: report.id,
    appId: report.appId,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    automatic: false,
    enabled: true,
  });
  const preview = f.reporting.deletionPreview(f.tenant, report.appId);
  const shared = t.mock.method(f.reporting, 'removeReportData');
  assert.deepEqual(
    f.reporting.remove(
      f.tenant,
      report.appId,
      {
        revision: preview.revision,
        expectedDirectoryId: f.tenant.directoryId,
        confirmAppId: report.appId,
      },
      'operator',
    ),
    { deleted: true, appId: report.appId, records: 3 },
  );
  assert.equal(shared.mock.calls.length, 1);
  assert.equal(f.saved(report), null);
  assert.equal(f.store.get('deploymentReportSchedule', report.id), null);
  assert.equal(f.store.get('updateHealthWaiting', report.id), null);
  assert.equal(f.store.get('deploymentReportOptOut', report.id).optedOut, true);
});
