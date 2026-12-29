import test from 'node:test';
import assert from 'node:assert/strict';
import { jobNeedsAttention } from '../server/attention.js';
import { SourceFailureError } from '../server/source-failures.js';
import { fixture0451, day } from './source-fix4-fixture.js';

const workflows = {
  campaign: { campaignId: 'camp-1' },
  managedCampaign: { managedCampaign: true },
  mspBulk: { mspBulkTargetId: 'bulk-target' },
  guided: { guidedId: 'guided-1' },
};
const ownership = ['sourceIssueId', 'sourceIssueFingerprint', 'sourceIssueCountedFingerprint'];

for (const [shape, payload] of Object.entries(workflows)) {
  test(`FIX5 F1 ${shape} source failure is visible and unowned after a later plain success`, async (t) => {
    const f = fixture0451(t, 'uncoded', { jobs: false });
    if (payload.guidedId) {
      f.store.put('deploymentFlow', {
        id: payload.guidedId,
        tenantId: 'customer',
        status: 'active',
      });
      f.worker.guidedDeployment = { guard() {} };
    }
    f.fail(() => new SourceFailureError('Connection closed', { code: 'UPSTREAM_NETWORK' }));
    const job = f.worker.enqueue(
      'discover',
      'customer',
      {
        recipeId: f.recipe.id,
        discoveryKey: f.key,
        ...payload,
      },
      'operator',
    );
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'failed');
    assert.notEqual(failed.retry?.state, 'waiting');
    for (const field of ownership) assert.equal(failed[field], undefined, field);
    assert.equal(jobNeedsAttention(failed), true);
    f.fail(null);
    f.advance(day);
    await f.run();
    await f.heal();
    assert.deepEqual(f.store.get('job', job.id), failed);
  });

  test(`FIX5 F1 frozen 0.45.1 ${shape} ownership cleanup preserves outcome and issue`, async (t) => {
    const f = fixture0451(t, shape);
    const old = f.history.job[0];
    assert.equal(old.code, 'NO_COMPATIBLE_VARIANT');
    assert.ok(old.sourceIssueFingerprint);
    // Class migration is independently covered; this assertion isolates ownership cleanup.
    const issue = { ...f.history.sourceIssue[0], class: 'decision' };
    f.store.db
      .prepare('UPDATE records SET body=? WHERE kind=? AND id=?')
      .run(JSON.stringify(issue), 'sourceIssue', issue.id);
    await f.heal();
    const { sourceIssueFingerprint, ...expected } = old;
    assert.deepEqual(f.store.get('job', old.id), expected);
    assert.equal(jobNeedsAttention(f.store.get('job', old.id)), true);
    assert.deepEqual(f.store.get('sourceIssue', issue.id), issue);
    const revision = f.store.revision;
    f.advance(6 * 60000);
    await f.heal();
    assert.equal(f.store.revision, revision);
    await f.run();
    assert.deepEqual(f.store.get('job', old.id), expected);
  });
}

test('FIX5 F1 dismissed frozen 0.45.1 guided failure keeps its ownership and original bytes', async (t) => {
  const f = fixture0451(t, 'guidedDismissed');
  await f.heal();
  assert.deepEqual(f.store.get('job', f.history.job[0].id), f.history.job[0]);
});
