import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fixture, greenshotPair, at } from './update-code-fixture.js';
import { updateMarkerId } from '../server/reuse.js';
import { Attention } from '../server/attention.js';
import { notificationEmailContext } from '../server/notification-email.js';

const identity = (issue) =>
  Object.fromEntries(
    [
      'id',
      'class',
      'fingerprint',
      'incidentId',
      'incidentStartedAt',
      'status',
      'dismissedAt',
      'dismissedBy',
      'firstSeenAt',
      'classification',
    ].map((key) => [key, issue[key]]),
  );
const lifecycleAudits = (f) =>
  f.store
    .events(f.tenant.id)
    .filter((event) => /updateHealth.issue.(raised|resolved)$/.test(event.action));
// Generated with the exact 0.45.1 archive's services and catalogue, using this fixture.
const baseRecords = JSON.parse(
  readFileSync(new URL('./update-code-base-records.json', import.meta.url), 'utf8'),
);

test('open and dismissed Greenshot-shaped pair survives ten catalogue evaluation passes without lifecycle changes', (t) => {
  const f = fixture(t);
  const [first, second] = greenshotPair(f);
  assert.deepEqual(f.store.all('updateHealthIssue'), baseRecords.initial);
  const before = f.store.all('updateHealthIssue').map(identity);
  const events = f.store.all('notificationEvent');
  for (let pass = 0; pass < 10; pass++) {
    f.evaluate();
    assert.deepEqual(
      f.store.all('updateHealthIssue'),
      baseRecords.evaluated,
      'persisted JSON equals 0.45.1 on every pass',
    );
    assert.deepEqual(f.store.all('updateHealthIssue').map(identity), before);
    assert.deepEqual(f.store.all('notificationEvent'), events, 'zero new notification events');
    assert.equal(
      lifecycleAudits(f).length,
      0,
      'explanation is neither recovery nor a raised incident',
    );
    for (const old of [first, second]) {
      const stored = f.store.get('updateHealthIssue', old.id);
      assert.equal(stored.deviceCount, 2);
      assert.equal(stored.reportingDeviceCount, 2);
      for (const key of ['classificationEvidenceKey', 'classificationFingerprint'])
        assert.equal(Object.hasOwn(stored, key), false);
      for (const view of [
        f.health.issues(f.tenant, true).find((r) => r.id === old.id),
        f.health.issue(f.tenant, old.id, true),
      ]) {
        assert.equal(view.class, 'unknown');
        assert.equal(view.classTitle, 'Access denied (0x80070005)');
        assert.equal(view.classification.confidence, 'unknown');
        assert.match(view.classification.explanation, /code alone cannot/i);
      }
      const email = notificationEmailContext(f.store, f.tenant, {
        type: 'update-health.issue',
        resourceId: old.id,
        tenantId: f.tenant.id,
      });
      assert.match(email.facts.find(([key]) => key === 'Failure class')[1], /Access denied/);
    }
    const home = new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .filter((r) => r.kind === 'updateHealth');
    assert.equal(home.length, 1, 'dismissed issue remains hidden');
    assert.match(home[0].detail, /Access denied/);
    assert.match(home[0].detail, /Intune also reports/);
    assert.ok(home[0].detail.length <= 240);
  }
  f.advance(1);
  f.report([['a', '0x80070005']]);
  f.store.put('deploymentTelemetry', {
    ...f.store.all('deploymentTelemetry')[0],
    id: JSON.stringify([f.tenant.id, second.appId]),
    appId: second.appId,
  });
  f.evaluate();
  assert.deepEqual(
    f.store.all('updateHealthIssue'),
    baseRecords.oneDeviceRecovered,
    'open and dismissed recovery writes equal 0.45.1',
  );
  assert.deepEqual(f.store.all('updateHealthIssue').map(identity), before);
  assert.deepEqual(f.store.all('notificationEvent'), events);
  assert.equal(lifecycleAudits(f).length, 0);
});

test('id-collision regression: Access denied keeps the unknown id beside a separate environment incident', (t) => {
  const f = fixture(t, { status: 'dismissed' });
  f.report([
    ['a', '0x80070005'],
    ['b', '0x80070DB1'],
  ]);
  f.evaluate();
  const environment = f.store.all('updateHealthIssue').find((r) => r.class === 'environment');
  const old = f.store.get('updateHealthIssue', f.original.id);
  assert.equal(old.class, 'unknown');
  assert.equal(old.status, 'dismissed');
  assert.equal(old.deviceCount, 1);
  assert.equal(environment.id, 'customer:app-hex:environment:2');
  assert.equal(environment.deviceCount, 1);
  for (let pass = 0; pass < 10; pass++) f.evaluate();
  assert.deepEqual(identity(f.store.get('updateHealthIssue', old.id)), identity(old));
  assert.deepEqual(
    identity(f.store.get('updateHealthIssue', environment.id)),
    identity(environment),
  );
  assert.equal(f.store.all('notificationEvent').length, 2);
});

test('same-class adoption regression: new unknown code changes the base fingerprint and incident in the existing row', (t) => {
  const f = fixture(t, { status: 'dismissed' });
  f.evaluate();
  f.report([
    ['a', '0x80070005'],
    ['b', '0x80070005'],
    ['new', '0x80070020'],
  ]);
  f.evaluate();
  const records = f.store.all('updateHealthIssue');
  assert.equal(records.length, 1);
  const saved = records[0];
  assert.equal(saved.id, f.original.id);
  assert.equal(saved.class, 'unknown');
  assert.equal(saved.status, 'open');
  assert.equal(saved.dismissedAt, null);
  assert.notEqual(saved.incidentId, f.original.incidentId);
  assert.notEqual(saved.fingerprint, f.original.fingerprint);
  assert.deepEqual(saved.codes, ['0x80070005', '0x80070020']);
  assert.equal(saved.deviceCount, 3);
  assert.equal(f.store.all('notificationEvent').length, 2);
});

test('leftover regression: recovered unknown issue resolves after the ordinary recovery hold', (t) => {
  const f = fixture(t);
  f.evaluate();
  f.advance(2);
  f.report([]);
  f.evaluate();
  const saved = f.store.get('updateHealthIssue', f.original.id);
  assert.equal(saved.status, 'resolved');
  assert.equal(saved.deviceCount, 0);
  assert.equal(saved.incidentId, f.original.incidentId);
  assert.equal(saved.resolutionReason, 'recovered');
  assert.equal(lifecycleAudits(f).filter((r) => r.action.endsWith('resolved')).length, 1);
  assert.equal(f.store.all('notificationEvent').length, 1);
});

test('retention regression: purging a dismissed issue uses the ordinary id on a later genuine incident', (t) => {
  const f = fixture(t, { status: 'dismissed' });
  f.evaluate();
  f.advance(91);
  f.health.retain(f.tenant);
  assert.equal(f.store.all('updateHealthIssue').length, 0);
  f.report([
    ['a', '0x80070005'],
    ['b', '0x80070005'],
  ]);
  f.evaluate();
  const saved = f.store.all('updateHealthIssue')[0];
  assert.equal(saved.id, f.original.id);
  assert.equal(saved.class, 'unknown');
  assert.equal(saved.status, 'open');
  assert.notEqual(saved.incidentId, f.original.incidentId);
  assert.equal(f.store.all('notificationEvent').length, 2);
});

test('marker order regression: row order leaves incident identity stable and later codes still change the fingerprint', (t) => {
  const f = fixture(t, { status: 'dismissed' });
  f.store.put('remediationEvidence', {
    id: 'customer:b',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    markersAt: at,
    markers: [
      { markerId: updateMarkerId(f.recipe), state: 'failed', version: '2', exitCode: 69041 },
    ],
  });
  let before;
  for (const rows of [
    [
      ['a', '0x80070005'],
      ['b', '0x80070005'],
    ],
    [
      ['b', '0x80070005'],
      ['a', '0x80070005'],
    ],
  ]) {
    f.report(rows);
    f.evaluate();
    const saved = f.store.all('updateHealthIssue').map(identity);
    if (before) assert.deepEqual(saved, before);
    before = saved;
  }
  assert.equal(f.store.all('updateHealthIssue').length, 2);
  f.report([
    ['a', '0x80070020'],
    ['b', '0x80070005'],
  ]);
  f.evaluate();
  const saved = f.store.get('updateHealthIssue', f.original.id);
  assert.equal(saved.status, 'open');
  assert.notEqual(saved.fingerprint, f.original.fingerprint);
  assert.equal(f.store.all('notificationEvent').length, 3);
});
