import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Worker, workerJobLanes } from '../server/worker.js';
import { Storage } from '../server/storage.js';
import { tempDir } from './temp.js';

const clock = () => Date.parse('2026-11-01T12:00:00Z');

function fixture(t, lightConcurrency = 2) {
  const dataDir = tempDir('worker-lanes-');
  const store = new Store(join(dataDir, 'worker.sqlite'), { now: clock });
  const worker = new Worker(store, {}, '.', dataDir, undefined, {
    now: clock,
    lightConcurrency,
  });
  const storage = new Storage(store, worker, dataDir, { now: clock });
  worker.storage = storage;
  storage.automatic = async () => {};
  worker.catalogue = {};
  worker.schedule = () => {};
  const starts = [],
    releases = new Map(),
    ticks = [];
  worker.run = async (job) => {
    starts.push(job.id);
    store.put('job', { ...job, status: 'running', startedAt: new Date(clock()).toISOString() });
    const hold = Promise.withResolvers();
    releases.set(job.id, hold.resolve);
    await hold.promise;
    store.put('job', { ...job, status: 'succeeded' });
  };
  t.after(async () => {
    worker.stop();
    for (const release of releases.values()) release();
    await Promise.all(ticks);
    await worker.waitForBackground();
    store.close();
  });
  function job(id, tenantId, kind, offset, { directoryId, ...extras } = {}) {
    const recipeId = extras.payload?.recipeId || `${tenantId}-profile`;
    store.put('tenant', { id: tenantId, name: tenantId, directoryId });
    store.put('recipe', {
      id: recipeId,
      tenantId,
      source: 'winget',
      name: 'Fixture',
      profileName: recipeId,
      isDefaultProfile: false,
    });
    return store.put('job', {
      id,
      tenantId,
      kind,
      payload: { recipeId },
      status: 'queued',
      origin: 'operator',
      createdAt: new Date(clock() + offset).toISOString(),
      ...extras,
    });
  }
  return {
    worker,
    storage,
    starts,
    job,
    release: (id) => releases.get(id)(),
    tick: () => {
      const task = worker.tick();
      ticks.push(task);
      return task;
    },
  };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

test('worker explicitly classifies every dispatched job kind and conservatively handles legacy work', async (t) => {
  const { worker, job } = fixture(t);
  const server = new URL('../server/', import.meta.url);
  const kinds = [
    ...new Set(
      readdirSync(server)
        .filter((file) => file.endsWith('.js'))
        .flatMap((file) => {
          const source = readFileSync(new URL(file, server), 'utf8');
          // Worker methods enqueue through this.enqueue; service callers go through worker.enqueue.
          const caller = file === 'worker.js' ? /(?:this|worker)/ : /worker/;
          const calls = new RegExp(`\\b${caller.source}\\.enqueue\\(\\s*['"]([\\w-]+)['"]`, 'g');
          return Array.from(source.matchAll(calls), (match) => match[1]);
        }),
    ),
  ].sort();
  assert.deepEqual(Object.keys(workerJobLanes).sort(), kinds);
  for (const kind of kinds)
    assert.equal(worker.jobLane(job(kind, 'a', kind, 0)), kind === 'discover' ? 'light' : 'heavy');
  assert.equal(
    worker.jobLane(job('refresh', 'a', 'discover', 0, { retry: { refreshCatalogue: true } })),
    'heavy',
  );
  assert.equal(worker.jobLane(job('unknown', 'a', 'legacy', 0)), 'heavy');
  worker.catalogue = undefined;
  assert.equal(worker.jobLane(job('bridge', 'a', 'discover', 0)), 'heavy');
});

test('light concurrency defaults for blank or invalid values and warns when clamped', (t) => {
  const { worker } = fixture(t);
  const key = 'FACTORY_LIGHT_CONCURRENCY';
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  const warning = t.mock.method(console, 'warn', () => {});
  for (const [value, expected] of [
    ['', 3],
    ['   ', 3],
    ['wrong', 3],
    ['2.5', 3],
    ['2', 2],
    ['0', 1],
    ['9', 4],
  ]) {
    process.env[key] = value;
    assert.equal(
      new Worker(worker.store, {}, '.', worker.dataDir).lightConcurrency,
      expected,
      value,
    );
  }
  assert.deepEqual(
    warning.mock.calls.map(({ arguments: args }) => args[0]),
    [
      'FACTORY_LIGHT_CONCURRENCY is outside 1–4. Using 1.',
      'FACTORY_LIGHT_CONCURRENCY is outside 1–4. Using 4.',
    ],
  );
});

test('bounded light work advances across customers during a build and waits on storage cleanup', async (t) => {
  const { worker, storage, starts, job, release, tick } = fixture(t);
  job('build', 'a', 'build', -6);
  job('same-customer', 'a', 'discover', -5);
  job('auto', 'b', 'discover', -4, { origin: 'automatic' });
  job('operator-c', 'c', 'discover', -3);
  job('operator-d', 'd', 'discover', -2);
  job('another-build', 'e', 'build', -1);
  storage.locked = true;
  await tick();
  assert.deepEqual(starts, []);
  storage.locked = false;
  const cycle = tick();
  await turn();
  assert.deepEqual(starts, ['build', 'operator-c', 'operator-d']);
  assert.throws(() => storage.idle(), /current job/);
  release('operator-c');
  await turn();
  await tick();
  assert.deepEqual(starts, ['build', 'operator-c', 'operator-d', 'auto']);
  worker.stop();
  let drained = false;
  const waiting = worker.waitForBackground().then(() => (drained = true));
  release('build');
  release('operator-d');
  await turn();
  assert.equal(drained, false);
  release('auto');
  await Promise.all([cycle, waiting]);
  assert.deepEqual(starts, ['build', 'operator-c', 'operator-d', 'auto']);
});

test('a free light slot retains an earlier eligible heavy recipe head and retention deferral', async (t) => {
  const { worker, starts, job, release, tick } = fixture(t);
  worker.retentionRecovery = {
    schedule() {},
    deferQueuedWork: () => (job) => job.id === 'deferred',
  };
  job('running', 'a', 'build', -6);
  job('heavy-head', 'b', 'publish', -5);
  job('light-follower', 'b', 'discover', -4);
  job('deferred', 'c', 'discover', -3);
  job('independent', 'd', 'discover', -2);
  const cycle = tick();
  await turn();
  assert.deepEqual(starts, ['running', 'independent']);
  release('running');
  release('independent');
  await cycle;
});

test('the heavy lane takes another customer turn while an unrelated scan is pending', async (t) => {
  const { starts, job, release, tick } = fixture(t, 1);
  job('first-build', 'a', 'build', -5);
  job('held-scan', 'b', 'discover', -4);
  job('second-build', 'c', 'build', -3);
  const cycle = tick();
  await turn();
  assert.deepEqual(starts, ['first-build', 'held-scan']);
  release('first-build');
  await turn();
  await tick();
  assert.deepEqual(starts, ['first-build', 'held-scan', 'second-build']);
  release('held-scan');
  release('second-build');
  await cycle;
});

test('automatic light work yields to a higher-priority heavy chain for the same customer', async (t) => {
  const { starts, job, release, tick } = fixture(t);
  job('running', 'a', 'build', -5);
  job('lower-priority', 'b', 'discover', -4, {
    payload: { recipeId: 'b-discovery' },
    origin: 'automatic',
  });
  job('operator', 'b', 'publish', -3);
  job('independent', 'c', 'discover', -2, { origin: 'automatic' });
  const cycle = tick();
  await turn();
  assert.deepEqual(starts, ['running', 'independent']);
  release('running');
  await turn();
  await tick();
  assert.deepEqual(starts, ['running', 'independent', 'operator']);
  release('independent');
  release('operator');
  await cycle;
  const next = tick();
  await turn();
  assert.deepEqual(starts, ['running', 'independent', 'operator', 'lower-priority']);
  release('lower-priority');
  await next;
});

test('customers sharing a directory reserve it across both lanes', async (t) => {
  const { starts, job, release, tick } = fixture(t);
  job('heavy', 'a', 'publish', -3, { directoryId: 'shared-directory' });
  job('alias', 'b', 'discover', -2, { directoryId: 'SHARED-DIRECTORY' });
  job('other', 'c', 'discover', -1, { directoryId: 'unrelated' });
  const cycle = tick();
  await turn();
  assert.deepEqual(starts, ['heavy', 'other']);
  release('heavy');
  await turn();
  await tick();
  assert.deepEqual(starts, ['heavy', 'other', 'alias']);
  release('other');
  release('alias');
  await cycle;
});
