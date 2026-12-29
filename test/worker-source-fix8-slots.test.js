import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { SourceFailureError } from '../server/source-failures.js';
import { join, resolve } from 'node:path';
import { lifecycleFixture, drain } from './source-fix6-fixture.js';

for (const seed of [0, 0.37, 0.5, 0.99])
  test(`FIX8 x8c drain honours a 5.5-hour hold slot at seed ${seed}`, async (t) => {
    const f = lifecycleFixture(t);
    f.add('slot');
    f.worker.random = () => seed;
    f.upstream.hold('raw.githubusercontent.com', 5.5 * 3600000, {
      code: 'UPSTREAM_HTTP',
      httpStatus: 429,
    });
    const job = f.worker.queueDiscovery('customer', 'slot', { scheduled: true }, 'automatic');
    await drain(f);
    const done = f.store.get('job', job.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(f.calls.length, 2, 'one discovery reads installer and locale metadata');
    assert.equal(done.retry.attempts, 1, 'the pause adds no new retry budget');
    assert.equal(done.sourceDeferred, undefined);
    assert.equal(f.store.all('sourceIssue').length, 0);
  });

async function cappedSlot(f) {
  f.add('late');
  const deadline = f.now() + 10 * 60000;
  f.setMode('late', 'network');
  let job = f.worker.queueDiscovery('customer', 'late', { scheduled: true }, 'automatic');
  job = f.store.put('job', {
    ...job,
    retry: {
      state: 'waiting',
      attempts: 1,
      class: 'transient',
      code: 'ECONNRESET',
      firstFailedAt: new Date(deadline - 6 * 3600000).toISOString(),
      deadline: new Date(deadline).toISOString(),
      lastError: 'Upstream could not be reached',
    },
  });
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  assert.equal(waiting.status, 'queued');
  assert.equal(Date.parse(waiting.notBefore), deadline);
  assert.equal(waiting.retry.attempts, 2);
  f.upstream.origins.clear();
  return waiting;
}

test('FIX8 x9 a recovered source is read at its capped deadline slot after due + 1 ms', async (t) => {
  const f = lifecycleFixture(t);
  const waiting = await cappedSlot(f);
  f.setMode('late', 'ok');
  const before = f.calls.length;
  await drain(f);
  assert.equal(f.store.get('job', waiting.id).status, 'succeeded');
  assert.equal(f.calls.length - before, 2);
});

test('FIX8 a retryable failure at the late deadline slot exhausts with real facts and no further slot', async (t) => {
  const f = lifecycleFixture(t);
  const waiting = await cappedSlot(f);
  let reads = 0;
  f.worker.catalogue.discover = async () => {
    reads++;
    throw Object.assign(Error('Recovered host still resets the connection'), {
      code: 'ECONNRESET',
      host: 'raw.githubusercontent.com',
    });
  };
  await drain(f);
  const failed = f.store.get('job', waiting.id);
  assert.equal(reads, 1);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(failed.retry.attempts, 3);
  assert.equal(failed.notBefore, undefined);
  assert.equal(failed.sourceReadFailed, true);
  assert.equal(failed.sourceFailure.code, 'ECONNRESET');
  assert.equal(failed.error, 'Recovered host still resets the connection');
  assert.equal(f.store.get('sourceIssue', failed.sourceIssueId).message, failed.error);
  assert.equal(f.store.get('sourceIssue', failed.sourceIssueId).occurrences, 1);
  await f.worker.tick();
  assert.equal(reads, 1, 'no extra slot after the final scheduled read');
});

test('FIX8 a stored slot beyond its deadline is exhausted without a read', async (t) => {
  const f = lifecycleFixture(t);
  const waiting = await cappedSlot(f);
  f.setMode('late', 'ok');
  f.store.put('job', {
    ...waiting,
    notBefore: new Date(Date.parse(waiting.retry.deadline) + 1).toISOString(),
    retry: {
      ...waiting.retry,
      slotAt: new Date(Date.parse(waiting.retry.deadline) + 1).toISOString(),
    },
  });
  const before = f.calls.length;
  await drain(f);
  const failed = f.store.get('job', waiting.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(f.calls.length, before);
});

test('FIX10 Check now overrides an expired legacy slot and reads once without a new budget', async (t) => {
  const f = lifecycleFixture(t);
  const waiting = await cappedSlot(f);
  f.setMode('late', 'ok');
  f.store.put('job', {
    ...waiting,
    notBefore: new Date(Date.parse(waiting.retry.deadline) + 1).toISOString(),
    retry: { ...waiting.retry, slotAt: undefined },
  });
  f.setTime(Date.parse(waiting.retry.deadline) + 10001);
  const promoted = f.worker.queueDiscovery('customer', 'late', {}, 'operator');
  assert.equal(promoted.retry.slotAt, null);
  const before = f.calls.length;
  await f.worker.run(promoted);
  assert.equal(f.store.get('job', waiting.id).status, 'succeeded');
  assert.equal(f.store.get('job', waiting.id).retry.attempts, waiting.retry.attempts);
  assert.equal(f.calls.length - before, 2);
});

test('FIX8 a hold still outlasting the deadline exhausts without a read', async (t) => {
  const f = lifecycleFixture(t);
  f.add('held');
  f.upstream.hold('raw.githubusercontent.com', 6 * 3600000, {
    code: 'UPSTREAM_HTTP',
    httpStatus: 429,
  });
  const job = f.worker.queueDiscovery('customer', 'held', { scheduled: true }, 'automatic');
  await drain(f, () =>
    f.upstream.hold('raw.githubusercontent.com', 6 * 3600000, {
      code: 'UPSTREAM_HTTP',
      httpStatus: 429,
    }),
  );
  const failed = f.store.get('job', job.id);
  assert.equal(f.calls.length, 0);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.sourceReadFailed, false);
  assert.equal(failed.sourceDeferred, true);
  assert.match(failed.error, /stayed paused for the whole retry window.*check could not run/i);
});

for (const lateness of [10000, 2 * 3600000, 2 * 86400000])
  test(`FIX8 ordinary tick honours its stored slot after ${lateness} ms of queue latency`, async (t) => {
    const f = lifecycleFixture(t);
    const waiting = await cappedSlot(f);
    f.setMode('late', 'ok');
    f.worker.busy = true;
    f.setTime(Date.parse(waiting.notBefore) + 1);
    await f.worker.tick();
    assert.equal(f.store.get('job', waiting.id).status, 'queued');
    f.advance(lateness);
    f.worker.busy = false;
    const before = f.calls.length;
    await f.worker.tick();
    const done = f.store.get('job', waiting.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.retry.attempts, 2);
    assert.equal(f.calls.length - before, 2);
  });

for (const status of ['queued', 'running'])
  test(`FIX8 service restart preserves a legitimate ${status} deadline slot for late pickup`, async (t) => {
    let originalClosed = false;
    const f = lifecycleFixture({
      after: (close) =>
        t.after(() => {
          if (!originalClosed) close();
        }),
    });
    const waiting = await cappedSlot(f);
    f.store.put('job', { ...waiting, status });
    f.setMode('late', 'ok');
    f.store.close();
    originalClosed = true;
    f.setTime(Date.parse(waiting.notBefore) + 10001);
    const store = new Store(join(f.dir, 'db.sqlite'), { now: f.now });
    t.after(() => store.close());
    const worker = new Worker(store, {}, resolve('.'), f.dir, undefined, {
      now: f.now,
      random: () => 0,
      upstream: f.upstream,
    });
    worker.catalogue = f.worker.catalogue;
    worker.recover();
    const recovered = store.get('job', waiting.id);
    assert.equal(recovered.status, 'queued');
    assert.equal(recovered.notBefore, waiting.notBefore);
    assert.equal(recovered.retry.deadline, waiting.retry.deadline);
    const before = f.calls.length;
    await worker.tick();
    assert.equal(store.get('job', waiting.id).status, 'succeeded');
    assert.equal(store.get('job', waiting.id).retry.attempts, 2);
    assert.equal(f.calls.length - before, 2);
  });

for (const scheduled of [false, true])
  test(`FIX8 ${scheduled ? 'scheduled queue reuse' : 'Check now promotion'} honours a late stored deadline slot`, async (t) => {
    const f = lifecycleFixture(t);
    const waiting = await cappedSlot(f);
    f.setMode('late', 'ok');
    f.setTime(Date.parse(waiting.notBefore) + 10001);
    const promoted = f.worker.queueDiscovery('customer', 'late', { scheduled }, 'operator');
    assert.equal(promoted.id, waiting.id);
    assert.equal(promoted.retry.deadline, waiting.retry.deadline);
    const before = f.calls.length;
    await f.worker.tick();
    assert.equal(f.store.get('job', waiting.id).status, 'succeeded');
    assert.equal(f.store.get('job', waiting.id).retry.attempts, 2);
    assert.equal(f.calls.length - before, 2);
  });

for (const promote of [false, true])
  for (const fails of [false, true])
    test(`FIX8 ${promote ? 'Check now' : 'ordinary pickup'} preserves its late content slot through catalogue guard then ${fails ? 'exhausts a real failure' : 'succeeds'}`, async (t) => {
      const f = lifecycleFixture(t);
      f.add('content');
      const deadline = f.now() + 10 * 60000;
      f.worker.lastSyncAttempt = f.now();
      const realDiscover = f.worker.catalogue.discover.bind(f.worker.catalogue);
      const contentError = () =>
        new SourceFailureError('Source still has no candidates', {
          code: 'NO_COMPATIBLE_VARIANT',
          sourceEvidence: { variants: [] },
        });
      f.worker.catalogue.discover = async () => {
        throw contentError();
      };
      let job = f.worker.queueDiscovery('customer', 'content', { scheduled: true }, 'automatic');
      job = f.store.put('job', {
        ...job,
        retry: {
          state: 'waiting',
          attempts: 0,
          firstFailedAt: new Date(deadline - 6 * 3600000).toISOString(),
          deadline: new Date(deadline).toISOString(),
        },
      });
      await f.worker.run(job);
      const waiting = f.store.get('job', job.id);
      assert.equal(waiting.retry.slotAt, new Date(deadline).toISOString());
      assert.equal(waiting.notBefore, new Date(f.worker.lastSyncAttempt + 3600000).toISOString());
      assert.equal(waiting.retry.attempts, 1);
      assert.equal(waiting.retry.refreshCatalogue, true);
      f.setTime(deadline + 10001);
      f.worker.lastSyncAttempt = f.now();
      let reads = 0;
      f.worker.catalogue.discover = async (...args) => {
        reads++;
        if (fails) throw contentError();
        return realDiscover(...args);
      };
      if (promote) f.worker.queueDiscovery('customer', 'content', {}, 'operator');
      const expectedSlot = promote ? null : waiting.retry.slotAt;
      assert.equal(f.store.get('job', job.id).retry.slotAt, expectedSlot);
      if (!promote) f.setTime(Date.parse(f.store.get('job', job.id).notBefore) + 1);
      await f.worker.tick();
      const guarded = f.store.get('job', job.id);
      assert.equal(guarded.status, 'queued');
      assert.equal(guarded.waitReason, 'catalogue-refresh');
      assert.equal(guarded.notBefore, new Date(f.worker.lastSyncAttempt + 3600000).toISOString());
      assert.equal(guarded.retry.slotAt, expectedSlot);
      assert.equal(guarded.retry.deadline, waiting.retry.deadline);
      assert.equal(guarded.retry.attempts, 1);
      assert.equal(reads, 0, 'the guard still prevents the source read');
      f.setTime(Date.parse(guarded.notBefore) + 1);
      await f.worker.tick();
      const done = f.store.get('job', job.id);
      assert.equal(done.status, fails ? 'failed' : 'succeeded');
      assert.equal(done.retry.attempts, fails ? 2 : 1);
      assert.equal(done.retry.state, fails ? 'exhausted' : 'recovered');
      assert.equal(reads, 1);
      if (fails) assert.equal(done.error, 'Source still has no candidates');
      await f.worker.tick();
      assert.equal(reads, 1, 'the guard adds no retry budget or extra attempt');
    });
