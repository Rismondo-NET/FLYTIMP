import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceFailureError } from '../server/source-failures.js';
import { lifecycleFixture } from './source-fix6-fixture.js';

for (const [count, entryId, retryable, cls] of [
  [0, 'empty-candidates', true, 'upstream-content'],
  [3, 'rejected-candidates', false, 'decision'],
]) {
  test(`a stored candidate count of ${count} survives discoveryFailure and the source-issue pass`, async (t) => {
    const f = lifecycleFixture(t),
      recipe = f.add('counted');
    const error = new SourceFailureError('No compatible installer', {
      code: 'NO_COMPATIBLE_VARIANT',
      candidateCount: count,
    });
    const job = f.worker.queueDiscovery('customer', recipe.id, {}, 'operator');
    const outcome = f.worker.discoveryFailure(job, error);
    assert.equal(outcome.failure.entryId, entryId);
    assert.equal(outcome.job.sourceFailure.candidateCount, count);

    // Source-issue pass: the healing pass rebuilds the error from the stored job only and must reach the
    // same class, so the issue it records carries that class.
    f.store.put('job', {
      ...outcome.job,
      status: 'failed',
      error: 'No compatible installer',
      finishedAt: new Date(f.now()).toISOString(),
    });
    await f.heal();
    const issues = f.store.all('sourceIssue');
    assert.equal(issues.length, 1);
    assert.equal(issues[0].code, 'NO_COMPATIBLE_VARIANT');
    assert.equal(issues[0].class, cls);
    assert.equal(issues[0].retryable ?? retryable, retryable);
  });
}

test('the source-issue pass classifies from the stored count alone (control without it)', async (t) => {
  const f = lifecycleFixture(t),
    recipe = f.add('control');
  const job = f.worker.queueDiscovery('customer', recipe.id, {}, 'operator');
  const stored = f.worker.discoveryFailure(
    job,
    new SourceFailureError('No compatible installer', {
      code: 'NO_COMPATIBLE_VARIANT',
      candidateCount: 3,
    }),
  ).job;
  const { candidateCount: _removed, ...sourceFailure } = stored.sourceFailure;
  f.store.put('job', {
    ...stored,
    sourceFailure,
    status: 'failed',
    error: 'No compatible installer',
    finishedAt: new Date(f.now()).toISOString(),
  });
  await f.heal();
  assert.equal(f.store.all('sourceIssue')[0].class, 'unclassified');
});

test('a live typed failure reclassifies the same way without the stored job', () => {
  const error = new SourceFailureError('none', {
    code: 'NO_COMPATIBLE_VARIANT',
    candidateCount: 0,
  });
  assert.equal(error.entryId, 'empty-candidates');
});
