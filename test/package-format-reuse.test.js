import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Catalogue, settleImportedPackageFormats } from '../server/catalogue.js';
import { MspManagement } from '../server/msp-management.js';
import { resolve } from 'node:path';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { runningAppBuildPayload } from '../server/running-app-settings.js';
import {
  buildKey,
  buildKeyInputs,
  isReusableBuild,
  scopedBuildKeyVersion,
} from '../server/reuse.js';
import { discoveryKey } from '../server/domain.js';

async function fixture(t, now = () => Date.UTC(2026, 10, 30)) {
  const f = await packageRevisionFixture({ now });
  t.after(() => f.store.close());
  const recipe = f.store.put('recipe', {
    ...f.recipe,
    source: 'manual',
    manualType: 'msix',
    manualVersion: f.release.version,
    manualUrl: 'https://example.com/download',
    manualSha256: 'A'.repeat(64),
  });
  const release = f.store.put('release', {
    ...f.release,
    type: 'msix',
    uri: recipe.manualUrl,
    sha256: recipe.manualSha256,
    discoveryKey: discoveryKey(recipe),
  });
  f.store.put('build', { ...f.old, recipe, release });
  return {
    ...f,
    payload: {
      recipeId: recipe.id,
      recipe,
      release,
      settings: f.tenant.settings,
      forceBuild: true,
    },
  };
}

test('published format validation keeps the key of unchanged build inputs', async (t) => {
  const f = await fixture(t);
  const root = resolve('.');
  const bound = runningAppBuildPayload(f.store, f.tenant, f.payload);
  assert.equal(bound.release.expectedPackageFormat, 'standalone');
  const inputs = buildKeyInputs(root);
  const { expectedPackageFormat, ...release } = bound.release;
  assert.equal(buildKey(root, bound, inputs), buildKey(root, { ...bound, release }, inputs));
});

test('a queued pre-upgrade build resolves the published format before generation', async (t) => {
  const f = await fixture(t);
  const queued = f.worker.enqueue('build', f.tenant.id, f.payload, 'operator');
  const { expectedPackageFormat, ...release } = queued.payload.release;
  const legacy = f.store.put('job', { ...queued, payload: { ...queued.payload, release } });
  assert.equal(legacy.payload.release.expectedPackageFormat, undefined);
  await f.worker.run(legacy);
  const done = f.store.get('job', legacy.id, f.tenant.id);
  assert.equal(done.status, 'succeeded', done.error);
  assert.equal(
    f.calls.find((c) => c.action === 'Build').input.release.expectedPackageFormat,
    'standalone',
  );
});

test('an imported MSIX publication trusts its own snapshot and keeps unknown evidence unknown', async (t) => {
  const f = await fixture(t);
  const publication = f.store.put('publication', { ...f.publication, buildId: undefined });
  settleImportedPackageFormats(f.store);
  const expected = () =>
    runningAppBuildPayload(f.store, f.tenant, f.payload).release.expectedPackageFormat;
  assert.equal(expected(), undefined);
  f.store.put('release', { ...f.payload.release, packageFormat: 'bundle' });
  assert.equal(expected(), undefined);
  assert.equal(f.store.get('publication', publication.id, f.tenant.id).packageFormat, undefined);
  f.store.put('publication', {
    ...f.publication,
    buildId: undefined,
    release: { ...f.payload.release, packageFormat: 'standalone' },
  });
  assert.equal(expected(), 'standalone');
});

for (const [priorFormat, offeredExtension] of [
  ['standalone', 'msixbundle'],
  ['bundle', 'msix'],
  ['standalone', null],
]) {
  const offered = offeredExtension || 'an opaque URL';
  test(`scheduled discovery keeps an imported ${priorFormat} line bound when offered ${offered}`, async (t) => {
    let time = Date.UTC(2026, 10, 30),
      sha = 'B'.repeat(64),
      downloads = 0;
    const f = await fixture(t, () => time);
    const recipe = f.store.put('recipe', {
      ...f.payload.recipe,
      source: 'winget',
      wingetId: 'Fixture.ImportedAppx',
      filters: { installerType: 'msix' },
    });
    const prior = f.store.put('release', {
      ...f.payload.release,
      packageFormat: priorFormat,
      discoveryKey: discoveryKey(recipe),
    });
    const publication = f.store.put('publication', { ...f.publication, buildId: undefined });
    settleImportedPackageFormats(f.store);
    const catalogue = new Catalogue(resolve('.'), seedWinget(f.data, f.worker.now), f.runner, {
      store: f.store,
      now: f.worker.now,
    });
    f.worker.catalogue = catalogue;
    catalogue.entries.push({
      provider: 'winget',
      id: recipe.wingetId,
      name: recipe.name,
      version: '2.0.0',
    });
    catalogue.yaml = async () => ({
      PackageIdentifier: recipe.wingetId,
      PackageVersion: '2.0.0',
      Installers: [
        {
          Architecture: 'x64',
          InstallerType: 'msix',
          Scope: 'machine',
          InstallerUrl: offeredExtension
            ? `https://example.com/new.${offeredExtension}`
            : 'https://example.com/opaque',
          InstallerSha256: sha,
        },
      ],
    });
    f.store.put('subscription', {
      tenantId: f.tenant.id,
      recipeId: recipe.id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
    });
    f.worker.automaticTargets = async () => [{ updatesOnly: false }];
    f.worker.installerDownloads.download = async () => {
      downloads++;
      return { plan: { mode: 'installer' }, evidence: {}, cleanup: async () => {} };
    };
    const actual = priorFormat === 'bundle' ? 'standalone' : 'bundle';
    f.worker.runner = async (root, action, input) => {
      if (
        action === 'Build' &&
        input.release.expectedPackageFormat &&
        input.release.expectedPackageFormat !== actual
      ) {
        f.calls.push({ action, input });
        throw Object.assign(Error('Create a new application profile from the other installer.'), {
          code: 'PACKAGE_FORMAT_CHANGED',
        });
      }
      const result = await f.runner(root, action, input);
      return action === 'Build' ? { ...result, msix: { isBundle: actual === 'bundle' } } : result;
    };
    const job = f.worker.queueDiscovery(f.tenant.id, recipe.id, { scheduled: true }, 'automatic');
    await f.worker.run(job);
    const build = f.store.all('job', f.tenant.id).find(({ kind }) => kind === 'build');
    if (build) await f.worker.run(build);
    const issue = f.store.get('sourceIssue', `${f.tenant.id}:${recipe.id}`, f.tenant.id);
    assert.equal(issue?.code, 'PACKAGE_FORMAT_CHANGED');
    assert.equal(issue.class, 'decision');
    assert.equal(issue.details.replacementFormat, actual);
    assert.equal(
      f.store.get('publication', publication.id, f.tenant.id).packageFormat,
      priorFormat,
    );
    if (offeredExtension) {
      assert.equal(build, undefined);
      assert.equal(f.store.get('release', prior.id, f.tenant.id).version, prior.version);
    } else {
      assert.equal(f.store.get('job', build.id, f.tenant.id).status, 'failed');
      assert.equal(
        f.calls.find(({ action }) => action === 'Build').input.release.expectedPackageFormat,
        priorFormat,
      );
      const checkAgain = async (scheduled = true) => {
        time += 24 * 3600000;
        const check = f.worker.queueDiscovery(
          f.tenant.id,
          recipe.id,
          { scheduled },
          scheduled ? 'automatic' : 'operator',
        );
        await f.worker.run(check);
        const queued = f.store
          .all('job', f.tenant.id)
          .find((job) => job.kind === 'build' && job.status === 'queued');
        if (queued) await f.worker.run(queued);
        return f.calls.filter(({ action }) => action === 'Build').length;
      };
      assert.equal(await checkAgain(), 1, 'same scheduled inputs must not trigger another build');
      assert.equal(downloads, 1, 'same scheduled inputs must not cause another download');
      assert.equal(
        f.store.get('sourceIssue', issue.id, f.tenant.id)?.fingerprint,
        issue.fingerprint,
      );
      sha = 'C'.repeat(64);
      assert.equal(await checkAgain(), 2, 'a changed SHA must be inspected');
      f.store.put('recipe', { ...recipe, publisher: 'Updated fixture publisher' });
      assert.equal(await checkAgain(), 3, 'a changed build key must be inspected');
      assert.equal(await checkAgain(false), 4, 'Check now must allow another attempt');
    }
    assert.ok(!f.store.all('job', f.tenant.id).some(({ kind }) => kind === 'publish'));
    assert.ok(!f.calls.some(({ action }) => action === 'Publish'));
  });
}

test('retained packages need recorded media of the bound format to be reusable', async (t) => {
  const f = await fixture(t);
  const root = resolve('.');
  const inputs = buildKeyInputs(root);
  const payload = {
    ...f.payload,
    release: { ...f.payload.release, expectedPackageFormat: 'standalone' },
  };
  const facts = { modules: [] };
  const evidence = {
    installerFacts: facts,
    installerSha256: f.payload.release.sha256,
    installerBytes: 123,
  };
  const build = {
    ...evidence,
    release: f.payload.release,
    buildKeyVersion: scopedBuildKeyVersion,
    buildKey: buildKey(root, { ...payload, ...evidence }, inputs),
  };
  assert.equal(isReusableBuild(root, payload, build, inputs), false, 'unknown recorded format');
  assert.equal(
    isReusableBuild(root, payload, { ...build, msix: { isBundle: true } }, inputs),
    false,
    'incorrect recorded format',
  );
  assert.equal(
    isReusableBuild(root, payload, { ...build, msix: { isBundle: false } }, inputs),
    true,
    'matching recorded format',
  );
});

test('a saved and published format conflict is a nonretryable worker source decision', async (t) => {
  const f = await fixture(t);
  const recipe = f.store.put('recipe', {
    ...f.payload.recipe,
    filters: { packageFormat: 'bundle' },
  });
  f.worker.catalogue = new Catalogue(resolve('.'), f.data, async () => ({ ...f.payload.release }), {
    store: f.store,
    now: f.worker.now,
  });
  const job = f.worker.queueDiscovery(f.tenant.id, recipe.id, {}, 'operator');
  await f.worker.run(job);
  const issue = f.store.get('sourceIssue', f.tenant.id + ':' + recipe.id, f.tenant.id);
  assert.equal(issue.code, 'PACKAGE_FORMAT_CHANGED');
  assert.equal(issue.class, 'decision');
  assert.match(issue.message, /Create a new application profile/);
  assert.equal(f.store.get('job', job.id).status, 'failed');
  assert.equal(f.store.get('job', job.id).retry?.state === 'waiting', false);
});

test('the opposite format at an opaque URL records a normal source decision', async (t) => {
  const f = await fixture(t);
  f.worker.runner = async () => {
    throw Object.assign(
      Error(
        'This application now only offers a bundle. Create a new application profile from that installer, then remove this one.',
      ),
      { code: 'PACKAGE_FORMAT_CHANGED' },
    );
  };
  const job = f.worker.enqueue('build', f.tenant.id, f.payload, 'operator');
  await f.worker.run(job);
  const issue = f.store.get('sourceIssue', f.tenant.id + ':' + f.payload.recipeId, f.tenant.id);
  assert.equal(issue?.class, 'decision');
  assert.equal(issue.details.replacementFormat, 'bundle');
  assert.equal(f.store.get('job', job.id).sourceIssueId, issue.id);
  f.worker.catalogue = new Catalogue(
    resolve('.'),
    f.data,
    async () => ({ ...f.payload.release, packageFormat: 'unknown' }),
    { store: f.store, now: f.worker.now },
  );
  const discovery = f.worker.queueDiscovery(f.tenant.id, f.payload.recipeId, {}, 'operator');
  await f.worker.run(discovery);
  assert.equal(f.store.get('job', discovery.id).status, 'succeeded');
  assert.equal(f.store.get('sourceIssue', issue.id, f.tenant.id)?.fingerprint, issue.fingerprint);
  f.worker.runner = async (...args) => ({
    ...(await f.runner(...args)),
    msix: { isBundle: false },
  });
  const corrected = f.worker.enqueue('build', f.tenant.id, f.payload, 'operator');
  await f.worker.run(corrected);
  assert.equal(f.store.get('job', corrected.id).status, 'succeeded');
  assert.equal(f.store.get('sourceIssue', issue.id, f.tenant.id), null);
});

test('automatic discovery skips a current-key build of the opposite format', async (t) => {
  const f = await fixture(t);
  const offered = { ...f.payload.release, version: '2.0.0', packageFormat: 'standalone' };
  f.worker.catalogue = new Catalogue(resolve('.'), f.data, async () => offered, {
    store: f.store,
    now: f.worker.now,
  });
  const release = await f.worker.catalogue.discover(f.payload.recipe);
  const payload = runningAppBuildPayload(f.store, f.tenant, { ...f.payload, release });
  const common = {
    ...f.build,
    recipe: payload.recipe,
    release,
    buildKey: buildKey(resolve('.'), payload),
  };
  const invalid = f.store.put('build', { ...common, msix: { isBundle: true } });
  const valid = f.store.put('build', { ...common, id: randomUUID(), msix: { isBundle: false } });
  for (const candidate of [invalid, valid])
    f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'build',
      status: 'succeeded',
      payload: { recipeId: f.payload.recipeId },
      result: { buildId: candidate.id },
    });
  f.store.put('subscription', {
    tenantId: f.tenant.id,
    recipeId: f.payload.recipeId,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
  });
  f.worker.automaticTargets = async () => [{ updatesOnly: false }];
  const selected = [];
  f.worker.queueAutomaticUploads = (_tenant, _recipe, build) => {
    selected.push(build.id);
    return [];
  };
  const job = f.worker.queueDiscovery(f.tenant.id, f.payload.recipeId, {}, 'operator');
  await f.worker.run(job);
  const done = f.store.get('job', job.id, f.tenant.id);
  assert.equal(done.status, 'succeeded', done.error);
  assert.deepEqual(selected, [valid.id]);
});

test('publication refuses an opposite-format build before the upload attempt', async (t) => {
  const f = await fixture(t);
  const release = f.store.put('release', { ...f.payload.release, version: '2.0.0' });
  const invalid = f.store.put('build', {
    ...f.build,
    recipe: f.payload.recipe,
    release,
    msix: { isBundle: true },
  });
  f.worker.readiness.claimOverride = () => ({ enabled: false });
  const job = f.worker.enqueue(
    'publish',
    f.tenant.id,
    { recipeId: f.payload.recipeId, buildId: invalid.id, publicationKey: randomUUID() },
    'operator',
  );
  await f.worker.run(job);
  const done = f.store.get('job', job.id, f.tenant.id);
  assert.equal(done.code, 'PACKAGE_FORMAT_CHANGED', done.error);
  assert.equal(done.uploadAttempted, false);
  assert.ok(!f.calls.some((c) => c.action === 'Publish'));
});

test('same-version replacement requires the target format at review and activation', async (t) => {
  const f = await fixture(t);
  const candidate = { ...f.build, recipe: f.payload.recipe, release: f.payload.release };
  f.store.put('build', { ...candidate, msix: { isBundle: true } });
  await assert.rejects(f.service.preview(f.tenant, candidate.id, f.publication.id), {
    code: 'PACKAGE_FORMAT_CHANGED',
  });
  f.store.put('build', { ...candidate, msix: { isBundle: false } });
  const preview = await f.service.preview(f.tenant, candidate.id, f.publication.id);
  f.store.put('build', { ...candidate, msix: { isBundle: true } });
  await assert.rejects(
    f.service.queue(
      f.tenant,
      candidate.id,
      { publicationId: f.publication.id, revision: preview.revision, requestId: randomUUID() },
      'operator',
      'operator',
    ),
    { code: 'PACKAGE_FORMAT_CHANGED' },
  );
  f.store.put('build', { ...candidate, msix: { isBundle: false } });
  const job = await f.queue();
  const run = f.worker.runner;
  f.worker.runner = async (...args) => {
    const result = await run(...args);
    if (args[1] === 'StageUpdate') f.store.put('build', { ...candidate, msix: { isBundle: true } });
    return result;
  };
  await f.worker.run(job);
  const done = f.store.get('job', job.id, f.tenant.id);
  assert.equal(done.code, 'PACKAGE_FORMAT_CHANGED', done.error);
  assert.equal(f.app.committedContentVersion, '1');
});

test('same-version replacement checks the saved campaign profile at preview and before PATCH', async (t) => {
  const f = await fixture(t);
  const candidate = {
    ...f.build,
    recipe: f.payload.recipe,
    release: f.payload.release,
    msix: { isBundle: false },
  };
  f.store.put('build', candidate);
  const management = new MspManagement(f.store, f.worker);
  const library = management.saveLibrary(
    {
      recipe: { ...f.payload.recipe, filters: { packageFormat: 'bundle' } },
    },
    'operator',
  );
  const appSet = management.saveSet(
    { name: 'Bundle campaign', libraryIds: [library.id] },
    'operator',
  );
  f.store.put('enrollment', {
    id: `${f.tenant.id}:${appSet.id}:${appSet.entries[0].entryId}`,
    tenantId: f.tenant.id,
    recipeId: candidate.recipeId,
    desiredRecipe: f.payload.recipe,
  });
  const plan = await management.preview(
    { appSetId: appSet.id, tenantIds: [f.tenant.id], stage: 'configure' },
    'operator',
  );
  assert.deepEqual(plan.targets[0].errors, []);
  await management.commit(
    {
      planId: plan.id,
      revision: plan.revision,
      targetIds: [plan.targets[0].id],
      operationKey: randomUUID(),
    },
    'operator',
  );
  const campaignRecipe = f.store.get('recipe', candidate.recipeId, f.tenant.id);
  assert.equal(campaignRecipe.filters.packageFormat, 'bundle');
  await assert.rejects(f.service.preview(f.tenant, candidate.id, f.publication.id), {
    code: 'PACKAGE_FORMAT_CHANGED',
  });
  f.store.put('recipe', f.payload.recipe);
  const job = await f.queue();
  const run = f.worker.runner;
  f.worker.runner = async (...args) => {
    const result = await run(...args);
    if (args[1] === 'StageUpdate') f.store.put('recipe', campaignRecipe);
    return result;
  };
  await f.worker.run(job);
  const done = f.store.get('job', job.id, f.tenant.id);
  assert.equal(done.code, 'PACKAGE_FORMAT_CHANGED', done.error);
  assert.ok(!f.graph.writes.some(({ method }) => method === 'PATCH'));
  assert.equal(f.app.committedContentVersion, '1');
});

test('format decisions preserve the offered installer address and type without a known format', async (t) => {
  const f = await fixture(t);
  for (const [type, replacementFormat] of [
    ['msi', undefined],
    ['msix', 'unknown'],
  ]) {
    const uri = 'https://example.com/download/' + type;
    const candidate = f.store.put('build', {
      ...f.build,
      recipe: f.payload.recipe,
      release: { ...f.payload.release, type, uri },
    });
    await assert.rejects(f.service.preview(f.tenant, candidate.id, f.publication.id), (error) => {
      assert.equal(error.code, 'PACKAGE_FORMAT_CHANGED');
      assert.equal(error.details.replacementType, type);
      assert.equal(error.details.replacementUri, uri);
      assert.equal(error.details.replacementFormat, replacementFormat);
      return true;
    });
  }
});
