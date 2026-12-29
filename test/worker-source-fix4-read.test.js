import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceFailureError } from '../server/source-failures.js';
import { discoveryKey } from '../server/domain.js';
import { jobNeedsAttention } from '../server/attention.js';
import { fixture0451, day } from './source-fix4-fixture.js';

for (const path of ['worker', 'heal'])
  test(`FIX4 F2 repro6b 0.45.1 decision without job evidence stays failed through ${path}`, async (t) => {
    const f = fixture0451(t, 'decisionDismissed');
    const old = f.history.job[0],
      issue = f.history.sourceIssue[0];
    assert.equal(old.sourceEvidence, undefined);
    await f.heal();
    const classified = f.store.get('sourceIssue', issue.id);
    f.fail(f.failure);
    if (path === 'worker') await f.run();
    else {
      // A completed 0.45.2 read carrying its actual source evidence; exclude worker recovery.
      f.store.put('job', {
        id: 'later-read',
        tenantId: 'customer',
        kind: 'discover',
        status: 'failed',
        payload: old.payload,
        code: issue.code,
        sourceEvidence: f.failure().sourceEvidence,
        finishedAt: new Date(f.now()).toISOString(),
      });
      f.advance(6 * 60000);
      await f.heal();
    }
    assert.equal(f.store.get('job', old.id).status, 'failed');
    const current = f.store.get('sourceIssue', issue.id);
    assert.equal(current.fingerprint, classified.fingerprint);
    assert.equal(current.dismissedAt, classified.dismissedAt);
    assert.equal(current.dismissedBy, classified.dismissedBy);
    if (path === 'heal') assert.deepEqual(current, classified);
  });
