import test from 'node:test';
import assert from 'node:assert/strict';
import { jobNeedsAttention } from '../server/attention.js';
import { fixture, day, at, stopped, limited } from './source-fix3-fixture.js';

test('FIX3 F1 exact 0.45.1 Greenshot, Corsair and recover() interruption heal from a 21ms later finish without checkedBy', async (t) => {
  const f = fixture(t);
  f.legacy('Greenshot');
  f.legacy('Corsair', { error: limited });
  f.legacy('interrupted', { status: 'interrupted', finishedAt: undefined, error: stopped });
  const { release } = f.success();
  assert.equal(Object.hasOwn(release, 'checkedBy'), false);
  for (const id of ['Greenshot', 'Corsair', 'interrupted']) {
    const row = f.store.get('job', id);
    for (const field of ['code', 'sourceReadFailed', 'sourceFailure', 'sourceEvidence'])
      assert.equal(Object.hasOwn(row, field), false, `${id}.${field}`);
  }
  assert.equal(Object.hasOwn(f.store.get('job', 'interrupted'), 'finishedAt'), false);
  await f.heal();
  for (const id of ['Greenshot', 'Corsair', 'interrupted']) {
    const row = f.store.get('job', id);
    assert.equal(row.status, 'recovered', id);
    assert.equal(row.recoveryReason, 'laterSuccess');
    assert.equal(row.recoveredBy, 'success');
    assert.equal(jobNeedsAttention(row), false);
    assert.equal(row.sourceIssueId, undefined);
  }
  const revision = f.store.revision;
  await f.heal();
  assert.equal(f.store.revision, revision);
  assert.equal(f.store.all('sourceIssue').length, 0);
});

for (const proof of ['checkedBy', 'interval', 'later-start'])
  test(`FIX3 F1 ${proof === 'checkedBy' ? '0.45.2-shape' : '0.45.1-shape'} stored ${proof} proof recovers without equal millisecond timestamps`, async (t) => {
    const f = fixture(t);
    f.legacy('old');
    if (proof === 'checkedBy')
      f.success({ startedAt: at(-4 * day) }, { checkedBy: 'success', checkedAt: at(day) });
    if (proof === 'interval') f.success({ startedAt: at(-4 * day), finishedAt: at(-5000) });
    if (proof === 'later-start') f.success({ startedAt: at(day), finishedAt: at(day + 21) });
    await f.heal();
    assert.equal(f.store.get('job', 'old').status, 'recovered');
    assert.equal(f.store.get('job', 'old').recoveredBy, 'success');
  });

for (const mismatch of [
  'before',
  'outside-tolerance',
  'key',
  'customer',
  'profile',
  'build-after',
  'force',
  'rebuild',
  'guided',
  'campaign',
  'msp-bulk',
  'no-result',
  'failed',
])
  test(`FIX3 F1 0.45.1 legacy recovery rejects ${mismatch} proof`, async (t) => {
    const f = fixture(t),
      old = f.legacy('old');
    const payload = { recipeId: 'profile', discoveryKey: f.key };
    const extra = {};
    if (mismatch === 'before')
      Object.assign(extra, { startedAt: at(-4 * day), finishedAt: at(-4 * day + 21) });
    if (mismatch === 'outside-tolerance')
      Object.assign(extra, { startedAt: at(-4 * day), finishedAt: at(-5001) });
    if (mismatch === 'key') payload.discoveryKey = 'different-key';
    if (mismatch === 'customer') extra.tenantId = 'other';
    if (mismatch === 'profile') payload.recipeId = 'other';
    if (mismatch === 'build-after') payload.buildAfterDiscovery = true;
    if (mismatch === 'force') payload.forceBuild = true;
    if (mismatch === 'rebuild') payload.rebuildRevision = 'reviewed-revision';
    if (mismatch === 'guided') payload.guidedId = 'workflow';
    if (mismatch === 'campaign') payload.campaignId = 'campaign';
    if (mismatch === 'msp-bulk') payload.mspBulkTargetId = 'target';
    if (mismatch === 'no-result') extra.result = undefined;
    if (mismatch === 'failed') extra.status = 'failed';
    f.success({ ...extra, payload });
    await f.heal();
    assert.deepEqual(f.store.get('job', old.id), old);
  });
