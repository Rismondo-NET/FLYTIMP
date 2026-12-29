import test from 'node:test';
import assert from 'node:assert/strict';
import { lifecycleFixture, drain } from './source-fix6-fixture.js';
import { SourceFailureError } from '../server/source-failures.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { UpstreamClient } from '../server/upstream.js';
import { join, resolve } from 'node:path';
import { healSourceFailures } from '../server/source-issues.js';

const iso = (at) => new Date(at).toISOString();
const host = 'raw.githubusercontent.com';
const held = (f, ms) => f.upstream.hold(host, ms, { code: 'UPSTREAM_HTTP', httpStatus: 429 });

test('FIX10 Build now clears the background slot and waits for the active hold and guard', async (t) => {
  const f = lifecycleFixture(t);
  f.add('build');
  f.setMode('build', 'network');
  const first = f.worker.queueDiscovery('customer', 'build', { scheduled: true }, 'automatic');
  await f.worker.run(first);
  const waiting = f.store.get('job', first.id);
  f.store.put('job', { ...waiting, retry: { ...waiting.retry, refreshCatalogue: true } });
  f.worker.lastSyncAttempt = f.now();
  held(f, 60000);
  const guardEnd = f.now() + 3600000;
  const promoted = f.worker.queueDiscovery(
    'customer',
    'build',
    { buildAfterDiscovery: true },
    'operator',
  );
  assert.equal(promoted.retry, undefined, 'operator build keeps no automatic retry budget');
  assert.equal(promoted.notBefore, iso(guardEnd));
  assert.equal(promoted.waitReason, 'catalogue-refresh');
  const requests = f.calls.length;
  await f.worker.tick();
  assert.equal(f.calls.length, requests);
  assert.equal(f.store.get('job', first.id).status, 'queued');
  f.setMode('build', 'ok');
  f.setTime(guardEnd + 1);
  await f.worker.tick();
  assert.equal(f.calls.length - requests, 2, 'one manifest discovery after the operator delay');
});

for (const crashPoint of ['running', 'source entry'])
  for (const realFailure of [false, true])
    test(`FIX10 four valid due pickups crash at ${crashPoint} before requests: ${realFailure ? 'earlier real facts survive' : 'deferral-only facts stay truthful'}`, async (t) => {
      let originalClosed = false;
      const f = lifecycleFixture({
        after: (close) =>
          t.after(() => {
            if (!originalClosed) close();
          }),
      });
      f.add('restart');
      let first;
      if (realFailure) {
        f.setMode('restart', 'network');
        first = f.worker.queueDiscovery('customer', 'restart', { scheduled: true }, 'automatic');
        await f.worker.run(first);
      } else {
        f.store.put('job', {
          id: 'host-history',
          tenantId: 'customer',
          kind: 'discover',
          status: 'recovered',
          payload: { recipeId: 'restart' },
          retry: { host },
        });
        held(f, 300000);
        first = f.worker.queueDiscovery('customer', 'restart', {}, 'operator');
      }
      const earned = f.store.get('job', first.id);
      f.upstream.origins.clear();
      f.setMode('restart', 'ok');
      f.setTime(Date.parse(earned.notBefore) + 1);
      const requests = f.calls.length;
      let store = f.store,
        worker = f.worker;
      t.after(() => store.close());
      for (let crash = 1; crash <= 4; crash++) {
        const queued = store.get('job', first.id);
        assert.equal(queued.status, 'queued');
        assert.ok(Date.parse(queued.notBefore) <= f.now());
        assert.ok(Date.parse(queued.retry.slotAt) <= Date.parse(queued.retry.deadline));
        assert.equal(worker.discoveryHold('customer', 'restart', queued), null);
        let reached;
        const checkpoint = new Promise((resolve) => {
          reached = resolve;
        });
        if (crashPoint === 'running') worker.mspBulk = { verifyJob: () => new Promise(() => {}) };
        else
          worker.catalogue = {
            ...f.worker.catalogue,
            discover: () => {
              reached();
              return new Promise(() => {});
            },
          };
        void worker.run(queued);
        if (crashPoint === 'source entry') await checkpoint;
        assert.equal(store.get('job', first.id).status, 'running');
        assert.equal(f.calls.length, requests);
        store.close();
        originalClosed = true;
        store = new Store(join(f.dir, 'db.sqlite'), { now: f.now });
        worker = new Worker(store, {}, resolve('.'), f.dir, undefined, {
          now: f.now,
          random: () => 0,
          upstream: new UpstreamClient({ now: f.now, random: () => 0 }),
        });
        worker.catalogue = f.worker.catalogue;
        worker.recover();
        const after = store.get('job', first.id);
        assert.equal(after.retry.restartRequeues, Math.min(crash, 3));
        assert.equal(after.status, crash < 4 ? 'queued' : 'failed');
        assert.equal(
          after.retry.slotAt,
          earned.retry.slotAt,
          'restart exhaustion is not a schedule',
        );
        assert.equal(after.sourceReadFailed, realFailure, 'no invented read failure');
      }
      const final = store.get('job', first.id);
      assert.equal(final.code, 'SERVICE_RESTARTED');
      assert.equal(final.retry.state, 'exhausted');
      assert.equal(final.retry.deadline, earned.retry.deadline);
      assert.equal(final.retry.attempts, earned.retry.attempts);
      assert.equal(final.notBefore, undefined);
      assert.equal(f.calls.length, requests);
      assert.doesNotMatch(final.error, /paused until the retry window ended|Waiting to retry/);
      if (realFailure) {
        assert.deepEqual(final.sourceFailure, earned.sourceFailure);
        assert.equal(final.retry.lastError, earned.retry.lastError);
      } else {
        assert.equal(final.sourceFailure.code, earned.sourceHold.failure.code);
        assert.equal(final.sourceFailure.host, host);
        assert.equal(final.sourceFailure.requestSent, false);
        assert.equal(final.sourceIssueId, undefined);
        assert.equal(store.get('sourceIssue', 'customer:restart'), null);
        for (let pass = 0; pass < 3; pass++) {
          f.advance(300001);
          await healSourceFailures(store, { now: f.now, state: worker.sourceHealState });
        }
        assert.equal(
          store.get('sourceIssue', 'customer:restart'),
          null,
          'heal cannot invent restart occurrences',
        );
      }
    });

for (const attempts of [1, 3])
  test(`FIX10 checknow-slot${attempts === 3 ? '3' : ''} repairs a persisted 0.45.1 raised slot after lost holds`, async (t) => {
    const f = lifecycleFixture(t);
    f.add('cn');
    f.setMode('cn', 'network');
    const job = f.worker.queueDiscovery('customer', 'cn', { scheduled: true }, 'automatic');
    await f.worker.run(job);
    const waiting = f.store.get('job', job.id);
    // Exactly the row produced by the old pickup (the new R2 ends that job).
    f.store.put('job', {
      ...waiting,
      notBefore: iso(Date.parse(waiting.retry.deadline) + 4 * 60000),
      retry: {
        ...waiting.retry,
        attempts,
        slotAt: iso(Date.parse(waiting.retry.deadline) + 4 * 60000),
      },
    });
    f.upstream.origins.clear();
    f.advance(3600000);
    f.setMode('cn', 'ok');
    const promoted = f.worker.queueDiscovery(
      'customer',
      'cn',
      attempts === 3 ? { retryOf: 'previous' } : {},
      'operator',
    );
    assert.equal(promoted.id, job.id);
    assert.equal(promoted.retry.slotAt, null);
    assert.equal(promoted.notBefore, undefined);
    const requests = f.calls.length;
    await f.worker.tick();
    assert.equal(f.calls.length - requests, 2);
    const done = f.store.get('job', job.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.retry.attempts, attempts);
    assert.doesNotMatch(done.error || '', /paused until/);
  });

for (const noRequest of [false, true])
  test(`FIX10 cnhold${noRequest ? '2' : ''} operator waits for guard after a past-deadline hold, then reads`, async (t) => {
    const f = lifecycleFixture(t);
    f.add('content');
    const start = f.now(),
      deadline = start + 10 * 60000;
    f.worker.lastSyncAttempt = start;
    f.worker.catalogue.discover = async () => {
      throw new SourceFailureError('No candidates', {
        code: 'NO_COMPATIBLE_VARIANT',
        sourceEvidence: { variants: [] },
      });
    };
    let job = f.worker.queueDiscovery('customer', 'content', { scheduled: true }, 'automatic');
    job = f.store.put('job', {
      ...job,
      retry: {
        state: 'waiting',
        attempts: 0,
        firstFailedAt: iso(deadline - 6 * 3600000),
        deadline: iso(deadline),
      },
    });
    await f.worker.run(job);
    const waiting = f.store.get('job', job.id);
    if (noRequest)
      f.store.put('job', { ...waiting, sourceReadFailed: false, sourceFailure: undefined });
    f.store.put('job', {
      id: 'prior-host',
      tenantId: 'customer',
      kind: 'discover',
      status: 'recovered',
      payload: { recipeId: 'content' },
      retry: { host },
    });
    f.setTime(deadline + 10001);
    f.worker.lastSyncAttempt = f.now();
    held(f, 1800000);
    const promoted = f.worker.queueDiscovery('customer', 'content', {}, 'operator');
    assert.equal(promoted.retry.slotAt, null);
    assert.equal(promoted.notBefore, iso(f.now() + 3600000));
    let reads = 0;
    f.worker.catalogue.discover = async () => {
      reads++;
      return { version: '1.0.0' };
    };
    for (let i = 0; i < 400 && f.store.get('job', job.id).status === 'queued'; i++) {
      await f.worker.tick();
      f.advance(10000);
    }
    const done = f.store.get('job', job.id);
    assert.equal(reads, 1);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.retry.attempts, 1);
    if (noRequest) assert.equal(done.sourceReadFailed, false);
  });

test('FIX10 holdoutlast exhausts at the first pickup with real facts and no extra request', async (t) => {
  const f = lifecycleFixture(t);
  f.add('ho');
  f.setMode('ho', 'network');
  const job = f.worker.queueDiscovery('customer', 'ho', { scheduled: true }, 'automatic');
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  const slot = Date.parse(waiting.retry.slotAt);
  f.store.put('job', { ...waiting, retry: { ...waiting.retry, deadline: iso(slot + 20 * 60000) } });
  f.setTime(slot - 60000);
  held(f, 3 * 3600000);
  f.setTime(slot + 1);
  const requests = f.calls.length;
  await f.worker.tick();
  const done = f.store.get('job', job.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.retry.state, 'exhausted');
  assert.equal(done.retry.slotAt, waiting.retry.slotAt);
  assert.equal(done.notBefore, undefined);
  assert.equal(f.calls.length, requests);
  assert.equal(done.sourceFailure.code, waiting.sourceFailure.code);
  assert.match(done.error, /paused until the retry window ended/);
});

// review8 conversions retain real WinGet requests and late tick/drain pickup.
for (const jitter of [0, 0.37, 0.5, 0.99])
  test(`FIX10 review8 x8c jitter ${jitter} reads a deadline-capped earned slot`, async (t) => {
    const f = lifecycleFixture(t);
    f.add('slot');
    f.worker.random = () => jitter;
    held(f, 5.5 * 3600000);
    const job = f.worker.queueDiscovery('customer', 'slot', { scheduled: true }, 'automatic');
    await drain(f);
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.calls.length, 2);
  });

test('FIX10 review8 x9 late pickup reads once after a near-deadline real failure', async (t) => {
  const f = lifecycleFixture(t);
  f.add('late');
  f.setMode('late', 'network');
  let job = f.worker.queueDiscovery('customer', 'late', { scheduled: true }, 'automatic');
  job = f.store.put('job', {
    ...job,
    retry: {
      state: 'waiting',
      attempts: 1,
      class: 'transient',
      code: 'ECONNRESET',
      firstFailedAt: iso(f.now() - 6 * 3600000 + 600000),
      deadline: iso(f.now() + 600000),
    },
  });
  await f.worker.run(job);
  f.setMode('late', 'ok');
  f.upstream.origins.clear();
  const requests = f.calls.length;
  await drain(f);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
  assert.equal(f.calls.length - requests, 2);
});

for (const legacy of [false, true])
  test(`FIX10 review9 spin-natural/spin400 keeps ${legacy ? 'legacy' : 'earned'} slot through overlapping holds and guards`, async (t) => {
    const f = lifecycleFixture(t);
    f.add('content');
    f.worker.lastSyncAttempt = f.now();
    f.worker.catalogue.discover = async () => {
      throw new SourceFailureError('No candidates', {
        code: 'NO_COMPATIBLE_VARIANT',
        host,
        sourceEvidence: { variants: [] },
      });
    };
    const job = f.worker.queueDiscovery('customer', 'content', { scheduled: true }, 'automatic');
    await f.worker.run(job);
    let waiting = f.store.get('job', job.id);
    const earned = waiting.retry.slotAt;
    if (legacy)
      waiting = f.store.put('job', { ...waiting, retry: { ...waiting.retry, slotAt: undefined } });
    f.setTime(Date.parse(waiting.notBefore) + 1);
    f.worker.lastSyncAttempt = f.now();
    held(f, 30 * 60000);
    const guardEnd = f.now() + 3600000;
    const requests = f.calls.length;
    await f.worker.tick();
    const deferred = f.store.get('job', job.id);
    assert.equal(deferred.retry.slotAt, earned);
    assert.equal(deferred.notBefore, iso(guardEnd));
    assert.equal(deferred.retry.attempts, 1);
    f.add('other');
    f.worker.queueDiscovery('customer', 'other', {}, 'operator');
    let reads = 0,
      writes = 0,
      picks = 0,
      otherAt;
    const put = f.store.put.bind(f.store),
      run = f.worker.run.bind(f.worker);
    f.store.put = (kind, row) => {
      if (kind === 'job' && row.id === job.id) writes++;
      return put(kind, row);
    };
    f.worker.run = async (row) => {
      if (row.id === job.id) picks++;
      else otherAt ??= f.now();
      return run(row);
    };
    f.worker.catalogue.discover = async (recipe) => {
      if (recipe.id === 'content') reads++;
      return { version: '1.0.0' };
    };
    const start = f.now();
    for (let i = 0; i < 400; i++) {
      await f.worker.tick();
      if (f.now() < guardEnd) {
        assert.equal(picks, 0);
        assert.equal(writes, 0);
      }
      f.advance(10000);
    }
    assert.equal(otherAt, start);
    assert.equal(picks, 1);
    assert.equal(reads, 1);
    assert.ok(writes < 12);
    assert.equal(f.calls.length, requests);
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
  });
