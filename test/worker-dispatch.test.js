import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { ServerMaintenance } from '../server/server-maintenance.js';
import { Worker, selectQueuedJob } from '../server/worker.js';
import { fixture as sourceFixture } from './source-fix3-fixture.js';
import { tempDir } from './temp.js';

const now = Date.parse('2026-11-01T12:00:00Z'),
  at = (offset) => new Date(now + offset).toISOString(),
  queued = (id, offset, extra) => ({
    id,
    tenantId: id[0],
    status: 'queued',
    createdAt: at(offset),
    ...extra,
  });

test('due folder maintenance gets an idle slot before control and excludes overlapping ticks', async (t) => {
  let elapsed = 0;
  const data = tempDir('queue-maintenance-'),
    clock = () => now + elapsed,
    store = new Store(join(data, 'db.sqlite'), { now: clock }),
    worker = new Worker(store, {}, '.', data, undefined, { now: clock }),
    maintenance = new ServerMaintenance(
      store,
      worker,
      { mutations: 0 },
      data,
      data,
      {},
      { now: clock },
    ),
    release = Promise.withResolvers(),
    calls = [];
  let validations = 0;
  worker.vmValidation = { tick: () => validations++ };
  worker.maintenance = maintenance;
  store.put('maintenancePolicy', { id: 'global', policy: { enabled: true } });
  maintenance.plan = async () => {
    calls.push('plan');
    await release.promise;
    return { policy: maintenance.policy(), entries: [] };
  };
  worker.controlTick = async () => {
    calls.push('control');
    worker.controlBusy = true;
    await release.promise;
    worker.controlBusy = false;
  };
  worker.schedule = () => calls.push('schedule');
  let first;
  t.after(async () => {
    release.resolve();
    await first;
    worker.stop();
    await worker.waitForBackground();
    store.close();
  });
  // A control cycle that started during packaging is still active at the idle tick.
  worker.controlBusy = true;
  await worker.tick();
  assert.deepEqual(calls, []);
  elapsed += 10_000;
  worker.controlBusy = false;
  first = worker.tick();
  await worker.tick();
  assert.equal(validations, 3);
  assert.deepEqual(calls, ['plan']);
  release.resolve();
  await first;
  assert.deepEqual(calls, ['plan', 'control', 'schedule']);
  assert.deepEqual(store.get('maintenanceRun', 'last').errors, []);
});

test('a stuck control cycle cannot indefinitely delay the queue for folder cleanup', async (t) => {
  let elapsed = 0;
  const data = tempDir('queue-control-wait-'),
    clock = () => now + elapsed,
    store = new Store(join(data, 'db.sqlite'), { now: clock }),
    worker = new Worker(store, {}, '.', data, undefined, { now: clock });
  t.after(async () => {
    worker.stop();
    await worker.waitForBackground();
    store.close();
  });
  worker.maintenance = new ServerMaintenance(
    store,
    worker,
    { mutations: 0 },
    data,
    data,
    {},
    { now: clock },
  );
  store.put('maintenancePolicy', { id: 'global', policy: { enabled: true } });
  worker.controlBusy = true;
  let schedules = 0;
  worker.schedule = () => schedules++;
  for (; elapsed < 30_000; elapsed += 10_000) await worker.tick();
  assert.equal(schedules, 0);
  await worker.tick();
  assert.equal(schedules, 1);
  assert.equal(store.get('maintenanceRun', 'last'), null);
  // The old control cycle finishes during packaging, after the queue hold expired.
  let controls = 0;
  worker.controlTick = async () => controls++;
  worker.controlBusy = false;
  worker.busy = true;
  elapsed += 10_000;
  await worker.tick();
  assert.equal(controls, 0);
  worker.busy = false;
  worker.maintenance.scanning = true;
  elapsed += 10_000;
  await worker.tick();
  assert.equal(schedules, 2);
  assert.equal(controls, 0);
  worker.maintenance.scanning = false;
  elapsed += 10_000;
  worker.maintenance.plan = async () => ({ policy: worker.maintenance.policy(), entries: [] });
  await worker.tick();
  assert.deepEqual(store.get('maintenanceRun', 'last').errors, []);
  assert.equal(controls, 1);

  // On the next day a sustained scan must yield to control even during packaging.
  elapsed += 86_400_000;
  worker.controlBusy = true;
  await worker.tick();
  elapsed += 30_000;
  worker.controlBusy = false;
  worker.maintenance.scanning = true;
  await worker.tick();
  worker.busy = true;
  elapsed += 30_000;
  await worker.tick();
  assert.equal(controls, 2);
});

test('worker starts one queue tick and continues scheduling after subsystem failures', async (t) => {
  const data = tempDir('queue-tick-'),
    clock = () => now,
    store = new Store(join(data, 'db.sqlite'), { now: clock }),
    worker = new Worker(store, {}, '.', data, undefined, { now: clock });
  t.after(async () => {
    worker.stop();
    await worker.waitForBackground();
    store.close();
  });
  const validation = Promise.withResolvers(),
    calls = [];
  let validating = false;
  worker.vmValidation = {
    async tick() {
      calls.push('validation');
      if (validating) return;
      validating = true;
      try {
        await validation.promise;
      } finally {
        validating = false;
      }
    },
  };
  worker.retentionRecovery = {
    schedule() {
      calls.push('retention');
      throw Error('Fixture retention failure');
    },
    deferQueuedWork: () => undefined,
  };
  worker.customSources = {
    async cleanup() {
      calls.push('sources');
      throw Error('Fixture cleanup failure');
    },
  };
  worker.maintenance = {
    automatic() {
      assert.equal(worker.busy, false);
      calls.push('maintenance');
    },
  };
  worker.schedule = () => calls.push('queue scheduling');
  const first = worker.tick();
  const second = worker.tick();
  const firstResult = Promise.allSettled([first, second]);
  validation.reject(Error('Fixture validation failure'));
  assert.ok((await firstResult).every((result) => result.status === 'fulfilled'));
  assert.deepEqual(calls, [
    'validation',
    'maintenance',
    'validation',
    'retention',
    'sources',
    'queue scheduling',
  ]);
  assert.deepEqual(
    store
      .events('')
      .map((event) => event.action)
      .slice(0, 3),
    ['sources.cleanup.failed', 'retention.schedule.failed', 'vm.validation.tick.failed'],
  );
  assert.equal(worker.busy, false);
});

test('VM validation continues while a package job holds the queue busy', async (t) => {
  const data = tempDir('queue-vm-validation-'),
    clock = () => now,
    store = new Store(join(data, 'db.sqlite'), { now: clock }),
    worker = new Worker(store, {}, '.', data, undefined, { now: clock });
  t.after(async () => {
    worker.stop();
    await worker.waitForBackground();
    store.close();
  });
  const job = store.put('job', queued('a1', -1, { kind: 'build', payload: {} }));
  const started = Promise.withResolvers(),
    finished = Promise.withResolvers();
  let validations = 0,
    dispatches = 0;
  worker.vmValidation = { tick: async () => validations++ };
  worker.run = async (current) => {
    dispatches++;
    store.put('job', { ...current, status: 'running' });
    started.resolve();
    await finished.promise;
    store.put('job', { ...current, status: 'succeeded' });
  };
  const running = worker.tick();
  try {
    await started.promise;
    assert.equal(worker.busy, true);
    await worker.tick();
    assert.equal(store.get('job', job.id).status, 'running');
    assert.equal(dispatches, 1);
    assert.equal(validations, 2);
  } finally {
    finished.resolve();
    await running;
  }
});

test('repeated subsystem failures stay in console logs and only audit hourly or on message change', async (t) => {
  let time = now,
    message = 'Fixture cleanup failure';
  const data = tempDir('queue-tick-audit-'),
    clock = () => time,
    store = new Store(join(data, 'db.sqlite'), { now: clock }),
    worker = new Worker(store, {}, '.', data, undefined, { now: clock });
  t.after(async () => {
    worker.stop();
    await worker.waitForBackground();
    store.close();
  });
  const consoleLog = t.mock.method(console, 'error', () => {});
  worker.customSources = {
    cleanup() {
      throw Error(message);
    },
  };
  const audits = () =>
    store.events('').filter((event) => event.action === 'sources.cleanup.failed');
  await worker.tick();
  time += 60 * 60_000 - 1;
  await worker.tick();
  assert.equal(audits().length, 1);
  time++;
  await worker.tick();
  assert.equal(audits().length, 2);
  message = 'Different cleanup failure';
  await worker.tick();
  assert.equal(audits().length, 3);
  assert.equal(audits()[0].detail.error, message);
  assert.equal(consoleLog.mock.callCount(), 4);
});

test('control subsystem errors including assignment sweep rejection do not skip later work', async (t) => {
  const data = tempDir('control-tick-'),
    clock = () => now,
    store = new Store(join(data, 'db.sqlite'), { now: clock }),
    worker = new Worker(store, {}, '.', data, undefined, { now: clock });
  t.after(() => store.close());
  const calls = [];
  worker.desiredConfiguration = {
    async tick() {
      throw Error('Fixture configuration failure');
    },
  };
  worker.assignmentSweep = {
    async tick() {
      throw Error('Fixture sweep failure');
    },
  };
  worker.contentRefreshRevisions = { tick: async () => calls.push('revision checks') };
  await worker.controlTick();
  await worker.waitForBackground();
  assert.deepEqual(calls, ['revision checks']);
  const actions = store.events('').map((event) => event.action);
  assert.ok(actions.includes('desired.configuration.tick.failed'));
  assert.ok(actions.includes('assignments.sweep.failed'));
});

test('dispatch rotates across customers with queued work and keeps arrival order within each', () => {
  const arrivals = ['z1', 'a1', 'z2', 'a2', 'm1', 'z3', 'a3'];
  const jobs = arrivals
    .map((id, i) => queued(id, i - arrivals.length, { origin: 'operator' }))
    .reverse();
  const selected = [];
  for (let i = 0; i < arrivals.length; i++) {
    const job = selectQueuedJob(jobs, now + i);
    selected.push(job.id);
    const position = jobs.indexOf(job);
    jobs[position] = { ...job, status: 'succeeded', startedAt: at(i) };
  }
  assert.deepEqual(selected, ['z1', 'a1', 'm1', 'z2', 'a2', 'z3', 'a3']);
});

test('operator jobs run ahead of automatic and unclassified legacy work', () => {
  const jobs = [
    queued('a1', -30, { origin: 'automatic' }),
    queued('b1', -20),
    queued('a2', -10, { origin: 'operator' }),
  ];
  assert.equal(selectQueuedJob(jobs, now, undefined, new Map([['a', now]])).id, 'a2');
  assert.equal(selectQueuedJob(jobs.slice(0, 2), now).id, 'a1');
  assert.equal(
    selectQueuedJob([jobs[0], queued('b2', -5, { payload: { guidedId: 'flow' } })], now).id,
    'b2',
  );
});

test('automatic work joins the operator class after its eligible wait reaches the limit', () => {
  const jobs = [
    queued('a1', -1000, { origin: 'automatic', notBefore: at(-99) }),
    queued('a2', 1, { origin: 'operator' }),
  ];
  assert.equal(selectQueuedJob(jobs, now, undefined, undefined, 100).id, 'a2');
  assert.equal(selectQueuedJob(jobs, now + 1, undefined, undefined, 100).id, 'a1');
});

test('an operator job pulls earlier eligible work on its recipe ahead of other automatic chains', () => {
  const jobs = [
    queued('a1', -40, { origin: 'automatic', payload: { recipeId: 'other' } }),
    queued('a2', -30, { origin: 'automatic', payload: { recipeId: 'first' } }),
    queued('a3', -20, { origin: 'operator', payload: { recipeId: 'first' } }),
  ];
  assert.equal(selectQueuedJob(jobs, now).id, 'a2');
  assert.equal(selectQueuedJob([jobs[0], jobs[2]], now).id, 'a3');
});

test('promoted chains rank at the promotion time even when the scheduled backlog is older', () => {
  const backlog = Array.from({ length: 200 }, (_, i) =>
    queued('a-auto-' + i, -150, { origin: 'automatic' }),
  );
  const early = queued('a-early', -51, { origin: 'operator' }),
    late = queued('a-late', -49, { origin: 'operator' });
  assert.equal(selectQueuedJob([...backlog, early, late], now, undefined, undefined, 100), early);
  assert.equal(selectQueuedJob([...backlog, late], now, undefined, undefined, 100), backlog[0]);
});

test('an automatic legacy job without a creation date ages from its first observation', () => {
  const automatic = queued('a1', -1000, { createdAt: 'legacy-invalid' }),
    operator = queued('a2', 0, { origin: 'operator' }),
    later = queued('a3', 101, { origin: 'operator' }),
    timing = { firstSeen: new Map() };
  const jobs = [automatic, operator];
  assert.equal(selectQueuedJob(jobs, now, undefined, undefined, 100, timing), operator);
  assert.equal(selectQueuedJob(jobs, now + 99, undefined, undefined, 100, timing), operator);
  assert.equal(
    selectQueuedJob([automatic, later], now + 101, undefined, undefined, 100, timing),
    automatic,
  );
});

test('restart drops the unblock clock but retains every job in recipe arrival order', (t) => {
  const dir = tempDir('queue-restart-'),
    path = join(dir, 'db.sqlite'),
    payload = { recipeId: 'first' },
    retire = queued('a1', -1200, { origin: 'automatic', payload }),
    build = queued('a2', -1100, { origin: 'automatic', payload });
  let clock = now;
  const clockNow = () => clock;
  const original = new Store(path, { now: clockNow });
  try {
    const worker = new Worker(original, {}, '.', dir, undefined, { now: clockNow });
    for (const job of [build, retire]) original.put('job', job);
    const selected = selectQueuedJob(
      original.all('job'),
      clock,
      (job) => job.id === retire.id,
      undefined,
      100,
      worker.queueTiming,
    );
    assert.equal(selected.id, build.id);
  } finally {
    original.close();
  }
  clock++;
  const reopened = new Store(path, { now: clockNow });
  t.after(() => reopened.close());
  const worker = new Worker(reopened, {}, '.', dir, undefined, { now: clockNow });
  const jobs = reopened.all('job');
  assert.equal(jobs.length, 2);
  const selected = selectQueuedJob(jobs, clock, undefined, undefined, 100, worker.queueTiming);
  assert.equal(selected.id, retire.id);
  reopened.put('job', { ...selected, status: 'succeeded' });
  assert.equal(selectQueuedJob(reopened.all('job'), ++clock).id, build.id);
});

test('a pending in-memory source check only competes with operator work after it ages', async (t) => {
  const f = sourceFixture(t);
  f.worker.automaticWaitMs = 100;
  f.store.put('sourceIssue', { id: `${f.tenant.id}:${f.recipe.id}`, tenantId: f.tenant.id });
  const source = f.worker.queueDiscovery(
      f.tenant.id,
      f.recipe.id,
      { scheduled: true },
      'automatic',
    ),
    operator = f.worker.enqueue('discover', f.tenant.id, { recipeId: f.recipe.id }, 'operator');
  assert.equal(source.origin, 'automatic');
  assert.equal(f.store.get('job', source.id), null);
  const seen = [];
  f.worker.run = async (job) => {
    seen.push(job.id);
    f.store.remove('job', job.id);
  };
  await f.worker.tick();
  assert.deepEqual(seen, [operator.id]);
  f.advance(101);
  const later = f.worker.enqueue('discover', f.tenant.id, { recipeId: f.recipe.id }, 'operator');
  await f.worker.tick();
  assert.deepEqual(seen, [operator.id, source.id]);
  assert.ok(f.store.get('job', later.id));
});

test('new queue requests require an explicit origin', (t) => {
  const f = sourceFixture(t);
  assert.throws(
    () =>
      Reflect.apply(f.worker.enqueue, f.worker, [
        'discover',
        f.tenant.id,
        { recipeId: f.recipe.id },
      ]),
    /Invalid job origin/,
  );
  assert.throws(
    () => Reflect.apply(f.worker.queueDiscovery, f.worker, [f.tenant.id, f.recipe.id]),
    /Invalid job origin/,
  );
  assert.equal(f.store.all('job').length, 0);
});

test('a dependency guard postpones the start of the automatic wait', () => {
  const auto = queued('a1', -1000, { origin: 'automatic' }),
    operator = queued('a2', 600, { origin: 'operator' }),
    blocked = { lastBlocked: new Map() };
  const jobs = [auto, operator];
  assert.equal(
    selectQueuedJob(jobs, now, (j) => j === auto, undefined, 100, blocked),
    operator,
  );
  assert.equal(selectQueuedJob(jobs, now + 500, undefined, undefined, 100, blocked), operator);
  assert.equal(selectQueuedJob(jobs, now + 599, undefined, undefined, 100, blocked), operator);
  assert.equal(selectQueuedJob(jobs, now + 600, undefined, undefined, 100, blocked), auto);
});

for (const origin of ['operator', 'automatic'])
  test(`a build queued after discovery inherits ${origin} origin`, async (t) => {
    const f = sourceFixture(t);
    f.store.put('recipe', {
      ...f.recipe,
      name: 'Fixture',
      publisher: 'Fixture publisher',
      allowedHosts: ['example.test'],
      signerPattern: 'Fixture publisher',
      iconSource: 'installer',
    });
    const discovery = f.worker.queueDiscovery(
      f.tenant.id,
      f.recipe.id,
      { buildAfterDiscovery: true },
      origin,
    );
    assert.equal(f.store.get('job', discovery.id).origin, origin);
    await f.worker.run(discovery);
    const finished = f.store.get('job', discovery.id);
    assert.equal(finished.status, 'succeeded', finished.error);
    const child = f.store.get('job', finished.result.buildJobId);
    assert.equal(child.kind, 'build');
    assert.equal(child.origin, origin);
    assert.equal(
      f.store.overviews('job', f.tenant.id).find((j) => j.id === child.id).origin,
      origin,
    );
  });

test('Check now promotes an already queued scheduled discovery', (t) => {
  const f = sourceFixture(t),
    automatic = f.worker.queueDiscovery(f.tenant.id, f.recipe.id, { scheduled: true }, 'automatic'),
    manual = f.worker.queueDiscovery(f.tenant.id, f.recipe.id, {}, 'operator');
  assert.equal(manual.id, automatic.id);
  assert.equal(f.store.get('job', manual.id).origin, 'operator');
  assert.equal(f.store.all('job', f.tenant.id).length, 1);
});

test('dispatch skips a future retry and a blocked publish without blocking later jobs', () => {
  const payload = { recipeId: 'first' };
  const jobs = [
    queued('a1', -30, { notBefore: at(1), payload }),
    queued('a2', -20, { kind: 'publish', payload }),
    queued('a3', -10, { notBefore: at(0), payload }),
  ];
  assert.equal(selectQueuedJob(jobs, now, (job) => job.id === 'a2').id, 'a3');
  assert.equal(selectQueuedJob(jobs, now + 1, (job) => job.id === 'a2').id, 'a1');
});

test('dispatch breaks simultaneous arrivals by job id', () => {
  assert.equal(selectQueuedJob([queued('a2', 0), queued('a1', 0)], now).id, 'a1');
});

test('a requeued retry with a cleared startedAt still counts as a turn for its customer', () => {
  const jobs = [queued('z1', -2), queued('a1', -1)];
  assert.equal(selectQueuedJob(jobs, now, undefined, new Map([['z', now]])).id, 'a1');
});
