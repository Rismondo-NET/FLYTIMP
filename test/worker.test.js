import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Graph } from '../server/graph.js';
import { tempDir } from './temp.js';
test('upload verification reads the Win32 resource without an invalid base-type projection', async () => {
  const store = new Store(join(tempDir('factory-upload-check-'), 'db.sqlite'));
  const graph = {
    credentials: () => ({}),
    request: async (_tenant, path) => {
      if (path.includes('$select=') && path.includes('committedContentVersion'))
        throw Error('Graph 400: property not found on microsoft.graph.mobileApp');
      return {
        '@odata.type': '#microsoft.graph.win32LobApp',
        publishingState: 'published',
        installExperience: { runAsAccount: 'system' },
        committedContentVersion: '1',
      };
    },
  };
  const worker = new Worker(store, graph, '.', '.', async () => ({ appId: 'uploaded-app' }));
  try {
    store.put('tenant', { id: 'customer', directoryId: randomUUID() });
    store.put('recipe', { id: 'recipe', tenantId: 'customer' });
    store.put('build', {
      id: 'build',
      tenantId: 'customer',
      recipeId: 'recipe',
      release: { version: '1.2.3' },
    });
    const job = worker.enqueue(
      'publish',
      'customer',
      {
        recipeId: 'recipe',
        buildId: 'build',
        updatesOnly: false,
        publicationKey: 'publication',
      },
      'operator',
    );
    await worker.tick();
    assert.equal(store.get('job', job.id).status, 'succeeded');
    assert.equal(store.get('publication', 'publication').appId, 'uploaded-app');
  } finally {
    store.close();
  }
});
test('All Devices waits for pilot completion, delay and approval; retries use its native target', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T12:00:00Z') });
  const store = new Store(join(tempDir('factory-all-devices-'), 'db.sqlite'));
  const calls = [],
    validated = [],
    graph = new Graph('.', null);
  graph.list = async () => calls;
  graph.request = async (_tenant, _path, method, body, options) => {
    if (method === 'POST') {
      await options.beforeWrite?.();
      await options.afterAssignmentGuard?.();
      options.onDispatch?.();
      const value = { ...body, id: String(calls.length) };
      calls.push(value);
      return value;
    }
    return { publishingState: 'published' };
  };
  graph.validateGroups = async (_tenant, ids) => validated.push(...ids);
  const worker = new Worker(store, graph, '.', '.');
  const ring = {
    name: 'Pilot',
    status: 'pending',
    groupIds: ['pilot'],
    excludeGroupIds: [],
    intent: 'required',
    deadlineDays: 0,
    requireApproval: true,
    delayHours: 0,
  };
  store.put('tenant', { id: 'customer', directoryId: randomUUID() });
  store.put('rollout', {
    id: 'r',
    tenantId: 'customer',
    appId: 'app',
    status: 'active',
    createdAt: '2020-01-01',
    rings: [
      ring,
      {
        ...ring,
        name: 'Production',
        target: 'allDevices',
        groupIds: [],
        excludeGroupIds: ['exception'],
        delayHours: 24,
      },
    ],
  });
  const update = (fn) => {
    const r = store.get('rollout', 'r');
    fn(r);
    store.put('rollout', r);
  };
  try {
    await worker.rings();
    assert.equal(calls.length, 0);
    update((r) => (r.rings[0].approvedAt = new Date().toISOString()));
    await worker.rings();
    assert.equal(calls.length, 2);
    update((r) => (r.rings[1].approvedAt = new Date().toISOString()));
    await worker.rings();
    assert.equal(calls.length, 2);
    t.mock.timers.tick(24 * 3600_000);
    await worker.rings();
    assert.equal(calls.length, 3);
    assert.equal(calls[0].target['@odata.type'], '#microsoft.graph.exclusionGroupAssignmentTarget');
    assert.deepEqual(calls[2].target, {
      '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget',
    });
    assert.deepEqual(validated, ['pilot', 'exception', 'exception']);
    assert.equal(store.get('rollout', 'r').status, 'completed');
    await graph.ensureAssignment({}, 'app', calls[2]);
    assert.equal(calls.length, 3);
  } finally {
    store.close();
  }
});
test('durable ring assignment, safe retry and restart recovery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T12:00:00Z') });
  const store = new Store(join(tempDir('factory-worker-'), 'db.sqlite'));
  const calls = [],
    existing = new Map();
  let fail = true;
  const graph = {
    request: async () => ({ publishingState: 'published' }),
    list: async () => [...existing.values()],
    validateGroups: async () => {},
    ensureAssignment: async (_t, _id, body, before, _check, onDispatch, onAcknowledged) => {
      const key = body.target.groupId;
      if (fail && key === 'second')
        throw Object.assign(Error('Graph unavailable'), { status: 503 });
      if (!existing.has(key)) {
        await before();
        onDispatch([...existing.values()]);
        calls.push(key);
        existing.set(key, { ...body, id: key });
        onAcknowledged(existing.get(key));
      }
      return existing.get(key);
    },
  };
  const worker = new Worker(store, graph, '.', '.');
  store.put('tenant', { id: 'customer', directoryId: randomUUID() });
  store.put('rollout', {
    id: 'release',
    tenantId: 'customer',
    appId: 'app',
    status: 'active',
    createdAt: '2020-01-01',
    rings: [
      {
        name: 'Pilot',
        status: 'pending',
        groupIds: ['first', 'second'],
        excludeGroupIds: ['exclude'],
        intent: 'required',
        deadlineDays: 0,
        requireApproval: false,
        delayHours: 0,
      },
    ],
  });
  try {
    await worker.rings();
    const waiting = store.get('rollout', 'release');
    assert.equal(waiting.status, 'active');
    assert.equal(waiting.deliveryRetry.attempts, 1);
    assert.deepEqual(calls, ['exclude', 'first']);
    await worker.rings();
    assert.equal(calls.length, 2);
    t.mock.timers.tick(Date.parse(waiting.deliveryRetry.notBefore) - Date.now());
    fail = false;
    const restarted = new Worker(store, graph, '.', '.');
    await restarted.rings();
    assert.equal(store.get('rollout', 'release').status, 'completed');
    assert.deepEqual(calls, ['exclude', 'first', 'second']);
    await worker.rings();
    assert.equal(calls.length, 3);
    store.put('job', { id: 'upload', kind: 'publish', status: 'running' });
    worker.recover();
    assert.equal(store.get('job', 'upload').status, 'interrupted');
  } finally {
    store.close();
  }
});
test('automatic update publication waits for the earlier rollout and keeps approval gates', () => {
  const store = new Store(join(tempDir('factory-auto-'), 'db.sqlite'));
  try {
    const worker = new Worker(store, {}, '.', '.');
    store.put('tenant', { id: 'customer' });
    store.put('subscription', {
      id: 'sub',
      tenantId: 'customer',
      recipeId: 'recipe',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      lastCheckedAt: new Date().toISOString(),
    });
    store.put('ringTemplate', {
      id: 'customer',
      tenantId: 'customer',
      rings: [
        {
          name: 'Pilot',
          delayHours: 0,
          requireApproval: true,
          groupIds: ['a0fc8f78-808e-44b8-bcc7-a57a3153ab31'],
          excludeGroupIds: [],
          intent: 'required',
          deadlineDays: 1,
        },
      ],
    });
    store.put('publication', {
      id: 'new',
      tenantId: 'customer',
      recipeId: 'recipe',
      automatic: true,
      appId: 'new-app',
      version: '2.0',
    });
    store.put('rollout', {
      id: 'old',
      tenantId: 'customer',
      recipeId: 'recipe',
      publicationId: 'old',
      status: 'paused',
      rings: [],
    });
    worker.schedule();
    assert.equal(store.all('rollout').length, 1);
    store.put('rollout', { ...store.get('rollout', 'old'), status: 'completed' });
    worker.schedule();
    const next = store.all('rollout').find((r) => r.publicationId === 'new');
    assert.ok(next);
    assert.equal(next.rings[0].requireApproval, true);
    assert.equal(next.rings[0].approvedAt, undefined);
    worker.schedule();
    assert.equal(store.all('rollout').length, 2);
  } finally {
    store.close();
  }
});

for (const failure of [false, true])
  for (const change of ['checkpoint', 'cancelled', 'removed', 'queued', 'new attempt'])
    test(`assignment ${failure ? 'failure' : 'success'} respects concurrent ${change}`, async (t) => {
      const now = () => Date.parse('2026-10-02T12:00:00Z');
      const store = new Store(join(tempDir('attempt-'), 'db.sqlite'), { now });
      t.after(() => store.close());
      const worker = new Worker(store, {}, '.', '.', undefined, { now });
      store.put('tenant', { id: 'customer', directoryId: randomUUID() });
      store.put('recipe', { id: 'recipe', tenantId: 'customer' });
      store.put('publication', {
        id: 'pub',
        tenantId: 'customer',
        recipeId: 'recipe',
        appId: 'app',
      });
      const job = worker.enqueue(
        'assign',
        'customer',
        { recipeId: 'recipe', publicationId: 'pub', assignment: {} },
        'operator',
      );
      let snapshot;
      worker.deployment = {
        async assign() {
          await Promise.resolve();
          const current = store.get('job', job.id);
          if (change === 'removed') store.remove('job', job.id);
          else
            store.put('job', {
              ...current,
              checkpoint: 'saved',
              ...(change === 'new attempt'
                ? { attemptId: randomUUID() }
                : change === 'checkpoint'
                  ? {}
                  : { status: change }),
            });
          snapshot = store.get('job', job.id);
          if (failure) throw Error('assignment failed');
          return { sent: true };
        },
      };
      await worker.run(job);
      assert.notEqual(snapshot, undefined);
      const final = store.get('job', job.id);
      if (change === 'checkpoint') {
        assert.equal(final.status, failure ? 'failed' : 'succeeded');
        assert.equal(final.checkpoint, 'saved');
      } else {
        assert.deepEqual(final, snapshot);
        assert.equal(
          store.db
            .prepare(
              "SELECT count(*) AS n FROM audit WHERE action IN ('assign.succeeded','assign.failed')",
            )
            .get().n,
          0,
        );
      }
    });
