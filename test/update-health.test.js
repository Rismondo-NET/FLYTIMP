import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../server/store.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { UpdateHealth } from '../server/update-health.js';
import { Attention } from '../server/attention.js';
import { Notifications, notificationEvents, notificationPayload } from '../server/notifications.js';
import { notificationEmailContext, renderNotificationEmail } from '../server/notification-email.js';
import { StatusAutomation } from '../server/status-automation.js';
import { Worker } from '../server/worker.js';
import { recordKinds, volatileRecordKinds } from '../server/record-kinds.js';
import { tempDir } from './temp.js';
import { normalizeMarkerVersion, updateMarkerId } from '../server/reuse.js';

function fixture(t) {
  let time = Date.parse('2026-10-01T12:00:00Z');
  const now = () => time;
  const store = new Store(join(tempDir('update-health-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer-a',
    directoryId: '11111111-1111-4111-8111-111111111111',
    connectionStatus: 'connected',
  });
  const reporting = new DeviceReporting(
    store,
    {
      request() {
        throw Error('Graph must not be called');
      },
    },
    { now },
  );
  const health = new UpdateHealth(store, { deviceReporting: reporting, now });
  const row = (deviceId, errorCode = 1603, extra = {}) => ({
    deviceId,
    deviceName: deviceId,
    errorCode,
    state: 'failed',
    reportedAt: new Date(time).toISOString(),
    ...extra,
  });
  const report = (appId = 'app-a', rows = [row('device-a')], extra = {}) => {
    if (!store.get('publication', appId)) {
      store.put('recipe', {
        id: appId,
        tenantId: tenant.id,
        name: 'Example application ' + appId,
        source: 'custom',
        customSourceId: appId,
      });
      store.put('publication', {
        id: appId,
        tenantId: tenant.id,
        appId,
        recipeId: appId,
        version: '2.0',
        buildId: appId,
        createdAt: new Date(time).toISOString(),
      });
    }
    return store.put('deploymentTelemetry', {
      id: JSON.stringify([tenant.id, appId]),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId,
      name: 'Example application ' + appId,
      requiredVersion: '2.0',
      collectedAt: new Date(time).toISOString(),
      complete: true,
      appStatus: 'available',
      devices: { rows, complete: true },
      users: { rows: [], complete: true },
      assignments: { rows: [], complete: true },
      ...extra,
    });
  };
  return {
    store,
    tenant,
    now,
    advance: (ms = 900001) => {
      time += ms;
    },
    reporting,
    health,
    row,
    report,
    issues: () => health.issues(tenant),
  };
}

test('skipped per-user apps open after 24 hours, recover with a real-user row and renew on recurrence', (t) => {
  const f = fixture(t);
  const day = 86400000;
  const skipped = (deviceId, age) =>
    f.row(deviceId, null, {
      state: 'notApplicable',
      userId: '00000000-0000-0000-0000-000000000000',
      userPrincipalName: '',
      reportedAt: new Date(f.now() - age).toISOString(),
    });
  const candidates = [
    skipped('eligible', day - 1),
    skipped('eligible', day + 1),
    skipped('mixed', 2 * day),
    f.row('mixed', null, { state: 'notApplicable', userId: 'real-user' }),
    { ...skipped('undated', day), reportedAt: null },
  ];
  f.report('app-a', candidates, { installContext: 'user' });
  f.report('system-app', [skipped('system-device', day)], { installContext: 'system' });
  f.health.evaluate(f.tenant);
  f.advance(1);
  f.health.evaluate(f.tenant);
  assert.deepEqual(f.issues(), []);
  f.report('app-a', candidates, { installContext: 'user' });
  f.health.evaluate(f.tenant);
  const [opened] = f.issues();
  assert.equal(opened?.class, 'no-signed-in-user');
  assert.equal(opened.status, 'open');
  assert.equal(opened.deviceCount, 1);
  assert.deepEqual(opened.sampleDevices, ['eligible']);
  assert.deepEqual(opened.codes, []);
  assert.equal(f.issues().length, 1);
  assert.equal(f.health.issue(f.tenant, opened.id, true).installContext, 'user');

  const attention = new Attention(f.store, { now: f.now });
  assert.match(
    attention.forTenant(f.tenant.id).find((item) => item.id === 'update-health:' + opened.id).title,
    /No signed-in work account/,
  );
  const notifications = observingNotifications(f);
  notifications.observe(f.tenant);
  const event = f.store.all('notificationEvent', f.tenant.id)[0];
  const mailContext = notificationEmailContext(f.store, f.tenant, event);
  assert.equal(mailContext.webhook.failureClass, 'no-signed-in-user');
  const email = renderNotificationEmail(event, mailContext);
  assert.match(email.subject, /No signed-in work account/);
  assert.match(email.text, /Reporting devices skipped/);

  f.advance(day);
  f.report(
    'app-a',
    [...candidates, f.row('eligible', null, { state: 'installed', userId: 'real-user' })],
    { installContext: 'user' },
  );
  f.health.evaluate(f.tenant);
  const [resolved] = f.issues();
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolutionReason, 'recovered');
  assert.equal(resolved.incidentId, opened.incidentId);

  f.advance(day);
  f.report('app-a', [skipped('eligible', day)], { installContext: 'user' });
  f.health.evaluate(f.tenant);
  const [renewed] = f.issues();
  assert.equal(renewed.status, 'open');
  assert.notEqual(renewed.incidentId, opened.incidentId);
});

test('a persistent skip keeps its incident open and backfills from the first complete qualifying report', (t) => {
  const f = fixture(t);
  const day = 86400000;
  const row = f.row('device-a', null, {
    state: 'notApplicable',
    userId: '',
    reportedAt: new Date(f.now() - 15 * day).toISOString(),
  });
  const partial = f.report('app-a', [row], {
    installContext: 'user',
    devices: { rows: [row], complete: false },
  });
  f.store.put('deploymentTelemetryHistory', { ...partial, id: 'partial' });
  f.health.evaluate(f.tenant);
  assert.deepEqual(f.issues(), []);
  f.advance(day);
  const prior = f.report('app-a', [{ ...row, state: 'unknown', rawReportState: 'SN1' }], {
    installContext: 'user',
  });
  f.store.put('deploymentTelemetryHistory', { ...prior, id: 'prior' });
  f.advance(day);
  f.report('app-a', [row], { installContext: 'user' });
  f.health.evaluate(f.tenant);
  const [opened] = f.issues();
  assert.equal(opened?.status, 'open');
  assert.equal(opened.firstSeenAt, prior.collectedAt);
  f.advance(15 * day);
  const current = f.report('app-a', [row], { installContext: 'user' });
  f.health.evaluate(f.tenant);
  const [ongoing] = f.issues();
  assert.equal(ongoing.status, 'open');
  assert.equal(ongoing.deviceCount, 1);
  assert.equal(ongoing.incidentId, opened.incidentId);
  assert.equal(ongoing.lastSeenAt, current.collectedAt);
});

test('work-account skip notifications retain their reason when issue data is unavailable', (t) => {
  const f = fixture(t);
  const report = f.report();
  const notifications = observingNotifications(f);
  const issue = f.store.put('updateHealthIssue', {
    id: 'skipped-app',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: report.appId,
    recipeId: report.appId,
    class: 'no-signed-in-user',
    status: 'open',
    fingerprint: 'skip',
    deviceCount: 1,
    evidenceAt: report.collectedAt,
  });
  notifications.observe(f.tenant);
  const [event] = f.store.all('notificationEvent', f.tenant.id);
  assert.equal(event?.noSignedInUser, true);
  assert.equal(notifications.history(f.tenant.id)[0].noSignedInUser, true);

  const legacyEvent = { ...event, noSignedInUser: undefined };
  const legacyContext = notificationEmailContext(f.store, f.tenant, legacyEvent);
  assert.equal(legacyContext.webhook.failureClass, 'no-signed-in-user');
  assert.match(
    renderNotificationEmail(legacyEvent, legacyContext).subject,
    /No signed-in work account/,
  );
  f.store.remove('updateHealthIssue', issue.id);
  const context = notificationEmailContext(f.store, f.tenant, event);
  assert.equal(context.webhook.failureClass, 'no-signed-in-user');
  const email = renderNotificationEmail(event, context);
  assert.match(email.subject, /No signed-in work account/);
  assert.match(email.text, /skipped the app/);
  for (const type of ['slack', 'teams', 'webhook']) {
    const body = JSON.stringify(notificationPayload(type, event));
    assert.match(body, /No signed-in work account: per-user app skipped/);
    assert.doesNotMatch(body, /Update failures detected/);
  }
});

test('unconfirmable issues expire on the failure window, preserve the incident, and record an audit', (t) => {
  const f = fixture(t),
    window = 14 * 86400000;
  f.report();
  f.health.evaluate(f.tenant);
  const issue = f.issues()[0];
  f.store.put('updateHealthIssue', { ...issue, fixId: 'applied-fix', fixIneffective: true });
  f.advance(window - 1);
  f.report('app-a', [f.row('device-a')], { devices: { rows: [], complete: false } });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  f.advance(1);
  f.health.evaluate(f.tenant);
  f.health.evaluate(f.tenant);
  const expired = f.issues()[0];
  assert.equal(expired.status, 'resolved');
  assert.equal(expired.resolutionReason, 'expired');
  assert.equal(expired.evidenceStale, true);
  assert.equal(expired.resolvedAt, new Date(f.now()).toISOString());
  const events = f.store
    .events(f.tenant.id)
    .filter((e) => e.action === 'updateHealth.issue.resolved');
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.reason, 'expired');
  f.advance();
  f.report();
  f.health.evaluate(f.tenant);
  const reopened = f.issues()[0];
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.incidentId, issue.incidentId);
  assert.equal(reopened.firstSeenAt, issue.firstSeenAt);
  assert.equal(reopened.fixId, 'applied-fix');
  assert.equal(reopened.resolutionReason, undefined);
});

test('failing report schedules extend the expiry window once and fresh reports keep issues open', (t) => {
  const f = fixture(t),
    window = 14 * 86400000;
  const missing = f.report('missing');
  f.report('seen');
  f.health.evaluate(f.tenant);
  f.store.remove('deploymentTelemetry', missing.id);
  f.store.put('deploymentReportSchedule', {
    id: missing.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: 'missing',
    enabled: true,
    failureCount: 3,
  });
  const issue = (appId) => f.issues().find((item) => item.appId === appId);
  f.advance(2 * window - 1);
  f.report('seen', [f.row('device-a')]);
  f.health.evaluate(f.tenant);
  assert.equal(issue('missing').status, 'open');
  assert.equal(issue('seen').status, 'open');
  f.advance(1);
  f.health.evaluate(f.tenant);
  assert.equal(issue('missing').resolutionReason, 'expired');
  assert.equal(issue('seen').status, 'open');
});

test('device evidence follows application marker identity across profiles and normalized versions', (t) => {
  const f = fixture(t);
  f.report('profile-one', [f.row('device-a', 12345)], { requiredVersion: '1.0 (x64)' });
  f.report('profile-two', [f.row('device-a', 12345)], { requiredVersion: '1.0 (x64)' });
  f.report('unrelated', [f.row('device-a', 12345)], { requiredVersion: '1.0 (x64)' });
  const recipe = f.store.get('recipe', 'profile-one', f.tenant.id);
  f.store.put('recipe', {
    ...recipe,
    id: 'profile-two',
    profileName: 'Second profile',
    isDefaultProfile: false,
  });
  const markerId = updateMarkerId(recipe);
  assert.notEqual(markerId, recipe.id);
  assert.equal(markerId, updateMarkerId(f.store.get('recipe', 'profile-two', f.tenant.id)));
  assert.notEqual(markerId, updateMarkerId(f.store.get('recipe', 'unrelated', f.tenant.id)));
  f.store.put('remediationEvidence', {
    id: f.tenant.id + ':device-a',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    markersAt: new Date(f.now()).toISOString(),
    markers: [{ markerId, state: 'failed', version: '1.0__x64_', exitCode: 69050 }],
  });
  f.health.evaluate(f.tenant);
  const issue = (appId) =>
    f.issues().find((i) => i.appId === appId && i.lastEvaluatedAt && i.status === 'open');
  for (const appId of ['profile-one', 'profile-two']) {
    assert.equal(issue(appId).class, 'detection');
    assert.equal(issue(appId).version, '1.0 (x64)');
    assert.equal(issue(appId).deviceReported.devices, 1);
  }
  assert.equal(issue('unrelated').class, 'unknown');
  assert.equal(issue('unrelated').deviceReported, null);
  assert.equal(normalizeMarkerVersion(issue('profile-one').version), '1.0__x64_');
});

test('missing recipes and legacy evidence fields cannot attach device facts', (t) => {
  const f = fixture(t);
  f.report();
  const recipe = f.store.get('recipe', 'app-a', f.tenant.id);
  const evidence = f.store.put('remediationEvidence', {
    id: f.tenant.id + ':device-a',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    markersAt: new Date(f.now()).toISOString(),
    markers: [
      { markerId: updateMarkerId(recipe), state: 'failed', version: '2.0', exitCode: 69050 },
    ],
  });
  f.store.remove('recipe', recipe.id);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].deviceReported, null);
  f.store.put('recipe', recipe);
  f.store.put('remediationEvidence', {
    ...evidence,
    markers: [{ recipeId: recipe.id, state: 'failed', version: '2.0', exitCode: 69050 }],
  });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].deviceReported, null);
});
function observingNotifications(f) {
  const notifications = new Notifications(f.store, {}, Buffer.alloc(32), { now: f.now });
  notifications.save(
    f.tenant.id,
    {
      ...notifications.config(f.tenant.id),
      enabled: true,
      destinations: [
        {
          id: 'sink',
          name: 'Fixture sink',
          type: 'webhook',
          url: 'https://example.com/events',
          enabled: true,
        },
      ],
    },
    'admin',
  );
  return notifications;
}
test('rollup counts distinct current failures across published apps, bounds samples and keeps raw unknown codes', (t) => {
  const f = fixture(t);
  f.report('app-a', [
    ...Array.from({ length: 12 }, (_, i) => f.row('d-' + i, '0x87D1041C')),
    f.row('installer', 1603),
    f.row('busy', 1618),
    f.row('unknown', 12345),
    f.row('stale', 1603, { reportedAt: new Date(f.now() - 2 * 86400000).toISOString() }),
    f.row('reboot', 3010),
  ]);
  f.report('app-b', [f.row('installer', 1603), f.row('installer', 1603)]);
  f.report('unpublished');
  f.store.remove('publication', 'unpublished');
  f.health.evaluate(f.tenant);
  assert.equal(f.issues().length, 5);
  const detection = f.issues().find((i) => i.class === 'detection');
  assert.equal(detection.deviceCount, 12);
  assert.equal(detection.sampleDevices.length, 10);
  assert.equal(detection.id, `${f.tenant.id}:app-a:detection:2.0`);
  assert.deepEqual(f.issues().find((i) => i.class === 'unknown').codes, ['0x00003039']);
  assert.equal(f.issues().find((i) => i.appId === 'app-b').deviceCount, 1);
  assert.equal(
    f.issues().find((i) => i.appId === 'app-a' && i.class === 'installer').deviceCount,
    2,
  );
  assert.equal(f.health.issue(f.tenant, detection.id).samples.length, 10);
  assert.equal(f.issues().find((i) => i.class === 'unknown').classification.explanation, null);
});
test('three and ten day failures count; twenty day failures are dormant and never open an issue alone', (t) => {
  const f = fixture(t),
    day = 86400000,
    aged = (id, days, extra = {}) =>
      f.row(id, 1603, { reportedAt: new Date(f.now() - days * day).toISOString(), ...extra });
  f.report('app-a', [
    aged('three-days', 3),
    aged('ten-days', 10),
    aged('fourteen-days', 14),
    aged('twenty-days', 20),
    aged('past-window', 14 + 1 / day),
    aged('newest-status', 20),
    aged('newest-status', 10),
    f.row('mixed-state'),
    f.row('mixed-state', 0, { state: 'installed' }),
    f.row('conflicting', 1603, { conflicting: true }),
    f.row('undated', 1603, { reportedAt: null }),
    f.row('future', 1603, { reportedAt: new Date(f.now() + 300001).toISOString() }),
  ]);
  f.report('app-b', [aged('dormant-only', 20)]);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues().length, 1);
  const issue = f.issues()[0];
  assert.equal(issue.appId, 'app-a');
  assert.equal(issue.deviceCount, 4);
  assert.equal(issue.dormantFailedDevices, 2);
  assert.deepEqual(issue.sampleDevices, [
    'fourteen-days',
    'newest-status',
    'ten-days',
    'three-days',
  ]);
  assert.equal(
    f.health.issue(f.tenant, issue.id).samples.find((row) => row.deviceId === 'newest-status')
      .reportedAt,
    new Date(f.now() - 10 * day).toISOString(),
  );
  assert.equal(f.reporting.detail(f.tenant.id, 'app-a').devices.rows[0].freshness, 'stale');
});
test('the five minute future tolerance counts inclusively and a newer valid failed row represents the device', (t) => {
  const f = fixture(t);
  f.report('app-a', [
    f.row('near-future', 1603, { reportedAt: new Date(f.now() + 300000).toISOString() }),
    f.row('far-future', 1603, { reportedAt: new Date(f.now() + 300001).toISOString() }),
    f.row('dated', 1603, { reportedAt: null }),
    f.row('dated'),
  ]);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].deviceCount, 2);
  assert.deepEqual(f.issues()[0].sampleDevices, ['dated', 'near-future']);
});
test('all failed rows with different classes keep one unknown device and both raw codes', (t) => {
  const f = fixture(t);
  f.report('app-a', [f.row('device-a', 1603), f.row('device-a', 1618)]);
  f.health.evaluate(f.tenant);
  const issue = f.issues()[0];
  assert.equal(issue.class, 'unknown');
  assert.equal(issue.deviceCount, 1);
  assert.equal(issue.classification.explanation, null);
  assert.deepEqual(issue.codes, ['0x00000643', '0x00000652']);
});
test('dormant counts follow their class without changing fingerprints or keeping current samples', (t) => {
  const f = fixture(t);
  const dormant = (id, code = 1603) =>
    f.row(id, code, { reportedAt: new Date(f.now() - 20 * 86400000).toISOString() });
  f.report('app-a', [
    f.row('current'),
    dormant('old-a'),
    dormant('old-b'),
    dormant('old-other', 1618),
  ]);
  f.health.evaluate(f.tenant);
  const initial = f.issues()[0];
  assert.equal(initial.deviceCount, 1);
  assert.equal(initial.dormantFailedDevices, 2);
  assert.deepEqual(initial.sampleDevices, ['current']);
  f.advance();
  f.report('app-a', [dormant('old-a'), dormant('old-b'), dormant('old-a')]);
  f.health.evaluate(f.tenant);
  const held = f.issues()[0];
  assert.equal(held.status, 'open');
  assert.equal(held.deviceCount, 0);
  assert.equal(held.dormantFailedDevices, 2);
  assert.deepEqual(held.sampleDevices, []);
  assert.equal(held.lastSeenAt, initial.lastSeenAt);
  assert.equal(held.fingerprint, initial.fingerprint);
  f.advance(86400000);
  f.report('app-a', [dormant('old-a'), dormant('old-b')]);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'resolved');
  assert.equal(f.issues()[0].dormantFailedDevices, 2);
});
test('dormant codes do not supply the explanation or fingerprint of the active failure', (t) => {
  const f = fixture(t);
  f.store.put('build', { id: 'app-a', tenantId: f.tenant.id, updateResilience: { enabled: true } });
  f.report('app-a', [
    f.row('dormant', 69050, { reportedAt: new Date(f.now() - 20 * 86400000).toISOString() }),
    f.row('current', '0x87D1041C'),
  ]);
  f.health.evaluate(f.tenant);
  const issue = f.issues()[0];
  assert.equal(issue.dormantFailedDevices, 1);
  assert.equal(issue.classification.entryId, 'intune-detection');
  assert.deepEqual(issue.codes, ['0x87D1041C']);
  f.report('app-a', [f.row('current', '0x87D1041C')]);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].dormantFailedDevices, 0);
  assert.equal(f.issues()[0].fingerprint, issue.fingerprint);
});
test('history supplies first seen and counts do not change the fingerprint', (t) => {
  const f = fixture(t);
  const previous = f.report();
  f.store.put('deploymentTelemetryHistory', {
    ...previous,
    id: 'history',
    collectedAt: new Date(f.now() - 3600000).toISOString(),
    devices: {
      complete: true,
      rows: [f.row('device-a', 1603, { reportedAt: new Date(f.now() - 3600000).toISOString() })],
    },
  });
  f.health.evaluate(f.tenant);
  const initial = f.issues()[0];
  assert.equal(initial.firstSeenAt, new Date(f.now() - 3600000).toISOString());
  f.advance();
  f.report('app-a', [f.row('device-a'), f.row('device-b')]);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].fingerprint, initial.fingerprint);
  assert.equal(f.issues()[0].firstSeenAt, initial.firstSeenAt);
  assert.equal(f.issues()[0].deviceCount, 2);
  assert.equal(
    f.store.events(f.tenant.id).filter((e) => e.action === 'updateHealth.issue.raised').length,
    1,
  );
});
test('first seen uses each historical collection and the same fourteen day device window', (t) => {
  const f = fixture(t),
    day = 86400000,
    latest = f.report();
  const mixedAt = new Date(f.now() - 11 * day).toISOString();
  f.store.put('deploymentTelemetryHistory', {
    ...latest,
    id: 'mixed',
    collectedAt: mixedAt,
    devices: {
      complete: true,
      rows: [
        f.row('device-a', 1603, { reportedAt: mixedAt }),
        f.row('device-a', 0, { state: 'installed', reportedAt: mixedAt }),
      ],
    },
  });
  for (const [id, snapshotAge, failureAge, extra] of [
    ['dormant', 30, 20, {}],
    ['future', 29, -6 / 1440, {}],
    ['conflicting', 28, 3, { conflicting: true }],
    ['undated', 27, 3, { reportedAt: null }],
    ['counted', 10, 10, {}],
  ]) {
    const collectedAt = f.now() - snapshotAge * day;
    f.store.put('deploymentTelemetryHistory', {
      ...latest,
      id,
      collectedAt: new Date(collectedAt).toISOString(),
      complete: false,
      users: { complete: false, rows: [], error: { message: 'Independent export failed' } },
      devices: {
        complete: true,
        rows: [
          f.row('device-a', 1603, {
            reportedAt: new Date(collectedAt - failureAge * day).toISOString(),
            ...extra,
          }),
        ],
      },
    });
  }
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].firstSeenAt, new Date(f.now() - 10 * day).toISOString());
});
test('dismissal survives counts and clear reports; changed codes reopen and recovery resolves after the hold', (t) => {
  const f = fixture(t);
  f.report();
  f.health.evaluate(f.tenant);
  const id = f.issues()[0].id;
  f.health.dismiss(f.tenant, id, 'operator');
  f.advance();
  f.report('app-a', [f.row('a'), f.row('b')]);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'dismissed');
  f.advance();
  f.report('app-a', []);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'dismissed');
  f.advance();
  f.report('app-a', [f.row('a', '0x80070643')]);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  f.health.dismiss(f.tenant, id, 'operator');
  f.health.reopen(f.tenant, id, 'operator');
  f.advance();
  f.report('app-a', []);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  f.advance(86400000);
  f.report('app-a', []);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'resolved');
  assert.throws(() => f.health.reopen(f.tenant, id, 'operator'), { status: 409 });
  f.advance();
  f.report();
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  const actions = f.store.events(f.tenant.id).map((e) => e.action);
  for (const suffix of ['raised', 'dismissed', 'reopened', 'resolved'])
    assert.ok(actions.includes('updateHealth.issue.' + suffix));
  assert.equal(
    f.store.events(f.tenant.id).find((event) => event.action === 'updateHealth.issue.resolved')
      .detail.reason,
    'recovered',
  );
});
test('a superseded version resolves after the hold even while the current version fails in the same class', (t) => {
  const f = fixture(t);
  f.report('app-a', [f.row('d1')]);
  f.health.evaluate(f.tenant);
  const old = f.issues()[0];
  f.advance(25 * 3600000);
  f.report('app-a', [f.row('d2')], { requiredVersion: '2.1' });
  f.health.evaluate(f.tenant);
  const actual = f
    .issues()
    .map((issue) => [issue.version, issue.status, issue.deviceCount])
    .sort();
  const expected = [
    ['2.0', 'resolved', 0],
    ['2.1', 'open', 1],
  ];
  assert.deepEqual(actual, expected);
  const superseded = f.issues().find((issue) => issue.version === '2.0');
  assert.equal(superseded.lastSeenAt, old.lastSeenAt);
  assert.equal(superseded.fingerprint, old.fingerprint);
  assert.equal(superseded.dormantFailedDevices, 0);
  assert.deepEqual(superseded.sampleDevices, []);
  assert.equal(superseded.resolvedAt, new Date(f.now()).toISOString());
  assert.deepEqual(
    f.store.events(f.tenant.id).find((event) => event.action === 'updateHealth.issue.resolved')
      .detail,
    {
      issueId: old.id,
      class: 'installer',
      version: '2.0',
      reason: 'recovered',
    },
  );
});
test('a version change without new failures clears old samples but waits the full hold before resolution', (t) => {
  const f = fixture(t);
  f.report('app-a', [
    f.row('current'),
    f.row('dormant', 1603, { reportedAt: new Date(f.now() - 20 * 86400000).toISOString() }),
  ]);
  f.health.evaluate(f.tenant);
  const old = f.issues()[0];
  assert.equal(old.dormantFailedDevices, 1);
  f.advance(86400000 - 1);
  f.report('app-a', [], { requiredVersion: '2.1' });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues().length, 1);
  assert.equal(f.issues()[0].status, 'open');
  assert.equal(f.issues()[0].deviceCount, 0);
  assert.equal(f.issues()[0].dormantFailedDevices, 0);
  assert.deepEqual(f.issues()[0].sampleDevices, []);
  assert.equal(f.issues()[0].lastSeenAt, old.lastSeenAt);
  assert.equal(
    f.store.events(f.tenant.id).filter((event) => event.action === 'updateHealth.issue.resolved')
      .length,
    0,
  );
  f.advance(1);
  f.report('app-a', [], { requiredVersion: '2.1' });
  f.health.evaluate(f.tenant);
  assert.deepEqual(
    f.issues().map((issue) => [issue.version, issue.status, issue.deviceCount]),
    [['2.0', 'resolved', 0]],
  );
  assert.equal(f.store.events(f.tenant.id)[0].detail.reason, 'recovered');
});
test('a dismissed superseded issue stays dismissed until retention purges it', (t) => {
  const f = fixture(t);
  f.report();
  f.health.evaluate(f.tenant);
  const old = f.issues()[0];
  f.health.dismiss(f.tenant, old.id, 'operator');
  f.advance(25 * 3600000);
  f.report('app-a', [f.row('new')], { requiredVersion: '2.1' });
  f.health.evaluate(f.tenant);
  assert.deepEqual(
    f
      .issues()
      .map((issue) => [issue.version, issue.status, issue.deviceCount])
      .sort(),
    [
      ['2.0', 'dismissed', 0],
      ['2.1', 'open', 1],
    ],
  );
  assert.equal(
    f.store.events(f.tenant.id).filter((event) => event.action === 'updateHealth.issue.resolved')
      .length,
    0,
  );
  f.advance(91 * 86400000);
  f.health.retain(f.tenant);
  assert.deepEqual(
    f.issues().map((issue) => [issue.version, issue.status]),
    [['2.1', 'open']],
  );
});
test('a superseded version is not resolved or cleared by an unusable device collection', (t) => {
  const f = fixture(t);
  f.report();
  f.health.evaluate(f.tenant);
  const old = f.issues()[0];
  f.advance(25 * 3600000);
  f.report('app-a', [], { requiredVersion: '2.1', devices: { complete: false, rows: [] } });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  assert.equal(f.issues()[0].deviceCount, 1);
  assert.equal(f.issues()[0].lastSeenAt, old.lastSeenAt);
  assert.equal(f.issues()[0].evidenceStale, true);
});
test('an unpublished orphan resolves only after the hold, stops attention, resets observation and notifies on republishing', (t) => {
  const f = fixture(t),
    notifications = observingNotifications(f),
    attention = new Attention(f.store, { now: f.now });
  const report = f.report();
  const publication = f.store.get('publication', 'app-a');
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  const issue = f.issues()[0];
  const observation = f.store.all('notificationObservation', f.tenant.id).find((row) => row.value);
  assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 1);
  assert.equal(
    attention.forTenant(f.tenant.id).filter((item) => item.kind === 'updateHealth').length,
    1,
  );
  f.store.put('publication', { ...publication, deletedAt: new Date(f.now()).toISOString() });
  f.store.remove('deploymentTelemetry', report.id);
  f.advance(86400000 - 1);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  assert.equal(
    f.store.events(f.tenant.id).filter((event) => event.action === 'updateHealth.issue.resolved')
      .length,
    0,
  );
  f.advance(1);
  f.health.evaluate(f.tenant);
  const resolved = f.issues()[0];
  assert.equal(resolved.status, 'resolved');
  for (const field of ['resolvedAt', 'statusChangedAt', 'lastEvaluatedAt'])
    assert.equal(resolved[field], new Date(f.now()).toISOString());
  assert.equal(resolved.lastSeenAt, issue.lastSeenAt);
  assert.equal(resolved.evidenceAt, issue.evidenceAt);
  assert.equal(resolved.fingerprint, issue.fingerprint);
  assert.deepEqual(f.store.events(f.tenant.id)[0].detail, {
    issueId: issue.id,
    class: 'installer',
    version: '2.0',
    reason: 'unpublished',
  });
  assert.equal(
    attention.forTenant(f.tenant.id).some((item) => item.kind === 'updateHealth'),
    false,
  );
  notifications.observe(f.tenant);
  assert.equal(f.store.get('notificationObservation', observation.id).value, '');
  f.health.evaluate(f.tenant);
  assert.equal(
    f.store.events(f.tenant.id).filter((event) => event.action === 'updateHealth.issue.resolved')
      .length,
    1,
  );
  f.store.put('publication', publication);
  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  assert.equal(f.issues()[0].id, issue.id);
  assert.equal(f.issues()[0].status, 'open');
  assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 2);
  assert.equal(
    attention.forTenant(f.tenant.id).filter((item) => item.kind === 'updateHealth').length,
    1,
  );
});
test('a replaced unassigned app resolves after the hold and assigned recurrence starts a new incident', (t) => {
  const f = fixture(t);
  f.report('app-a', [f.row('bad', '0x87D1041C')], {
    assignments: {
      rows: [
        {
          intent: 'required',
          target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
        },
      ],
      complete: true,
    },
  });
  f.health.evaluate(f.tenant);
  const issue = f.issues()[0];
  f.advance(1);
  f.store.put('publication', {
    id: 'new-publication',
    tenantId: f.tenant.id,
    appId: 'new-app',
    recipeId: issue.recipeId,
    version: '2.1',
    createdAt: new Date(f.now()).toISOString(),
  });
  f.advance(86400000 - 2);
  const inventory = f.store.put('inventory', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    startedAt: new Date(f.now() - 1000).toISOString(),
    checkedAt: new Date(f.now()).toISOString(),
    complete: true,
    apps: [
      { id: 'app-a', assignmentKnown: true, assigned: false },
      { id: 'new-app', assignmentKnown: true, assigned: true },
    ],
  });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  const attention = new Attention(f.store, { now: f.now });
  assert.equal(
    attention.forTenant(f.tenant.id).some((item) => item.id === 'update-health:' + issue.id),
    false,
  );
  f.advance(1);
  f.health.evaluate(f.tenant);
  const resolved = f.issues()[0];
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolutionReason, 'replaced');
  assert.equal(resolved.evidenceAt, issue.evidenceAt);
  assert.equal(resolved.lastSeenAt, issue.lastSeenAt);
  assert.deepEqual(
    f.store
      .events(f.tenant.id)
      .filter((event) => event.action === 'updateHealth.issue.resolved')
      .map((event) => event.detail),
    [{ issueId: issue.id, class: issue.class, version: issue.version, reason: 'replaced' }],
  );
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'resolved');
  f.advance(60000);
  f.store.put('inventory', {
    ...inventory,
    startedAt: new Date(f.now() - 1000).toISOString(),
    checkedAt: new Date(f.now()).toISOString(),
    apps: [{ id: 'app-a', assignmentKnown: true, assigned: true }, inventory.apps[1]],
  });
  f.report('app-a', [f.row('bad', '0x87D1041C')], {
    assignments: {
      rows: [
        {
          intent: 'required',
          target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
        },
      ],
      complete: true,
    },
  });
  f.health.evaluate(f.tenant);
  const reopened = f.issues()[0];
  assert.equal(reopened.id, issue.id);
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.resolutionReason, undefined);
  assert.notEqual(reopened.incidentId, issue.incidentId);
  assert.equal(reopened.firstSeenAt, new Date(f.now()).toISOString());
});

test('an older app resolves as not assigned when the newest app is also confirmed unassigned', (t) => {
  const f = fixture(t);
  f.report();
  f.health.evaluate(f.tenant);
  const issue = f.issues()[0];
  f.advance(86400000);
  f.store.put('publication', {
    id: 'new-publication',
    tenantId: f.tenant.id,
    appId: 'new-app',
    recipeId: issue.recipeId,
    createdAt: new Date(f.now()).toISOString(),
  });
  f.store.put('inventory', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    checkedAt: new Date(f.now()).toISOString(),
    complete: true,
    apps: ['app-a', 'new-app'].map((id) => ({ id, assignmentKnown: true, assigned: false })),
  });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'resolved');
  assert.equal(f.issues()[0].resolutionReason, 'not-assigned');
  assert.equal(
    f.store.events(f.tenant.id).find((event) => event.action === 'updateHealth.issue.resolved')
      .detail.reason,
    'not-assigned',
  );
});

test('a changed fingerprint after reassignment uses only history collected after replacement', (t) => {
  const f = fixture(t);
  const previous = f.report();
  f.store.put('deploymentTelemetryHistory', { ...previous, id: 'before-replacement' });
  f.health.evaluate(f.tenant);
  const original = f.issues()[0];
  f.advance(86400000);
  f.store.put('publication', {
    id: 'new-publication',
    tenantId: f.tenant.id,
    appId: 'new-app',
    recipeId: original.recipeId,
    createdAt: new Date(f.now()).toISOString(),
  });
  f.store.put('inventory', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    checkedAt: new Date(f.now()).toISOString(),
    complete: true,
    apps: [
      { id: 'app-a', assignmentKnown: true, assigned: false },
      { id: 'new-app', assignmentKnown: true, assigned: true },
    ],
  });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].resolutionReason, 'replaced');
  f.advance(60000);
  const resumed = f.report('app-a', [f.row('device-a', '0x80070643')], {
    assignments: {
      rows: [
        {
          intent: 'required',
          target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
        },
      ],
      complete: true,
    },
  });
  f.health.evaluate(f.tenant);
  assert.notEqual(f.issues()[0].fingerprint, original.fingerprint);
  assert.equal(f.issues()[0].firstSeenAt, resumed.collectedAt);
  f.store.put('deploymentTelemetryHistory', { ...resumed, id: 'after-replacement' });
  f.advance(60000);
  f.report('app-a', [f.row('device-a')], {
    assignments: {
      rows: [
        {
          intent: 'required',
          target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
        },
      ],
      complete: true,
    },
  });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].fingerprint, original.fingerprint);
  assert.equal(f.issues()[0].firstSeenAt, resumed.collectedAt);
});

test('stale failures with unknown assignments stay open and Overview links to fresh collection', (t) => {
  const f = fixture(t);
  f.report('app-a', [f.row('bad', '0x87D1041C')]);
  f.health.evaluate(f.tenant);
  const issue = f.issues()[0];
  f.advance(10 * 86400000);
  f.store.put('publication', {
    id: 'new-publication',
    tenantId: f.tenant.id,
    appId: 'new-app',
    recipeId: issue.recipeId,
    version: '2.1',
    createdAt: new Date(f.now()).toISOString(),
  });
  const statusAutomation = new StatusAutomation(f.store, {
    now: f.now,
    deviceReporting: f.reporting,
  });
  statusAutomation.reconcile(f.tenant);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  assert.equal(f.issues()[0].evidenceStale, true);
  const attention = new Attention(f.store, { now: f.now, statusAutomation });
  const items = attention.forTenant(f.tenant.id);
  const stale = items.find((item) => item.id === 'update-health:' + issue.id);
  assert.equal(stale.severity, 'warning');
  assert.match(stale.title, /fresh report/i);
  assert.match(stale.detail, /last report is 10 days old/i);
  assert.match(stale.detail, /collection is scheduled/i);
  assert.equal(stale.since, issue.evidenceAt);
  assert.deepEqual(stale.action, {
    type: 'device-report',
    id: 'app-a',
    label: 'Open device report',
  });
  assert.ok(items.some((item) => item.id === 'failures:app-a'));
  f.report('app-a', [f.row('bad', '0x87D1041C')], {
    assignments: {
      rows: [
        {
          intent: 'required',
          target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
        },
      ],
      complete: true,
    },
  });
  f.health.evaluate(f.tenant);
  const fresh = attention.forTenant(f.tenant.id).find((item) => item.id === stale.id);
  assert.equal(fresh.severity, 'critical');
  assert.equal(fresh.title, 'Updates failing on 1 device');
});

test('an unobserved stale issue alerts on fresh evidence and the queued alert survives a later evidence gap', async (t) => {
  const f = fixture(t);
  const notifications = observingNotifications(f);
  let sent = 0;
  notifications.post = async () => {
    sent++;
  };
  f.report();
  f.health.evaluate(f.tenant);
  f.advance(86400000);
  notifications.observe(f.tenant);
  assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 0);

  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 1);
  f.advance(25 * 3600000);
  f.report('app-a', [], { devices: { rows: [], complete: false } });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].evidenceStale, true);
  await notifications.tick();
  assert.equal(sent, 1);
  assert.equal(f.store.all('notificationOutbox', f.tenant.id)[0].status, 'accepted');

  f.report();
  f.health.evaluate(f.tenant);
  await notifications.tick();
  assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 1);
  assert.equal(sent, 1);
});

test('a digest held by quiet hours delivers an open issue exactly once after its evidence ages', async (t) => {
  const f = fixture(t);
  const notifications = observingNotifications(f);
  const sent = [];
  notifications.post = async (_url, payload, _id, { beforeWrite }) => {
    beforeWrite();
    sent.push(payload);
  };
  notifications.save(
    f.tenant.id,
    {
      ...notifications.config(f.tenant.id),
      timezone: 'UTC',
      criticalOverride: false,
      digest: { enabled: true, time: '16:00' },
      quietHours: { enabled: true, start: '15:00', end: '14:00' },
    },
    'admin',
  );
  f.report();
  f.health.evaluate(f.tenant);
  await notifications.tick();
  f.advance(4 * 3600000);
  await notifications.tick();
  assert.equal(f.store.all('notificationOutbox', f.tenant.id)[0].status, 'pending');
  assert.equal(sent.length, 0);
  f.advance(22 * 3600000);
  await notifications.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].type, 'digest');
  assert.match(sent[0].text, /Update health alerts: 1/);
  f.report();
  f.health.evaluate(f.tenant);
  await notifications.tick();
  assert.equal(sent.length, 1);
  assert.equal(
    f.store.all('notificationEvent', f.tenant.id).filter((e) => e.type === 'update-health.issue')
      .length,
    1,
  );
});

test('a queued alert is discarded when a different incident opens at the same clock time', async (t) => {
  const f = fixture(t);
  const notifications = observingNotifications(f);
  const delivered = [];
  notifications.post = async (_url, _payload, id, { beforeWrite }) => {
    beforeWrite();
    delivered.push(id);
  };
  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  const first = f.store.all('notificationEvent', f.tenant.id)[0];
  f.report('app-a', [f.row('device-a', '0x80070643')]);
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  const second = f.store
    .all('notificationEvent', f.tenant.id)
    .find((event) => event.id !== first.id);
  assert.equal(second.occurredAt, first.occurredAt);
  await notifications.tick();
  assert.deepEqual(delivered, [second.id]);
});

for (const [newAssigned, disposition] of [
  [true, 'replaced'],
  [false, 'not assigned'],
]) {
  test(`an alert is cancelled during the hold when the app is ${disposition}`, async (t) => {
    const f = fixture(t);
    const notifications = observingNotifications(f);
    const delivered = [];
    notifications.post = async (_url, _payload, id, { beforeWrite }) => {
      beforeWrite();
      delivered.push(id);
    };
    f.report('app-a', [f.row('device-a')], {
      assignments: {
        rows: [
          {
            intent: 'required',
            target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
          },
        ],
        complete: true,
      },
    });
    f.health.evaluate(f.tenant);
    notifications.observe(f.tenant);
    const issue = f.issues()[0];
    assert.equal(f.store.all('notificationOutbox', f.tenant.id)[0].status, 'pending');
    f.advance(3600000);
    f.store.put('publication', {
      id: 'new-publication',
      tenantId: f.tenant.id,
      appId: 'new-app',
      recipeId: issue.recipeId,
      createdAt: new Date(f.now()).toISOString(),
    });
    f.store.put('inventory', {
      id: f.tenant.id,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      startedAt: new Date(f.now() - 1000).toISOString(),
      checkedAt: new Date(f.now()).toISOString(),
      complete: true,
      apps: [
        { id: 'app-a', assignmentKnown: true, assigned: false },
        { id: 'new-app', assignmentKnown: true, assigned: newAssigned },
      ],
    });
    f.health.evaluate(f.tenant);
    assert.equal(f.issues()[0].status, 'open');
    assert.equal(f.issues()[0].evidenceStale, true);
    await notifications.tick();
    assert.deepEqual(delivered, []);
    assert.equal(f.store.all('notificationOutbox', f.tenant.id)[0].status, 'cancelled');
  });
}

test('a failed health alert retries after backoff and is accepted exactly once', async (t) => {
  const f = fixture(t);
  const notifications = observingNotifications(f);
  const attempted = [],
    accepted = [];
  notifications.post = async (_url, _payload, id, { beforeWrite }) => {
    beforeWrite();
    attempted.push(id);
    if (attempted.length === 1) throw Error('Fixture transport timeout before acceptance');
    accepted.push(id);
  };
  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  const [event] = f.store.all('notificationEvent', f.tenant.id);
  f.advance(86400000 - 1000);
  await notifications.tick();
  const outbox = () => f.store.all('notificationOutbox', f.tenant.id)[0];
  assert.equal(outbox().status, 'pending');
  assert.equal(outbox().attempts, 1);
  assert.equal(outbox().nextAttemptAt, f.now() + 30000);
  f.advance(29999);
  await notifications.tick();
  assert.deepEqual(attempted, [event.id]);
  f.advance(1);
  await notifications.tick();
  f.report();
  f.health.evaluate(f.tenant);
  await notifications.tick();
  assert.deepEqual(attempted, [event.id, event.id]);
  assert.deepEqual(accepted, [event.id]);
  assert.equal(outbox().status, 'accepted');
});

test('an open issue delivers a queued legacy event once without a stored event incident ID', async (t) => {
  const f = fixture(t);
  const notifications = observingNotifications(f);
  const delivered = [];
  notifications.post = async (_url, _payload, id, { beforeWrite }) => {
    beforeWrite();
    delivered.push(id);
  };
  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  const [{ issueIncidentId, ...legacyEvent }] = f.store.all('notificationEvent', f.tenant.id);
  assert.ok(issueIncidentId);
  f.store.put('notificationEvent', legacyEvent);
  f.advance(86400000);
  await notifications.tick();
  f.report();
  f.health.evaluate(f.tenant);
  await notifications.tick();
  assert.deepEqual(delivered, [legacyEvent.id]);
  assert.equal(f.store.all('notificationOutbox', f.tenant.id).length, 1);
});

test('a queued failure alert is cancelled when the issue recovers before delivery', async (t) => {
  const f = fixture(t);
  const notifications = observingNotifications(f);
  const delivered = [];
  notifications.post = async (_url, _payload, id, { beforeWrite }) => {
    beforeWrite();
    delivered.push(id);
  };
  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  assert.equal(f.store.all('notificationOutbox', f.tenant.id)[0].status, 'pending');
  f.advance(86400000);
  f.report('app-a', [f.row('device-a', 0, { state: 'installed' })]);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'resolved');
  assert.equal(f.issues()[0].resolutionReason, 'recovered');
  await notifications.tick();
  assert.deepEqual(delivered, []);
  assert.equal(f.store.all('notificationOutbox', f.tenant.id)[0].status, 'cancelled');
});

test('a queued email digest omits a replaced issue and still sends the other events', async (t) => {
  const f = fixture(t);
  const mail = [];
  const notifications = new Notifications(
    f.store,
    {
      request: async (_tenant, _path, _method, body, { beforeWrite }) => {
        beforeWrite();
        mail.push(body.message.body.content);
      },
    },
    Buffer.alloc(32),
    { now: f.now },
  );
  notifications.save(
    f.tenant.id,
    {
      ...notifications.config(f.tenant.id),
      enabled: true,
      timezone: 'UTC',
      criticalOverride: false,
      digest: { enabled: true, time: '09:00' },
      destinations: [
        {
          id: 'email',
          name: 'Email',
          type: 'email',
          enabled: true,
          sender: 'sender@example.com',
          recipients: ['recipient@example.com'],
        },
      ],
    },
    'admin',
  );
  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  notifications.emit(f.tenant.id, 'publication.succeeded', 'other');
  notifications.digest(f.tenant.id);
  assert.equal(
    f.store.all('notificationEvent', f.tenant.id).find((e) => e.type === 'digest').count,
    2,
  );

  f.advance(86400000);
  const issue = f.issues()[0];
  f.store.put('publication', {
    id: 'new-publication',
    tenantId: f.tenant.id,
    appId: 'new-app',
    recipeId: issue.recipeId,
    createdAt: new Date(f.now()).toISOString(),
  });
  f.store.put('inventory', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    checkedAt: new Date(f.now()).toISOString(),
    complete: true,
    apps: [
      { id: 'app-a', assignmentKnown: true, assigned: false },
      { id: 'new-app', assignmentKnown: true, assigned: true },
    ],
  });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].resolutionReason, 'replaced');
  await notifications.tick();
  assert.equal(mail.length, 1);
  assert.match(mail[0], /1 events in this digest/);
  assert.doesNotMatch(mail[0], /Update health alerts/);
});
test('unpublished cleanup touches only current-directory open issues without a live publication', (t) => {
  const f = fixture(t);
  const report = f.report();
  f.health.evaluate(f.tenant);
  const issue = f.issues()[0];
  f.store.remove('publication', 'app-a');
  f.store.remove('deploymentTelemetry', report.id);
  const otherDirectory = f.store.put('updateHealthIssue', {
    ...issue,
    id: 'other-directory',
    directoryId: '22222222-2222-4222-8222-222222222222',
  });
  const otherTenant = f.store.put('updateHealthIssue', {
    ...issue,
    id: 'other-customer',
    tenantId: 'customer-b',
  });
  const dismissed = f.store.put('updateHealthIssue', {
    ...issue,
    id: 'dismissed-orphan',
    status: 'dismissed',
  });
  const live = f.store.put('updateHealthIssue', {
    ...issue,
    id: 'published-without-telemetry',
    appId: 'live-app',
  });
  f.store.put('publication', {
    id: 'live',
    tenantId: f.tenant.id,
    recipeId: issue.recipeId,
    appId: live.appId,
    directoryId: f.tenant.directoryId,
  });
  f.advance(25 * 3600000);
  f.health.evaluate(f.tenant);
  assert.equal(f.store.get('updateHealthIssue', issue.id).status, 'resolved');
  for (const original of [otherDirectory, otherTenant, dismissed, live])
    assert.deepEqual(f.store.get('updateHealthIssue', original.id), original);
  assert.deepEqual(
    f.store
      .events(f.tenant.id)
      .filter((event) => event.action === 'updateHealth.issue.resolved')
      .map((event) => event.detail.issueId),
    [issue.id],
  );
  f.advance(91 * 86400000);
  f.health.retain(f.tenant);
  assert.equal(f.store.get('updateHealthIssue', dismissed.id), null);
  assert.equal(f.store.get('updateHealthIssue', live.id).status, 'open');
});
for (const [condition, extra, resolves] of [
  ['deleted', { deletedAt: '2026-10-01T12:00:00Z' }, true],
  ['no recipe', { recipeId: null }, true],
  ['no app id', { appId: null }, true],
  ['another directory', { directoryId: '22222222-2222-4222-8222-222222222222' }, true],
  ['unbound', { directoryId: null }, false],
  ['current directory', { directoryId: '11111111-1111-4111-8111-111111111111' }, false],
])
  test(`orphan cleanup uses the same live-publication filter: ${condition}`, (t) => {
    const f = fixture(t);
    const report = f.report();
    f.health.evaluate(f.tenant);
    const issue = f.store.get('updateHealthIssue', f.issues()[0].id);
    f.store.put('publication', { ...f.store.get('publication', 'app-a'), ...extra });
    f.store.remove('deploymentTelemetry', report.id);
    f.advance(25 * 3600000);
    f.health.evaluate(f.tenant);
    if (resolves) {
      assert.equal(f.issues()[0].status, 'resolved');
      assert.equal(f.store.events(f.tenant.id)[0].detail.reason, 'unpublished');
    } else assert.deepEqual(f.store.get('updateHealthIssue', issue.id), issue);
  });
for (const condition of [
  'devices-incomplete',
  'stale',
  'unavailable',
  'device-error',
  'undated',
  'future',
])
  test(`${condition} collections neither open nor resolve issues`, (t) => {
    const f = fixture(t);
    f.report();
    f.health.evaluate(f.tenant);
    const id = f.issues()[0].id;
    const original = f.store.get('updateHealthIssue', id);
    f.advance(86400000);
    const extra =
      condition === 'devices-incomplete'
        ? { devices: { complete: false, rows: [] } }
        : condition === 'unavailable'
          ? { appStatus: 'unavailable', appError: { message: 'failed' } }
          : condition === 'device-error'
            ? {
                devices: {
                  complete: true,
                  rows: [],
                  error: { message: 'Intune report export collection timeout' },
                },
              }
            : {
                collectedAt:
                  condition === 'undated'
                    ? null
                    : new Date(
                        f.now() + (condition === 'future' ? 300001 : -25 * 3600000),
                      ).toISOString(),
              };
    f.report('app-a', [], extra);
    const newRow = f.row('new', 1603, {
      reportedAt: extra.collectedAt || new Date(f.now()).toISOString(),
    });
    f.report('app-b', [newRow], {
      ...extra,
      ...(extra.devices ? { devices: { ...extra.devices, rows: [newRow] } } : {}),
    });
    f.health.evaluate(f.tenant);
    assert.equal(f.issues().length, 1);
    assert.equal(f.issues()[0].id, id);
    assert.equal(f.issues()[0].status, 'open');
    assert.equal(f.issues()[0].evidenceStale, true);
    const { updatedAt: oldUpdatedAt, ...before } = original;
    const { updatedAt: newUpdatedAt, ...after } = f.store.get('updateHealthIssue', id);
    assert.deepEqual(after, {
      ...before,
      evidenceStale: true,
      lastEvaluatedAt: new Date(f.now()).toISOString(),
    });
  });
for (const condition of ['user failed', 'user timed out', 'assignments failed', 'overall partial'])
  test(`${condition} does not prevent a complete device export opening or resolving issues`, (t) => {
    const f = fixture(t);
    f.report();
    f.health.evaluate(f.tenant);
    f.advance(86400000);
    const extra = { complete: false };
    if (condition.startsWith('user'))
      extra.users = {
        complete: false,
        rows: [],
        error: {
          message:
            condition === 'user timed out'
              ? 'Intune report export collection timeout'
              : 'Independent user export failed',
        },
      };
    if (condition === 'assignments failed')
      extra.assignments = {
        complete: false,
        rows: [],
        error: { message: 'Assignments unavailable' },
      };
    f.report('app-a', [], extra);
    f.report('app-b', [f.row('new')], extra);
    if (condition === 'user timed out')
      assert.equal(f.reporting.detail(f.tenant.id, 'app-b').collectionTimedOut, true);
    f.health.evaluate(f.tenant);
    assert.equal(f.issues().length, 2);
    assert.equal(f.issues().find((issue) => issue.appId === 'app-a').status, 'resolved');
    assert.equal(f.issues().find((issue) => issue.appId === 'app-b').status, 'open');
    assert.equal(f.issues().find((issue) => issue.appId === 'app-b').deviceCount, 1);
    assert.ok(f.issues().every((issue) => issue.evidenceStale === false));
  });
test('resolution holds for exactly twenty-four hours and unrelated offline or uncertain rows do not block it', (t) => {
  const f = fixture(t);
  f.report();
  f.health.evaluate(f.tenant);
  const initial = f.issues()[0];
  const clear = () =>
    f.report('app-a', [
      f.row('device-a', 0, { state: 'pendingInstall' }),
      f.row('offline', 0, {
        state: 'installed',
        reportedAt: new Date(f.now() - 20 * 86400000).toISOString(),
      }),
      f.row('undated', 0, { state: 'unknown', reportedAt: null }),
      f.row('conflicting', 1603, { conflicting: true }),
      f.row('mixed', 1603),
      f.row('mixed', 0, { state: 'installed' }),
    ]);
  f.advance(86400000 - 1);
  clear();
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  assert.equal(f.issues()[0].deviceCount, 0);
  assert.equal(f.issues()[0].lastSeenAt, initial.lastSeenAt);
  assert.equal(f.issues()[0].evidenceStale, false);
  f.advance(1);
  clear();
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].status, 'resolved');
  assert.equal(f.issues()[0].lastSeenAt, initial.lastSeenAt);
  assert.equal(f.issues()[0].evidenceAt, new Date(f.now()).toISOString());
  f.health.evaluate(f.tenant);
  assert.equal(
    f.store.events(f.tenant.id).filter((event) => event.action === 'updateHealth.issue.resolved')
      .length,
    1,
  );
  assert.equal(
    f.store.events(f.tenant.id).find((event) => event.action === 'updateHealth.issue.resolved')
      .detail.reason,
    'recovered',
  );
});
test('factory codes require an explicit published build declaration', (t) => {
  const f = fixture(t);
  f.report('app-a', [f.row('a', 69050)]);
  f.health.evaluate(f.tenant);
  assert.equal(f.issues()[0].class, 'unknown');
  f.store.put('build', { id: 'app-a', tenantId: f.tenant.id, updateResilience: { enabled: true } });
  f.health.evaluate(f.tenant);
  assert.equal(f.issues().find((i) => i.status === 'open').class, 'detection');
});
test('attention severity uses the reporting population and disappears with directory change', (t) => {
  const f = fixture(t);
  f.report('app-a', [f.row('bad', '0x87D1041C'), f.row('good', 0, { state: 'installed' })]);
  f.health.evaluate(f.tenant);
  const attention = new Attention(f.store, { now: f.now });
  const item = attention.forTenant(f.tenant.id).find((i) => i.kind === 'updateHealth');
  assert.equal(item.severity, 'critical');
  assert.equal(item.title, 'Updates failing on 1 device');
  assert.equal(item.action.page, 'update-health');
  f.report('app-a', [
    f.row('bad', '0x87D1041C'),
    ...['a', 'b', 'c'].map((id) => f.row(id, 0, { state: 'installed' })),
  ]);
  f.health.evaluate(f.tenant);
  assert.equal(
    attention.forTenant(f.tenant.id).find((i) => i.kind === 'updateHealth').severity,
    'warning',
  );
  f.store.put('tenant', { ...f.tenant, directoryId: '22222222-2222-4222-8222-222222222222' });
  assert.deepEqual(f.issues(), []);
  assert.throws(
    () => f.health.dismiss(f.tenant, item.id.replace('update-health:', ''), 'operator'),
    { status: 404 },
  );
  assert.equal(
    attention.forTenant(f.tenant.id).some((i) => i.kind === 'updateHealth'),
    false,
  );
});
for (const version of ['24.8.0 Build 4', '1.2.3+4', 'x'.repeat(200)])
  test(`version ${version.length > 64 ? 'longer than 64 characters' : version} keeps its display value and a notification-safe issue reference`, (t) => {
    const f = fixture(t),
      notifications = observingNotifications(f);
    f.report('app-a', [f.row('device-a')], { requiredVersion: version });
    f.health.evaluate(f.tenant);
    const issue = f.issues()[0];
    const expectedToken =
      version.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 56) +
      '~' +
      createHash('sha256').update(version).digest('hex').slice(0, 8);
    assert.equal(issue.id, `${f.tenant.id}:app-a:installer:${expectedToken}`);
    assert.equal(issue.version, version);
    assert.match(issue.id, /^[A-Za-z0-9:._~-]{1,200}$/);
    assert.ok(expectedToken.length <= 65);
    notifications.observe(f.tenant);
    const event = f.store.all('notificationEvent', f.tenant.id)[0];
    assert.equal(event.resourceId, issue.id);
    const context = notificationEmailContext(f.store, f.tenant, event);
    assert.deepEqual(
      context.facts.find(([label]) => label === 'Application'),
      ['Application', 'Example application app-a'],
    );
    assert.deepEqual(
      context.facts.find(([label]) => label === 'Failure class'),
      ['Failure class', 'Fatal installer error'],
    );
    assert.deepEqual(
      context.facts.find(([label]) => label === 'Reporting devices failing'),
      ['Reporting devices failing', '1'],
    );
    assert.deepEqual(
      context.facts.find(([label]) => label === 'Version'),
      ['Version', version],
    );
    assert.match(renderNotificationEmail(event, context).text, /intune-reported/);
  });
test('different versions that sanitize to the same token get different issue ids and plain versions retain their ids', (t) => {
  const f = fixture(t);
  for (const version of ['1.2+3', '1.2 3', '2.0', 'x'.repeat(64)]) {
    f.report('app-a', [f.row('device-a')], { requiredVersion: version });
    f.health.evaluate(f.tenant);
  }
  const ids = new Map(f.issues().map((issue) => [issue.version, issue.id]));
  assert.equal(ids.size, 4);
  assert.notEqual(ids.get('1.2+3'), ids.get('1.2 3'));
  assert.match(ids.get('1.2+3'), /:1\.2_3~[a-f0-9]{8}$/);
  assert.match(ids.get('1.2 3'), /:1\.2_3~[a-f0-9]{8}$/);
  assert.equal(ids.get('2.0'), `${f.tenant.id}:app-a:installer:2.0`);
  assert.equal(ids.get('x'.repeat(64)), `${f.tenant.id}:app-a:installer:${'x'.repeat(64)}`);
});
for (const status of ['open', 'dismissed'])
  test(`rekeying an older raw-version issue preserves ${status} state and its observed fingerprint`, (t) => {
    const f = fixture(t),
      notifications = observingNotifications(f);
    const version = '24.8.0 Build 4';
    f.report('app-a', [f.row('device-a')], { requiredVersion: version });
    f.health.evaluate(f.tenant);
    const issue = f.issues()[0];
    const legacyId = `${f.tenant.id}:app-a:installer:${version}`;
    f.store.remove('updateHealthIssue', issue.id);
    f.store.put('updateHealthIssue', { ...issue, id: legacyId });
    notifications.observe(f.tenant);
    if (status === 'dismissed') f.health.dismiss(f.tenant, legacyId, 'operator');
    const original = f.store.get('updateHealthIssue', legacyId);
    const raisedBefore = f.store
      .events(f.tenant.id)
      .filter((event) => event.action === 'updateHealth.issue.raised').length;
    f.health.evaluate(f.tenant);
    notifications.observe(f.tenant);
    const migrated = f.issues()[0];
    assert.equal(f.issues().length, 1);
    assert.equal(migrated.id, issue.id);
    assert.equal(migrated.previousId, legacyId);
    assert.equal(migrated.status, status);
    assert.equal(migrated.fingerprint, original.fingerprint);
    assert.equal(migrated.firstSeenAt, original.firstSeenAt);
    assert.equal(migrated.dismissedAt, original.dismissedAt);
    assert.equal(f.store.get('updateHealthIssue', legacyId), null);
    assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 1);
    assert.equal(
      f.store.events(f.tenant.id).filter((event) => event.action === 'updateHealth.issue.raised')
        .length,
      raisedBefore,
    );
    assert.deepEqual(f.store.events(f.tenant.id)[0].detail, {
      previousIssueId: legacyId,
      issueId: issue.id,
      class: 'installer',
      version,
    });
    f.report('app-a', [f.row('device-a', '0x80070643')], { requiredVersion: version });
    f.health.evaluate(f.tenant);
    notifications.observe(f.tenant);
    assert.equal(f.issues()[0].status, 'open');
    assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 2);
    assert.ok(
      f.store.all('notificationEvent', f.tenant.id).some((event) => event.resourceId === issue.id),
    );
  });
test('issue notifications observe fingerprints, preserve saved selections and render safe email', (t) => {
  const f = fixture(t);
  const notifications = new Notifications(f.store, {}, Buffer.alloc(32), { now: f.now });
  assert.ok(notifications.config(f.tenant.id).events.includes('update-health.issue'));
  const config = {
    ...notifications.config(f.tenant.id),
    enabled: true,
    destinations: [
      {
        id: 'sink',
        name: 'Fixture sink',
        type: 'webhook',
        url: 'https://example.com/events',
        enabled: true,
      },
    ],
  };
  notifications.save(f.tenant.id, { ...config, events: notificationEvents.slice(0, 7) }, 'admin');
  assert.equal(notifications.config(f.tenant.id).events.length, 7);
  notifications.save(f.tenant.id, config, 'admin');
  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  notifications.observe(f.tenant);
  assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 1);
  const event = f.store.all('notificationEvent', f.tenant.id)[0];
  assert.equal(event.type, 'update-health.issue');
  assert.match(notificationPayload('webhook', event).text, /Update failures detected/);
  const mail = renderNotificationEmail(event, notificationEmailContext(f.store, f.tenant, event));
  assert.match(mail.text, /intune-reported/);
  assert.match(mail.text, /Example application/);
  f.advance();
  f.report('app-a', [f.row('a'), f.row('b')]);
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 1);
  f.report('app-a', [f.row('a', '0x80070643')]);
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  assert.equal(f.store.all('notificationEvent', f.tenant.id).length, 2);
});
test('failed pending failed flapping raises and notifies once; a resolved failure returning notifies again', (t) => {
  const f = fixture(t);
  const notifications = new Notifications(f.store, {}, Buffer.alloc(32), { now: f.now });
  notifications.save(
    f.tenant.id,
    {
      ...notifications.config(f.tenant.id),
      enabled: true,
      destinations: [
        {
          id: 'sink',
          name: 'Fixture sink',
          type: 'webhook',
          url: 'https://example.com/events',
          enabled: true,
        },
      ],
    },
    'admin',
  );
  const events = () =>
    f.store
      .all('notificationEvent', f.tenant.id)
      .filter((event) => event.type === 'update-health.issue');
  const raised = () =>
    f.store.events(f.tenant.id).filter((event) => event.action === 'updateHealth.issue.raised');
  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  const initial = f.issues()[0];
  f.advance(23 * 3600000);
  f.report('app-a', [f.row('device-a', 0, { state: 'pendingInstall' })]);
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  assert.equal(f.issues()[0].lastSeenAt, initial.lastSeenAt);
  assert.equal(raised().length, 1);
  assert.equal(events().length, 1);
  f.advance(900000);
  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  const returned = f.issues()[0];
  assert.equal(returned.status, 'open');
  assert.equal(returned.fingerprint, initial.fingerprint);
  assert.equal(returned.lastSeenAt, new Date(f.now()).toISOString());
  assert.equal(raised().length, 1);
  assert.equal(events().length, 1);
  f.advance(86400000);
  f.report('app-a', [f.row('device-a', 0, { state: 'pendingInstall' })]);
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  assert.equal(f.issues()[0].status, 'resolved');
  assert.equal(events().length, 1);
  f.report();
  f.health.evaluate(f.tenant);
  notifications.observe(f.tenant);
  notifications.observe(f.tenant);
  assert.equal(f.issues()[0].status, 'open');
  assert.equal(f.issues()[0].fingerprint, initial.fingerprint);
  assert.equal(raised().length, 2);
  assert.equal(events().length, 2);
});
test('retention purges terminal issues after 90 days while preserving open issues and durable kinds', (t) => {
  const f = fixture(t);
  f.report();
  f.health.evaluate(f.tenant);
  const issue = f.issues()[0];
  for (const status of ['resolved', 'dismissed'])
    f.store.put('updateHealthIssue', { ...issue, id: status, status });
  f.advance(91 * 86400000);
  f.health.retain(f.tenant);
  assert.equal(f.issues().length, 1);
  assert.equal(f.issues()[0].status, 'open');
  assert.equal(f.issues()[0].evidenceStale, true);
  assert.equal(recordKinds.has('updateHealthIssue'), true);
  assert.equal(volatileRecordKinds.has('updateHealthIssue'), false);
});
test('tick is single flight, skips unchanged collections within six hours, throttles and survives evaluation errors in control loop', async (t) => {
  const f = fixture(t);
  f.report();
  let evaluations = 0;
  const original = f.health.evaluate.bind(f.health);
  f.health.evaluate = (tenant) => {
    evaluations++;
    original(tenant);
  };
  await Promise.all([f.health.tick(), f.health.tick()]);
  assert.equal(evaluations, 1);
  f.advance();
  await f.health.tick();
  assert.equal(evaluations, 1);
  f.report();
  await f.health.tick();
  assert.equal(evaluations, 2);
  f.advance(1000);
  f.report();
  await f.health.tick();
  assert.equal(evaluations, 2);
  f.advance();
  f.health.evaluate = () => {
    throw Error('fixture evaluation failure');
  };
  const worker = new Worker(f.store, {}, '.', '.');
  worker.updateHealth = f.health;
  worker.rings = async () => {};
  await worker.controlTick();
  assert.equal(worker.controlBusy, false);
  assert.equal(f.store.events(f.tenant.id)[0].action, 'updateHealth.tick.failed');
  assert.match(f.store.events(f.tenant.id)[0].detail.message, /fixture evaluation failure/);
  f.store.put('tenant', { ...f.tenant, connectionStatus: 'error' });
  await f.health.tick();
  assert.equal(evaluations, 2);
});
test('tick reevaluates unchanged device reports at six hours and allows the resolution hold to elapse', async (t) => {
  const f = fixture(t);
  f.report();
  f.health.evaluate(f.tenant);
  f.advance(23 * 3600000);
  f.report('app-a', [f.row('device-a', 0, { state: 'pendingInstall' })]);
  let evaluations = 0;
  const original = f.health.evaluate.bind(f.health);
  f.health.evaluate = (tenant) => {
    evaluations++;
    original(tenant);
  };
  await f.health.tick();
  assert.equal(evaluations, 1);
  assert.equal(f.issues()[0].status, 'open');
  const evaluatedAt = f.issues()[0].lastEvaluatedAt;
  f.advance(6 * 3600000 - 1);
  await f.health.tick();
  assert.equal(evaluations, 1);
  assert.equal(f.issues()[0].lastEvaluatedAt, evaluatedAt);
  f.advance(1);
  await f.health.tick();
  assert.equal(evaluations, 2);
  assert.equal(f.issues()[0].status, 'resolved');
  assert.equal(f.issues()[0].lastEvaluatedAt, new Date(f.now()).toISOString());
  assert.equal(f.issues()[0].evidenceStale, false);
});
test('directory-bound issue evidence and operator dismissal survive reopening the database', (t) => {
  const f = fixture(t);
  f.report();
  f.health.evaluate(f.tenant);
  const issue = f.issues()[0];
  f.health.dismiss(f.tenant, issue.id, 'operator');
  // Read the committed database through a second connection, as a restarted service would.
  const dbPath = f.store.db.location();
  const reopened = new Store(dbPath);
  try {
    const saved = reopened.get('updateHealthIssue', issue.id, f.tenant.id);
    assert.equal(saved.directoryId, f.tenant.directoryId);
    assert.equal(saved.status, 'dismissed');
    assert.equal(saved.fingerprint, issue.fingerprint);
    assert.equal(saved.evidenceLabel, 'intune-reported');
    assert.equal(saved.dismissedBy, 'operator');
    assert.equal(saved.dormantFailedDevices, 0);
  } finally {
    reopened.close();
  }
});
test('older durable issue records expose zero dormant devices without rewriting their evidence', (t) => {
  const f = fixture(t);
  f.report();
  f.health.evaluate(f.tenant);
  const { dormantFailedDevices, ...older } = f.issues()[0];
  f.store.put('updateHealthIssue', older);
  assert.equal(f.issues()[0].dormantFailedDevices, 0);
  assert.equal(f.issues()[0].evidenceAt, older.evidenceAt);
  f.advance();
  f.report('app-a', [], { devices: { complete: false, rows: [] } });
  f.health.evaluate(f.tenant);
  assert.equal('dormantFailedDevices' in f.store.get('updateHealthIssue', older.id), false);
  assert.equal(f.store.get('updateHealthIssue', older.id).deviceCount, older.deviceCount);
});
