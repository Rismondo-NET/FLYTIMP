import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Graph } from '../server/graph.js';
import { Worker } from '../server/worker.js';

test('partially assigned rings retain deadline timestamps across a later retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-09-01T10:00:00Z') });
  const store = new Store(':memory:');
  t.after(() => store.close());
  store.put('tenant', { id: 'customer', directoryId: randomUUID() });
  store.put('rollout', {
    id: 'r',
    tenantId: 'customer',
    appId: 'app',
    status: 'active',
    createdAt: '2026-09-01T09:00:00Z',
    rings: [
      {
        name: 'Pilot',
        status: 'pending',
        intent: 'required',
        target: 'groups',
        groupIds: ['one', 'two'],
        excludeGroupIds: [],
        delayHours: 0,
        deadlineDays: 2,
      },
    ],
  });
  const graph = new Graph('', ''),
    rows = [];
  let fail = true;
  graph.list = async () => structuredClone(rows);
  graph.validateGroups = async () => {};
  graph.request = async (_tenant, path, method, body, options) => {
    if (!method || method === 'GET') return { publishingState: 'published' };
    if (body.target.groupId === 'two' && fail)
      throw Object.assign(Error('Transient assignment failure'), { status: 503 });
    await options.beforeWrite?.();
    await options.afterAssignmentGuard?.();
    options.onDispatch?.();
    const value = { ...body, id: body.target.groupId };
    rows.push(value);
    return value;
  };
  const worker = new Worker(store, graph, '', '');
  await worker.rings();
  const waiting = store.get('rollout', 'r');
  assert.equal(waiting.status, 'active');
  assert.equal(waiting.deliveryRetry.attempts, 1);
  assert.equal(rows.length, 1);
  const deadline = rows[0].settings.installTimeSettings;
  fail = false;
  await worker.rings();
  assert.equal(rows.length, 1);
  t.mock.timers.tick(3600000);
  await worker.rings();
  assert.equal(store.get('rollout', 'r').status, 'completed');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1].settings.installTimeSettings, deadline);
  assert.equal(deadline.startDateTime, '2026-09-01T10:00:00.000Z');
  assert.equal(deadline.deadlineDateTime, '2026-09-03T10:00:00.000Z');
});
