import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Catalogue } from '../server/catalogue.js';
import { discoveryKey } from '../server/domain.js';
import { rebuildFacts } from '../server/stale-rebuilds.js';
import { effectiveUpdateHealthSettings } from '../server/update-health-settings.js';
import { staleFixture } from './stale-rebuilds-fixture.js';

test('rebuilding is automatic without a saved setting; a customer override survives an older client', async (t) => {
  const f = await staleFixture(t);
  const current = () => effectiveUpdateHealthSettings(f.store, f.tenant);
  assert.equal(current().staleRebuilds, 'automatic');
  assert.equal(current().source.staleRebuilds, 'platform');
  f.save(f.tenant, { staleRebuilds: 'manual' });
  assert.equal(current().staleRebuilds, 'manual');
  assert.equal(current().source.staleRebuilds, 'customer');
  // An older client does not know the field.
  f.save(f.tenant, { fixWorkflow: 'off' });
  assert.equal(current().staleRebuilds, 'manual');
  f.save(f.tenant, { staleRebuilds: null });
  assert.equal(current().source.staleRebuilds, 'platform');
  f.save(null, { staleRebuilds: 'manual' });
  assert.equal(current().staleRebuilds, 'manual');
  assert.throws(() => f.save(f.tenant, { staleRebuilds: 'publish' }));
});

for (const [name, policy] of Object.entries({
  'updates are uploaded': {},
  'updates are only built': { autoPublish: false },
}))
  test(`a check that finds nothing new rebuilds the package once and uploads nothing: ${name}`, async (t) => {
    const f = await staleFixture(t);
    f.keepUpToDate(policy);
    assert.deepEqual(f.facts(), ['scheduled']);
    assert.equal(f.item(), undefined);
    assert.equal(f.builds().length, 0, 'only the check queues a rebuild');
    const [check] = await f.check();
    const [job] = f.builds();
    assert.equal(check.status, 'succeeded');
    assert.equal(check.result.buildJobId, job.id);
    assert.equal(job.origin, 'automatic');
    assert.equal(job.payload.automatic, undefined);
    assert.equal(f.rows()[0].rebuildJobId, job.id);
    assert.equal(f.notices.length, 0, 'nothing to review before the package is ready');
    await f.run('build');
    assert.deepEqual(f.facts(), ['scheduled'], 'the finished build is compared next');
    assert.equal(f.item(), undefined);
    await f.compare();
    assert.deepEqual(f.facts(), ['ready']);
    assert.equal(f.notices.length, 1);
    const item = f.item();
    assert.equal(item.title, '1 rebuilt package is ready for review');
    assert.equal(item.action.label, 'Review and publish');
    assert.equal(item.action.dialog, 'publish-rebuilt');
    for (let index = 0; index < 3; index++) await f.check();
    assert.equal(f.builds().length, 1);
    assert.deepEqual(f.uploads(), []);
    assert.deepEqual(f.graph.writes, []);
    assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
  });

test('the job is the one that "Queue stale rebuilds" queues', async (t) => {
  const f = await staleFixture(t);
  await f.check();
  const [job] = f.builds();
  f.store.put('job', { ...job, status: 'cancelled' });
  const { revision } = f.service.rebuildPreview(f.tenant, f.recipe.id, {
    version: f.release.version,
  });
  const queued = f.model.queueStaleRebuilds(
    f.tenant,
    { rows: [{ publicationId: f.publication.id, revision }] },
    'operator',
    f.service,
  );
  const manual = f.store.get('job', queued.results[0].jobId);
  assert.deepEqual(job.payload, { ...manual.payload, staleRebuild: true });
  assert.equal(manual.origin, 'operator');
});

test('a check that finds a newer version builds only that version', async (t) => {
  const f = await staleFixture(t);
  f.worker.runner = async (root, action, input) =>
    action === 'Discover' ? { ...f.found, version: '2.0.0' } : f.runner(root, action, input);
  await f.check();
  assert.deepEqual(
    f.builds().map((job) => [job.payload.release.version, job.payload.automatic]),
    [['2.0.0', true]],
  );
  await f.build();
  assert.deepEqual(f.facts(), ['manual'], 'the update delivers this application');
  await f.check();
  assert.equal(f.builds().length, 1);
});

test('a missing publication of the same version is uploaded as without the rebuild', async () => {
  for (const early of [false, true]) {
    const seen = [];
    for (const staleRebuilds of ['manual', 'automatic']) {
      const f = await staleFixture();
      try {
        f.save(f.tenant, { staleRebuilds });
        if (early) {
          await f.check();
          await f.build();
          assert.equal(f.builds().length, staleRebuilds === 'automatic' ? 1 : 0);
        }
        f.keepUpToDate({ updatePurpose: 'install' });
        const checks = await f.check();
        await f.build();
        checks.push(...(await f.check()));
        for (const { status, error } of checks) assert.equal(status, 'succeeded', error);
        assert.equal(f.builds().length, 1);
        seen.push(f.uploads().map(({ payload }) => [payload.updatesOnly, payload.automatic]));
      } finally {
        f.store.close();
      }
    }
    assert.deepEqual(seen[0], [[false, true]]);
    assert.deepEqual(seen[1], seen[0]);
  }
});

test('a package that was tried is left to a person, with a link to the failed build', async (t) => {
  const f = await staleFixture(t);
  f.worker.runner = async (root, action, input) => {
    if (action === 'Build') throw Error('The installer returned 1603.');
    return f.runner(root, action, input);
  };
  await f.check();
  await f.build();
  const [job] = f.builds();
  assert.equal(job.status, 'failed');
  const [row] = f.rows();
  assert.equal(row.rebuild, 'manual');
  assert.equal(row.rebuildJobId, job.id);
  assert.equal(f.item().action.label, 'Queue rebuilds');
  for (const status of ['failed', 'cancelled', 'interrupted', 'succeeded']) {
    f.store.put('job', { ...job, status });
    await f.check();
    assert.equal(f.builds().length, 1, status);
    const failed = ['failed', 'interrupted'].includes(status);
    assert.deepEqual(
      [f.rows()[0].rebuild, f.rows()[0].rebuildJobId],
      ['manual', failed ? job.id : undefined],
      status,
    );
  }
  // Other inputs are another package.
  f.store.put('tenant', {
    ...f.tenant,
    settings: { ...f.tenant.settings, companyName: 'New branding' },
  });
  await f.compare();
  assert.deepEqual(f.facts(), ['scheduled']);
  await f.check();
  assert.equal(f.builds().length, 2);
});

const subscription = (patch) => (f) => f.keepUpToDate(patch);
const otherBuild = (status) => (f) =>
  f.store.put('job', {
    id: 'other-build',
    tenantId: f.tenant.id,
    kind: 'build',
    status,
    origin: 'operator',
    createdAt: new Date(f.now()).toISOString(),
    payload: { recipeId: f.recipe.id, buildKey: 'other', release: { version: '1.0.0' } },
  });
for (const [name, [prepare, fact]] of Object.entries({
  'the setting is manual': [(f) => f.save(f.tenant, { staleRebuilds: 'manual' }), 'manual'],
  'the platform setting is manual': [(f) => f.save(null, { staleRebuilds: 'manual' }), 'manual'],
  'content refresh is off': [(f) => f.save(f.tenant, { contentRefresh: 'off' }), undefined],
  'updates are paused': [subscription({ paused: true }), 'manual'],
  'updates are off': [subscription({ enabled: false }), 'manual'],
  'updates are only checked': [subscription({ autoBuild: false, autoPublish: false }), 'manual'],
  'the application was never kept up to date': [
    (f) => f.store.remove('subscription', f.tenant.id + ':' + f.recipe.id),
    'manual',
  ],
  'a repair is active': [
    (f) =>
      f.store.put('updateHealthFix', {
        id: 'repair',
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        recipeId: f.recipe.id,
        status: 'proposed',
      }),
    'manual',
  ],
  'a build is running': [otherBuild('running'), 'scheduled'],
  'a build is queued': [otherBuild('queued'), 'scheduled'],
  'the source has an open issue': [
    (f) =>
      f.store.put('sourceIssue', {
        id: f.release.id,
        tenantId: f.tenant.id,
        recipeId: f.recipe.id,
        code: 'INSTALLER_VERSION_MISMATCH',
      }),
    'scheduled',
  ],
  'a deployment holds the application': [
    (f) => (f.worker.deliveryHold = () => /** @type {any} */ ({ id: 'flow' })),
    'scheduled',
  ],
  'the source went back to this version': [
    async (f) => {
      f.store.put('publication', { ...f.publication, id: 'newer', version: '1.3.0' });
      await f.compare();
    },
    'manual',
  ],
}))
  test(`nothing is rebuilt while ${name}`, async (t) => {
    const f = await staleFixture(t);
    await prepare(f);
    const row = f.rows().find((item) => item.publicationId === f.publication.id);
    assert.equal(row.rebuild, fact);
    const count = f.builds().length;
    await f.check();
    await f.check();
    assert.equal(f.builds().filter((job) => !job.payload.automatic).length, count);
    assert.deepEqual(f.uploads(), []);
  });

test('an ordinary check that a person starts does not rebuild', async (t) => {
  const f = await staleFixture(t);
  f.worker.queueDiscovery(f.tenant.id, f.recipe.id, {}, 'operator');
  await f.run('discover');
  assert.equal(f.builds().length, 0);
});

test('a finished platform update does not stop later checks', async (t) => {
  for (const phase of ['preparing', 'completed', 'failed']) {
    const f = await staleFixture(t);
    f.store.put('platformUpdate', { id: 'current', phase, version: '0.0.1' });
    await f.check();
    assert.equal(f.builds().length, 1, phase);
  }
});

test('a WinGet MSI release that was stored without its properties is built once', async (t) => {
  const f = await staleFixture(t);
  const recipe = f.store.put('recipe', {
    ...f.recipe,
    source: 'winget',
    wingetId: 'Fixture.Product',
    installArgsMode: 'source',
  });
  const release = f.store.put('release', {
    ...f.release,
    source: 'winget',
    sha256: 'A'.repeat(64),
    discoveryKey: discoveryKey(recipe),
  });
  f.store.put('build', { ...f.old, recipe, release, installerSha256: release.sha256 });
  const catalogue = new Catalogue(
    f.worker.root,
    seedWinget(f.data, f.now, recipe.wingetId),
    undefined,
    { now: f.now },
  );
  // The checks advance days at a time. Keep this simulated index offline.
  catalogue.sync = async () => {};
  // The source index still has the entry from before the properties were recorded.
  catalogue.discover = async () =>
    /** @type {any} */ ({ ...f.found, source: 'winget', sha256: release.sha256 });
  catalogue.cache.set('winget:' + recipe.wingetId, {
    variants: [{ ...release, msiCustomInstallArgs: 'FEATURE=1' }],
  });
  f.worker.catalogue = catalogue;
  f.worker.installerDownloads = /** @type {any} */ ({
    download: async () => ({ cleanup: async () => {}, plan: {} }),
  });
  f.worker.runner = async (...args) => ({
    ...(await f.runner(...args)),
    installerSha256: release.sha256,
    installerBytes: 100,
    installerFacts: { modules: [], type: 'msi' },
  });
  await f.compare();
  for (let index = 0; index < 5; index++) {
    const [check] = await f.check();
    assert.equal(check.status, 'succeeded', check.error);
    await f.build();
  }
  const [job, ...more] = f.builds();
  assert.equal(job.status, 'succeeded', job.error);
  assert.equal(job.payload.release.msiCustomInstallArgs, 'FEATURE=1');
  assert.equal(more.length, 0);
});

test('a source that gives another download address at every check does not cause more builds', async (t) => {
  const f = await staleFixture(t);
  let answer = 0;
  f.worker.runner = /** @type {any} */ (
    async (root, action, input) =>
      action === 'Discover'
        ? Object.freeze({ ...f.found, uri: `https://download.example/app.msi?ticket=${++answer}` })
        : f.runner(root, action, input)
  );
  for (let index = 0; index < 4; index++) {
    const [check] = await f.check();
    assert.equal(check.status, 'succeeded', check.error);
    await f.build();
  }
  assert.equal(answer, 4);
  assert.equal(f.builds().length, 1);
  // A real change of the package is still built.
  f.store.put('recipe', { ...f.store.get('recipe', f.recipe.id), installArgs: '/changed' });
  await f.compare();
  await f.check();
  assert.equal(f.builds().length, 2);
});

test('a change of the directory before the job runs is handled as for any scheduled build', async () => {
  const seen = [];
  for (const automatic of [false, true]) {
    const f = await staleFixture();
    try {
      await f.check();
      const [job] = f.builds();
      if (automatic) f.store.put('job', { ...job, payload: { ...job.payload, automatic } });
      f.keepUpToDate({ autoPublish: false });
      f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
      await f.run('build');
      const { status, error } = f.builds()[0];
      seen.push([status, error, f.uploads().length, f.graph.writes.length]);
    } finally {
      f.store.close();
    }
  }
  assert.deepEqual(seen[0], seen[1]);
  assert.deepEqual(seen[0], ['succeeded', undefined, 0, 0]);
});

test('a rebuilt package whose files were removed can be built again by a person', async (t) => {
  const f = await staleFixture(t);
  await f.check();
  await f.build();
  const built = f.store.get('build', f.rows()[0].expectedBuildId);
  f.store.put('build', { ...built, artifactsDeletedAt: new Date(f.now()).toISOString() });
  const [row] = f.rows();
  assert.equal(row.rebuild, 'manual');
  assert.equal(row.expectedBuildId, null);
  assert.equal(f.item().action.label, 'Queue rebuilds');
  await f.check();
  assert.equal(f.builds().length, 1, 'one automatic attempt');
  assert.equal(row.filesRemoved, true);
  const { current, revision } = f.service.rebuildPreview(f.tenant, f.recipe.id, {
    version: row.version,
  });
  assert.equal(current, true, 'removed files do not change the package inputs');
  const { results } = f.model.queueStaleRebuilds(
    f.tenant,
    { rows: [{ publicationId: row.publicationId, revision }] },
    'operator',
    f.service,
  );
  assert.equal(results[0].status, 'queued', results[0].reason);
  await f.build();
  assert.deepEqual(f.facts(), ['ready']);
});

for (const status of ['failed', 'cancelled'])
  test(`a package that was tried before the update of FLYTIMP is not tried again: ${status}`, async (t) => {
    const f = await staleFixture(t);
    const { id, payload } = f.worker.enqueue(
      'build',
      f.tenant.id,
      { recipeId: f.recipe.id, recipe: f.recipe, release: f.release, settings: f.tenant.settings },
      'operator',
    );
    // Earlier releases did not save this key.
    const { requestKey, ...old } = payload;
    f.store.put('job', { ...f.store.get('job', id), payload: old, status });
    assert.deepEqual(f.facts(), ['manual']);
    await f.check();
    assert.equal(f.builds().length, 1);
  });

test('a new job never takes over the key of the job that it repeats', async (t) => {
  const f = await staleFixture(t);
  await f.check();
  const [job] = f.builds();
  f.store.put('job', { ...job, status: 'failed' });
  const recipe = f.store.put('recipe', { ...f.recipe, signerPattern: 'CN=Reviewed publisher' });
  const retry = f.worker.enqueue(
    'build',
    f.tenant.id,
    { ...job.payload, staleRebuild: undefined, recipe, retryOf: job.id },
    'operator',
  );
  assert.notEqual(retry.payload.requestKey, job.payload.requestKey);
  f.store.put('job', { ...retry, status: 'failed' });
  await f.compare();
  await f.check();
  assert.equal(f.builds().length, 2);
});

test('a new installer of the same version is built although the earlier rebuild was ready', async (t) => {
  const f = await staleFixture(t);
  await f.check();
  await f.build();
  assert.deepEqual(f.facts(), ['ready']);
  f.worker.runner = async (root, action, input) =>
    action === 'Discover' ? { ...f.found, sha256: 'A'.repeat(64) } : f.runner(root, action, input);
  const [check] = await f.check();
  assert.equal(f.builds().length, 2);
  assert.equal(check.result.buildJobId, f.builds()[1].id);
});

for (const autoPublish of [true, false])
  test(`nothing is rebuilt while one line has a newer version that is not compared yet: ${autoPublish ? 'uploaded' : 'only built'}`, async (t) => {
    const f = await staleFixture(t);
    f.keepUpToDate({ autoPublish });
    f.store.put('publication', {
      ...f.publication,
      id: 'newer',
      appId: 'newer-app',
      version: '2.0',
      updatesOnly: false,
      assignmentsInheritedAt: new Date(f.now()).toISOString(),
      inheritedAssignmentCount: 1,
    });
    const [check] = await f.check();
    assert.equal(check.status, 'succeeded', check.error);
    assert.deepEqual(f.builds(), []);
  });

test('a check that a person takes over while it runs does not rebuild', async (t) => {
  const f = await staleFixture(t);
  const targets = f.worker.automaticTargets.bind(f.worker);
  f.worker.automaticTargets = async (...args) => {
    f.worker.queueDiscovery(f.tenant.id, f.recipe.id, {}, 'operator');
    return targets(...args);
  };
  const [check] = await f.check();
  assert.deepEqual([check.status, check.payload.scheduled], ['succeeded', false]);
  assert.deepEqual(f.builds(), []);
});

test('a finished rebuild stays scheduled until its own comparison, and only until then', async (t) => {
  for (const expected of [true, false]) {
    const f = await staleFixture(t);
    await f.check();
    await f.run('build');
    // A package with other content than expected does not answer the comparison.
    if (!expected) f.store.remove('build', f.builds()[0].result.buildId);
    const fact = () => f.rows().find((row) => row.recipeId === f.recipe.id).rebuild;
    for (let index = 0; index < 5; index++) f.add('Application ' + index);
    let steps = 0;
    while (fact() === 'scheduled' && steps++ < 4) await f.compare();
    assert.equal(fact(), expected ? 'ready' : 'manual');
    assert.ok(steps <= 3);
  }
});

test('the end of a job is a reason to compare only for a build of the same application', async (t) => {
  const f = await staleFixture(t);
  const second = f.add('Second application');
  await f.compare();
  await f.check();
  await f.compare();
  const compared = () =>
    [f.publication, second.publication].map(
      ({ id }) => f.store.get('contentAssessment', id).checkedAt,
    );
  const before = compared();
  f.wait(1000);
  await f.worker.run(f.builds().find((job) => job.payload.recipeId === f.recipe.id));
  await f.check();
  await f.compare();
  await f.compare();
  const after = compared();
  assert.ok(after[0] > before[0]);
  assert.equal(after[1], before[1]);
});

test('a package that Installation and Update only share is built and counted once', async (t) => {
  const f = await staleFixture(t);
  const app = f.graph.add(f.tenant.id, randomUUID(), f.recipe.name);
  const other = { ...f.publication, id: 'installation', appId: app.id, updatesOnly: false };
  f.store.put('publication', other);
  await f.compare();
  assert.deepEqual(f.facts(), ['scheduled', 'scheduled']);
  await f.check();
  await f.build();
  assert.equal(f.builds().length, 1);
  assert.equal(f.item().title, '1 rebuilt package is ready for review');
  // The later row is current; the ready one still counts.
  f.store.put('publication', { ...other, buildId: f.rows()[0].expectedBuildId });
  await f.compare();
  assert.deepEqual(
    f.rows().map((row) => [row.state, row.rebuild]),
    [
      ['behind', 'ready'],
      ['current', undefined],
    ],
  );
  assert.equal(f.item().title, '1 rebuilt package is ready for review');
});

test('ready packages come first; otherwise the item names only what a person must queue', async (t) => {
  const f = await staleFixture(t);
  const second = f.add('Second application');
  f.store.put('subscription', {
    ...f.store.get('subscription', f.tenant.id + ':' + second.recipe.id),
    paused: true,
  });
  await f.compare();
  assert.deepEqual(f.facts().sort(), ['manual', 'scheduled']);
  assert.match(f.item().detail, /^1 publications across 1 applications/);
  assert.equal(f.item().action.dialog, 'stale-rebuilds');
  await f.check();
  assert.equal(f.builds().length, 1);
  await f.build();
  assert.equal(f.item().title, '1 rebuilt package is ready for review');
});

test('an app of the former architecture is neither rebuilt nor offered for a refresh', async (t) => {
  const f = await staleFixture(t);
  f.store.put('build', { ...f.old, recipe: { ...f.old.recipe, architecture: 'x86' } });
  assert.notEqual(f.recipe.architecture, 'x86');
  await f.compare();
  assert.deepEqual(f.facts(), [undefined]);
  // The page says that the profile needs another app.
  assert.deepEqual(
    [f.item().action.label, f.item().action.dialog, f.item().action.tab],
    ['Review content', undefined, 'content'],
  );
  await f.check();
  // The update path packages the new architecture for an app of its own.
  assert.deepEqual(
    f.builds().map((job) => [job.payload.automatic, job.payload.staleRebuild]),
    [[true, undefined]],
  );
  // Another application comes first, and it alone is counted.
  const second = f.add('Second application');
  f.store.put('subscription', {
    ...f.store.get('subscription', f.tenant.id + ':' + second.recipe.id),
    paused: true,
  });
  await f.compare();
  assert.match(f.item().detail, /^1 publications across 1 applications/);
  assert.equal(f.item().action.dialog, 'stale-rebuilds');
});

test('an application that cannot be rebuilt does not harm its check or another application', async (t) => {
  const f = await staleFixture(t);
  const second = f.add('Second application');
  await f.compare();
  const enqueue = f.worker.enqueue.bind(f.worker);
  f.worker.enqueue = (kind, tenantId, payload, ...rest) => {
    if (kind === 'build' && payload.recipeId === f.recipe.id) throw Error('No room for this job.');
    return enqueue(kind, tenantId, payload, ...rest);
  };
  const checks = await f.check();
  assert.deepEqual(
    checks.map((job) => job.status),
    ['succeeded', 'succeeded'],
  );
  assert.deepEqual(
    f.builds().map((job) => job.payload.recipeId),
    [second.recipe.id],
  );
  assert.ok(
    f.store
      .prepare("SELECT detail FROM audit WHERE action='contentRefresh.rebuild.failed'")
      .all()
      .some((event) => String(event.detail).includes('No room for this job.')),
  );
});

test('the facts need the same number of reads for any number of rows', async (t) => {
  const f = await staleFixture(t);
  for (let index = 0; index < 12; index++) f.add('Application ' + index);
  f.model.assessmentBatchSize = 50;
  await f.compare();
  const rows = f.model.deliveryRows(f.tenant);
  assert.equal(rows.length, 13);
  let reads = 0;
  for (const method of ['prepare', 'all', 'get']) {
    const original = f.store[method].bind(f.store);
    f.store[method] = (...args) => {
      reads++;
      return original(...args);
    };
  }
  rebuildFacts(f.store, f.tenant, rows.slice(0, 1));
  const one = reads;
  reads = 0;
  rebuildFacts(f.store, f.tenant, rows);
  assert.equal(reads, one);
});
