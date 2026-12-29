import test from 'node:test';
import assert from 'node:assert/strict';
import { fixFixture } from './update-health-fixes-fixture.js';
import {
  runningAppSettings,
  dismissRunningAppNotice,
  saveRunningAppSettings,
} from '../server/running-app-settings.js';
import { runningAppCodeDefaults } from '../server/running-app-defaults.js';

function heldFixture(t) {
  const f = fixFixture(t, 'auto-apply');
  // The complete-key proof is exercised with real Worker/PackageRevisions in
  // running-app-build-defaults.test.js. Here isolate the durable decision lifecycle.
  f.service.runningAppNoticeHold = () => runningAppSettings(f.store, f.tenant).notice;
  return f;
}

test('notice-held fixes stay visible and manually approvable before acknowledgment', (t) => {
  const f = heldFixture(t);
  const fix = f.propose();
  assert.equal(fix.status, 'proposed');
  assert.equal(fix.autoApproved, false);
  assert.equal(fix.runningAppNoticeHeld, true);
  assert.match(fix.autoReason, /Running applications.*notice/i);
  assert.equal(f.service.resumeNoticeHeld(f.tenant, f.issue, fix), false);
  const approved = f.service.decide(f.tenant, fix.id, 'operator', f.expected, 'approved');
  assert.equal(approved.status, 'approved');
  assert.equal(approved.autoApproved, false);
  assert.equal(approved.runningAppNoticeHeld, false);
});

test('acknowledgment resumes only the unchanged notice-held automatic proposal', (t) => {
  for (const acknowledgement of ['dismiss', 'save']) {
    const f = heldFixture(t),
      fix = f.propose();
    if (acknowledgement === 'dismiss') dismissRunningAppNotice(f.store, f.tenant, 'operator');
    else
      saveRunningAppSettings(
        f.store,
        f.tenant,
        {
          revision: 0,
          expectedDirectoryId: f.tenant.directoryId,
          setting: { ...runningAppCodeDefaults },
        },
        'operator',
      );
    assert.equal(f.service.resumeNoticeHeld(f.tenant, f.issue, fix), true, acknowledgement);
    const resumed = f.store.get('updateHealthFix', fix.id, f.tenant.id);
    assert.equal(resumed.status, 'approved');
    assert.equal(resumed.autoApproved, true);
    assert.equal(resumed.runningAppNoticeHeld, false);
    assert.equal(resumed.approvedBy, 'scheduler');
    assert.deepEqual(resumed.plan, fix.plan);
  }
});

test('acknowledgment never broadens other reviews or resumes changed notice-held evidence', (t) => {
  for (const change of [
    'plan',
    'fingerprint',
    'directory',
    'other-review',
    'workflow',
    'expired',
  ]) {
    const f = heldFixture(t),
      fix = f.propose();
    dismissRunningAppNotice(f.store, f.tenant, 'operator');
    let candidate = fix,
      issue = f.issue;
    if (change === 'plan') f.preview.revision = 'b'.repeat(64);
    if (change === 'fingerprint') issue = { ...issue, fingerprint: 'changed' };
    if (change === 'directory') candidate = { ...fix, directoryId: 'changed' };
    if (change === 'other-review') candidate = { ...fix, runningAppNoticeHeld: false };
    if (change === 'workflow')
      f.store.put('updateHealthPolicy', {
        ...f.store.get('updateHealthPolicy', f.tenant.id, f.tenant.id),
        fixWorkflow: 'approve-first',
      });
    if (change === 'expired') f.advance(8 * 86400000);
    assert.equal(f.service.resumeNoticeHeld(f.tenant, issue, candidate), false, change);
    assert.equal(f.store.get('updateHealthFix', fix.id, f.tenant.id).status, 'proposed');
  }
});
