import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { discoveryKey } from '../server/domain.js';
import { SourceFailureError } from '../server/source-failures.js';
import { lifecycleFixture } from './source-fix6-fixture.js';

const iso = (at) => new Date(at).toISOString();
const sourceCheckMessage = runInNewContext(
  readFileSync(new URL('../public/job-ui.js', import.meta.url), 'utf8') + '\nsourceCheckMessage;',
  { Date },
);
const contentError = () =>
  new SourceFailureError('Source still has no candidates', {
    code: 'NO_COMPATIBLE_VARIANT',
    sourceEvidence: { variants: [] },
  });

async function contentSlot(f) {
  f.add('content');
  const deadline = f.now() + 10 * 60000;
  f.worker.lastSyncAttempt = f.now();
  f.worker.catalogue.discover = async () => {
    throw contentError();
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
  return f.store.get('job', job.id);
}

function countActivity(f, id) {
  const counts = { picks: 0, writes: 0 };
  const run = f.worker.run.bind(f.worker);
  f.worker.run = async (job) => {
    if (job.id === id) counts.picks++;
    return run(job);
  };
  const put = f.store.put.bind(f.store);
  f.store.put = (kind, row) => {
    if (kind === 'job' && row.id === id) counts.writes++;
    return put(kind, row);
  };
  return counts;
}

for (const late of [false, true])
  test(`FIX9 exact spin400 ${late ? 'late' : 'natural slot'} has bounded pickups and otherRanAfterMs`, async (t) => {
    const f = lifecycleFixture(t);
    const realDiscover = f.worker.catalogue.discover.bind(f.worker.catalogue);
    const job = await contentSlot(f);
    const deadline = Date.parse(job.retry.deadline);
    f.setTime(late ? deadline + 10001 : Date.parse(job.notBefore) - 1000);
    f.worker.lastSyncAttempt = f.now();
    if (!late) f.setTime(Date.parse(job.notBefore) + 1);
    const other = f.add('other');
    f.store.put('job', {
      id: 'ffffffff-0000-4000-8000-000000000002',
      tenantId: 'customer',
      kind: 'discover',
      status: 'queued',
      createdAt: iso(f.now()),
      payload: { recipeId: other.id, discoveryKey: discoveryKey(other) },
    });
    const reads = { content: 0, other: 0 };
    f.worker.catalogue.discover = async (recipe, options) => {
      reads[recipe.id]++;
      return realDiscover(recipe, options);
    };
    const counts = countActivity(f, job.id);
    const start = f.now();
    let otherRanAfterMs;
    for (let i = 0; i < 400; i++) {
      await f.worker.tick();
      f.advance(10000);
      if (f.store.get('job', 'ffffffff-0000-4000-8000-000000000002').status !== 'queued')
        otherRanAfterMs ??= f.now() - start;
    }
    assert.equal(counts.picks, 2);
    assert.ok(counts.writes < 12, 'guard waiting causes no repeated job writes');
    assert.equal(otherRanAfterMs, late ? 12000 : 22000);
    assert.deepEqual(reads, { content: 1, other: 1 });
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
  });

for (const late of [false, true])
  test(`FIX9 spin400 ${late ? 'late' : 'before deadline'} lets the following check run while the guard waits`, async (t) => {
    const f = lifecycleFixture(t);
    const job = await contentSlot(f);
    const slot = Date.parse(job.retry.deadline);
    assert.equal(job.retry.slotAt, iso(slot));
    assert.equal(job.notBefore, iso(f.worker.lastSyncAttempt + 3600000));
    f.setTime(late ? slot + 10001 : slot - 1000);
    f.worker.lastSyncAttempt = f.now();
    const guardEnd = f.now() + 3600000;
    if (!late) f.setTime(slot + 1);
    // Check now observes the new guard before the next tick.
    const held = f.worker.queueDiscovery('customer', 'content', {}, 'operator');
    assert.equal(held.retry.slotAt, null);
    assert.equal(held.notBefore, iso(guardEnd));
    const other = f.add('other');
    f.store.put('job', {
      id: 'ffffffff-0000-4000-8000-000000000002',
      tenantId: 'customer',
      kind: 'discover',
      status: 'queued',
      createdAt: iso(f.now()),
      payload: { recipeId: other.id, discoveryKey: discoveryKey(other) },
    });
    let reads = 0;
    f.worker.catalogue.discover = async (recipe) => {
      if (recipe.id === 'content') reads++;
      return { version: '1.0.0', source: 'winget' };
    };
    const counts = countActivity(f, job.id);
    const start = f.now();
    let otherRanAfterMs;
    for (let i = 0; i < 400; i++) {
      const waiting = f.now() < guardEnd;
      await f.worker.tick();
      if (waiting) {
        assert.equal(counts.picks, 0, 'no pickup while the catalogue guard waits');
        assert.equal(counts.writes, 0, 'no job writes during the wait');
        const visible = f.store.get('job', job.id);
        assert.ok(Date.parse(visible.notBefore) > f.now());
        assert.match(sourceCheckMessage(visible), /Waiting for the catalogue refresh - next try/);
        assert.ok(
          sourceCheckMessage(visible).includes(
            new Date(guardEnd).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
          ),
        );
      }
      f.advance(10000);
      if (f.store.get('job', 'ffffffff-0000-4000-8000-000000000002').status !== 'queued')
        otherRanAfterMs ??= f.now() - start;
    }
    assert.equal(otherRanAfterMs, 10000, 'the following check runs on the first tick');
    assert.equal(counts.picks, 1, 'exactly one pickup when the guard ends');
    assert.equal(reads, 1);
    const done = f.store.get('job', job.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.retry.slotAt, null);
    assert.equal(done.retry.attempts, 1);
  });

test('FIX9 spin-natural keeps the earned deadline slot without 108 extra pickups', async (t) => {
  const f = lifecycleFixture(t);
  const recipe = f.add('nat');
  const start = f.now();
  f.store.put('job', {
    id: 'prior',
    tenantId: 'customer',
    kind: 'discover',
    status: 'recovered',
    createdAt: iso(start - 86400000),
    payload: { recipeId: recipe.id, discoveryKey: discoveryKey(recipe) },
    retry: { state: 'recovered', host: 'raw.githubusercontent.com', class: 'rate-limited' },
  });
  f.upstream.hold('raw.githubusercontent.com', 5.6 * 3600000, {
    code: 'UPSTREAM_HTTP',
    httpStatus: 429,
  });
  const job = f.worker.queueDiscovery('customer', recipe.id, {}, 'operator');
  let reads = 0;
  f.worker.catalogue.discover = async () => {
    reads++;
    throw contentError();
  };
  f.setTime(start + 5.3 * 3600000);
  f.worker.lastSyncAttempt = f.now();
  const guardEnd = f.now() + 3600000;
  const counts = countActivity(f, job.id);
  f.setTime(Date.parse(job.notBefore) + 1);
  for (let i = 0; i < 400; i++) {
    await f.worker.tick();
    const current = f.store.get('job', job.id);
    if (!['queued', 'running'].includes(current.status)) break;
    if (f.now() < guardEnd) {
      assert.equal(counts.picks, 1);
      assert.equal(current.notBefore, iso(guardEnd));
      assert.equal(current.retry.slotAt, job.retry.deadline);
    }
    f.advance(10000);
  }
  const done = f.store.get('job', job.id);
  assert.equal(counts.picks, 2);
  assert.equal(reads, 2);
  assert.equal(done.status, 'failed');
  assert.equal(done.retry.state, 'exhausted');
  assert.equal(done.retry.attempts, 2);
  assert.equal(done.error, 'Source still has no candidates');
});

test('FIX9 a guard ending before the deadline leaves the earned backoff slot unchanged', async (t) => {
  const f = lifecycleFixture(t);
  f.add('early');
  f.worker.lastSyncAttempt = f.now() - 3590000;
  f.worker.catalogue.discover = async () => {
    throw contentError();
  };
  const job = f.worker.queueDiscovery('customer', 'early', { scheduled: true }, 'automatic');
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  assert.equal(waiting.retry.slotAt, iso(f.now() + 300000));
  assert.equal(waiting.notBefore, waiting.retry.slotAt);
  f.setTime(Date.parse(waiting.notBefore) + 1);
  f.worker.lastSyncAttempt = f.now();
  await f.worker.tick();
  const guarded = f.store.get('job', job.id);
  assert.equal(guarded.retry.slotAt, waiting.retry.slotAt);
  assert.equal(guarded.notBefore, iso(f.now() + 3600000));
  assert.ok(Date.parse(guarded.notBefore) < Date.parse(guarded.retry.deadline));
  const counts = countActivity(f, job.id);
  for (let i = 0; i < 20; i++) {
    f.advance(10000);
    await f.worker.tick();
  }
  assert.equal(counts.picks, 0);
  assert.equal(counts.writes, 0);
  let reads = 0;
  f.worker.catalogue.discover = async () => {
    reads++;
    return { version: '1.0.0' };
  };
  f.setTime(Date.parse(guarded.notBefore) + 1);
  await f.worker.tick();
  assert.equal(reads, 1);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
  assert.equal(f.store.get('job', job.id).retry.slotAt, waiting.retry.slotAt);
});

test('FIX9 syncing past the deadline waits without writes then reads the earned slot and exhausts real facts', async (t) => {
  const f = lifecycleFixture(t);
  const job = await contentSlot(f);
  const slot = job.retry.deadline;
  f.setTime(Date.parse(job.notBefore) + 1);
  f.worker.catalogue.syncing = true;
  await f.worker.tick();
  const held = f.store.get('job', job.id);
  assert.equal(held.retry.slotAt, slot);
  assert.equal(held.notBefore, iso(f.now() + 60000));
  const counts = countActivity(f, job.id);
  for (let i = 0; i < 5; i++) {
    f.advance(10000);
    await f.worker.tick();
  }
  assert.equal(counts.picks, 0);
  assert.equal(counts.writes, 0);
  f.worker.catalogue.syncing = false;
  let reads = 0;
  f.worker.catalogue.discover = async () => {
    reads++;
    throw contentError();
  };
  f.advance(10000);
  await f.worker.tick();
  const done = f.store.get('job', job.id);
  assert.equal(counts.picks, 1);
  assert.equal(reads, 1);
  assert.equal(done.retry.attempts, 2);
  assert.equal(done.retry.state, 'exhausted');
  assert.equal(done.error, 'Source still has no candidates');
  assert.equal(done.sourceReadFailed, true);
});

test('FIX9 restart during the guard preserves pickup time, slot and budget', async (t) => {
  let originalClosed = false;
  const f = lifecycleFixture({
    after: (close) =>
      t.after(() => {
        if (!originalClosed) close();
      }),
  });
  const job = await contentSlot(f);
  f.store.close();
  originalClosed = true;
  f.setTime(Date.parse(job.retry.deadline) + 10001);
  const store = new Store(join(f.dir, 'db.sqlite'), { now: f.now });
  t.after(() => store.close());
  const worker = new Worker(store, {}, resolve('.'), f.dir, undefined, {
    now: f.now,
    random: () => 0,
  });
  worker.catalogue = f.worker.catalogue;
  worker.lastSyncAttempt = f.worker.lastSyncAttempt;
  worker.recover();
  let reads = 0;
  worker.catalogue.discover = async () => {
    reads++;
    return { version: '1.0.0' };
  };
  for (let i = 0; i < 20; i++) {
    await worker.tick();
    f.advance(10000);
  }
  assert.equal(reads, 0);
  const waiting = store.get('job', job.id);
  assert.equal(waiting.notBefore, job.notBefore);
  assert.equal(waiting.retry.slotAt, job.retry.deadline);
  f.setTime(Date.parse(waiting.notBefore) + 1);
  await worker.tick();
  const done = store.get('job', job.id);
  assert.equal(reads, 1);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.retry.attempts, 1);
});

test('FIX10 legacy guard promotion clears the earned slot before moving pickup time', async (t) => {
  const f = lifecycleFixture(t);
  const job = await contentSlot(f);
  f.store.put('job', {
    ...job,
    notBefore: job.retry.deadline,
    retry: { ...job.retry, slotAt: undefined },
  });
  f.setTime(Date.parse(job.retry.deadline) + 10001);
  const held = f.worker.queueDiscovery('customer', 'content', {}, 'operator');
  assert.equal(held.retry.slotAt, null);
  assert.equal(held.notBefore, iso(f.worker.lastSyncAttempt + 3600000));
  let reads = 0;
  f.worker.catalogue.discover = async () => {
    reads++;
    return { version: '1.0.0' };
  };
  await f.worker.tick();
  assert.equal(reads, 0);
  f.setTime(Date.parse(held.notBefore) + 1);
  await f.worker.tick();
  assert.equal(reads, 1);
  assert.equal(f.store.get('job', job.id).retry.attempts, 1);
});

test('FIX9 an active host hold with a future pickup cannot be picked by the expired deadline', async (t) => {
  const f = lifecycleFixture(t);
  f.add('host');
  f.store.put('job', {
    id: 'prior',
    tenantId: 'customer',
    kind: 'discover',
    status: 'recovered',
    payload: { recipeId: 'host' },
    retry: { host: 'raw.githubusercontent.com' },
  });
  f.upstream.hold('raw.githubusercontent.com', 3600000, { code: 'UPSTREAM_HTTP', httpStatus: 429 });
  const job = f.worker.queueDiscovery('customer', 'host', {}, 'operator');
  f.store.put('job', { ...job, retry: { ...job.retry, deadline: iso(f.now() + 60000) } });
  f.advance(60001);
  const counts = countActivity(f, job.id);
  for (let i = 0; i < 10; i++) {
    await f.worker.tick();
    f.advance(10000);
  }
  assert.equal(counts.picks, 0);
  assert.equal(counts.writes, 0);
  f.setTime(Date.parse(job.notBefore) + 1);
  await f.worker.tick();
  assert.equal(counts.picks, 1);
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.get('job', job.id).retry.state, 'exhausted');
});

test('FIX9 a short catalogue guard reports its exact end instead of adding a minute', async (t) => {
  const f = lifecycleFixture(t);
  const job = await contentSlot(f);
  f.setTime(Date.parse(job.notBefore) - 30000);
  const held = f.worker.queueDiscovery('customer', 'content', {}, 'operator');
  assert.equal(held.notBefore, job.notBefore);
  assert.equal(held.retry.slotAt, null);
  let reads = 0;
  f.worker.catalogue.discover = async () => {
    reads++;
    return { version: '1.0.0' };
  };
  f.advance(30001);
  await f.worker.tick();
  assert.equal(reads, 1);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
});

test('FIX10 operator promotion reads after the guard when the past-deadline hold has expired', async (t) => {
  const f = lifecycleFixture(t);
  const job = await contentSlot(f);
  f.store.put('job', {
    id: 'prior-host',
    tenantId: 'customer',
    kind: 'discover',
    status: 'recovered',
    payload: { recipeId: 'content' },
    retry: { host: 'raw.githubusercontent.com' },
  });
  f.setTime(Date.parse(job.retry.deadline) + 10001);
  f.worker.lastSyncAttempt = f.now();
  const guardEnd = f.now() + 3600000;
  f.upstream.hold('raw.githubusercontent.com', 1800000, { code: 'UPSTREAM_HTTP', httpStatus: 429 });
  const held = f.worker.queueDiscovery('customer', 'content', {}, 'operator');
  assert.equal(held.notBefore, iso(guardEnd));
  assert.equal(held.retry.slotAt, null);
  let reads = 0;
  f.worker.catalogue.discover = async () => {
    reads++;
    return { version: '1.0.0' };
  };
  const counts = countActivity(f, job.id);
  await f.worker.tick();
  assert.equal(counts.picks, 0);
  assert.equal(counts.writes, 0);
  f.setTime(guardEnd + 1);
  await f.worker.tick();
  const done = f.store.get('job', job.id);
  assert.equal(reads, 1);
  assert.equal(done.status, 'succeeded');
  assert.equal(done.retry.state, 'recovered');
  assert.equal(done.retry.attempts, 1);
});
