import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { profileFixture } from './profile-fixture.js';
import { readPolicy, savePolicy, assertBoundContext } from '../server/installation-context.js';
async function fixture(t) {
  const f = await profileFixture();
  t.after(f.close);
  const tenant = f.store.put('tenant', {
    ...f.store.get('tenant', 'local'),
    directoryId: randomUUID(),
  });
  savePolicy(
    f.store,
    { ...readPolicy(f.store).policy, userInstallationsEnabled: true, localPackagingEnabled: true },
    'admin',
  );
  const system = f.store.all('recipe', 'local')[0],
    user = f.store.put('recipe', {
      ...system,
      id: randomUUID(),
      profileName: 'User',
      isDefaultProfile: false,
      installContext: 'user',
    });
  const add = (context) => {
    const app = f.graph.add(tenant.id, randomUUID(), system.name);
    Object.assign(app, {
      publisher: system.publisher,
      committedContentVersion: '1',
      lastModifiedDateTime: '2026-09-29T00:00:00Z',
      installExperience: { runAsAccount: context },
    });
    return app;
  };
  return { ...f, tenant, system, user, add, inventory: f.worker.inventory };
}
function omitListContext(f, ids) {
  const list = f.graph.list.bind(f.graph);
  f.graph.list = async (tenant, path, ...args) => {
    const rows = await list(tenant, path, ...args);
    return path.includes("isof('microsoft.graph.win32LobApp')")
      ? rows.map((app) => {
          if (ids && !ids.includes(app.id)) return app;
          const { installExperience, ...entry } = app;
          return entry;
        })
      : rows;
  };
}

for (const context of ['system', 'user'])
  test(`inventory retains unknown collection matches and duplicates for ${context}, excluding only known other context`, async (t) => {
    const f = await fixture(t),
      recipe = f[context],
      unknown = f.add(context),
      same = f.add(context),
      other = f.add(context === 'system' ? 'user' : 'system');
    omitListContext(f, [unknown.id]);
    const synced = await f.inventory.sync(f.tenant),
      row = synced.apps.find((a) => a.id === unknown.id);
    assert.equal(row.installContext, 'unknown');
    assert.equal(row.contextVerified, false);
    assert.deepEqual(row.otherContextMatches, []);
    assert.deepEqual(
      row.matches.map((m) => m.recipeId).sort(),
      f.inventory
        .matches(f.tenant, unknown)
        .map((m) => m.recipeId)
        .sort(),
      'unknown collection context preserves all legacy product matches',
    );
    assert.ok(row.matches.every((m) => m.contextVerified === false));
    assert.ok(
      synced.apps
        .find((a) => a.id === same.id)
        .matches.some((m) => m.recipeId === recipe.id && m.contextVerified === true),
    );
    assert.ok(
      !synced.apps.find((a) => a.id === other.id).matches.some((m) => m.recipeId === recipe.id),
    );
    const build = {
        recipeId: recipe.id,
        recipe,
        release: { version: '1.0' },
        installationPlan: { context },
      },
      result = await f.inventory.duplicateCandidates(f.tenant, build, false);
    assert.deepEqual(result.duplicates.map((a) => a.id).sort(), [unknown.id, same.id].sort());
    assert.equal(result.duplicates.find((a) => a.id === unknown.id).contextVerified, false);
    assert.deepEqual(
      result.otherContexts.map((a) => a.id),
      [other.id],
    );
    assert.equal(result.otherContexts[0].adoptable, false);
    assert.deepEqual(
      (await f.inventory.duplicates(f.tenant, build, false)).map((a) => a.id).sort(),
      [unknown.id, same.id].sort(),
    );
  });

for (const context of ['system', 'user'])
  test(`adoption reads the full ${context} app and checks it after an unknown collection match`, async (t) => {
    const f = await fixture(t),
      app = f.add(context);
    omitListContext(f);
    const row = (await f.inventory.sync(f.tenant)).apps.find((a) => a.id === app.id);
    assert.equal(row.contextVerified, false);
    assert.ok(row.matches.some((m) => m.recipeId === f.system.id));
    assert.ok(row.matches.some((m) => m.recipeId === f.user.id));
    const request = f.graph.request.bind(f.graph);
    let fullReads = 0;
    f.graph.request = async (tenant, path, ...args) => {
      if (path.endsWith('/' + app.id) && (!args[0] || args[0] === 'GET')) fullReads++;
      return request(tenant, path, ...args);
    };
    await assert.rejects(
      f.inventory.link(
        f.tenant,
        app.id,
        { recipeId: f[context === 'system' ? 'user' : 'system'].id, updatesOnly: false },
        'admin',
      ),
      { code: 'INSTALL_CONTEXT_MISMATCH' },
    );
    assert.equal(fullReads, 1);
    assert.equal(f.store.all('deploymentLink', f.tenant.id).length, 0);
    const link = await f.inventory.link(
      f.tenant,
      app.id,
      { recipeId: f[context].id, updatesOnly: false },
      'admin',
    );
    assert.equal(fullReads, 2);
    assert.equal(link.observedContext.value, context);
    assert.equal(link.inventoryOnly, false);
    assert.deepEqual(f.graph.writes, []);
  });

test('a known collection context cannot establish an inventory-only adoption', async (t) => {
  const f = await fixture(t),
    app = f.add(undefined),
    link = await f.inventory.link(
      f.tenant,
      app.id,
      { recipeId: f.user.id, updatesOnly: false },
      'admin',
    );
  app.installExperience.runAsAccount = 'user';
  const row = (await f.inventory.sync(f.tenant)).apps.find((a) => a.id === app.id);
  assert.equal(row.installContext, 'user');
  assert.equal(f.store.get('deploymentLink', link.id).observedContext.value, 'unknown');
  assert.equal(f.store.get('deploymentLink', link.id).inventoryOnly, true);
  assert.throws(() => assertBoundContext(f.store, f.tenant.id, app.id, app), {
    code: 'LIVE_CONTEXT_UNKNOWN',
  });
  const detail = await f.inventory.detail(f.tenant, app.id);
  assert.equal(detail.binding.observedContext.value, 'user');
  assert.equal(detail.binding.inventoryOnly, false);
});

test('adoption records live user evidence and refuses a system profile for the same app', async (t) => {
  const f = await fixture(t),
    app = f.add('user');
  await assert.rejects(
    f.inventory.link(f.tenant, app.id, { recipeId: f.system.id, updatesOnly: false }, 'admin'),
    { code: 'INSTALL_CONTEXT_MISMATCH' },
  );
  const link = await f.inventory.link(
    f.tenant,
    app.id,
    { recipeId: f.user.id, updatesOnly: false },
    'admin',
  );
  assert.equal(link.observedContext.value, 'user');
  assert.equal(link.observedContext.lastModifiedDateTime, app.lastModifiedDateTime);
  assert.ok(link.observedContext.observedAt);
  assert.equal(link.inventoryOnly, false);
});

for (const denied of [false, true])
  test(`adoption with ${denied ? 'unreadable' : 'missing'} context stays inventory-only until a successful observation`, async (t) => {
    const f = await fixture(t),
      app = f.add(undefined),
      request = f.graph.request.bind(f.graph);
    if (denied)
      f.graph.request = async () => {
        throw Object.assign(Error('Forbidden'), { status: 403 });
      };
    const link = await f.inventory.link(
      f.tenant,
      app.id,
      { recipeId: f.user.id, updatesOnly: false },
      'admin',
    );
    assert.equal(link.observedContext.value, 'unknown');
    assert.equal(link.inventoryOnly, true);
    app.installExperience.runAsAccount = 'user';
    assert.throws(() => assertBoundContext(f.store, f.tenant.id, app.id, app), {
      code: 'LIVE_CONTEXT_UNKNOWN',
    });
    f.graph.request = request;
    const detail = await f.inventory.detail(f.tenant, app.id);
    assert.equal(detail.binding.observedContext.value, 'user');
    assert.equal(detail.binding.inventoryOnly, false);
    assert.doesNotThrow(() => assertBoundContext(f.store, f.tenant.id, app.id, app));
  });

test('duplicates and inventory separate the same product in another installation context', async (t) => {
  const f = await fixture(t),
    system = f.add('system'),
    user = f.add('user');
  f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId: f.user.id,
    appId: user.id,
    installContext: 'user',
    updatesOnly: false,
  });
  for (const [context, recipe, expected, other] of [
    ['system', f.system, system, user],
    ['user', f.user, user, system],
  ]) {
    const build = {
        recipeId: recipe.id,
        recipe,
        release: { version: '1.0' },
        installationPlan: { context },
      },
      result = await f.inventory.duplicateCandidates(f.tenant, build, false);
    assert.deepEqual(
      result.duplicates.map((a) => a.id),
      [expected.id],
    );
    assert.deepEqual(
      result.otherContexts.map((a) => a.id),
      [other.id],
    );
    assert.equal(result.otherContexts[0].label, 'same product, other installation context');
    assert.equal(result.otherContexts[0].adoptable, false);
    const synced = await f.inventory.sync(f.tenant),
      row = synced.apps.find((a) => a.id === expected.id);
    assert.equal(row.installContext, context);
    assert.ok(row.matches.some((m) => m.recipeId === recipe.id));
    assert.ok(row.otherContextMatches.length);
  }
});

test('publication reuse checks stored and live context in both directions and retains historical system compatibility', async (t) => {
  const f = await fixture(t);
  omitListContext(f);
  for (const [context, recipe, other] of [
    ['system', f.system, 'user'],
    ['user', f.user, 'system'],
  ]) {
    const app = f.add(context),
      build = f.store.put('build', {
        tenantId: f.tenant.id,
        recipeId: recipe.id,
        recipe,
        release: { version: '1.0' },
        installationPlan: { context },
      });
    const publication = f.store.put('publication', {
      tenantId: f.tenant.id,
      recipeId: recipe.id,
      appId: app.id,
      buildId: build.id,
      version: '1.0',
      updatesOnly: false,
      installContext: other,
    });
    assert.equal(
      (await f.inventory.sync(f.tenant)).apps.find((a) => a.id === app.id).contextVerified,
      false,
    );
    for (const lookup of [
      () => f.inventory.publication(f.tenant, build, false),
      () => f.inventory.publishedRelease(f.tenant, recipe, build.release, false),
    ]) {
      assert.equal(await lookup(), null);
      f.store.put('publication', {
        ...publication,
        installContext: context === 'system' ? undefined : context,
      });
      assert.equal((await lookup()).id, publication.id);
      app.installExperience.runAsAccount = other;
      assert.equal(await lookup(), null);
      app.installExperience.runAsAccount = context;
      const experience = app.installExperience;
      delete app.installExperience;
      assert.equal(await lookup(), null);
      app.installExperience = experience;
      f.store.put('publication', publication);
    }
  }
});

test('build reuse sends live version and content revision drift to review', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await fixture(t);
  const app = f.add('system'),
    build = f.store.put('build', {
      tenantId: f.tenant.id,
      recipeId: f.system.id,
      recipe: f.system,
      release: { version: '1.0' },
    });
  const publication = f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId: f.system.id,
    appId: app.id,
    buildId: build.id,
    version: '1.0',
    contentVersion: '1',
    updatesOnly: false,
  });
  assert.equal((await f.inventory.publication(f.tenant, build, false)).id, publication.id);
  app.displayVersion = '2.0';
  await assert.rejects(f.inventory.publication(f.tenant, build, false), {
    status: 409,
    code: 'PUBLICATION_DRIFT',
  });
  app.displayVersion = '1.0';
  app.committedContentVersion = '2';
  await assert.rejects(f.inventory.publication(f.tenant, build, false), {
    status: 409,
    code: 'PUBLICATION_DRIFT',
  });
  const verified = f.store.put('publication', {
    ...publication,
    id: randomUUID(),
    appId: f.add('system').id,
  });
  assert.equal((await f.inventory.publication(f.tenant, build, false)).id, verified.id);
  assert.equal(f.store.get('publication', publication.id).contentVersion, '1');
});

test('matching legacy publications adopt committed content once before reuse', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await fixture(t);
  const app = f.add('system');
  const build = f.store.put('build', {
    tenantId: f.tenant.id,
    recipeId: f.system.id,
    recipe: f.system,
    release: { version: '1.0' },
  });
  const publication = f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId: f.system.id,
    appId: app.id,
    buildId: build.id,
    version: '1.0',
    updatesOnly: false,
  });
  app.displayVersion = '2.0';
  await assert.rejects(f.inventory.publication(f.tenant, build, false), {
    code: 'PUBLICATION_DRIFT',
  });
  assert.equal(f.store.get('publication', publication.id).contentVersion, undefined);
  app.displayVersion = '1.0';
  app.committedContentVersion = '3';
  const results = await Promise.all([
    f.inventory.publication(f.tenant, build, false),
    f.inventory.publication(f.tenant, build, false),
  ]);
  assert.deepEqual(
    results.map((result) => [result.id, result.contentVersion]),
    [
      [publication.id, '3'],
      [publication.id, '3'],
    ],
  );
  assert.equal(f.store.get('publication', publication.id).contentVersion, '3');
  const audits = f.store
    .events(f.tenant.id)
    .filter((entry) => entry.action === 'intune.publication.content-revision-adopted');
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0].detail, {
    publicationId: publication.id,
    appId: app.id,
    contentVersion: '3',
  });
});
