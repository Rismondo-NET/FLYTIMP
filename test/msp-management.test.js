import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { configurationHash, MspManagement } from '../server/msp-management.js';
import { tempDir } from './temp.js';
import { fixtureDisk } from './storage-fixture.js';

async function fixture() {
  const dataDir = tempDir('msp-managed-'),
    calls = [],
    failures = new Set();
  const graph = {
    credentials: (t) => ({ directoryId: t.directoryId }),
    validateGroups: async (t, ids) => {
      calls.push({ action: 'groups', tenantId: t.id, ids });
    },
    list: async () => [],
    request: async (_t, path) => ({
      id: path.split('/').at(-1),
      '@odata.type': '#microsoft.graph.win32LobApp',
      publishingState: 'published',
      installExperience: { runAsAccount: 'system' },
      committedContentVersion: '1',
    }),
  };
  const runner = async (_root, action, input) => {
    calls.push({ action, tenant: input.settings?.companyName, customSource: input.customSource });
    if (action === 'Discover') {
      if (failures.delete(input.recipe.name)) throw Error('Fixture provider failed once');
      return {
        version: '2.0',
        type: 'msi',
        architecture: 'x64',
        uri: 'https://example.com/app.msi',
      };
    }
    if (action === 'Build') {
      mkdirSync(input.outputRoot, { recursive: true });
      const packagePath = join(input.outputRoot, 'fixture.intunewin');
      writeFileSync(packagePath, JSON.stringify(input.recipe));
      return {
        packagePath,
        packageBytes: 100,
        packageSha256: createHash('sha256').update(JSON.stringify(input.recipe)).digest('hex'),
      };
    }
    if (action === 'Publish') return { appId: randomUUID() };
    throw Error('Unexpected runner action');
  };
  const result = createApplication({
      dataDir,
      password: 'Fixture password 2026',
      runner,
      graph,
      customSourceOptions: { disk: fixtureDisk() },
    }),
    { store, worker } = result;
  worker.catalogue = null;
  // This campaign fixture replaces packaging and network boundaries; transport has its own tests.
  worker.installerDownloads.download = async () => ({
    plan: { mode: 'installer' },
    evidence: {},
    cleanup: async () => {},
  });
  const management = worker.mspManagement;
  for (const tenantId of ['alpha', 'bravo'])
    store.put('tenant', {
      id: tenantId,
      name: tenantId,
      directoryId: randomUUID(),
      clientId: randomUUID(),
      secretEncrypted: 'fixture-only',
      settings: { companyName: tenantId },
      connectionStatus: 'connected',
    });
  const seed = store.all('library')[0].recipe;
  return {
    ...result,
    management,
    calls,
    failures,
    seed,
    tenant: (id) => store.get('tenant', id),
    cleanup() {
      store.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
async function start(f, input, ids) {
  const p = await f.management.preview(input, 'admin');
  assert.equal(
    p.targets.filter((t) => !t.errors.length).length > 0,
    true,
    JSON.stringify(p.targets.map((t) => t.errors)),
  );
  return {
    plan: p,
    campaign: await f.management.commit(
      {
        planId: p.id,
        revision: p.revision,
        operationKey: randomUUID(),
        targetIds: ids || p.targets.filter((t) => !t.errors.length && !t.skip).map((t) => t.id),
      },
      'admin',
    ),
  };
}

test('C7 failed pre-write targets release the profile and transient checkpoints retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 7, 21, 20) });
  const f = await fixture();
  t.after(() => f.cleanup());
  const library = f.store.all('library')[0];
  const set = f.management.saveSet({ name: 'Checkpoint retry', libraryIds: [library.id] }, 'admin');
  await start(f, { appSetId: set.id, tenantIds: ['alpha'], stage: 'build' });
  await f.management.tick();
  const [target] = f.store.all('campaignTarget', 'alpha');
  const first = f.store.get('job', target.checkpoints.discover.jobId, 'alpha');
  f.store.put('job', { ...first, status: 'failed', code: 'GRAPH_TIMEOUT', error: 'Graph timeout' });
  await f.management.tick();
  const waiting = f.store.get('campaignTarget', target.id);
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.checkpoints.discover.jobId, first.id);
  assert.ok(!f.worker.deliveryHold('alpha', target.recipeId));
  t.mock.timers.tick(60_000);
  await f.management.tick();
  const retry = f.store.get('campaignTarget', target.id);
  assert.equal(retry.status, 'running');
  assert.notEqual(retry.checkpoints.discover.jobId, first.id);
  assert.equal(f.store.get('job', retry.checkpoints.discover.jobId).payload.retryOf, first.id);
  assert.equal(retry.checkpoints.configure.status, 'completed');
  f.store.put('campaignTarget', { ...retry, status: 'blocked' });
  f.store.put('job', {
    ...f.store.get('job', retry.checkpoints.discover.jobId),
    status: 'failed',
    error: 'Review required',
  });
  assert.ok(!f.worker.deliveryHold('alpha', target.recipeId));
});

test('V3 campaign holds survive a transient retry and a completed upload', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 7, 21, 20) });
  const f = await fixture();
  t.after(() => f.cleanup());
  const library = f.store.all('library')[0];
  const set = f.management.saveSet(
    { name: 'Existing rollout hold', libraryIds: [library.id] },
    'admin',
  );
  await start(f, { appSetId: set.id, tenantIds: ['alpha'], stage: 'build' });
  await f.management.tick();
  const [target] = f.store.all('campaignTarget', 'alpha');
  const failed = f.store.get('job', target.checkpoints.discover.jobId);
  f.store.put('job', {
    ...failed,
    status: 'failed',
    error: 'Graph timeout',
    code: 'GRAPH_TIMEOUT',
  });
  await f.management.tick();
  t.mock.timers.tick(60_000);
  await f.management.tick();
  const retry = f.store.get('campaignTarget', target.id);
  f.store.put('campaignTarget', {
    ...retry,
    status: 'waiting',
    step: 'dependencies',
    error: 'Waiting for dependency',
    stageRetry: { step: 'discover', jobId: failed.id, attempts: 1 },
  });
  assert.ok(f.worker.deliveryHold(target.tenantId, target.recipeId));
  assert.equal(retry.stageRetry, undefined);
});

test('V3 a blocked campaign retains its hold after upload completion', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 7, 21, 20) });
  const f = await fixture();
  t.after(() => f.cleanup());
  f.store.put('campaignTarget', {
    id: 'target',
    tenantId: 'alpha',
    recipeId: 'recipe',
    status: 'blocked',
    step: 'dependencies',
    checkpoints: { publish: { status: 'completed', result: { publicationId: 'published' } } },
  });
  assert.equal(f.worker.deliveryHold('alpha', 'recipe')?.id, 'target');
});

test('C7 an already failed campaign retries a recorded transient checkpoint after upgrade', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 7, 21, 20) });
  const f = await fixture();
  t.after(() => f.cleanup());
  const library = f.store.all('library')[0];
  const set = f.management.saveSet(
    { name: 'Existing transient checkpoint', libraryIds: [library.id] },
    'admin',
  );
  await start(f, { appSetId: set.id, tenantIds: ['alpha'], stage: 'build' });
  await f.management.tick();
  const [target] = f.store.all('campaignTarget', 'alpha');
  const job = f.store.get('job', target.checkpoints.discover.jobId);
  f.store.put('job', { ...job, status: 'failed', error: 'Graph timeout', code: 'GRAPH_TIMEOUT' });
  f.store.put('campaignTarget', { ...target, status: 'failed', error: job.error });
  await f.management.tick();
  assert.equal(f.store.get('campaignTarget', target.id).status, 'waiting');
});

test('app-set publishing validates the rings its automatic policy will use', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
  const f = await fixture();
  t.after(() => f.cleanup());
  const library = f.store.all('library')[0],
    set = f.management.saveSet({ name: 'Automatic rings', libraryIds: [library.id] }, 'admin'),
    input = {
      appSetId: set.id,
      tenantIds: ['alpha'],
      stage: 'configure',
      automation: 'publish',
      assignmentMode: 'rings',
    },
    ring = {
      name: 'Pilot',
      target: 'groups',
      groupIds: [randomUUID()],
      delayHours: 0,
      requireApproval: false,
      deadlineDays: 0,
    },
    saveRing = (intent) =>
      f.store.put('ringTemplate', { id: 'alpha', tenantId: 'alpha', rings: [{ ...ring, intent }] });
  saveRing('available');
  const refused = await f.management.preview(input, 'admin');
  assert.equal(refused.ready, 0);
  assert.match(refused.targets[0].errors.join(' '), /Required assignment rings/);
  saveRing('required');
  const { plan } = await start(f, input);
  assert.equal(f.store.get('subscription', `alpha:${plan.targets[0].recipeId}`).enabled, true);
});

test('immutable revisions pin app sets and preserve separate named profiles', async () => {
  const f = await fixture();
  try {
    const a = f.management.saveLibrary({ recipe: { ...f.seed, profileName: 'Team A' } }, 'admin'),
      b = f.management.saveLibrary({ recipe: { ...f.seed, profileName: 'Team B' } }, 'admin');
    assert.notEqual(a.id, b.id);
    const s = f.management.saveSet({ name: 'Pinned', libraryIds: [a.id, b.id] }, 'admin');
    const changed = f.management.saveLibrary(
      { recipe: { ...a.recipe, installArgs: 'NEW=1' }, expectedRevision: 1 },
      'admin',
      a.id,
    );
    assert.equal(changed.revision, 2);
    assert.equal(f.management.revision('library', a.id, 1).recipe.installArgs, '');
    assert.equal(f.management.revision('appSet', s.id, 1).entries[0].libraryRevision, 1);
    const plan = await f.management.preview(
      { appSetId: s.id, tenantIds: ['alpha'], stage: 'configure' },
      'admin',
    );
    assert.equal(plan.targets[0].recipe.installArgs, '');
    assert.throws(
      () => f.management.saveLibrary({ recipe: a.recipe, expectedRevision: 1 }, 'admin', a.id),
      /changed/,
    );
    new MspManagement(f.store, f.worker);
    assert.equal(f.store.all('libraryRevision').filter((r) => r.libraryId === a.id).length, 2);
  } finally {
    f.cleanup();
  }
});

test('preview commit is actor/content/directory bound and idempotency keys cannot be retargeted', async () => {
  const f = await fixture();
  try {
    const s = f.management.saveSet({ name: 'Baseline', libraryIds: ['GoogleChrome'] }, 'admin'),
      input = { appSetId: s.id, tenantIds: ['alpha'], stage: 'configure' };
    const p = await f.management.preview(input, 'admin'),
      request = {
        planId: p.id,
        revision: p.revision,
        operationKey: randomUUID(),
        targetIds: [p.targets[0].id],
      };
    await assert.rejects(f.management.commit(request, 'other'), /operator/);
    const c = await f.management.commit(request, 'admin');
    assert.equal(f.store.all('job').length, 0);
    assert.equal((await f.management.commit(request, 'admin')).id, c.id);
    await assert.rejects(
      f.management.commit({ ...request, targetIds: ['bravo:GoogleChrome'] }, 'admin'),
      /different/,
    );
    const next = await f.management.preview({ ...input, tenantIds: ['bravo'] }, 'admin');
    f.store.put('tenant', { ...f.tenant('bravo'), directoryId: randomUUID() });
    await assert.rejects(
      f.management.commit(
        {
          planId: next.id,
          revision: next.revision,
          operationKey: randomUUID(),
          targetIds: [next.targets[0].id],
        },
        'admin',
      ),
      /directory/,
    );
  } finally {
    f.cleanup();
  }
});

test('an application set that changes the publisher records its old and new settings', async () => {
  const f = await fixture();
  try {
    const lib = f.management.saveLibrary({ recipe: f.seed }, 'admin'),
      signerPattern = 'CN="New Publisher", O="New Publisher"',
      changes = () =>
        f.store
          .events('alpha')
          .filter((event) => event.action === 'recipe.updated')
          .map(({ detail }) => (typeof detail === 'string' ? JSON.parse(detail) : detail));
    let s = f.management.saveSet({ name: 'Baseline', libraryIds: [lib.id] }, 'admin');
    const commit = async () => {
      const p = await f.management.preview(
        { appSetId: s.id, tenantIds: ['alpha'], stage: 'configure' },
        'admin',
      );
      const { id } = p.targets[0];
      await f.management.commit(
        { planId: p.id, revision: p.revision, operationKey: randomUUID(), targetIds: [id] },
        'admin',
      );
      return f.store.get('recipe', p.targets[0].recipeId, 'alpha');
    };
    const added = await commit();
    assert.deepEqual(changes(), [], 'a new profile changes no publisher');
    f.management.saveLibrary(
      { recipe: { ...lib.recipe, signerPattern }, expectedRevision: 1 },
      'admin',
      lib.id,
    );
    s = f.management.saveSet(
      { name: s.name, entries: [{ libraryId: lib.id, libraryRevision: 2 }], expectedRevision: 1 },
      'admin',
      s.id,
    );
    const saved = await commit();
    assert.equal(saved.signerPattern, signerPattern);
    assert.deepEqual(changes(), [
      {
        recipeId: saved.id,
        profileName: saved.profileName,
        source: 'application-set',
        before: { requireSignature: true, signerPattern: added.signerPattern, signerIssuer: '' },
        after: { requireSignature: true, signerPattern, signerIssuer: '' },
      },
    ]);
  } finally {
    f.cleanup();
  }
});

test('customer overrides are retained field by field while shared changes apply', async () => {
  const f = await fixture();
  try {
    const lib = f.management.saveLibrary(
      { recipe: { ...f.seed, profileName: 'Managed' } },
      'admin',
    );
    let set = f.management.saveSet({ name: 'Mixed configuration', libraryIds: [lib.id] }, 'admin');
    await start(f, { appSetId: set.id, tenantIds: ['alpha'], stage: 'configure' });
    const recipe = f.store.all('recipe', 'alpha')[0];
    f.store.put('recipe', { ...recipe, installArgs: 'CUSTOMER=1' });
    f.management.saveLibrary(
      { recipe: { ...lib.recipe, uninstallArgs: 'SHARED=1' }, expectedRevision: 1 },
      'admin',
      lib.id,
    );
    set = f.management.saveSet(
      { name: set.name, entries: [{ libraryId: lib.id, libraryRevision: 2 }], expectedRevision: 1 },
      'admin',
      set.id,
    );
    const p = await f.management.preview(
      { appSetId: set.id, tenantIds: ['alpha'], stage: 'configure' },
      'admin',
    );
    assert.equal(p.targets[0].recipe.installArgs, 'CUSTOMER=1');
    assert.equal(p.targets[0].recipe.uninstallArgs, 'SHARED=1');
    assert.deepEqual(
      p.targets[0].overrides.map((o) => o.path),
      ['installArgs'],
    );
    await assert.rejects(
      f.management.preview(
        { appSetId: set.id, tenantIds: ['alpha'], stage: 'configure', overwrite: true },
        'admin',
      ),
      /why/,
    );
    const replace = await f.management.preview(
      {
        appSetId: set.id,
        tenantIds: ['alpha'],
        stage: 'configure',
        replacePaths: ['installArgs'],
        overrideReason: 'Retire customer switch',
      },
      'admin',
    );
    assert.equal(replace.targets[0].recipe.installArgs, '');
  } finally {
    f.cleanup();
  }
});

test('mixed sources use customer content slots; one missing upload does not block ready siblings', async () => {
  const f = await fixture();
  try {
    const custom = f.management.saveLibrary(
        {
          recipe: {
            ...f.seed,
            name: 'Private script',
            source: 'custom',
            evergreenName: '',
            profileName: 'Script',
            detectionMode: 'custom',
            detectionScript: 'Write-Output 1; exit 0',
          },
          sourcePolicy: { kind: 'customer-content', mode: 'script' },
        },
        'admin',
      ),
      winget = f.management.saveLibrary(
        {
          recipe: {
            ...f.seed,
            name: 'Winget fixture',
            source: 'winget',
            wingetId: 'Fixture.App',
            profileName: 'Winget',
          },
        },
        'admin',
      );
    const s = f.management.saveSet(
      { name: 'Mixed', libraryIds: ['GoogleChrome', winget.id, custom.id] },
      'admin',
    );
    const source = f.worker.customSources.save(
        'alpha',
        { name: 'Alpha scripts', mode: 'script' },
        'admin',
      ),
      bytes = Buffer.from('exit 0'),
      sha256 = createHash('sha256').update(bytes).digest('hex').toUpperCase();
    const upload = await f.worker.customSources.begin(
      'alpha',
      source.id,
      {
        version: '2.0',
        files: [{ path: 'run.ps1', size: bytes.length, sha256 }],
        entryPoints: { install: 'run.ps1', uninstall: 'run.ps1' },
      },
      'admin',
    );
    await f.worker.customSources.chunk('alpha', upload.id, 0, 0, bytes);
    const version = await f.worker.customSources.commit('alpha', upload.id, 'admin');
    await f.management.saveBinding(
      f.tenant('alpha'),
      custom.id,
      {
        expectedDirectoryId: f.tenant('alpha').directoryId,
        expectedRevision: 0,
        customSourceId: source.id,
        customSourceVersionId: version.id,
      },
      'admin',
    );
    const p = await f.management.preview(
      { appSetId: s.id, tenantIds: ['alpha', 'bravo'], stage: 'build' },
      'admin',
    );
    assert.equal(p.targets.filter((t) => t.errors.length).length, 1);
    assert.match(
      p.targets.find((t) => t.tenantId === 'bravo' && t.libraryId === custom.id).errors.join(),
      /upload/,
    );
    assert.equal(
      p.targets.find((t) => t.tenantId === 'alpha' && t.libraryId === custom.id).sourceEvidence
        .fingerprint,
      version.fingerprint,
    );
    assert.equal(JSON.stringify(f.store.all('libraryRevision')).includes(source.id), false);
    await f.management.commit(
      {
        planId: p.id,
        revision: p.revision,
        operationKey: randomUUID(),
        targetIds: p.targets.filter((t) => !t.errors.length).map((t) => t.id),
      },
      'admin',
    );
    for (let i = 0; i < 12; i++) await f.worker.tick();
    const targets = f.store.all('campaignTarget');
    assert.ok(
      targets.every((t) => t.status === 'completed'),
      JSON.stringify(targets.map((t) => ({ status: t.status, error: t.error }))),
    );
    assert.equal(f.store.all('build', 'alpha').length, 3);
    assert.equal(f.store.all('build', 'bravo').length, 2);
    const privateBuild = f.store.all('build', 'alpha').find((b) => b.recipe.source === 'custom');
    assert.equal(privateBuild.release.sourceFingerprint, version.fingerprint);
    assert.ok(f.calls.filter((c) => c.customSource).every((c) => c.tenant === 'alpha'));
  } finally {
    f.cleanup();
  }
});

test('failed provider resumes only its incomplete step and completed customers are skipped', async () => {
  const f = await fixture();
  try {
    const lib = f.management.saveLibrary(
        { recipe: { ...f.seed, name: 'Fail once', profileName: 'Retry' } },
        'admin',
      ),
      s = f.management.saveSet({ name: 'Retry', libraryIds: [lib.id] }, 'admin');
    f.failures.add('Fail once');
    const { campaign } = await start(f, {
      appSetId: s.id,
      tenantIds: ['alpha', 'bravo'],
      stage: 'build',
    });
    for (let i = 0; i < 5; i++) await f.worker.tick();
    let targets = f.store.all('campaignTarget');
    assert.equal(targets.filter((t) => t.status === 'failed').length, 1);
    assert.equal(targets.filter((t) => t.status === 'completed').length, 1);
    const failed = targets.find((t) => t.status === 'failed'),
      before = f.store.all('job', 'bravo').length,
      plan = f.management.retryPreview(campaign.id, failed.id, 'admin');
    await f.management.resume(
      campaign.id,
      failed.id,
      { planId: plan.id, revision: plan.revision },
      'admin',
    );
    await f.management.resume(
      campaign.id,
      failed.id,
      { planId: plan.id, revision: plan.revision },
      'admin',
    );
    for (let i = 0; i < 4; i++) await f.worker.tick();
    assert.ok(f.store.all('campaignTarget').every((t) => t.status === 'completed'));
    assert.equal(f.store.all('job', 'bravo').length, before);
    assert.equal(f.store.get('campaign', campaign.id).status, 'completed');
    const next = await f.management.preview(
      { appSetId: s.id, tenantIds: ['alpha', 'bravo'], stage: 'build' },
      'admin',
    );
    assert.ok(next.targets.every((t) => t.skip));
  } finally {
    f.cleanup();
  }
});

test('stale bindings and policy revocation stop queued execution; unknown uploads cannot be retried', async () => {
  const f = await fixture();
  try {
    const s = f.management.saveSet({ name: 'Safety', libraryIds: ['GoogleChrome'] }, 'admin');
    await start(f, { appSetId: s.id, tenantIds: ['alpha'], stage: 'build' });
    await f.management.tick();
    const target = f.store.all('campaignTarget')[0],
      old = f.tenant('alpha');
    f.store.put('tenant', { ...old, settings: { ...old.settings, companyName: 'Changed' } });
    await f.worker.tick();
    assert.equal(f.calls.filter((c) => c.action === 'Discover').length, 0);
    const job = f.store.all('job')[0];
    assert.equal(job.status, 'failed');
    f.store.put('tenant', old);
    f.store.put('job', { ...job, kind: 'publish', uploadAttempted: true, status: 'failed' });
    f.store.put('campaignTarget', {
      ...target,
      status: 'failed',
      step: 'publish',
      checkpoints: { ...target.checkpoints, publish: { jobId: job.id, status: 'running' } },
    });
    assert.throws(
      () => f.management.retryPreview(target.campaignId, target.id, 'admin'),
      /uncertain/,
    );
  } finally {
    f.cleanup();
  }
});

test('canonical configuration hashing ignores object insertion order', () =>
  assert.equal(
    configurationHash({ b: { z: 1, a: 2 }, a: 1 }),
    configurationHash({ a: 1, b: { a: 2, z: 1 } }),
  ));
test('different customer-content slots never reuse an empty private source identity', async () => {
  const f = await fixture();
  try {
    const recipe = {
        ...f.seed,
        source: 'custom',
        evergreenName: '',
        profileName: 'Default',
        detectionMode: 'custom',
        detectionScript: 'Write-Output 1; exit 0',
      },
      sourcePolicy = { kind: 'customer-content', mode: 'script' },
      one = f.management.saveLibrary(
        { recipe: { ...recipe, name: 'One private app' }, sourcePolicy },
        'admin',
      ),
      two = f.management.saveLibrary(
        { recipe: { ...recipe, name: 'Other private app' }, sourcePolicy },
        'admin',
      );
    assert.notEqual(one.id, two.id);
    assert.equal(
      f.management.saveSet({ name: 'Both scripts', libraryIds: [one.id, two.id] }, 'admin').entries
        .length,
      2,
    );
  } finally {
    f.cleanup();
  }
});

test('scheduler bookkeeping does not invalidate campaigns but changed automation policy does', async () => {
  const f = await fixture();
  try {
    const s = f.management.saveSet({ name: 'Automation', libraryIds: ['GoogleChrome'] }, 'admin');
    await start(f, { appSetId: s.id, tenantIds: ['alpha'], stage: 'build', automation: 'build' });
    await f.management.tick();
    const job = f.store.all('job', 'alpha')[0],
      sub = f.store.all('subscription', 'alpha')[0];
    f.store.put('subscription', {
      ...sub,
      lastCheckedAt: '2000-01-01',
      lastStartedAt: new Date().toISOString(),
      error: 'old scheduler error',
    });
    assert.doesNotThrow(() => f.management.jobGuard(job));
    f.worker.schedule();
    assert.equal(f.store.all('job', 'alpha').length, 1);
    f.store.put('subscription', { ...sub, enabled: false });
    assert.throws(() => f.management.jobGuard(job), /changed/);
  } finally {
    f.cleanup();
  }
});

test('cancellation during dependency reads prevents the write and remains cancelled', async () => {
  const f = await fixture();
  try {
    const dependencyApp = randomUUID(),
      lib = f.management.saveLibrary(
        {
          recipe: { ...f.seed, profileName: 'Dependencies' },
          mappingIntent: { dependencies: [{ key: 'runtime', mode: 'autoInstall' }] },
        },
        'admin',
      ),
      set = f.management.saveSet({ name: 'Dependencies', libraryIds: [lib.id] }, 'admin');
    await f.management.saveBinding(
      f.tenant('alpha'),
      lib.id,
      {
        expectedDirectoryId: f.tenant('alpha').directoryId,
        expectedRevision: 0,
        dependencies: { runtime: dependencyApp },
      },
      'admin',
    );
    const { campaign } = await start(f, {
      appSetId: set.id,
      tenantIds: ['alpha'],
      stage: 'publish',
    });
    let target = f.store.all('campaignTarget')[0];
    const pub = f.store.put('publication', {
      id: target.publicationKey,
      tenantId: 'alpha',
      recipeId: target.recipeId,
      appId: randomUUID(),
      configurationStatus: 'completed',
    });
    target = f.store.put('campaignTarget', {
      ...target,
      checkpoints: {
        ...target.checkpoints,
        discover: { status: 'completed' },
        build: { status: 'completed' },
        publish: { status: 'completed', result: { publicationId: pub.id } },
      },
    });
    let writes = 0;
    f.worker.deployment.dependencies = async () => {
      f.management.cancel(campaign.id, target.id, 'admin');
      return { revision: 'a'.repeat(64), dependencies: [] };
    };
    f.worker.deployment.setDependencies = async () => {
      writes++;
    };
    await f.management.tick();
    assert.equal(writes, 0);
    assert.equal(f.store.get('campaignTarget', target.id).status, 'cancelled');
  } finally {
    f.cleanup();
  }
});

test('pending WinGet keeps a campaign target waiting until discovery can start', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 1) });
  const f = await fixture();
  t.after(() => f.cleanup());
  const library = f.management.saveLibrary(
    {
      recipe: {
        ...f.seed,
        name: 'Fixture Editor',
        source: 'winget',
        wingetId: 'Fixture.Editor',
        profileName: 'WinGet',
      },
    },
    'admin',
  );
  const set = f.management.saveSet({ name: 'Waiting', libraryIds: [library.id] }, 'admin');
  await start(f, { appSetId: set.id, tenantIds: ['alpha'], stage: 'build' });
  f.worker.catalogue = f.catalogue;
  await f.management.tick();
  const target = () => f.store.all('campaignTarget', 'alpha')[0];
  assert.equal(target().status, 'waiting');
  assert.match(target().error, /Waiting for the WinGet list/);
  f.worker.recover();
  await f.management.tick();
  assert.equal(target().status, 'waiting');
  f.worker.catalogue = null;
  await f.management.tick();
  assert.equal(target().status, 'running');
  assert.equal(target().error, undefined);
  assert.ok(target().checkpoints.discover.jobId);
});
test('a campaign check whose profile changed ends at once instead of waiting for WinGet', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 1) });
  const f = await fixture();
  t.after(() => f.cleanup());
  const library = f.management.saveLibrary({ recipe: { ...f.seed, name: 'Editor' } }, 'admin');
  const set = f.management.saveSet({ name: 'Changed', libraryIds: [library.id] }, 'admin');
  await start(f, { appSetId: set.id, tenantIds: ['alpha'], stage: 'build' });
  await f.management.tick();
  const target = f.store.all('campaignTarget', 'alpha')[0];
  const { jobId } = target.checkpoints.discover;
  f.worker.catalogue = f.catalogue;
  f.store.put('recipe', {
    ...f.store.get('recipe', target.recipeId, 'alpha'),
    wingetId: 'Fixture.Editor',
  });
  await f.worker.dispatch();
  const job = f.store.get('job', jobId);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /create a new preview/);
});

test('a vendor feed is pinned with the shared library baseline', async () => {
  const f = await fixture();
  try {
    const vendorFeed = {
      url: 'https://feed.example/list',
      releases: '*',
      version: 'version',
      download: 'url',
      installerType: 'msi',
      downloadHosts: ['files.example'],
    };
    const entry = f.management.saveLibrary(
      { recipe: { ...f.seed, source: 'vendor', vendorFeed, requireSignature: true } },
      'admin',
    );
    const set = f.management.saveSet({ name: 'Feed baseline', libraryIds: [entry.id] }, 'admin');
    f.management.saveLibrary(
      {
        recipe: { ...entry.recipe, vendorFeed: { ...vendorFeed, url: 'https://feed.example/new' } },
        expectedRevision: 1,
      },
      'admin',
      entry.id,
    );
    const plan = await f.management.preview(
      { appSetId: set.id, tenantIds: ['alpha'], stage: 'configure' },
      'admin',
    );
    assert.deepEqual(plan.targets[0].recipe.vendorFeed, vendorFeed);
  } finally {
    f.cleanup();
  }
});
