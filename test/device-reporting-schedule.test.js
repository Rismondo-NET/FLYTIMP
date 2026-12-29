import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { consoleFormatSource } from './browser-source.js';
import { Store } from '../server/store.js';
import {
  DeviceReporting,
  normalizeUserStatuses,
  reportingScheduleSchema,
} from '../server/device-reporting.js';
import { deviceReportingFixture, reportingAppId } from './device-reporting-fixture.js';
import { tempDir } from './temp.js';
const tenant = {
  id: 'report-schedule-lab',
  directoryId: 'report-schedule-directory',
  connectionStatus: 'connected',
};
function fixture(t) {
  const dir = tempDir('factory-report-schedule-'),
    store = new Store(join(dir, 'db.sqlite')),
    f = deviceReportingFixture();
  let clock = Date.parse('2026-09-11T12:00:00Z');
  store.put('tenant', tenant);
  const options = { ...f.options, now: () => clock, leaseMs: 1000 },
    service = new DeviceReporting(store, f.graph, options);
  t.after(() => store.close());
  return { store, f, service, options, advance: (ms) => (clock += ms) };
}
async function idle(service) {
  await Promise.all([...service.collecting.values()]);
}

test('independent user aggregates never borrow counts from device-derived users and preserve missing/invalid counts', async (t) => {
  const { f, service } = fixture(t);
  const report = await service.collect(tenant, reportingAppId);
  assert.equal(report.users.independent, true);
  assert.equal(report.users.rows[0].installedDeviceCount, 3);
  assert.equal(report.derivedUsers.rows[0].installedDeviceCount, 1);
  assert.equal(report.users.rows[0].reportedAt, null);
  assert.equal(report.users.rows[0].freshness, 'unknown');
  assert.equal(report.summary.counts.installed, 1);
  assert.equal(report.users.rows[0].gateEligible, false);
  assert.deepEqual(
    f.calls
      .filter((c) => c.method === 'POST' && c.path.includes('/exportJobs'))
      .map((c) => c.body.reportName)
      .sort(),
    ['DeviceInstallStatusByApp', 'UserInstallStatusAggregateByApp'],
  );
  assert.equal(
    f.calls
      .find((c) => c.body?.reportName === 'UserInstallStatusAggregateByApp')
      .body.select.includes('DeviceId'),
    false,
  );
  f.userError = 403;
  const partial = await service.collect(tenant, reportingAppId);
  assert.equal(partial.complete, false);
  assert.equal(partial.users.complete, false);
  assert.equal(partial.users.rows.length, 0);
  assert.equal(partial.users.error.status, 403);
  assert.equal(partial.derivedUsers.rows.length, 2);
  assert.equal(partial.summary.counts.installed, 1);
  const rows = normalizeUserStatuses(
    [
      {
        UserId: 'one',
        InstalledCount: '',
        FailedCount: '-1',
        NotInstalledCount: '0',
        NotApplicableCount: 'word',
        PendingInstallCount: '9007199254740993',
      },
    ],
    { tenantId: tenant.id, appId: reportingAppId, collectedAt: 'now' },
  );
  assert.equal(rows[0].counts.installed, null);
  assert.equal(rows[0].counts.failed, null);
  assert.equal(rows[0].counts.notInstalled, 0);
  assert.equal(rows[0].reportedDeviceCount, null);
});

test('independent user duplicates conflict without timestamps and scoped history records later absence', async (t) => {
  const { f, service, store } = fixture(t);
  f.userRows.push({ ...f.userRows[0] });
  let r = await service.collect(tenant, reportingAppId);
  assert.equal(r.users.rows.length, 2);
  f.userRows.push({ ...f.userRows[0], InstalledCount: 77 });
  r = await service.collect(tenant, reportingAppId);
  assert.equal(r.users.rows[0].conflicting, true);
  assert.equal(r.users.rows[0].installedDeviceCount, null);
  f.userRows = [];
  await service.collect(tenant, reportingAppId);
  const history = service.user(tenant.id, reportingAppId, 'user-1');
  assert.equal(history.snapshots.length, 3);
  assert.equal(history.snapshots[0].rows.length, 0);
  assert.throws(() => service.user('foreign', reportingAppId, 'user-1'), /not found/);
  store.put('tenant', { ...tenant, directoryId: 'new-directory' });
  assert.throws(() => service.user(tenant.id, reportingAppId, 'user-1'), /not found/);
});

test('recurring reports default off, run only when due, prevent overlap and persist backoff across restart', async (t) => {
  const { service, store, f, advance, options } = fixture(t);
  service.schedule();
  assert.equal(f.calls.length, 0);
  assert.equal(service.scheduleStatus(tenant.id, reportingAppId).enabled, false);
  await service.saveSchedule(
    tenant,
    reportingAppId,
    { expectedDirectoryId: tenant.directoryId, enabled: true, intervalHours: 1 },
    'operator',
  );
  f.calls = [];
  service.schedule();
  assert.equal(f.calls.length, 0);
  advance(3600000);
  service.schedule();
  service.schedule();
  await idle(service);
  assert.equal(
    f.calls.filter((c) => c.method === 'POST' && c.path.includes('/exportJobs')).length,
    2,
  );
  let config = service.scheduleStatus(tenant.id, reportingAppId);
  assert.equal(config.lastStatus, 'completed');
  assert.equal(config.failureCount, 0);
  assert.equal(service.runs(tenant.id, reportingAppId).length, 1);
  advance(3600000);
  f.userError = 429;
  service.schedule();
  await idle(service);
  config = service.scheduleStatus(tenant.id, reportingAppId);
  assert.equal(config.lastStatus, 'partial');
  assert.equal(config.failureCount, 1);
  assert.equal(Date.parse(config.nextRunAt) - options.now(), 300000);
  const restarted = new DeviceReporting(store, f.graph, options),
    before = f.calls.length;
  restarted.schedule();
  assert.equal(f.calls.length, before);
  advance(300000);
  restarted.schedule();
  await idle(restarted);
  assert.equal(restarted.scheduleStatus(tenant.id, reportingAppId).failureCount, 2);
  assert.equal(
    Date.parse(restarted.scheduleStatus(tenant.id, reportingAppId).nextRunAt) - options.now(),
    600000,
  );
  await restarted.saveSchedule(
    tenant,
    reportingAppId,
    { expectedDirectoryId: tenant.directoryId, enabled: false, intervalHours: 1 },
    'operator',
  );
  advance(86400000);
  const stopped = f.calls.length;
  restarted.schedule();
  assert.equal(f.calls.length, stopped);
});

test('expired collection leases resume saved export IDs without a second POST and reject competing collectors', async (t) => {
  const { service, store, f, advance, options } = fixture(t);
  store.put('deploymentReportRun', {
    id: 'interrupted-export',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: reportingAppId,
    status: 'running',
    owner: 'previous-process',
    leaseUntil: options.now() + 1000,
    startedAt: new Date(options.now()).toISOString(),
    exports: {
      DeviceInstallStatusByApp: 'report_fixture',
      UserInstallStatusAggregateByApp: 'user_report_fixture',
    },
  });
  await assert.rejects(service.collect(tenant, reportingAppId), /already running/);
  assert.equal(f.calls.length, 0);
  advance(1001);
  const report = await service.collect(tenant, reportingAppId);
  assert.equal(report.complete, true);
  assert.equal(
    f.calls.filter((c) => c.method === 'POST' && c.path.includes('/exportJobs')).length,
    0,
  );
  assert.equal(report.runs[0].id, 'interrupted-export');
  assert.ok(report.runs[0].resumedAt);
  assert.equal(report.runs[0].status, 'completed');
  assert.equal(store.all('deploymentTelemetryHistory', tenant.id)[0].id, 'interrupted-export');
  assert.ok(!JSON.stringify(report).includes('sig='));
});

test('old owner cannot commit after lease takeover and schedule rebind requires explicit configuration', async (t) => {
  const { service, store, f, advance, options } = fixture(t);
  let release, entered;
  const ready = new Promise((r) => (entered = r)),
    wait = new Promise((r) => (release = r)),
    download = service.download;
  let held = false;
  service.download = async (url) => {
    if (!held) {
      held = true;
      entered();
      await wait;
    }
    return download(url);
  };
  const first = service.collect(tenant, reportingAppId);
  await ready;
  advance(1001);
  const next = new DeviceReporting(store, f.graph, options);
  await next.collect(tenant, reportingAppId);
  release();
  await assert.rejects(first, /lease changed/);
  assert.equal(store.all('deploymentTelemetryHistory', tenant.id).length, 1);
  await next.saveSchedule(
    tenant,
    reportingAppId,
    { expectedDirectoryId: tenant.directoryId, enabled: true, intervalHours: 1 },
    'operator',
  );
  store.put('tenant', { ...tenant, directoryId: 'rebound-directory' });
  assert.equal(next.scheduleStatus(tenant.id, reportingAppId).enabled, false);
  advance(3600000);
  const calls = f.calls.length;
  next.schedule();
  assert.equal(f.calls.length, calls);
  await assert.rejects(
    next.saveSchedule(
      { ...tenant, directoryId: 'rebound-directory' },
      reportingAppId,
      { expectedDirectoryId: tenant.directoryId, enabled: true, intervalHours: 1 },
      'operator',
    ),
    /directory changed/,
  );
});

test('schedule input validation and UI keep unavailable independent aggregates separate and escape metadata', () => {
  assert.equal(
    reportingScheduleSchema.safeParse({
      expectedDirectoryId: 'directory',
      enabled: true,
      intervalHours: 0,
    }).success,
    false,
  );
  const context = createContext({
    esc: (s) =>
      String(s ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
    date: (s) => String(s),
    button: () => '',
  });
  runInContext(
    consoleFormatSource +
      readFileSync(new URL('../public/device-reporting-ui.js', import.meta.url), 'utf8'),
    context,
  );
  const html = context.reportingUserTable(
    {
      independent: true,
      complete: false,
      error: { message: '<script>bad</script>' },
      rows: [{ id: '<script>', counts: { installed: null, failed: 0 } }],
    },
    true,
  );
  assert.match(html, /Independent Intune/);
  assert.match(html, /Unavailable/);
  assert.ok(!html.includes('<script>'));
  const schedule = context.reportingScheduleFields(
    { schedule: { enabled: false, intervalHours: 24 }, runs: [] },
    true,
  );
  assert.match(schedule, /Enable recurring collection/);
  assert.match(schedule, /Not scheduled/);
});
