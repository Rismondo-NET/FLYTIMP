import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixturePublicationScripts } from './fake-deployment-graph.js';
import { profileFixture } from './profile-fixture.js';
import { readPolicy, savePolicy } from '../server/installation-context.js';
import { directAssignmentSchema, defaults } from '../server/domain.js';
const disabled = { code: 'USER_INSTALLATIONS_DISABLED' };
function policy(store, tenants, enabled = true) {
  return savePolicy(
    store,
    {
      ...readPolicy(store).policy,
      userInstallationsEnabled: enabled,
      localPackagingEnabled: true,
      enabledCustomers: tenants.map((t) => ({ tenantId: t.id, directoryId: t.directoryId })),
    },
    'admin',
  );
}
async function run(f, job) {
  await f.worker.run(job);
  const current = f.store.get('job', job.id);
  assert.equal(current.status, 'succeeded', JSON.stringify(current));
  return current;
}
async function build(f, tenant, recipe) {
  const discovery = f.worker.queueDiscovery(
    tenant.id,
    recipe.id,
    { buildAfterDiscovery: true },
    'operator',
  );
  await run(f, discovery);
  const job = f.store
    .all('job', tenant.id)
    .find((j) => j.kind === 'build' && j.status === 'queued');
  await run(f, job);
  return f.store.get('build', job.id);
}
async function publish(f, tenant, recipe, build, updatesOnly) {
  const job = f.worker.enqueue(
    'publish',
    tenant.id,
    {
      recipeId: recipe.id,
      buildId: build.id,
      publicationKey: randomUUID(),
      updatesOnly,
    },
    'operator',
  );
  await run(f, job);
  return f.store.get('publication', job.payload.publicationKey);
}

test('gated user build, install/update publication, replacement and disabled-gate uninstall complete through mocked Graph', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const tenant = f.store.put('tenant', {
    id: 'user-customer',
    directoryId: randomUUID(),
    settings: defaults,
  });
  policy(f.store, [tenant]);
  const recipe = f.store.put('recipe', {
      ...f.store.all('recipe', 'local')[0],
      id: randomUUID(),
      tenantId: tenant.id,
      installContext: 'user',
    }),
    built = await build(f, tenant, recipe);
  assert.equal(built.installationPlan.context, 'user');
  const installed = await publish(f, tenant, recipe, built, false),
    updates = await publish(f, tenant, recipe, built, true);
  for (const p of [installed, updates]) {
    assert.equal(p.installContext, 'user');
    assert.equal(
      f.graph.appsByTenant.get(tenant.id + ':' + p.appId).installExperience.runAsAccount,
      'user',
    );
  }
  assert.equal(
    f.graph.appsByTenant.get(tenant.id + ':' + updates.appId).requirementRules[0].runAsAccount,
    'user',
  );
  const rebuilding = f.worker.enqueue(
    'build',
    tenant.id,
    {
      recipeId: recipe.id,
      recipe,
      release: built.release,
      settings: built.settings,
      forceBuild: true,
    },
    'operator',
  );
  await run(f, rebuilding);
  const rebuilt = f.store.get('build', rebuilding.id),
    runner = f.worker.runner;
  f.worker.runner = async (root, action, input) =>
    action === 'StageUpdate'
      ? {
          contentVersion: '2',
          patch: {
            '@odata.type': '#microsoft.graph.win32LobApp',
            committedContentVersion: '2',
            ...fixturePublicationScripts(input.build, true).rules,
          },
        }
      : runner(root, action, input);
  const revisions = f.worker.packageRevisions,
    preview = await revisions.preview(tenant, rebuilt.id, updates.id),
    job = await revisions.queue(
      tenant,
      rebuilt.id,
      { publicationId: updates.id, revision: preview.revision, requestId: randomUUID() },
      'admin',
      'operator',
    );
  await run(f, job);
  assert.equal(
    f.graph.appsByTenant.get(tenant.id + ':' + updates.appId).committedContentVersion,
    '2',
  );
  assert.equal(f.store.get('publication', updates.id).appId, updates.appId);
  assert.equal(f.store.get('publication', updates.id).installContext, 'user');
  const adopted = f.graph.add(tenant.id);
  Object.assign(adopted, {
    committedContentVersion: '1',
    installExperience: {},
    displayVersion: rebuilt.release.version,
  });
  const link = await f.worker.inventory.link(
    tenant,
    adopted.id,
    { recipeId: recipe.id, updatesOnly: false },
    'admin',
  );
  await assert.rejects(revisions.preview(tenant, rebuilt.id, link.id), {
    code: 'LIVE_CONTEXT_UNKNOWN',
  });
  adopted.installExperience.runAsAccount = 'user';
  await f.worker.inventory.detail(tenant, adopted.id);
  const adoptionReview = await revisions.preview(tenant, rebuilt.id, link.id),
    adoptionJob = await revisions.queue(
      tenant,
      rebuilt.id,
      { publicationId: link.id, revision: adoptionReview.revision, requestId: randomUUID() },
      'admin',
      'operator',
    );
  await run(f, adoptionJob);
  assert.equal(adopted.committedContentVersion, '2');
  assert.equal(f.store.get('deploymentLink', link.id).observedContext.value, 'user');
  assert.equal(
    f.store.all('publication', tenant.id).length,
    2,
    'adoption retains its link and does not rewrite publication history',
  );
  policy(f.store, [tenant], false);
  assert.throws(
    () =>
      f.worker.enqueue(
        'publish',
        tenant.id,
        { buildId: rebuilt.id, recipeId: recipe.id },
        'operator',
      ),
    disabled,
  );
  const bulk = f.worker.mspBulk,
    assignment = directAssignmentSchema.parse({ target: 'allDevices', intent: 'uninstall' }),
    p = await bulk.preview(
      {
        targets: [
          {
            tenantId: tenant.id,
            bindingKind: 'publication',
            bindingId: installed.id,
            expectedDirectoryId: tenant.directoryId,
            assignment,
          },
        ],
      },
      'admin',
    );
  assert.deepEqual(p.targets[0].errors, []);
  const operation = await bulk.commit(
    {
      planId: p.id,
      revision: p.revision,
      operationKey: randomUUID(),
      targetIds: p.targets.map((t) => t.id),
    },
    'admin',
  );
  bulk.tick();
  await run(
    f,
    f.store.all('job', tenant.id).find((j) => j.payload.mspBulkTargetId),
  );
  bulk.tick();
  assert.equal(f.store.get('mspBulkOperation', operation.id).status, 'completed');
  assert.equal(f.graph.assignments.get(tenant.id + ':' + installed.appId)[0].intent, 'uninstall');
});

test('MSP campaigns publish only to enabled destinations and bulk assignments recheck the customer gate', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const tenants = ['enabled', 'revoked'].map((id) =>
    f.store.put('tenant', {
      id,
      name: id,
      directoryId: randomUUID(),
      clientId: randomUUID(),
      authType: 'certificate',
      certificateThumbprint: 'A'.repeat(40),
      connectionStatus: 'connected',
      settings: defaults,
    }),
  );
  policy(f.store, tenants);
  const m = f.worker.mspManagement,
    lib = m.saveLibrary(
      { recipe: { ...f.store.all('recipe', 'local')[0], installContext: 'user' } },
      'admin',
    ),
    set = m.saveSet({ name: 'User context', libraryIds: [lib.id] }, 'admin');
  const input = { appSetId: set.id, tenantIds: tenants.map((t) => t.id), stage: 'publish' },
    plan = await m.preview(input, 'admin');
  assert.ok(
    plan.targets.every((t) => !t.errors.length),
    JSON.stringify(plan.targets.map((t) => t.errors)),
  );
  const request = {
    planId: plan.id,
    revision: plan.revision,
    operationKey: randomUUID(),
    targetIds: plan.targets.map((t) => t.id),
  };
  policy(f.store, [tenants[0]]);
  await assert.rejects(m.commit(request, 'admin'), disabled);
  assert.equal(f.store.all('campaign').length, 0);
  await assert.rejects(m.preview(input, 'admin'), disabled);
  policy(f.store, tenants);
  const fresh = await m.preview(input, 'admin');
  await m.commit(
    {
      ...request,
      planId: fresh.id,
      revision: fresh.revision,
      targetIds: fresh.targets.map((t) => t.id),
    },
    'admin',
  );
  policy(f.store, [tenants[0]]);
  for (let i = 0; i < 12; i++) {
    await m.tick();
    for (const job of f.store.all('job').filter((j) => j.status === 'queued')) await run(f, job);
  }
  assert.equal(f.store.all('publication', tenants[1].id).length, 0);
  const pub = f.store.all('publication', tenants[0].id)[0];
  assert.ok(
    pub,
    JSON.stringify(
      f.store
        .all('campaignTarget')
        .map((t) => ({ status: t.status, error: t.error, step: t.step })),
    ),
  );
  assert.equal(pub.installContext, 'user');
  assert.equal(
    f.graph.appsByTenant.get(tenants[0].id + ':' + pub.appId).installExperience.runAsAccount,
    'user',
  );
  const bulk = f.worker.mspBulk,
    target = {
      tenantId: tenants[0].id,
      bindingKind: 'publication',
      bindingId: pub.id,
      expectedDirectoryId: tenants[0].directoryId,
      assignment: directAssignmentSchema.parse({ target: 'allDevices', intent: 'required' }),
    },
    p = await bulk.preview({ targets: [target] }, 'admin');
  assert.deepEqual(p.targets[0].errors, []);
  policy(f.store, []);
  await assert.rejects(
    bulk.commit(
      {
        planId: p.id,
        revision: p.revision,
        operationKey: randomUUID(),
        targetIds: p.targets.map((t) => t.id),
      },
      'admin',
    ),
    disabled,
  );
  await assert.rejects(bulk.preview({ targets: [target] }, 'admin'), disabled);
});
