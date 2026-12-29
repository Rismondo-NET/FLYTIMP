import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceFailureError } from '../server/source-failures.js';
import { lifecycleFixture, drain } from './source-fix6-fixture.js';

test('FIX7 x1 realthen ending preserves the real message on both job and issue', async (t) => {
  const f = lifecycleFixture(t);
  f.add('real');
  f.setMode('real', 'network');
  const job = f.worker.queueDiscovery('customer', 'real', { scheduled: true }, 'automatic');
  await f.worker.run(job);
  const real = f.store.get('job', job.id);
  assert.equal(real.sourceFailure.code, 'ECONNRESET');
  await drain(f, () =>
    f.upstream.hold('raw.githubusercontent.com', 6 * 3600000, {
      code: 'UPSTREAM_HTTP',
      httpStatus: 429,
    }),
  );
  const failed = f.store.get('job', job.id);
  assert.equal(failed.sourceReadFailed, true);
  assert.ok(failed.error.startsWith(real.error));
  assert.match(failed.error, /Upstream could not be reached\. The host was then paused/);
  assert.match(failed.error, /host was then paused until the retry window ended/i);
  assert.doesNotMatch(failed.error, /check could not run|next scheduled check|Waiting to retry/i);
  assert.equal(f.store.get('sourceIssue', failed.sourceIssueId).message, failed.error);
  assert.equal(failed.retry.lastError, real.error);
});

for (const enabled of [false, true])
  test(`FIX7 deferral-only ending ${enabled ? 'with' : 'without'} enabled schedule is factual`, async (t) => {
    const f = lifecycleFixture(t);
    f.add('paused');
    f.store.put('subscription', {
      id: 'customer:paused',
      tenantId: 'customer',
      recipeId: 'paused',
      enabled,
    });
    f.upstream.hold('raw.githubusercontent.com', 6 * 3600000, {
      code: 'UPSTREAM_HTTP',
      httpStatus: 429,
    });
    const job = f.worker.queueDiscovery('customer', 'paused', {}, 'operator');
    await drain(f, () =>
      f.upstream.hold('raw.githubusercontent.com', 6 * 3600000, {
        code: 'UPSTREAM_HTTP',
        httpStatus: 429,
      }),
    );
    const failed = f.store.get('job', job.id);
    assert.equal(failed.sourceReadFailed, false);
    assert.match(failed.error, /stayed paused for the whole retry window.*check could not run/i);
    assert.equal(/next scheduled check/i.test(failed.error), enabled);
    assert.equal(/Check now/.test(failed.error), !enabled);
  });

for (const seed of [0, 0.37, 0.5, 0.99, 1])
  test(`FIX7 x8 5.5-hour hold retains a retry slot at jitter seed ${seed}`, async (t) => {
    const f = lifecycleFixture(t);
    f.add('slot');
    f.worker.random = () => seed;
    const start = f.now(),
      deadline = start + 6 * 3600000;
    f.upstream.hold('raw.githubusercontent.com', 5.5 * 3600000, {
      code: 'UPSTREAM_HTTP',
      httpStatus: 429,
    });
    const job = f.worker.queueDiscovery('customer', 'slot', { scheduled: true }, 'automatic');
    await f.worker.run(job);
    const waiting = f.store.get('job', job.id);
    assert.equal(waiting.status, 'queued', 'must not fail at minute zero');
    assert.ok(Date.parse(waiting.notBefore) >= start + 5.5 * 3600000);
    assert.ok(Date.parse(waiting.notBefore) <= deadline);
    assert.equal(f.store.all('sourceIssue').length, 0);
    await drain(f);
    assert.equal(
      f.store.get('job', job.id).status,
      'succeeded',
      'slot including the deadline permits a late pickup read',
    );
    assert.ok(f.calls.length > 0);
  });

test('FIX7 backoff can use the deadline slot while a hold beyond it exhausts', async (t) => {
  const f = lifecycleFixture(t),
    recipe = f.add('edge');
  const job = f.worker.queueDiscovery('customer', recipe.id, {}, 'operator');
  const error = new SourceFailureError('Reset', {
    code: 'ECONNRESET',
    host: 'metadata.example.test',
  });
  const deadline = f.now() + 60000;
  const near = {
    ...job,
    retry: {
      state: 'waiting',
      attempts: 1,
      firstFailedAt: new Date(deadline - 6 * 3600000).toISOString(),
      deadline: new Date(deadline).toISOString(),
    },
  };
  const outcome = f.worker.discoveryFailure(near, error);
  assert.equal(outcome.waiting, true);
  assert.equal(Date.parse(outcome.job.notBefore), deadline);
  f.store.put('job', { ...outcome.job, status: 'queued' });
  await drain(f);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
  assert.equal(f.calls.length, 2);
  f.setTime(deadline - 60000);
  f.upstream.hold('metadata.example.test', 2 * 60000);
  assert.equal(f.worker.discoveryFailure(near, error).waiting, false);
});

for (const realFailure of [false, true])
  test(`FIX7 completion ${realFailure ? 'keeps a real earlier attempt' : 'drops a deferred earlier attempt'}`, async (t) => {
    const f = lifecycleFixture(t);
    f.add('completion');
    if (realFailure) f.setMode('completion', 'network');
    else
      f.upstream.hold('raw.githubusercontent.com', 60000, {
        code: 'UPSTREAM_HTTP',
        httpStatus: 429,
      });
    const job = f.worker.queueDiscovery('customer', 'completion', {}, 'operator');
    await f.worker.run(job);
    const waiting = f.store.get('job', job.id);
    assert.equal(waiting.sourceReadFailed, realFailure);
    const earlier = waiting.retry.lastError;
    f.setMode('completion', 'ok');
    await drain(f);
    const succeeded = f.store.get('job', job.id);
    assert.equal(succeeded.status, 'succeeded');
    assert.equal(succeeded.error, undefined);
    assert.equal(succeeded.retry.lastError, realFailure ? earlier : undefined);
  });

test('FIX7 no-read completion cannot create an earlier-attempt retry history', (t) => {
  const f = lifecycleFixture(t),
    recipe = f.add('no-retry-history');
  const job = f.store.put('job', {
    ...f.worker.queueDiscovery('customer', recipe.id, {}, 'operator'),
    status: 'running',
    attemptId: 'first',
    sourceReadFailed: false,
    error: 'Source checks are paused. Waiting to retry.',
    retry: undefined,
  });
  const completed = f.worker.attempts.completeDiscoverJob(job, { version: '1.0.0' });
  assert.equal(completed.status, 'succeeded');
  assert.equal(completed.error, undefined);
  assert.equal(completed.retry, undefined);
});

test('discovery recovery preserves a newer same-attempt retry checkpoint', (t) => {
  const f = lifecycleFixture(t),
    recipe = f.add('retry-checkpoint');
  const job = f.store.put('job', {
    ...f.worker.queueDiscovery('customer', recipe.id, {}, 'operator'),
    status: 'running',
    attemptId: 'first',
    retry: { state: 'waiting', attempts: 1 },
  });
  f.store.put('job', { ...job, retry: { state: 'waiting', attempts: 2, lastError: 'latest' } });
  const completed = f.worker.attempts.completeDiscoverJob(
    { ...job, retry: { ...job.retry, state: 'recovered' } },
    {},
  );
  assert.deepEqual(completed.retry, { state: 'recovered', attempts: 2, lastError: 'latest' });
});
