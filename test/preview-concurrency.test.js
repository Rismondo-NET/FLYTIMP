import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { createApplication } from '../server/index.js';
import { VersionTransitions } from '../server/version-transitions.js';
import {
  FakeTransitionGraph,
  seedVersionTransitions,
  transitionIds,
} from './version-transitions-fixture.js';
import { tempDir } from './temp.js';

const clock = () => Date.parse('2026-11-01T12:00:00Z');

function readBarrier() {
  const held = new Map(),
    started = [];
  return {
    started,
    async read(id) {
      started.push(id);
      const task = Promise.withResolvers();
      held.set(id, task.resolve);
      await task.promise;
    },
    finish() {
      for (const release of [...held.values()].reverse()) release();
      held.clear();
    },
  };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

test('campaign checks at most eight targets concurrently and returns them in request order', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock() });
  const barrier = readBarrier(),
    graph = { validateGroups: async (tenant) => barrier.read(tenant.id) };
  const { store, worker } = createApplication({
    dataDir: tempDir('campaign-parallel-'),
    password: 'Fixture password 2026',
    now: clock,
    graph,
  });
  t.after(async () => {
    worker.stop();
    await worker.waitForBackground();
    store.close();
  });
  worker.assignmentControls = undefined;
  const tenantIds = Array.from({ length: 10 }, (_, index) => 'fixture-' + index).reverse();
  for (const tenantId of tenantIds) {
    store.put('tenant', {
      id: tenantId,
      name: tenantId,
      directoryId: transitionIds.source,
      secretEncrypted: 'fixture',
      connectionStatus: 'connected',
    });
    store.put('ringTemplate', {
      id: tenantId,
      tenantId,
      rings: [
        {
          name: 'Pilot',
          target: 'groups',
          groupIds: [transitionIds.pilot],
          intent: 'required',
          delayHours: 0,
          requireApproval: false,
          deadlineDays: 0,
        },
      ],
    });
  }
  const management = worker.mspManagement;
  const set = management.saveSet(
    { name: 'Fixture app set', libraryIds: [store.all('library')[0].id] },
    'fixture',
  );
  const preview = management.preview(
    {
      appSetId: set.id,
      tenantIds,
      stage: 'configure',
      automation: 'publish',
      assignmentMode: 'rings',
    },
    'fixture',
  );
  await turn();
  try {
    assert.deepEqual(barrier.started, tenantIds.slice(0, 8));
    barrier.finish();
    await turn();
    assert.deepEqual(barrier.started, tenantIds);
  } finally {
    barrier.finish();
  }
  const plan = await preview;
  assert.equal(plan.ready, 10);
  assert.deepEqual(
    plan.targets.map((row) => row.tenantId),
    tenantIds,
  );
});

test('version-transition preview bounds relationship reads and keeps the fixture plan order', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: clock() });
  const store = new Store(join(tempDir('transition-parallel-'), 'db.sqlite'), { now: clock });
  t.after(() => store.close());
  const graph = new FakeTransitionGraph(),
    barrier = readBarrier(),
    list = graph.list.bind(graph);
  for (let i = graph.apps.size; i < 10; i++) {
    const id = '30000000-0000-4000-8000-' + String(i).padStart(12, '0');
    graph.apps.set(id, { ...graph.apps.get(transitionIds.target), id });
    graph.relations.set(id, []);
  }
  const { tenant, input } = seedVersionTransitions(store);
  const service = new VersionTransitions(
    store,
    graph,
    { deployment: { locks: new Set() } },
    { now: clock },
  );
  const expected = await service.preview(tenant, input, 'fixture');
  service.control(tenant, expected.id, 'cancel', 'fixture');
  graph.list = async (tenant, path) => {
    if (path.endsWith('/relationships')) await barrier.read(path.split('/').at(-2));
    return list(tenant, path);
  };
  const preview = service.preview(tenant, input, 'fixture');
  await turn();
  try {
    assert.deepEqual(barrier.started, [...graph.apps.keys()].slice(0, 8));
    barrier.finish();
    await turn();
    assert.deepEqual(barrier.started, [...graph.apps.keys()]);
  } finally {
    barrier.finish();
  }
  assert.deepEqual((await preview).steps, expected.steps);
  assert.equal(graph.writes.length, 0);
});
