import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { defaults, recipeSchema } from '../server/domain.js';
import { readPolicy, savePolicy } from '../server/installation-context.js';
import { PackageTransfer } from '../server/package-transfer.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { profileFixture } from './profile-fixture.js';
import { deviceReportingFixture, reportingAppId } from './device-reporting-fixture.js';
import { tempDir } from './temp.js';

const seed = recipeSchema.parse(
  JSON.parse(readFileSync(new URL('../catalog/recipes.json', import.meta.url), 'utf8'))[0],
);
const disabled = { status: 403, code: 'USER_INSTALLATIONS_DISABLED' };
const changePolicy = (store, changes) =>
  savePolicy(store, { ...readPolicy(store).policy, ...changes }, 'admin');
const enable = (store, tenant) =>
  changePolicy(store, {
    userInstallationsEnabled: true,
    enabledCustomers: [{ tenantId: tenant.id, directoryId: tenant.directoryId }],
  });
async function fixture(t) {
  const f = await profileFixture();
  t.after(f.close);
  return f;
}
function customer(store) {
  return store.put('tenant', {
    id: 'customer',
    name: 'Customer',
    directoryId: randomUUID(),
    settings: defaults,
  });
}
function assertDisabled(response) {
  assert.equal(response.status, 403, JSON.stringify(response.data));
  assert.equal(response.data.code, 'USER_INSTALLATIONS_DISABLED');
}

test('disabling user installations preserves cleanup and reads while blocking new work', async (t) => {
  const f = await fixture(t),
    { store, worker, api, graph } = f,
    tenant = customer(store);
  enable(store, tenant);
  const recipe = store.put('recipe', {
      ...store.all('recipe', 'local')[0],
      id: randomUUID(),
      tenantId: tenant.id,
      installContext: 'user',
    }),
    base = `/tenants/${tenant.id}`;
  const request = await api(`${base}/recipes/${recipe.id}/build`, 'POST', {});
  assert.equal(request.status, 202);
  await worker.run(request.data);
  const job = store.all('job', tenant.id).find((j) => j.kind === 'build');
  assert.ok(job);
  await worker.run(job);
  assert.equal(store.get('job', job.id).status, 'succeeded');
  // A legacy publication remains removable while new user publication is blocked.
  const build = store.get('build', job.id),
    app = graph.add(tenant.id);
  const pub = store.put('publication', {
      tenantId: tenant.id,
      recipeId: recipe.id,
      buildId: build.id,
      appId: app.id,
      version: '1.0',
      updatesOnly: false,
      configurationStatus: 'completed',
    }),
    subscription = store.put('subscription', {
      id: `${tenant.id}:${recipe.id}`,
      tenantId: tenant.id,
      recipeId: recipe.id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'none',
    });
  const reporting = deviceReportingFixture();
  for (const row of [...reporting.rows, ...reporting.userRows]) row.ApplicationId = pub.appId;
  const reporter = new DeviceReporting(
    store,
    {
      request: (tenant, path, ...args) =>
        reporting.graph.request(tenant, path.replaceAll(pub.appId, reportingAppId), ...args),
    },
    reporting.options,
  );
  await reporter.collect(tenant, pub.appId);
  changePolicy(store, { userInstallationsEnabled: false });
  const jobCount = store.all('job').length;
  for (const action of ['check', 'retry', 'resume'])
    assertDisabled(
      await api(`${base}/applications/bulk`, 'POST', { action, recipeIds: [recipe.id] }),
    );
  assertDisabled(
    await api(`${base}/applications/bulk`, 'POST', {
      action: 'policy',
      mode: 'build',
      recipeIds: [recipe.id],
    }),
  );
  assertDisabled(await api(`${base}/recipes/${recipe.id}/build`, 'POST', {}));
  assertDisabled(await api(`${base}/builds/${build.id}/publish`, 'POST', { updatesOnly: false }));
  assert.equal(store.all('job').length, jobCount);
  for (const input of [{ action: 'pause' }, { action: 'policy', mode: 'off' }]) {
    const result = await api(`${base}/applications/bulk`, 'POST', {
      ...input,
      recipeIds: [recipe.id],
    });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    assert.equal(result.data.results[0].ok, true, JSON.stringify(result.data));
    assert.equal(
      store.get('subscription', subscription.id)[input.action === 'pause' ? 'paused' : 'enabled'],
      input.action === 'pause',
    );
  }
  const reports = await api(`${base}/reporting`);
  assert.equal(reports.status, 200);
  assert.equal(reports.data.apps[0].summary.counts.installed, 1);
  const report = await api(`${base}/deployments/${pub.appId}/reporting`);
  assert.equal(report.status, 200);
  assert.equal(report.data.appId, pub.appId);
  assert.equal(report.data.devices.rows.length, 2);
  const inventory = await api(`${base}/deployments`);
  assert.equal(inventory.status, 200);
  assert.equal(inventory.data.apps.find((a) => a.id === pub.appId).recipeId, recipe.id);
  const bulk = worker.mspBulk,
    target = {
      tenantId: tenant.id,
      bindingKind: 'publication',
      bindingId: pub.id,
      expectedDirectoryId: tenant.directoryId,
      assignment: { target: 'allDevices', intent: 'uninstall' },
    };
  for (const intent of ['required', 'available'])
    await assert.rejects(
      bulk.preview(
        {
          targets: [
            { ...target, assignment: { target: 'groups', groupIds: [randomUUID()], intent } },
          ],
        },
        'admin',
      ),
      disabled,
    );
  const plan = await bulk.preview({ targets: [target] }, 'admin');
  assert.deepEqual(plan.targets[0].errors, []);
  const operation = await bulk.commit(
    {
      planId: plan.id,
      revision: plan.revision,
      operationKey: randomUUID(),
      targetIds: plan.targets.map((t) => t.id),
    },
    'admin',
  );
  bulk.tick();
  const assign = store.all('job').find((j) => j.payload.mspBulkTargetId);
  assert.ok(assign);
  await worker.run(assign);
  assert.equal(store.get('job', assign.id).status, 'succeeded', store.get('job', assign.id).error);
  bulk.tick();
  assert.equal(store.get('mspBulkOperation', operation.id).status, 'completed');
  assert.equal(graph.assignments.get(`${tenant.id}:${pub.appId}`)[0].intent, 'uninstall');
  // Extend only the fake Graph boundary for deletion and the live-reference scan.
  const graphRequest = graph.request.bind(graph);
  graph.request = async (tenant, path, method = 'GET', body, options) => {
    if (path.endsWith('/deviceManagement/deviceEnrollmentConfigurations')) return { value: [] };
    if (method === 'DELETE' && path === `/deviceAppManagement/mobileApps/${pub.appId}`) {
      options?.beforeWrite?.();
      graph.appsByTenant.delete(`${tenant.id}:${pub.appId}`);
      return {};
    }
    return graphRequest(tenant, path, method, body, options);
  };
  const removal = await api(`${base}/deployments/${pub.appId}/deletion`);
  assert.equal(removal.status, 200);
  assert.deepEqual(removal.data.reasons, []);
  const removedApp = await api(`${base}/deployments/${pub.appId}`, 'DELETE', {
    revision: removal.data.revision,
    confirmAppId: pub.appId,
    removeAssignments: true,
    disableAutoPublish: true,
  });
  assert.equal(removedApp.status, 200, JSON.stringify(removedApp.data));
  assert.equal(removedApp.data.deleted, true);
  assert.equal(graph.appsByTenant.has(`${tenant.id}:${pub.appId}`), false);
  assert.ok(store.get('publication', pub.id).deletedAt);
  const profile = await api(`${base}/recipes/${recipe.id}/deletion`);
  assert.equal(profile.status, 200);
  assert.deepEqual(profile.data.reasons, []);
  const removedProfile = await api(`${base}/recipes/${recipe.id}`, 'DELETE', {
    revision: profile.data.revision,
    confirmName: profile.data.name,
  });
  assert.equal(removedProfile.status, 200, JSON.stringify(removedProfile.data));
  assert.equal(removedProfile.data.removed, true);
  assert.equal(store.get('recipe', recipe.id), null);
  assert.ok(store.get('build', build.id));
});

test('an adopted app makes installation context immutable before any build', async (t) => {
  const f = await fixture(t),
    tenant = customer(f.store);
  enable(f.store, tenant);
  const recipe = f.store.put('recipe', { ...seed, id: randomUUID(), tenantId: tenant.id }),
    app = f.graph.add(tenant.id);
  const linked = await f.api(`/tenants/${tenant.id}/deployments/${app.id}/link`, 'POST', {
    recipeId: recipe.id,
    updatesOnly: false,
  });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  assert.equal(f.store.all('build', tenant.id).length, 0);
  assert.equal(f.store.all('publication', tenant.id).length, 0);
  const changed = await f.api(`/tenants/${tenant.id}/recipes/${recipe.id}`, 'PUT', {
    ...recipe,
    installContext: 'user',
  });
  assert.equal(changed.status, 409);
  assert.equal(changed.data.code, 'INSTALL_CONTEXT_IMMUTABLE');
  assert.equal(f.store.get('recipe', recipe.id).installContext, undefined);
});

test('startup migrates a legacy user recipe with the platform switch disabled', async (t) => {
  let f = await profileFixture();
  t.after(() => f?.close());
  const dataDir = f.dataDir,
    tenant = customer(f.store);
  enable(f.store, tenant);
  const recipe = f.store.put('recipe', {
    ...f.store.all('recipe', 'local')[0],
    id: randomUUID(),
    tenantId: tenant.id,
    installContext: 'user',
  });
  const { applicationId, ...legacy } = recipe;
  f.store.db
    .prepare("UPDATE records SET body=? WHERE kind='recipe' AND id=?")
    .run(JSON.stringify(legacy), recipe.id);
  changePolicy(f.store, { userInstallationsEnabled: false });
  await f.close();
  f = null;
  f = await profileFixture(dataDir);
  const response = await f.api(`/tenants/${tenant.id}/state`);
  assert.equal(response.status, 200);
  assert.deepEqual(f.store.get('recipe', recipe.id), recipe);
  assert.equal(readPolicy(f.store).policy.userInstallationsEnabled, false);
});

test('subscription blocks are audited once per recipe, survive restart, and clear only after discovery is queued', (t) => {
  const path = join(tempDir('installation-blocks-'), 'db.sqlite');
  let store = new Store(path);
  t.after(() => store.close());
  const tenant = customer(store);
  enable(store, tenant);
  const recipes = ['Default', 'Alternate'].map((profileName, i) =>
    store.put('recipe', {
      ...seed,
      id: randomUUID(),
      tenantId: tenant.id,
      installContext: 'user',
      profileName,
      isDefaultProfile: i === 0,
    }),
  );
  const lastCheckedAt = '2000-01-01T00:00:00.000Z';
  for (const recipe of recipes)
    store.put('subscription', {
      id: `${tenant.id}:${recipe.id}`,
      tenantId: tenant.id,
      recipeId: recipe.id,
      enabled: true,
      lastCheckedAt,
    });
  store.put('subscription', {
    id: 'duplicate-legacy-subscription',
    tenantId: tenant.id,
    recipeId: recipes[0].id,
    enabled: true,
    lastCheckedAt,
  });
  changePolicy(store, { userInstallationsEnabled: false });
  let worker = new Worker(store, {}, '.', '.');
  worker.schedule();
  worker.schedule();
  const events = () => store.events(tenant.id).filter((e) => e.action === 'subscription.blocked');
  assert.equal(events().length, 2);
  for (const event of events()) {
    assert.match(event.detail.reason, /Platform off/);
    assert.equal(event.detail.code, 'USER_INSTALLATIONS_DISABLED');
    assert.ok(recipes.some((r) => r.id === event.detail.recipeId));
  }
  for (const sub of store.all('subscription')) assert.equal(sub.lastCheckedAt, lastCheckedAt);
  assert.equal(store.all('job').length, 0);
  store.close();
  store = new Store(path);
  worker = new Worker(store, {}, '.', '.');
  worker.schedule();
  assert.equal(events().length, 2);
  enable(store, tenant);
  const queue = worker.queueDiscovery;
  worker.queueDiscovery = () => {
    throw Error('Queue unavailable');
  };
  assert.throws(() => worker.schedule(), /Queue unavailable/);
  assert.equal(store.all('subscription').filter((s) => s.installationContextBlock).length, 2);
  worker.queueDiscovery = queue;
  worker.schedule();
  assert.equal(store.all('job').length, 2);
  assert.equal(
    store.all('subscription').some((s) => s.installationContextBlock),
    false,
  );
  for (const recipe of recipes)
    assert.notEqual(
      store.get('subscription', `${tenant.id}:${recipe.id}`).lastCheckedAt,
      lastCheckedAt,
    );
  for (const job of store.all('job')) store.remove('job', job.id);
  for (const sub of store.all('subscription')) store.put('subscription', { ...sub, lastCheckedAt });
  changePolicy(store, { userInstallationsEnabled: false });
  worker.schedule();
  worker.schedule();
  assert.equal(events().length, 4);
});

test('policy rejects missing customers, stale directories and duplicate tenant IDs without writes', async (t) => {
  const f = await fixture(t),
    tenant = customer(f.store),
    entry = { tenantId: tenant.id, directoryId: tenant.directoryId },
    before = readPolicy(f.store).policy,
    audits = f.store.events('').length;
  for (const [name, enabledCustomers] of [
    ['missing customer', [{ tenantId: 'missing', directoryId: randomUUID() }]],
    ['stale directory', [{ ...entry, directoryId: randomUUID() }]],
    ['duplicate customer', [entry, entry]],
  ])
    await t.test(name, async () => {
      assert.throws(() => savePolicy(f.store, { ...before, enabledCustomers }, 'admin'), {
        status: 400,
      });
      const result = await f.api('/installation-context/policy', 'PUT', {
        ...before,
        enabledCustomers,
      });
      assert.equal(result.status, 400, JSON.stringify(result.data));
      assert.deepEqual(readPolicy(f.store).policy, before);
      assert.equal(f.store.events('').length, audits);
    });
});

test('shared user templates require the platform switch and materialization still requires the destination opt-in', async (t) => {
  const f = await fixture(t),
    tenant = customer(f.store),
    m = f.worker.mspManagement,
    recipe = { ...seed, installContext: 'user' },
    count = f.store.all('library').length;
  assertDisabled(await f.api('/library', 'POST', { recipe }));
  assert.equal(f.store.all('library').length, count);
  assert.equal((await f.api('/library', 'POST', { recipe: seed })).status, 201);
  changePolicy(f.store, { userInstallationsEnabled: true });
  const saved = await f.api('/library', 'POST', { recipe });
  assert.equal(saved.status, 201, JSON.stringify(saved.data));
  const lib = saved.data;
  const set = m.saveSet({ name: 'User context', libraryIds: [lib.id] }, 'admin'),
    input = { appSetId: set.id, tenantIds: [tenant.id], stage: 'configure' };
  await assert.rejects(m.preview(input, 'admin'), disabled);
  assert.equal(f.store.all('recipe', tenant.id).length, 0);
  enable(f.store, tenant);
  const plan = await m.preview(input, 'admin');
  assert.equal(plan.valid, true, JSON.stringify(plan.targets));
  const commit = {
    planId: plan.id,
    revision: plan.revision,
    operationKey: randomUUID(),
    targetIds: plan.targets.map((t) => t.id),
  };
  changePolicy(f.store, { userInstallationsEnabled: false });
  assertDisabled(await f.api('/library', 'POST', { recipe }));
  assertDisabled(
    await f.api(`/library/${lib.id}`, 'PUT', { recipe, expectedRevision: lib.revision }),
  );
  assert.equal(f.store.get('library', lib.id).revision, 1);
  await assert.rejects(m.commit(commit, 'admin'), disabled);
  assert.equal(f.store.all('recipe', tenant.id).length, 0);
  enable(f.store, tenant);
  await m.commit(commit, 'admin');
  assert.equal(f.store.all('recipe', tenant.id)[0].installContext, 'user');
});

test('moving a user profile to the shared library also requires the platform switch', async (t) => {
  const f = await fixture(t),
    tenant = customer(f.store);
  enable(f.store, tenant);
  const recipe = f.store.put('recipe', {
      ...seed,
      id: randomUUID(),
      tenantId: tenant.id,
      installContext: 'user',
    }),
    transfer = new PackageTransfer(f.store, f.worker, f.storage),
    preview = transfer.preview(tenant.id, recipe.id),
    input = { revision: preview.revision, confirmName: preview.name };
  changePolicy(f.store, { userInstallationsEnabled: false });
  await assert.rejects(transfer.move(tenant.id, recipe.id, input, 'admin'), disabled);
  assert.ok(f.store.get('recipe', recipe.id));
  changePolicy(f.store, { userInstallationsEnabled: true, enabledCustomers: [] });
  const moved = await transfer.move(tenant.id, recipe.id, input, 'admin');
  assert.equal(f.store.get('library', moved.id).recipe.installContext, 'user');
});
