import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Inventory } from '../server/inventory.js';
import { recipeSchema, defaults } from '../server/domain.js';
import { buildKey } from '../server/reuse.js';
import { runningAppBuildPayload } from '../server/running-app-settings.js';
import { tempDir } from './temp.js';
import { Attention } from '../server/attention.js';
import { pendingReplacementMessage } from '../server/lifecycle-conflicts.js';

const duplicateError =
  'This version already exists in Intune. Review Deployments before creating another publication.';
function fixture(t, { currentRelease = false, now = Date.now } = {}) {
  const root = tempDir('factory-auto-release-'),
    store = new Store(join(root, 'test.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'directory',
    settings: defaults,
  });
  const recipe = store.put('recipe', {
    id: 'nextcloud',
    tenantId: tenant.id,
    ...recipeSchema.parse({
      name: 'Nextcloud Desktop',
      publisher: 'Nextcloud GmbH',
      evergreenName: 'NextcloudDesktop',
      architecture: 'x64',
      allowedHosts: ['example.com'],
      signerPattern: '*Nextcloud GmbH*',
      iconSource: 'installer',
    }),
  });
  const release = {
    version: '34.0.3',
    architecture: 'x64',
    type: 'msi',
    uri: 'https://example.com/app.msi',
    sha256: 'A'.repeat(64),
  };
  const payload = { recipeId: recipe.id, recipe, release, settings: defaults };
  if (currentRelease)
    store.put('release', {
      id: tenant.id + ':' + recipe.id,
      tenantId: tenant.id,
      recipeId: recipe.id,
      ...release,
    });
  const build = store.put('build', {
    id: 'original-build',
    tenantId: tenant.id,
    ...runningAppBuildPayload(store, tenant, payload),
    buildKey: buildKey(root, runningAppBuildPayload(store, tenant, payload)),
  });
  const publication = store.put('publication', {
    id: 'original-publication',
    tenantId: tenant.id,
    recipeId: recipe.id,
    buildId: build.id,
    buildKey: build.buildKey,
    version: release.version,
    updatesOnly: true,
    appId: 'existing-app',
    automatic: false,
    assignmentMode: 'none',
    configurationStatus: 'completed',
  });
  store.put('subscription', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'none',
  });
  const app = {
    id: publication.appId,
    '@odata.type': '#microsoft.graph.win32LobApp',
    displayName: recipe.name,
    publisher: recipe.publisher,
    displayVersion: release.version,
    publishingState: 'published',
    installExperience: { runAsAccount: 'system' },
    committedContentVersion: '1',
  };
  const apps = new Map([[app.id, app]]),
    calls = [];
  const graph = {
    credentials: () => ({}),
    request: async (_t, path) => {
      const found = apps.get(path.split('/').at(-1));
      if (!found) throw Object.assign(Error('App missing'), { status: 404 });
      return found;
    },
    list: async () => [...apps.values()],
  };
  const deployment = { locks: new Set(), app: async (t, id) => graph.request(t, '/apps/' + id) };
  const inventory = new Inventory(store, graph, deployment);
  const worker = new Worker(store, graph, root, root, async (_root, action, p) => {
    calls.push(action);
    if (action === 'Discover') return { ...release };
    if (action === 'Build') return { packageBytes: 123 };
    if (action === 'Publish') {
      const fresh = { ...app, id: 'new-app', displayVersion: p.build.release.version };
      apps.set(fresh.id, fresh);
      return { appId: fresh.id };
    }
    throw Error('Unexpected action ' + action);
  });
  Object.assign(worker, { inventory, deployment });
  // A platform upgrade changes the package cache key without changing the vendor release.
  mkdirSync(join(root, 'powershell'));
  writeFileSync(join(root, 'powershell', 'Factory.Core.ps1'), '# new packaging implementation');
  assert.notEqual(buildKey(root, runningAppBuildPayload(store, tenant, payload)), build.buildKey);
  return {
    root,
    store,
    tenant,
    recipe,
    release,
    payload,
    build,
    publication,
    app,
    apps,
    worker,
    inventory,
    calls,
  };
}
async function discover(f, options = {}) {
  const job = f.worker.queueDiscovery(f.tenant.id, f.recipe.id, options, 'operator');
  await f.worker.run(job);
  return f.store.get('job', job.id);
}

test('R9.4 discovery reconciles failed uploads for both already-current deployment lines', async (t) => {
  const f = fixture(t, { now: () => Date.UTC(2026, 11, 7, 21, 20) });
  const install = f.store.put('publication', {
    ...f.publication,
    id: 'install-publication',
    appId: 'install-app',
    updatesOnly: false,
  });
  f.apps.set(install.appId, { ...f.app, id: install.appId });
  const uploads = [install, f.publication].map((publication) => ({
    publication,
    job: f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'publish',
      status: 'failed',
      payload: {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        automatic: true,
        updatesOnly: publication.updatesOnly,
      },
      uploadAttempted: false,
      error: pendingReplacementMessage,
    }),
  }));
  const discovered = await discover(f);
  assert.equal(discovered.status, 'succeeded');
  assert.equal(discovered.result.publicationId, install.id);
  assert.deepEqual(f.calls, ['Discover']);
  const completion = f.store
    .prepare("SELECT count(*) AS count FROM audit WHERE action='discover.succeeded'")
    .get();
  assert.equal(completion.count, 1);
  for (const { publication, job } of uploads) {
    const recovered = f.store.get('job', job.id);
    assert.equal(recovered.status, 'recovered', publication.id);
    assert.equal(recovered.result.publicationId, publication.id);
    assert.equal(recovered.recoveredBy, discovered.id);
  }
});

test('R10.9 discovery reconciles already-current Install failure while queueing missing Update-only upload', async (t) => {
  const f = fixture(t, { now: () => Date.UTC(2026, 11, 7, 21, 20) });
  const currentBuild = f.store.put('build', {
    ...f.build,
    id: 'current-build',
    buildKey: buildKey(f.root, runningAppBuildPayload(f.store, f.tenant, f.payload)),
  });
  f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'build',
    status: 'succeeded',
    payload: { recipeId: f.recipe.id },
    result: { buildId: currentBuild.id },
  });
  const install = f.store.put('publication', {
    ...f.publication,
    id: 'install-publication',
    appId: 'install-app',
    updatesOnly: false,
  });
  f.apps.set(install.appId, { ...f.app, id: install.appId });
  // Keep Update-only on the previous version so Install is current (34.0.3) and Update-only is missing.
  f.store.put('publication', { ...f.publication, version: '34.0.2' });
  f.apps.set(f.publication.appId, { ...f.app, displayVersion: '34.0.2' });
  const installFailed = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    payload: {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      automatic: true,
      updatesOnly: false,
    },
    uploadAttempted: false,
    error: pendingReplacementMessage,
  });
  const updateFailed = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    payload: {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      automatic: true,
      updatesOnly: true,
    },
    uploadAttempted: false,
    error: pendingReplacementMessage,
  });
  const discovered = await discover(f);
  assert.equal(discovered.status, 'succeeded');
  assert.equal(discovered.result.publishJobIds?.length, 1);
  const queued = f.store.get('job', discovered.result.publishJobIds[0]);
  assert.equal(queued.payload.updatesOnly, true);
  assert.equal(queued.status, 'queued');
  const completion = f.store
    .prepare("SELECT count(*) AS count FROM audit WHERE action='discover.succeeded'")
    .get();
  assert.equal(completion.count, 1);
  const recoveredInstall = f.store.get('job', installFailed.id);
  assert.equal(recoveredInstall.status, 'recovered');
  assert.equal(recoveredInstall.result.publicationId, install.id);
  assert.equal(recoveredInstall.recoveredBy, discovered.id);
  assert.equal(f.store.get('job', updateFailed.id).status, 'failed');
});

test('automatic discovery skips an already published release after a packaging-script change and resolves only verified duplicate alerts', async (t) => {
  const f = fixture(t);
  const failed = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    payload: { recipeId: f.recipe.id, buildId: f.build.id, automatic: true, updatesOnly: true },
    uploadAttempted: false,
    error: duplicateError,
  });
  const uncertain = f.store.put('job', { ...failed, id: 'uncertain', uploadAttempted: true });
  const manual = f.store.put('job', {
    ...failed,
    id: 'manual',
    payload: { ...failed.payload, automatic: false },
  });
  const otherError = f.store.put('job', {
    ...failed,
    id: 'other-error',
    error: 'Graph access denied',
  });
  const original = JSON.stringify(f.store.get('publication', f.publication.id));
  const job = await discover(f);
  assert.equal(job.status, 'succeeded');
  assert.equal(job.result.alreadyUpToDate, true);
  assert.equal(job.result.publicationId, f.publication.id);
  assert.deepEqual(f.calls, ['Discover']);
  assert.equal(f.store.all('build').length, 1);
  assert.equal(f.store.all('job').filter((j) => j.status === 'queued').length, 0);
  assert.equal(JSON.stringify(f.store.get('publication', f.publication.id)), original);
  assert.equal(f.store.get('job', failed.id).status, 'recovered');
  assert.equal(f.store.get('job', failed.id).error, duplicateError);
  assert.equal(f.store.get('job', failed.id).recoveredBy, job.id);
  for (const old of [uncertain, manual, otherError])
    assert.equal(f.store.get('job', old.id).status, 'failed');
});

test('a newer vendor release still builds and publishes automatically', async (t) => {
  const f = fixture(t);
  f.release.version = '34.0.4';
  assert.equal((await discover(f)).status, 'succeeded');
  const build = f.store.all('job').find((j) => j.kind === 'build');
  assert.equal(build.payload.automatic, true);
  await f.worker.run(build);
  const publish = f.store.all('job').find((j) => j.kind === 'publish');
  assert.equal(publish.payload.automatic, true);
  await f.worker.run(publish);
  assert.equal(f.store.get('job', publish.id).status, 'succeeded');
  assert.equal(f.store.all('publication').length, 2);
  assert.deepEqual(f.calls, ['Discover', 'Build', 'Publish']);
});

test('scheduled discovery recovers exact legacy conflicts without uploading twice', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 7, 21, 20) });
  const f = fixture(t);
  f.release.version = '34.0.4';
  await discover(f);
  await f.worker.run(f.store.all('job').find((j) => j.kind === 'build'));
  const queued = f.store.all('job').find((j) => j.kind === 'publish');
  const legacy = f.store.put('job', {
    ...queued,
    status: 'failed',
    finishedAt: new Date().toISOString(),
    dismissedAt: new Date().toISOString(),
    error: 'Finish the package update in Job history before changing this application.',
  });
  const second = f.store.put('job', {
    ...legacy,
    id: 'legacy-configuration',
    error: 'Finish or retry publication configuration before changing this application or profile.',
  });
  f.worker.retryPreWriteJobs();
  assert.equal(f.store.get('job', legacy.id).status, 'failed');
  f.worker.schedule();
  await f.worker.run(
    f.store.all('job').find((j) => j.kind === 'discover' && j.status === 'queued'),
  );
  await discover(f);
  const pending = f.store.all('job').filter((j) => j.kind === 'publish' && j.status === 'queued');
  assert.equal(pending.length, 1);
  await f.worker.run(pending[0]);
  await discover(f);
  assert.equal(f.calls.filter((call) => call === 'Publish').length, 1);
  assert.equal(f.store.get('job', legacy.id).status, 'recovered');
  assert.equal(f.store.get('job', second.id).status, 'recovered');
  assert.equal(f.store.get('job', legacy.id).dismissedAt, legacy.dismissedAt);
});

test('an older vendor release records one source signal and queues no build or upload', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t);
  f.store.put('publication', {
    ...f.publication,
    assignmentsInheritedAt: new Date().toISOString(),
  });
  const sub = f.store.all('subscription', f.tenant.id)[0];
  f.release.version = '33.1.0';
  await discover(f);
  const [signal] = f.store.all('deliveryVersionSignal', f.tenant.id);
  assert.equal(signal.reason, 'vendor-regression');
  assert.equal(signal.sourceId, f.publication.id);
  await discover(f);
  assert.deepEqual(f.store.all('deliveryVersionSignal', f.tenant.id), [signal]);
  assert.deepEqual(f.calls, ['Discover', 'Discover']);
  assert.ok(!f.store.all('job').some((job) => ['build', 'publish'].includes(job.kind)));
  assert.equal(f.store.get('subscription', sub.id).updatedAt, sub.updatedAt);
  const items = new Attention(f.store, { now: f.store.now }).forTenant(f.tenant.id);
  assert.equal(
    items.find((item) => item.kind === 'vendor-version-regression')?.title,
    'Vendor rollback or numbering restart, review the source',
  );
});

test('a lower source release holds only the line with a newer assignment holder', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = fixture(t);
  f.store.put('publication', {
    ...f.publication,
    assignmentsInheritedAt: new Date().toISOString(),
  });
  f.store.put('publication', {
    ...f.publication,
    id: 'install-old',
    appId: 'install-old',
    updatesOnly: false,
    version: '32.0',
    assignmentsInheritedAt: new Date().toISOString(),
  });
  f.release.version = '33.0';
  const done = await discover(f);
  assert.equal(done.status, 'succeeded', done.error);
  await f.worker.run(f.store.all('job').find((job) => job.kind === 'build'));
  assert.deepEqual(
    f.store
      .all('job')
      .filter((job) => job.kind === 'publish')
      .map((job) => job.payload.updatesOnly),
    [false],
  );
  assert.deepEqual(
    f.store.all('deliveryVersionSignal').map(({ updatesOnly }) => updatesOnly),
    [true],
  );
});

// The production shape this regression protects: an application deployed both ways, under an automation
// record saved before the upload choice existed, so no purpose is pinned. Publishing only the update-only
// app leaves new devices on the old version indefinitely.
test('a new version reaches every deployment the application has, including under a policy saved before the upload choice existed', async (t) => {
  for (const sub of [
    { enabled: true, autoBuild: true, autoPublish: true, assignmentMode: 'none' },
    {
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'none',
      updatePurpose: 'follow',
    },
  ]) {
    const f = fixture(t);
    f.release.version = '34.0.4';
    f.store.put('subscription', { ...f.store.all('subscription', f.tenant.id)[0], ...sub });
    f.store.put('publication', {
      id: 'installation-publication',
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      buildId: f.build.id,
      buildKey: f.build.buildKey,
      version: '34.0.3',
      updatesOnly: false,
      appId: 'existing-install-app',
      configurationStatus: 'completed',
    });
    assert.equal((await discover(f)).status, 'succeeded');
    const build = f.store.all('job').find((j) => j.kind === 'build');
    await f.worker.run(build);
    const publishes = f.store.all('job').filter((j) => j.kind === 'publish');
    assert.deepEqual(
      publishes.map((j) => !!j.payload.updatesOnly).sort(),
      [false, true],
      JSON.stringify(sub),
    );
    assert.equal(
      new Set(publishes.map((j) => j.payload.buildId)).size,
      1,
      'both deployments are published from one build',
    );
    for (const job of publishes) await f.worker.run(job);
    const fresh = f.store.all('publication').filter((p) => p.version === '34.0.4');
    assert.deepEqual(fresh.map((p) => !!p.updatesOnly).sort(), [false, true]);
  }
});

// A pinned choice is an explicit decision and still uploads exactly one kind of app.
test('a pinned upload choice publishes only that kind of app', async (t) => {
  const f = fixture(t);
  f.release.version = '34.0.4';
  f.store.put('subscription', {
    ...f.store.all('subscription', f.tenant.id)[0],
    updatePurpose: 'update',
  });
  f.store.put('publication', {
    id: 'installation-publication',
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    buildId: f.build.id,
    buildKey: f.build.buildKey,
    version: '34.0.3',
    updatesOnly: false,
    appId: 'existing-install-app',
    configurationStatus: 'completed',
  });
  assert.equal((await discover(f)).status, 'succeeded');
  await f.worker.run(f.store.all('job').find((j) => j.kind === 'build'));
  assert.deepEqual(
    f.store
      .all('job')
      .filter((j) => j.kind === 'publish')
      .map((j) => !!j.payload.updatesOnly),
    [true],
  );
});

test('queued automatic builds and publications also skip an existing release without changing configuration or assignments', async (t) => {
  for (const kind of ['build', 'publish']) {
    const f = fixture(t, { currentRelease: true }),
      job = f.worker.enqueue(
        kind,
        f.tenant.id,
        {
          ...f.payload,
          buildId: f.build.id,
          automatic: true,
          updatesOnly: true,
        },
        'automatic',
      );
    f.worker.configurePublication = async () =>
      assert.fail('No configuration writes for an unchanged release');
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).result.alreadyUpToDate, true);
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.calls.includes('Publish'), false);
    assert.equal(f.store.all('job').filter((j) => j.status === 'queued').length, 0);
    assert.equal(f.store.all('publication').length, 1);
  }
});

test('explicit rebuilds and manual publication retain existing behavior and duplicate protection', async (t) => {
  const f = fixture(t);
  await discover(f, { buildAfterDiscovery: true });
  const job = f.store.all('job').find((j) => j.kind === 'build');
  assert.ok(job);
  assert.equal(job.payload.automatic, undefined);
  await f.worker.run(job);
  const built = f.store.get('build', job.id),
    publish = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        buildId: built.id,
        updatesOnly: true,
      },
      'operator',
    );
  await f.worker.run(publish);
  const refused = f.store.get('job', publish.id);
  assert.equal(refused.error, duplicateError);
  assert.equal(refused.uploadAttempted, false);
  // The refusal names the matching Intune app and the deployment line it already serves.
  assert.equal(refused.code, 'PUBLISH_DUPLICATE');
  assert.deepEqual(refused.details, {
    requestedLine: 'update',
    duplicates: [
      { appId: 'existing-app', name: f.recipe.name, version: f.release.version, line: 'update' },
    ],
  });
});

test('existing release lookup isolates customer, profile, source, architecture and publication purpose', async (t) => {
  for (const change of [
    { tenantId: 'other-customer' },
    { recipeId: 'other-profile' },
    { updatesOnly: false },
    { deletedAt: '2026-09-12' },
    { version: '34.0.2' },
    { configurationStatus: 'failed' },
    { configurationStatus: 'pending' },
  ]) {
    const f = fixture(t);
    if (change.tenantId) f.store.remove('publication', f.publication.id);
    f.store.put('publication', { ...f.publication, ...change });
    assert.equal(
      await f.inventory.publishedRelease(f.tenant, f.recipe, f.release, true),
      null,
      JSON.stringify(change),
    );
  }
  for (const change of [{ evergreenName: 'DifferentSource' }, { architecture: 'arm64' }]) {
    const f = fixture(t);
    assert.equal(
      await f.inventory.publishedRelease(f.tenant, { ...f.recipe, ...change }, f.release, true),
      null,
    );
  }
});

test('missing or changed Intune content is not reported up to date and read failures prevent automatic publication', async (t) => {
  for (const change of [
    { displayVersion: '34.0.2' },
    { publishingState: 'processing' },
    { committedContentVersion: null },
  ]) {
    const f = fixture(t);
    Object.assign(f.app, change);
    assert.equal(await f.inventory.publishedRelease(f.tenant, f.recipe, f.release, true), null);
  }
  const f = fixture(t);
  f.apps.clear();
  assert.equal((await discover(f)).result.alreadyUpToDate, undefined);
  assert.ok(f.store.all('job').some((j) => j.kind === 'build'));
  const denied = fixture(t);
  denied.inventory.deployment.app = async () => {
    throw Object.assign(Error('Graph access denied'), { status: 403 });
  };
  const job = await discover(denied);
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'Graph access denied');
  assert.equal(denied.store.all('job').length, 1);
});

test('unfinished uploads and campaigns are not silently resolved by the automatic release shortcut', async (t) => {
  for (const mode of ['upload', 'campaign']) {
    const f = fixture(t, { currentRelease: true });
    f.inventory.publishedRelease = async () => assert.fail('Must use the normal publication path');
    const job = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        automatic: true,
        updatesOnly: true,
        ...(mode === 'campaign' ? { campaignId: 'campaign' } : {}),
      },
      'automatic',
    );
    if (mode === 'upload') f.store.put('job', { ...job, uploadAttempted: true });
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.store.get('job', job.id).result.alreadyUpToDate, undefined);
  }
});

for (const code of [
  'MSI_SCOPE_MISMATCH',
  'USER_CONTEXT_UNSUPPORTED_OPTION',
  'INSTALL_CONTEXT_CONTRADICTION',
  'PSADT_TEMPLATE_INCOMPATIBLE',
  'MSI_PROPERTY_INVALID',
])
  test('unchanged deterministic automatic build is skipped once: ' + code, async (t) => {
    const f = fixture(t);
    f.store.remove('build', f.build.id);
    f.store.remove('publication', f.publication.id);
    const sub = f.store.all('subscription')[0];
    f.store.put('subscription', { ...sub, autoPublish: false });
    const failed = f.store.put('job', {
      id: 'failed-build',
      tenantId: f.tenant.id,
      kind: 'build',
      status: 'failed',
      code,
      payload: {
        ...runningAppBuildPayload(f.store, f.tenant, f.payload),
        buildKey: buildKey(f.root, runningAppBuildPayload(f.store, f.tenant, f.payload)),
      },
      createdAt: '2026-09-01',
    });
    await discover(f);
    for (let i = 0; i < 160; i++) f.store.audit('test', f.tenant.id, 'noise');
    await discover(f);
    assert.equal(f.store.all('job').filter((j) => j.kind === 'build').length, 1);
    const audit = f.store.db
      .prepare("SELECT detail FROM audit WHERE action='build.skipped.unchanged'")
      .all();
    assert.equal(audit.length, 1);
    assert.equal(JSON.parse(audit[0].detail).code, code);
    const manual = f.worker.enqueue('build', f.tenant.id, f.payload, 'operator');
    assert.equal(manual.status, 'queued');
    f.store.remove('job', manual.id);
    const rebuild = await discover(f, { buildAfterDiscovery: true, forceBuild: true });
    assert.ok(rebuild.result.buildJobId);
    f.store.remove('job', rebuild.result.buildJobId);
    f.release.version = '35.0.0';
    await discover(f);
    assert.equal(
      f.store.all('job').filter((j) => j.kind === 'build' && j.status === 'queued').length,
      1,
    );
  });
test('a deterministic failure recorded by the worker does not rebuild on repeated source checks', async (t) => {
  const f = fixture(t);
  f.store.remove('build', f.build.id);
  f.store.remove('publication', f.publication.id);
  f.store.put('subscription', { ...f.store.all('subscription')[0], autoPublish: false });
  let attempts = 0;
  f.worker.runner = async (_root, action) => {
    if (action === 'Discover') return { ...f.release };
    assert.equal(action, 'Build');
    attempts++;
    throw Object.assign(Error('Fixture deterministic incompatibility'), {
      code: 'MSI_SCOPE_MISMATCH',
    });
  };
  await discover(f);
  const build = f.store.all('job').find((j) => j.kind === 'build');
  await f.worker.run(build);
  const failed = f.store.get('job', build.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'MSI_SCOPE_MISMATCH');
  for (let i = 0; i < 3; i++) await discover(f);
  assert.equal(attempts, 1);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'build').length, 1);
  assert.equal(
    f.store.db
      .prepare("SELECT count(*) AS count FROM audit WHERE action='build.skipped.unchanged'")
      .get().count,
    1,
  );
});

for (const change of ['recipe', 'generator'])
  test('automatic build re-evaluates after ' + change + ' changes', async (t) => {
    const f = fixture(t);
    f.store.remove('build', f.build.id);
    f.store.remove('publication', f.publication.id);
    f.store.put('subscription', { ...f.store.all('subscription')[0], autoPublish: false });
    f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'build',
      status: 'failed',
      code: 'MSI_SCOPE_MISMATCH',
      payload: {
        ...runningAppBuildPayload(f.store, f.tenant, f.payload),
        buildKey: buildKey(f.root, runningAppBuildPayload(f.store, f.tenant, f.payload)),
      },
      createdAt: '2026-09-01',
    });
    if (change === 'recipe') f.store.put('recipe', { ...f.recipe, installArgs: '/qn NEW=1' });
    else writeFileSync(join(f.root, 'powershell', 'Factory.Core.ps1'), '# changed generator');
    await discover(f);
    assert.equal(
      f.store.all('job').filter((j) => j.kind === 'build' && j.status === 'queued').length,
      1,
    );
  });
test('only the most recent build and deterministic failure can suppress automation', async (t) => {
  const f = fixture(t),
    key = buildKey(f.root, runningAppBuildPayload(f.store, f.tenant, f.payload));
  f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'build',
    status: 'failed',
    code: 'MSI_SCOPE_MISMATCH',
    payload: { recipeId: f.recipe.id, buildKey: key },
    createdAt: '2026-09-01',
  });
  const newer = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'build',
    status: 'failed',
    code: 'NETWORK_ERROR',
    payload: { recipeId: f.recipe.id, buildKey: key },
    createdAt: '2026-09-02',
  });
  assert.equal(f.worker.skipUnchangedBuild(f.tenant.id, f.recipe.id, key), false);
  f.store.put('job', { ...newer, status: 'succeeded', code: 'MSI_SCOPE_MISMATCH' });
  assert.equal(f.worker.skipUnchangedBuild(f.tenant.id, f.recipe.id, key), false);
});

test('a subscribed recipe with reserved script text fails one build, then waits for an edit', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
  const f = fixture(t);
  f.store.remove('build', f.build.id);
  f.store.remove('publication', f.publication.id);
  f.store.put('subscription', { ...f.store.all('subscription')[0], autoPublish: false });
  // Stored by an earlier release, before the reserved-text rule.
  f.store.put('recipe', { ...f.recipe, installArgs: '/qn ##legacy' });
  let builds = 0;
  f.worker.runner = async (_root, action) => {
    if (action === 'Discover') return { ...f.release };
    builds++;
    return { packageBytes: 1 };
  };
  await discover(f);
  const build = f.store.all('job').find((j) => j.kind === 'build');
  await f.worker.run(build);
  assert.equal(f.store.get('job', build.id).code, 'RECIPE_TEMPLATE_TEXT');
  for (let i = 0; i < 3; i++) await discover(f);
  assert.equal(builds, 0);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'build').length, 1);
  f.store.put('recipe', { ...f.store.get('recipe', f.recipe.id, f.tenant.id), installArgs: '/qn' });
  await discover(f);
  assert.equal(
    f.store.all('job').filter((j) => j.kind === 'build' && j.status === 'queued').length,
    1,
  );
});

test('a build snapshot with reserved script text is never queued for automatic upload', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
  const f = fixture(t);
  const targets = [{ updatesOnly: true, published: null }];
  const legacy = f.store.put('build', {
    ...f.build,
    id: 'legacy-build',
    recipe: { ...f.build.recipe, installArgs: '/qn ##legacy' },
  });
  assert.deepEqual(
    f.worker.queueAutomaticUploads(f.tenant, f.recipe, legacy, targets, 'automatic'),
    [],
  );
  assert.equal(f.store.all('job').filter((j) => j.kind === 'publish').length, 0);
  assert.equal(
    f.worker.queueAutomaticUploads(f.tenant, f.recipe, f.build, targets, 'automatic').length,
    1,
  );
});

test('a release with reserved script text is refused at discovery as a source problem and recovers when the source is corrected', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
  const f = fixture(t);
  f.store.remove('build', f.build.id);
  f.store.remove('publication', f.publication.id);
  f.store.put('subscription', { ...f.store.all('subscription')[0], autoPublish: false });
  let upstream = { ...f.release, installArgs: '/S ##x' },
    builds = 0;
  f.worker.runner = async (_root, action) => {
    if (action === 'Discover') return { ...upstream };
    if (action === 'Build') builds++;
    return { packageBytes: 1 };
  };
  for (let cycle = 0; cycle < 3; cycle++) {
    const job = await discover(f);
    assert.equal(job.code, 'RELEASE_TEMPLATE_TEXT', 'cycle ' + cycle);
    assert.match(job.error, /application source/);
    assert.match(job.error, /installArgs/);
    assert.match(job.error, /No package was generated/);
    assert.doesNotMatch(job.error, /^Recipe needs configuration/);
    assert.doesNotMatch(job.error, /Edit the recipe/);
  }
  const issue = f.store.get('sourceIssue', `${f.tenant.id}:${f.recipe.id}`, f.tenant.id);
  assert.equal(issue.code, 'RELEASE_TEMPLATE_TEXT');
  assert.equal(issue.class, 'upstream-content');
  assert.equal(
    f.store.get('release', `${f.tenant.id}:${f.recipe.id}`, f.tenant.id),
    null,
    'the unusable release is not stored',
  );
  assert.equal(f.store.all('job').filter((j) => j.kind === 'build').length, 0);
  assert.equal(builds, 0);
  // The source corrects its metadata: the next check stores it, builds and clears the issue.
  upstream = { ...f.release, installArgs: '/S' };
  t.mock.timers.tick(2 * 3600 * 1000);
  await discover(f);
  assert.equal(
    f.store.get('release', `${f.tenant.id}:${f.recipe.id}`, f.tenant.id).installArgs,
    '/S',
  );
  assert.equal(f.store.get('sourceIssue', `${f.tenant.id}:${f.recipe.id}`, f.tenant.id), null);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'build').length, 1);
});

test('a build failed for reserved source text is not repeated until the release changes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
  const f = fixture(t);
  const bad = { ...f.release, installArgs: '/S ##x' };
  const payload = runningAppBuildPayload(f.store, f.tenant, { ...f.payload, release: bad });
  const key = buildKey(f.root, payload);
  f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'build',
    status: 'failed',
    code: 'RELEASE_TEMPLATE_TEXT',
    payload: { ...payload, buildKey: key },
    createdAt: '2026-11-01T11:00:00Z',
  });
  assert.equal(f.worker.skipUnchangedBuild(f.tenant.id, f.recipe.id, key), true);
  const changed = buildKey(
    f.root,
    runningAppBuildPayload(f.store, f.tenant, {
      ...f.payload,
      release: { ...bad, installArgs: '/S' },
    }),
  );
  assert.notEqual(changed, key);
  assert.equal(f.worker.skipUnchangedBuild(f.tenant.id, f.recipe.id, changed), false);
});

test('a build snapshot with reserved source text is never queued for automatic upload', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
  const f = fixture(t);
  const targets = [{ updatesOnly: true, published: null }];
  const legacy = f.store.put('build', {
    ...f.build,
    id: 'legacy-release-build',
    release: { ...f.build.release, installerType: 'inno##' },
  });
  assert.deepEqual(
    f.worker.queueAutomaticUploads(f.tenant, f.recipe, legacy, targets, 'automatic'),
    [],
  );
  assert.equal(f.store.all('job').filter((j) => j.kind === 'publish').length, 0);
});

test('a release with ## only in a product code, a display name or a release-level archive path is discovered and builds', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
  const f = fixture(t);
  f.store.remove('build', f.build.id);
  f.store.remove('publication', f.publication.id);
  f.store.put('subscription', { ...f.store.all('subscription')[0], autoPublish: false });
  // These reach generated scripts only as encoded JSON, or not at all.
  const upstream = {
    ...f.release,
    productCode: '{##}',
    archiveInstaller: 'setup##.exe',
    appsAndFeaturesEntries: [{ DisplayName: 'App ##', Publisher: '## Ltd', ProductCode: '{##}' }],
  };
  const built = [];
  f.worker.runner = async (_root, action, input) => {
    if (action === 'Discover') return { ...upstream };
    if (action === 'Build') built.push(input.release);
    return { packageBytes: 1 };
  };
  const job = await discover(f);
  assert.equal(job.status, 'succeeded');
  assert.equal(f.store.get('sourceIssue', `${f.tenant.id}:${f.recipe.id}`, f.tenant.id), null);
  const stored = f.store.get('release', `${f.tenant.id}:${f.recipe.id}`, f.tenant.id);
  assert.equal(stored.productCode, '{##}');
  const build = f.store.all('job').find((j) => j.kind === 'build' && j.status === 'queued');
  assert.ok(build, 'the build is queued');
  await f.worker.run(build);
  assert.equal(f.store.get('job', build.id).status, 'succeeded');
  assert.equal(built.length, 1);
  assert.equal(built[0].productCode, '{##}');
});

test('duplicate details always fit the 2 KB error-details limit', async () => {
  const { duplicateDetails } = await import('../server/worker.js');
  const { boundedErrorDetails } = await import('../server/error-details.js');
  // Control characters escape to six bytes each in JSON, the worst case per character.
  const heavy = '\u0001'.repeat(200);
  const details = duplicateDetails(
    'update',
    Array.from({ length: 5 }, (_, i) => ({
      appId: 'app-' + i,
      name: heavy,
      version: heavy,
      line: 'unlinked',
    })),
  );
  assert.ok(details.duplicates.length >= 1);
  assert.ok(Buffer.byteLength(JSON.stringify(details), 'utf8') <= 2048);
  assert.deepEqual(boundedErrorDetails(details), JSON.parse(JSON.stringify(details)));
});

test('cancelled publication cannot start follow-ups after the inventory read', async (t) => {
  const f = fixture(t, { currentRelease: true });
  const job = f.worker.enqueue(
    'publish',
    f.tenant.id,
    { ...f.payload, buildId: f.build.id, automatic: true, updatesOnly: true },
    'automatic',
  );
  let calls = 0;
  f.inventory.publishedRelease = async () => {
    f.store.put('job', { ...f.store.get('job', job.id), status: 'cancelled' });
    return f.store.all('publication')[0];
  };
  f.worker.publicationFollowUps = () => {
    calls++;
    return {};
  };
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'cancelled');
  assert.equal(calls, 0);
});
