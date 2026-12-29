import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildContext, savePolicy, readPolicy } from '../server/installation-context.js';
import { profileFixture } from './profile-fixture.js';

test('readiness and worker reject a build whose planned context differs from the current recipe', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  savePolicy(
    f.store,
    { ...readPolicy(f.store).policy, userInstallationsEnabled: true, localPackagingEnabled: true },
    'admin',
  );
  const seed = f.store.all('recipe', 'local')[0];
  for (const context of ['system', 'user']) {
    const recipe = f.store.put('recipe', {
      ...seed,
      id: randomUUID(),
      profileName: 'Context ' + context,
      isDefaultProfile: false,
      installContext: context === 'user' ? 'system' : 'user',
    });
    const build = f.store.put('build', {
      tenantId: 'local',
      recipeId: recipe.id,
      recipe,
      installationPlan: { context },
    });
    const changed = { status: 409, code: 'INSTALL_CONTEXT_CHANGED' };
    assert.throws(() => f.readiness.assertPublish(build, { updatesOnly: false }), changed);
    assert.throws(
      () =>
        f.worker.enqueue(
          'publish',
          'local',
          { recipeId: recipe.id, buildId: build.id },
          'operator',
        ),
      changed,
    );
    const job = f.store.put('job', {
      tenantId: 'local',
      kind: 'publish',
      status: 'queued',
      payload: { recipeId: recipe.id, buildId: build.id },
    });
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).code, changed.code);
  }
  assert.deepEqual(f.counts(), { buildCalls: 0, publishCalls: 0 });
  assert.equal(
    buildContext({ recipe: { installContext: 'user' } }),
    'system',
    'a historical build never infers context from its recipe',
  );
});

test('system worker publication records planned context and readback mismatch leaves the created app for recovery', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const tenant = f.store.put('tenant', {
      ...f.store.get('tenant', 'local'),
      directoryId: randomUUID(),
    }),
    recipe = f.store.all('recipe', 'local')[0];
  const discovery = f.worker.queueDiscovery(
    tenant.id,
    recipe.id,
    { buildAfterDiscovery: true },
    'operator',
  );
  await f.worker.run(discovery);
  const building = f.store.all('job').find((j) => j.kind === 'build');
  await f.worker.run(building);
  const build = f.store.get('build', building.id);
  const job = f.worker.enqueue(
    'publish',
    tenant.id,
    {
      recipeId: recipe.id,
      buildId: build.id,
      publicationKey: randomUUID(),
      updatesOnly: false,
    },
    'operator',
  );
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'succeeded', f.store.get('job', job.id).error);
  assert.equal(f.store.get('publication', job.payload.publicationKey).installContext, 'system');
  const runner = f.worker.runner;
  f.worker.runner = async (...args) => {
    const result = await runner(...args);
    if (args[1] === 'Publish')
      f.graph.appsByTenant.get(tenant.id + ':' + result.appId).installExperience.runAsAccount =
        'user';
    return result;
  };
  const mismatch = f.worker.enqueue(
    'publish',
    tenant.id,
    {
      recipeId: recipe.id,
      buildId: build.id,
      publicationKey: randomUUID(),
      updatesOnly: true,
      allowDuplicate: true,
    },
    'operator',
  );
  await f.worker.run(mismatch);
  assert.equal(f.store.get('job', mismatch.id).code, 'INSTALL_CONTEXT_MISMATCH');
  assert.equal(f.store.get('job', mismatch.id).uploadAttempted, true);
  assert.equal(f.store.get('publication', mismatch.payload.publicationKey), null);
  assert.equal(f.graph.appsByTenant.size, 2);
});
