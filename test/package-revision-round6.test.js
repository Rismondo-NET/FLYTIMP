import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createApplication } from '../server/index.js';
import { Graph } from '../server/graph.js';
import { Attention } from '../server/attention.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { lifecycleWaitExpired, lifecycleWaitKey } from '../server/lifecycle-conflicts.js';

const minute = 60_000;
const hour = 60 * minute;
const fingerprints = (old) => ({
  schema: 1,
  detection: old ? 'old' : 'new',
  requirement: 'same',
  requirementProperties: 'same',
  commands: 'same',
  updateCommands: 'same',
  payload: 'same',
  cosmetic: 'same',
});

async function fixture(t) {
  let time = Date.UTC(2026, 11, 7, 21, 20);
  const now = () => time;
  const f = await packageRevisionFixture({ now, memory: true });
  t.after(() => f.store.close());
  const graph = new Graph('.', Buffer.alloc(32), {
    now,
    sleep: async (ms) => {
      time += ms;
    },
  });
  t.mock.method(graph, 'credentials', () => ({}));
  t.mock.method(graph, 'accessToken', async () => 'fixture-token');
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(url.hostname, 'graph.microsoft.com');
    try {
      return Response.json(
        await f.graph.request(
          f.tenant,
          url.href,
          request.method,
          request.body ? JSON.parse(request.body) : undefined,
        ),
      );
    } catch (error) {
      if (!error.status) throw error;
      return Response.json(
        { error: { code: 'FixtureError', message: error.message } },
        { status: error.status },
      );
    }
  });
  const runner = async (...args) => {
    if (args[1] !== 'Publish') return f.runner(...args);
    const app = f.graph.add(f.tenant.id, randomUUID(), f.recipe.name);
    Object.assign(app, {
      displayVersion: args[2].build.release.version,
      committedContentVersion: '1',
    });
    return { appId: app.id };
  };
  const app = createApplication({
    store: f.store,
    dataDir: f.data,
    graph,
    runner,
    now,
    password: 'Local fixture password 2026',
    contentRefreshOptions: {
      now,
      measure: async (_root, input) => fingerprints(input.build.id === f.old.id),
    },
  });
  const service = app.worker.packageRevisions;
  const queue = async () => {
    const preview = await service.preview(f.tenant, f.build.id, f.publication.id);
    return service.queue(
      f.tenant,
      f.build.id,
      {
        publicationId: f.publication.id,
        revision: preview.revision,
        requestId: randomUUID(),
      },
      'operator',
      'operator',
    );
  };
  return {
    ...f,
    ...app,
    app: f.app,
    graph,
    service,
    now,
    queue,
    fake: f.graph,
    advance: (ms) => {
      time += ms;
    },
    get: (job) => f.store.get('job', job.id, f.tenant.id),
    stop: (job, patch = {}) =>
      f.store.put('job', {
        ...job,
        status: 'failed',
        error: 'Graph timeout',
        code: 'GRAPH_TIMEOUT',
        finishedAt: new Date(now()).toISOString(),
        ...patch,
      }),
    sweep: () => service.recovery?.sweep(),
  };
}

test('R6.1 Cancel during a token wait after the activation review prevents dispatch', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const started = Promise.withResolvers();
  const token = Promise.withResolvers();
  let atBoundary = false;
  t.mock.method(f.graph, 'accessToken', async () => {
    if (!atBoundary) return 'fixture-token';
    started.resolve();
    return token.promise;
  });
  const assignmentGuard = f.graph.guardAssignmentWrite.bind(f.graph);
  t.mock.method(f.graph, 'guardAssignmentWrite', (tenant, pathname, method, transitionId) => {
    if (method !== 'PATCH') return assignmentGuard(tenant, pathname, method, transitionId);
    // Exercise the real transport's final async boundary, with a token wait inside it.
    atBoundary = true;
    return f.graph.accessToken(tenant);
  });
  const running = f.worker.run(job);
  await Promise.race([
    started.promise,
    running.then(() => assert.fail(f.get(job).error || 'PATCH did not reach Graph')),
  ]);
  let cancellation;
  try {
    cancellation = await f.service
      .cancel(f.tenant, job.id)
      .catch((error) => ({ error: error.message }));
  } finally {
    atBoundary = false;
    token.resolve('fixture-token');
    await running;
  }
  assert.equal(f.fake.writes.length, 0, cancellation.error);
  assert.equal(f.get(job).status, 'cancelled');
});

for (const aged of [false, true]) {
  test(`R6.2 stopped work never earns an automatic write (aged: ${aged})`, async (t) => {
    const f = await fixture(t);
    const queued = await f.queue();
    const rollout = f.store.put('rollout', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      status: 'paused',
      rings: [],
    });
    const job = f.stop(queued, {
      ...(aged ? { finishedAt: new Date(f.now() - 15 * 24 * hour).toISOString() } : {}),
      replacementRecovery: {
        lifecycleWait: {
          code: 'PACKAGE_REVISION_ROLLOUT_PENDING',
          details: { rolloutId: rollout.id, status: 'paused' },
        },
      },
    });
    f.advance(minute);
    await f.sweep();
    f.store.put('rollout', { ...rollout, status: 'completed' });
    f.advance(15 * minute);
    await f.sweep();
    if (f.get(job).status === 'queued') await f.worker.run(f.get(job));
    assert.equal(f.fake.writes.length, 0);
    assert.equal(f.get(job).status, aged ? 'cancelled' : 'failed');
    assert.doesNotThrow(() =>
      f.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.app.id, f.recipe.id),
    );
  });
}

async function stagedJob(f, extra = {}) {
  const queued = await f.queue();
  const stagedUpdate = await f.runner('.', 'StageUpdate', {});
  return f.stop(queued, {
    stagedUpdate,
    activationAttemptedAt: new Date(f.now()).toISOString(),
    ...extra,
  });
}

async function legacyCheckpoint(f, extra = {}) {
  const queued = await f.queue();
  const {
    requestId,
    publicationId,
    appId,
    oldBuildId,
    oldContentVersion,
    directoryId,
    remoteRevision,
    reviewRevision,
  } = queued.payload.replacement;
  return f.stop(queued, {
    payload: {
      ...queued.payload,
      replacement: {
        requestId,
        publicationId,
        appId,
        oldBuildId,
        oldContentVersion,
        directoryId,
        remoteRevision,
        reviewRevision,
      },
    },
    stagedUpdate: await f.runner('.', 'StageUpdate', {}),
    uploadAttempted: true,
    ...extra,
  });
}

for (const accepted of [true, false]) {
  test(`R9.1 a dispatched activation retains the same-app write guard (accepted: ${accepted})`, async (t) => {
    const f = await fixture(t);
    const job = await f.queue();
    const fetch = globalThis.fetch;
    let flow;
    t.mock.method(globalThis, 'fetch', async (url, request) => {
      const response = await fetch(url, request);
      if (request.method === 'PATCH') {
        if (!accepted) throw Error('Activation response lost');
        flow = f.store.put('deploymentFlow', {
          tenantId: f.tenant.id,
          recipeId: f.recipe.id,
          status: 'active',
          createdAt: new Date(f.now() - minute).toISOString(),
        });
      }
      return response;
    });
    await f.worker.run(job);
    assert.equal(f.get(job).status, 'failed');
    assert.ok(f.get(job).activationAttemptedAt);
    assert.equal(!!f.get(job).activationAcceptedAt, accepted);
    if (flow) {
      assert.equal(f.get(job).code, 'PACKAGE_REVISION_ROLLOUT_PENDING');
      f.store.put('deploymentFlow', { ...flow, status: 'completed' });
    }

    const assignment = f.worker.enqueue(
      'assign',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        publicationId: f.publication.id,
        assignment: { target: 'allUsers', intent: 'required', deadlineDays: 0 },
      },
      'operator',
    );
    const older = f.store.put('job', {
      ...assignment,
      createdAt: new Date(f.now() - 2 * minute).toISOString(),
    });
    await f.worker.run(older);
    assert.equal(f.get(older).code, 'PACKAGE_REVISION_PENDING');
    assert.equal(f.get(older).details?.blockingJobId, job.id);
    assert.equal(f.get(older).status, 'queued');
    assert.throws(() => f.worker.deployment.configurationGuard(f.tenant.id, f.app.id), {
      code: 'PACKAGE_REVISION_PENDING',
    });
    assert.throws(
      () =>
        f.desiredConfiguration.options.beforeWrite({
          tenantId: f.tenant.id,
          appId: f.app.id,
        }),
      { code: 'PACKAGE_REVISION_PENDING' },
    );
    assert.equal(f.fake.writes.length, 1);
    await f.sweep();
    assert.equal(f.get(job).status, 'recovered');
    f.advance(minute);
    await f.worker.run(f.get(older));
    assert.equal(f.get(older).status, 'succeeded');
  });
}

for (const missing of [true, false]) {
  test(`R9.2 a legacy activation gets fresh observations after downtime (app missing: ${missing})`, async (t) => {
    const f = await fixture(t);
    const job = await legacyCheckpoint(f, {
      finishedAt: new Date(f.now() - 7 * hour).toISOString(),
    });
    if (missing) {
      const fetch = globalThis.fetch;
      t.mock.method(globalThis, 'fetch', (url, request) =>
        request.method === 'GET' && url.pathname.endsWith('/' + f.app.id)
          ? Response.json({ error: { message: 'App temporarily missing' } }, { status: 404 })
          : fetch(url, request),
      );
    }
    await f.sweep();
    assert.equal(f.get(job).status, 'failed');
    f.advance(4 * minute);
    await f.sweep();
    assert.equal(f.get(job).status, 'failed');
    f.advance(minute);
    if (!missing) {
      await f.sweep();
      assert.equal(f.get(job).status, 'failed');
      f.advance(6 * hour - 5 * minute);
    }
    await f.sweep();
    assert.equal(f.get(job).status, 'cancelled');
    assert.equal(
      f.get(job).replacementRecovery?.outcome,
      missing ? 'app-missing' : 'different-content',
    );
    assert.equal(f.fake.writes.length, 0);
  });
}

test('R9.3 successive publication configuration edits start separate package waits', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const configuration = f.worker.intuneConfiguration;
  t.mock.method(configuration, 'binding', () => ({ id: 'fixture-binding' }));
  t.mock.method(configuration, 'previewTransition', async () => ({}));
  async function edit(check) {
    const held = Promise.withResolvers();
    const release = Promise.withResolvers();
    const apply = t.mock.method(configuration, 'applyTransition', async () => {
      held.resolve();
      await release.promise;
    });
    const editing = configuration.applyPublication(f.tenant, f.publication);
    try {
      await Promise.race([
        held.promise,
        editing.then(() => assert.fail('Edit did not lock the app')),
      ]);
      await check();
    } finally {
      release.resolve();
      await editing;
      apply.mock.restore();
    }
  }
  let first;
  await edit(async () => {
    await f.worker.run(job);
    first = f.get(job);
    assert.equal(first.status, 'queued');
    assert.equal(first.lifecycleWaitStartedAt, f.now());
  });
  f.advance(14 * 24 * hour);
  await edit(async () => {
    await f.sweep();
    assert.equal(f.get(job).status, 'queued');
    await f.worker.run(f.get(job));
    const second = f.get(job);
    assert.notEqual(second.lifecycleWaitKey, first.lifecycleWaitKey);
    assert.equal(second.lifecycleWaitStartedAt, f.now());
  });
  f.advance(minute);
  await f.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'succeeded');
});

test('R9.3 an unidentified application lock raises attention without expiring the wait', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const locks = f.worker.deployment.locks;
  const key = `${f.tenant.id}:${f.app.id}`;
  locks.add(key);
  t.after(() => locks.delete(key));
  t.mock.method(locks, 'token', () => undefined);
  await f.worker.run(job);
  f.advance(6 * hour);
  const notice = new Attention(f.store, { now: f.now })
    .forTenant(f.tenant.id)
    .find((entry) => entry.id === `delivery-wait:${job.id}`);
  assert.match(notice?.detail, /Intune application lock/);
  f.advance(14 * 24 * hour - 6 * hour);
  await f.sweep();
  assert.equal(f.get(job).status, 'queued');
  await f.worker.run(f.get(job));
  assert.equal(Date.parse(f.get(job).notBefore), f.now() + 15 * minute);
});

for (const legacy of [false, true]) {
  test(`R6.3 Intune content cannot rebind a changed or unverifiable build (legacy: ${legacy})`, async (t) => {
    const f = await fixture(t);
    let job = await stagedJob(f, { activationAcceptedAt: new Date(f.now()).toISOString() });
    if (legacy) {
      const { packageSha256, buildKey, ...replacement } = job.payload.replacement;
      job = f.store.put('job', { ...job, payload: { ...job.payload, replacement } });
    }
    Object.assign(f.app, job.stagedUpdate.patch);
    writeFileSync(f.build.packagePath, 'bytes changed after review');
    const closed = await f.service
      .cancel(f.tenant, job.id)
      .catch((error) => ({ error: error.message }));
    assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
    assert.equal(closed.status, 'cancelled', closed.error);
    assert.match(closed.error, /identity|reviewed package/i);
    assert.equal(f.fake.writes.length, 0);
  });
}

for (const mode of ['current', 'legacy-intact', 'legacy-unverified'])
  test(`R6.4 an activation attempt survives a stale read without replay (${mode})`, async (t) => {
    const f = await fixture(t);
    let job = mode === 'current' ? await stagedJob(f) : await legacyCheckpoint(f);
    if (mode === 'legacy-unverified')
      job = f.store.put('job', {
        ...job,
        payload: {
          ...job.payload,
          replacement: { ...job.payload.replacement, reviewRevision: '0'.repeat(64) },
        },
      });
    const unverified = mode === 'legacy-unverified';
    f.advance(16 * minute);
    await f.sweep();
    assert.equal(f.get(job).status, 'failed');
    Object.assign(f.app, job.stagedUpdate.patch);
    f.advance(15 * minute);
    await f.sweep();
    if (unverified) {
      assert.equal(f.get(job).status, 'failed');
      f.advance(5 * minute);
      await f.sweep();
    }
    assert.equal(f.get(job).status, unverified ? 'cancelled' : 'recovered');
    assert.equal(
      f.store.get('publication', f.publication.id).buildId,
      unverified ? f.old.id : f.build.id,
    );
    assert.equal(f.fake.writes.length, 0);
  });

for (const kinds of [
  ['replacement', 'upload', 'campaign'],
  ['replacement', 'upload'],
  ['replacement', 'campaign'],
  ['upload', 'campaign'],
])
  test(`R6.5 the ${kinds.join(', ')} lifecycle owners make progress in order`, async (t) => {
    const f = await fixture(t);
    const replacement = kinds.includes('replacement') ? await f.queue() : null;
    f.advance(minute);
    const upload = kinds.includes('upload')
      ? f.worker.enqueue(
          'publish',
          f.tenant.id,
          {
            recipeId: f.recipe.id,
            buildId: f.build.id,
            updatesOnly: true,
            publicationKey: randomUUID(),
            automatic: kinds.includes('campaign'),
          },
          kinds.includes('campaign') ? 'automatic' : 'operator',
        )
      : null;
    f.advance(minute);
    const management = f.worker.mspManagement;
    if (kinds.includes('campaign')) {
      t.mock.method(management, 'assertTarget', () => f.tenant);
      const campaign = f.store.put('campaign', { status: 'active' });
      f.store.put('campaignTarget', {
        tenantId: f.tenant.id,
        recipeId: f.recipe.id,
        campaignId: campaign.id,
        createdAt: new Date(f.now()).toISOString(),
        input: { stage: 'rollout' },
        status: 'running',
        publicationKey: f.publication.id,
        checkpoints: Object.fromEntries(
          ['discover', 'build', 'publish', 'dependencies'].map((step) => [
            step,
            { status: 'completed' },
          ]),
        ),
        rings: [],
      });
    }
    if (replacement) {
      await f.worker.run(replacement);
      assert.equal(
        f.get(replacement).status,
        'succeeded',
        f.get(replacement).error || f.get(replacement).message,
      );
    }
    if (upload) {
      await f.worker.run(upload);
      assert.equal(f.get(upload).status, 'succeeded', f.get(upload).error || f.get(upload).message);
    }
    if (kinds.includes('campaign')) {
      await management.tick();
      assert.equal(f.store.all('rollout', f.tenant.id).length, 1);
    }
  });

for (const staged of [false, true])
  test(`R6.6 a newer Install upload cannot supersede Update-only work (staged: ${staged})`, async (t) => {
    const f = await fixture(t);
    const job = staged ? await stagedJob(f) : f.stop(await f.queue());
    const build = f.store.put('build', {
      ...f.build,
      id: randomUUID(),
      release: { ...f.release, version: '2' },
    });
    const upload = f.worker.enqueue(
      'publish',
      f.tenant.id,
      { recipeId: f.recipe.id, buildId: build.id, updatesOnly: false },
      'operator',
    );
    f.advance(minute);
    await f.sweep();
    assert.equal(f.get(job).status, 'failed');
    await f.worker.run(upload);
    assert.equal(f.get(upload).status, 'succeeded', f.get(upload).error || f.get(upload).message);
    await f.sweep();
    assert.equal(f.get(job).status, 'failed');
  });

test('R6.5 the older campaign rollout can dispatch ahead of a newer queued replacement', async (t) => {
  const f = await fixture(t);
  f.fake.assignments.set(f.tenant.id + ':' + f.app.id, []);
  const management = f.worker.mspManagement;
  t.mock.method(management, 'assertTarget', () => f.tenant);
  const campaign = f.store.put('campaign', { status: 'active' });
  f.store.put('campaignTarget', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    campaignId: campaign.id,
    input: { stage: 'rollout' },
    status: 'running',
    publicationKey: f.publication.id,
    checkpoints: Object.fromEntries(
      ['configure', 'discover', 'build', 'publish', 'dependencies'].map((step) => [
        step,
        { status: 'completed', completedAt: new Date(f.now()).toISOString() },
      ]),
    ),
    rings: [
      {
        name: 'Pilot',
        target: 'groups',
        groupIds: [randomUUID()],
        excludeGroupIds: [],
        intent: 'required',
        delayHours: 0,
        requireApproval: false,
        deadlineDays: 0,
      },
    ],
  });
  f.advance(minute);
  const job = await f.queue();
  await management.tick();
  const [rollout] = f.store.all('rollout', f.tenant.id);
  assert.ok(rollout);
  await f.worker.run(job);
  assert.equal(f.get(job).code, 'PACKAGE_REVISION_ROLLOUT_PENDING');
  await f.worker.rings();
  assert.notEqual(
    f.store.get('rollout', rollout.id).deliveryRetry?.code,
    'PACKAGE_REVISION_PENDING',
  );
  const ring = f.store.get('rollout', rollout.id).rings[0];
  assert.equal(ring.status, 'assigned', ring.error);
});

async function refresh(f) {
  const preview = await f.contentRefreshRevisions.preview(f.tenant, f.build.id);
  return f.contentRefreshRevisions.queue(
    f.tenant,
    f.build.id,
    {
      fingerprint: preview.fingerprint,
      requestId: randomUUID(),
      publicationIds: preview.publications.map((row) => row.publicationId),
    },
    'operator',
  );
}

test('R6.7 refresh retry intervals and deadlines use the current blocker', async (t) => {
  const f = await fixture(t);
  const op = await refresh(f);
  const rollout = () =>
    f.store.put('rollout', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      status: 'active',
      rings: [],
    });
  let blocker = rollout();
  const tick = async () => {
    await f.contentRefreshRevisions.tick();
    return f.store.get('contentRefreshOperation', op.id).publications[0];
  };
  assert.equal(Date.parse((await tick()).retryAt), f.now() + minute);
  f.advance(hour);
  assert.equal(Date.parse((await tick()).retryAt), f.now() + 5 * minute);
  f.advance(2 * hour);
  assert.equal(Date.parse((await tick()).retryAt), f.now() + 15 * minute);
  f.advance(15 * minute);
  f.store.put('rollout', { ...blocker, status: 'completed' });
  blocker = rollout();
  const row = await tick();
  assert.equal(row.lifecycleWait.startedAt, f.now());
  assert.equal(row.lifecycleWait.systemStartedAt, f.now());
  assert.equal(Date.parse(row.retryAt), f.now() + minute);
});

test('R6.8 desired configuration attention links to the blocking plan', async (t) => {
  const f = await fixture(t);
  const op = await refresh(f);
  const plan = f.store.put('desiredPlan', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: f.app.id,
    directoryId: f.tenant.directoryId,
    status: 'partial',
  });
  await f.contentRefreshRevisions.tick();
  f.advance(7 * hour);
  await f.contentRefreshRevisions.tick();
  const item = new Attention(f.store, { now: f.now })
    .forTenant(f.tenant.id)
    .find((entry) => entry.id === 'content-refresh-wait:' + op.id);
  assert.equal(f.store.get('contentRefreshOperation', op.id).publications[0].status, 'waiting');
  assert.match(item?.action.href || '', new RegExp(plan.id));
});

for (const status of ['failed', 'paused']) {
  test(`R6.8 a ${status} version transition keeps refresh waiting for the operator`, async (t) => {
    const f = await fixture(t);
    const op = await refresh(f);
    const plan = f.store.put('versionTransition', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      sourceAppId: f.app.id,
      directoryId: f.tenant.directoryId,
      status,
      steps: [],
    });
    await f.contentRefreshRevisions.tick();
    f.advance(7 * hour);
    await f.contentRefreshRevisions.tick();
    assert.equal(f.store.get('contentRefreshOperation', op.id).publications[0].status, 'waiting');
    const item = new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .find((entry) => entry.id === 'content-refresh-wait:' + op.id);
    assert.match(item?.detail || '', new RegExp(status));
    assert.equal(item?.action.id, plan.id);
  });
}

test('R6.8 classify each lifecycle blocker and open it from delivery attention', async (t) => {
  const { operatorOwnsLifecycleWait } = await import('../server/lifecycle-conflicts.js');
  const f = await fixture(t);
  f.store.put('rollout', { id: 'rollout', tenantId: f.tenant.id, status: 'active', rings: [] });
  f.store.put('deploymentFlow', { id: 'flow', tenantId: f.tenant.id, status: 'active' });
  f.advance(7 * hour);
  for (const [code, details, operator, type, id, href] of [
    ['PACKAGE_REVISION_PENDING', { blockingJobId: 'job' }, false, 'job', 'job'],
    ['PACKAGE_REVISION_JOB_PENDING', { blockingJobId: 'job' }, false, 'job', 'job'],
    [
      'PACKAGE_REVISION_ROLLOUT_PENDING',
      { rolloutId: 'rollout', status: 'paused' },
      true,
      'page',
      'rollout',
      '#rings?rollout=rollout',
    ],
    [
      'PACKAGE_REVISION_ROLLOUT_PENDING',
      { rolloutId: 'rollout', status: 'active' },
      false,
      'page',
      'rollout',
      '#rings?rollout=rollout',
    ],
    [
      'INHERITANCE_ROLLOUT_PENDING',
      { rolloutId: 'rollout', operatorOwned: true },
      true,
      'page',
      'rollout',
      '#rings?rollout=rollout',
    ],
    ['DEPLOYMENT_WORKFLOW_PENDING', { workflowId: 'flow' }, true, 'flow', 'flow'],
    [
      'DEPLOYMENT_WORKFLOW_PENDING',
      { campaignId: 'campaign', workflowId: 'target', status: 'running' },
      false,
      'page',
      'campaign',
      '#customers/app-sets?campaign=campaign',
    ],
    [
      'DEPLOYMENT_WORKFLOW_PENDING',
      { campaignId: 'campaign', workflowId: 'target', operatorOwned: true },
      true,
      'page',
      'campaign',
      '#customers/app-sets?campaign=campaign',
    ],
    [
      'RETENTION_PLAN_PROTECTED',
      { planId: 'plan', automatic: true },
      false,
      'page',
      'plan',
      '#catalog/retention?plan=plan',
    ],
    [
      'RETENTION_PLAN_PROTECTED',
      { planId: 'plan' },
      true,
      'page',
      'plan',
      '#catalog/retention?plan=plan',
    ],
    [
      'DESIRED_CONFIGURATION_PENDING',
      { planId: 'plan', appId: f.app.id },
      true,
      'page',
      'plan',
      `#deployments?desired-plan=plan&app=${f.app.id}`,
    ],
    ...['failed', 'paused', 'active'].map((status) => [
      'VERSION_TRANSITION_PENDING',
      { transitionId: 'transition', status },
      status !== 'active',
      'page',
      'transition',
      '#transitions?transition=transition',
    ]),
    ...['failed', 'pending'].map((status) => [
      'PUBLICATION_CONFIGURATION_PENDING',
      { publicationId: 'pub', status },
      status === 'failed',
      'page',
      'pub',
      `#application/${f.recipe.id}/versions?publication=pub`,
    ]),
    ...['permanent', 'transient'].map((failureClass) => [
      'CONFIGURATION_OPERATION_PENDING',
      { operationId: 'op', failureClass, blockingJobId: 'job' },
      failureClass === 'permanent',
      'page',
      'op',
      '#intune-configuration?operation=op',
    ]),
    ['UPLOAD_OPERATION_PENDING', { blockingJobId: 'job' }, false, 'job', 'job'],
    ...['ASSIGNMENT_APP_LOCKED', 'INTUNE_CONFIGURATION_BUSY', 'GRAPH_TIMEOUT'].map((code) => [
      code,
      {},
      false,
      'application',
      f.recipe.id,
    ]),
  ]) {
    assert.equal(
      operatorOwnsLifecycleWait({ code, details }),
      operator,
      code + ' ' + JSON.stringify(details),
    );
    const job = f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'publish',
      status: 'queued',
      origin: 'automatic',
      payload: { recipeId: f.recipe.id },
      details,
      code,
      waitReason: 'deliveryDeferred',
      lifecycleWaitStartedAt: f.now() - 7 * hour,
    });
    const action = new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .find((entry) => entry.id === 'delivery-wait:' + job.id)?.action;
    assert.deepEqual([action?.type, action?.id, action?.href], [type, id, href], code);
    f.store.remove('job', job.id, f.tenant.id);
  }
});

test('R6.5 the order ties on id and never bypasses a write already in progress', async () => {
  const { blocksLifecycle } = await import('../server/lifecycle-conflicts.js');
  const createdAt = '2026-12-07T21:20:00.000Z';
  const first = { id: 'a', createdAt };
  const second = { id: 'b', createdAt };
  assert.equal(blocksLifecycle(first, second), false);
  assert.equal(blocksLifecycle(second, first), true);
  assert.equal(blocksLifecycle(first, second, true), true);
  assert.equal(blocksLifecycle(first, first, true), false);
});

test('R6.9 a direct assignment waits for an application lock held by another operation', async (t) => {
  const f = await fixture(t);
  const key = f.tenant.id + ':' + f.app.id;
  const locks = f.worker.deployment.locks;
  const validation = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const assignment = { target: 'allUsers', intent: 'required', deadlineDays: 0 };
  t.mock.method(f.graph, 'validateGroups', async () => {
    validation.resolve();
    await finish.promise;
    throw Error('Fixture ended the in-flight group validation');
  });
  const holder = f.worker.deployment
    .assign(f.tenant, f.publication, assignment, new Date(f.now()))
    .catch((error) => error);
  await Promise.race([
    validation.promise,
    holder.then(() => assert.fail('Assignment did not acquire its lock')),
  ]);
  try {
    assert.ok(locks.has(key));
    const job = f.worker.enqueue(
      'assign',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        publicationId: f.publication.id,
        assignment,
      },
      'operator',
    );
    for (let i = 0; i < 2; i++) {
      await f.worker.run(f.get(job));
      assert.equal(f.get(job).status, 'queued', f.get(job).error);
      f.advance(24 * hour);
    }
    assert.equal(f.fake.writes.length, 0);
  } finally {
    finish.resolve();
    assert.match((await holder).message, /in-flight group validation/);
  }
  assert.equal(locks.has(key), false);
});

for (const [status, responseBodyFails] of [
  [403, false],
  [403, true],
  [429, false],
]) {
  test(`R7.1 activation HTTP ${status} preserves only uncertain attempts (body failure: ${responseBodyFails})`, async (t) => {
    const f = await fixture(t);
    const job = await f.queue();
    const fetch = globalThis.fetch;
    let reject = true;
    t.mock.method(globalThis, 'fetch', (url, request) =>
      request.method === 'PATCH' && reject
        ? responseBodyFails
          ? new Response(
              new ReadableStream({
                start(stream) {
                  stream.error(Error('Body unavailable'));
                },
              }),
              { status },
            )
          : Response.json({ error: { message: 'Fixture rejection' } }, { status })
        : fetch(url, request),
    );
    await f.worker.run(job);
    const stopped = f.get(job);
    if (status === 429 || responseBodyFails) {
      assert.ok(stopped.activationAttemptedAt);
      assert.equal(stopped.activationRejectedAt, undefined);
      return;
    }
    assert.equal(stopped.status, 'failed');
    assert.equal(stopped.activationAttemptedAt, undefined);
    if (f.service.recovery) {
      assert.ok(stopped.activationRejectedAt);
      assert.equal(stopped.activationRejectedStatus, 403);
    }
    reject = false;
    await f.worker.run(f.service.retry(f.tenant, job.id, 'operator'));
    assert.equal(f.get(job).status, 'succeeded', f.get(job).error);
    assert.equal(f.fake.writes.filter((write) => write.method === 'PATCH').length, 1);
  });
}

for (const [phase, status] of [
  ['write', 403],
  ['read', 403],
  ['write', 408],
  ['write', 429],
  ['write', 503],
  [undefined, 403],
]) {
  test(`R8.3 staging ${phase} ${status} keeps the upload attempt`, async (t) => {
    const f = await fixture(t);
    const job = await f.queue();
    const runner = f.worker.runner;
    t.mock.method(f.worker, 'runner', async (...args) => {
      if (args[1] !== 'StageUpdate') return runner(...args);
      throw Object.assign(Error('Package staging response'), {
        httpStatus: status,
        ...(phase ? { details: { phase, responseReceived: true } } : {}),
      });
    });
    await f.worker.run(job);
    const recorded = f.get(job);
    assert.equal(recorded.uploadAttempted, true);
    assert.equal(recorded.stagingRejectedStatus, undefined);
    assert.equal(f.fake.writes.length, 0);
  });
}

test('R8.1 a workflow seen after staging stops replacement until Continue update', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const runner = f.worker.runner;
  let flow;
  t.mock.method(f.worker, 'runner', async (...args) => {
    const staged = await runner(...args);
    if (args[1] === 'StageUpdate')
      flow = f.store.put('deploymentFlow', {
        tenantId: f.tenant.id,
        recipeId: f.recipe.id,
        status: 'active',
        createdAt: new Date(f.now() - minute).toISOString(),
      });
    return staged;
  });
  await f.worker.run(job);
  assert.ok(flow);
  assert.equal(f.app.committedContentVersion, '1');
  f.store.put('deploymentFlow', { ...flow, status: 'completed' });
  f.advance(2 * minute);
  const next = f.get(job);
  if (next.status === 'queued') await f.worker.run(next);
  assert.equal(f.app.committedContentVersion, '1');
  assert.equal(f.get(job).status, 'failed');
  assert.doesNotThrow(() => f.service.assertAvailable(f.tenant.id, f.app.id, f.recipe.id));
  await f.worker.run(f.service.retry(f.tenant, job.id, 'operator'));
  assert.equal(f.app.committedContentVersion, '2');
});

test('R8.1 startup recovery stops an already deferred staged replacement', async (t) => {
  const f = await fixture(t);
  const queued = await f.queue();
  const stagedUpdate = await f.runner('.', 'StageUpdate', {});
  const code = 'PACKAGE_REVISION_ROLLOUT_PENDING';
  const message = 'Finish the existing rollout first.';
  const job = f.store.put('job', {
    ...queued,
    uploadAttempted: true,
    stagedUpdate,
    stagingCompletedAt: new Date(f.now()).toISOString(),
    waitReason: 'deliveryDeferred',
    code,
    message,
    lifecycleWaitKey: lifecycleWaitKey({ code, message }),
  });
  await f.sweep();
  assert.equal(f.get(job).status, 'interrupted');
  await f.worker.run(f.get(job));
  assert.equal(f.app.committedContentVersion, '1');
});

test('R8b an assignment conflict after staging stops the replacement without a PATCH', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const runner = f.worker.runner;
  let blocker;
  t.mock.method(f.worker, 'runner', async (...args) => {
    const result = await runner(...args);
    if (args[1] === 'StageUpdate')
      blocker = f.store.put('job', {
        tenantId: f.tenant.id,
        kind: 'assign',
        status: 'queued',
        createdAt: new Date(f.now() - minute).toISOString(),
        payload: { recipeId: f.recipe.id },
      });
    return result;
  });
  await f.worker.run(job);
  assert.equal(f.get(job).code, 'PACKAGE_REVISION_JOB_PENDING');
  f.store.put('job', { ...blocker, status: 'succeeded' });
  f.advance(2 * minute);
  await f.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'failed');
  assert.equal(f.fake.writes.length, 0);
  assert.equal(f.app.committedContentVersion, '1');
});

test('R9.5 the sweep leaves a 0.54.1 staged connection wait queued', async (t) => {
  const f = await fixture(t);
  const job = await legacyCheckpoint(f, {
    status: 'queued',
    startedAt: undefined,
    finishedAt: undefined,
    error: undefined,
    waitReason: 'deliveryDeferred',
    code: 'WRITE_CONNECTION_WAIT',
    message:
      'The Intune connection needs attention. Check the connection before delivery continues.',
    notBefore: new Date(f.now() + minute).toISOString(),
  });
  await f.sweep();
  assert.equal(f.get(job).status, 'queued');
});

test('R8b the sweep leaves a staged legacy 409 wait queued with a lifecycle key', async (t) => {
  const f = await fixture(t);
  const queued = await f.queue();
  const stagedUpdate = await f.runner('.', 'StageUpdate', {});
  const code = 'VERSION_TRANSITION_PENDING';
  const message = 'A version transition protects this app/profile.';
  const job = f.store.put('job', {
    ...queued,
    uploadAttempted: true,
    stagedUpdate,
    stagingCompletedAt: new Date(f.now()).toISOString(),
    waitReason: 'deliveryDeferred',
    code,
    message,
    lifecycleWaitKey: lifecycleWaitKey({ code, message }),
  });
  await f.sweep();
  assert.equal(f.get(job).status, 'queued');
});

test('R8.1 a waiting verification stays stopped and the sweep can verify it', async (t) => {
  const f = await fixture(t);
  const job = await stagedJob(f);
  await f.worker.run(f.service.retry(f.tenant, job.id, 'operator'));
  assert.equal(f.get(job).status, 'failed');
  assert.ok(f.get(job).replacementRecovery?.checkingActivation);
  Object.assign(f.app, job.stagedUpdate.patch);
  f.advance(minute);
  await f.sweep();
  assert.equal(f.get(job).status, 'recovered');
  assert.equal(f.fake.writes.length, 0);
});

test('R8.4 Cancel warns when an activation applies after its response is lost', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const fetch = globalThis.fetch;
  let apply;
  t.mock.method(globalThis, 'fetch', (url, request) => {
    if (request.method !== 'PATCH') return fetch(url, request);
    apply = () => fetch(url, request);
    throw Error('Connection reset after sending the PATCH');
  });
  await f.worker.run(job);
  assert.ok(f.get(job).activationAttemptedAt);
  assert.equal(f.app.committedContentVersion, '1');
  const cancelled = await f.service.cancel(f.tenant, job.id);
  await apply();
  assert.equal(f.app.committedContentVersion, '2');
  assert.equal(cancelled.status, 'cancelled');
  assert.doesNotMatch(cancelled.error, /package remains active/);
  assert.match(cancelled.error, /may change to the staged package.*Check the app in Intune/);
  assert.equal(cancelled.replacementRecovery.notice, true);
});

test('R7.2 an uncertain activation needs two missing reads five minutes apart', async (t) => {
  const f = await fixture(t);
  const job = await stagedJob(f, { activationAcceptedAt: new Date(f.now()).toISOString() });
  const fetch = globalThis.fetch;
  let reads = 0;
  t.mock.method(globalThis, 'fetch', (url, request) => {
    if (request.method !== 'GET' || !url.pathname.endsWith('/' + f.app.id))
      return fetch(url, request);
    reads++;
    return Response.json({ error: { message: 'App temporarily missing' } }, { status: 404 });
  });
  await f.sweep();
  assert.equal(f.get(job).status, 'failed');
  assert.equal(reads, 1);
  f.advance(minute);
  await f.sweep();
  assert.equal(f.get(job).status, 'failed');
  f.advance(4 * minute);
  await f.sweep();
  assert.equal(f.get(job).replacementRecovery?.outcome, 'app-missing');
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(f.fake.writes.length, 0);
});

for (const missingFinishedAt of [false, true]) {
  test(`R7.3 the 0.54.1 staging checkpoint observes activation for six hours (no finishedAt: ${missingFinishedAt})`, async (t) => {
    const f = await fixture(t);
    const job = await legacyCheckpoint(f, missingFinishedAt ? { finishedAt: undefined } : {});
    await f.sweep();
    assert.equal(f.get(job).status, 'failed');
    assert.equal(f.get(job).replacementRecovery?.checkingActivation, true);
    f.advance(5 * hour);
    await f.sweep();
    assert.equal(f.get(job).status, 'failed');
    f.advance(hour);
    await f.sweep();
    assert.equal(f.get(job).replacementRecovery?.outcome, 'different-content');
    assert.equal(f.fake.writes.length, 0);
  });
}

for (const path of ['worker', 'sweep', 'cancel']) {
  test(`R7.4 ${path} finalises verified content despite a broken update-health link`, async (t) => {
    const f = await fixture(t);
    const effects = t.mock.method(f.worker.updateHealthFixes, 'publicationApplied', () => {
      throw Error('Fixture broken fix reference');
    });
    const job = path === 'worker' ? await f.queue() : await stagedJob(f);
    if (path !== 'worker') Object.assign(f.app, job.stagedUpdate.patch);
    if (path === 'worker') await f.worker.run(job);
    if (path === 'sweep') await f.sweep();
    if (path === 'cancel') await f.service.cancel(f.tenant, job.id);
    assert.equal(f.get(job).status, path === 'worker' ? 'succeeded' : 'recovered');
    assert.equal(f.store.get('publication', f.publication.id).buildId, f.build.id);
    assert.equal(f.get(job).replacementRecovery?.failure?.phase, 'fix-verification');
    await f.sweep();
    assert.equal(effects.mock.callCount(), 1);
  });
}

test('R7.5 an older direct assignment ignores a newer queued replacement', async (t) => {
  const f = await fixture(t);
  const replacement = await f.queue();
  const assignment = f.worker.enqueue(
    'assign',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      publicationId: f.publication.id,
      assignment: { target: 'allUsers', intent: 'required', deadlineDays: 0 },
    },
    'operator',
  );
  f.advance(minute);
  f.store.put('job', { ...replacement, createdAt: new Date(f.now()).toISOString() });
  await f.worker.run(assignment);
  assert.equal(
    f.get(assignment).status,
    'succeeded',
    f.get(assignment).message || f.get(assignment).error,
  );
});

for (const status of ['planned', 'active', 'paused'])
  test(`R7.7 an older assignment can make its turn ahead of a ${status} transition only before writes`, async (t) => {
    const f = await fixture(t);
    for (const writing of [false, true]) {
      const assignment = f.worker.enqueue(
        'assign',
        f.tenant.id,
        {
          recipeId: f.recipe.id,
          publicationId: f.publication.id,
          assignment: { target: 'allUsers', intent: 'required', deadlineDays: 0 },
        },
        'operator',
      );
      f.advance(minute);
      const plan = f.store.put('versionTransition', {
        tenantId: f.tenant.id,
        recipeId: f.recipe.id,
        sourceAppId: f.app.id,
        directoryId: f.tenant.directoryId,
        status,
        expiresAt: new Date(f.now() + hour).toISOString(),
        createdAt: new Date(f.now()).toISOString(),
        steps: writing ? [{ status: 'running' }] : [],
        rings: [],
      });
      await f.worker.run(assignment);
      assert.equal(
        f.get(assignment).status,
        writing || status === 'paused' ? 'queued' : 'succeeded',
      );
      f.store.remove('versionTransition', plan.id, f.tenant.id);
    }
  });

test('R7.5 every worker guard enters by a requester-scoped dispatch or a mounted adapter', async (t) => {
  const { currentLifecycleRequester } = await import('../server/lifecycle-conflicts.js');
  const f = await fixture(t);
  const server = new URL('../server/', import.meta.url);
  const read = (file) => readFileSync(new URL(file, server), 'utf8');
  const calls = new Map(
    readdirSync(server)
      .filter((file) => file.endsWith('.js'))
      .map((file) => [file, read(file)]),
  );
  const entry = /\.runJob\s*\(/g;
  assert.deepEqual(
    [...calls].flatMap(([file, source]) => [...source.matchAll(entry)].map(() => file)),
    ['worker.js', 'worker.js'],
  );
  const guard =
    /\b(?:assertLifecycleAvailable|configurationGuard|packageRevisionBaseGuard)\s*\)?\s*(?:\?\.)?\(/g;
  const guardSites = [...calls]
    .filter(([, source]) => [...source.matchAll(guard)].length)
    .map(([file]) => file);
  assert.deepEqual(guardSites.sort(), [
    'assignment-controls.js',
    'assignment-inheritance.js',
    'automatic-rings.js',
    'automation-api.js',
    'deployment.js',
    'guided-deployment.js',
    'handover-recovery.js',
    'index.js',
    'installer-families.js',
    'inventory.js',
    'msp-management.js',
    'package-revisions.js',
    'profile-dependencies.js',
    'ring-retirement.js',
    'worker.js',
  ]);
  const index = calls.get('index.js');
  assert.match(index, /deployment\.assertLifecycleAvailable = checkDeploymentLifecycle/);
  assert.match(
    index,
    /(?:assignmentControls|deployment)\.configurationGuard = baseLifecycleGuard/g,
  );
  assert.match(index, /options\.requester\s*\?\?\s*currentLifecycleRequester\(\)/);
  assert.match(index, /requester\s*=\s*currentLifecycleRequester\(\)/);
  const checkJob = t.mock.method(f.worker, 'runJob', async (job) => {
    await Promise.resolve();
    assert.deepEqual(currentLifecycleRequester(), job.payload.lifecycleOrder || job);
  });
  await f.worker.run(await f.queue());
  for (const kind of ['assign', 'publish', 'handover', 'retire', 'build', 'discover']) {
    const job = f.store.put('job', {
      kind,
      tenantId: f.tenant.id,
      payload: { recipeId: f.recipe.id },
    });
    await f.worker.run(job);
  }
  assert.equal(checkJob.mock.callCount(), 7);
  assert.equal(currentLifecycleRequester(), undefined);
});

test('R7.9 resuming the same paused transition starts a new refresh wait', async (t) => {
  const f = await fixture(t);
  const op = await refresh(f);
  const plan = f.store.put('versionTransition', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    sourceAppId: f.app.id,
    directoryId: f.tenant.directoryId,
    status: 'paused',
    steps: [],
  });
  await f.contentRefreshRevisions.tick();
  f.advance(7 * hour);
  f.store.put('versionTransition', { ...plan, status: 'active' });
  await f.contentRefreshRevisions.tick();
  const row = f.store.get('contentRefreshOperation', op.id).publications[0];
  assert.equal(row.status, 'waiting');
  assert.equal(row.lifecycleWait.startedAt, f.now());
  assert.equal(row.lifecycleWait.systemStartedAt, f.now());
  assert.equal(Date.parse(row.retryAt), f.now() + minute);
});

test('R7.10 delivery attention opens the campaign and version transition by ID', async (t) => {
  const f = await fixture(t);
  f.advance(7 * hour);
  const campaign = f.store.put('campaign', { status: 'active' });
  const target = f.store.put('campaignTarget', {
    tenantId: f.tenant.id,
    campaignId: campaign.id,
    recipeId: f.recipe.id,
    status: 'running',
  });
  for (const [details, id, href] of [
    [
      { campaignId: campaign.id, workflowId: target.id },
      campaign.id,
      '#customers/app-sets?campaign=',
    ],
    [
      { transitionId: 'target-transition', status: 'paused' },
      'target-transition',
      '#transitions?transition=',
    ],
  ]) {
    const job = f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'publish',
      status: 'queued',
      origin: 'automatic',
      payload: { recipeId: f.recipe.id },
      details,
      waitReason: 'deliveryDeferred',
      lifecycleWaitStartedAt: f.now() - 7 * hour,
    });
    const action = new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .find((entry) => entry.id === 'delivery-wait:' + job.id)?.action;
    assert.equal(action?.type, 'page');
    assert.equal(action.id, id);
    assert.equal(action.href, href + id);
  }
});

test('R10.1a version transition defers before first write on unresolved source activation then completes', async (t) => {
  const f = await fixture(t);
  const pilotGroup = randomUUID();
  const broadGroup = randomUUID();
  f.fake.relations.set(f.tenant.id + ':' + f.app.id, []);
  f.fake.assignments.set(f.tenant.id + ':' + f.app.id, [
    {
      id: randomUUID(),
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: pilotGroup },
      settings: { notifications: 'showAll' },
    },
    {
      id: randomUUID(),
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: broadGroup },
      settings: { notifications: 'showAll' },
    },
  ]);
  // Target publication for version 2.0.0 on the same deployment line.
  const targetApp = f.fake.add(f.tenant.id, randomUUID(), f.recipe.name);
  Object.assign(targetApp, {
    committedContentVersion: '1',
    displayVersion: '2.0.0',
    description: '',
    publisher: '',
  });
  f.app.description = 'Migrated description';
  f.fake.assignments.set(f.tenant.id + ':' + targetApp.id, []);
  f.fake.relations.set(f.tenant.id + ':' + targetApp.id, []);
  const targetPub = f.store.put('publication', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    buildId: f.build.id,
    version: '2.0.0',
    updatesOnly: true,
    appId: targetApp.id,
    configurationStatus: 'completed',
    createdAt: new Date(f.now()).toISOString(),
  });
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, request) => {
    if (
      request.method === 'GET' &&
      (url.pathname.endsWith('/categories') ||
        url.pathname.includes('/deviceEnrollmentConfigurations'))
    )
      return Response.json({ value: [] });
    return fetch(url, request);
  });
  // Unresolved activation on the source app present before transition preview.
  const unresolved = await stagedJob(f);
  const plan = await f.transitions.preview(
    f.tenant,
    {
      sourcePublicationId: f.publication.id,
      targetPublicationId: targetPub.id,
      rings: [
        {
          name: 'Pilot',
          intent: 'required',
          target: 'groups',
          groupIds: [pilotGroup],
          excludeGroupIds: [],
          delayHours: 0,
          deadlineDays: 0,
          requireApproval: false,
        },
        {
          name: 'Broad',
          intent: 'required',
          target: 'groups',
          groupIds: [broadGroup],
          excludeGroupIds: [],
          delayHours: 0,
          deadlineDays: 0,
          requireApproval: false,
        },
      ],
    },
    'operator',
  );
  f.transitions.control(f.tenant, plan.id, 'start', 'operator');
  const deferred = await f.transitions.advance(f.tenant, plan.id);
  assert.equal(deferred.status, 'active');
  assert.equal(deferred.code, 'PACKAGE_REVISION_PENDING');
  assert.equal(f.fake.writes.length, 0);
  assert.equal(f.fake.assignments.get(f.tenant.id + ':' + targetApp.id).length, 0);
  assert.equal(f.fake.assignments.get(f.tenant.id + ':' + f.app.id).length, 2);

  // Settle the unresolved activation on the source app, then advance both rings normally.
  Object.assign(f.app, unresolved.stagedUpdate.patch);
  await f.sweep();
  assert.equal(f.get(unresolved).status, 'recovered');
  f.advance(2 * minute);
  await f.transitions.advance(f.tenant, plan.id);
  await f.transitions.advance(f.tenant, plan.id);
  const finished = f.store.get('versionTransition', plan.id, f.tenant.id);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(f.fake.assignments.get(f.tenant.id + ':' + f.app.id).length, 0);
  assert.equal(f.fake.assignments.get(f.tenant.id + ':' + targetApp.id).length, 2);
});

test('R10.1b app removal sends one DELETE and records deleted with an unresolved activation', async (t) => {
  const f = await fixture(t);
  f.fake.relations.set(f.tenant.id + ':' + f.app.id, []);
  f.fake.assignments.set(f.tenant.id + ':' + f.app.id, []);
  // App removal is an explicit operator action that deletes the app and is deliberately outside the activation guard (matching 0.54.1).
  const unresolved = await stagedJob(f);
  const fetch = globalThis.fetch;
  let deletes = 0;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (request.method === 'DELETE' && url.pathname.endsWith('/mobileApps/' + f.app.id)) {
      deletes++;
      f.fake.appsByTenant.delete(f.tenant.id + ':' + f.app.id);
      return Response.json({});
    }
    return fetch(url, request);
  });
  const preview = await f.removal.preview(f.tenant, f.app.id, { manual: true });
  assert.deepEqual(preview.reasons, []);
  const removed = await f.removal.remove(
    f.tenant,
    f.app.id,
    { revision: preview.revision, confirmAppId: f.app.id },
    'operator',
    { manual: true },
  );
  assert.equal(removed.deleted, true);
  assert.equal(deletes, 1);
  assert.equal(f.store.get('appRemoval', f.tenant.id + ':' + f.app.id)?.status, 'deleted');
  // The unresolved replacement then closes as app-missing once two 404s at least 5 minutes apart confirm the app is gone.
  await f.sweep();
  assert.equal(f.get(unresolved).status, 'failed');
  f.advance(4 * minute);
  await f.sweep();
  assert.equal(f.get(unresolved).status, 'failed');
  f.advance(minute);
  await f.sweep();
  assert.equal(f.get(unresolved).status, 'cancelled');
  assert.equal(f.get(unresolved).replacementRecovery?.outcome, 'app-missing');
});

test('R10.2 Continue update accepts an intact 0.54.1 replacement and refuses a tampered one', async (t) => {
  const f = await fixture(t);
  const makeLegacyStopped = async () => {
    const queued = await f.queue();
    const {
      requestId,
      publicationId,
      appId,
      oldBuildId,
      oldContentVersion,
      directoryId,
      remoteRevision,
      reviewRevision,
    } = queued.payload.replacement;
    return f.stop(queued, {
      payload: {
        ...queued.payload,
        replacement: {
          requestId,
          publicationId,
          appId,
          oldBuildId,
          oldContentVersion,
          directoryId,
          remoteRevision,
          reviewRevision,
        },
      },
    });
  };
  // Tampered reviewRevision must be refused before staging.
  const tampered = await makeLegacyStopped();
  f.store.put('job', {
    ...tampered,
    payload: {
      ...tampered.payload,
      replacement: {
        ...tampered.payload.replacement,
        reviewRevision: '0'.repeat(64),
      },
    },
  });
  await f.worker.run(f.service.retry(f.tenant, tampered.id, 'operator'));
  assert.equal(f.get(tampered).status, 'failed');
  assert.equal(f.get(tampered).code, 'REPLACEMENT_IDENTITY_UNVERIFIED');
  assert.equal(f.calls.filter((c) => c.action === 'StageUpdate').length, 0);
  assert.equal(f.fake.writes.length, 0);
  await f.service.cancel(f.tenant, tampered.id);

  // Intact 0.54.1 record stages once on Continue and succeeds.
  const intact = await makeLegacyStopped();
  await f.worker.run(f.service.retry(f.tenant, intact.id, 'operator'));
  assert.equal(f.get(intact).status, 'succeeded', f.get(intact).error);
  assert.equal(f.calls.filter((c) => c.action === 'StageUpdate').length, 1);
  assert.equal(f.fake.writes.length, 1);
  assert.equal(f.store.get('publication', f.publication.id).buildId, f.build.id);
});

test('R10.3 closure evidence: 404-present-404 stays open, two 404s close, one positive read recovers', async (t) => {
  // Sequence 404 -> app present -> 404, six minutes apart, must stay open; second consecutive 404 closes.
  const f = await fixture(t);
  const job = f.stop(await f.queue());
  const fetch = globalThis.fetch;
  const responses = [404, 200, 404, 404];
  t.mock.method(globalThis, 'fetch', (url, request) => {
    if (request.method === 'GET' && url.pathname.endsWith('/' + f.app.id)) {
      const next = responses.shift();
      if (next === 404)
        return Response.json({ error: { message: 'App temporarily missing' } }, { status: 404 });
    }
    return fetch(url, request);
  });
  await f.sweep(); // T=0: 404
  assert.equal(f.get(job).status, 'failed');
  f.advance(6 * minute);
  await f.sweep(); // T=6m: app present (must clear earlier 404)
  assert.equal(f.get(job).status, 'failed');
  f.advance(6 * minute);
  await f.sweep(); // T=12m: 404 (fresh first 404, must NOT close)
  assert.equal(f.get(job).status, 'failed');
  f.advance(6 * minute);
  await f.sweep(); // T=18m: second consecutive 404 -> closes as app-missing
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(f.get(job).replacementRecovery?.outcome, 'app-missing');

  // One matching positive read immediately records recovered.
  const f2 = await fixture(t);
  const staged = await stagedJob(f2);
  Object.assign(f2.app, staged.stagedUpdate.patch);
  let appReads = 0;
  const fetch2 = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, request) => {
    if (request.method === 'GET' && url.pathname.endsWith('/' + f2.app.id)) appReads++;
    return fetch2(url, request);
  });
  await f2.sweep();
  assert.equal(appReads, 1);
  assert.equal(f2.get(staged).status, 'recovered');
  assert.equal(f2.store.get('publication', f2.publication.id).buildId, f2.build.id);
});

test('R10.4 active transition awaiting Broad-ring approval is operator-owned past 15 days', async (t) => {
  const f = await fixture(t);
  const replacement = await f.queue();
  const plan = f.store.put('versionTransition', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    sourceAppId: f.app.id,
    targetAppId: randomUUID(),
    directoryId: f.tenant.directoryId,
    status: 'active',
    createdAt: new Date(f.now() - minute).toISOString(),
    steps: [{ id: '0', status: 'completed', appId: f.app.id }],
    rings: [
      {
        name: 'Pilot',
        status: 'assigned',
        assignedAt: new Date(f.now() - minute).toISOString(),
        requireApproval: false,
      },
      {
        name: 'Broad',
        status: 'pending',
        requireApproval: true,
      },
    ],
  });
  await f.worker.run(replacement);
  const waiting = f.get(replacement);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.code, 'VERSION_TRANSITION_PENDING');
  assert.equal(waiting.details?.transitionId, plan.id);
  f.advance(15 * 24 * hour);
  await f.sweep();
  assert.equal(f.get(replacement).status, 'queued');
  await f.worker.run(f.get(replacement));
  assert.equal(f.get(replacement).status, 'queued');
});

test('R10.5 deferred ordinary automatic upload stops after 14 days (90-day scenario), raises attention, and stays re-deliverable', async (t) => {
  const f = await fixture(t);
  const blocker = await f.queue();
  f.advance(minute);
  const upload = f.worker.enqueue(
    'publish',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      automatic: true,
      updatesOnly: true,
    },
    'automatic',
  );
  await f.worker.run(upload);
  assert.equal(f.get(upload).status, 'queued');
  assert.equal(f.get(upload).details?.blockingJobId, blocker.id);
  // Advance across 90 simulated days behind the same identified replacement.
  for (let day = 1; day <= 90; day++) {
    f.advance(24 * hour);
    await f.sweep();
    if (f.get(upload).status === 'queued') await f.worker.run(f.get(upload));
  }
  const stopped = f.get(upload);
  assert.equal(stopped.status, 'failed');
  assert.equal(stopped.uploadAttempted, false);
  assert.match(stopped.error, /14 days/i);
  assert.match(stopped.error, /Blocking job: package update/i);
  assert.equal(stopped.details?.blockingJobId, blocker.id);
  const alert = new Attention(f.store, { now: f.now })
    .forTenant(f.tenant.id)
    .find((item) => item.id === `job:${upload.id}`);
  assert.ok(alert, 'Expected attention item for expired deferred upload');
  // Pre-write automatic upload must remain eligible for re-delivery by discovery once blocker clears.
  await f.service.cancel(f.tenant, blocker.id);
  f.store.put('subscription', {
    id: `${f.tenant.id}:${f.recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    paused: false,
    updatePurpose: 'update',
  });
  const requeued = f.worker.queueAutomaticUploads(
    f.tenant,
    f.recipe,
    f.build,
    [{ updatesOnly: true, published: null }],
    'automatic',
  );
  assert.equal(requeued.length, 1);

  // A staged-but-unactivated queued replacement behind a system-owned blocker also closes at 14 days.
  const f2 = await fixture(t);
  const stagedQueued = await f2.queue();
  const stagedUpdate = await f2.runner('.', 'StageUpdate', {});
  const lockKey = `${f2.tenant.id}:${f2.app.id}`;
  f2.worker.deployment.locks.add(lockKey);
  t.after(() => f2.worker.deployment.locks.delete(lockKey));
  const stagedWait = f2.store.put('job', {
    ...stagedQueued,
    stagedUpdate,
    uploadAttempted: true,
    stagingCompletedAt: new Date(f2.now()).toISOString(),
  });
  await f2.worker.run(stagedWait);
  assert.equal(f2.get(stagedWait).status, 'queued');
  f2.advance(14 * 24 * hour);
  await f2.sweep();
  assert.equal(f2.get(stagedWait).status, 'queued');
  await f2.worker.run(f2.get(stagedWait));
  assert.equal(f2.get(stagedWait).status, 'interrupted');
  assert.equal(f2.get(stagedWait).replacementRecovery?.verificationOnly, true);
  await f2.sweep();
  assert.equal(f2.get(stagedWait).status, 'cancelled');
  assert.equal(f2.get(stagedWait).replacementRecovery?.outcome, 'lifecycle-wait-ended');
});

test('R10.6 staged replacement without dispatched activation closes on same-line supersession', async (t) => {
  const f = await fixture(t);
  const queued = await f.queue();
  const stagedUpdate = await f.runner('.', 'StageUpdate', {});
  const stopped = f.stop(queued, {
    stagedUpdate,
    uploadAttempted: true,
    stagingCompletedAt: new Date(f.now()).toISOString(),
  });
  // Publish a newer version on the same deployment line after the replacement was queued.
  f.advance(minute);
  const newerApp = f.fake.add(f.tenant.id, randomUUID(), f.recipe.name);
  f.store.put('publication', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    buildId: f.build.id,
    version: '2.0.0',
    updatesOnly: true,
    appId: newerApp.id,
    configurationStatus: 'completed',
    createdAt: new Date(f.now()).toISOString(),
  });
  // Sweep closes the staged-but-unactivated replacement locally.
  await f.sweep();
  assert.equal(f.get(stopped).status, 'cancelled');
  assert.equal(f.get(stopped).replacementRecovery?.outcome, 'superseded');
  assert.equal(f.fake.writes.length, 0);
  assert.throws(() => f.service.retry(f.tenant, stopped.id, 'operator'));

  // Continue BEFORE sweep also cancels the staged-but-unactivated replacement with zero PATCHes.
  const f1b = await fixture(t);
  const queued1b = await f1b.queue();
  const staged1b = f1b.stop(queued1b, {
    stagedUpdate: await f1b.runner('.', 'StageUpdate', {}),
    uploadAttempted: true,
    stagingCompletedAt: new Date(f1b.now()).toISOString(),
  });
  f1b.advance(minute);
  f1b.store.put('publication', {
    id: randomUUID(),
    tenantId: f1b.tenant.id,
    recipeId: f1b.recipe.id,
    buildId: f1b.build.id,
    version: '2.0.0',
    updatesOnly: true,
    appId: randomUUID(),
    configurationStatus: 'completed',
    createdAt: new Date(f1b.now()).toISOString(),
  });
  await f1b.worker.run(f1b.service.retry(f1b.tenant, staged1b.id, 'operator'));
  assert.equal(f1b.get(staged1b).status, 'interrupted');
  assert.equal(f1b.get(staged1b).replacementRecovery?.verificationOnly, true);
  assert.equal(f1b.fake.writes.length, 0);
  await f1b.sweep();
  assert.equal(f1b.get(staged1b).status, 'cancelled');
  assert.equal(f1b.get(staged1b).replacementRecovery?.outcome, 'superseded');
  assert.equal(f1b.fake.writes.length, 0);

  // Contrast: a replacement with a dispatched, not rejected activation stays exempt for verification.
  const f2 = await fixture(t);
  const dispatched = await stagedJob(f2);
  f2.advance(minute);
  f2.store.put('publication', {
    id: randomUUID(),
    tenantId: f2.tenant.id,
    recipeId: f2.recipe.id,
    buildId: f2.build.id,
    version: '2.0.0',
    updatesOnly: true,
    appId: randomUUID(),
    configurationStatus: 'completed',
    createdAt: new Date(f2.now()).toISOString(),
  });
  await f2.sweep();
  assert.equal(f2.get(dispatched).status, 'failed');
  assert.equal(f2.get(dispatched).replacementRecovery?.checkingActivation, true);
});

test('R10.7 Continue at 5h 59m does not advance the activation verification window', async (t) => {
  const f = await fixture(t);
  const job = await stagedJob(f);
  const firstAt = f.now();
  await f.sweep();
  assert.equal(f.get(job).status, 'failed');
  assert.equal(f.get(job).replacementRecovery?.verificationObservation?.firstAt, firstAt);
  // Operator continues 5 h 59 min after first observation.
  f.advance(5 * hour + 59 * minute);
  await f.worker.run(f.service.retry(f.tenant, job.id, 'operator'));
  const afterContinue = f.get(job);
  assert.equal(afterContinue.status, 'failed');
  assert.equal(afterContinue.replacementRecovery?.verificationObservation?.firstAt, firstAt);
  assert.equal(Date.parse(afterContinue.replacementRecovery?.notBefore), firstAt + 6 * hour);
  assert.equal(f.fake.writes.length, 0);
  // One minute later (at exact 6h deadline), sweep closes it without another 6h wait.
  f.advance(minute);
  await f.sweep();
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(f.get(job).replacementRecovery?.outcome, 'different-content');
  assert.equal(f.fake.writes.length, 0);
});

test('R10.8a the attention clock follows one application lock across successive holders', async (t) => {
  const f = await fixture(t);
  const key = `${f.tenant.id}:${f.app.id}`;
  const locks = f.worker.deployment.locks;
  const assignment = f.worker.enqueue(
    'assign',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      publicationId: f.publication.id,
      assignment: { target: 'allUsers', intent: 'required', deadlineDays: 0 },
    },
    'operator',
  );
  const start = f.now();
  const holders = [];
  // Three holders take turns: the lock is never free when the assignment runs.
  for (let i = 0; i < 3; i++) {
    locks.add(key);
    try {
      await f.worker.run(f.get(assignment));
    } finally {
      locks.delete(key);
    }
    const job = f.get(assignment);
    holders.push(job);
    assert.equal(job.status, 'queued');
    // Back-off and the 14-day wait start again for each holder.
    assert.equal(job.lifecycleWaitStartedAt, f.now());
    assert.equal(Date.parse(job.notBefore), f.now() + minute);
    // The visible wait keeps the time the application was first found locked.
    assert.equal(job.lifecycleAttentionStartedAt, start);
    f.advance(3 * hour);
  }
  assert.equal(new Set(holders.map((job) => job.lifecycleWaitKey)).size, 3);
  const item = new Attention(f.store, { now: f.now })
    .forTenant(f.tenant.id)
    .find((row) => row.id === 'delivery-wait:' + assignment.id);
  assert.ok(item, 'A wait behind successive lock holders reaches attention after 6 hours');
  assert.equal(item.since, new Date(start).toISOString());
});

test('R10.8 direct assignment starts a fresh wait and 1-minute back-off for a new lock holder', async (t) => {
  const f = await fixture(t);
  const key = `${f.tenant.id}:${f.app.id}`;
  const locks = f.worker.deployment.locks;
  const assignment = f.worker.enqueue(
    'assign',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      publicationId: f.publication.id,
      assignment: { target: 'allUsers', intent: 'required', deadlineDays: 0 },
    },
    'operator',
  );
  // First lock holder.
  locks.add(key);
  try {
    await f.worker.run(assignment);
  } finally {
    locks.delete(key);
  }
  const first = f.get(assignment);
  assert.equal(first.status, 'queued');
  assert.ok(first.details?.lockToken, 'First lock conflict must carry holder token');
  assert.equal(first.lifecycleWaitStartedAt, f.now());
  assert.equal(Date.parse(first.notBefore), f.now() + minute);

  // Ten hours later, a different lock holder holds the lock.
  f.advance(10 * hour);
  locks.add(key);
  try {
    await f.worker.run(f.get(assignment));
  } finally {
    locks.delete(key);
  }
  const second = f.get(assignment);
  assert.equal(second.status, 'queued');
  assert.ok(second.details?.lockToken, 'Second lock conflict must carry holder token');
  assert.notEqual(second.details.lockToken, first.details.lockToken);
  assert.notEqual(second.lifecycleWaitKey, first.lifecycleWaitKey);
  assert.equal(second.lifecycleWaitStartedAt, f.now());
  assert.equal(Date.parse(second.notBefore), f.now() + minute);

  // Every other app-lock conflict site also includes the holder's lockToken.
  locks.add(key);
  try {
    const token = locks.token(key);
    assert.ok(token);
    await assert.rejects(
      f.worker.deployment.setDependencies(
        f.tenant,
        f.app.id,
        { dependencies: [], revision: '0'.repeat(64) },
        'operator',
      ),
      (err) => err.details?.lockToken === token && err.lifecycleLock === true,
    );
    t.mock.method(f.worker.intuneConfiguration, 'binding', () => ({ id: 'binding' }));
    await assert.rejects(
      f.worker.intuneConfiguration.applyPublication(f.tenant, f.publication),
      (err) => err.details?.lockToken === token && err.lifecycleLock === true,
    );
    const buildWithPolicy = {
      ...f.build,
      recipe: {
        ...f.recipe,
        installerPolicy: {
          restartBehavior: 'suppress',
          returnCodes: [
            { returnCode: 0, type: 'success' },
            { returnCode: 1618, type: 'retry' },
          ],
          allowAvailableUninstall: false,
        },
      },
    };
    await assert.rejects(
      f.assignmentControls.applyPublication(f.tenant, f.publication, buildWithPolicy),
      (err) => err.details?.lockToken === token && err.lifecycleLock === true,
    );
    f.store.put('subscription', {
      id: `${f.tenant.id}:${f.recipe.id}`,
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      enabled: true,
      autoPublish: true,
      paused: false,
      assignmentMode: 'inherit',
      inheritancePolicyId: 'policy-1',
    });
    const successor = f.store.put('publication', {
      ...f.publication,
      id: randomUUID(),
      appId: randomUUID(),
      version: '2.0.0',
      assignmentsInheritedAt: new Date(f.now()).toISOString(),
    });
    await assert.rejects(
      f.worker.assignmentInheritance.runHandover(f.tenant, {
        payload: {
          recipeId: f.recipe.id,
          publicationId: successor.id,
          previousPublicationId: f.publication.id,
          policyId: 'policy-1',
        },
      }),
      (err) => err.details?.lockToken === token && err.lifecycleLock === true,
    );
  } finally {
    locks.delete(key);
  }
});

test('R11.1a automatic upload waiting on an operator-owned upload stays queued past 15 days', async (t) => {
  const f = await fixture(t);
  f.store.put('subscription', {
    id: `${f.tenant.id}:${f.recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    paused: false,
    updatePurpose: 'update',
  });
  const earlier = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    payload: {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      automatic: true,
      updatesOnly: true,
      directoryId: f.tenant.directoryId,
      publicationKey: randomUUID(),
    },
    uploadAttempted: true,
    uploadAttemptedAt: new Date(f.now() - hour).toISOString(),
    uploadDirectoryId: f.tenant.directoryId,
    uploadReconciliation: { state: 'operator', reason: 'Ambiguous Intune match' },
    error: 'Review the earlier upload in Intune.',
    createdAt: new Date(f.now() - hour).toISOString(),
    finishedAt: new Date(f.now() - hour).toISOString(),
  });
  const upload = f.worker.enqueue(
    'publish',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      automatic: true,
      updatesOnly: true,
      directoryId: f.tenant.directoryId,
      publicationKey: randomUUID(),
    },
    'automatic',
  );
  await f.worker.run(upload);
  assert.equal(f.get(upload).status, 'queued');
  assert.equal(f.get(upload).code, 'UPLOAD_OPERATION_PENDING');
  assert.equal(f.get(upload).details?.blockingJobId, earlier.id);

  f.advance(15 * 24 * hour);
  await f.worker.run(f.get(upload));
  assert.equal(f.get(upload).status, 'queued');
  const alert = new Attention(f.store, { now: f.now })
    .forTenant(f.tenant.id)
    .find((item) => item.id === `delivery-wait:${upload.id}`);
  assert.ok(alert, 'Expected 6-hour attention item naming the blocking upload');
  assert.equal(alert.action.id, earlier.id);
});

test('R11.1b inherited assignment waiting on a rollout awaiting approval stays queued past 15 days', async (t) => {
  const f = await fixture(t);
  const successorApp = f.fake.add(f.tenant.id, randomUUID(), f.recipe.name);
  Object.assign(successorApp, { committedContentVersion: '1', displayVersion: '2.0.0' });
  const successor = f.store.put('publication', {
    ...f.publication,
    id: randomUUID(),
    appId: successorApp.id,
    version: '2.0.0',
    createdAt: new Date(f.now()).toISOString(),
  });
  f.store.put('subscription', {
    id: `${f.tenant.id}:${f.recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    paused: false,
    assignmentMode: 'inherit',
    inheritancePolicyId: 'policy-1',
    inheritanceBehavior: 'preserve',
    inheritanceDirectoryId: f.tenant.directoryId,
    inheritanceSources: { update: f.publication.id },
  });
  const rollout = f.store.put('rollout', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: f.app.id,
    status: 'active',
    version: f.publication.version,
    createdAt: new Date(f.now() - hour).toISOString(),
    rings: [
      {
        name: 'Pilot',
        status: 'assigned',
        assignedAt: new Date(f.now() - minute).toISOString(),
        delayHours: 0,
        requireApproval: false,
      },
      {
        name: 'Broad',
        status: 'pending',
        delayHours: 0,
        requireApproval: true,
      },
    ],
  });
  const job = f.worker.enqueue(
    'assign',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      publicationId: successor.id,
      automatic: true,
      directoryId: f.tenant.directoryId,
      inheritance: {
        sourcePublicationId: f.publication.id,
        policyId: 'policy-1',
        directoryId: f.tenant.directoryId,
        line: 'update',
        behavior: 'preserve',
        updatesOnly: true,
      },
    },
    'automatic',
  );
  await f.worker.run(job);
  assert.equal(f.get(job).status, 'queued', f.get(job).error);
  assert.equal(f.get(job).code, 'INHERITANCE_ROLLOUT_PENDING');
  assert.equal(f.get(job).details?.rolloutId, rollout.id);

  f.advance(15 * 24 * hour);
  await f.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'queued');
  const alert = new Attention(f.store, { now: f.now })
    .forTenant(f.tenant.id)
    .find((item) => item.id === `delivery-wait:${job.id}`);
  assert.ok(alert, 'Expected 6-hour attention item naming the blocking rollout');
  assert.equal(alert.action.href, `#rings?rollout=${rollout.id}`);

  // Approving Broad ring switches ownership to system and starts a fresh wait instead of expiring immediately.
  f.store.put('rollout', {
    ...rollout,
    rings: [rollout.rings[0], { ...rollout.rings[1], approvedAt: new Date(f.now()).toISOString() }],
  });
  await f.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'queued');
  assert.equal(f.get(job).lifecycleWaitStartedAt, f.now());
  assert.equal(Date.parse(f.get(job).notBefore), f.now() + minute);

  // Fail-safe check: unknown blocker kind or missing live record never expires.
  const syntheticJob = {
    tenantId: f.tenant.id,
    lifecycleWaitStartedAt: f.now() - 15 * 24 * hour,
  };
  assert.equal(
    lifecycleWaitExpired(
      f.store,
      syntheticJob,
      {
        code: 'INHERITANCE_ROLLOUT_PENDING',
        details: { rolloutId: randomUUID(), status: 'active' },
      },
      f.now(),
      14 * 24 * hour,
    ),
    false,
  );
  assert.equal(
    lifecycleWaitExpired(
      f.store,
      syntheticJob,
      { code: 'UPLOAD_OPERATION_PENDING', details: { unknownKindId: randomUUID() } },
      f.now(),
      14 * 24 * hour,
    ),
    false,
  );
});

test('R11.3 sweep does not cancel a queued replacement before its next retry; releasing the lock lets it succeed', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const key = `${f.tenant.id}:${f.app.id}`;
  const locks = f.worker.deployment.locks;
  locks.add(key);
  try {
    await f.worker.run(job);
    assert.equal(f.get(job).status, 'queued');
    // Retry near day 14 so next scheduled retry (notBefore) lands 10 minutes past day 14.
    f.advance(14 * 24 * hour - 5 * minute);
    await f.worker.run(f.get(job));
    assert.equal(f.get(job).status, 'queued');
    const nextRetry = Date.parse(f.get(job).notBefore);
    assert.ok(nextRetry > f.now() + 5 * minute);
    // One minute past day 14, sweep runs while lock is still held: must NOT cancel the replacement.
    f.advance(6 * minute);
    await f.sweep();
    assert.equal(f.get(job).status, 'queued');
  } finally {
    locks.delete(key);
  }
  // Lock was released before the replacement's next retry; the retry runs and succeeds.
  f.advance(10 * minute);
  await f.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'succeeded', f.get(job).error);
  assert.equal(f.store.get('publication', f.publication.id).buildId, f.build.id);
});

test('R11.4 14-day replacement closure in deferJob is atomic and never persists an intermediate queued state', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const key = `${f.tenant.id}:${f.app.id}`;
  const locks = f.worker.deployment.locks;
  locks.add(key);
  try {
    await f.worker.run(job);
    assert.equal(f.get(job).status, 'queued');
    f.advance(14 * 24 * hour);
    const put = f.store.put.bind(f.store);
    let sawPickup = false;
    let firstPostPickupStatus;
    const putMock = t.mock.method(f.store, 'put', (kind, value) => {
      const result = put(kind, value);
      if (kind === 'job' && value.id === job.id) {
        if (!sawPickup) {
          sawPickup = true;
        } else if (!firstPostPickupStatus) {
          firstPostPickupStatus = value.status;
          throw Error('Simulated crash after first closure write');
        }
      }
      return result;
    });
    await assert.rejects(
      () => f.worker.run(f.get(job)),
      /Simulated crash after first closure write/,
    );
    putMock.mock.restore();
    assert.notEqual(firstPostPickupStatus, 'queued');
    assert.notEqual(f.get(job).status, 'queued');
  } finally {
    locks.delete(key);
  }
  // Even after restart recovery, the interrupted job must not be queued or automatically activated.
  f.worker.recover();
  assert.notEqual(f.get(job).status, 'queued');
  assert.equal(f.fake.writes.length, 0);
});

test('R11.5a Cancel after accepted activation records a single-read observation, never different-content', async (t) => {
  const f = await fixture(t);
  const job = await stagedJob(f, { activationAcceptedAt: new Date(f.now()).toISOString() });
  const observedAt = new Date(f.now()).toISOString();
  const cancelled = await f.service.cancel(f.tenant, job.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.replacementRecovery?.outcome, 'operator-cancelled');
  assert.notEqual(cancelled.replacementRecovery?.outcome, 'different-content');
  assert.equal(cancelled.replacementRecovery?.notice, true);
  assert.match(
    cancelled.error,
    new RegExp(`Intune showed version 1 at ${observedAt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
  );
  assert.match(
    cancelled.error,
    /Intune had accepted the activation\. The live package may change to the staged package\. Check the app in Intune\./,
  );
  assert.equal(f.fake.writes.length, 0);
});

test('R11.5b two different field-mismatch snapshots do not count as a consistent confirmation pair', async (t) => {
  const f = await fixture(t);
  const job = await stagedJob(f, { activationAcceptedAt: new Date(f.now()).toISOString() });
  Object.assign(f.app, job.stagedUpdate.patch);
  const originalInstall = f.app.installCommandLine;
  const originalUninstall = f.app.uninstallCommandLine;
  // Read 1 at T=0: wrong installCommandLine.
  f.app.installCommandLine = 'wrong-install-command';
  await f.sweep();
  assert.equal(f.get(job).status, 'failed');
  // Read 2 at T=6h: installCommandLine now matches, but uninstallCommandLine is wrong.
  f.advance(6 * hour);
  f.app.installCommandLine = originalInstall;
  f.app.uninstallCommandLine = 'wrong-uninstall-command';
  await f.sweep();
  assert.equal(f.get(job).status, 'failed');
  // Read 3 at T=6h+5m: same wrong uninstallCommandLine (even with a new ETag) -> now closes.
  f.advance(5 * minute);
  f.app['@odata.etag'] = '"etag-read-3"';
  await f.sweep();
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(f.get(job).replacementRecovery?.outcome, 'different-fields');
  assert.equal(f.app.uninstallCommandLine, 'wrong-uninstall-command');
  assert.notEqual(originalUninstall, 'wrong-uninstall-command');
  assert.equal(f.fake.writes.length, 0);
});

test('R11.6 Continue closes a 15-day-old stopped unactivated replacement locally with 409, while exempting dispatched activations', async (t) => {
  for (const staged of [false, true]) {
    const f = await fixture(t);
    const queued = await f.queue();
    const stopped = f.stop(queued, {
      ...(staged
        ? {
            stagedUpdate: await f.runner('.', 'StageUpdate', {}),
            uploadAttempted: true,
            stagingCompletedAt: new Date(f.now()).toISOString(),
          }
        : {}),
    });
    f.advance(15 * 24 * hour);
    assert.throws(
      () => f.service.retry(f.tenant, stopped.id, 'operator'),
      (err) =>
        err.status === 409 &&
        err.message === 'This package update is older than 14 days. Review the update again.',
    );
    assert.equal(f.get(stopped).status, 'cancelled');
    assert.equal(f.get(stopped).replacementRecovery?.outcome, 'recovery-expired');
    assert.equal(f.fake.writes.length, 0);
  }

  // Contrast: a 15-day-old replacement with a dispatched, unresolved activation is exempt and verifies.
  const f2 = await fixture(t);
  const dispatched = await stagedJob(f2);
  Object.assign(f2.app, dispatched.stagedUpdate.patch);
  f2.advance(15 * 24 * hour);
  const retried = f2.service.retry(f2.tenant, dispatched.id, 'operator');
  assert.equal(retried.status, 'queued');
  await f2.worker.run(retried);
  assert.equal(f2.get(dispatched).status, 'recovered');
  assert.equal(f2.fake.writes.length, 0);
});
