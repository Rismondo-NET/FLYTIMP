import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Graph } from '../server/graph.js';
import { Deployment } from '../server/deployment.js';
import { Store } from '../server/store.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { defaults } from '../server/domain.js';

import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';
const dependency = (sourceId, targetId, dependencyType = 'autoInstall') => ({
  '@odata.type': '#microsoft.graph.mobileAppDependency',
  sourceId,
  targetId,
  targetType: 'child',
  dependencyType,
});

test('native dependencies preserve supersedence, support both behaviors, reject stale edits, cycles and other tenants', async () => {
  const store = new Store(join(tempDir('factory-deps-'), 'db.sqlite')),
    graph = new FakeDeploymentGraph(),
    d = new Deployment(store, graph),
    tenant = { id: 'a' };
  const parent = graph.add('a'),
    first = graph.add('a'),
    second = graph.add('a'),
    sup = graph.add('a'),
    foreign = graph.add('b');
  graph.relations.set('a:' + parent.id, [
    {
      '@odata.type': '#microsoft.graph.mobileAppSupersedence',
      sourceId: parent.id,
      targetId: sup.id,
      targetType: 'child',
      supersedenceType: 'update',
    },
    dependency(first.id, parent.id),
  ]);
  try {
    const original = await d.dependencies(tenant, parent.id);
    assert.equal(original.dependencies.length, 0);
    const saved = await d.setDependencies(
      tenant,
      parent.id,
      {
        revision: original.revision,
        dependencies: [
          { appId: first.id, mode: 'autoInstall' },
          { appId: second.id, mode: 'detect' },
        ],
      },
      'admin',
    );
    assert.equal(saved.dependencies.length, 2);
    assert.equal(graph.writes.length, 1);
    assert.equal(graph.writes[0].body.relationships[0].supersedenceType, 'update');
    assert.deepEqual(
      graph.writes[0].body.relationships
        .filter((r) => r.dependencyType)
        .map((r) => r.dependencyType),
      ['autoInstall', 'detect'],
    );
    await assert.rejects(
      () =>
        d.setDependencies(
          tenant,
          parent.id,
          { revision: original.revision, dependencies: [] },
          'admin',
        ),
      /changed/,
    );
    await assert.rejects(
      () =>
        d.setDependencies(
          tenant,
          parent.id,
          { revision: saved.revision, dependencies: [{ appId: parent.id, mode: 'autoInstall' }] },
          'admin',
        ),
      /itself/,
    );
    graph.relations.set('a:' + second.id, [dependency(second.id, parent.id)]);
    await assert.rejects(
      () =>
        d.setDependencies(
          tenant,
          parent.id,
          { revision: saved.revision, dependencies: [{ appId: second.id, mode: 'detect' }] },
          'admin',
        ),
      /circular/,
    );
    await assert.rejects(
      () =>
        d.setDependencies(
          tenant,
          parent.id,
          { revision: saved.revision, dependencies: [{ appId: foreign.id, mode: 'autoInstall' }] },
          'admin',
        ),
      /tenant/,
    );
    store.put('publication', { tenantId: 'a', appId: first.id, updatesOnly: true });
    await assert.rejects(
      () =>
        d.setDependencies(
          tenant,
          parent.id,
          { revision: saved.revision, dependencies: [{ appId: first.id, mode: 'autoInstall' }] },
          'admin',
        ),
      /update-only/,
    );
    assert.equal(graph.writes.length, 1);
    const removed = await d.setDependencies(
      tenant,
      parent.id,
      { revision: saved.revision, dependencies: [] },
      'admin',
    );
    assert.deepEqual(removed.dependencies, []);
    assert.equal(graph.relations.get('a:' + parent.id).length, 1);
  } finally {
    store.close();
  }
});

test('direct assignments work without rings and reconcile partial failure without changing existing targets', async () => {
  const store = new Store(join(tempDir('factory-direct-'), 'db.sqlite')),
    graph = new FakeDeploymentGraph(),
    d = new Deployment(store, graph),
    tenant = { id: 'a' },
    app = graph.add('a');
  const pub = { tenantId: 'a', appId: app.id, recipeId: 'recipe', updatesOnly: true },
    one = randomUUID(),
    two = randomUUID(),
    exclude = randomUUID(),
    input = {
      target: 'groups',
      groupIds: [one, two],
      excludeGroupIds: [exclude],
      intent: 'required',
      deadlineDays: 2,
    };
  graph.failGroup = two;
  try {
    await assert.rejects(() => d.assign(tenant, pub, input, '2026-09-10T10:00:00Z'), /Transient/);
    assert.equal(graph.writes.length, 2);
    graph.failGroup = null;
    await d.assign(tenant, pub, input, '2026-09-10T10:00:00Z');
    assert.equal(graph.writes.length, 3);
    assert.equal(
      graph.writes[0].body.target['@odata.type'],
      '#microsoft.graph.exclusionGroupAssignmentTarget',
    );
    assert.equal(
      graph.writes[2].body.settings.installTimeSettings.deadlineDateTime,
      '2026-09-12T10:00:00.000Z',
    );
    await d.assign(
      tenant,
      pub,
      { ...input, target: 'allDevices', groupIds: [] },
      '2026-09-10T10:00:00Z',
    );
    assert.equal(
      graph.writes.at(-1).body.target['@odata.type'],
      '#microsoft.graph.allDevicesAssignmentTarget',
    );
    assert.throws(() => d.checkDirect(pub, { ...input, intent: 'available' }), /Required/);
    assert.throws(() => d.checkDirect(pub, { ...input, excludeGroupIds: [one] }), /conflicting/);
    store.put('rollout', { tenantId: 'a', recipeId: 'recipe', status: 'paused' });
    assert.throws(() => d.checkDirect(pub, input), /rollout is active/);
  } finally {
    store.close();
  }
});

test('deployment APIs enforce customer access and viewers; automatic uploads can omit rings; assignment retries stay assignment jobs', async (testContext) => {
  testContext.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const graph = new FakeDeploymentGraph(),
    ctx = createApplication({
      dataDir: tempDir('factory-delivery-api-'),
      password: 'Deployment test password 2026',
      graph,
    }),
    { app, store, worker } = ctx;
  worker.lastSyncAttempt = Date.now(); // Keep this assignment fixture independent of background catalogue network work.
  const t = store.put('tenant', {
      id: 'a',
      name: 'A',
      directoryId: randomUUID(),
      settings: defaults,
    }),
    recipe = store.all('recipe', 'local')[0];
  store.put('recipe', { ...recipe, id: 'recipe-a', tenantId: 'a' });
  store.put('tenant', { id: 'b', name: 'B', directoryId: randomUUID(), settings: defaults });
  const remote = graph.add('a'),
    other = graph.add('b'),
    pub = store.put('publication', {
      id: 'pub-a',
      tenantId: 'a',
      recipeId: 'recipe-a',
      appId: remote.id,
      updatesOnly: true,
    });
  store.put('publication', { id: 'pub-b', tenantId: 'b', appId: other.id });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api` + path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = async (username, password) => {
    const r = await api('/login', 'POST', { username, password });
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  try {
    await login('admin', 'Deployment test password 2026');
    assert.equal(
      (
        await api('/tenants/a/recipes/recipe-a/subscription', 'PUT', {
          enabled: true,
          autoBuild: true,
          autoPublish: true,
          assignmentMode: 'none',
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await api('/tenants/a/recipes/recipe-a/subscription', 'PUT', {
          enabled: true,
          autoBuild: true,
          autoPublish: true,
          assignmentMode: 'rings',
        })
      ).status,
      400,
    );
    store.put('publication', { ...pub, automatic: true, assignmentMode: 'none' });
    worker.schedule();
    assert.equal(store.all('rollout').length, 0);
    assert.equal((await api('/tenants/a/publications/pub-b/dependencies')).status, 404);
    const group = randomUUID(),
      body = { target: 'groups', groupIds: [group], intent: 'required' };
    graph.failGroup = group;
    const queued = await api('/tenants/a/publications/pub-a/assignments', 'POST', body);
    assert.equal(queued.status, 202);
    assert.equal(queued.data.kind, 'assign');
    assert.equal(
      (await api('/tenants/a/publications/pub-a/assignments', 'POST', body)).status,
      409,
    );
    await worker.run(queued.data);
    assert.equal(store.get('job', queued.data.id).status, 'failed');
    graph.failGroup = null;
    const retry = await api(`/tenants/a/jobs/${queued.data.id}/retry`, 'POST', {});
    assert.equal(retry.data.kind, 'assign');
    await worker.run(retry.data);
    assert.equal(store.get('job', queued.data.id).status, 'recovered');
    store.put('user', {
      id: 'viewer',
      name: 'Viewer',
      role: 'viewer',
      tenantIds: ['a'],
      passwordHash: passwordHash('Viewer deployment password'),
    });
    await login('viewer', 'Viewer deployment password');
    assert.equal((await api('/tenants/a/intune-apps')).status, 200);
    assert.equal((await api('/tenants/b/intune-apps')).status, 404);
    assert.equal(
      (await api('/tenants/a/publications/pub-a/assignments', 'POST', body)).status,
      403,
    );
    assert.equal(
      (await api('/tenants/a/publications/pub-a/dependencies', 'PUT', { dependencies: [] })).status,
      403,
    );
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});
