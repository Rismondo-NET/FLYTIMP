import test from 'node:test';
import assert from 'node:assert/strict';
import { fixFixture } from './update-health-fixes-fixture.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { UpdateHealth } from '../server/update-health.js';
import { Notifications } from '../server/notifications.js';
import { notificationConfigFixture } from './notifications-fixture.js';

const day = 86400000;
function incidentFixture(t) {
  const f = fixFixture(t, 'auto-apply');
  f.store.remove('updateHealthIssue', f.issue.id);
  const reporting = new DeviceReporting(f.store, {}, { now: f.now });
  const health = new UpdateHealth(f.store, { deviceReporting: reporting, now: f.now });
  f.service.updateHealth = health;
  const report = (failed) => {
    f.store.put('deploymentTelemetry', {
      id: JSON.stringify([f.tenant.id, f.publication.appId]),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: f.publication.appId,
      collectedAt: new Date(f.now()).toISOString(),
      requiredVersion: f.publication.version,
      appStatus: 'available',
      complete: true,
      devices: {
        complete: true,
        rows: [
          {
            deviceId: 'fixture-device',
            state: failed ? 'failed' : 'installed',
            errorCode: failed ? '0x87D1041C' : 0,
            reportedAt: new Date(f.now()).toISOString(),
          },
        ],
      },
      users: { complete: true, rows: [] },
      assignments: { complete: true, rows: [] },
    });
    health.evaluate(f.tenant);
    return health.issues(f.tenant)[0];
  };
  const issue = report(true);
  const fix = f.service.propose(f.tenant, issue.id, 'fixture');
  const appliedAt = new Date(f.now()).toISOString();
  f.store.put('updateHealthFix', { ...fix, status: 'applied', appliedAt });
  f.store.put('updateHealthIssue', {
    ...issue,
    fixAppliedAt: appliedAt,
    fixId: fix.id,
    fixIneffective: false,
  });
  return { ...f, health, report, issue, fix };
}

for (const recurrenceDay of [2, 8])
  test(
    'a recurrence on day ' + recurrenceDay + ' preserves success and gets independent measurement',
    async (t) => {
      const f = incidentFixture(t);
      f.advance(day);
      const recovered = f.report(false);
      f.service.measure(f.tenant);
      assert.equal(recovered.status, 'resolved');
      assert.equal(f.health.issues(f.tenant)[0].resolvedAfterFix, true);
      f.advance((recurrenceDay - 1) * day);
      const current = f.report(true);
      f.service.measure(f.tenant);
      assert.equal(current.status, 'open');
      assert.notEqual(current.incidentId, f.issue.incidentId);
      assert.equal(current.firstSeenAt, new Date(f.now()).toISOString());
      assert.equal(current.fixId, undefined);
      assert.equal(current.fixAppliedAt, undefined);
      assert.equal(current.resolvedAfterFix, false);
      assert.equal(current.fixIneffective, false);
      assert.equal(
        f.store.get('updateHealthFix', f.fix.id).measurement.outcome,
        'resolved-after-fix',
      );
      assert.equal(
        f.service.eligibility(f.tenant, current).autoReason,
        recurrenceDay < 7 ? 'recent-fix-applied' : null,
      );
      await f.service.tick();
      const next = f.service.latest(f.tenant, current);
      assert.notEqual(next.id, f.fix.id);
      assert.equal(next.issueIncidentId, current.incidentId);
      assert.equal(next.autoApproved, recurrenceDay >= 7);
    },
  );

test('continuous failure after seven days remains ineffective and blocks automatic fixes', (t) => {
  const f = incidentFixture(t);
  f.advance(7 * day);
  const current = f.report(true);
  f.service.measure(f.tenant);
  assert.equal(current.incidentId, f.issue.incidentId);
  assert.equal(f.health.issues(f.tenant)[0].fixIneffective, true);
  assert.equal(
    f.service.eligibility(f.tenant, f.health.issues(f.tenant)[0]).autoReason,
    'fix-ineffective',
  );
  assert.equal(f.store.get('updateHealthFix', f.fix.id).measurement.outcome, 'ineffective');
});

test('0.41.0 recurrence records are repaired idempotently without losing prior success', (t) => {
  const f = incidentFixture(t);
  f.advance(8 * day);
  const legacy = {
    ...f.issue,
    status: 'open',
    resolvedAfterFix: true,
    fixIneffective: true,
    fixId: f.fix.id,
    fixAppliedAt: f.store.get('updateHealthFix', f.fix.id).appliedAt,
    statusChangedAt: new Date(f.now()).toISOString(),
    resolvedAt: null,
    incidentId: undefined,
    incidentStartedAt: undefined,
  };
  f.store.put('updateHealthIssue', legacy);
  f.store.put('updateHealthFix', {
    ...f.store.get('updateHealthFix', f.fix.id),
    issueIncidentId: undefined,
  });
  f.service.measure(f.tenant);
  const repaired = f.health.issues(f.tenant)[0];
  assert.ok(repaired.incidentId);
  assert.equal(repaired.fixId, undefined);
  assert.equal(repaired.fixIneffective, false);
  assert.equal(repaired.resolvedAfterFix, false);
  assert.equal(f.store.get('updateHealthFix', f.fix.id).measurement.outcome, 'resolved-after-fix');
  const revision = f.store.revisions(['updateHealthIssue', 'updateHealthFix']);
  f.service.measure(f.tenant);
  assert.equal(f.store.revisions(['updateHealthIssue', 'updateHealthFix']), revision);
});

test('recurrence archives recovery even if measurement missed the resolved interval', (t) => {
  const f = incidentFixture(t);
  f.advance(day);
  f.report(false);
  f.advance(7 * day);
  f.report(true);
  f.service.measure(f.tenant);
  assert.equal(f.store.get('updateHealthFix', f.fix.id).measurement.outcome, 'resolved-after-fix');
  assert.equal(f.health.issues(f.tenant)[0].fixIneffective, false);
});

test('notifications identify recurrence even when observation missed the resolved interval', (t) => {
  const f = incidentFixture(t);
  const notifications = new Notifications(f.store, {}, Buffer.alloc(32), { now: f.now });
  notifications.save(
    f.tenant.id,
    notificationConfigFixture({ events: ['update-health.issue'] }),
    'fixture',
  );
  notifications.observe(f.tenant);
  f.advance(day);
  f.report(false);
  f.advance(7 * day);
  f.report(true);
  notifications.observe(f.tenant);
  assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 2);
  notifications.observe(f.tenant);
  assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 2);
});

test('a recurrence supersedes its earlier pending decision before accepting a new proposal', (t) => {
  const f = incidentFixture(t);
  f.store.put('updateHealthIssue', { ...f.issue, fixId: undefined, fixAppliedAt: undefined });
  f.store.put('updateHealthFix', { ...f.fix, status: 'approved', appliedAt: undefined });
  f.advance(day);
  f.report(false);
  f.advance(7 * day);
  const current = f.report(true);
  const next = f.service.propose(f.tenant, current.id, 'operator');
  assert.notEqual(next.id, f.fix.id);
  assert.equal(f.store.get('updateHealthFix', f.fix.id).status, 'superseded');
  assert.equal(
    f.store
      .all('updateHealthFix', f.tenant.id)
      .filter((row) => ['proposed', 'approved'].includes(row.status)).length,
    1,
  );
  assert.throws(
    () =>
      f.service.approve(f.tenant, f.fix.id, 'operator', {
        expectedFingerprint: f.issue.fingerprint,
        expectedDirectoryId: f.tenant.directoryId,
      }),
    /Failure changed/,
  );
});
