import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Deployment } from '../server/deployment.js';
import { Inventory } from '../server/inventory.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { createApplication } from '../server/index.js';
import { RetentionRecoveryGraph, seedRetentionRecovery } from './retention-recovery-fixture.js';
import { tempDir } from './temp.js';

function fixture() {
  const store = new Store(join(tempDir('factory-lifecycle-locks-'), 'db.sqlite')),
    graph = new FakeDeploymentGraph(),
    deployment = new Deployment(store, graph),
    inventory = new Inventory(store, graph, deployment);
  return { store, graph, deployment, inventory, tenant: { id: 'lab' } };
}

test('dependency validation rechecks lifecycle ownership after asynchronous Graph reads', async () => {
  const { store, graph, deployment, tenant } = fixture(),
    app = graph.add('lab');
  try {
    const original = await deployment.dependencies(tenant, app.id);
    let owned = false,
      reads = 0;
    deployment.assertLifecycleAvailable = () => {
      if (owned) throw Object.assign(Error('A transition owns this application'), { status: 409 });
    };
    const request = graph.request.bind(graph);
    graph.request = async (...args) => {
      const result = await request(...args);
      if (args[1].endsWith('/relationships') && ++reads === 2) owned = true;
      return result;
    };
    await assert.rejects(
      () =>
        deployment.setDependencies(
          tenant,
          app.id,
          { revision: original.revision, dependencies: [] },
          'operator',
        ),
      /transition owns/,
    );
    assert.equal(graph.writes.length, 0);
    assert.equal(deployment.locks.size, 0);
  } finally {
    store.close();
  }
});

test('direct assignment and inventory editing share one application lock and release it after failure', async () => {
  const { store, graph, deployment, inventory, tenant } = fixture(),
    app = graph.add('lab');
  let release;
  const request = graph.request.bind(graph);
  let first = true;
  graph.request = async (...args) => {
    if (first) {
      first = false;
      await new Promise((r) => {
        release = r;
      });
    }
    return request(...args);
  };
  try {
    const work = deployment.assign(
      tenant,
      { tenantId: 'lab', appId: app.id, recipeId: 'profile' },
      { target: 'allDevices', groupIds: [], excludeGroupIds: [], intent: 'required' },
      new Date().toISOString(),
    );
    await assert.rejects(
      () =>
        inventory.editMetadata(
          tenant,
          app.id,
          {
            revision: 'a'.repeat(64),
            app: {
              displayName: 'Changed',
              publisher: 'Vendor',
              description: '',
              installCommandLine: 'install',
              uninstallCommandLine: 'uninstall',
            },
          },
          'operator',
        ),
      /Another deployment edit/,
    );
    release();
    await work;
    assert.equal(deployment.locks.size, 0);
    assert.equal(graph.writes.length, 1);
    assert.equal(graph.appsByTenant.get('lab:' + app.id).displayName, 'Test app');
  } finally {
    release?.();
    store.close();
  }
});

test('the integrated worker executes approved recovery before taking its busy lock', async () => {
  const dataDir = tempDir('factory-worker-recovery-'),
    graph = new RetentionRecoveryGraph();
  const c = createApplication({
    dataDir,
    graph,
    password: 'Isolated worker test password',
    storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
  });
  try {
    const { tenant, recipe } = seedRetentionRecovery({ ...c, dataDir, graph }, 'worker-lab');
    c.worker.catalogue = null;
    c.worker.groupDirectory = null;
    c.store.put('subscription', {
      tenantId: tenant.id,
      recipeId: recipe.id,
      enabled: true,
      autoPublish: true,
      lastCheckedAt: new Date().toISOString(),
    });
    const request = { recipeId: recipe.id, mode: 'pause' },
      preview = await c.retentionRecovery.recoveryPreview(tenant, request);
    const job = await c.retentionRecovery.approveRecovery(
      tenant,
      { ...request, revision: preview.revision, confirm: true },
      'operator',
    );
    await c.worker.tick();
    assert.equal(c.store.get('lifecycleJob', job.id).status, 'completed');
    const subscription = c.store.all('subscription', tenant.id)[0];
    assert.equal(subscription.paused, true);
    assert.equal(subscription.autoPublish, true);
    assert.equal(c.worker.busy, false);
    assert.equal(c.storage.locked, false);
    assert.equal(graph.writes.length, 0);
  } finally {
    c.store.close();
  }
});
