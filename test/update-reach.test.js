import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { UpdateHealth } from '../server/update-health.js';
import { Attention } from '../server/attention.js';
import { Notifications } from '../server/notifications.js';
import { notificationEmailContext, renderNotificationEmail } from '../server/notification-email.js';
import { updateReachClass } from '../server/update-reach.js';
import { tempDir } from './temp.js';

const day = 86400000;
const architectureTarget = (architecture) => ({
  recipe: { architecture },
  installerFacts: { type: 'exe' },
  installationPlan: { context: 'system' },
});

function fixture(t) {
  let time = Date.parse('2026-10-10T12:00:00Z');
  const now = () => time;
  const stamp = (offset = 0) => new Date(time + offset).toISOString();
  const store = new Store(join(tempDir('update-reach-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: '11111111-1111-4111-8111-111111111111',
    connectionStatus: 'connected',
  });
  const graph = {
    request() {
      throw Error('Graph must not be called');
    },
  };
  const health = new UpdateHealth(store, {
    deviceReporting: new DeviceReporting(store, graph, { now }),
    now,
  });
  store.put('recipe', { id: 'profile', tenantId: tenant.id, name: 'Example application' });
  function publish(version, target = architectureTarget('x86'), extra = {}) {
    const id = 'app-' + version;
    store.put('build', { id, tenantId: tenant.id, recipeId: 'profile', ...target });
    return store.put('publication', {
      id,
      appId: id,
      buildId: id,
      recipeId: 'profile',
      updatesOnly: true,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      version,
      createdAt: stamp(),
      ...extra,
    });
  }
  const row = (state, deviceId = 'common-device', extra = {}) => ({
    state,
    deviceId,
    deviceName: deviceId,
    reportedAt: stamp(),
    userId: 'signed-in-user',
    ...extra,
  });
  function report(pub, rows = [row('notApplicable')], extra = {}) {
    return store.put('deploymentTelemetry', {
      id: JSON.stringify([tenant.id, pub.appId]),
      appId: pub.appId,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      name: `Example application ${pub.version} [x86] (Update)`,
      requiredVersion: pub.version,
      appStatus: 'available',
      collectedAt: stamp(),
      startedAt: stamp(),
      devices: { rows, complete: true },
      users: { rows: [], complete: true },
      assignments: {
        complete: true,
        rows: [
          {
            intent: 'required',
            target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
          },
        ],
      },
      ...extra,
    });
  }
  const baseline = (target = architectureTarget('x64'), extra = {}) => {
    const pub = publish('1.0', target, extra);
    report(pub, [row('installed')]);
    time += day;
    return pub;
  };
  return {
    store,
    tenant,
    now,
    stamp,
    publish,
    report,
    row,
    baseline,
    advance: (amount = day) => {
      time += amount;
    },
    evaluate() {
      health.evaluate(tenant);
      return health.issues(tenant, true).filter((issue) => issue.class === updateReachClass);
    },
    health,
    graph,
  };
}

test('two releases that switched to x86 keep one incident, Home alert and notification', (t) => {
  const f = fixture(t);
  // The old release selected a different MSIX than the architecture set on the profile.
  const selectedMsix = (architecture) => ({
    recipe: { architecture: 'x86' },
    release: { architecture, type: 'msix' },
    msix: { architecture, name: 'example', publisherId: 'publisher', isBundle: false },
    installationPlan: { context: 'system' },
  });
  f.baseline(selectedMsix('x64'));
  const first = f.publish('2.0', selectedMsix('x86'));
  f.advance();
  f.report(first);
  const [issue] = f.evaluate();
  assert.equal(issue.status, 'open');
  assert.equal(issue.version, '2.0');
  assert.deepEqual(issue.sampleDevices, ['common-device']);
  assert.equal(
    issue.classification.explanation,
    'Example application 2.0 targets x86. Devices that installed 1.0 used x64. Intune reports this update is not applicable on every reporting device.',
  );
  assert.equal(issue.profileRemedy, 'Review Architecture in the application profile.');
  const attention = new Attention(f.store, { now: f.now });
  const [alert] = attention.forTenant(f.tenant.id).filter((item) => item.kind === 'updateHealth');
  assert.equal(alert.title, 'Update reaches no device');
  assert.equal(alert.severity, 'warning');
  assert.match(alert.detail, /targets x86/);
  assert.deepEqual(alert.action, {
    type: 'edit-profile',
    id: 'profile',
    href: '#application/profile/settings',
    label: 'Edit profile',
  });
  const notifications = new Notifications(f.store, f.graph, Buffer.alloc(32), { now: f.now });
  notifications.save(
    f.tenant.id,
    {
      ...notifications.config(f.tenant.id),
      enabled: true,
      events: ['update-health.issue', 'update-health.resolved'],
      destinations: [
        {
          id: 'fixture-sink',
          type: 'webhook',
          name: 'Fixture sink',
          enabled: true,
          url: 'https://example.com/events',
        },
      ],
    },
    'operator',
  );
  const eventsOfType = (type) =>
    f.store.all('notificationEvent', f.tenant.id).filter((event) => event.type === type);
  notifications.observe(f.tenant);
  const event = {
    type: 'update-health.issue',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    resourceId: issue.id,
    occurredAt: f.stamp(),
    reachesNoDevice: true,
  };
  const mail = renderNotificationEmail(event, notificationEmailContext(f.store, f.tenant, event));
  assert.match(mail.subject, /Update reaches no device/);
  assert.match(mail.text, /Review Architecture in the application profile/);

  const second = f.publish('3.0', selectedMsix('x86'));
  f.advance();
  f.report(second);
  const issues = f.evaluate();
  assert.equal(issues.length, 1);
  assert.equal(issues[0].incidentId, issue.incidentId);
  assert.notEqual(issues[0].fingerprint, issue.fingerprint);
  assert.equal(issues[0].version, '3.0');
  notifications.observe(f.tenant);
  assert.equal(eventsOfType('update-health.issue').length, 1);

  const restored = f.publish('4.0', selectedMsix('x64'));
  f.advance();
  f.report(restored);
  const [resolved] = f.evaluate();
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolutionReason, 'recovered');
  notifications.observe(f.tenant);
  assert.equal(eventsOfType('update-health.resolved').length, 1);
});

test('a skip whose status has not changed for days still raises the warning', (t) => {
  const f = fixture(t);
  f.baseline();
  const update = f.publish('2.0');
  f.advance(120000);
  // Intune keeps the time of the last status change in every later report.
  const skipped = f.row('notApplicable');
  f.advance(5 * day);
  f.report(update, [skipped]);
  assert.equal(f.evaluate()[0]?.status, 'open');
  f.advance(5 * day);
  f.report(update, [skipped]);
  assert.equal(f.evaluate()[0].status, 'open');
  // Old evidence about the previous content says nothing about this one.
  const next = f.publish('3.0', architectureTarget('arm64'));
  f.advance(2 * day);
  f.report(next, [skipped]);
  assert.equal(f.evaluate()[0].version, '2.0');
});

test('refreshing the content in place neither hides nor invents the warning', (t) => {
  const f = fixture(t);
  f.baseline();
  const update = f.publish('2.0');
  f.advance(120000);
  const skipped = f.row('notApplicable');
  f.advance();
  f.report(update, [skipped]);
  assert.equal(f.evaluate()[0]?.status, 'open');
  f.store.put('publication', { ...update, contentUpdatedAt: f.stamp() });
  f.advance(60000);
  f.report(update, [skipped]);
  f.evaluate();
  f.advance(day);
  f.report(update, [skipped]);
  const [issue] = f.evaluate();
  assert.equal(issue.status, 'open');
  assert.equal(issue.evidenceStale, false);
});

test('an earlier installation is compared with the build that was live at the time', (t) => {
  for (const [installed, replacement, warns] of [
    ['x86', 'x64', false],
    ['x64', 'x86', true],
  ]) {
    const f = fixture(t);
    const previous = f.baseline(architectureTarget(installed));
    f.store.put('build', {
      id: 'replacement',
      tenantId: f.tenant.id,
      recipeId: 'profile',
      ...architectureTarget(replacement),
    });
    f.store.put('publication', {
      ...previous,
      buildId: 'replacement',
      contentUpdatedAt: f.stamp(),
      buildHistory: [{ buildId: previous.buildId, changedAt: f.stamp() }],
    });
    f.advance();
    const update = f.publish('2.0');
    f.advance();
    f.report(update);
    assert.equal(f.evaluate().length, warns ? 1 : 0);
  }
});

// The previous version changed from x64 to `replacement` while devices were installing it.
function replacedDuringInstallation(t, { replacement, reportedAfter, collectedAfter, ...options }) {
  const f = fixture(t);
  const previous = f.publish('1.0', architectureTarget('x64'));
  f.advance();
  const changedAt = f.stamp();
  f.store.put('build', {
    id: 'replacement',
    tenantId: f.tenant.id,
    recipeId: 'profile',
    ...architectureTarget(replacement),
  });
  const collectedAt = f.stamp(collectedAfter);
  f.report(previous, [f.row('installed', undefined, { reportedAt: f.stamp(reportedAfter) })], {
    collectedAt,
  });
  f.store.put('publication', {
    ...previous,
    buildId: 'replacement',
    contentUpdatedAt: changedAt,
    buildHistory: [
      {
        buildId: 'earlierBuildId' in options ? options.earlierBuildId : previous.buildId,
        changedAt,
      },
    ],
  });
  f.advance();
  const update = f.publish('2.0');
  f.advance();
  f.report(update);
  return f;
}
const hour = day / 24;

test('a device time after the collection does not credit the build that came later', (t) => {
  const f = replacedDuringInstallation(t, {
    replacement: 'x86',
    reportedAfter: 3 * hour,
    collectedAfter: -hour / 2,
  });
  assert.equal(f.evaluate()[0]?.status, 'open');
});

test('an installation that can belong to two different builds is no evidence', (t) => {
  const f = replacedDuringInstallation(t, {
    replacement: 'x86',
    reportedAfter: -hour,
    collectedAfter: 2 * hour,
  });
  assert.deepEqual(f.evaluate(), []);
  const same = replacedDuringInstallation(t, {
    replacement: 'x64',
    reportedAfter: -hour,
    collectedAfter: 2 * hour,
  });
  assert.equal(same.evaluate()[0]?.status, 'open');
});

test('only device times of earlier versions leave the installed build open for hours', (t) => {
  const f = replacedDuringInstallation(t, {
    replacement: 'x86',
    reportedAfter: -13 * hour,
    collectedAfter: 2 * hour,
  });
  assert.deepEqual(f.evaluate(), []);
  const id = JSON.stringify([f.tenant.id, 'app-1.0']);
  const saved = f.store.get('deploymentTelemetry', id);
  f.store.put('deploymentTelemetry', { ...saved, reportTimes: 'utc' });
  assert.equal(f.evaluate()[0]?.status, 'open');
  // Publishing and Intune use different clocks, so a few minutes stay uncertain.
  const rows = [{ ...saved.devices.rows[0], reportedAt: f.stamp(-2 * day - 2 * 60000) }];
  const near = replacedDuringInstallation(t, {
    replacement: 'x86',
    reportedAfter: -2 * 60000,
    collectedAfter: 2 * hour,
  });
  const other = near.store.get('deploymentTelemetry', id);
  assert.equal(other.devices.rows[0].reportedAt, rows[0].reportedAt);
  near.store.put('deploymentTelemetry', { ...other, reportTimes: 'utc' });
  assert.deepEqual(near.evaluate(), []);
});

test('an unknown earlier build is no evidence and does not stop the evaluation', (t) => {
  for (const reportedAfter of [-20 * hour, -hour]) {
    const f = replacedDuringInstallation(t, {
      replacement: 'x64',
      reportedAfter,
      collectedAfter: 2 * hour,
      earlierBuildId: undefined,
    });
    assert.deepEqual(f.evaluate(), []);
  }
});

for (const replacement of ['x64', 'x86'])
  test(`a device near a content refresh to ${replacement} still counts against a recovery`, (t) => {
    const f = fixture(t);
    const first = f.publish('1.0', architectureTarget('x64'));
    f.advance();
    f.store.put('build', {
      id: 'replacement',
      tenantId: f.tenant.id,
      recipeId: 'profile',
      ...architectureTarget(replacement),
    });
    const changedAt = f.stamp();
    f.store.put('publication', {
      ...first,
      buildId: 'replacement',
      contentUpdatedAt: changedAt,
      buildHistory: [{ buildId: first.buildId, changedAt }],
    });
    const nearRefresh = f.row('installed', 'near', { reportedAt: f.stamp(hour) });
    f.advance(1.5 * day);
    f.report(first, [nearRefresh, f.row('installed', 'later')]);
    f.advance();
    const update = f.publish('2.0', architectureTarget('arm64'));
    f.advance();
    const skipped = (id, reportedVersion) => f.row('notApplicable', id, { reportedVersion });
    f.report(update, [skipped('near', '1.0'), skipped('later', '1.0')]);
    assert.equal(f.evaluate()[0].status, 'open');
    f.advance(day + 60000);
    f.report(update, [skipped('near', '1.0'), skipped('later', '3.0')]);
    assert.equal(f.evaluate()[0].status, 'open');
    f.advance(day + 60000);
    f.report(update, [skipped('near', '3.0'), skipped('later', '3.0')]);
    assert.equal(f.evaluate()[0].status, 'resolved');
  });

test('dismissal stays with the same target change on both publications', (t) => {
  const f = fixture(t);
  f.baseline();
  const first = f.publish('2.0');
  f.advance();
  f.report(first);
  const [issue] = f.evaluate();
  f.health.dismiss(f.tenant, issue.id, 'operator');
  assert.equal(f.evaluate()[0].status, 'dismissed');
  const second = f.publish('3.0');
  f.advance();
  f.report(second);
  const [next] = f.evaluate();
  assert.equal(next.status, 'dismissed');
  assert.equal(next.incidentId, issue.incidentId);
  assert.equal(next.version, '3.0');
});

test('older complete snapshots can prove installation until retention removes them', (t) => {
  const f = fixture(t);
  const q = f.baseline();
  const latest = f.store.get(
    'deploymentTelemetry',
    JSON.stringify([f.tenant.id, q.appId]),
    f.tenant.id,
  );
  f.store.put('deploymentTelemetryHistory', { ...latest, id: 'history-1' });
  f.store.put('publication', { ...q, deletedAt: f.stamp() });
  f.store.remove('deploymentTelemetry', latest.id);
  const p = f.publish('2.0');
  f.advance();
  f.report(p);
  assert.equal(f.evaluate().length, 1);
  f.store.remove('deploymentTelemetryHistory', 'history-1');
  f.advance(8 * day);
  f.report(p);
  const [issue] = f.evaluate();
  assert.equal(issue.status, 'open');
  assert.equal(issue.evidenceStale, true);
});

test('a later report that is stale or incomplete cannot resolve an issue', (t) => {
  const f = fixture(t);
  f.baseline();
  const p = f.publish('2.0');
  f.advance();
  f.report(p);
  const [opened] = f.evaluate();
  assert.equal(opened.status, 'open');
  f.advance(day * 2);
  assert.equal(f.evaluate()[0].evidenceStale, true);
  const attention = new Attention(f.store, { now: f.now });
  assert.equal(
    attention.forTenant(f.tenant.id).some((item) => item.kind === 'updateHealth'),
    false,
  );
  f.report(p, [], { devices: { complete: false, rows: [f.row('installed')] } });
  assert.equal(f.evaluate()[0].status, 'open');
  f.report(p, [f.row('installed')]);
  assert.equal(f.evaluate()[0].status, 'resolved');
});

test('current-user installation and MSIX identities use saved build facts', (t) => {
  const f = fixture(t);
  const old = {
    ...architectureTarget('x64'),
    installerFacts: { type: 'msix' },
    msix: { name: 'example', publisherId: 'publisher', architecture: 'x64', isBundle: false },
  };
  f.baseline(old);
  const p = f.publish('2.0', {
    ...old,
    installationPlan: { context: 'user' },
    msix: { ...old.msix, publisherId: 'other' },
  });
  f.advance();
  f.report(p);
  const [issue] = f.evaluate();
  assert.match(issue.profileRemedy, /Installation context and Source/);
  assert.match(issue.classification.explanation, /Current user, other/);
});

function homeAlerts(f) {
  return new Attention(f.store, { now: f.now })
    .forTenant(f.tenant.id)
    .filter((item) => item.kind === 'updateHealth');
}
function warningNotifications(f) {
  const notifications = new Notifications(f.store, f.graph, Buffer.alloc(32), { now: f.now });
  notifications.save(
    f.tenant.id,
    {
      ...notifications.config(f.tenant.id),
      enabled: true,
      events: ['update-health.issue', 'update-health.resolved'],
      destinations: [
        {
          id: 'fixture-sink',
          type: 'webhook',
          name: 'Fixture sink',
          enabled: true,
          url: 'https://example.com/events',
        },
      ],
    },
    'operator',
  );
  return {
    notifications,
    observe() {
      notifications.observe(f.tenant);
      return f.store.all('notificationEvent', f.tenant.id);
    },
  };
}
const automaticUpdates = (f, paused) =>
  f.store.put('subscription', {
    id: f.tenant.id + ':profile',
    tenantId: f.tenant.id,
    recipeId: 'profile',
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    paused,
  });

test('paused automatic updates raise no warning, Home entry or notification', (t) => {
  const f = fixture(t);
  f.baseline();
  const p = f.publish('2.0');
  automaticUpdates(f, true);
  f.advance();
  f.report(p);
  const sink = warningNotifications(f);
  assert.deepEqual(f.evaluate(), []);
  assert.deepEqual(homeAlerts(f), []);
  assert.deepEqual(sink.observe(), []);
});

test('pausing ends the warning at once and resuming continues the same incident', (t) => {
  const f = fixture(t);
  f.baseline();
  const p = f.publish('2.0');
  automaticUpdates(f, false);
  f.advance();
  f.report(p);
  const [opened] = f.evaluate();
  assert.equal(opened.status, 'open');
  assert.equal(homeAlerts(f).length, 1);
  const sink = warningNotifications(f);
  const [event] = sink.observe();
  assert.equal(event.type, 'update-health.issue');
  assert.equal(sink.notifications.isOpenHealthEvent(event), true);

  automaticUpdates(f, true);
  // Home and queued notifications do not wait for the next evaluation.
  assert.deepEqual(homeAlerts(f), []);
  assert.equal(sink.notifications.isOpenHealthEvent(event), false);
  const [paused] = f.evaluate();
  assert.equal(paused.status, 'resolved');
  assert.equal(paused.resolutionReason, 'updates-paused');
  assert.equal(sink.observe().length, 1, 'a pause is not a recovery');

  automaticUpdates(f, false);
  const [resumed] = f.evaluate();
  assert.equal(resumed.status, 'open');
  assert.equal(resumed.incidentId, opened.incidentId);
  assert.equal(homeAlerts(f).length, 1);
  assert.equal(sink.observe().length, 1, 'the same incident is sent once');
});

test('a warning first seen during a pause is sent once updates resume', (t) => {
  const f = fixture(t);
  f.baseline();
  const p = f.publish('2.0');
  automaticUpdates(f, false);
  f.advance();
  f.report(p);
  assert.equal(f.evaluate()[0].status, 'open');
  const sink = warningNotifications(f);
  automaticUpdates(f, true);
  assert.deepEqual(sink.observe(), []);
  f.evaluate();
  assert.deepEqual(sink.observe(), []);
  automaticUpdates(f, false);
  assert.equal(f.evaluate()[0].status, 'open');
  const [event] = sink.observe();
  assert.equal(sink.notifications.isOpenHealthEvent(event), true);
});

for (const hours of [-14, -2, 7])
  test(`device times ${hours} hours off by the server's time zone still raise the warning`, (t) => {
    const f = fixture(t);
    f.baseline();
    const p = f.publish('2.0');
    const reportedAt = f.stamp(hours * 3600000);
    f.advance();
    f.report(p, [f.row('notApplicable', 'common-device', { reportedAt })]);
    assert.equal(f.evaluate()[0]?.status, 'open');
  });

const groupTarget = { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'group' };
const unprovenAssignments = {
  'only uninstall assignments': {
    complete: true,
    rows: [{ intent: 'uninstall', target: groupTarget }],
  },
  'an unknown assignment target': {
    complete: true,
    rows: [{ intent: 'required', target: { '@odata.type': '#microsoft.graph.otherTarget' } }],
  },
  'a group target without its group': {
    complete: true,
    rows: [
      {
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget' },
      },
    ],
  },
  'an incomplete assignment collection': {
    complete: false,
    rows: [{ intent: 'required', target: groupTarget }],
  },
};
for (const [label, assignments] of Object.entries(unprovenAssignments))
  test(label + ' neither raise nor clear the warning', (t) => {
    const f = fixture(t);
    f.baseline();
    // An earlier assignment copy is a record of intent, not a current collection.
    const p = f.publish('2.0', undefined, {
      assignmentsInheritedAt: f.stamp(),
      inheritedAssignmentCount: 1,
    });
    f.advance();
    f.report(p, undefined, { assignments });
    assert.deepEqual(f.evaluate(), []);
    f.report(p, undefined, {
      assignments: { complete: true, rows: [{ intent: 'available', target: groupTarget }] },
    });
    const [opened] = f.evaluate();
    assert.equal(opened.status, 'open');
    f.advance(2 * day);
    f.report(p, [f.row('installed')], { assignments });
    const [kept] = f.evaluate();
    assert.equal(kept.status, 'open');
    assert.equal(kept.lastSeenAt, opened.lastSeenAt);
  });

test('the search continues past newer evidence without a device that reports now', (t) => {
  for (const newer of ['current report', 'history snapshot', 'later publication']) {
    const f = fixture(t);
    const previous = f.baseline();
    const id = JSON.stringify([f.tenant.id, previous.appId]);
    const saved = f.store.get('deploymentTelemetry', id);
    f.store.put('deploymentTelemetryHistory', { ...saved, id: 'older', sequence: 1 });
    if (newer === 'later publication')
      f.report(f.publish('1.5', architectureTarget('x64')), [f.row('installed', 'device-2')]);
    else {
      const other = f.report(previous, [f.row('installed', 'device-2')]);
      if (newer === 'history snapshot') {
        f.store.put('deploymentTelemetryHistory', { ...other, id: 'newer', sequence: 2 });
        f.report(previous, []);
      }
    }
    f.advance();
    const p = f.publish('2.0');
    f.advance();
    f.report(p);
    const [issue] = f.evaluate();
    assert.equal(issue?.status, 'open', newer);
    assert.deepEqual(issue.sampleDevices, ['common-device']);
  }
});

test('the warning waits a full 24 hours after publishing', (t) => {
  const f = fixture(t);
  f.baseline();
  const p = f.publish('2.0');
  // Intune's clock can run a little behind this server's.
  const skipped = f.row('notApplicable', 'common-device', { reportedAt: f.stamp(-60000) });
  f.advance(day - 1);
  f.report(p, [skipped]);
  assert.deepEqual(f.evaluate(), []);
  f.advance(1);
  f.report(p, [skipped]);
  assert.equal(f.evaluate()[0]?.status, 'open');
});

const omittedCases = [
  ['only the version changed', (f) => f.publish('2.0', architectureTarget('x64'))],
  ['missing build fields', (f) => f.publish('2.0', {})],
  [
    'installation publication',
    (f) => f.publish('2.0', architectureTarget('x86'), { updatesOnly: false }),
  ],
  [
    'predecessor belongs to another customer directory',
    (f) => f.publish('2.0'),
    null,
    (f) => f.baseline(architectureTarget('x64'), { directoryId: 'other-directory' }),
  ],
  [
    'no installed predecessor',
    (f) => f.publish('2.0'),
    null,
    (f) => {
      f.publish('1.0', architectureTarget('x64'));
      f.advance();
    },
  ],
  [
    'no overlapping device',
    (f) => f.publish('2.0'),
    (f, p) => f.report(p, [f.row('notApplicable', 'other-device')]),
  ],
  ['empty device report', (f) => f.publish('2.0'), (f, p) => f.report(p, [])],
  [
    'an offline device has an old status',
    (f) => f.publish('2.0'),
    (f, p) =>
      f.report(p, [f.row('notApplicable', 'common-device', { reportedAt: f.stamp(-2 * day) })]),
  ],
  [
    'a recently refreshed publication',
    (f) => f.publish('2.0'),
    (f, p) => f.report(f.store.put('publication', { ...p, contentUpdatedAt: f.stamp() })),
  ],
  [
    'a recent publication',
    (f) => f.publish('2.0', architectureTarget('x86'), { createdAt: f.stamp(day - 1) }),
  ],
  ['a missing report', (f) => f.publish('2.0'), () => {}],
  [
    'a stale report',
    (f) => f.publish('2.0'),
    (f, p) => {
      f.report(p);
      f.advance();
    },
  ],
  [
    'a partial report',
    (f) => f.publish('2.0'),
    (f, p) => f.report(p, [], { devices: { complete: false, rows: [f.row('notApplicable')] } }),
  ],
  [
    'a conflicting report',
    (f) => f.publish('2.0'),
    (f, p) => f.report(p, [f.row('notApplicable', 'common-device', { conflicting: true })]),
  ],
  [
    'a pending device',
    (f) => f.publish('2.0'),
    (f, p) => f.report(p, [f.row('notApplicable'), f.row('pendingInstall', 'second-device')]),
  ],
  [
    'a self-updated app',
    (f) => f.publish('2.0'),
    (f, p) => f.report(p, [f.row('notApplicable', 'common-device', { reportedVersion: '3.0' })]),
  ],
  [
    'an unassigned publication',
    (f) => f.publish('2.0'),
    (f, p) => f.report(p, undefined, { assignments: { complete: true, rows: [] } }),
  ],
];
for (const [label, publication, record = null, predecessor = null] of omittedCases) {
  test('no warning for ' + label, (t) => {
    const f = fixture(t);
    if (predecessor) predecessor(f);
    else f.baseline();
    const p = publication(f);
    f.advance();
    if (record) record(f, p);
    else f.report(p);
    assert.deepEqual(f.evaluate(), []);
  });
}

for (const ending of ['deleted', 'dismissed', 'recovered', 'profile removed', 'resumed'])
  test('queued notification after pause: ' + ending, async (t) => {
    const f = fixture(t);
    f.baseline();
    const pub = f.publish('2.0');
    automaticUpdates(f, false);
    f.advance();
    f.report(pub);
    const [issue] = f.evaluate();
    const { notifications: n, observe } = warningNotifications(f);
    let sends = 0;
    n.post = async () => {
      sends++;
    };
    observe();
    automaticUpdates(f, true);
    f.advance(1000);
    f.evaluate();
    await n.tick();
    assert.equal(n.history(f.tenant.id)[0].status, 'pending');
    if (ending === 'deleted') f.store.put('publication', { ...pub, deletedAt: f.stamp() });
    if (ending === 'profile removed') f.store.remove('recipe', 'profile');
    if (ending === 'dismissed') f.health.dismiss(f.tenant, issue.id, 'admin');
    if (['recovered', 'resumed'].includes(ending)) {
      automaticUpdates(f, false);
      await n.tick();
      assert.equal(n.history(f.tenant.id)[0].status, 'pending');
      f.advance(1000);
      f.report(pub, ending === 'recovered' ? [f.row('installed')] : undefined);
      f.evaluate();
    }
    await n.tick();
    assert.equal(n.history(f.tenant.id)[0].status, ending === 'resumed' ? 'accepted' : 'cancelled');
    assert.equal(sends, ending === 'resumed' ? 1 : 0);
  });

test('a queued notification waits when updates resume before the evaluator saw the pause', async (t) => {
  const f = fixture(t);
  f.baseline();
  const pub = f.publish('2.0');
  automaticUpdates(f, false);
  f.advance();
  f.report(pub);
  f.evaluate();
  const { notifications: n, observe } = warningNotifications(f);
  let sends = 0;
  n.post = async () => {
    sends++;
  };
  observe();
  automaticUpdates(f, true);
  f.advance();
  await n.tick();
  automaticUpdates(f, false);
  await n.tick();
  assert.equal(n.history(f.tenant.id)[0].status, 'pending');
  f.advance(1000);
  f.report(pub);
  f.evaluate();
  await n.tick();
  assert.equal(sends, 1);
});

for (const mode of ['retry', 'pause', 'digest'])
  test('reach warning waits for the successor publication: ' + mode, async (t) => {
    const f = fixture(t);
    f.baseline();
    const old = f.publish('2.0');
    automaticUpdates(f, false);
    f.advance();
    f.report(old);
    const [incident] = f.evaluate();
    const { notifications: n, observe } = warningNotifications(f);
    const sent = [];
    n.post = async (_, payload) => {
      sent.push(payload);
      if (sent.length === 1 && mode !== 'digest') throw Object.assign(Error(), { status: 503 });
    };
    if (mode === 'digest')
      n.save(
        f.tenant.id,
        {
          ...n.config(f.tenant.id),
          criticalOverride: false,
          digest: { enabled: true, time: '00:00' },
        },
        'admin',
      );
    observe();
    if (mode !== 'digest') await n.tick();
    const next = f.publish('3.0');
    f.store.put('publication', { ...old, deletedAt: f.stamp() });
    if (mode === 'pause') {
      automaticUpdates(f, true);
      f.evaluate();
    }
    f.advance(60000);
    await n.tick();
    if (mode === 'digest') assert.equal(n.pendingDigest(f.tenant.id).length, 1);
    else assert.equal(n.history(f.tenant.id)[0].status, 'pending');
    automaticUpdates(f, false);
    f.advance();
    f.report(next);
    const [current] = f.evaluate();
    assert.equal(current.incidentId, incident.incidentId);
    await n.tick();
    await n.tick();
    assert.equal(sent.length, mode === 'digest' ? 1 : 2);
    assert.equal(n.history(f.tenant.id)[0].status, 'accepted');
    const event = f.store.all('notificationEvent', f.tenant.id).find((e) => e.reachesNoDevice);
    const mail = renderNotificationEmail(event, notificationEmailContext(f.store, f.tenant, event));
    assert.match(mail.text, /3\.0/);
    assert.doesNotMatch(mail.text, /2\.0/);
  });

test('a successor evaluated during submission replaces the stale version before sending', async (t) => {
  const f = fixture(t);
  f.baseline();
  const old = f.publish('2.0');
  automaticUpdates(f, false);
  f.advance();
  f.report(old);
  f.evaluate();
  const { notifications: n } = warningNotifications(f);
  const c = n.config(f.tenant.id);
  c.destinations[0].payloadVersion = 2;
  n.save(f.tenant.id, c, 'admin');
  const createdAt = f.stamp();
  f.advance(day - 60000);
  const sent = [];
  n.post = async (_, payload, id, { beforeWrite }) => {
    if (payload.version === '2.0') {
      // The replacement becomes visible after the payload is prepared.
      const next = f.publish('3.0', architectureTarget('x86'), { createdAt });
      f.store.put('publication', { ...old, deletedAt: f.stamp() });
      f.advance(60000);
      f.report(next);
      f.evaluate();
    }
    beforeWrite();
    sent.push(payload.version);
  };
  await n.tick();
  await n.tick();
  assert.deepEqual(sent, ['3.0']);
});

for (const mode of ['quiet', 'retry', 'digest', 'queued digest'])
  for (const paused of [false, true])
    for (const oldState of ['kept', 'retired', 'republished'])
      test('continued publication ' + [mode, paused, oldState].join(' '), async (t) => {
        const f = fixture(t);
        f.store.db.exec('PRAGMA synchronous=OFF');
        f.baseline();
        const old = f.publish('2.0');
        automaticUpdates(f, false);
        f.advance();
        f.report(old);
        const [incident] = f.evaluate();
        const { notifications: n } = warningNotifications(f);
        const c = n.config(f.tenant.id);
        c.timezone = 'UTC';
        c.criticalOverride = false;
        c.destinations[0].payloadVersion = 2;
        if (mode.includes('digest'))
          c.digest = { enabled: true, time: mode === 'digest' ? '12:30' : '12:00' };
        if (mode === 'quiet') c.quietHours = { enabled: true, start: '10:00', end: '13:00' };
        n.save(f.tenant.id, c, 'admin');
        const sent = [];
        let refuse = true;
        n.post = async (_, payload) => {
          if (refuse) throw Object.assign(Error(), { status: 503 });
          sent.push(payload);
        };
        await n.tick();
        const same = oldState === 'republished';
        const next = f.publish(same ? '2.0' : '3.0', architectureTarget('x86'), {
          id: 'next',
          appId: 'next',
        });
        if (same) f.store.put('publication', { ...old, deletedAt: f.stamp() });
        if (oldState === 'retired')
          f.store.put('publication', { ...old, assignmentsRetiredAt: f.stamp() });
        if (paused) {
          automaticUpdates(f, true);
          f.evaluate();
          automaticUpdates(f, false);
        }
        f.advance(3600000);
        f.report(next);
        f.evaluate();
        refuse = false;
        await n.tick();
        assert.equal(sent.length, 0);
        f.advance();
        f.report(next);
        const [current] = f.evaluate();
        assert.equal(current.incidentId, incident.incidentId);
        assert.equal(current.publicationId, next.id);
        await n.tick();
        await n.tick();
        assert.equal(sent.length, 1);
        if (sent[0].type !== 'digest') assert.equal(sent[0].version, next.version);
      });
test('held notifications share publication lookups per tick and view', async (t) => {
  const f = fixture(t);
  f.baseline();
  const old = f.publish('2.0');
  f.advance();
  f.report(old);
  f.evaluate();
  const { notifications: n, observe } = warningNotifications(f);
  observe();
  const [row] = f.store.all('notificationOutbox');
  f.store.transaction(() => {
    for (let i = 0; i < 1000; i++)
      f.store.put('publication', { ...old, id: 'other' + i, recipeId: 'other' + i });
    for (let i = 0; i < 99; i++) f.store.put('notificationOutbox', { ...row, id: 'copy' + i });
  });
  f.publish('3.0');
  f.store.put('publication', { ...old, deletedAt: f.stamp() });
  const all = f.store.all.bind(f.store);
  let reads = 0;
  f.store.all = (kind, ...args) => {
    if (kind === 'publication') reads++;
    return all(kind, ...args);
  };
  await n.tick();
  assert.ok(reads <= 2, 'tick reads ' + reads);
  reads = 0;
  n.view(f.tenant.id);
  assert.ok(reads <= 1, 'view reads ' + reads);
});
