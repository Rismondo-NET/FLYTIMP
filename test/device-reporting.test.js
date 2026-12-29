import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { browserSource, consoleFormatSource } from './browser-source.js';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { StatusAutomation } from '../server/status-automation.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import {
  DeviceReporting,
  devicesWithoutSignedInUser,
  normalizeDeviceStatus,
  reportTime,
  deduplicateDeviceStatuses,
  summarizeDeviceStatuses,
  parseReportCsv,
  readReportZip,
  downloadReport,
} from '../server/device-reporting.js';
import {
  deviceReportingFixture,
  reportingAppId,
  reportingDeviceId,
  reportingZip,
  reportingCsv,
} from './device-reporting-fixture.js';
import { tempDir } from './temp.js';
import { profileFixture } from './profile-fixture.js';
const tenant = { id: 'tenant-a', directoryId: 'directory-a' };
test('only user-context devices skipped on every observation are counted', () => {
  const skipped = { state: 'notApplicable', userId: '00000000-0000-0000-0000-000000000000' };
  const newer = { ...skipped, deviceId: 'skipped', reportedAt: '2026-09-11T10:00:00Z' };
  const rows = [
    newer,
    { ...newer, userId: '', reportedAt: '2026-09-10T10:00:00Z' },
    { ...skipped, deviceId: 'mixed' },
    { ...skipped, deviceId: 'mixed', userId: 'real-user' },
    { ...skipped, deviceId: 'with-upn', userPrincipalName: 'user@example.test' },
    { ...skipped, deviceId: 'installed', state: 'installed' },
    { ...skipped, deviceId: 'installed' },
    { ...skipped, deviceId: 'empty-id', userId: '' },
    skipped,
  ];
  assert.deepEqual(
    [...devicesWithoutSignedInUser(rows, 'user')],
    [
      ['skipped', newer],
      ['empty-id', rows[7]],
    ],
  );
  for (const context of ['system', 'unknown', undefined])
    assert.equal(devicesWithoutSignedInUser(rows, context).size, 0);
});

test('normalization preserves a real UPN beside a padded all-zero user ID', () => {
  const raw = {
    deviceId: 'mixed',
    installState: 'notApplicable',
    userId: ' 00000000-0000-0000-0000-000000000000 ',
  };
  const report = {
    tenantId: tenant.id,
    appId: reportingAppId,
    collectedAt: '2026-09-11T11:00:00Z',
  };
  const rows = deduplicateDeviceStatuses([
    normalizeDeviceStatus(raw, report),
    normalizeDeviceStatus({ ...raw, userPrincipalName: 'user@example.test' }, report),
  ]);
  assert.equal(rows.length, 2);
  assert.equal(devicesWithoutSignedInUser(rows, 'user').size, 0);
});

test('saved app summaries and filtered rows explain skips only for a complete export', (t) => {
  const now = () => Date.parse('2026-09-11T11:00:00Z');
  const store = new Store(join(tempDir('report-no-signed-in-user-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  store.put('tenant', tenant);
  const service = new DeviceReporting(store, {}, { now });
  const status = new StatusAutomation(store, { deviceReporting: service, now });
  const collectedAt = new Date(now()).toISOString();
  const row = (deviceId, userId, extra = {}) =>
    normalizeDeviceStatus(
      { deviceId, userId, installState: 'notApplicable', lastSyncDateTime: collectedAt, ...extra },
      { tenantId: tenant.id, appId: reportingAppId, collectedAt },
    );
  const noUser = '00000000-0000-0000-0000-000000000000';
  const skipped = [row('skipped', ''), row('skipped', noUser)];
  const record = store.put('deploymentTelemetry', {
    id: JSON.stringify([tenant.id, reportingAppId]),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: reportingAppId,
    name: 'Example application',
    installContext: 'user',
    collectedAt,
    appStatus: 'available',
    complete: true,
    devices: {
      rows: deduplicateDeviceStatuses([
        ...skipped,
        row('mixed', noUser),
        row('mixed', noUser, { userPrincipalName: 'user@example.test' }),
      ]),
      complete: true,
      pages: 1,
    },
    users: { rows: [], complete: true },
  });
  store.put('deploymentTelemetryHistory', { ...record, id: 'snapshot' });
  const detail = service.detail(tenant.id, reportingAppId, { state: 'notApplicable' });
  assert.equal(detail.summary.noSignedInUserDevices, 1);
  assert.equal(detail.history[0].summary.noSignedInUserDevices, 1);
  assert.deepEqual(
    detail.devices.rows.filter((item) => item.noSignedInUser).map((item) => item.deviceId),
    ['skipped', 'skipped'],
  );
  assert.equal(service.dashboard(tenant.id).apps[0].summary.noSignedInUserDevices, 1);
  const [summary] = status.summaries(tenant.id);
  assert.equal(summary.noSignedInUserDevices, 1);
  assert.deepEqual(
    service.outcomes(tenant.id, reportingAppId).filter((item) => item.noSignedInUser),
    [{ deviceId: 'skipped', state: 'notApplicable', noSignedInUser: true }],
  );

  const incomplete = {
    ...record,
    complete: false,
    devices: { ...record.devices, complete: false },
  };
  store.put('deploymentTelemetry', incomplete);
  store.put('deploymentTelemetryHistory', { ...incomplete, id: 'snapshot' });
  const partial = service.detail(tenant.id, reportingAppId);
  assert.equal(partial.summary.noSignedInUserDevices, 0);
  assert.equal(partial.history[0].summary.noSignedInUserDevices, 0);
  assert.ok(partial.devices.rows.every((item) => !item.noSignedInUser));
  assert.equal(service.dashboard(tenant.id).apps[0].summary.noSignedInUserDevices, 0);
  const [partialSummary] = status.summaries(tenant.id);
  assert.equal(partialSummary.noSignedInUserDevices, 0);
  assert.ok(service.outcomes(tenant.id, reportingAppId).every((item) => !item.noSignedInUser));
});

function setup(t) {
  const dir = tempDir('factory-reporting-'),
    store = new Store(join(dir, 'db.sqlite')),
    fixture = deviceReportingFixture({ now: '2026-09-11T10:00:00Z' }),
    service = new DeviceReporting(store, fixture.graph, {
      ...fixture.options,
      now: () => Date.parse('2026-09-11T11:00:00Z'),
    });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.put('tenant', tenant);
  return { store, fixture, service };
}
test('report index exposes independent conflicts and latest attempts without replacing saved observations', async (t) => {
  const { fixture, service, store } = setup(t);
  fixture.userRows.push({ ...fixture.userRows[0], FailedCount: 99 });
  await service.collect(tenant, reportingAppId);
  let app = service.dashboard(tenant.id).apps[0];
  assert.equal(app.userConflicts, 1);
  assert.equal(app.latestRunStatus, 'completed');
  store.put('deploymentReportRun', {
    id: 'latest-failed',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: reportingAppId,
    status: 'failed',
    startedAt: '2026-09-11T12:00:00Z',
  });
  app = service.dashboard(tenant.id).apps[0];
  assert.equal(app.latestRunStatus, 'failed');
  assert.equal(app.summary.counts.installed, 1);
  store.put('deploymentReportRun', {
    id: 'other-directory',
    tenantId: tenant.id,
    directoryId: 'other',
    appId: reportingAppId,
    status: 'running',
    startedAt: '2026-09-11T13:00:00Z',
  });
  assert.equal(service.dashboard(tenant.id).apps[0].latestRunStatus, 'failed');
});
test('the dashboard classifies only confirmed unassigned apps with a newer app of the same purpose as replaced', (t) => {
  const now = () => Date.parse('2026-09-11T11:00:00Z');
  const store = new Store(join(tempDir('report-replacement-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  store.put('tenant', tenant);
  store.put('recipe', { id: 'recipe', tenantId: tenant.id, name: 'Example application' });
  const service = new DeviceReporting(store, {}, { now });
  for (const [appId, createdAt, updatesOnly] of [
    ['a-replaced', '2026-08-01T00:00:00Z', false],
    ['b-assigned', '2026-08-02T00:00:00Z', false],
    ['c-unknown', '2026-08-03T00:00:00Z', false],
    ['d-install', '2026-08-04T00:00:00Z', false],
    ['e-update', '2026-08-01T00:00:00Z', true],
  ]) {
    store.put('publication', {
      id: appId,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId: 'recipe',
      appId,
      createdAt,
      updatesOnly,
    });
    store.put('deploymentTelemetry', {
      id: JSON.stringify([tenant.id, appId]),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId,
      name: appId,
      collectedAt: '2026-08-05T00:00:00Z',
      appStatus: 'available',
      complete: true,
      devices: { complete: true, rows: [{ deviceId: 'device', state: 'failed' }] },
      users: { complete: true, rows: [] },
    });
  }
  const inventory = store.put('inventory', {
    ...tenant,
    tenantId: tenant.id,
    checkedAt: new Date(now()).toISOString(),
    complete: true,
    apps: [
      { id: 'a-replaced', assignmentKnown: true, assigned: false },
      { id: 'b-assigned', assignmentKnown: true, assigned: true },
      { id: 'c-unknown', assignmentKnown: false },
      { id: 'd-install', assignmentKnown: true, assigned: true },
      { id: 'e-update', assignmentKnown: true, assigned: false },
    ],
  });
  const dashboard = service.dashboard(tenant.id);
  const replaced = (data) =>
    data.apps.filter((app) => app.assignmentDisposition === 'replaced').map((app) => app.appId);
  assert.deepEqual(replaced(dashboard), ['a-replaced']);
  assert.equal(dashboard.apps[0].summary.counts.failed, 1);
  const replacedDetail = service.detail(tenant.id, 'a-replaced');
  assert.equal(replacedDetail.assignmentDisposition, 'replaced');
  store.put('inventory', { ...inventory, checkedAt: '2026-08-05T00:00:00Z' });
  assert.deepEqual(replaced(service.dashboard(tenant.id)), []);

  const context = createContext({ dashboard, esc: (value) => value });
  runInContext(consoleFormatSource + browserSource('device-reporting-ui.js'), context);
  const listed = (showPrevious) =>
    runInContext(
      `reportRows(dashboard.apps, ${showPrevious}).map((row) => row.deployments.map((app) => app.appId).join()).join(' ')`,
      context,
    );
  assert.equal(listed(false), 'd-install,b-assigned,e-update');
  assert.equal(listed(true), 'd-install,b-assigned,e-update a-replaced c-unknown');

  const withoutAssignments = inventory.apps.map((app) => ({
    ...app,
    assignmentKnown: true,
    assigned: false,
  }));
  store.put('inventory', { ...inventory, apps: withoutAssignments });
  const unassigned = service.dashboard(tenant.id);
  assert.deepEqual(
    unassigned.apps
      .filter((app) => app.assignmentDisposition === 'not-assigned')
      .map((app) => app.appId),
    ['a-replaced', 'b-assigned', 'c-unknown'],
  );
  const unassignedDetail = service.detail(tenant.id, 'a-replaced');
  assert.equal(unassignedDetail.assignmentDisposition, 'not-assigned');
  store.put('inventory', {
    ...inventory,
    apps: withoutAssignments.map((app) =>
      app.id === 'd-install' ? { ...app, assignmentKnown: false } : app,
    ),
  });
  assert.deepEqual(replaced(service.dashboard(tenant.id)), [
    'a-replaced',
    'b-assigned',
    'c-unknown',
  ]);
});

for (const [label, olderAt, newerAt, newestPresent] of [
  ['equal publication timestamps', '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z', true],
  ['a missing older publication timestamp', undefined, '2026-08-02T00:00:00Z', true],
  ['a missing newer publication timestamp', '2026-08-01T00:00:00Z', undefined, true],
  ['a newer app known missing from Intune', '2026-08-01T00:00:00Z', '2026-08-02T00:00:00Z', false],
])
  test(`a saved report stays stale with ${label}`, (t) => {
    const now = () => Date.parse('2026-09-11T11:00:00Z');
    const store = new Store(join(tempDir('report-replacement-order-'), 'db.sqlite'), { now });
    t.after(() => store.close());
    store.put('tenant', tenant);
    store.put('recipe', { id: 'recipe', tenantId: tenant.id, name: 'Example application' });
    for (const [appId, createdAt] of [
      ['old', olderAt],
      ['new', newerAt],
    ]) {
      store.put('publication', {
        id: appId,
        appId,
        createdAt,
        tenantId: tenant.id,
        recipeId: 'recipe',
      });
    }
    store.put('inventory', {
      ...tenant,
      tenantId: tenant.id,
      checkedAt: new Date(now()).toISOString(),
      complete: true,
      apps: [
        { id: 'old', assignmentKnown: true, assigned: false },
        ...(newestPresent ? [{ id: 'new', assignmentKnown: true, assigned: true }] : []),
      ],
    });
    store.put('deploymentTelemetry', {
      id: JSON.stringify([tenant.id, 'old']),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId: 'old',
      name: 'Example application',
      collectedAt: '2026-08-03T00:00:00Z',
      appStatus: 'available',
      complete: true,
      devices: { rows: [], complete: true },
      users: { rows: [], complete: true },
    });
    const report = new DeviceReporting(store, {}, { now }).dashboard(tenant.id).apps[0];
    assert.equal(report.assignmentDisposition, undefined);
    assert.equal(report.collectionFreshness, 'stale');
  });
test('supported export pipeline preserves source, separates observed devices from assignments and scopes user outcomes', async (t) => {
  const { fixture, service } = setup(t);
  fixture.pending = 1;
  const result = await service.collect(tenant, reportingAppId, 'operator');
  assert.equal(result.complete, true);
  assert.equal(result.source.apiVersion, 'v1.0');
  assert.equal(result.summary.counts.installed, 1);
  assert.equal(result.summary.counts.failed, 1);
  assert.equal(result.summary.eligibleDevices, null);
  assert.equal(result.summary.successRate, null);
  assert.equal(result.membership.resolved, false);
  assert.equal(result.users.rows.length, 2);
  assert.equal(result.devices.rows[1].errorHex, '0x87D1041C');
  assert.equal(result.devices.rows[0].freshness, 'fresh');
  assert.equal(result.devices.rows[0].requiredVersion, '2.0');
  assert.equal(fixture.exportBody.filter, `(ApplicationId eq '${reportingAppId}')`);
  assert.equal(
    fixture.calls.filter((c) => c.method === 'POST' && c.path.includes('/exportJobs')).length,
    2,
  );
  assert.ok(fixture.calls.every((c) => c.tenantId === tenant.id));
  assert.ok(!JSON.stringify(result).includes('sig='));
});
test('slow exports continue past one minute and successful unassigned empty reports contain real zero counts', async (t) => {
  const { fixture, service } = setup(t),
    delays = [];
  fixture.pending = 60;
  fixture.rows = [];
  fixture.userRows = [];
  fixture.assignments = [];
  service.sleep = async (ms) => delays.push(ms);
  const report = await service.collect(tenant, reportingAppId);
  assert.equal(report.complete, true);
  assert.equal(report.runs[0].status, 'completed');
  assert.equal(report.summary.available, true);
  assert.equal(report.summary.observedDevices, 0);
  assert.ok(Object.values(report.summary.counts).every((n) => n === 0));
  assert.equal(report.assignments.rows.length, 0);
  assert.equal(report.users.rows.length, 0);
  assert.equal(report.collectionTimedOut, false);
  assert.ok(delays.reduce((a, b) => a + b, 0) > 120000);
  assert.ok(Math.max(...delays) <= 15000);
  assert.equal(
    fixture.calls.filter((c) => c.method === 'POST' && c.path.includes('/exportJobs')).length,
    2,
  );
  assert.equal(report.summary.successRate, null);
});
test('exports still processing after ten minutes time out without inventing zero counts', async (t) => {
  const { fixture, service } = setup(t),
    delays = [];
  fixture.pending = 1000;
  service.sleep = async (ms) => delays.push(ms);
  const report = await service.collect(tenant, reportingAppId);
  assert.equal(report.complete, false);
  assert.equal(report.summary.counts, null);
  assert.equal(report.collectionTimedOut, true);
  assert.equal(
    delays.reduce((a, b) => a + b, 0),
    2 * 10 * 60000,
  );
  assert.match(report.devices.error.message, /last status: inProgress/);
  assert.match(report.users.error.message, /does not indicate an installation failure/);
  assert.equal(report.runs[0].status, 'partial');
  const stored = service.store.all('deploymentTelemetry')[0];
  stored.devices.error.message =
    'Intune report export did not complete before the collection timeout';
  service.store.put('deploymentTelemetry', stored);
  assert.equal(service.detail(tenant.id, reportingAppId).collectionTimedOut, true);
  stored.assignments.error = { status: 403, message: 'Denied' };
  service.store.put('deploymentTelemetry', stored);
  assert.equal(
    service.detail(tenant.id, reportingAppId).collectionTimedOut,
    false,
    'a permission error must not be hidden as just a timeout',
  );
});
test('empty status reports finish at once without export jobs that some tenants never complete', async (t) => {
  const { fixture, service } = setup(t),
    delays = [];
  fixture.statusCounts = { device: 0, user: 0 };
  fixture.pending = 1000;
  fixture.rows = [];
  fixture.userRows = [];
  service.sleep = async (ms) => delays.push(ms);
  const report = await service.collect(tenant, reportingAppId);
  assert.equal(report.complete, true);
  assert.equal(report.collectionTimedOut, false);
  assert.equal(report.summary.observedDevices, 0);
  assert.ok(Object.values(report.summary.counts).every((n) => n === 0));
  assert.equal(report.users.rows.length, 0);
  assert.equal(report.devices.emptyByStatusReport, true);
  assert.equal(report.users.emptyByStatusReport, true);
  assert.equal(fixture.calls.filter((c) => c.path.includes('/exportJobs')).length, 0);
  assert.equal(delays.length, 0);
  const check = fixture.calls.find((c) =>
    c.path.endsWith('/retrieveDeviceAppInstallationStatusReport'),
  );
  assert.equal(check.method, 'POST');
  assert.equal(check.body.filter, `(ApplicationId eq '${reportingAppId}')`);
  assert.equal(check.body.top, 1);
});
test('status reports with rows, or unavailable status reports, keep the complete export path', async (t) => {
  const { fixture, service } = setup(t);
  fixture.statusCounts = { device: 2 };
  const report = await service.collect(tenant, reportingAppId);
  assert.equal(report.complete, true);
  assert.equal(report.summary.counts.installed, 1);
  assert.equal(report.users.rows.length, 2);
  assert.equal(report.devices.emptyByStatusReport, undefined);
  assert.equal(report.users.emptyByStatusReport, undefined);
  assert.deepEqual(
    fixture.calls
      .filter((c) => c.method === 'POST' && c.path.includes('/exportJobs'))
      .map((c) => c.body.reportName)
      .sort(),
    ['DeviceInstallStatusByApp', 'UserInstallStatusAggregateByApp'],
  );
  fixture.calls = [];
  fixture.statusCounts = { device: 0 };
  fixture.rows = [];
  fixture.pending = 1000;
  service.sleep = async () => {};
  const partial = await service.collect(tenant, reportingAppId);
  assert.equal(partial.devices.complete, true);
  assert.equal(partial.devices.emptyByStatusReport, true);
  assert.equal(partial.users.complete, false);
  assert.match(partial.users.error.message, /last status: inProgress/);
  assert.equal(partial.complete, false);
  assert.deepEqual(
    fixture.calls
      .filter((c) => c.method === 'POST' && c.path.includes('/exportJobs'))
      .map((c) => c.body.reportName),
    ['UserInstallStatusAggregateByApp'],
  );
});
test('background collection returns a running snapshot, coalesces clicks and saves the eventual result', async (t) => {
  const { fixture, service } = setup(t);
  let release;
  const waiting = new Promise((r) => (release = r));
  service.sleep = () => waiting;
  const first = service.startCollection(tenant, reportingAppId, 'operator');
  assert.equal(first.runs[0].status, 'running');
  assert.equal(first.collectedAt, null);
  const again = service.startCollection(tenant, reportingAppId, 'operator');
  assert.equal(again.runs[0].id, first.runs[0].id);
  release();
  await Promise.all([...service.collecting.values()]);
  assert.equal(service.detail(tenant.id, reportingAppId).complete, true);
  assert.equal(
    fixture.calls.filter((c) => c.method === 'POST' && c.path.includes('/exportJobs')).length,
    2,
  );
});
test('Intune export labels take precedence over numeric InstallState and saved report codes recover known outcomes', async (t) => {
  const { fixture, service, store } = setup(t);
  Object.assign(fixture.rows[0], {
    AppInstallState: 'S1',
    AppInstallState_loc: 'Installed',
    InstallState: '1',
  });
  Object.assign(fixture.rows[1], {
    AppInstallState: 'S2',
    AppInstallState_loc: 'Failed',
    InstallState: '2',
    AppInstallStateDetails_loc:
      'The application was not detected after installation completed successfully',
  });
  let report = await service.collect(tenant, reportingAppId);
  assert.equal(report.summary.counts.installed, 1);
  assert.equal(report.summary.counts.failed, 1);
  assert.match(report.devices.rows[1].detail, /not detected/);
  const saved = store.all('deploymentTelemetry')[0];
  saved.devices.rows[0] = {
    ...saved.devices.rows[0],
    state: 'unknown',
    rawState: 'unknown',
    installedVersion: null,
    confirmedInstallation: false,
  };
  store.put('deploymentTelemetry', saved);
  report = service.detail(tenant.id, reportingAppId);
  assert.equal(report.summary.counts.installed, 1);
  assert.equal(report.devices.rows[0].installedVersion, '2.0');
  Object.assign(fixture.rows[0], {
    AppInstallState: 'SN1',
    AppInstallState_loc: 'Not applicable',
    InstallState: '-1',
  });
  report = await service.collect(tenant, reportingAppId);
  assert.equal(report.summary.counts.notApplicable, 1);
});
test('duplicate and conflicting per-user observations cannot double count successful devices', () => {
  const context = { tenantId: 't', appId: reportingAppId, collectedAt: '2026-09-11T12:00:00Z' };
  const raw = {
    deviceId: 'd',
    userPrincipalName: 'one',
    installState: 'installed',
    lastSyncDateTime: '2026-09-11T10:00:00Z',
    displayVersion: '2',
  };
  const rows = deduplicateDeviceStatuses(
    [raw, raw, { ...raw, installState: 'failed' }, { ...raw, userPrincipalName: 'two' }].map((r) =>
      normalizeDeviceStatus(r, context),
    ),
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0].state, 'unknown');
  const summary = summarizeDeviceStatuses(rows);
  assert.equal(summary.observedDevices, 1);
  assert.equal(summary.counts.installed, 0);
  assert.equal(summary.counts.unknown, 1);
  assert.equal(
    Object.values(summary.counts).reduce((a, b) => a + b),
    1,
  );
});
test('partial assignment pagination, throttled export and disappearing app remain distinguishable from zero failures', async (t) => {
  const { fixture, service } = setup(t);
  await service.collect(tenant, reportingAppId);
  const original = fixture.graph.request;
  fixture.graph.request = async (...args) => {
    if (args[1].includes('/assignments')) {
      if (args[1].includes('?')) throw Object.assign(Error('throttled'), { status: 429 });
      return { value: fixture.assignments, '@odata.nextLink': args[1] + '?$skiptoken=next' };
    }
    return original(...args);
  };
  let result = await service.collect(tenant, reportingAppId);
  assert.equal(result.assignments.pages, 1);
  assert.equal(result.assignments.complete, false);
  assert.equal(result.complete, false);
  assert.equal(result.summary.counts.failed, 1);
  fixture.error = { status: 429, message: 'Graph throttled' };
  result = await service.collect(tenant, reportingAppId);
  assert.equal(result.summary.counts, null);
  assert.equal(result.appStatus, 'unavailable');
  assert.equal(result.history.length, 3);
  fixture.error = { status: 404 };
  result = await service.collect(tenant, reportingAppId);
  assert.equal(result.appStatus, 'missing');
  assert.equal(service.device(tenant.id, reportingAppId, reportingDeviceId).snapshots.length, 4);
});
test('history records removed observations, stale/unknown timestamps and isolated customer boundaries', async (t) => {
  const { fixture, service } = setup(t);
  fixture.rows[0].LastModifiedDateTime = '2020-01-01T00:00:00Z';
  fixture.rows[1].LastModifiedDateTime = '';
  let report = await service.collect(tenant, reportingAppId);
  assert.equal(report.devices.rows[0].freshness, 'stale');
  assert.equal(report.devices.rows[1].freshness, 'unknown');
  assert.equal(service.detail('tenant-b', reportingAppId).summary.counts, null);
  assert.equal(service.dashboard('tenant-b').apps.length, 0);
  assert.throws(() => service.device('tenant-b', reportingAppId, reportingDeviceId), /not found/);
  fixture.rows = [];
  report = await service.collect(tenant, reportingAppId);
  assert.equal(report.summary.counts.failed, 0);
  assert.equal(report.summary.observedDevices, 0);
  const history = service.device(tenant.id, reportingAppId, reportingDeviceId);
  assert.ok(history.snapshots.some((s) => s.rows.length === 0));
  assert.ok(history.snapshots.some((s) => s.rows.length === 1));
});
test('export rejects another app, unknown states remain unknown, poll timeout and denied exports are unavailable', async (t) => {
  const { fixture, service } = setup(t);
  fixture.rows[0].AppInstallState = '12345';
  fixture.rows[0].InstallState = 'FutureState';
  let result = await service.collect(tenant, reportingAppId);
  assert.equal(result.devices.rows[0].state, 'unknown');
  assert.equal(result.devices.rows[0].rawReportState, '12345');
  fixture.rows[0].ApplicationId = 'foreign-app';
  result = await service.collect(tenant, reportingAppId);
  assert.equal(result.devices.complete, false);
  assert.match(result.devices.error.message, /another application/);
  fixture.pending = 100;
  service.maxPolls = 1;
  result = await service.collect(tenant, reportingAppId);
  assert.match(result.devices.error.message, /timeout/);
  assert.equal(result.summary.counts, null);
});
test('ZIP and CSV parsers validate CRC, limits, traversal, quoting and report schema', () => {
  const fixture = deviceReportingFixture(),
    csv = reportingCsv(fixture.rows);
  assert.equal(parseReportCsv(readReportZip(reportingZip(csv))[0]).length, 2);
  assert.throws(() => readReportZip(reportingZip(csv, '../escape.csv')), /unexpected file/);
  assert.throws(() => readReportZip(reportingZip(csv), { maxBytes: 10 }), /size/);
  const broken = reportingZip(csv);
  broken[14] ^= 1;
  broken[broken.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16] ^= 1;
  assert.throws(() => readReportZip(broken), /integrity/);
  assert.throws(() => parseReportCsv('Wrong,Header\n1,2'), /schema/);
  assert.throws(() => parseReportCsv(csv, 1), /limit/);
  const hostile = reportingCsv([
    {
      ApplicationId: reportingAppId,
      DeviceId: 'a',
      AppInstallState: '1',
      DeviceName: 'quote " and\nnewline',
    },
  ]);
  assert.equal(parseReportCsv(hostile)[0].DeviceName, 'quote " and\nnewline');
});
test('download rejects redirects and foreign hosts, bounds streaming bytes, and never attaches a bearer token', async () => {
  let request;
  const fetcher = async (url, options) => {
    request = { url, options };
    return new Response(Buffer.from('1234'));
  };
  const bytes = await downloadReport(
    'https://reports.blob.core.windows.net/export.zip?sig=secret',
    { fetcher },
  );
  assert.equal(bytes.length, 4);
  assert.equal(request.options.redirect, 'error');
  assert.equal(request.options.headers, undefined);
  await assert.rejects(downloadReport('https://example.test/report', { fetcher }), /host/);
  await assert.rejects(
    downloadReport('http://reports.blob.core.windows.net/export.zip', { fetcher }),
    /host/,
  );
  await assert.rejects(
    downloadReport('https://reports.blob.core.windows.net/export.zip', { fetcher, maxBytes: 3 }),
    /size/,
  );
  await assert.rejects(
    downloadReport('https://reports.blob.core.windows.net/export.zip?sig=secret', {
      fetcher: async () => {
        throw Error('secret URL');
      },
    }),
    (e) => e.message === 'Report download failed',
  );
});
test('assignment paging refuses hostile continuation and repeated pages without accepting completeness', async (t) => {
  const { service } = setup(t);
  service.graph = {
    request: async () => ({
      value: [{ id: 'one' }],
      '@odata.nextLink': 'https://example.test/steal',
    }),
  };
  let result = await service.collection(
    tenant,
    'https://graph.microsoft.com/v1.0/deviceAppManagement/mobileApps/' +
      reportingAppId +
      '/assignments',
  );
  assert.equal(result.complete, false);
  assert.equal(result.pages, 1);
  service.graph = { request: async (_tenant, path) => ({ value: [], '@odata.nextLink': path }) };
  result = await service.collection(
    tenant,
    'https://graph.microsoft.com/v1.0/deviceAppManagement/mobileApps/' +
      reportingAppId +
      '/assignments',
  );
  assert.match(result.error.message, /repeated/);
});
test('directory changes hide saved and unbound reports and reject in-flight old-directory commits', async (t) => {
  const { store, fixture, service } = setup(t);
  await service.collect(tenant, reportingAppId);
  assert.equal(service.dashboard(tenant.id).apps.length, 1);
  store.put('tenant', { ...tenant, directoryId: 'new-directory' });
  assert.equal(service.detail(tenant.id, reportingAppId).collectedAt, null);
  assert.equal(service.dashboard(tenant.id).apps.length, 0);
  assert.equal(service.history(tenant.id, reportingAppId).length, 0);
  assert.throws(() => service.device(tenant.id, reportingAppId, reportingDeviceId), /not found/);
  store.put('tenant', tenant);
  const old = store.all('deploymentTelemetry', tenant.id)[0];
  store.put('deploymentTelemetry', { ...old, directoryId: undefined });
  assert.equal(service.detail(tenant.id, reportingAppId).collectedAt, null);
  store.put('deploymentTelemetry', old);
  const priorHistory = store.all('deploymentTelemetryHistory', tenant.id).length,
    download = service.download;
  service.download = async (url) => {
    const bytes = await download(url);
    store.put('tenant', { ...tenant, directoryId: 'new-directory' });
    return bytes;
  };
  await assert.rejects(
    service.collect(tenant, reportingAppId),
    (e) => e.status === 409 && /directory changed/.test(e.message),
  );
  assert.equal(store.all('deploymentTelemetryHistory', tenant.id).length, priorHistory);
  assert.equal(store.all('deploymentTelemetry', tenant.id)[0].sequence, old.sequence);
  assert.equal(service.dashboard(tenant.id).apps.length, 0);
  assert.ok(fixture.calls.every((c) => c.tenantId === tenant.id));
});
test('UI escapes report metadata and invalidates the dashboard cache when the directory changes', () => {
  const context = createContext({
    currentUser: { role: 'admin' },
    tenantId: tenant.id,
    state: { tenant: { directoryId: tenant.directoryId } },
    title: () => '',
    button: () => '',
    date: (v) => v,
    agoPhrase: (v) => v,
    esc: (v) =>
      String(v ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
  });
  runInContext(
    consoleFormatSource +
      '\n' +
      readFileSync(new URL('../public/device-reporting-ui.js', import.meta.url), 'utf8'),
    context,
  );
  runInContext(
    `deviceReportingScope='tenant-a';deviceReportingDirectory='directory-a';deviceReportingDashboard={apps:[{appId:'app',name:'<script>bad()</script>',origin:'Intune',collectedAt:'now',applications:[{id:'app',appIds:['app'],figures:null}],summary:{}}]}`,
    context,
  );
  const html = runInContext('deviceReportingView()', context);
  assert.ok(html.includes('&lt;script>bad()&lt;/script>'));
  assert.ok(!html.includes('<script>bad()'));
  context.state.tenant.directoryId = 'new-directory';
  const changed = runInContext('deviceReportingView()', context);
  assert.ok(!changed.includes('bad()'));
  assert.ok(changed.includes('Reading saved reports'));
});
test('authenticated reporting routes enforce viewer, CSRF and operator customer boundaries', async (t) => {
  const dir = tempDir('factory-report-api-'),
    fixture = deviceReportingFixture(),
    { app, store, deviceReporting } = createApplication({
      dataDir: dir,
      password: 'reporting test password',
      graph: fixture.graph,
      deviceReportingOptions: fixture.options,
    });
  store.put('tenant', { ...tenant, name: 'Reporting A' });
  store.put('tenant', { id: 'tenant-b', directoryId: 'directory-b', name: 'Reporting B' });
  store.put('user', {
    id: 'report-viewer',
    name: 'Viewer',
    role: 'viewer',
    tenantIds: [tenant.id],
    passwordHash: passwordHash('viewer test password'),
  });
  store.put('user', {
    id: 'report-operator',
    name: 'Operator',
    role: 'operator',
    tenantIds: [tenant.id],
    passwordHash: passwordHash('operator test password'),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const request = async (path, method = 'GET', body, token = csrf) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': token },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (username, password) => {
    const response = await request('/login', 'POST', { username, password });
    assert.equal(response.status, 200);
    cookie = response.headers.get('set-cookie').split(';')[0];
    csrf = response.data.csrf;
  };
  const path = `/tenants/${tenant.id}/deployments/${reportingAppId}/reporting`;
  assert.equal((await request(path)).status, 401);
  await login('report-operator', 'operator test password');
  assert.equal((await request(path + '/collect', 'POST', {}, 'invalid')).status, 403);
  assert.equal((await request(path + '/collect', 'POST', {})).status, 200);
  assert.equal(
    (
      await request(path + '/schedule', 'PUT', {
        expectedDirectoryId: 'wrong-directory',
        enabled: true,
        intervalHours: 24,
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request(path + '/schedule', 'PUT', {
        expectedDirectoryId: tenant.directoryId,
        enabled: true,
        intervalHours: 24,
      })
    ).status,
    200,
  );
  assert.equal((await request(path + '/users/user-1')).status, 200);
  assert.equal((await request('/tenants/tenant-b/reporting')).status, 404);
  assert.equal((await request(path + '/devices/' + reportingDeviceId)).status, 200);
  let release;
  const held = new Promise((r) => (release = r));
  deviceReporting.sleep = () => held;
  const background = await request(path + '/collect?background=1', 'POST', {});
  assert.equal(background.status, 202);
  assert.equal(background.data.runs[0].status, 'running');
  assert.equal((await request(path)).status, 200);
  assert.equal((await request(path + '/collect?background=1', 'POST', {}, 'invalid')).status, 403);
  release();
  await Promise.all([...deviceReporting.collecting.values()]);
  assert.equal((await request(path)).data.complete, true);
  await login('report-viewer', 'viewer test password');
  assert.equal((await request(path)).status, 200);
  assert.equal((await request(path + '/collect', 'POST', {})).status, 403);
  assert.equal((await request(path + '/collect?background=1', 'POST', {})).status, 403);
  assert.equal(
    (
      await request(path + '/schedule', 'PUT', {
        expectedDirectoryId: tenant.directoryId,
        enabled: false,
        intervalHours: 24,
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        '/tenants/tenant-b/deployments/' +
          reportingAppId +
          '/reporting/devices/' +
          reportingDeviceId,
      )
    ).status,
    404,
  );
});

test('report collections coexist with storage work while app, capacity and platform conflicts stay scoped', async (t) => {
  const now = () => Date.parse('2026-09-11T12:00:00Z');
  const f = await profileFixture(tempDir('factory-reporting-lock-'), 0, '127.0.0.1', now);
  t.after(f.close);
  f.store.put('tenant', { ...tenant, name: 'Reporting A' });
  const secondId = 'aaaaaaaa-1111-4222-8333-444444444444';
  const thirdId = 'bbbbbbbb-1111-4222-8333-444444444444';
  const path = (id) => `/tenants/${tenant.id}/deployments/${id}/reporting`;
  const collect = (id) => f.api(path(id) + '/collect?background=1', 'POST');
  const held = Promise.withResolvers();
  f.graph.request = async (_tenant, url) => {
    if (url.endsWith('/assignments')) return { value: [] };
    if (url.includes('/reports/')) return { TotalRowCount: 0 };
    await held.promise;
    return { id: url.split('/').at(-1), displayVersion: '1' };
  };
  f.storage.locked = true;
  try {
    const first = await collect(reportingAppId);
    assert.equal(first.status, 202);
    assert.equal(first.data.runs[0].status, 'running');
    const duplicate = await collect(reportingAppId);
    assert.equal(duplicate.data.runs[0].id, first.data.runs[0].id);
    const removal = {
      id: tenant.id + ':' + secondId,
      tenantId: tenant.id,
      appId: secondId,
      directoryId: tenant.directoryId,
      status: 'pending',
    };
    f.store.put('appRemoval', removal);
    const deleting = await collect(secondId);
    assert.equal(deleting.status, 409);
    assert.match(deleting.data.error, /deletion is pending for this app/i);
    assert.equal((await f.api(path(secondId))).status, 200);
    f.store.put('appRemoval', { ...removal, directoryId: 'old-directory' });
    const second = await collect(secondId);
    assert.equal(second.status, 202);
    assert.equal(second.data.runs[0].status, 'running');
    const full = await collect(thirdId);
    assert.equal(full.status, 409);
    assert.match(full.data.error, /two report collections/i);
    assert.equal((await f.api(path(reportingAppId) + '/schedule', 'PUT', {})).status, 409);
    f.store.put('platformUpdate', { id: 'current', phase: 'installing' });
    const updating = await collect(thirdId);
    assert.equal(updating.status, 409);
    assert.match(updating.data.error, /platform is updating/i);
    assert.equal(f.storage.mutations, 0);
  } finally {
    held.resolve();
    await Promise.all([...f.deviceReporting.collecting.values()]);
    f.storage.locked = false;
  }
  for (const id of [reportingAppId, secondId]) {
    const saved = await f.api(path(id));
    assert.equal(saved.data.runs[0].status, 'completed');
    assert.equal(saved.data.appId, id);
  }
});

test('Intune export times without a zone are UTC on a server in any time zone', async (t) => {
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  for (const name of ['Europe/Vienna', 'America/New_York', 'UTC']) {
    process.env.TZ = name;
    for (const value of [
      '2026-07-17 10:05:33.0000000',
      '2026-07-17T10:05:33',
      '2026-07-17T10:05:33Z',
      '2026-07-17t10:05:33',
      '2026-07-17 10:05:33Z',
      '2026-07-17 10:05:33 UTC',
      '2026-07-17T12:05:33+02:00',
      '2026-07-17T06:05:33.0000000-04:00',
      '2026-07-17 06:05:33 -04:00',
      '2026-07-17 06:05:33  -04:00',
      '2026-07-17 06:05:33 GMT-04:00',
      '2026-07-17 06:05:33.0000000 -0400',
      '7/17/2026 12:05:33 PM +02:00',
      '7/17/2026 10:05:33 AM',
    ])
      assert.equal(reportTime(value), '2026-07-17T10:05:33.000Z', `${name} ${value}`);
    for (const value of ['', 'not a time', null, undefined]) assert.equal(reportTime(value), null);
    const { store, fixture, service } = setup(t);
    fixture.rows[0].LastModifiedDateTime = '2026-07-17 10:05:33.0000000';
    await service.collect(tenant, reportingAppId);
    for (const kind of ['deploymentTelemetry', 'deploymentTelemetryHistory']) {
      const [report] = store.all(kind);
      assert.equal(report.devices.rows[0].reportedAt, '2026-07-17T10:05:33.000Z', name);
      assert.equal(report.reportTimes, 'utc');
    }
  }
});

test('a collection also keeps the earlier reading while a rollout from before the upgrade needs it', async (t) => {
  const zone = process.env.TZ;
  t.after(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  // Berlin skips the hour from 02:00: earlier versions read 02:50 as later than 03:10.
  process.env.TZ = 'Europe/Berlin';
  const { store, fixture, service } = setup(t);
  const [first] = fixture.rows;
  fixture.rows.splice(
    0,
    fixture.rows.length,
    { ...first, LastModifiedDateTime: '2026-03-29 02:50:00.0000000' },
    { ...first, LastModifiedDateTime: '2026-03-29 03:10:00.0000000' },
  );
  const collected = async (rollout) => {
    store.put('rollout', { id: 'r', tenantId: tenant.id, appId: reportingAppId, ...rollout });
    const answer = await service.collect(tenant, reportingAppId);
    const [report] = store.all('deploymentTelemetry');
    assert.deepEqual(
      report.devices.rows.map((row) => row.reportedAt),
      ['2026-03-29T03:10:00.000Z'],
    );
    for (const shown of [
      answer,
      service.dashboard(tenant.id),
      store.all('deploymentTelemetryHistory'),
    ])
      assert.doesNotMatch(JSON.stringify(shown), /earlierDeviceRows/);
    return report.earlierDeviceRows?.map((row) => row.reportedAt);
  };
  const earlier = ['2026-03-29T01:50:00.000Z'];
  assert.deepEqual(await collected({ status: 'active' }), earlier);
  assert.deepEqual(
    await collected({ status: 'cancelled', code: 'WRITE_POLICY_CANCELLED' }),
    earlier,
  );
  assert.equal(await collected({ status: 'completed' }), undefined);
  assert.equal(await collected({ status: 'active', reportTimes: 'utc' }), undefined);
  store.put('versionTransition', {
    id: 'v',
    tenantId: tenant.id,
    targetAppId: reportingAppId,
    status: 'active',
  });
  assert.deepEqual(await collected({ status: 'completed' }), earlier);
});
