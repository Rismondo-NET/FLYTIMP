import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  writeFileSync,
  existsSync,
  utimesSync,
  readdirSync,
  lstatSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { validArtifact } from '../server/reuse.js';
import { tempDir } from './temp.js';

const GiB = 1024 ** 3,
  old = '2020-01-01T00:00:00Z';
class RemovalGraph extends FakeDeploymentGraph {
  async request(tenant, path, method = 'GET', body, options = {}) {
    if (method === 'DELETE' && !path.includes('/assignments/')) {
      await options.beforeWrite?.();
      const id = path.split('/').at(-1);
      this.deletions = (this.deletions || 0) + 1;
      if (this.onDelete) await this.onDelete();
      this.appsByTenant.delete(tenant.id + ':' + id);
      this.assignments.delete(tenant.id + ':' + id);
      return {};
    }
    return super.request(tenant, path, method, body, options);
  }
}
function setup() {
  return createApplication({
    dataDir: tempDir('factory-storage-'),
    password: 'Storage test password 2026',
    graph: new RemovalGraph(),
    storageOptions: { disk: () => ({ bavail: 500 * GiB, bsize: 1 }) },
  });
}
test('startup releases reporting after an interrupted deletion without repeating it', (t) => {
  const { store, removal, worker } = setup();
  t.after(() => store.close());
  const tenant = store.get('tenant', 'local');
  const appId = randomUUID();
  const id = `${tenant.id}:${appId}`;
  store.put('appRemoval', { id, tenantId: tenant.id, appId, status: 'pending' });
  assert.throws(() => worker.deviceReporting.assertReportCollectable(tenant, appId), /pending/);
  removal.recoverInterrupted();
  removal.recoverInterrupted();
  assert.equal(store.get('appRemoval', id).status, 'uncertain');
  worker.deviceReporting.assertReportCollectable(tenant, appId);
  assert.equal(worker.graph.deletions || 0, 0);
});
function age(path) {
  const when = new Date(old);
  if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) age(join(path, name));
  utimesSync(path, when, when);
}
function build(ctx, overrides = {}) {
  const id = randomUUID(),
    dir = join(ctx.dataDir, 'artifacts', id);
  mkdirSync(join(dir, 'Source', 'Files'), { recursive: true });
  writeFileSync(join(dir, 'Source', 'Files', 'Installer.msi'), 'installer');
  writeFileSync(join(dir, 'app.intunewin'), 'package');
  age(dir);
  return ctx.store.put('build', {
    id,
    tenantId: 'local',
    recipeId: 'recipe',
    recipe: { name: 'App' },
    release: { version: '1.0', architecture: 'x64' },
    packagePath: join(dir, 'app.intunewin'),
    createdAt: old,
    ...overrides,
  });
}
function deleteInput(preview) {
  return {
    revision: preview.revision,
    confirmAppId: preview.id,
    removeAssignments: true,
    disableAutoPublish: true,
  };
}

test('the worker requeues a build when storage cleanup is deferred by an active edit', async (t) => {
  const now = Date.parse('2026-11-27T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const c = setup();
  try {
    const recipe = c.store.all('recipe', 'local')[0];
    c.storage.save({ ...c.storage.policy(), enabled: true }, 'admin');
    c.storage.disk = () => ({ bavail: 1, bsize: 1 });
    c.storage.mutations = 1;
    const job = c.worker.enqueue(
      'build',
      'local',
      {
        recipeId: recipe.id,
        recipe,
        release: {
          version: '1.0',
          architecture: 'x64',
          type: 'msi',
          uri: 'https://example.com/app.msi',
        },
        settings: {},
      },
      'operator',
    );
    await c.worker.run(job);
    const saved = c.store.get('job', job.id);
    assert.equal(saved.status, 'queued');
    assert.equal(saved.code, 'STORAGE_CLEANUP_DEFERRED');
    assert.equal(saved.waitReason, 'deliveryDeferred');
    assert.match(saved.message, /cleanup deferred/i);
    assert.ok(Date.parse(saved.notBefore) > now);
    assert.equal(saved.error, undefined);
    assert.equal(saved.finishedAt, undefined);
    assert.equal(c.store.all('build').length, 0);
  } finally {
    c.store.close();
  }
});

test('local deletion preserves Intune/history, releases shared bytes only after the final reference, and prevents reuse', async () => {
  const ctx = setup(),
    { store, storage } = ctx;
  try {
    const b = build(ctx),
      other = store.put('build', {
        ...b,
        id: randomUUID(),
        tenantId: 'other',
        packagePath: process.platform === 'win32' ? b.packagePath.toUpperCase() : b.packagePath,
      });
    store.put('publication', { tenantId: 'local', buildId: b.id, appId: randomUUID() });
    let preview = await storage.previewBuild(b);
    assert.equal(preview.shared, true);
    assert.equal(preview.reclaimBytes, 0);
    await storage.removeBuild(b, { revision: preview.revision }, 'operator');
    assert.ok(existsSync(b.packagePath));
    assert.ok(store.get('build', b.id).artifactsDeletedAt);
    assert.equal(store.all('publication').length, 1);
    assert.equal(await validArtifact(store.get('build', b.id)), false);
    preview = await storage.previewBuild(other);
    assert.equal(preview.shared, false);
    assert.ok(preview.reclaimBytes > 0);
    await storage.removeBuild(other, { revision: preview.revision }, 'other-operator');
    assert.equal(existsSync(b.packagePath), false);
    assert.throws(
      () => storage.requireAvailable(store.get('build', b.id)),
      (e) => e.status === 410,
    );
  } finally {
    store.close();
  }
});

test('pins, active/paused rollouts, unresolved uploads, downloads and in-flight work block local deletion', async () => {
  const ctx = setup(),
    { store, storage, worker } = ctx;
  try {
    const b = build(ctx),
      pub = store.put('publication', { tenantId: 'local', buildId: b.id, appId: randomUUID() }),
      roll = store.put('rollout', { tenantId: 'local', publicationId: pub.id, status: 'paused' });
    assert.match((await storage.previewBuild(b)).reasons.join(), /rollout/);
    store.remove('rollout', roll.id);
    const job = store.put('job', {
      tenantId: 'local',
      kind: 'publish',
      status: 'interrupted',
      payload: { buildId: b.id },
    });
    assert.match((await storage.previewBuild(b)).reasons.join(), /unresolved/);
    store.remove('job', job.id);
    storage.downloads.set(b.id, 1);
    assert.match((await storage.previewBuild(b)).reasons.join(), /Download/);
    storage.downloads.clear();
    const pinned = store.put('build', { ...b, pinned: true });
    await assert.rejects(
      async () =>
        await storage.removeBuild(
          pinned,
          { revision: (await storage.previewBuild(pinned)).revision },
          'admin',
        ),
      /Pinned/,
    );
    const fresh = store.put('build', { ...pinned, pinned: false });
    worker.busy = true;
    await assert.rejects(
      async () =>
        await storage.removeBuild(
          fresh,
          { revision: (await storage.previewBuild(fresh)).revision },
          'admin',
        ),
      /current job/,
    );
    worker.busy = false;
    const preview = await storage.previewBuild(fresh);
    store.put('build', { ...fresh, pinned: true });
    await assert.rejects(
      async () =>
        await storage.removeBuild(
          store.get('build', b.id),
          { revision: preview.revision },
          'admin',
        ),
      /changed/,
    );
    assert.ok(existsSync(b.packagePath));
  } finally {
    store.close();
  }
});

test('retention protects latest two versions and shared protected copies, removes aged failed/orphan outputs', async () => {
  const ctx = setup(),
    { store, storage } = ctx;
  try {
    const oldest = build(ctx),
      second = build(ctx, {
        release: { version: '2', architecture: 'x64' },
        createdAt: '2020-02-01',
      }),
      newest = build(ctx, {
        release: { version: '3', architecture: 'x64' },
        createdAt: '2020-03-01',
      });
    const orphan = join(storage.root, randomUUID());
    mkdirSync(orphan);
    writeFileSync(join(orphan, 'partial'), 'partial download');
    age(orphan);
    const protectedCopy = store.put('build', {
      ...oldest,
      id: randomUUID(),
      tenantId: 'other',
      pinned: true,
    });
    let plan = await storage.plan();
    assert.equal(plan.entries.find((e) => e.id === oldest.id).selected, undefined);
    store.put('build', { ...protectedCopy, artifactsDeletedAt: old });
    plan = await storage.plan();
    assert.equal(plan.entries.find((e) => e.id === oldest.id).selected, true);
    const result = await storage.clean('admin');
    assert.equal(result.removed.length, 2);
    assert.equal(existsSync(oldest.packagePath), false);
    assert.ok(existsSync(second.packagePath));
    assert.ok(existsSync(newest.packagePath));
    assert.equal(existsSync(orphan), false);
    assert.ok(store.get('build', oldest.id).artifactsDeletedAt);
    assert.equal(storage.policy().enabled, false);
  } finally {
    store.close();
  }
});

test('cleanup rejects paths outside artifacts and nested junctions, without touching their targets', async () => {
  const ctx = setup(),
    { store, storage } = ctx;
  try {
    const outside = join(ctx.dataDir, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    const b = build(ctx);
    await assert.rejects(
      async () => await storage.previewBuild({ ...b, packagePath: join(outside, 'keep.txt') }),
      /outside/,
    );
    const dir = storage.directory(b.packagePath);
    symlinkSync(outside, join(dir, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(async () => await storage.previewBuild(b), /symbolic link|junction/);
    const result = await storage.clean('admin');
    assert.equal(result.removed.length, 0);
    assert.ok(existsSync(join(outside, 'keep.txt')));
    assert.ok(existsSync(b.packagePath));
  } finally {
    store.close();
  }
});

test('pressure cleanup respects protections and blocks new builds when targets cannot be reached', async () => {
  const ctx = setup(),
    { store, storage } = ctx;
  try {
    const b = build(ctx);
    storage.save({ ...storage.policy(), enabled: true }, 'admin');
    storage.disk = () => ({ bavail: 12 * GiB, bsize: 1 });
    assert.equal((await storage.plan()).pressure, true);
    await assert.rejects(storage.beforeBuild(), /free space is below the target of \d+ GiB/);
    assert.ok(existsSync(b.packagePath));
    storage.disk = () => ({ bavail: 500 * GiB, bsize: 1 });
    await storage.beforeBuild();
    const plan = storage.plan.bind(storage);
    storage.plan = async () => ({ ...(await plan()), totalBytes: 101 * GiB });
    storage.save({ ...storage.policy(), maxArtifactGiB: 100 }, 'admin');
    await assert.rejects(storage.beforeBuild(), /more than their limit of 100 GiB/);
  } finally {
    store.close();
  }
});

test('Intune deletion requires fresh preview and explicit assignment/automation acknowledgement, preserves local files', async () => {
  const ctx = setup(),
    { store, worker, removal } = ctx,
    graph = worker.graph,
    tenant = { id: 'local' };
  try {
    const b = build(ctx),
      app = graph.add('local'),
      pub = store.put('publication', {
        tenantId: 'local',
        buildId: b.id,
        recipeId: b.recipeId,
        appId: app.id,
        automatic: true,
      });
    store.put('subscription', {
      id: 'sub',
      tenantId: 'local',
      recipeId: b.recipeId,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
    });
    graph.assignments.set('local:' + app.id, [
      {
        id: 'assignment',
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
      },
    ]);
    let preview = await removal.preview(tenant, app.id);
    await assert.rejects(
      () =>
        removal.remove(
          tenant,
          app.id,
          { ...deleteInput(preview), removeAssignments: false },
          'admin',
        ),
      /assignments/,
    );
    await assert.rejects(
      () =>
        removal.remove(
          tenant,
          app.id,
          { ...deleteInput(preview), disableAutoPublish: false },
          'admin',
        ),
      /automatic publishing/,
    );
    app.lastModifiedDateTime = 'changed';
    await assert.rejects(
      () => removal.remove(tenant, app.id, deleteInput(preview), 'admin'),
      /changed/,
    );
    preview = await removal.preview(tenant, app.id);
    await removal.remove(tenant, app.id, deleteInput(preview), 'admin');
    assert.equal(graph.deletions, 1);
    assert.ok(store.get('publication', pub.id).deletedAt);
    assert.equal(store.get('subscription', 'sub').autoPublish, false);
    assert.ok(existsSync(b.packagePath));
    assert.equal((await worker.inventory.sync(tenant)).missing.length, 0);
    assert.equal(await worker.inventory.publication(tenant, b, false), null);
    await assert.rejects(() => worker.deployment.app(tenant, app.id), /deleted/);
  } finally {
    store.close();
  }
});

test('Intune dependency/supersedence relationships, active rollouts and queued work prevent deletion', async () => {
  const ctx = setup(),
    { store, worker, removal } = ctx,
    graph = worker.graph,
    tenant = { id: 'local' };
  try {
    const app = graph.add('local'),
      pub = store.put('publication', { tenantId: 'local', appId: app.id, recipeId: 'recipe' });
    graph.relations.set('local:' + app.id, [
      {
        targetType: 'parent',
        targetId: randomUUID(),
        '@odata.type': '#microsoft.graph.mobileAppDependency',
      },
    ]);
    let p = await removal.preview(tenant, app.id);
    assert.match(p.reasons.join(), /relationships/);
    await assert.rejects(
      () => removal.remove(tenant, app.id, deleteInput(p), 'admin'),
      /relationships/,
    );
    graph.relations.clear();
    const r = store.put('rollout', { tenantId: 'local', appId: app.id, status: 'paused' });
    p = await removal.preview(tenant, app.id);
    assert.match(p.reasons.join(), /rollout/);
    store.remove('rollout', r.id);
    const j = store.put('job', {
      tenantId: 'local',
      kind: 'assign',
      status: 'queued',
      payload: { publicationId: pub.id },
    });
    p = await removal.preview(tenant, app.id);
    assert.match(p.reasons.join(), /queued/);
    store.remove('job', j.id);
    assert.equal(graph.deletions, undefined);
  } finally {
    store.close();
  }
});

test('failed Intune deletion retains history, stops auto-publish, releases the lock and reconciles an already missing app', async () => {
  const ctx = setup(),
    { store, worker, removal, storage } = ctx,
    graph = worker.graph,
    tenant = { id: 'local' };
  try {
    const app = graph.add('local'),
      pub = store.put('publication', { tenantId: 'local', recipeId: 'recipe', appId: app.id });
    store.put('subscription', {
      id: 'sub',
      tenantId: 'local',
      recipeId: 'recipe',
      autoPublish: true,
    });
    graph.onDelete = async () => {
      assert.equal(storage.locked, false);
      assert.equal(removal.locks.has('local:' + app.id), true);
      assert.equal(store.get('appRemoval', 'local:' + app.id).status, 'pending');
      assert.equal(store.get('subscription', 'sub').autoPublish, false);
      graph.appsByTenant.delete('local:' + app.id);
      throw Error('Connection interrupted');
    };
    let p = await removal.preview(tenant, app.id);
    await assert.rejects(
      () => removal.remove(tenant, app.id, deleteInput(p), 'admin'),
      /interrupted/,
    );
    assert.equal(store.get('publication', pub.id).deletedAt, undefined);
    assert.equal(store.get('subscription', 'sub').autoPublish, false);
    assert.equal(storage.locked, false);
    assert.equal(removal.locks.has('local:' + app.id), false);
    assert.equal(store.get('appRemoval', 'local:' + app.id).status, 'uncertain');
    p = await removal.preview(tenant, app.id);
    assert.equal(p.missing, true);
    await removal.remove(tenant, app.id, deleteInput(p), 'admin');
    assert.ok(store.get('publication', pub.id).deletedAt);
    assert.equal(graph.deletions, 1);
  } finally {
    store.close();
  }
});

test('the deletion write rechecks its own deployment without holding the global storage lock', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T12:00:00Z') });
  for (const sameProfile of [false, true]) {
    const ctx = setup(),
      { store, worker, removal, storage } = ctx;
    const graph = worker.graph,
      tenant = { id: 'local' },
      app = graph.add(tenant.id);
    try {
      const publication = store.put('publication', {
        tenantId: tenant.id,
        recipeId: 'recipe',
        appId: app.id,
      });
      const request = graph.request.bind(graph);
      graph.request = (tenant, path, method, body, options) => {
        assert.equal(storage.locked, false);
        if (method === 'DELETE')
          store.put('publication', {
            tenantId: tenant.id,
            recipeId: sameProfile ? publication.recipeId : 'unrelated',
            appId: randomUUID(),
          });
        return request(tenant, path, method, body, options);
      };
      const preview = await removal.preview(tenant, app.id);
      const deletion = removal.remove(tenant, app.id, deleteInput(preview), 'admin');
      if (sameProfile) {
        await assert.rejects(deletion, /local deployment state changed/i);
        assert.equal(graph.deletions, undefined);
        assert.ok(graph.appsByTenant.has(`local:${app.id}`));
        assert.equal(store.get('appRemoval', `local:${app.id}`), null);
      } else {
        assert.equal((await deletion).deleted, true);
        assert.equal(graph.deletions, 1);
      }
      assert.equal(removal.locks.has(`local:${app.id}`), false);
    } finally {
      store.close();
    }
  }
});

test('storage API enforces tenant isolation, roles, CSRF, previews and removal locks', async () => {
  const ctx = setup(),
    { app, store, storage, worker } = ctx,
    server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  let cookie = '',
    csrf = '';
  const url = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (path, method = 'GET', body, token = csrf) => {
    const response = await fetch(url + path, {
      method,
      headers: { cookie, 'Content-Type': 'application/json', 'x-csrf-token': token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json(), headers: response.headers };
  };
  try {
    const b = build(ctx);
    assert.equal((await request('/storage')).status, 401);
    const login = await request('/login', 'POST', { password: 'Storage test password 2026' });
    cookie = login.headers.get('set-cookie').split(';')[0];
    csrf = login.body.csrf;
    const admin = store.get('user', 'admin');
    assert.equal((await request('/storage')).status, 200);
    assert.equal(
      (await request(`/tenants/local/builds/${b.id}/files`, 'DELETE', {}, 'wrong')).status,
      403,
    );
    store.put('tenant', { id: 'other' });
    assert.equal((await request(`/tenants/other/builds/${b.id}/deletion`)).status, 404);
    assert.equal(
      (await request(`/tenants/local/builds/${b.id}/files`, 'DELETE', { revision: 'stale' }))
        .status,
      409,
    );
    assert.equal(
      (await request('/storage/cleanup', 'POST', { confirm: true, revision: 'stale' })).status,
      409,
    );
    store.put('user', { ...admin, role: 'viewer' });
    assert.equal((await request(`/tenants/local/builds/${b.id}/files`, 'DELETE', {})).status, 403);
    store.put('user', { ...admin, role: 'operator', tenantIds: ['local'] });
    assert.equal((await request('/storage')).status, 403);
    const remote = worker.graph.add('other');
    assert.equal((await request(`/tenants/local/deployments/${remote.id}/deletion`)).status, 404);
    store.put('user', admin);
    storage.locked = true;
    assert.equal((await request('/storage/policy', 'PUT', storage.policy())).status, 409);
    storage.locked = false;
    const p = await request(`/tenants/local/builds/${b.id}/deletion`);
    assert.equal(
      (
        await request(`/tenants/local/builds/${b.id}/files`, 'DELETE', {
          revision: p.body.revision,
        })
      ).status,
      200,
    );
    assert.equal((await request(`/tenants/local/builds/${b.id}/download`)).status, 410);
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});

test('deleting a failed Intune upload cancels its unresolved job and releases recovery protection', async () => {
  const ctx = setup(),
    { store, worker, removal, storage } = ctx,
    tenant = { id: 'local' },
    graph = worker.graph;
  try {
    const b = build(ctx),
      app = graph.add('local'),
      publicationKey = randomUUID();
    app.notes = `PackageFactoryConsole publication=${publicationKey}`;
    app.publishingState = 'processing';
    const job = store.put('job', {
      tenantId: 'local',
      kind: 'publish',
      status: 'failed',
      uploadAttempted: true,
      payload: { recipeId: b.recipeId, buildId: b.id, publicationKey },
    });
    store.put('subscription', {
      id: 'sub',
      tenantId: 'local',
      recipeId: b.recipeId,
      autoPublish: true,
    });
    assert.match((await storage.previewBuild(b)).reasons.join(), /unresolved/);
    const p = await removal.preview(tenant, app.id);
    assert.deepEqual(p.uploadJobIds, [job.id]);
    assert.equal(p.automaticPublishing, true);
    await removal.remove(tenant, app.id, deleteInput(p), 'admin');
    assert.equal(store.get('job', job.id).status, 'cancelled');
    assert.equal(store.get('subscription', 'sub').autoPublish, false);
    assert.deepEqual((await storage.previewBuild(b)).reasons, []);
  } finally {
    store.close();
  }
});
