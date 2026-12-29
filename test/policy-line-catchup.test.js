import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Inventory } from '../server/inventory.js';
import { recipeSchema, defaults } from '../server/domain.js';
import { buildKey } from '../server/reuse.js';
import { effectiveSettings } from '../server/profiles.js';
import { runningAppBuildPayload } from '../server/running-app-settings.js';
import { AssignmentInheritance } from '../server/assignment-inheritance.js';
import { Attention } from '../server/attention.js';
import { UpdatePolicies } from '../server/update-policy.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { tempDir } from './temp.js';

const NOW = Date.parse('2026-11-16T12:00:00Z'),
  at = (hours) => new Date(NOW - hours * 3600000).toISOString();

// An application with two deployment lines: the update-only app already has the current release, the
// installation app is still at an old version. The current release has a valid build with the current
// build key, so discovery never queues another build; only the catch-up can bring the installation app up.
function fixture(t, { producedBy = {}, subscription = {} } = {}) {
  const root = tempDir('policy-line-catchup-'),
    now = () => NOW,
    store = new Store(join(root, 'test.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'directory',
    settings: defaults,
  });
  const recipe = store.put('recipe', {
    id: 'profile',
    tenantId: tenant.id,
    ...recipeSchema.parse({
      name: 'Fixture App',
      publisher: 'Fixture Vendor',
      evergreenName: 'FixtureApp',
      architecture: 'x64',
      allowedHosts: ['example.com'],
      signerPattern: '*Fixture Vendor*',
      iconSource: 'installer',
    }),
  });
  const release = {
    version: '3.0.0',
    architecture: 'x64',
    type: 'msi',
    uri: 'https://example.com/app.msi',
    sha256: 'A'.repeat(64),
  };
  const payload = runningAppBuildPayload(store, tenant, {
    recipe,
    release,
    settings: effectiveSettings(tenant, recipe),
  });
  // The build that delivered the current release to the update-only app, under an older package key.
  const previous = store.put('build', {
    id: 'previous-build',
    tenantId: tenant.id,
    recipeId: recipe.id,
    ...payload,
    buildKey: 'previous-package-key',
    createdAt: at(30),
  });
  // A valid build of the current release with the current build key.
  const current = store.put('build', {
    id: 'current-build',
    tenantId: tenant.id,
    recipeId: recipe.id,
    ...payload,
    buildKey: buildKey(root, payload),
    createdAt: at(2),
  });
  store.put('job', {
    id: 'current-build-job',
    tenantId: tenant.id,
    kind: 'build',
    status: 'succeeded',
    payload: { recipeId: recipe.id, ...producedBy },
    result: { buildId: current.id },
    finishedAt: at(2),
  });
  const apps = new Map();
  const line = (id, version, updatesOnly, buildId, hours) => {
    apps.set('app-' + id, {
      id: 'app-' + id,
      '@odata.type': '#microsoft.graph.win32LobApp',
      displayName: recipe.name,
      displayVersion: version,
      publishingState: 'published',
      installExperience: { runAsAccount: 'system' },
      committedContentVersion: '1',
    });
    return store.put('publication', {
      id,
      tenantId: tenant.id,
      recipeId: recipe.id,
      buildId,
      version,
      updatesOnly,
      appId: 'app-' + id,
      configurationStatus: 'completed',
      createdAt: at(hours),
    });
  };
  line('install', '1.0.0', false, previous.id, 200);
  line('update', '3.0.0', true, previous.id, 30);
  store.put('subscription', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'none',
    ...subscription,
  });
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
  const worker = new Worker(
    store,
    graph,
    root,
    root,
    async (_root, action) => {
      if (action === 'Discover') return { ...release };
      throw Error('No packaging or upload during a source check: ' + action);
    },
    { now },
  );
  Object.assign(worker, { inventory: new Inventory(store, graph, deployment), deployment });
  const check = async () => {
    const job = worker.queueDiscovery(tenant.id, recipe.id, {}, 'operator');
    await worker.run(job);
    const done = store.get('job', job.id);
    assert.equal(done.status, 'succeeded', done.error);
    return done;
  };
  const queued = (kind) =>
    store.all('job', tenant.id).filter((j) => j.kind === kind && j.status === 'queued');
  return { store, tenant, recipe, current, apps, check, queued, worker };
}

test('same-version catch-up reports one obsolete copy while discovery queues the other line', async (t) => {
  const { store, tenant, recipe, check, queued, worker } = fixture(t);
  const update = store.get('publication', 'update', tenant.id);
  const source = store.put('publication', {
    ...update,
    id: randomUUID(),
    createdAt: at(60),
    appId: randomUUID(),
  });
  const install = store.put('publication', {
    ...store.get('publication', 'install', tenant.id),
    id: randomUUID(),
  });
  store.put('publication', { ...update, automatic: true });
  const policy = store.all('subscription', tenant.id)[0];
  store.remove('subscription', policy.id);
  store.put('subscription', {
    ...policy,
    assignmentMode: 'inherit',
    inheritancePolicyId: randomUUID(),
    id: tenant.id + ':' + recipe.id,
    inheritanceDirectoryId: tenant.directoryId,
    inheritFromPublicationId: source.id,
    inheritanceSources: { update: source.id, install: install.id },
  });
  worker.assignmentInheritance = new AssignmentInheritance(store, worker, { now: store.now });
  await check();
  await check();
  assert.equal(queued('assign').length, 0);
  assert.deepEqual(
    queued('publish').map((job) => job.payload.updatesOnly),
    [false],
  );
  assert.equal(store.all('sourceIssue', tenant.id).length, 0);
  const items = new Attention(store).forTenant(tenant.id);
  const blocked = items.filter((item) => item.id.startsWith('inheritance-version:'));
  assert.equal(blocked.length, 0);
  const [signal] = store.all('deliveryVersionSignal', tenant.id);
  assert.equal(signal.reason, 'obsolete-copy');
  assert.equal(signal.version, '3.0.0');
  assert.equal(signal.sourceVersion, '3.0.0');
  assert.equal(signal.updatesOnly, true);
});

test('a catch-up error on one deployment line does not fail the source check', async (t) => {
  const f = fixture(t);
  f.worker.assignmentInheritance = {
    purposes: () => [true, false],
    catchUp: () => {
      throw Error('The assignment source has changed');
    },
  };
  const done = await f.check();
  assert.deepEqual(
    done.result.publishJobIds,
    f.queued('publish').map((job) => job.id),
  );
  assert.deepEqual(
    f.queued('publish').map((job) => job.payload.updatesOnly),
    [false],
  );
});

test('an operator-rebuilt current build is uploaded to the covered line that lacks it, once', async (t) => {
  // An operator rebuild and a content-refresh build both have no automatic provenance.
  for (const producedBy of [{}, { forceBuild: true }]) {
    const f = fixture(t, { producedBy });
    const done = await f.check();
    const uploads = f.queued('publish');
    assert.deepEqual(
      uploads.map((j) => [j.payload.buildId, j.payload.updatesOnly, j.payload.automatic]),
      [[f.current.id, false, true]],
      'only the installation app, which is behind, receives the current release',
    );
    assert.deepEqual(done.result.publishJobIds, [uploads[0].id]);
    assert.equal(f.queued('build').length, 0, 'the valid build is reused, not rebuilt');
    await f.check();
    assert.equal(f.queued('publish').length, 1, 'a second check queues no second upload');
  }
});

test('an automatic build of the current release is still uploaded to the line that lacks it', async (t) => {
  const f = fixture(t, { producedBy: { automatic: true } });
  await f.check();
  assert.deepEqual(
    f.queued('publish').map((j) => [j.payload.buildId, j.payload.updatesOnly]),
    [[f.current.id, false]],
  );
});

test('a line that already has the current release gets no upload', async (t) => {
  const f = fixture(t);
  f.apps.get('app-install').displayVersion = '3.0.0';
  f.store.put('publication', { ...f.store.get('publication', 'install'), version: '3.0.0' });
  const done = await f.check();
  assert.equal(done.result.alreadyUpToDate, true);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'publish').length, 0);
});

test('guided and campaign builds can supply the other line once their workflow ends', async (t) => {
  for (const producedBy of [{ guidedId: 'guided-plan' }, { campaignId: 'campaign' }]) {
    const f = fixture(t, { producedBy });
    await f.check();
    assert.deepEqual(
      f.queued('publish').map((job) => [job.payload.buildId, job.payload.updatesOnly]),
      [[f.current.id, false]],
      JSON.stringify(producedBy),
    );
  }
});

test('a paused, upload-off or single-line policy uploads nothing to an uncovered line', async (t) => {
  for (const subscription of [
    { paused: true },
    { autoPublish: false },
    // A pinned choice covers only the update-only app; the installation app is not this policy's line.
    { updatePurpose: 'update' },
  ]) {
    const f = fixture(t, { subscription });
    await f.check();
    assert.equal(f.queued('publish').length, 0, JSON.stringify(subscription));
  }
});

// The same catch-up under Keep up to date with a reviewed source for each line: the purposes come from the
// real assignment inheritance, and the upload is prepared against the installation line's own source.
test('under Keep up to date, an operator rebuild reaches the installation line with its reviewed source', async (t) => {
  const f = await packageRevisionFixture({ now: () => NOW });
  t.after(() => f.store.close());
  const inheritance = new AssignmentInheritance(f.store, f.worker);
  f.worker.assignmentInheritance = inheritance;
  f.worker.inventory = new Inventory(f.store, f.graph, f.worker.deployment);
  const policies = new UpdatePolicies(f.store, {
    worker: f.worker,
    assignmentInheritance: inheritance,
  });
  const sub = () => f.store.get('subscription', `${f.tenant.id}:${f.recipe.id}`);
  const assigned = (app) =>
    f.graph.assignments.set(f.tenant.id + ':' + app.id, [
      {
        id: randomUUID(),
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' },
        settings: null,
      },
    ]);
  // The update-only app already has the current release; the installation app is an older version.
  const installApp = f.graph.add(f.tenant.id);
  Object.assign(installApp, { committedContentVersion: '1', displayVersion: '1.2.2' });
  assigned(installApp);
  const install = f.store.put('publication', {
    ...f.publication,
    id: randomUUID(),
    appId: installApp.id,
    version: '1.2.2',
    updatesOnly: false,
  });
  const review = await inheritance.snapshots(f.tenant, f.recipe.id);
  await policies.save(
    f.tenant,
    f.recipe.id,
    {
      expectedUpdatedAt: null,
      mode: 'current',
      deploymentScope: 'all',
      sourcesRevision: review.revision,
    },
    'operator',
  );
  assert.deepEqual(sub().inheritanceSources, { install: install.id, update: f.publication.id });
  // The current build came from an operator rebuild, not from an automatic build job.
  f.store.put('job', {
    id: 'operator-rebuild',
    tenantId: f.tenant.id,
    kind: 'build',
    status: 'succeeded',
    payload: { recipeId: f.recipe.id },
    result: { buildId: f.build.id },
    finishedAt: at(1),
  });
  const check = f.worker.queueDiscovery(f.tenant.id, f.recipe.id, {}, 'operator');
  await f.worker.run(check);
  const done = f.store.get('job', check.id);
  assert.equal(done.status, 'succeeded', done.error);
  const uploads = f.store
    .all('job', f.tenant.id)
    .filter((j) => j.kind === 'publish' && j.status === 'queued');
  assert.deepEqual(
    uploads.map((j) => [j.payload.buildId, j.payload.updatesOnly]),
    [[f.build.id, false]],
    'one upload of the rebuilt package, to the installation line only',
  );
  const prepared = await inheritance.prepare(uploads[0], f.tenant);
  assert.equal(prepared.payload.inheritance.line, 'install');
  assert.equal(prepared.payload.inheritance.sourcePublicationId, install.id);
  assert.equal(prepared.payload.updatesOnly, false);
});
