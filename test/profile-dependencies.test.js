import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { passwordHash } from '../server/security.js';
import { protectionReasons } from '../server/retention-recovery.js';
import { tempDir } from './temp.js';

function fixture(t) {
  const dataDir = tempDir('profile-dependencies-'),
    graph = new FakeDeploymentGraph();
  const c = createApplication({ dataDir, graph, password: 'Dependency fixture password' });
  const tenant = c.store.put('tenant', {
      id: 'dependency-customer',
      name: 'Test customer',
      directoryId: randomUUID(),
    }),
    recipe = c.store.put('recipe', {
      ...c.store.all('recipe', 'local')[0],
      id: randomUUID(),
      tenantId: tenant.id,
    }),
    prerequisite = graph.add(tenant.id, undefined, 'Test runtime'),
    target = graph.add(tenant.id, undefined, 'Test application');
  target.committedContentVersion = '1';
  prerequisite.committedContentVersion = '1';
  const publication = c.store.put('publication', {
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: recipe.id,
    appId: target.id,
    buildId: 'test-build',
    version: '1.0',
  });
  t.after(() => {
    c.store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const input = (changes = {}) => ({
    expectedDirectoryId: tenant.directoryId,
    revision: c.profileDependencies.view(tenant, recipe.id).revision,
    enabled: true,
    dependencies: [{ appId: prerequisite.id, mode: 'autoInstall' }],
    ...changes,
  });
  const save = async (changes) =>
    c.profileDependencies.save(
      tenant,
      recipe.id,
      await c.profileDependencies.prepare(tenant, recipe.id, input(changes)),
      'operator',
    );
  return { ...c, graph, tenant, recipe, prerequisite, target, publication, input, save };
}

test('profile dependencies save without Intune writes, stay out of recipes, clone within the customer and protect prerequisites', async (t) => {
  const f = fixture(t);
  await f.save();
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.store.get('recipe', f.recipe.id).dependencies, undefined);
  const view = f.profileDependencies.view(f.tenant, f.recipe.id);
  assert.equal(view.dependencies[0].name, 'Test runtime');
  assert.equal(view.revision, 1);
  assert.ok(
    protectionReasons(f.store, f.tenant.id, { appId: f.prerequisite.id }).includes(
      'Selected prerequisite in application dependency settings',
    ),
  );
  f.profileDependencies.clone(f.tenant, f.recipe.id, 'clone');
  assert.equal(f.profileDependencies.view(f.tenant, 'clone').dependencies.length, 1);
  await assert.rejects(
    f.profileDependencies.prepare(f.tenant, f.recipe.id, f.input({ revision: 0 })),
    /changed/,
  );
  await f.save({ enabled: false });
  assert.ok(
    !protectionReasons(f.store, f.tenant.id, { appId: f.prerequisite.id }).includes(
      'Selected prerequisite in application dependency settings',
    ),
  );
});

test('save validates customer ownership, own versions, duplicate entries, update-only behavior and directory changes', async (t) => {
  const f = fixture(t),
    foreign = f.graph.add('other');
  await assert.rejects(f.save({ dependencies: [{ appId: foreign.id, mode: 'detect' }] }), /tenant/);
  await assert.rejects(
    f.save({ dependencies: [{ appId: f.target.id, mode: 'detect' }] }),
    /own published/,
  );
  await assert.rejects(
    f.save({ dependencies: [...f.input().dependencies, ...f.input().dependencies] }),
    /once/,
  );
  f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId: 'another',
    appId: f.prerequisite.id,
    updatesOnly: true,
  });
  await assert.rejects(f.save(), /update-only/);
  await f.save({ dependencies: [{ appId: f.prerequisite.id, mode: 'detect' }] });
  f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
  await assert.rejects(f.save(), /directory/);
  const rebound = f.store.get('tenant', f.tenant.id);
  assert.equal(f.profileDependencies.view(rebound, f.recipe.id).stale, true);
  assert.deepEqual(f.profileDependencies.view(rebound, f.recipe.id).dependencies, []);
  await assert.rejects(f.worker.configurePublication(rebound, f.publication, { recipe: {} }), {
    code: 'WRITE_DIRECTORY_REVIEW',
  });
  await assert.rejects(
    f.profileDependencies.applyPublication(rebound, f.publication),
    /Review dependency settings/,
  );
  assert.equal(f.graph.writes.length, 0);
});

test('publication applies and verifies prerequisites before other configuration, preserves supersedence, and blocks assignments while pending', async (t) => {
  const f = fixture(t);
  await f.save();
  const previous = f.graph.add(f.tenant.id);
  f.graph.relations.set(f.tenant.id + ':' + f.target.id, [
    {
      '@odata.type': '#microsoft.graph.mobileAppSupersedence',
      targetId: previous.id,
      supersedenceType: 'update',
    },
  ]);
  let checked = false;
  f.worker.assignmentControls = {
    applyPublication: async () => {
      checked = true;
      assert.equal(
        (await f.worker.deployment.dependencies(f.tenant, f.target.id)).dependencies[0].appId,
        f.prerequisite.id,
      );
      assert.throws(
        () => f.worker.deployment.checkDirect(f.store.get('publication', f.publication.id), {}),
        /configuration/,
      );
    },
  };
  await f.worker.configurePublication(f.tenant, f.publication, { recipe: {} });
  assert.equal(checked, true);
  assert.equal(f.store.get('publication', f.publication.id).configurationStatus, 'completed');
  assert.equal(
    f.graph.relations
      .get(f.tenant.id + ':' + f.target.id)
      .filter((r) => r['@odata.type'].endsWith('mobileAppSupersedence')).length,
    1,
  );
  assert.equal(f.graph.writes.length, 1);
  await f.worker.configurePublication(f.tenant, f.store.get('publication', f.publication.id), {
    recipe: {},
  });
  assert.equal(f.graph.writes.length, 1);
});

test('lost response remains retryable without duplicate writes and freezes the policy for the publication', async (t) => {
  const f = fixture(t);
  await f.save();
  const request = f.graph.request.bind(f.graph);
  let once = true;
  f.graph.request = async (...args) => {
    const result = await request(...args);
    if (once && args[1].endsWith('/updateRelationships')) {
      once = false;
      throw Error('Connection lost after acceptance');
    }
    return result;
  };
  await assert.rejects(
    f.worker.configurePublication(f.tenant, f.publication, { recipe: {} }),
    /needs recovery/,
  );
  const failed = f.store.get('publication', f.publication.id);
  assert.equal(failed.configurationStatus, 'failed');
  assert.equal(f.graph.writes.length, 1);
  await assert.rejects(f.save(), /configuration/);
  await f.worker.configurePublication(f.tenant, failed, { recipe: {} });
  assert.equal(f.graph.writes.length, 1);
  assert.equal(f.store.get('publication', failed.id).configurationStatus, 'completed');
  await f.save({ dependencies: [] });
  await f.worker.configurePublication(f.tenant, f.store.get('publication', failed.id), {
    recipe: {},
  });
  assert.equal(
    (await f.worker.deployment.dependencies(f.tenant, f.target.id)).dependencies.length,
    1,
  );
});

test('unmanaged profiles preserve live dependencies; cycles and late directory changes prevent writes', async (t) => {
  const f = fixture(t);
  await f.worker.configurePublication(f.tenant, f.publication, { recipe: {} });
  assert.equal(f.graph.writes.length, 0);
  const publication = f.store.put('publication', {
    ...f.publication,
    id: randomUUID(),
    dependencyConfiguration: undefined,
  });
  await f.save();
  f.graph.relations.set(f.tenant.id + ':' + f.prerequisite.id, [
    {
      '@odata.type': '#microsoft.graph.mobileAppDependency',
      sourceId: f.prerequisite.id,
      targetId: f.target.id,
      dependencyType: 'detect',
    },
  ]);
  await assert.rejects(
    f.worker.configurePublication(f.tenant, publication, { recipe: {} }),
    /circular/,
  );
  assert.equal(f.graph.writes.length, 0);
  f.graph.relations.clear();
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (tenant, path, method, body, options) => {
    if (path.endsWith('/updateRelationships')) {
      f.store.put('tenant', { ...tenant, directoryId: randomUUID() });
      await options.beforeWrite();
    }
    return request(tenant, path, method, body, options);
  };
  await assert.rejects(
    f.worker.configurePublication(f.tenant, f.store.get('publication', publication.id), {
      recipe: {},
    }),
    /directory/,
  );
  assert.equal(f.graph.writes.length, 0);
});

test('application API saves dependencies atomically on create/edit and enforces authorization and CSRF', async (t) => {
  const f = fixture(t);
  for (const role of ['operator', 'viewer'])
    f.store.put('user', {
      id: role,
      role,
      name: role,
      tenantIds: [f.tenant.id],
      passwordHash: passwordHash('Fixture ' + role),
    });
  const server = f.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body, token = csrf) => {
    const response = await fetch(base + path, {
      method,
      headers: { cookie, 'x-csrf-token': token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (role) => {
    const r = await api('/login', 'POST', { username: role, password: 'Fixture ' + role });
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  const prefix = '/tenants/' + f.tenant.id,
    path = prefix + '/recipes/' + f.recipe.id;
  await login('operator');
  const initial = f.store.get('recipe', f.recipe.id),
    bad = await api(path, 'PUT', {
      ...initial,
      name: 'Should not save',
      dependencyPolicy: f.input({ dependencies: [{ appId: randomUUID(), mode: 'detect' }] }),
    });
  assert.equal(bad.status, 404);
  assert.equal(f.store.get('recipe', initial.id).name, initial.name);
  let result = await api(path, 'PUT', { ...initial, dependencyPolicy: f.input() });
  assert.equal(result.status, 200, result.data.error);
  assert.equal((await api(path + '/dependencies')).data.dependencies.length, 1);
  result = await api(path, 'PUT', { ...result.data, name: 'Updated application' });
  assert.equal(result.status, 200);
  assert.equal((await api(path + '/dependencies')).data.dependencies.length, 1);
  assert.equal(
    (await api(path, 'PUT', { ...result.data, dependencyPolicy: f.input() }, 'wrong')).status,
    403,
  );
  const created = await api(prefix + '/recipes', 'POST', {
    ...initial,
    profileName: 'With prerequisites',
    dependencyPolicy: f.input({ revision: 0 }),
  });
  assert.equal(created.status, 201, created.data.error);
  assert.equal(
    (await api(prefix + '/recipes/' + created.data.id + '/dependencies')).data.dependencies.length,
    1,
  );
  await login('viewer');
  assert.equal((await api(path + '/dependencies')).status, 200);
  assert.equal((await api(path, 'PUT', initial)).status, 403);
  assert.equal((await api('/tenants/other/recipes/' + initial.id + '/dependencies')).status, 404);
  assert.equal(f.graph.writes.length, 0);
});
