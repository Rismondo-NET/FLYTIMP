import test from 'node:test';
import assert from 'node:assert/strict';
import { healSourceFailures } from '../server/source-issues.js';
import { fixture, at, day } from './source-fix3-fixture.js';

test('FIX3 F5 20000 production-shaped jobs use one per-pass job read with a bounded cursor and idempotence', async (t) => {
  const f = fixture(t);
  f.store.transaction(() => {
    for (let i = 0; i < 20000; i++)
      f.legacy(`history-${String(i).padStart(5, '0')}`, {
        tenantId: i % 2 ? 'other' : 'customer',
        payload: { recipeId: 'profile', discoveryKey: i % 3 ? f.key : 'obsolete', scheduled: true },
      });
  });
  f.success();
  const all = f.store.all.bind(f.store),
    reads = [];
  f.store.all = (kind, tenant) => {
    if (kind === 'job') reads.push(tenant ?? '*');
    return all(kind, tenant);
  };
  const state = {};
  const first = await healSourceFailures(f.store, { state });
  assert.equal(first.scanned, 100);
  assert.equal(
    reads.length,
    1,
    'one snapshot covers all tenants; never re-read jobs per eligible row',
  );
  const cursor = state.cursor;
  f.advance(5 * 60000);
  reads.length = 0;
  const second = await healSourceFailures(f.store, { state });
  assert.equal(second.scanned, 100);
  assert.notEqual(state.cursor, cursor);
  assert.equal(reads.length, 1);
  const revision = f.store.revision;
  reads.length = 0;
  await healSourceFailures(f.store, { state });
  assert.equal(reads.length, 0, 'five-minute guard prevents a second pass');
  assert.equal(f.store.revision, revision);
});

for (const proof of ['success', 'decision-read'])
  for (const change of ['delete', 'changed'])
    test(`FIX3 F5 indexed ${proof} proof is revalidated after ${change} during await (0.45.2-shape read control)`, async (t) => {
      const f = fixture(t);
      const old = f.legacy('old', proof === 'decision-read' ? { code: 'ECONNRESET' } : {});
      let proofJob;
      if (proof === 'success') proofJob = f.success().job;
      else {
        const e = f.decision();
        proofJob = f.legacy('read', {
          code: e.code,
          error: e.message,
          sourceEvidence: e.sourceEvidence,
          startedAt: at(-day),
          finishedAt: at(-day + 30),
        });
      }
      await healSourceFailures(f.store, {
        state: {},
        beforeWrite: async ({ job }) => {
          if (job.id !== old.id) return;
          if (change === 'delete') f.store.remove('job', proofJob.id);
          else f.store.put('job', { ...f.store.get('job', proofJob.id), status: 'interrupted' });
        },
      });
      assert.equal(f.store.get('job', old.id).status, 'failed');
      assert.equal(f.store.get('job', old.id).recoveryReason, undefined);
    });
