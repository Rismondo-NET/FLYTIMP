import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Catalogue } from '../server/catalogue.js';
import { InstallerFamilies } from '../server/installer-families.js';
import { Attention } from '../server/attention.js';
import { AssignmentInheritance } from '../server/assignment-inheritance.js';
import { buildKey, hash } from '../server/reuse.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

async function fixture(options) {
  const f = await packageRevisionFixture(options);
  const recipe = f.store.put('recipe', {
    ...f.recipe,
    source: 'winget',
    wingetId: 'Fixture.DrawIO',
    filters: { installerType: 'msi', scope: 'machine' },
    detectionRegistryKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\OldMsi',
  });
  f.store.put('build', { ...f.old, recipe, release: { ...f.old.release, type: 'msi' } });
  const publication = f.store.put('publication', { ...f.publication, updatesOnly: false });
  f.graph.relations.set(f.tenant.id + ':' + f.app.id, []);
  const c = new Catalogue(
    resolve('.'),
    seedWinget(f.worker.dataDir, f.worker.now, recipe.wingetId, 'draw.io'),
    undefined,
    { now: f.worker.now },
  );
  const manifest = {
    PackageIdentifier: recipe.wingetId,
    PackageVersion: '1.2.3',
    Installers: [
      {
        Architecture: 'x64',
        InstallerType: 'msi',
        Scope: 'user',
        InstallerUrl: 'https://example.com/user.msi',
        InstallerSha256: 'A'.repeat(64),
      },
      {
        Architecture: 'x64',
        InstallerType: 'nullsoft',
        Scope: 'machine',
        InstallerUrl: 'https://example.com/machine.exe',
        InstallerSha256: 'B'.repeat(64),
        AppsAndFeaturesEntries: [{ DisplayName: recipe.name, Publisher: recipe.publisher }],
      },
    ],
  };
  c.yaml = async () => manifest;
  f.worker.catalogue = c;
  f.worker.assignmentInheritance = new AssignmentInheritance(f.store, f.worker);
  const service = new InstallerFamilies(f.store, c, f.worker);
  f.worker.installerFamilies = service;
  return { ...f, recipe, publication, c, manifest, service };
}

test('reviewed draw.io switch keeps the profile and policy, changes the build key, retains history, and publishes uninstall supersedence', async () => {
  const f = await fixture();
  try {
    let error;
    await assert.rejects(f.c.discover(f.recipe), (e) => {
      error = e;
      return e.code === 'NO_COMPATIBLE_VARIANT';
    });
    const variantKey = error.details.alternatives[0].key;
    const policy = f.store.put('subscription', {
      id: f.tenant.id + ':' + f.recipe.id,
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      enabled: true,
      paused: true,
      rings: [],
    });
    const review = await f.service.review(f.tenant, f.recipe.id, { variantKey });
    assert.equal(review.before.installerType, 'msi');
    assert.equal(review.after.installerType, 'nullsoft');
    assert.equal(review.after.installArgs, '');
    assert.equal(review.after.installArgsMode, 'source');
    assert.match(review.deviceEffect, /use the selected release/);
    assert.match(review.deviceEffect, /uninstalls the superseded app/);
    assert.equal(f.store.get('recipe', f.recipe.id).filters.installerType, 'msi');
    const recipe = await f.service.confirm(
      f.tenant,
      f.recipe.id,
      { variantKey, reviewToken: review.reviewToken },
      'operator',
    );
    assert.equal(recipe.id, f.recipe.id);
    assert.equal(recipe.installContext, f.recipe.installContext);
    assert.equal(recipe.detectionRegistryKey, undefined);
    assert.equal(recipe.uninstallMode, 'automatic');
    assert.deepEqual(f.store.get('subscription', policy.id), policy);
    const release = await f.c.discover(recipe);
    assert.equal(release.type, 'exe');
    assert.equal(release.installerType, 'nullsoft');
    assert.notEqual(
      buildKey(resolve('.'), { recipe, release, settings: f.tenant.settings }),
      buildKey(resolve('.'), { recipe: f.recipe, release: f.release, settings: f.tenant.settings }),
    );
    assert.equal(f.store.get('build', f.old.id).recipe.filters.installerType, 'msi');
    assert.equal(
      f.store.events(f.tenant.id).find((e) => e.action === 'recipe.installerFamily.changed').detail
        .before.installerType,
      'msi',
    );
    const app = f.graph.add(f.tenant.id, randomUUID(), 'New family');
    app.committedContentVersion = '1';
    const build = f.store.put('build', { ...f.build, id: randomUUID(), recipe, release });
    const publication = f.store.put('publication', {
      ...f.publication,
      id: randomUUID(),
      buildId: build.id,
      appId: app.id,
    });
    await f.worker.configurePublication(f.tenant, publication, build);
    const relations = f.graph.relations.get(f.tenant.id + ':' + app.id);
    assert.deepEqual(
      relations.map((r) => [r.targetId, r.supersedenceType]),
      [[f.app.id, 'replace']],
    );
    // Existing handover must not downgrade the reviewed uninstall to an in-place update.
    await f.worker.assignmentInheritance.supersede(f.tenant, f.publication, publication);
    assert.equal(f.graph.relations.get(f.tenant.id + ':' + app.id)[0].supersedenceType, 'replace');
    assert.equal(f.store.get('publication', publication.id).configurationStatus, 'completed');
    assert.deepEqual(f.store.get('publication', publication.id).installerFamilySupersedes, [
      f.publication.id,
    ]);
    const nextApp = f.graph.add(f.tenant.id, randomUUID(), 'Later EXE publication');
    nextApp.committedContentVersion = '1';
    const applied = f.store.get('recipe', recipe.id, f.tenant.id);
    const nextBuild = f.store.put('build', { ...build, id: randomUUID(), recipe: applied });
    const nextPublication = f.store.put('publication', {
      ...f.publication,
      id: randomUUID(),
      buildId: nextBuild.id,
      appId: nextApp.id,
    });
    const writes = f.graph.writes.filter((write) => write.body?.relationships).length;
    await f.worker.configurePublication(f.tenant, nextPublication, nextBuild);
    assert.equal(f.graph.writes.filter((write) => write.body?.relationships).length, writes);
    assert.deepEqual(f.graph.relations.get(f.tenant.id + ':' + nextApp.id) || [], []);
    assert.ok(
      !new Attention(f.store, { now: f.worker.now })
        .forTenant(f.tenant.id)
        .some(
          (item) =>
            item.recipeId === recipe.id &&
            /^(configuration|installer-family-switch)$/.test(item.kind),
        ),
    );
  } finally {
    f.store.close();
  }
});

test('switch refuses stale review, changed source, incompatible context, active package jobs and context changes', async () => {
  const f = await fixture();
  try {
    let error;
    await assert.rejects(f.c.discover(f.recipe), (e) => {
      error = e;
      return true;
    });
    const variantKey = error.details.alternatives[0].key;
    const review = await f.service.review(f.tenant, f.recipe.id, { variantKey });
    f.store.put('recipe', { ...f.recipe, installArgs: 'changed' });
    await assert.rejects(
      f.service.confirm(
        f.tenant,
        f.recipe.id,
        { variantKey, reviewToken: review.reviewToken },
        'operator',
      ),
      /changed/,
    );
    f.manifest.Installers[1].Scope = 'user';
    await assert.rejects(f.service.review(f.tenant, f.recipe.id, { variantKey }), /incompatible/);
    f.manifest.Installers[1].Scope = 'machine';
    const job = f.worker.enqueue(
      'build',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        recipe: f.recipe,
        release: f.release,
        settings: f.tenant.settings,
      },
      'operator',
    );
    await assert.rejects(f.service.review(f.tenant, f.recipe.id, { variantKey }), /Wait for/);
    f.store.remove('job', job.id);
    assert.throws(() => f.store.put('recipe', { ...f.recipe, installContext: 'user' }), {
      code: 'INSTALL_CONTEXT_IMMUTABLE',
    });
    await assert.rejects(
      f.service.confirm(
        f.tenant,
        f.recipe.id,
        { variantKey, reviewToken: review.reviewToken, installContext: 'user' },
        'operator',
      ),
    );
  } finally {
    f.store.close();
  }
});

test('family switch keeps a deliberate argument override and calls it out in review', async () => {
  const f = await fixture();
  try {
    const recipe = f.store.put('recipe', {
      ...f.recipe,
      installArgs: '/fixture-override',
      installArgsMode: 'override',
    });
    let error;
    await assert.rejects(f.c.discover(recipe), (cause) => {
      error = cause;
      return cause.code === 'NO_COMPATIBLE_VARIANT';
    });
    const review = await f.service.review(f.tenant, recipe.id, {
      variantKey: error.details.alternatives[0].key,
    });
    assert.equal(review.after.installArgsMode, 'override');
    assert.equal(review.proposed.installArgs, '/fixture-override');
    assert.match(review.deviceEffect, /saved custom install arguments will be kept/);
  } finally {
    f.store.close();
  }
});

test('campaign discovery restores the stored recipe lineage and trusted tenant', async () => {
  const f = await fixture();
  try {
    f.c.store = f.store;
    const profile = f.store.put('recipe', {
      ...f.recipe,
      filters: { installerType: 'msix' },
      installArgsMode: 'source',
    });
    f.store.put('build', {
      ...f.old,
      release: { ...f.old.release, type: 'msix' },
      msix: { isBundle: true },
    });
    f.manifest.Installers = ['msix', 'msixbundle'].map((ext) => ({
      Architecture: 'x64',
      InstallerType: 'msix',
      Scope: 'machine',
      InstallerUrl: 'https://example.com/fixture.' + ext,
      InstallerSha256: 'A'.repeat(64),
    }));
    const { id, tenantId, ...snapshot } = profile;
    const job = f.worker.enqueue(
      'discover',
      f.tenant.id,
      { recipeId: id, recipe: snapshot, campaignId: 'campaign', stage: 'configure' },
      'operator',
    );
    await f.worker.run(job);
    const saved = f.store.get('job', job.id, tenantId);
    assert.equal(saved.status, 'succeeded', saved.error);
    assert.match(saved.result.uri, /\.msixbundle$/);
  } finally {
    f.store.close();
  }
});

for (const [from, to] of [
  ['msix', 'exe'],
  ['exe', 'msix'],
]) {
  test(`reviewed ${from.toUpperCase()} to ${to.toUpperCase()} switch builds and publishes base supersedence`, async (t) => {
    const f = await fixture({ now: () => Date.UTC(2026, 10, 30) });
    t.after(() => f.store.close());
    f.c.store = f.store;
    const installerType = (type) => (type === 'exe' ? 'nullsoft' : type);
    const recipe = f.store.put('recipe', {
      ...f.recipe,
      filters: {
        installerType: installerType(from),
        scope: 'machine',
        ...(from === 'msix' ? { packageFormat: 'standalone' } : {}),
      },
    });
    f.store.put('build', { ...f.old, recipe, release: { ...f.old.release, type: from } });
    f.manifest.PackageVersion = '2.0.0';
    f.c.entries.find(({ id }) => id === recipe.wingetId).version = f.manifest.PackageVersion;
    f.manifest.Installers = [
      {
        Architecture: 'x64',
        InstallerType: installerType(to),
        Scope: 'machine',
        InstallerUrl: 'https://example.com/fixture.' + to,
        InstallerSha256: 'A'.repeat(64),
        AppsAndFeaturesEntries: [{ DisplayName: recipe.name, Publisher: recipe.publisher }],
      },
    ];
    f.worker.readiness.claimOverride = () => ({ enabled: false });
    f.worker.installerDownloads.download = async () => ({
      plan: { mode: 'installer' },
      evidence: {},
      cleanup: async () => {},
    });
    f.worker.runner = async (root, action, input) => {
      if (action === 'Publish') {
        f.calls.push({ action, input });
        const app = f.graph.add(f.tenant.id);
        app.committedContentVersion = '1';
        app.displayVersion = input.build.release.version;
        return { appId: app.id };
      }
      const result = await f.runner(root, action, input);
      return action === 'Build' && to === 'msix'
        ? { ...result, msix: { isBundle: false } }
        : result;
    };
    let variantKey;
    await assert.rejects(f.c.discover(recipe), (error) => {
      assert.equal(error.code, 'NO_COMPATIBLE_VARIANT');
      variantKey = error.details.alternatives[0].key;
      return true;
    });
    const { reviewToken } = await f.service.review(f.tenant, recipe.id, { variantKey });
    const selected = await f.service.confirm(
      f.tenant,
      recipe.id,
      { variantKey, reviewToken },
      'operator',
    );
    assert.equal(selected.filters.packageFormat, undefined);
    const discovery = f.store.all('job', f.tenant.id).find((job) => job.kind === 'discover');
    await f.worker.run(discovery);
    const found = f.store.get('job', discovery.id, f.tenant.id);
    assert.equal(found.status, 'succeeded', found.error);
    assert.equal(found.result.type, to);
    const build = f.worker.enqueue(
      'build',
      f.tenant.id,
      {
        recipeId: recipe.id,
        recipe: selected,
        release: found.result,
        settings: f.tenant.settings,
      },
      'operator',
    );
    await f.worker.run(build);
    const built = f.store.get('job', build.id, f.tenant.id);
    assert.equal(built.status, 'succeeded', built.error);
    assert.equal(
      f.calls.find(({ action }) => action === 'Build').input.release.expectedPackageFormat,
      undefined,
    );
    const publish = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: recipe.id,
        buildId: built.result.buildId,
        publicationKey: randomUUID(),
      },
      'operator',
    );
    await f.worker.run(publish);
    const done = f.store.get('job', publish.id, f.tenant.id);
    assert.equal(done.status, 'succeeded', done.error);
    assert.deepEqual(
      f.graph.relations
        .get(f.tenant.id + ':' + done.result.appId)
        .map((r) => [r.targetId, r.supersedenceType]),
      [[f.app.id, 'replace']],
    );
  });
}
