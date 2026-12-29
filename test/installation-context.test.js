import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { recipeSchema, defaults, discoveryKey } from '../server/domain.js';
import { recipeIdentity, buildKey, existingRecipe } from '../server/reuse.js';
import { savePolicy, readPolicy, effectiveContext } from '../server/installation-context.js';
import {
  exportProfile,
  resolveProfile,
  parsePortable,
  revision,
} from '../server/portable-profiles.js';
import { PackageTransfer } from '../server/package-transfer.js';
import { MspBulk } from '../server/msp-bulk.js';
import { profileFixture } from './profile-fixture.js';
import { desiredFixture } from './desired-configuration-fixture.js';

const seed = recipeSchema.parse(
  JSON.parse(readFileSync(new URL('../catalog/recipes.json', import.meta.url), 'utf8'))[0],
);
const release = {
  version: '1.0',
  architecture: 'x64',
  type: 'msi',
  uri: 'https://example.com/app.msi',
  sha256: 'A'.repeat(64),
};
const inputs = { runtime: { fixed: true }, sources: ['fixed'] };
const disabled = { status: 403, code: 'USER_INSTALLATIONS_DISABLED' };
function policy(store, tenants = [], extra = {}) {
  return savePolicy(
    store,
    {
      ...readPolicy(store).policy,
      userInstallationsEnabled: true,
      enabledCustomers: tenants
        .filter((t) => t.id !== 'local')
        .map((t) => ({ tenantId: t.id, directoryId: t.directoryId })),
      localPackagingEnabled: tenants.some((t) => t.id === 'local'),
      ...extra,
    },
    'admin',
  );
}
function memory(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const tenant = store.put('tenant', {
      id: 'customer-a',
      directoryId: randomUUID(),
      settings: defaults,
    }),
    local = store.put('tenant', { id: 'local', settings: defaults });
  policy(store, [tenant, local]);
  const recipe = store.put('recipe', {
    ...seed,
    id: randomUUID(),
    tenantId: tenant.id,
    installContext: 'user',
  });
  return { store, tenant, local, recipe };
}
async function fixture(t) {
  const f = await profileFixture();
  t.after(f.close);
  const local = f.store.get('tenant', 'local');
  policy(f.store, [local]);
  return { ...f, local };
}
const bindingMap = (document, recipe) =>
  Object.fromEntries(
    Object.entries(document.spec.references).map(([field, name]) => [name, recipe[field]]),
  );

test('missing and explicit system have identical keys; user differs and existingRecipe separates both contexts', (t) => {
  const { store, tenant } = memory(t),
    system = { ...seed, id: 'system', tenantId: tenant.id },
    user = { ...system, id: 'user', installContext: 'user' };
  const keys = (recipe) => [
    recipeIdentity(recipe),
    discoveryKey(recipe),
    buildKey('.', { recipe, settings: defaults, release }, inputs),
  ];
  assert.deepEqual(keys(system), keys({ ...system, installContext: 'system' }));
  for (const [index, key] of keys(system).entries()) assert.notEqual(key, keys(user)[index]);
  assert.equal(recipeSchema.parse(seed).installContext, undefined);
  // The same application and profile name can coexist in both installation contexts.
  for (const r of store.all('recipe', tenant.id)) store.remove('recipe', r.id);
  store.put('recipe', system);
  store.put('recipe', user);
  assert.equal(existingRecipe(store, tenant.id, system).id, 'system');
  assert.equal(existingRecipe(store, tenant.id, user).id, 'user');
  assert.equal(
    existingRecipe(store, tenant.id, { ...user, profileName: 'Engineering' }),
    undefined,
  );
  store.put('recipe', {
    ...system,
    id: 'system-named',
    profileName: 'Engineering',
    isDefaultProfile: false,
  });
  store.put('recipe', {
    ...user,
    id: 'user-named',
    profileName: 'Engineering',
    isDefaultProfile: false,
  });
  assert.equal(
    existingRecipe(store, tenant.id, { ...system, profileName: 'engineering' }).id,
    'system-named',
  );
  assert.equal(
    existingRecipe(store, tenant.id, { ...user, profileName: 'engineering' }).id,
    'user-named',
  );
});
test('portable recipes preserve context without exporting or importing policy', () => {
  for (const context of [undefined, 'system', 'user']) {
    const recipe = {
        ...seed,
        ...(context ? { installContext: context } : {}),
        installationContextPolicy: { userInstallationsEnabled: true },
      },
      document = exportProfile(recipe),
      imported = resolveProfile(document, bindingMap(document, recipe));
    assert.equal(imported.installContext, context);
    assert.equal(recipeIdentity(imported), recipeIdentity(recipe));
    assert.equal(discoveryKey(imported), discoveryKey(recipe));
    assert.equal(
      buildKey('.', { recipe: imported, settings: defaults, release }, inputs),
      buildKey('.', { recipe, settings: defaults, release }, inputs),
    );
    assert.equal(JSON.stringify(document).includes('installationContextPolicy'), false);
    assert.throws(() => parsePortable({ ...document, installationContextPolicy: {} }));
    assert.throws(() =>
      parsePortable({
        ...document,
        spec: {
          ...document.spec,
          recipe: { ...document.spec.recipe, installationContextPolicy: {} },
        },
      }),
    );
  }
});
for (const kind of ['build', 'publication'])
  test(`effective context becomes immutable after any ${kind}, including historical records`, (t) => {
    const { store, tenant, recipe } = memory(t);
    const system = store.put('recipe', { ...recipe, installContext: 'system' });
    assert.equal(effectiveContext(system), 'system');
    const user = store.put('recipe', { ...system, installContext: 'user' });
    assert.equal(effectiveContext(user), 'user');
    store.put(kind, {
      tenantId: tenant.id,
      recipeId: recipe.id,
      artifactsDeletedAt: '2026-01-01',
      deletedAt: '2026-01-01',
    });
    assert.throws(() => store.put('recipe', { ...user, installContext: 'system' }), {
      status: 409,
      code: 'INSTALL_CONTEXT_IMMUTABLE',
    });
    assert.throws(() => store.put('recipe', { ...user, installContext: undefined }), {
      status: 409,
      code: 'INSTALL_CONTEXT_IMMUTABLE',
    });
    assert.equal(store.get('recipe', recipe.id).installContext, 'user');
  });
test('explicit system remains editable after a build; switching that system profile to user is rejected', (t) => {
  const { store, tenant, recipe } = memory(t),
    system = store.put('recipe', { ...recipe, installContext: undefined });
  store.put('build', { tenantId: tenant.id, recipeId: recipe.id, recipe: system });
  assert.equal(
    store.put('recipe', { ...system, installContext: 'system' }).installContext,
    'system',
  );
  assert.throws(() => store.put('recipe', { ...system, installContext: 'user' }), {
    status: 409,
    code: 'INSTALL_CONTEXT_IMMUTABLE',
  });
});

for (const revoke of ['platform', 'allowlist', 'directory'])
  for (const kind of ['discover', 'build', 'publish', 'replacement', 'automatic'])
    test(`${kind} queued while enabled is blocked after ${revoke} revocation`, async (t) => {
      const { store, tenant, recipe } = memory(t);
      let effects = 0;
      const worker = new Worker(
        store,
        {
          request() {
            effects++;
            throw Error('Graph must not run');
          },
        },
        '.',
        '.',
        () => {
          effects++;
          throw Error('Runner must not run');
        },
      );
      worker.mspBulk = {
        verifyJob() {
          effects++;
          throw Error('Remote preflight must not run');
        },
      };
      const build = store.put('build', {
        tenantId: tenant.id,
        recipeId: recipe.id,
        recipe,
        release,
        settings: defaults,
      });
      const jobKind = ['replacement', 'automatic'].includes(kind) ? 'publish' : kind;
      const payload = {
        recipeId: recipe.id,
        ...(kind === 'build' ? { recipe, release, settings: defaults } : {}),
        ...(jobKind === 'publish' ? { buildId: build.id } : {}),
        ...(kind === 'replacement' ? { replacement: { appId: randomUUID() } } : {}),
        ...(kind === 'automatic' ? { automatic: true } : {}),
      };
      // Publication is blocked now; retain coverage for previously persisted publish jobs.
      const job =
        jobKind === 'publish'
          ? store.put('job', {
              tenantId: tenant.id,
              kind: jobKind,
              payload,
              status: 'queued',
              uploadAttempted: false,
            })
          : worker.enqueue(jobKind, tenant.id, payload, 'operator', inputs);
      if (revoke === 'platform') policy(store, [tenant], { userInstallationsEnabled: false });
      if (revoke === 'allowlist') policy(store, []);
      if (revoke === 'directory') store.put('tenant', { ...tenant, directoryId: randomUUID() });
      await worker.run(job);
      const stopped = store.get('job', job.id);
      assert.equal(stopped.status, 'failed');
      assert.equal(stopped.code, 'USER_INSTALLATIONS_DISABLED');
      assert.equal(effects, 0);
      assert.match(
        stopped.error,
        revoke === 'platform'
          ? /Platform off/
          : revoke === 'allowlist'
            ? /Customer not enabled/
            : /Directory changed/,
      );
      if (jobKind === 'publish') assert.equal(stopped.uploadAttempted, false);
    });
test('enqueue and execution inspect both snapshot and current recipe; automatic uploads and coalesced discovery recheck', async (t) => {
  const { store, tenant, recipe } = memory(t),
    worker = new Worker(store, {}, '.', '.', () => assert.fail('No runner calls'));
  const system = store.put('recipe', { ...recipe, installContext: 'system' }),
    queued = store.put('job', {
      kind: 'build',
      tenantId: tenant.id,
      status: 'queued',
      payload: { recipeId: recipe.id, recipe, release, settings: defaults },
    });
  const discovery = worker.queueDiscovery(tenant.id, recipe.id, {}, 'operator');
  store.put('recipe', { ...system, installContext: 'user' });
  const build = store.put('build', { tenantId: tenant.id, recipeId: recipe.id, recipe, release });
  store.put('subscription', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
  });
  policy(store, []);
  const count = store.all('job').length;
  for (const payload of [
    { recipeId: recipe.id, recipe: system, release, settings: defaults },
    { recipeId: recipe.id, recipe, release, settings: defaults },
  ])
    assert.throws(() => worker.enqueue('build', tenant.id, payload, 'operator', inputs), disabled);
  assert.throws(
    () => worker.queueDiscovery(tenant.id, recipe.id, { buildAfterDiscovery: true }, 'operator'),
    disabled,
  );
  assert.equal(store.get('job', discovery.id).payload.buildAfterDiscovery, undefined);
  assert.throws(
    () =>
      worker.queueAutomaticUploads(tenant, system, build, [{ updatesOnly: false }], 'automatic'),
    disabled,
  );
  assert.equal(store.all('job').length, count);
  await worker.run(queued);
  assert.equal(store.get('job', queued.id).code, 'USER_INSTALLATIONS_DISABLED');
});
for (const userSource of ['snapshot', 'current', 'build'])
  test(`a user ${userSource} alone blocks a queued job even when other recipe copies are system`, async (t) => {
    const { store, tenant, recipe } = memory(t),
      system = { ...recipe, installContext: 'system' };
    store.put('recipe', system);
    const worker = new Worker(store, {}, '.', '.', () => assert.fail('No runner calls'));
    const build = store.put('build', {
      tenantId: tenant.id,
      recipeId: recipe.id,
      recipe: userSource === 'build' ? recipe : system,
      release,
    });
    const payload = {
      recipeId: recipe.id,
      recipe: userSource === 'snapshot' ? recipe : system,
      buildId: build.id,
      release,
      settings: defaults,
    };
    const job = store.put('job', {
      kind: userSource === 'build' ? 'publish' : 'build',
      tenantId: tenant.id,
      status: 'queued',
      payload,
    });
    if (userSource === 'current') {
      // Simulate a stale or independently restored row, bypassing the write invariant intentionally.
      store.db
        .prepare("UPDATE records SET body=? WHERE kind='recipe' AND id=?")
        .run(JSON.stringify(recipe), recipe.id);
    }
    policy(store, []);
    assert.throws(
      () => worker.enqueue(job.kind, tenant.id, job.payload, 'operator', inputs),
      disabled,
    );
    await worker.run(job);
    assert.equal(store.get('job', job.id).code, 'USER_INSTALLATIONS_DISABLED');
  });

test('HTTP create, update, clone and rename enforce destination policy; clone and export retain keys', async (t) => {
  const f = await fixture(t),
    original = f.store.all('recipe', 'local')[0],
    candidate = { ...original, installContext: 'user' };
  policy(f.store, []);
  const denied = await f.api('/tenants/local/recipes', 'POST', candidate);
  assert.equal(denied.status, 403);
  assert.equal(denied.data.code, 'USER_INSTALLATIONS_DISABLED');
  assert.equal(f.store.all('job').length, 0);
  policy(f.store, [f.local]);
  const created = await f.api('/tenants/local/recipes', 'POST', candidate);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const recipe = created.data;
  assert.equal(recipe.installContext, 'user');
  assert.notEqual(recipe.applicationId, original.applicationId);
  for (const job of f.store.all('job')) f.store.remove('job', job.id);
  policy(f.store, []);
  const before = f.store.get('recipe', recipe.id);
  for (const [suffix, method, body] of [
    ['', 'PUT', { ...recipe, installArgs: 'CHANGED=1' }],
    ['/clone', 'POST', { profileName: 'Clone' }],
    ['/profile', 'PUT', { profileName: 'Renamed' }],
    ['/discover', 'POST', {}],
    ['/build', 'POST', {}],
  ]) {
    const result = await f.api(`/tenants/local/recipes/${recipe.id}${suffix}`, method, body);
    assert.equal(result.status, 403, JSON.stringify(result));
    assert.equal(result.data.code, 'USER_INSTALLATIONS_DISABLED');
  }
  assert.deepEqual(f.store.get('recipe', recipe.id), before);
  assert.equal(f.store.all('job').length, 0);
  policy(f.store, [f.local]);
  const updated = await f.api(`/tenants/local/recipes/${recipe.id}`, 'PUT', {
    ...recipe,
    installContext: undefined,
    installArgs: 'CHANGED=1',
  });
  assert.equal(updated.status, 200, JSON.stringify(updated));
  assert.equal(updated.data.installContext, 'user');
  const renamed = await f.api(`/tenants/local/recipes/${recipe.id}/profile`, 'PUT', {
    profileName: 'Renamed',
  });
  assert.equal(renamed.status, 200);
  const cloned = await f.api(`/tenants/local/recipes/${recipe.id}/clone`, 'POST', {
    profileName: 'Clone',
  });
  assert.equal(cloned.status, 201, JSON.stringify(cloned));
  assert.equal(cloned.data.installContext, 'user');
  assert.equal(recipeIdentity(cloned.data), recipeIdentity(updated.data));
  assert.equal(discoveryKey(cloned.data), discoveryKey(updated.data));
  const key = (r) => buildKey('.', { recipe: r, settings: defaults, release }, inputs);
  assert.equal(key(cloned.data), key(updated.data));
  const document = exportProfile(cloned.data),
    restored = resolveProfile(document, bindingMap(document, cloned.data));
  assert.equal(key(restored), key(cloned.data));
  for (const job of f.store.all('job')) f.store.remove('job', job.id);
  f.store.put('build', { tenantId: 'local', recipeId: recipe.id, recipe: updated.data, release });
  const immutable = await f.api(`/tenants/local/recipes/${recipe.id}`, 'PUT', {
    ...updated.data,
    installContext: 'system',
  });
  assert.equal(immutable.status, 409);
  assert.equal(immutable.data.code, 'INSTALL_CONTEXT_IMMUTABLE');
});

test('bulk applications checks every recipe before queuing its first job', async (t) => {
  const f = await fixture(t),
    system = f.store.all('recipe', 'local')[0],
    user = f.store.put('recipe', { ...system, id: randomUUID(), installContext: 'user' });
  policy(f.store, []);
  const body = { action: 'check', recipeIds: [system.id, user.id] };
  const denied = await f.api('/tenants/local/applications/bulk', 'POST', body);
  assert.equal(denied.status, 403);
  assert.equal(denied.data.deniedDestinations[0].recipeId, user.id);
  assert.equal(f.store.all('job').length, 0);
  policy(f.store, [f.local]);
  assert.equal((await f.api('/tenants/local/applications/bulk', 'POST', body)).status, 200);
  assert.equal(f.store.all('job').length, 2);
});
test('MSP library enrollment validates all customers at preview and commit without partial jobs or recipes', async (t) => {
  const f = await fixture(t),
    m = f.worker.mspManagement,
    a = f.store.put('tenant', {
      id: 'a',
      name: 'A',
      directoryId: randomUUID(),
      settings: defaults,
    }),
    b = f.store.put('tenant', {
      id: 'b',
      name: 'B',
      directoryId: randomUUID(),
      settings: defaults,
    });
  const lib = m.saveLibrary({ recipe: { ...seed, installContext: 'user' } }, 'admin'),
    set = m.saveSet({ name: 'Context fixture', libraryIds: [lib.id] }, 'admin'),
    input = { appSetId: set.id, tenantIds: ['a', 'b'], stage: 'build' };
  policy(f.store, [a]);
  await assert.rejects(
    m.preview(input, 'admin'),
    (error) =>
      error.code === 'USER_INSTALLATIONS_DISABLED' &&
      error.deniedDestinations.length === 1 &&
      error.deniedDestinations[0].tenantId === 'b',
  );
  assert.equal(f.store.all('campaignPlan').length, 0);
  policy(f.store, [a, b]);
  const plan = await m.preview(input, 'admin');
  assert.equal(plan.valid, true, JSON.stringify(plan.targets));
  const commit = {
    planId: plan.id,
    revision: plan.revision,
    operationKey: randomUUID(),
    targetIds: plan.targets.map((t) => t.id),
  };
  policy(f.store, [a]);
  await assert.rejects(
    m.commit(commit, 'admin'),
    (error) =>
      error.code === 'USER_INSTALLATIONS_DISABLED' && error.deniedDestinations[0].tenantId === 'b',
  );
  assert.equal(f.store.all('campaign').length, 0);
  assert.equal(f.store.all('job').length, 0);
  assert.equal(f.store.all('recipe', 'a').length, 0);
  assert.equal(f.store.all('recipe', 'b').length, 0);
  policy(f.store, [a, b]);
  const validate = m.validateMappings;
  m.validateMappings = async () => {
    policy(f.store, []);
  };
  await assert.rejects(
    m.commit(commit, 'admin'),
    (error) =>
      error.code === 'USER_INSTALLATIONS_DISABLED' && error.deniedDestinations.length === 2,
  );
  assert.equal(f.store.all('campaign').length, 0);
  m.validateMappings = validate;
  policy(f.store, [a, b]);
  await m.commit(commit, 'admin');
  await m.tick();
  assert.equal(f.store.all('job').length, 2);
  for (const tenant of [a, b])
    assert.equal(f.store.all('recipe', tenant.id)[0].installContext, 'user');
});
test('MSP bulk assignments reject all denied destinations before creating an operation or jobs', async (t) => {
  const { store, tenant: a, recipe } = memory(t),
    b = store.put('tenant', { id: 'customer-b', directoryId: randomUUID() });
  policy(store, [a, b]);
  const other = store.put('recipe', { ...recipe, id: randomUUID(), tenantId: b.id });
  const worker = new Worker(store, {}, '.', '.');
  worker.deployment = { app: async () => ({}), checkDirect() {} };
  worker.graph = { validateGroups: async () => {}, list: async () => [] };
  worker.assignmentControls = { validate: async () => {} };
  const bulk = new MspBulk(store, worker),
    targets = [
      { tenant: a, recipe },
      { tenant: b, recipe: other },
    ].map(({ tenant, recipe }) => {
      const pub = store.put('publication', {
        tenantId: tenant.id,
        recipeId: recipe.id,
        appId: randomUUID(),
      });
      return {
        tenantId: tenant.id,
        bindingKind: 'publication',
        bindingId: pub.id,
        expectedDirectoryId: tenant.directoryId,
        assignment: { target: 'allDevices', intent: 'required' },
      };
    });
  const plan = await bulk.preview({ targets }, 'admin');
  assert.ok(plan.targets.every((t) => !t.errors.length));
  const input = {
    planId: plan.id,
    revision: plan.revision,
    operationKey: randomUUID(),
    targetIds: plan.targets.map((t) => t.id),
  };
  policy(store, []);
  await assert.rejects(
    bulk.commit(input, 'admin'),
    (error) =>
      error.code === 'USER_INSTALLATIONS_DISABLED' && error.deniedDestinations.length === 2,
  );
  assert.equal(store.all('job').length, 0);
  assert.equal(store.all('mspBulkOperation').length, 0);
  policy(store, [a, b]);
  worker.graph.list = async () => {
    policy(store, []);
    return [];
  };
  await assert.rejects(
    bulk.commit(input, 'admin'),
    (error) =>
      error.code === 'USER_INSTALLATIONS_DISABLED' && error.deniedDestinations.length === 2,
  );
  assert.equal(store.all('mspBulkOperation').length, 0);
  worker.graph.list = async () => [];
  policy(store, [a, b]);
  await bulk.commit(input, 'admin');
  bulk.tick();
  assert.equal(store.all('job').length, 2);
});
test('MSP applies a reviewed change to implicit system before any build and enforces immutability afterwards', async (t) => {
  const f = await fixture(t),
    tenant = f.store.put('tenant', {
      id: 'customer',
      name: 'Customer',
      directoryId: randomUUID(),
      settings: defaults,
    });
  policy(f.store, [tenant]);
  const m = f.worker.mspManagement;
  let lib = m.saveLibrary({ recipe: { ...seed, installContext: 'user' } }, 'admin'),
    set = m.saveSet({ name: 'Context change', libraryIds: [lib.id] }, 'admin');
  const enroll = async () => {
    const plan = await m.preview(
      {
        appSetId: set.id,
        tenantIds: [tenant.id],
        stage: 'configure',
        overwrite: true,
        overrideReason: 'Reviewed context change',
      },
      'admin',
    );
    return m.commit(
      {
        planId: plan.id,
        revision: plan.revision,
        operationKey: randomUUID(),
        targetIds: plan.targets.map((t) => t.id),
      },
      'admin',
    );
  };
  await enroll();
  const original = f.store.all('recipe', tenant.id)[0];
  lib = m.saveLibrary({ recipe: seed, expectedRevision: lib.revision }, 'admin', lib.id);
  set = m.saveSet(
    {
      name: set.name,
      entries: [{ libraryId: lib.id, libraryRevision: lib.revision }],
      expectedRevision: set.revision,
    },
    'admin',
    set.id,
  );
  await enroll();
  const changed = f.store.get('recipe', original.id);
  assert.equal(changed.installContext, undefined);
  f.store.put('build', { tenantId: tenant.id, recipeId: changed.id, recipe: changed });
  lib = m.saveLibrary(
    { recipe: { ...seed, installContext: 'user' }, expectedRevision: lib.revision },
    'admin',
    lib.id,
  );
  set = m.saveSet(
    {
      name: set.name,
      entries: [{ libraryId: lib.id, libraryRevision: lib.revision }],
      expectedRevision: set.revision,
    },
    'admin',
    set.id,
  );
  await assert.rejects(enroll(), { status: 409, code: 'INSTALL_CONTEXT_IMMUTABLE' });
});
test('shared package transfer checks the destination customer, not the origin', async (t) => {
  const f = await fixture(t),
    a = f.store.put('tenant', {
      id: 'a',
      name: 'A',
      directoryId: randomUUID(),
      settings: defaults,
    }),
    b = f.store.put('tenant', {
      id: 'b',
      name: 'B',
      directoryId: randomUUID(),
      settings: defaults,
    }),
    service = new PackageTransfer(f.store, f.worker, f.storage);
  policy(f.store, [a]);
  const lib = f.worker.mspManagement.saveLibrary(
    { recipe: { ...seed, installContext: 'user' } },
    'admin',
  );
  const p = service.preview(null, lib.id, b.id),
    input = { targetTenantId: b.id, revision: p.revision, confirmName: p.name };
  await assert.rejects(service.move(null, lib.id, input, 'admin'), disabled);
  assert.ok(f.store.get('library', lib.id));
  assert.equal(f.store.all('recipe', b.id).length, 0);
  policy(f.store, [b]);
  const moved = await service.move(null, lib.id, input, 'admin');
  assert.equal(f.store.get('recipe', moved.id, b.id).installContext, 'user');
});
test('guided deployment validates the gate and publication boundary before storing a flow', async (t) => {
  const f = await fixture(t),
    tenant = f.store.put('tenant', {
      id: 'customer',
      name: 'Customer',
      directoryId: randomUUID(),
      settings: defaults,
    });
  policy(f.store, [tenant]);
  const recipe = f.store.put('recipe', {
      ...seed,
      id: randomUUID(),
      tenantId: tenant.id,
      installContext: 'user',
    }),
    guided = f.worker.guidedDeployment,
    preview = await guided.preview(tenant.id, recipe.id),
    input = {
      recipeId: recipe.id,
      revision: preview.revision,
      requestId: randomUUID(),
      purpose: 'upload',
    };
  policy(f.store, []);
  await assert.rejects(guided.start(tenant.id, input, 'admin'), disabled);
  assert.equal(f.store.all('deploymentFlow').length, 0);
  policy(f.store, [tenant]);
  const flow = await guided.start(tenant.id, input, 'admin');
  assert.equal(flow.status, 'active');
  assert.equal(f.store.all('deploymentFlow').length, 1);
  assert.equal(f.store.all('job').length, 0);
  await guided.advance(flow);
  assert.equal(f.store.all('job').length, 1);
});

test('automation portable import is gated at planning, enqueue and execution, with context preserved', async (t) => {
  const f = await fixture(t),
    created = await f.api('/automation-identities', 'POST', {
      name: 'Context import',
      tenantIds: ['local'],
      actions: ['profiles:read', 'profiles:plan', 'profiles:apply', 'jobs:read'],
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    });
  assert.equal(created.status, 201);
  const request = async (path, body, key = randomUUID()) => {
    const r = await fetch(f.base + '/api/automation/v1/customers/local' + path, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + created.data.token,
        'Content-Type': 'application/json',
        'Idempotency-Key': key,
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, data: await r.json() };
  };
  const recipe = { ...f.store.all('recipe', 'local')[0], installContext: 'user' },
    document = exportProfile(recipe),
    body = {
      document,
      bindings: bindingMap(document, recipe),
      expectedRevision: 'absent',
      expectedDirectoryId: null,
    };
  policy(f.store, []);
  assert.equal((await request('/profile-plans', body)).status, 403);
  assert.equal(f.store.all('automationPlan').length, 0);
  policy(f.store, [f.local]);
  const planned = await request('/profile-plans', body);
  assert.equal(planned.status, 201, JSON.stringify(planned));
  const plan = planned.data,
    input = {
      reviewDigest: plan.reviewDigest,
      expectedRevision: plan.expectedRevision,
      expectedDirectoryId: plan.expectedDirectoryId,
    };
  policy(f.store, []);
  assert.equal((await request(`/profile-plans/${plan.id}/execute`, input)).status, 403);
  assert.equal(f.store.all('automationJob').length, 0);
  policy(f.store, [f.local]);
  const queued = await request(`/profile-plans/${plan.id}/execute`, input);
  assert.equal(queued.status, 202);
  policy(f.store, []);
  await f.automationApi.tick();
  assert.equal(
    f.store.get('automationJob', queued.data.id).error.code,
    'USER_INSTALLATIONS_DISABLED',
  );
  assert.equal(f.store.get('recipe', plan.profileId), null);
  policy(f.store, [f.local]);
  const second = (await request('/profile-plans', body)).data;
  const job = await request(`/profile-plans/${second.id}/execute`, {
    reviewDigest: second.reviewDigest,
    expectedRevision: second.expectedRevision,
    expectedDirectoryId: second.expectedDirectoryId,
  });
  assert.equal(job.status, 202, JSON.stringify(job));
  await f.automationApi.tick();
  assert.equal(f.store.get('automationJob', job.data.id).status, 'completed');
  assert.equal(f.store.get('recipe', second.profileId).installContext, 'user');
});

test('desired configuration never restores installContext and gates other recipe field restores', async (t) => {
  const f = desiredFixture();
  t.after(() => f.store.close());
  // The fixture's publication makes context immutable, so select user context before recreating it.
  f.store.remove('publication', f.publication.id);
  policy(f.store, [f.tenant]);
  const recipe = f.store.put('recipe', { ...f.recipe, installContext: 'user' });
  f.store.put('publication', f.publication);
  f.store.put('enrollment', {
    tenantId: f.tenant.id,
    recipeId: recipe.id,
    desiredRecipe: { ...recipe, installArgs: 'SHARED' },
    desiredLibraryRevision: 1,
    overrides: [],
    fieldOwnership: { installArgs: { owner: 'shared' } },
  });
  assert.throws(
    () => f.service.validateValue(f.tenant, f.appId, 'profile:installContext', 'system'),
    /Unsupported profile field/,
  );
  policy(f.store, []);
  await assert.rejects(
    f.plan([{ key: 'profile:installArgs', action: 'restore-desired' }]),
    disabled,
  );
  assert.equal(f.store.all('desiredPlan').length, 0);
  policy(f.store, [f.tenant]);
  const plan = await f.plan([{ key: 'profile:installArgs', action: 'restore-desired' }]);
  assert.equal((await f.run(plan)).status, 'completed');
  assert.equal(f.store.get('recipe', recipe.id).installArgs, 'SHARED');
  assert.equal(f.store.get('recipe', recipe.id).installContext, 'user');
});
