import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, at } from './update-code-fixture.js';
import { updateMarkerId } from '../server/reuse.js';
import { classifyFailure } from '../server/update-failure-classes.js';
import { fixEligibility } from '../server/update-health-fixes.js';
import { fixFixture } from './update-health-fixes-fixture.js';

for (const status of ['open', 'dismissed'])
  test(`${status} unknown issue keeps its incident when one device recovers`, (t) => {
    const f = fixture(t, { status });
    f.evaluate();
    f.report([['a', '0x80070005']]);
    f.evaluate();
    const saved = f.store.get('updateHealthIssue', f.original.id);
    assert.equal(f.store.all('updateHealthIssue').length, 1);
    assert.equal(saved.status, status);
    assert.equal(saved.class, 'unknown');
    assert.equal(saved.fingerprint, f.original.fingerprint);
    assert.equal(saved.incidentId, f.original.incidentId);
    assert.equal(saved.dismissedAt, f.original.dismissedAt);
    assert.equal(saved.deviceCount, 1);
    assert.equal(f.store.all('notificationEvent').length, 1);
  });

for (const replace of [false, true])
  test(`twelve-device legacy sample ${replace ? 'with replacement devices' : 'unchanged'} uses normal code-based identity`, (t) => {
    const devices = 'abcdefghijkl'.split('');
    const f = fixture(t, { devices, status: 'dismissed' });
    f.report(
      (replace ? [...devices.slice(0, 10), 'replacement-k', 'replacement-l'] : devices).map(
        (id) => [id, '0x80070005'],
      ),
    );
    f.evaluate();
    const saved = f.store.get('updateHealthIssue', f.original.id);
    assert.equal(saved.incidentId, f.original.incidentId);
    assert.equal(saved.status, 'dismissed');
    assert.equal(saved.deviceCount, 12);
    assert.equal(f.store.all('updateHealthIssue').length, 1);
    assert.equal(f.store.all('notificationEvent').length, 1);
  });

test('ordinary unknown marker exit 5 does not reopen a dismissed unknown issue', (t) => {
  const f = fixture(t, { status: 'dismissed' });
  f.store.put('remediationEvidence', {
    id: 'customer:b',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    markersAt: at,
    markers: [{ markerId: updateMarkerId(f.recipe), state: 'failed', version: '2', exitCode: 5 }],
  });
  f.evaluate();
  const saved = f.store.get('updateHealthIssue', f.original.id);
  assert.equal(saved.incidentId, f.original.incidentId);
  assert.equal(saved.status, 'dismissed');
  assert.equal(saved.class, 'unknown');
  assert.equal(saved.deviceCount, 2);
  assert.equal(f.store.all('notificationEvent').length, 1);
});

test('a catalogued unknown cause has the same fix eligibility as an unmatched code and never auto-approves', (t) => {
  const f = fixFixture(t);
  const matched = classifyFailure({ errorHex: '0x80070005' });
  const unmatched = classifyFailure({ errorHex: '0x80070020' });
  const result = (classification) =>
    fixEligibility(
      f.tenant,
      {
        ...f.issue,
        class: classification.class,
        classification,
        recommendation: classification.remedy,
      },
      f.context(),
    );
  assert.equal(matched.class, 'unknown');
  assert.equal(matched.confidence, 'unknown');
  assert.deepEqual(result(matched), result(unmatched));
  assert.equal(result(matched).autoEligible, false);
  assert.equal(result(matched).autoReason, 'class-requires-review');
});
