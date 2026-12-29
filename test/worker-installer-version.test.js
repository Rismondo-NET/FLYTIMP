import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Attention } from '../server/attention.js';
import { recipeSchema, defaults, discoveryKey } from '../server/domain.js';
import { tempDir } from './temp.js';
import { inspectInstallerVersion } from '../server/installer-version.js';
import { healSourceFailures, recordSourceIssue } from '../server/source-issues.js';

const seed = JSON.parse(readFileSync(new URL('../catalog/recipes.json', import.meta.url)))[0];
const at = Date.parse('2026-10-23T12:00:00Z');
const mismatchMessage =
  'The source lists version 1.142.0, but its installer reports 1.141.2 (file name setup-1.141.2.exe). FLYTIMP did not publish it. This clears when the source lists a matching installer.';

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: at });
  let time = at;
  const now = () => time;
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const dir = tempDir('worker-installer-version-');
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'fixture-directory',
    settings: defaults,
  });
  const recipe = store.put('recipe', {
    ...recipeSchema.parse({
      ...seed,
      installArgs: '/S',
      uninstallFile: '%ProgramFiles%\\Fixture\\uninstall.exe',
      uninstallArgs: '/S',
    }),
    id: 'profile',
    tenantId: tenant.id,
  });
  let release = {
    source: 'evergreen',
    version: '1.142.0',
    type: 'exe',
    architecture: 'x64',
    uri: 'https://example.invalid/setup-1.141.2.exe',
    sha256: 'A'.repeat(64),
  };
  let verdict = 'mismatch';
  const inspections = [];
  const worker = new Worker(
    store,
    {},
    resolve('.'),
    dir,
    async (_root, action, input) => {
      assert.equal(action, 'Build');
      const sourcePath = join(input.outputRoot, 'Source');
      mkdirSync(join(sourcePath, 'Files'), { recursive: true });
      writeFileSync(join(sourcePath, 'Files', 'Installer.exe'), 'generated fixture');
      return { sourcePath, packagePath: join(input.outputRoot, 'package.intunewin') };
    },
    {
      now,
      random: () => 0,
      installerVersionInspector: async (_root, build) => {
        inspections.push(build.id);
        return {
          declared: build.release.version,
          embedded:
            verdict === 'unavailable'
              ? {}
              : {
                  FileVersion: verdict === 'mismatch' ? '1.141.2' : build.release.version,
                  ProductVersion: verdict === 'mismatch' ? '1.141.2' : build.release.version,
                },
          fileName: new URL(build.release.uri).pathname.split('/').at(-1),
          verdict,
          checkedAt: new Date(now()).toISOString(),
        };
      },
    },
  );
  worker.catalogue = { discover: async () => structuredClone(release) };
  worker.automaticTargets = async () => [{ updatesOnly: true }];
  store.put('subscription', {
    id: 'customer:profile',
    tenantId: tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
  });
  const saveRelease = () =>
    store.put('release', {
      ...release,
      id: 'customer:profile',
      tenantId: tenant.id,
      recipeId: recipe.id,
      discoveryKey: discoveryKey(recipe),
      checkedAt: new Date(now()).toISOString(),
    });
  saveRelease();
  const build = async (automatic = true) => {
    const job = worker.enqueue(
      'build',
      tenant.id,
      {
        recipeId: recipe.id,
        recipe,
        release,
        settings: defaults,
        automatic,
      },
      'operator',
    );
    await worker.run(job);
    return store.get('job', job.id);
  };
  return {
    store,
    worker,
    tenant,
    recipe,
    inspections,
    build,
    now,
    setVerdict(v) {
      verdict = v;
    },
    advance() {
      time += 1000;
      t.mock.timers.tick(1000);
    },
    correct() {
      release = {
        ...release,
        uri: 'https://example.invalid/setup-1.142.0.exe',
        sha256: 'B'.repeat(64),
      };
      verdict = 'ok';
      time += 1000;
      t.mock.timers.tick(1000);
      saveRelease();
    },
  };
}

test('contradictory installer fails the build, raises one immediate source issue and queues no upload', async (t) => {
  const f = fixture(t);
  const job = await f.build();
  assert.equal(job.status, 'failed', job.error);
  assert.equal(job.code, 'INSTALLER_VERSION_MISMATCH');
  assert.equal(job.error, mismatchMessage);
  assert.equal(f.store.get('build', job.id).installerVersionEvidence.verdict, 'mismatch');
  const issue = f.store.get('sourceIssue', 'customer:profile');
  assert.equal(issue.class, 'upstream-content');
  assert.equal(issue.message, mismatchMessage);
  assert.equal(job.sourceIssueId, issue.id);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'publish').length, 0);
  assert.equal(
    new Attention(f.store, { now: f.now })
      .forTenant('customer')
      .filter((i) => i.kind === 'source-issue').length,
    1,
  );
});

test('a metadata success preserves a mismatch and unchanged source never queues another automatic build', async (t) => {
  const f = fixture(t);
  await f.build();
  f.advance();
  const discover = f.worker.queueDiscovery('customer', 'profile', { scheduled: true }, 'automatic');
  await f.worker.run(discover);
  assert.ok(f.store.get('sourceIssue', 'customer:profile'));
  assert.equal(f.store.all('job').filter((j) => j.kind === 'build').length, 1);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'publish').length, 0);
});

test('scheduled discovery succeeds for a published build backfilled as mismatch and corrected content recovers', async (t) => {
  const f = fixture(t);
  f.setVerdict('ok');
  const builtJob = await f.build();
  assert.equal(builtJob.status, 'succeeded', builtJob.error);
  const built = f.store.get('build', builtJob.result.buildId);
  f.store.put('build', { ...built, installerVersionEvidence: undefined });
  for (const job of f.store.all('job').filter((j) => j.kind === 'publish'))
    f.store.remove('job', job.id);
  const published = f.store.put('publication', {
    id: 'pre-gate-publication',
    tenantId: 'customer',
    recipeId: 'profile',
    buildId: built.id,
    appId: 'assigned-app',
    version: '1.142.0',
    updatesOnly: true,
  });
  f.worker.automaticTargets = async () => [{ updatesOnly: true, published }];
  f.worker.assignmentInheritance = {
    purposes: () => [true],
    queueCompanionRefresh: async () => undefined,
    catchUp: () => assert.fail('must not assign mismatched content'),
    catchUpHandover: () => assert.fail('must not hand over mismatched content'),
  };
  f.setVerdict('mismatch');
  await f.worker.installerVersionGate.backfill();
  const issue = f.store.get('sourceIssue', 'customer:profile');
  assert.equal(issue.code, 'INSTALLER_VERSION_MISMATCH');
  for (let cycle = 0; cycle < 3; cycle++) {
    f.advance();
    const job = f.worker.queueDiscovery('customer', 'profile', { scheduled: true }, 'automatic');
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'succeeded');
    assert.equal(f.store.get('job', job.id).result.alreadyUpToDate, undefined);
    assert.deepEqual(f.store.get('sourceIssue', 'customer:profile'), issue);
    assert.equal(
      f.store.all('job').filter((j) => ['publish', 'assign'].includes(j.kind)).length,
      0,
    );
    assert.equal(f.store.all('job').filter((j) => j.kind === 'build').length, 1);
  }
  f.correct();
  const discovery = f.worker.queueDiscovery(
    'customer',
    'profile',
    { scheduled: true },
    'automatic',
  );
  await f.worker.run(discovery);
  assert.equal(f.store.get('job', discovery.id).status, 'succeeded');
  const queued = f.store.all('job').find((j) => j.kind === 'build' && j.status === 'queued');
  assert.ok(queued);
  await f.worker.run(queued);
  assert.equal(f.store.get('job', queued.id).status, 'succeeded');
  assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
  assert.deepEqual(f.store.get('publication', published.id), published);
  assert.equal(f.store.all('job').filter((j) => ['publish', 'assign'].includes(j.kind)).length, 0);
});

for (const verdict of ['ok', 'suspect', 'unavailable'])
  test(`a corrected current build with ${verdict} evidence clears only its own customer's mismatch`, async (t) => {
    const f = fixture(t);
    const failed = await f.build();
    const foreign = f.store.put('sourceIssue', {
      ...f.store.get('sourceIssue', 'customer:profile'),
      id: 'other:profile',
      tenantId: 'other',
    });
    f.correct();
    f.setVerdict(verdict);
    const passed = await f.build();
    assert.equal(passed.status, 'succeeded', passed.error);
    assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
    assert.deepEqual(f.store.get('sourceIssue', foreign.id), foreign);
    assert.equal(f.store.get('job', failed.id).status, 'recovered');
    assert.equal(f.store.all('job').filter((j) => j.kind === 'publish').length, 1);
    assert.throws(
      () =>
        f.worker.enqueue(
          'publish',
          'customer',
          { recipeId: 'profile', buildId: failed.id },
          'operator',
        ),
      { code: 'INSTALLER_VERSION_MISMATCH' },
    );
  });

test('backfill is bounded, durable and leaves existing publications and assignments intact', async (t) => {
  const f = fixture(t);
  f.worker.controlTick = async () => {};
  f.worker.schedule = () => {};
  for (const id of ['old-a', 'old-b'])
    f.store.put('build', {
      id,
      tenantId: 'customer',
      recipeId: 'profile',
      recipe: f.recipe,
      release: f.store.get('release', 'customer:profile'),
      createdAt: new Date(at - 1000).toISOString(),
    });
  const publication = f.store.put('publication', {
    id: 'published',
    tenantId: 'customer',
    recipeId: 'profile',
    buildId: 'old-a',
    appId: 'existing-app',
    reviewed: true,
  });
  await f.worker.tick();
  assert.equal(f.inspections.length, 1);
  assert.equal(f.store.all('build').filter((b) => b.installerVersionEvidence).length, 1);
  assert.equal(f.store.get('sourceIssue', 'customer:profile').code, 'INSTALLER_VERSION_MISMATCH');
  assert.deepEqual(f.store.get('publication', publication.id), publication);
  await f.worker.tick();
  assert.equal(f.inspections.length, 2);
  const writes = f.store.revision;
  await f.worker.tick();
  assert.equal(f.inspections.length, 2);
  assert.equal(f.store.revision, writes);
});

for (const stage of ['inspect', 'check', 'settle', 'recover'])
  test(`backfill ${stage} exceptions record unavailable and let jobs and later builds proceed`, async (t) => {
    const f = fixture(t);
    f.setVerdict('ok');
    f.worker.controlTick = async () => {};
    f.worker.schedule = () => {};
    const sub = f.store.get('subscription', 'customer:profile');
    f.store.put('subscription', { ...sub, autoBuild: false });
    for (const id of ['bad', 'good'])
      f.store.put('build', {
        id,
        tenantId: 'customer',
        recipeId: 'profile',
        recipe: f.recipe,
        release: f.store.get('release', 'customer:profile'),
        createdAt: new Date(at - 1000).toISOString(),
      });
    const gate = f.worker.installerVersionGate;
    const original = gate[stage].bind(gate);
    gate[stage] = (...args) => {
      const build = args[stage === 'inspect' ? 1 : 0];
      if (build.id === 'bad') {
        if (stage === 'settle')
          f.store.put('sourceIssue', {
            id: 'customer:profile',
            tenantId: 'customer',
            code: 'partial',
          });
        throw Error(`fixture ${stage} failure`);
      }
      return original(...args);
    };
    const discovery = f.worker.queueDiscovery(
      'customer',
      'profile',
      { scheduled: true },
      'automatic',
    );
    await f.worker.tick();
    assert.equal(f.store.get('job', discovery.id).status, 'succeeded');
    assert.equal(f.store.get('build', 'bad').installerVersionEvidence.verdict, 'unavailable');
    assert.equal(f.store.get('build', 'good').installerVersionEvidence, undefined);
    assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
    await f.worker.tick();
    assert.equal(f.store.get('build', 'good').installerVersionEvidence.verdict, 'ok');
    await f.worker.tick();
    assert.equal(f.store.get('build', 'bad').installerVersionEvidence.verdict, 'unavailable');
  });

test('completed backfill does not rescan builds until a build write invalidates it', async (t) => {
  const f = fixture(t);
  f.setVerdict('ok');
  f.worker.controlTick = async () => {};
  f.worker.schedule = () => {};
  const seedBuild = (id) =>
    f.store.put('build', {
      id,
      tenantId: 'customer',
      recipeId: 'profile',
      recipe: f.recipe,
      release: f.store.get('release', 'customer:profile'),
      createdAt: new Date(at - 1000).toISOString(),
    });
  const first = seedBuild('first');
  const all = f.store.all.bind(f.store);
  let scans = 0;
  t.mock.method(f.store, 'all', (kind, tenant) => {
    if (kind === 'build') scans++;
    return all(kind, tenant);
  });
  await f.worker.tick();
  await f.worker.tick();
  const completeScans = scans;
  assert.ok(completeScans > 0);
  for (let tick = 0; tick < 4; tick++) await f.worker.tick();
  assert.equal(scans, completeScans);
  assert.deepEqual(f.inspections, ['first']);
  seedBuild('added');
  await f.worker.tick();
  assert.equal(f.store.get('build', 'added').installerVersionEvidence.verdict, 'ok');
  f.store.put('build', first); // A write that drops evidence also invalidates completion.
  await f.worker.tick();
  assert.deepEqual(f.inspections, ['first', 'added', 'first']);
});

test('failed settlement still reconciles an existing issue using current unavailable evidence', async (t) => {
  const f = fixture(t);
  const failed = await f.build(false);
  f.correct();
  f.store.put('build', {
    id: 'corrected-unchecked',
    tenantId: 'customer',
    recipeId: 'profile',
    recipe: f.recipe,
    release: f.store.get('release', 'customer:profile'),
    createdAt: new Date(at - 1000).toISOString(),
  });
  f.worker.installerVersionGate.settle = () => {
    throw Error('fixture settlement failure');
  };
  await f.worker.installerVersionGate.backfill();
  assert.equal(
    f.store.get('build', 'corrected-unchecked').installerVersionEvidence.verdict,
    'unavailable',
  );
  assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
  assert.equal(f.store.get('job', failed.id).status, 'recovered');
  const inspections = f.inspections.length;
  await f.worker.installerVersionGate.backfill();
  assert.equal(f.inspections.length, inspections);
});

for (const order of [
  ['old', 'current'],
  ['current', 'old'],
])
  for (const verdict of ['ok', 'suspect', 'unavailable'])
    test(`superseded mismatch and current ${verdict} backfill leave no issue in ${order.join('/')} order`, async (t) => {
      const f = fixture(t);
      f.worker.controlTick = async () => {};
      f.worker.schedule = () => {};
      const release = f.store.get('release', 'customer:profile');
      for (const id of order)
        f.store.put('build', {
          id,
          tenantId: 'customer',
          recipeId: 'profile',
          recipe: f.recipe,
          release: id === 'current' ? release : { ...release, version: '1.141.0' },
          createdAt: new Date(at - (id === 'old' ? 2000 : 1000)).toISOString(),
        });
      f.worker.installerVersionGate.inspect = async (_root, build) => ({
        declared: build.release.version,
        embedded: { ProductVersion: '1.142.0' },
        fileName: 'setup-1.142.0.exe',
        verdict: build.id === 'old' ? 'mismatch' : verdict,
        checkedAt: new Date(f.now()).toISOString(),
      });
      for (let tick = 0; tick < 4; tick++) {
        await f.worker.tick();
        assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
      }
      assert.equal(f.store.get('build', 'old').installerVersionEvidence.verdict, 'mismatch');
      assert.equal(f.store.get('build', 'current').installerVersionEvidence.verdict, verdict);
      assert.throws(
        () =>
          f.worker.enqueue(
            'publish',
            'customer',
            { recipeId: 'profile', buildId: 'old' },
            'operator',
          ),
        { code: 'INSTALLER_VERSION_MISMATCH' },
      );
    });

test('a current passing build clears an issue raised after the build was created', async (t) => {
  const f = fixture(t);
  const failed = await f.build(false);
  f.correct();
  const prior = f.store.put('build', {
    ...f.store.get('build', failed.id),
    id: 'current-before-issue',
    release: f.store.get('release', 'customer:profile'),
    installerVersionEvidence: undefined,
    createdAt: new Date(at - 1000).toISOString(),
  });
  await f.worker.installerVersionGate.backfill();
  assert.equal(f.store.get('build', prior.id).installerVersionEvidence.verdict, 'ok');
  assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
  assert.equal(f.store.get('job', failed.id).status, 'recovered');
});

test('manual and automatic publishing and persisted upload replay refuse the same mismatch', async (t) => {
  const f = fixture(t);
  const job = await f.build();
  const build = f.store.get('build', job.id);
  assert.throws(
    () =>
      f.worker.enqueue(
        'publish',
        'customer',
        { recipeId: 'profile', buildId: build.id },
        'operator',
      ),
    { code: 'INSTALLER_VERSION_MISMATCH', message: mismatchMessage },
  );
  assert.throws(
    () =>
      f.worker.queueAutomaticUploads(
        f.tenant,
        f.recipe,
        build,
        [{ updatesOnly: true }],
        'automatic',
      ),
    { code: 'INSTALLER_VERSION_MISMATCH' },
  );
  const queued = f.store.put('job', {
    id: 'old-queued-publish',
    tenantId: 'customer',
    kind: 'publish',
    status: 'queued',
    payload: { recipeId: 'profile', buildId: build.id },
    createdAt: new Date(at).toISOString(),
    uploadAttempted: false,
  });
  await f.worker.run(queued);
  assert.equal(f.store.get('job', queued.id).code, 'INSTALLER_VERSION_MISMATCH');
  assert.equal(f.store.get('job', queued.id).uploadAttempted, false);
});

test('future rollout promotion stops before any Graph call for a backfilled mismatch', async (t) => {
  const f = fixture(t);
  const job = await f.build();
  f.store.put('publication', {
    id: 'published',
    tenantId: 'customer',
    recipeId: 'profile',
    buildId: job.id,
    appId: 'existing-app',
  });
  f.store.put('rollout', {
    id: 'rollout',
    tenantId: 'customer',
    recipeId: 'profile',
    publicationId: 'published',
    appId: 'existing-app',
    status: 'active',
    createdAt: new Date(at).toISOString(),
    rings: [
      {
        name: 'Pilot',
        groupIds: ['one-device'],
        intent: 'required',
        delayHours: 0,
        requireApproval: false,
        status: 'pending',
      },
    ],
  });
  await f.worker.rings();
  const rollout = f.store.get('rollout', 'rollout');
  assert.equal(rollout.status, 'paused');
  assert.equal(rollout.rings[0].error, mismatchMessage);
  assert.equal(f.store.get('publication', 'published').buildId, job.id);
});

test('corrected scheduled discovery queues a new build and heals after its evidence passes', async (t) => {
  const f = fixture(t);
  const failed = await f.build();
  f.correct();
  const discovery = f.worker.queueDiscovery(
    'customer',
    'profile',
    { scheduled: true },
    'automatic',
  );
  await f.worker.run(discovery);
  assert.ok(f.store.get('sourceIssue', 'customer:profile'), 'metadata alone is insufficient');
  const queued = f.store.all('job').find((j) => j.kind === 'build' && j.status === 'queued');
  assert.ok(queued, 'corrected URL/hash changes the key and permits one new build');
  await f.worker.run(queued);
  assert.equal(f.store.get('job', queued.id).status, 'succeeded');
  assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
  assert.equal(f.store.get('job', failed.id).status, 'recovered');
});

test('missing retained media is recorded unavailable once, including after worker restart', async (t) => {
  const f = fixture(t);
  f.worker.installerVersionGate.inspect = inspectInstallerVersion;
  f.worker.controlTick = async () => {};
  f.worker.schedule = () => {};
  const old = f.store.put('build', {
    id: 'gone',
    tenantId: 'customer',
    recipeId: 'profile',
    recipe: f.recipe,
    release: f.store.get('release', 'customer:profile'),
    sourcePath: join(tempDir('missing-installer-'), 'Source'),
    createdAt: new Date(at - 1000).toISOString(),
  });
  await f.worker.tick();
  const recorded = f.store.get('build', old.id);
  assert.equal(recorded.installerVersionEvidence.verdict, 'unavailable');
  assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
  const restarted = new Worker(f.store, {}, resolve('.'), f.worker.dataDir, undefined, {
    now: f.now,
    installerVersionInspector: async () => {
      throw Error('must not read twice');
    },
  });
  restarted.controlTick = async () => {};
  restarted.schedule = () => {};
  const writes = f.store.revision;
  await restarted.tick();
  assert.equal(f.store.revision, writes);
  assert.deepEqual(f.store.get('build', old.id), recorded);
});

test('an inspector exception fails open and suspect backfill raises no source issue', async (t) => {
  const f = fixture(t);
  f.worker.installerVersionGate.inspect = async () => {
    throw Error('exotic media');
  };
  const passed = await f.build(false);
  assert.equal(passed.status, 'succeeded', passed.error);
  assert.equal(f.store.get('build', passed.id).installerVersionEvidence.verdict, 'unavailable');
  f.worker.installerVersionGate.inspect = async (_root, build) => ({
    declared: build.release.version,
    embedded: { ProductVersion: '1.141.2' },
    fileName: 'setup.exe',
    verdict: 'suspect',
    checkedAt: new Date(f.now()).toISOString(),
  });
  f.store.put('build', {
    id: 'single-signal',
    tenantId: 'customer',
    recipeId: 'profile',
    recipe: f.recipe,
    release: f.store.get('release', 'customer:profile'),
    createdAt: new Date(at - 1000).toISOString(),
  });
  await f.worker.installerVersionGate.backfill();
  assert.equal(f.store.get('build', 'single-signal').installerVersionEvidence.verdict, 'suspect');
  assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
});

test('source outages and the legacy healer cannot erase an installer mismatch', async (t) => {
  const f = fixture(t);
  const failed = await f.build();
  const original = f.store.get('sourceIssue', 'customer:profile');
  f.advance();
  recordSourceIssue(
    f.store,
    'customer',
    'profile',
    { code: 'UPSTREAM_HTTP', httpStatus: 503, message: 'source offline' },
    { exhausted: true },
  );
  await healSourceFailures(f.store, { now: f.now, state: {} });
  assert.deepEqual(f.store.get('sourceIssue', 'customer:profile'), original);
  assert.equal(f.store.get('job', failed.id).status, 'failed');
});

test('old missing media for the same release cannot clear a newly confirmed mismatch', async (t) => {
  const f = fixture(t);
  const failed = await f.build();
  f.advance();
  f.worker.installerVersionGate.inspect = inspectInstallerVersion;
  f.store.put('build', {
    id: 'old-missing',
    tenantId: 'customer',
    recipeId: 'profile',
    recipe: f.recipe,
    release: f.store.get('release', 'customer:profile'),
    createdAt: new Date(at - 1000).toISOString(),
  });
  await f.worker.installerVersionGate.backfill();
  assert.equal(f.store.get('build', 'old-missing').installerVersionEvidence.verdict, 'unavailable');
  assert.equal(f.store.get('sourceIssue', 'customer:profile').code, 'INSTALLER_VERSION_MISMATCH');
  assert.equal(f.store.get('job', failed.id).status, 'failed');
});

test('a prior unavailable build cannot suppress decisive evidence on a newly built current installer', async (t) => {
  const f = fixture(t);
  f.store.put('build', {
    id: 'prior-unavailable',
    tenantId: 'customer',
    recipeId: 'profile',
    recipe: f.recipe,
    release: f.store.get('release', 'customer:profile'),
    createdAt: new Date(at - 1000).toISOString(),
    installerVersionEvidence: {
      declared: '1.142.0',
      embedded: {},
      fileName: '',
      verdict: 'unavailable',
      checkedAt: new Date(at - 1000).toISOString(),
    },
  });
  const failed = await f.build();
  assert.equal(failed.code, 'INSTALLER_VERSION_MISMATCH');
  assert.equal(f.store.get('sourceIssue', 'customer:profile').code, 'INSTALLER_VERSION_MISMATCH');
});

test('backfill between repeated contradictions cannot erase the latest confirmation', async (t) => {
  const f = fixture(t);
  await f.build();
  f.advance();
  f.store.put('build', {
    id: 'between-confirmations',
    tenantId: 'customer',
    recipeId: 'profile',
    recipe: f.recipe,
    release: f.store.get('release', 'customer:profile'),
    createdAt: new Date(f.now()).toISOString(),
  });
  f.advance();
  const latest = await f.build();
  const issue = f.store.get('sourceIssue', 'customer:profile');
  assert.equal(issue.installerBuildId, latest.id);
  f.advance();
  f.worker.installerVersionGate.inspect = inspectInstallerVersion;
  await f.worker.installerVersionGate.backfill();
  assert.equal(
    f.store.get('build', 'between-confirmations').installerVersionEvidence.verdict,
    'unavailable',
  );
  assert.deepEqual(f.store.get('sourceIssue', 'customer:profile'), issue);
  assert.equal(f.store.get('job', latest.id).status, 'failed');
});

test('removing retained artifacts never restarts automatic builds for a known mismatched key', async (t) => {
  const f = fixture(t);
  const failed = await f.build();
  f.store.put('build', {
    ...f.store.get('build', failed.id),
    artifactsDeletedAt: new Date(f.now()).toISOString(),
  });
  f.advance();
  const check = f.worker.queueDiscovery('customer', 'profile', { scheduled: true }, 'automatic');
  await f.worker.run(check);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'build').length, 1);
  assert.equal(f.store.get('sourceIssue', 'customer:profile').code, 'INSTALLER_VERSION_MISMATCH');
});

test('a corrected source still builds locally when its older mislabeled publication already exists', async (t) => {
  const f = fixture(t);
  const failed = await f.build();
  const published = f.store.put('publication', {
    id: 'existing',
    tenantId: 'customer',
    recipeId: 'profile',
    buildId: failed.id,
    appId: 'assigned-app',
    version: '1.142.0',
    updatesOnly: true,
  });
  f.worker.automaticTargets = async () => [{ updatesOnly: true, published }];
  f.correct();
  const check = f.worker.queueDiscovery('customer', 'profile', { scheduled: true }, 'automatic');
  await f.worker.run(check);
  const next = f.store.all('job').find((j) => j.kind === 'build' && j.status === 'queued');
  assert.ok(next, 'an already-published label does not prove the corrected installer was checked');
  await f.worker.run(next);
  assert.equal(f.store.get('job', next.id).status, 'succeeded');
  assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
  assert.deepEqual(f.store.get('publication', published.id), published);
  assert.equal(
    f.store.all('job').filter((j) => j.kind === 'publish' || j.kind === 'assign').length,
    0,
  );
});

test('an older retained copy of the same release cannot reopen an issue after a newer passing build', async (t) => {
  const f = fixture(t);
  const failed = await f.build(false);
  f.store.put('build', {
    ...f.store.get('build', failed.id),
    id: 'older-copy',
    installerVersionEvidence: undefined,
    createdAt: new Date(at - 1000).toISOString(),
  });
  f.advance();
  f.setVerdict('ok');
  const passed = await f.build(false);
  assert.equal(passed.status, 'succeeded');
  assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
  f.setVerdict('mismatch');
  await f.worker.installerVersionGate.backfill();
  assert.equal(f.store.get('build', 'older-copy').installerVersionEvidence.verdict, 'mismatch');
  assert.equal(f.store.get('sourceIssue', 'customer:profile'), null);
  assert.equal(f.store.get('job', failed.id).status, 'recovered');
  assert.throws(
    () =>
      f.worker.enqueue(
        'publish',
        'customer',
        { recipeId: 'profile', buildId: 'older-copy' },
        'operator',
      ),
    { code: 'INSTALLER_VERSION_MISMATCH' },
  );
});
