import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { MspBulk } from '../server/msp-bulk.js';
import { Deployment } from '../server/deployment.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { directAssignmentSchema, assignmentBody } from '../server/domain.js';

function fixture() {
  const store = new Store(':memory:'),
    graph = new FakeDeploymentGraph(),
    worker = {
      graph,
      assignmentControls: { validate: async () => {} },
      enqueue(kind, tenantId, payload) {
        return store.put('job', { tenantId, kind, payload, status: 'queued' });
      },
    };
  worker.deployment = new Deployment(store, graph);
  const bulk = new MspBulk(store, worker),
    targets = [];
  for (const tenantId of ['alpha', 'bravo']) {
    const tenant = store.put('tenant', { id: tenantId, directoryId: randomUUID() }),
      app = graph.add(tenantId),
      pub = store.put('publication', { tenantId, appId: app.id, recipeId: tenantId + '-recipe' });
    targets.push({
      tenantId,
      bindingKind: 'publication',
      bindingId: pub.id,
      expectedDirectoryId: tenant.directoryId,
      assignment: directAssignmentSchema.parse({
        target: 'groups',
        groupIds: [randomUUID(), randomUUID()],
        excludeGroupIds: [],
        intent: 'required',
        deadlineDays: 2,
      }),
    });
  }
  return {
    store,
    graph,
    worker,
    bulk,
    targets,
    async start() {
      const p = await bulk.preview({ targets }, 'admin');
      assert.ok(
        p.targets.every((t) => !t.errors.length),
        JSON.stringify(p.targets.map((t) => t.errors)),
      );
      const request = {
          planId: p.id,
          revision: p.revision,
          operationKey: randomUUID(),
          targetIds: p.targets.map((t) => t.id),
        },
        o = await bulk.commit(request, 'admin');
      bulk.tick();
      return { p, request, o };
    },
    async run(target) {
      const job = store.get('job', target.jobId, target.tenantId),
        tenant = store.get('tenant', target.tenantId),
        pub = store.get('publication', target.bindingId, target.tenantId);
      try {
        await bulk.verifyJob(job);
        await worker.deployment.assign(tenant, pub, target.assignment, target.assignmentAt, {
          beforeWrite: () => bulk.jobGuard(job),
          beforeStep: () => bulk.verifyJob(job),
        });
        store.put('job', { ...job, status: 'succeeded' });
      } catch (error) {
        store.put('job', { ...job, status: 'failed', error: error.message });
      }
      bulk.tick();
    },
  };
}

test('bulk retries reconcile partial assignments and leave completed customers untouched', async () => {
  const f = fixture();
  try {
    const { o } = await f.start(),
      [alpha, bravo] = f.store.all('mspBulkTarget');
    f.graph.failGroup = alpha.assignment.groupIds[1];
    await f.run(alpha);
    await f.run(bravo);
    assert.equal(f.store.get('mspBulkTarget', alpha.id).status, 'failed');
    assert.equal(f.store.get('mspBulkTarget', bravo.id).status, 'completed');
    const plan = await f.bulk.retryPreview(o.id, alpha.id, 'admin');
    f.graph.failGroup = null;
    await f.bulk.resume(o.id, alpha.id, { planId: plan.id, revision: plan.revision }, 'admin');
    await f.bulk.resume(o.id, alpha.id, { planId: plan.id, revision: plan.revision }, 'admin');
    f.bulk.tick();
    await f.run(f.store.get('mspBulkTarget', alpha.id));
    assert.equal(f.store.get('mspBulkOperation', o.id).status, 'completed');
    assert.equal(f.graph.writes.filter((w) => w.tenant === 'alpha').length, 2);
    assert.equal(f.graph.writes.filter((w) => w.tenant === 'bravo').length, 2);
    assert.equal(f.store.all('job', 'bravo').length, 1);
  } finally {
    f.store.close();
  }
});

test('bulk execution rejects an external assignment after commit without a write', async () => {
  const f = fixture();
  try {
    await f.start();
    const target = f.store.all('mspBulkTarget')[0];
    f.graph.assignments.set(target.tenantId + ':' + target.appId, [
      {
        ...assignmentBody(randomUUID(), target.assignment, false, new Date(target.assignmentAt)),
        id: randomUUID(),
      },
    ]);
    await f.run(target);
    assert.equal(f.graph.writes.length, 0);
    assert.match(f.store.get('mspBulkTarget', target.id).error, /Additional live/);
  } finally {
    f.store.close();
  }
});

test('bulk resume rechecks live state and preserves reviewed assignments despite a later preview', async () => {
  const f = fixture();
  try {
    const { o } = await f.start(),
      target = f.store.all('mspBulkTarget')[0];
    f.graph.failGroup = target.assignment.groupIds[1];
    await f.run(target);
    const p = await f.bulk.retryPreview(o.id, target.id, 'admin');
    f.graph.assignments.get(target.tenantId + ':' + target.appId).push({
      id: randomUUID(),
      intent: 'uninstall',
      target: { groupId: randomUUID() },
      settings: {},
    });
    await assert.rejects(
      f.bulk.resume(o.id, target.id, { planId: p.id, revision: p.revision }, 'admin'),
      /Additional live/,
    );
    assert.equal(f.store.get('mspBulkTarget', target.id).status, 'failed');
    assert.equal(f.store.get('mspBulkResumePlan', p.id).usedAt, undefined);
  } finally {
    f.store.close();
  }
});

test('bulk concurrent commits share one operation and assignment ordering does not stale previews', async () => {
  const f = fixture();
  try {
    for (const row of f.targets) {
      const pub = f.store.get('publication', row.bindingId);
      f.graph.assignments.set(row.tenantId + ':' + pub.appId, [
        { id: randomUUID(), intent: 'required', target: { groupId: randomUUID() }, settings: {} },
        { id: randomUUID(), intent: 'available', target: { groupId: randomUUID() }, settings: {} },
      ]);
    }
    const p = await f.bulk.preview({ targets: f.targets }, 'admin');
    for (const rows of f.graph.assignments.values()) rows.reverse();
    const input = {
        planId: p.id,
        revision: p.revision,
        operationKey: randomUUID(),
        targetIds: p.targets.map((t) => t.id),
      },
      results = await Promise.all([f.bulk.commit(input, 'admin'), f.bulk.commit(input, 'admin')]);
    assert.equal(results[0].id, results[1].id);
    assert.equal(f.store.all('mspBulkOperation').length, 1);
    assert.equal(f.store.all('mspBulkTarget').length, 2);
    await assert.rejects(
      f.bulk.commit({ ...input, targetIds: input.targetIds.slice(1) }, 'admin'),
      /another bulk request/,
    );
  } finally {
    f.store.close();
  }
});

test('bulk cancellation during asynchronous validation cannot requeue the target', async () => {
  const f = fixture();
  try {
    const { o } = await f.start(),
      target = f.store.all('mspBulkTarget')[0];
    f.graph.failGroup = target.assignment.groupIds[0];
    await f.run(target);
    const p = await f.bulk.retryPreview(o.id, target.id, 'admin'),
      list = f.graph.list.bind(f.graph);
    f.graph.list = async (...args) => {
      const rows = await list(...args);
      f.store.put('mspBulkOperation', { ...o, status: 'cancelled' });
      return rows;
    };
    await assert.rejects(
      f.bulk.resume(o.id, target.id, { planId: p.id, revision: p.revision }, 'admin'),
      /cancelled/,
    );
    assert.equal(f.store.all('job').length, 2);
  } finally {
    f.store.close();
  }
});

test('bulk commit rejects a preview that expires while Graph validation is in flight', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-09-11T12:00:00Z') });
  const f = fixture();
  try {
    const p = await f.bulk.preview({ targets: f.targets }, 'admin');
    const list = f.graph.list.bind(f.graph);
    let checked = 0;
    f.graph.list = async (...args) => {
      const rows = await list(...args);
      checked++;
      t.mock.timers.setTime(Date.parse(p.expiresAt));
      return rows;
    };
    await assert.rejects(
      f.bulk.commit(
        {
          planId: p.id,
          revision: p.revision,
          operationKey: randomUUID(),
          targetIds: p.targets.map((t) => t.id),
        },
        'admin',
      ),
      /expired during validation/,
    );
    assert.equal(checked, 2);
    assert.equal(f.store.all('mspBulkOperation').length, 0);
    assert.equal(f.store.all('mspBulkTarget').length, 0);
    assert.equal(f.store.all('job').length, 0);
    assert.equal(f.graph.writes.length, 0);
  } finally {
    f.store.close();
  }
});

test('bulk resume rejects expiry during Graph validation without consuming review or requeuing', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-09-11T12:00:00Z') });
  const f = fixture();
  try {
    const { o } = await f.start(),
      target = f.store.all('mspBulkTarget')[0];
    f.graph.failGroup = target.assignment.groupIds[0];
    await f.run(target);
    const p = await f.bulk.retryPreview(o.id, target.id, 'admin'),
      list = f.graph.list.bind(f.graph);
    const before = f.store.get('mspBulkTarget', target.id),
      jobCount = f.store.all('job').length,
      writeCount = f.graph.writes.length;
    f.graph.list = async (...args) => {
      const rows = await list(...args);
      t.mock.timers.setTime(Date.parse(p.expiresAt));
      return rows;
    };
    await assert.rejects(
      f.bulk.resume(o.id, target.id, { planId: p.id, revision: p.revision }, 'admin'),
      /expired during validation/,
    );
    assert.deepEqual(f.store.get('mspBulkTarget', target.id), before);
    assert.equal(f.store.get('mspBulkResumePlan', p.id).usedAt, undefined);
    assert.equal(f.store.all('job').length, jobCount);
    assert.equal(f.graph.writes.length, writeCount);
  } finally {
    f.store.close();
  }
});
