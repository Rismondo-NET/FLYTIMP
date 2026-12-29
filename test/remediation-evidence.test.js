import { connectionFingerprint } from '../server/connection-identity.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRemediationOutput,
  deviceWaitReason,
  remediationObservation,
  remediationEffectiveness,
} from '../server/remediation-evidence.js';
import { Remediations, remediationPermission } from '../server/remediations.js';
import { recordKinds, volatileRecordKinds } from '../server/record-kinds.js';
import { UpdateHealth } from '../server/update-health.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { Worker } from '../server/worker.js';
import { Attention } from '../server/attention.js';
import { Notifications, notificationEvents, notificationPayload } from '../server/notifications.js';
import { notificationEmailContext, renderNotificationEmail } from '../server/notification-email.js';
import { fixture } from './remediations-fixture.js';
import { updateMarkerId } from '../server/reuse.js';

const recipeId = '00000000-0000-0000-0000-000000000001';
const application = {
  id: recipeId,
  source: 'evergreen',
  evergreenName: 'Example',
  architecture: 'x64',
};
const markerId = updateMarkerId(application);
const iso = (time) => new Date(time).toISOString();
const marker = (extra = {}) => ({
  r: markerId,
  s: 'f',
  p: 'i',
  v: '2.0',
  a: 2,
  c: 1603,
  u: '2026-10-01T10:00:00Z',
  k: '',
  ...extra,
});
const output = (extra = {}) => ({
  v: 1,
  t: '2026-10-01T12:00:00Z',
  n: 1,
  x: 0,
  m: [marker()],
  env: { ime: 'running', gb: 42 },
  ...extra,
});
const state = (id = 'device', value = output(), extra = {}) => ({
  managedDevice: { id, azureADDeviceId: 'aad-' + id, deviceName: 'Device <script>' },
  lastStateUpdateDateTime: value.t,
  detectionState: 'fail',
  remediationState: 'skipped',
  preRemediationDetectionScriptOutput: JSON.stringify(value),
  ...extra,
});

test('parser normalizes markers, optional re and bad, signed exits and UTC dates', () => {
  const parsed = parseRemediationOutput(JSON.stringify(output()));
  assert.equal(parsed.markers[0].state, 'failed');
  assert.equal(parsed.markers[0].phase, 'install');
  assert.equal(parsed.markers[0].markerId, markerId);
  assert.equal(Object.hasOwn(parsed.markers[0], 'recipeId'), false);
  assert.equal(parsed.re, null);
  const newer = parseRemediationOutput(
    JSON.stringify(
      output({
        bad: 2,
        re: { n: 1, l: '2026-10-01T10:30:00Z', rb: 1 },
        m: [marker({ c: -2147023293, u: '2026-10-01T10:00:00.1234567Z' })],
      }),
    ),
  );
  assert.equal(newer.bad, 2);
  assert.equal(newer.re.rb, 1);
  assert.equal(newer.markers[0].exitCode, -2147023293);
});
test('optional waits preserve the legacy marker payload and expire with device evidence', () => {
  const now = Date.parse('2026-10-01T12:00:00Z');
  const wait = { i: markerId, v: '3.0', t: '2026-10-01T11:00:00Z', r: 'defer-interval' };
  const legacy = parseRemediationOutput(JSON.stringify(output()));
  const parsed = parseRemediationOutput(JSON.stringify(output({ w: [wait] })));
  assert.deepEqual(parsed.markers, legacy.markers);
  const observed = remediationObservation(null, parsed, output().t);
  assert.equal(observed.waits[0].reason, 'defer-interval');
  assert.match(deviceWaitReason(observed, markerId, '3.0', now, 3600000), /next prompt/);
  assert.equal(deviceWaitReason(observed, markerId, '2.0', now, 3600000), null);
  assert.equal(deviceWaitReason(observed, markerId, '3.0', now, 3599999), null);
  assert.deepEqual(remediationObservation(observed, legacy, iso(now + 1000)).waits, []);
  const malformed = parseRemediationOutput(
    JSON.stringify(output({ w: [{ ...wait, r: '<untrusted>' }] })),
  );
  assert.deepEqual(malformed.markers, legacy.markers);
  assert.deepEqual(malformed.waits, []);
  const waitOnly = parseRemediationOutput(JSON.stringify(output({ m: [], n: 0, w: [wait] })));
  assert.deepEqual(waitOnly.markers, []);
  assert.equal(waitOnly.waits[0].markerId, markerId);
});
test('parser rejects malformed, oversized and wrong typed reports and hostile marker strings', () => {
  for (const value of [
    null,
    {},
    '',
    '{',
    'x'.repeat(2049),
    '[]',
    JSON.stringify({ v: 2, m: [] }),
    JSON.stringify({ v: 1, e: 'health-read-failed' }),
    JSON.stringify(output({ env: { ime: 'evil', gb: -1 } })),
    JSON.stringify(output({ re: { n: '1', l: '' } })),
  ])
    assert.equal(parseRemediationOutput(value), null);
  for (const extra of [
    { r: '<script>' },
    { s: 'failed' },
    { p: 'install' },
    { v: 'a"<img>' },
    { v: '2.0\n' },
    { a: -1 },
    { a: 4294967296 },
    { c: '1603' },
    { c: 2147483648 },
    { u: '2026-02-30T10:00:00Z' },
    { k: '2026-10-01T10:00:00+02:00' },
  ]) {
    const parsed = parseRemediationOutput(JSON.stringify(output({ m: [marker(extra)] })));
    assert.equal(parsed.markers.length, 0);
    assert.equal(parsed.rejectedMarkers, 1);
  }
});
test('collection stores failing devices only, keeps recovering records, bounds history and throttles', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  f.graph.summary = {
    issueDetectedDeviceCount: 2,
    secret: 'must not store',
    '@odata.context': 'ignore',
  };
  f.graph.states = [
    state(),
    state('healthy', output({ m: [marker({ s: 'o' })] })),
    state('markerless', output({ m: [] })),
    state('bad', { v: 1, e: 'health-read-failed' }),
  ];
  const a = f.service.collect(f.tenant),
    b = f.service.collect(f.tenant);
  assert.equal(a, b);
  const result = await a;
  assert.equal(f.store.all('remediationEvidence', f.tenant.id).length, 1);
  assert.equal(result.summary.parsed, 3);
  assert.equal(result.summary.unparseable, 1);
  assert.equal(result.summary.markerless, 1);
  assert.equal(result.summary.secret, undefined);
  const reads = f.graph.reads.length;
  await f.service.collect(f.tenant);
  assert.equal(f.graph.reads.length, reads);
  for (let i = 0; i < 12; i++) {
    f.advance(1800000);
    f.graph.states = [state('device', output({ t: iso(f.now()), m: [marker({ s: 'o' })] }))];
    await f.service.collect(f.tenant);
  }
  const evidence = f.store.get('remediationEvidence', f.tenant.id + ':device');
  assert.equal(evidence.markers[0].state, 'ok');
  assert.equal(evidence.history.length, 10);
  assert.equal(recordKinds.has('remediationEvidence'), true);
  assert.equal(volatileRecordKinds.has('remediationEvidence'), true);
});
test('collection retains wait-only device evidence without counting a failed marker', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  const at = iso(f.now());
  const wait = { i: markerId, v: '2.0', t: at, r: 'silent-window' };
  f.graph.states = [state('device', output({ t: at, m: [], n: 0, w: [wait] }))];
  const result = await f.service.collect(f.tenant);
  const evidence = f.store.get('remediationEvidence', f.tenant.id + ':device');
  assert.deepEqual(evidence.markers, []);
  assert.equal(evidence.firstFailedAt, null);
  assert.equal(result.summary.failedMarkerDevices, 0);
  assert.match(deviceWaitReason(evidence, markerId, '2.0', f.now(), 3600000), /silent waiting/);
});
test('post detection is parsed and invalid post output cannot overwrite valid pre evidence', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  f.graph.states = [
    state('device', output({ t: iso(f.now() - 60000) }), {
      postRemediationDetectionScriptOutput: JSON.stringify(
        output({ t: iso(f.now()), m: [marker({ s: 'o' })], re: { n: 1, l: iso(f.now() - 30000) } }),
      ),
    }),
  ];
  await f.service.collect(f.tenant);
  assert.equal(f.service.status(f.tenant).effectiveness.recovered, 1);
  f.advance(1800000);
  f.graph.states = [
    state('device', output({ t: iso(f.now()) }), {
      postRemediationDetectionScriptOutput: 'hostile',
    }),
  ];
  await f.service.collect(f.tenant);
  assert.equal(f.service.status(f.tenant).summary.unparseable, 1);
  assert.equal(f.store.get('remediationEvidence', 'customer:device').markers[0].state, 'failed');
  f.advance(3600000);
  const unreadable = state('device', 'hostile');
  f.graph.states = [unreadable];
  await f.service.collect(f.tenant);
  assert.equal(
    f.store.get('remediationEvidence', 'customer:device').lastContactAt,
    unreadable.lastStateUpdateDateTime,
    'a device with unreadable output still made contact',
  );
  f.advance(3600000);
  const healthy = state('healthy', output({ t: iso(f.now()), m: [marker({ s: 'o' })] }));
  f.graph.states = [unreadable, healthy];
  await f.service.collect(f.tenant);
  assert.equal(f.store.get('remediationEvidence', 'customer:healthy'), null);
  assert.equal(
    f.service.status(f.tenant).summary.latestRunAt,
    healthy.lastStateUpdateDateTime,
    'healthy devices show that the scripts still report',
  );
});
test('expand 400 retries without identity and provides aggregate counts only', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  f.graph.expandUnsupported = true;
  f.graph.states = [state()];
  const result = await f.service.collect(f.tenant);
  assert.equal(result.summary.identityAvailable, false);
  assert.equal(result.summary.failedMarkerDevices, 1);
  assert.equal(f.store.all('remediationEvidence').length, 0);
  assert.equal(f.graph.reads.filter((p) => p.includes('deviceRunStates')).length, 2);
});
test('device state collection enforces 50,000 rows and 500 pages', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  f.graph.states = Array.from({ length: 50001 }, () => state('healthy', output({ m: [] })));
  assert.equal((await f.service.collect(f.tenant)).summary.states, 50000);
  assert.equal(f.service.status(f.tenant).summary.truncated, true);
  f.advance(1800000);
  const request = f.graph.request.bind(f.graph);
  let pages = 0;
  f.graph.request = async (...args) =>
    args[1].includes('deviceRunStates')
      ? {
          value: [],
          '@odata.nextLink':
            'https://graph.microsoft.com/beta/deviceManagement/deviceHealthScripts/' +
            f.service.status(f.tenant).script.id +
            '/deviceRunStates?page=' +
            ++pages,
        }
      : request(...args);
  const result = await f.service.collect(f.tenant);
  assert.equal(result.summary.pages, 500);
  assert.equal(result.summary.truncated, true);
});
test('pruning at 14 days retains anonymous effectiveness for 30 days', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  f.graph.states = [state('device', output({ re: { n: 1, l: iso(f.now() - 3600000) } }))];
  await f.service.collect(f.tenant);
  f.advance(15 * 86400000);
  f.grant();
  await f.service.reconcile(f.tenant);
  f.graph.states = [];
  await f.service.collect(f.tenant);
  assert.equal(f.store.all('remediationEvidence').length, 0);
  assert.equal(f.service.status(f.tenant).effectiveness.attempted, 1);
  f.advance(16 * 86400000);
  f.grant();
  await f.service.reconcile(f.tenant);
  await f.service.collect(f.tenant);
  assert.equal(f.service.status(f.tenant).effectiveness.attempted, 0);
});
test('effectiveness requires a later ok marker after reeval, ignores partial facts and deduplicates observations', () => {
  const at = Date.parse('2026-10-01T12:00:00Z');
  let evidence = remediationObservation(
    null,
    parseRemediationOutput(JSON.stringify(output({ re: { n: 1, l: iso(at - 3600000) } }))),
    iso(at),
  );
  const ok = (re) =>
    parseRemediationOutput(JSON.stringify(output({ m: [marker({ s: 'o' })], re })));
  evidence = remediationObservation(evidence, ok({ n: 1, l: iso(at - 1) }), iso(at + 1000));
  assert.equal(evidence.recoveredAt, null);
  const recovered = remediationObservation(
    evidence,
    ok({ n: 2, l: iso(at + 2000) }),
    iso(at + 3000),
  );
  assert.equal(recovered.recoveredAt, iso(at + 3000));
  assert.deepEqual(Object.keys(recovered.outcomes), [markerId]);
  assert.deepEqual(Object.keys(recovered.history[0].states), [markerId]);
  assert.equal(
    remediationObservation(recovered, ok({ n: 2, l: iso(at + 2000) }), iso(at + 3000)),
    recovered,
  );
  assert.equal(remediationEffectiveness([recovered], at + 4000).rate, null);
  assert.equal(remediationEffectiveness([recovered], at + 4000).detail, 'not enough data');
  assert.equal(remediationEffectiveness(Array(5).fill(recovered), at + 4000).rate, 1);
  const partial = remediationObservation(
    null,
    parseRemediationOutput(JSON.stringify(output({ re: { n: 1, l: iso(at - 1), rb: 1 } }))),
    iso(at),
  );
  assert.equal(remediationEffectiveness([partial], at + 4000).attempted, 0);
});
test('directory changes during collection abort storage and hide earlier evidence', async (t) => {
  const f = fixture(t);
  await f.service.reconcile(f.tenant);
  f.graph.states = [state()];
  await f.service.collect(f.tenant);
  f.advance(1800000);
  f.graph.hook = async ({ path }) => {
    if (path.includes('deviceRunStates'))
      f.store.put('tenant', { ...f.tenant, directoryId: 'another-directory' });
  };
  await f.service.collect(f.tenant);
  assert.equal(f.service.status(f.tenant).summary, null);
  assert.equal(
    f.store.get('remediationEvidence', 'customer:device').collectedAt,
    '2026-10-01T12:00:00.000Z',
  );
});
test('tick prunes expired evidence across old directories even while off, disconnected or backed off', async (t) => {
  const f = fixture(t, 'off');
  f.store.put('remediationEvidence', {
    id: 'customer:old',
    tenantId: f.tenant.id,
    directoryId: 'old-directory',
    collectedAt: iso(f.now() - 15 * 86400000),
  });
  f.store.put('remediationEvidence', {
    id: 'customer:recent',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    collectedAt: iso(f.now()),
  });
  f.store.put('tenant', { ...f.tenant, connectionStatus: 'error' });
  await f.service.tick();
  assert.equal(f.store.get('remediationEvidence', 'customer:old'), null);
  assert.ok(f.store.get('remediationEvidence', 'customer:recent'));
  assert.equal(f.graph.reads.length, 0);
  assert.equal(f.graph.writes.length, 0);
});
test('device evidence upgrades unknown Intune codes, corroborates probable and never downgrades known codes', (t) => {
  const f = fixture(t),
    reporting = new DeviceReporting(f.store, f.graph, { now: f.now }),
    health = new UpdateHealth(f.store, { deviceReporting: reporting, now: f.now });
  f.store.put('recipe', { ...application, tenantId: f.tenant.id });
  f.store.put('publication', {
    id: 'pub',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId,
    appId: 'app',
    version: '2.0',
  });
  const report = (code) =>
    f.store.put('deploymentTelemetry', {
      id: JSON.stringify([f.tenant.id, 'app']),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      appId: 'app',
      name: 'Example app',
      requiredVersion: '2.0',
      collectedAt: iso(f.now()),
      complete: true,
      appStatus: 'available',
      devices: {
        complete: true,
        rows: [{ deviceId: 'device', state: 'failed', reportedAt: iso(f.now()), errorCode: code }],
      },
      users: { rows: [], complete: true },
      assignments: { rows: [], complete: true },
    });
  const evidence = (code, extra = {}) =>
    f.store.put('remediationEvidence', {
      id: 'customer:device',
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      lastStateUpdateAt: iso(f.now()),
      markers: [{ markerId, state: 'failed', version: '2.0', exitCode: code }],
      ...extra,
    });
  report(12345);
  evidence(69050);
  health.evaluate(f.tenant);
  let issue = health.issues(f.tenant).find((i) => i.deviceCount);
  assert.equal(issue.class, 'detection');
  assert.equal(issue.classification.confidence, 'confirmed');
  assert.deepEqual(issue.evidenceLabels, ['intune-reported', 'device-reported']);
  assert.equal(issue.deviceReported.classes.detection, 1);
  const mail = renderNotificationEmail(
    { type: 'update-health.issue', resourceId: issue.id, occurredAt: iso(f.now()) },
    notificationEmailContext(f.store, f.tenant, {
      type: 'update-health.issue',
      resourceId: issue.id,
      occurredAt: iso(f.now()),
    }),
  );
  assert.match(mail.text, /intune-reported \+ device-reported/);
  assert.match(mail.text, /Latest device evidence/);
  report(1603);
  evidence(12345);
  health.evaluate(f.tenant);
  issue = health.issues(f.tenant).find((i) => i.deviceCount);
  assert.equal(issue.class, 'installer');
  assert.equal(issue.deviceReported.classes.unknown, 1);
  report(0x87d300c9);
  evidence(0x87d300c9 | 0);
  health.evaluate(f.tenant);
  issue = health.issues(f.tenant).find((i) => i.deviceCount);
  assert.equal(issue.class, 'timeout');
  assert.equal(issue.classification.confidence, 'confirmed');
  report(12345);
  evidence(69050, { directoryId: 'other' });
  health.evaluate(f.tenant);
  issue = health.issues(f.tenant).find((i) => i.deviceCount);
  assert.equal(issue.class, 'unknown');
  assert.equal(issue.deviceReported, null);
});
test('tick reconciles and collects at bounded intervals, detects app and required-assignment changes', async (t) => {
  const f = fixture(t);
  f.settings('repair', 'targeted');
  await f.service.tick();
  assert.equal(f.service.status(f.tenant).state, 'active');
  const reads = f.graph.reads.length;
  await f.service.tick();
  assert.equal(f.graph.reads.length, reads);
  f.store.put('publication', { id: 'pub', tenantId: f.tenant.id, appId: 'app' });
  await f.service.tick();
  f.graph.appAssignments.set('app', [
    {
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
    },
  ]);
  f.advance(1800000);
  await f.service.tick();
  assert.equal(f.service.status(f.tenant).assignments.count, 1);
  const at = f.service.status(f.tenant).lastReconciledAt;
  f.advance(21600000);
  await f.service.tick();
  assert.notEqual(f.service.status(f.tenant).lastReconciledAt, at);
});
test('tick serves at most three customers fairly, honors persisted backoff and never throws', async (t) => {
  const f = fixture(t);
  const calls = [];
  for (let i = 1; i < 5; i++) {
    const tenant = f.store.put('tenant', { ...f.tenant, id: 'customer-' + i });
    f.store.put('permissionCheck', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      connectionFingerprint: connectionFingerprint(tenant),
      checkedAt: iso(f.now()),
      roles: [remediationPermission],
    });
  }
  const reconcile = f.service.reconcile.bind(f.service);
  f.service.reconcile = (tenant, options) => {
    calls.push(tenant.id);
    return reconcile(tenant, options);
  };
  await f.service.tick();
  assert.equal(calls.length, 3);
  await f.service.tick();
  assert.equal(new Set(calls).size, 5);
  f.graph.failure = Error('Offline');
  f.advance(21600000);
  await f.service.tick();
  const count = f.graph.reads.length;
  const restarted = new Remediations(f.store, f.graph, { permissions: f.permissions, now: f.now });
  await restarted.tick();
  assert.ok(f.graph.reads.length <= count + 2); // Only the remaining customers may be attempted.
  const broken = new Remediations(f.store, f.graph, { permissions: f.permissions, now: f.now });
  broken.publications = () => {
    throw Error('fixture');
  };
  await broken.tick();
});
test('worker catches even an injected service failure without breaking the control loop', async (t) => {
  const f = fixture(t),
    worker = new Worker(f.store, f.graph, '.', '.');
  worker.rings = async () => {};
  worker.remediations = {
    tick: async () => {
      throw Error('Injected failure');
    },
  };
  await worker.controlTick();
  assert.equal(worker.controlBusy, false);
  assert.ok(f.store.events('').some((e) => e.action === 'remediation.tick.failed'));
});
test('blocked/error attention waits an hour, needs-permission is not duplicated, notification observes state changes', (t) => {
  const f = fixture(t),
    attention = new Attention(f.store, { now: f.now });
  const notifications = new Notifications(f.store, f.graph, Buffer.alloc(32), { now: f.now });
  notifications.save(
    f.tenant.id,
    {
      ...notifications.config(f.tenant.id),
      enabled: true,
      events: notificationEvents,
      destinations: [
        {
          id: 'sink',
          name: 'Fixture',
          type: 'webhook',
          url: 'https://example.com/events',
          enabled: true,
        },
      ],
    },
    'admin',
  );
  const status = (state) =>
    f.store.put('remediationState', {
      id: f.tenant.id,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      state,
      detail: 'License required',
      statusChangedAt: iso(f.now() - 3600001),
    });
  status('blocked');
  assert.equal(
    attention.forTenant(f.tenant.id).find((i) => i.kind === 'remediation').action.tab,
    'settings',
  );
  notifications.observe(f.tenant);
  notifications.observe(f.tenant);
  assert.equal(f.store.all('notificationEvent').length, 1);
  const event = f.store.all('notificationEvent')[0];
  assert.equal(event.type, 'remediation.blocked');
  assert.match(notificationPayload('webhook', event).text, /Update health scripts are blocked/);
  assert.match(
    renderNotificationEmail(event, notificationEmailContext(f.store, f.tenant, event)).text,
    /Update health scripts are blocked/,
  );
  status('active');
  notifications.observe(f.tenant);
  status('blocked');
  notifications.observe(f.tenant);
  const events = f.store.all('notificationEvent');
  assert.equal(events.filter(({ type }) => type === 'remediation.blocked').length, 2);
  const recovered = events.find(({ type }) => type === 'remediation.recovered');
  assert.equal(recovered.correlationId, event.correlationId);
  status('needs-permission');
  assert.equal(attention.forTenant(f.tenant.id).filter((i) => i.kind === 'remediation').length, 0);
  status('error');
  assert.equal(attention.forTenant(f.tenant.id).filter((i) => i.kind === 'remediation').length, 1);
  f.store.put('tenant', { ...f.tenant, directoryId: 'other' });
  assert.equal(attention.forTenant(f.tenant.id).filter((i) => i.kind === 'remediation').length, 0);
});
