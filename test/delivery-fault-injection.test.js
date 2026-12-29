import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fixturePublicationScripts } from './fake-deployment-graph.js';
import { AssignmentInheritance } from '../server/assignment-inheritance.js';
import {
  Attention,
  blocksDelivery,
  jobAttentionState,
  jobNeedsAttention,
} from '../server/attention.js';
import { Deployment } from '../server/deployment.js';
import { Graph } from '../server/graph.js';
import { dismissJobs } from '../server/job-dismissal.js';
import { installerReplaced } from '../server/reuse.js';
import { Worker } from '../server/worker.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

const epoch = Date.parse('2026-11-27T12:00:00Z');
const minute = 60_000;
const day = 24 * 60 * minute;

async function deliveryFixture(t, targetStep, fault) {
  let clock = epoch;
  const now = () => clock;
  const f = await packageRevisionFixture({ now });
  t.after(() => f.store.close());
  const { tenant, recipe, graph, store } = f;
  f.release.version = '2.0.0';
  graph.now = now;
  graph.random = () => 0;
  graph.sleep = async (ms) => {
    clock += ms;
  };
  const source = store.put('publication', {
    ...f.publication,
    updatesOnly: false,
    version: '1.0.0',
  });
  const sourceKey = tenant.id + ':' + source.appId;
  const sourceRows = structuredClone(graph.assignments.get(sourceKey));
  f.app.displayVersion = source.version;
  let checkpoint,
    injected = false,
    app,
    uploads = 0;
  const faults = {
    timeout: () => new DOMException('Timed out', 'TimeoutError'),
    '5xx': () =>
      Object.assign(new Error('Graph 502: upstream unavailable'), { status: 502, httpStatus: 502 }),
    401: () =>
      Object.assign(new Error('Graph 401: token rejected'), { status: 401, httpStatus: 401 }),
    restart: () => Error('Simulated worker shutdown at the saved checkpoint'),
  };
  const fail = (step, preUpload = false) => {
    if (injected || step !== targetStep) return;
    injected = true;
    const faultError = faults[fault]();
    const error = step === 'upload' ? Error(faultError.message) : faultError;
    if (fault === 'restart')
      checkpoint = {
        job: store.jobsWithStatus('running')[0],
        publication: store
          .all('publication', tenant.id)
          .find((p) => p.configurationStatus === 'pending'),
      };
    if (preUpload) error.uploadAttempted = false;
    throw error;
  };
  const runner = async (root, action, input) => {
    if (action === 'Discover') fail('discover');
    if (action === 'Build') fail('build');
    if (action !== 'Publish') return f.runner(root, action, input);
    if (fault === 'timeout' || fault === '401') fail('upload', true);
    uploads++;
    app = graph.add(tenant.id, randomUUID(), recipe.name);
    Object.assign(app, {
      ...fixturePublicationScripts(input.build, input.updatesOnly).rules,
      notes: 'FLYTIMP publication=' + input.publicationKey,
      displayVersion: input.build.release.version,
      committedContentVersion: '1',
      createdDateTime: new Date(now()).toISOString(),
    });
    fail('upload');
    return { appId: app.id };
  };
  const request = graph.request;
  graph.request = async (customer, path, method = 'GET', body, options = {}) => {
    const url = new URL(path, 'https://graph.microsoft.com');
    const isSuccessor = !!app && url.pathname.includes('/' + app.id);
    if (
      isSuccessor &&
      method === 'GET' &&
      url.pathname.endsWith('/' + app.id) &&
      store.jobsWithStatus('running').some((job) => job.kind === 'publish' && !job.result)
    )
      fail('verify');
    if (isSuccessor && method === 'POST' && url.pathname.endsWith('/assign')) {
      await options.beforeWrite?.();
      const rows = body.mobileAppAssignments.map((row) => ({
        ...structuredClone(row),
        id: randomUUID(),
      }));
      if (fault === '401') fail('assign');
      graph.assignments.set(tenant.id + ':' + app.id, rows);
      graph.writes.push({ method, id: app.id, body });
      fail('assign');
      return {};
    }
    if (
      isSuccessor &&
      method === 'GET' &&
      url.pathname.endsWith('/assignments') &&
      graph.assignments.get(tenant.id + ':' + app.id)?.length
    )
      fail('confirm');
    if (method === 'DELETE' && url.pathname.includes('/' + source.appId + '/assignments/'))
      fail('retire');
    return request(customer, path, method, body, options);
  };
  const makeWorker = () => {
    const worker = new Worker(store, graph, f.worker.root, f.data, runner, {
      now,
      random: () => 0,
      sleep: graph.sleep,
      installerVersionInspector: async (_root, build) => ({
        declared: build.release.version,
        embedded: {},
        fileName: 'fixture.msi',
        verdict: 'unavailable',
        checkedAt: new Date(now()).toISOString(),
      }),
    });
    worker.deployment = new Deployment(store, graph);
    worker.assignmentInheritance = new AssignmentInheritance(store, worker, {
      now,
      sleep: graph.sleep,
    });
    worker.intuneConfiguration = {
      applyPublication: async (customer, publication, { beforeWrite }) => {
        fail('configure');
        const path = '/deviceAppManagement/mobileApps/' + publication.appId;
        const remote = await graph.request(customer, path);
        if (remote.description !== 'Configured fixture')
          await graph.request(
            customer,
            path,
            'PATCH',
            { description: 'Configured fixture' },
            { beforeWrite },
          );
      },
      previewTransition: async () => ({ steps: [] }),
    };
    return worker;
  };
  let worker = makeWorker();
  const inheritance = await worker.assignmentInheritance.configure(tenant, recipe.id, {
    inheritFromPublicationId: source.id,
    inheritanceRevision: (await worker.assignmentInheritance.snapshot(tenant, recipe.id, source.id))
      .revision,
  });
  const subscriptionId = tenant.id + ':' + recipe.id;
  store.put('subscription', {
    id: subscriptionId,
    tenantId: tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    retirePreviousAssignments: true,
    ...inheritance,
  });
  return {
    ...f,
    source,
    sourceRows,
    subscriptionId,
    get worker() {
      return worker;
    },
    get app() {
      return app;
    },
    get uploads() {
      return uploads;
    },
    get injected() {
      return injected;
    },
    async tick() {
      await worker.tick();
      await worker.waitForBackground();
      if (checkpoint) {
        assert.equal(checkpoint.job?.status, 'running', 'restart should interrupt a real job');
        store.put('job', checkpoint.job);
        if (checkpoint.publication) store.put('publication', checkpoint.publication);
        worker = makeWorker();
        worker.recover();
        checkpoint = undefined;
      }
      clock += 2 * minute;
    },
  };
}

test('discovery commits the vendor release even if its delivery observation cannot be saved', async (t) => {
  const f = await deliveryFixture(t);
  const put = f.store.put.bind(f.store);
  let attempted = false;
  t.mock.method(f.store, 'put', (kind, value) => {
    if (kind === 'deploymentLineObservation') {
      attempted = true;
      throw Error('Line observation write failed');
    }
    return put(kind, value);
  });
  for (let tick = 0; tick < 8 && !attempted; tick++) await f.tick();
  assert.equal(attempted, true);
  assert.equal(f.store.get('release', f.tenant.id + ':' + f.recipe.id).version, f.release.version);
  assert.ok(
    f.store
      .overviews('job', f.tenant.id)
      .some((job) => job.kind === 'discover' && job.status === 'succeeded'),
  );
});

for (const step of [
  'discover',
  'build',
  'upload',
  'verify',
  'configure',
  'assign',
  'confirm',
  'retire',
])
  for (const fault of ['timeout', '5xx', '401', 'restart'])
    test(`automatic delivery reaches the assignment holder after ${step} ${fault}`, async (t) => {
      const f = await deliveryFixture(t, step, fault);
      for (
        let tick = 0;
        tick < 20 && !f.store.get('publication', f.source.id).assignmentsRetiredAt;
        tick++
      )
        await f.tick();
      assert.ok(f.injected, 'fault was injected at the requested step');
      const holder = f.store.get(
        'publication',
        f.store.get('subscription', f.subscriptionId).inheritFromPublicationId,
      );
      const jobs = f.store
        .all('job', f.tenant.id)
        .map(({ kind, status, error, message }) => ({ kind, status, error, message }));
      assert.equal(holder.version, f.release.version, JSON.stringify(jobs));
      assert.equal(holder.appId, f.app.id);
      assert.equal(holder.configurationStatus, 'completed');
      assert.equal(holder.contentVersion, '1');
      assert.deepEqual(f.graph.assignments.get(f.tenant.id + ':' + f.source.appId), []);
      assert.equal(
        f.graph.assignments.get(f.tenant.id + ':' + holder.appId).length,
        f.sourceRows.length,
      );
      assert.equal(f.uploads, 1, 'publish is sent once');
      assert.equal(
        f.graph.writes.filter((entry) => entry.body?.mobileAppAssignments).length,
        1,
        'inheritance is sent once',
      );
    });

test('dismissing or acknowledging an unresolved write leaves it actionable', async (t) => {
  const f = await deliveryFixture(t);
  const sub = f.store.get('subscription', f.subscriptionId);
  const inherited = f.store.put('job', {
    id: 'uncertain-inheritance',
    tenantId: f.tenant.id,
    kind: 'assign',
    status: 'failed',
    payload: {
      recipeId: f.recipe.id,
      inheritance: { policyId: sub.inheritancePolicyId },
      inheritancePlan: { writeAttempted: true },
    },
  });
  const upload = f.store.put('job', {
    id: 'uncertain-upload',
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'interrupted',
    uploadAttempted: true,
    dismissedAt: new Date(epoch).toISOString(),
    payload: { recipeId: f.recipe.id, publicationKey: 'fixture' },
  });
  for (const options of [{}, { attentionOnly: true }, { finished: true }]) {
    const jobs = [inherited, upload].map((job) => ({
      id: job.id,
      expectedUpdatedAt: job.updatedAt,
    }));
    const outcome = dismissJobs(f.store, f.tenant.id, { jobs, ...options }, 'fixture');
    assert.equal(outcome.dismissed, 0);
    assert.deepEqual(
      outcome.unchangedJobs.map((job) => job.needsAttention),
      [true, true],
    );
  }
  assert.equal(
    f.worker.assignmentInheritance.unresolved(f.tenant.id, f.recipe.id, sub.inheritancePolicyId).id,
    inherited.id,
  );
  assert.equal(jobAttentionState(f.store.get('job', upload.id)).dismissedAt, undefined);
});

test('Graph reads recover from gateway errors, a timeout and a dropped connection', async (t) => {
  let now = epoch;
  const graph = new Graph('.', Buffer.alloc(32), {
    now: () => now,
    random: () => 0.5,
    sleep: async (ms) => {
      now += ms;
    },
  });
  graph.accessToken = async () => 'fixture-token';
  const faults = [
    () => Response.json({}, { status: 502 }),
    () => {
      throw new DOMException('timed out', 'TimeoutError');
    },
    () => {
      throw new TypeError('connection closed');
    },
  ];
  t.mock.method(globalThis, 'fetch', async () =>
    faults.length ? faults.shift()() : Response.json({ id: 'fixture-app' }),
  );
  assert.deepEqual(await graph.request({ id: 'customer' }, '/fixture-app'), { id: 'fixture-app' });
  assert.equal(faults.length, 0);
  assert.ok(now > epoch && now < epoch + 120_000);
});

test('a Graph POST with a lost response is sent once', async (t) => {
  const graph = new Graph('.', Buffer.alloc(32), { now: () => epoch, random: () => 0 });
  graph.accessToken = async () => 'fixture-token';
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({}, { status: 503, headers: { 'Retry-After': '0' } }),
  );
  await assert.rejects(
    graph.request(
      { id: 'customer' },
      '/fixture-app/assignments',
      'POST',
      {},
      {
        beforeWrite: () => {},
      },
    ),
    { status: 503 },
  );
  assert.equal(fetch.mock.callCount(), 1);
});

test('group validation retries a throttled batch item without headers', async (t) => {
  let now = epoch;
  const graph = new Graph('.', Buffer.alloc(32), {
    now: () => now,
    random: () => 0,
    sleep: async (ms) => {
      now += ms;
    },
  });
  graph.accessToken = async () => 'fixture-token';
  let sentThrottle = false;
  t.mock.method(globalThis, 'fetch', async (_url, { body }) =>
    Response.json({
      responses: JSON.parse(body).requests.map(({ id }) => {
        if (id === '2' && !sentThrottle) {
          sentThrottle = true;
          return { id, status: 429, headers: null };
        }
        return { id, status: 200 };
      }),
    }),
  );
  await graph.validateGroups({ id: 'customer' }, ['a', 'b']);
  assert.ok(now > epoch);
});

test('assignment creation recognises an existing assignment with a differently cased group ID', async () => {
  const graph = new Graph('.', Buffer.alloc(32), { now: () => epoch });
  const body = {
    intent: 'required',
    target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: 'abcd' },
  };
  graph.list = async () => [
    { ...body, id: 'existing', target: { ...body.target, groupId: 'ABCD' } },
  ];
  const row = await graph.ensureAssignment({ id: 'customer' }, 'app', body, () => {
    assert.fail('duplicate assignment attempted');
  });
  assert.equal(row.id, 'existing');
});

test('a failed throttle probe renews the shared hold before the next request', async (t) => {
  let time = epoch;
  const graph = new Graph('.', Buffer.alloc(32), {
    now: () => time,
    random: () => 0,
    sleep: async (ms) => {
      time += ms;
    },
  });
  graph.accessToken = async () => 'fixture-token';
  const sent = [];
  t.mock.method(globalThis, 'fetch', async () => {
    sent.push(time - epoch);
    if (sent.length === 1)
      return Response.json({}, { status: 429, headers: { 'retry-after': '1' } });
    if (sent.length === 2) throw new TypeError('connection closed');
    return Response.json({ ok: true });
  });
  assert.deepEqual(await graph.request({ id: 'fixture' }, '/fixture'), { ok: true });
  assert.deepEqual(sent, [0, 1000, 3000]);
});

test('assignment creation reads through visibility lag after a lost POST response', async () => {
  let time = epoch,
    reads = 0,
    writes = 0;
  const graph = new Graph('.', Buffer.alloc(32), {
    now: () => time,
    random: () => 0,
    sleep: async (ms) => {
      time += ms;
    },
  });
  const body = {
    intent: 'required',
    target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
  };
  graph.list = async () => (++reads < 3 ? [] : [{ ...body, id: 'accepted' }]);
  graph.request = async () => {
    writes++;
    throw new DOMException('Timed out', 'TimeoutError');
  };
  assert.equal(
    (await graph.ensureAssignment({ id: 'fixture' }, 'app', body, () => {})).id,
    'accepted',
  );
  assert.equal(writes, 1);
  assert.equal(time - epoch, 250);
});

for (const remote of ['none', 'incomplete', 'assigned', 'recent'])
  test(`upload reconciliation handles an uncertain ${remote} match after the wait window`, async (t) => {
    const f = await deliveryFixture(t);
    const job = f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'publish',
      status: 'failed',
      uploadAttempted: true,
      uploadAttemptedAt: new Date(epoch - 20 * minute).toISOString(),
      uploadDirectoryId: f.tenant.directoryId,
      payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: 'recovery' },
    });
    let app;
    if (remote !== 'none') {
      app = f.graph.add(f.tenant.id);
      Object.assign(app, {
        notes: 'FLYTIMP publication=recovery',
        publishingState: 'processing',
        createdDateTime: new Date(epoch - (remote === 'recent' ? 1 : 20) * minute).toISOString(),
      });
      if (remote === 'assigned') f.graph.assignments.set(f.tenant.id + ':' + app.id, f.sourceRows);
    }
    const request = f.graph.request;
    let deletes = 0;
    f.graph.request = async (tenant, path, method = 'GET', body, options = {}) => {
      if (method !== 'DELETE') return request(tenant, path, method, body, options);
      await options.beforeWrite();
      assert.equal(path, '/deviceAppManagement/mobileApps/' + app.id);
      f.graph.appsByTenant.delete(tenant.id + ':' + app.id);
      deletes++;
      return {};
    };
    await f.worker.reconcileUploads();
    assert.equal(deletes, remote === 'incomplete' ? 1 : 0);
    const saved = f.store.get('job', job.id);
    assert.equal(saved.uploadAttempted, ['assigned', 'recent'].includes(remote));
    if (saved.uploadAttempted) assert.ok(Date.parse(saved.uploadReconciliation.notBefore) > epoch);
  });

test('an older failed upload with a configured local publication finishes without a repeat write', async (t) => {
  const f = await deliveryFixture(t);
  const app = f.graph.add(f.tenant.id);
  Object.assign(app, {
    ...fixturePublicationScripts(f.build).rules,
    notes: 'FLYTIMP publication=legacy',
    committedContentVersion: '1',
  });
  f.store.put('publication', {
    id: 'legacy',
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    buildId: f.build.id,
    appId: app.id,
    version: f.build.release.version,
    configurationStatus: 'completed',
    createdAt: new Date(epoch).toISOString(),
  });
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: 'legacy' },
    createdAt: new Date(epoch).toISOString(),
  });
  await f.worker.reconcileUploads();
  const recovered = f.store.get('job', job.id);
  assert.equal(recovered.result.publicationId, 'legacy');
  assert.equal(recovered.result.appId, app.id);
  assert.equal(recovered.status, 'queued');
  await f.worker.run(recovered);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.uploads, 0);
});

for (const [kind, status] of [
  ['deploymentFlow', 'attention'],
  ['campaignTarget', 'pending'],
])
  test(`${kind} holds automatic builds while source checks continue`, async (t) => {
    const f = await deliveryFixture(t);
    const hold = f.store.put(kind, { tenantId: f.tenant.id, recipeId: f.recipe.id, status });
    for (let tick = 0; tick < 4; tick++) await f.tick();
    assert.equal(f.store.get('release', f.release.id).version, f.release.version);
    const build = f.store.all('job', f.tenant.id).find((job) => job.kind === 'build');
    assert.equal(build.status, 'queued');
    assert.match(build.message, /on hold/);
    assert.equal(f.calls.filter((call) => call.action === 'Build').length, 0);
    f.store.remove(kind, hold.id);
    for (
      let tick = 0;
      tick < 8 && !f.store.get('publication', f.source.id).assignmentsRetiredAt;
      tick++
    )
      await f.tick();
    assert.equal(f.store.get('job', build.id).status, 'succeeded');
    assert.ok(f.store.get('publication', f.source.id).assignmentsRetiredAt);
  });

test('a target-read error after the build queues publication without rebuilding', async (t) => {
  const f = await deliveryFixture(t);
  let postBuildReads = 0;
  f.worker.inventory = {
    publishedRelease: async () => {
      if (f.store.jobsWithStatus('running').some((job) => job.kind === 'build')) {
        postBuildReads++;
        throw Object.assign(Error('Graph 502: unavailable'), { status: 502 });
      }
    },
    publication: async () => null,
    duplicates: async () => [],
  };
  for (
    let tick = 0;
    tick < 12 && !f.store.get('publication', f.source.id).assignmentsRetiredAt;
    tick++
  )
    await f.tick();
  assert.equal(postBuildReads, 1);
  assert.equal(f.calls.filter((call) => call.action === 'Build').length, 1);
  assert.equal(f.uploads, 1);
  assert.ok(f.store.get('publication', f.source.id).assignmentsRetiredAt);
});

test('repeated pre-write failures exhaust the retry budget and leave a visible failure', async (t) => {
  const f = await deliveryFixture(t);
  const runner = f.worker.runner;
  let attempts = 0;
  f.worker.runner = (root, action, input) => {
    if (action === 'Publish') {
      attempts++;
      throw Object.assign(Error('The remote server returned an error: (502) Bad Gateway.'), {
        uploadAttempted: false,
      });
    }
    return runner(root, action, input);
  };
  for (let tick = 0; tick < 35; tick++) await f.tick();
  const jobs = f.store.all('job', f.tenant.id).filter((job) => job.kind === 'publish');
  assert.equal(attempts, 6);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].status, 'failed');
  assert.equal(jobs[0].uploadAttempted, false);
  assert.equal(jobNeedsAttention(jobs[0]), true);
  assert.equal(f.store.get('subscription', f.subscriptionId).inheritFromPublicationId, f.source.id);
});

test('a 40-day-old uncertain upload settles without republishing and releases the newer build', async (t) => {
  const f = await deliveryFixture(t);
  f.store.put('release', { ...f.release });
  const old = new Date(epoch - 40 * 24 * 60 * minute).toISOString();
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    createdAt: old,
    startedAt: old,
    finishedAt: old,
    payload: {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      publicationKey: 'historic',
      automatic: true,
    },
  });
  await f.worker.reconcileUploads();
  const saved = f.store.get('job', job.id);
  assert.notEqual(saved.status, 'queued');
  assert.equal(saved.uploadAttempted, false);
  assert.equal(saved.uploadReconciliation, undefined);
  assert.equal(f.uploads, 0);
  const build = f.store.put('build', { ...f.build, id: randomUUID(), release: f.release });
  const fresh = f.worker.enqueue(
    'publish',
    f.tenant.id,
    {
      ...job.payload,
      buildId: build.id,
      publicationKey: randomUUID(),
    },
    'automatic',
  );
  await f.worker.run(fresh);
  assert.equal(f.store.get('job', fresh.id).status, 'succeeded');
  assert.equal(f.uploads, 1);
});

for (const olderFirst of [true, false])
  test(`resuming after a newer release cannot send the held older upload (older first=${olderFirst})`, async (t) => {
    const f = await deliveryFixture(t);
    const policy = f.store.get('subscription', f.subscriptionId);
    const enqueue = (buildId, publicationKey) =>
      f.worker.enqueue(
        'publish',
        f.tenant.id,
        {
          recipeId: f.recipe.id,
          buildId,
          automatic: true,
          updatesOnly: false,
          publicationKey,
        },
        'automatic',
      );
    f.store.put('subscription', { ...policy, paused: true });
    const older = enqueue(f.build.id, randomUUID());
    await f.worker.run(older);
    const held = f.store.get('job', older.id);
    assert.equal(held.status, 'queued');
    await f.graph.sleep(Date.parse(held.notBefore) - f.store.now());
    f.store.put('subscription', policy);
    f.store.put('release', f.release);
    const latestBuild = f.store.put('build', {
      ...f.build,
      id: 'latest-build',
      release: f.release,
    });
    const publicationKey = randomUUID();
    const latest = enqueue(latestBuild.id, publicationKey);
    const publishLatest = async () => {
      await f.worker.run(latest);
      const assigned = f.store.get('job', latest.id).result.assignmentJobId;
      await f.worker.run(f.store.get('job', assigned));
      assert.equal(f.store.get('job', assigned).status, 'succeeded');
    };
    const publishOlder = () => f.worker.run(f.store.get('job', older.id));
    if (olderFirst) await publishOlder();
    await publishLatest();
    if (!olderFirst) await publishOlder();
    assert.equal(f.uploads, 1);
    assert.equal(f.store.get('job', older.id).status, 'recovered');
    assert.equal(
      f.store.get('subscription', f.subscriptionId).inheritFromPublicationId,
      publicationKey,
    );
    assert.equal(f.graph.writes.filter((write) => write.body?.mobileAppAssignments).length, 1);
  });

test('permanent pre-write package validation fails immediately with its own error', async (t) => {
  const f = await deliveryFixture(t);
  const runner = f.worker.runner;
  f.worker.runner = (root, action, input) => {
    if (action === 'Publish')
      throw Object.assign(Error('Package icon is required'), {
        uploadAttempted: false,
        code: 'PUBLISH_ICON_REQUIRED',
      });
    return runner(root, action, input);
  };
  for (let tick = 0; tick < 6; tick++) await f.tick();
  const [job] = f.store.all('job', f.tenant.id).filter((entry) => entry.kind === 'publish');
  assert.equal(job.status, 'failed');
  assert.equal(job.error, 'Package icon is required');
  assert.equal(job.deliveryRetry.attempts, 0);
});

for (const message of [
  'The remote server returned an error: (503) Server Unavailable.',
  'Unable to retrieve certificate access token from IntuneWin32App',
  'Unable to connect to the remote server',
  'The operation has timed out.',
]) {
  test(`a plain Publish bridge error before any write retries: ${message}`, async (t) => {
    const f = await deliveryFixture(t);
    const runner = f.worker.runner;
    let attempted = false;
    f.worker.runner = (root, action, input) => {
      if (action === 'Publish' && !attempted) {
        attempted = true;
        throw Object.assign(Error(message), { uploadAttempted: false });
      }
      return runner(root, action, input);
    };
    for (let tick = 0; tick < 20 && !f.uploads; tick++) await f.tick();
    const [job] = f.store.all('job', f.tenant.id).filter((entry) => entry.kind === 'publish');
    assert.equal(f.uploads, 1);
    assert.equal(job.status, 'succeeded');
    assert.equal(job.deliveryRetry.attempts, 1);
  });
}

test('a previously failed plain bridge error with zero retries is picked up after upgrade', async (t) => {
  const f = await deliveryFixture(t);
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    origin: 'automatic',
    status: 'failed',
    uploadAttempted: false,
    deliveryRetry: { attempts: 0 },
    error: 'Unable to connect to the remote server',
    createdAt: new Date(epoch).toISOString(),
    payload: {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      automatic: true,
      publicationKey: randomUUID(),
    },
  });
  f.worker.retryPreWriteJobs();
  const queued = f.store.get('job', job.id);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.deliveryRetry.attempts, 1);
  await f.graph.sleep(Date.parse(queued.notBefore) - f.store.now());
  await f.worker.run(queued);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
});

test('waiting for the directory, Graph throttle and visibility consumes no reconciliation attempts', async (t) => {
  const f = await deliveryFixture(t);
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    uploadAttemptedAt: new Date(epoch).toISOString(),
    uploadDirectoryId: f.tenant.directoryId,
    payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: randomUUID() },
  });
  const list = f.graph.list.bind(f.graph);
  const throttled = [{ code: 'GRAPH_THROTTLE_TIMEOUT' }, { status: 429 }, { status: 503 }];
  let throttle;
  f.graph.list = async (...args) => {
    if (throttle) throw Object.assign(Error('Throttled'), throttle);
    return list(...args);
  };
  const check = async () => {
    await f.worker.reconcileUploads();
    const state = f.store.get('job', job.id).uploadReconciliation;
    assert.equal(state.attempts, 0);
    assert.ok(state.notBefore);
    await f.graph.sleep(Date.parse(state.notBefore) - f.store.now());
  };
  f.store.put('tenant', { ...f.tenant, connectionStatus: 'disconnected' });
  for (let pass = 0; pass < 8; pass++) await check();
  f.store.put('tenant', f.tenant);
  if (f.store.now() < epoch + 15 * minute) await check();
  await f.graph.sleep(Math.max(0, epoch + 15 * minute - f.store.now()));
  for (let pass = 0; pass < 9; pass++) {
    throttle = throttled[pass % throttled.length];
    await check();
  }
  throttle = undefined;
  await f.worker.reconcileUploads();
  assert.equal(f.store.get('job', job.id).uploadAttempted, false);
});

test('continuous throttling has a 24-hour reconciliation limit across repeated reads', async (t) => {
  const f = await deliveryFixture(t);
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    uploadAttemptedAt: new Date(epoch).toISOString(),
    uploadDirectoryId: f.tenant.directoryId,
    payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: randomUUID() },
  });
  let reads = 0;
  f.graph.list = async () => {
    reads++;
    throw Object.assign(Error('Throttled'), { status: 429 });
  };
  await f.worker.reconcileUploads();
  await f.graph.sleep(23 * 60 * minute);
  await f.worker.reconcileUploads();
  assert.equal(f.store.get('job', job.id).uploadReconciliation.attempts, 0);
  await f.graph.sleep(60 * minute);
  await f.worker.reconcileUploads();
  const settled = f.store.get('job', job.id);
  assert.equal(settled.uploadReconciliation.state, 'operator');
  assert.match(settled.error, /24 hours/);
  assert.equal(reads, 2);
  assert.equal(f.graph.writes.length, 0);
});

test('a matching upload detail read that stays throttled reaches operator review within 24 hours', async (t) => {
  const f = await deliveryFixture(t);
  const publicationKey = randomUUID();
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    uploadAttemptedAt: new Date(epoch).toISOString(),
    uploadDirectoryId: f.tenant.directoryId,
    payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey },
  });
  const match = f.graph.add(f.tenant.id);
  match.notes = 'FLYTIMP publication=' + publicationKey;
  const request = f.graph.request.bind(f.graph);
  let detailReads = 0;
  const savedBeforeDetail = [];
  f.graph.request = async (...args) => {
    if (args[1].endsWith('/' + match.id)) {
      detailReads++;
      savedBeforeDetail.push(f.store.get('job', job.id).uploadReconciliation?.readWaitStartedAt);
      throw Object.assign(Error('Throttled'), { status: 429 });
    }
    return request(...args);
  };
  await f.worker.reconcileUploads();
  assert.deepEqual(savedBeforeDetail, [epoch]);
  const restarted = new Worker(f.store, f.graph, f.worker.root, f.worker.dataDir, undefined, {
    now: f.store.now,
  });
  await f.graph.sleep(day - minute);
  await restarted.reconcileUploads();
  assert.equal(detailReads, 2);
  assert.deepEqual(savedBeforeDetail, [epoch, epoch]);
  await f.graph.sleep(minute);
  await restarted.reconcileUploads();
  const latest = f.store.get('job', job.id);
  assert.equal(latest.uploadReconciliation.state, 'operator');
  assert.match(latest.error, /24 hours/);
  assert.equal(f.graph.writes.length, 0);
});

test('contradictory cleanup reads preserve the upload reconciliation deadline', async (t) => {
  const f = await deliveryFixture(t);
  const publicationKey = randomUUID();
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    uploadAttemptedAt: new Date(epoch - 3600000).toISOString(),
    uploadDirectoryId: f.tenant.directoryId,
    payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey },
  });
  const app = f.graph.add(f.tenant.id);
  Object.assign(app, {
    notes: 'FLYTIMP publication=' + publicationKey,
    publishingState: 'processing',
    committedContentVersion: undefined,
    createdDateTime: new Date(epoch - 3600000).toISOString(),
  });
  const request = f.graph.request.bind(f.graph);
  let detailReads = 0;
  f.graph.request = async (...args) => {
    if (args[1].endsWith('/' + app.id) && (!args[2] || args[2] === 'GET'))
      return { ...app, isAssigned: ++detailReads % 2 === 0 };
    return request(...args);
  };
  await f.worker.reconcileUploads();
  assert.equal(detailReads, 2);
  assert.equal(f.store.get('job', job.id).uploadReconciliation.readWaitStartedAt, epoch);
  await f.graph.sleep(day);
  await f.worker.reconcileUploads();
  assert.equal(f.store.get('job', job.id).uploadReconciliation.state, 'operator');
  assert.equal(f.graph.writes.length, 0);
});

for (const disconnect of [{ connectionStatus: 'disconnected' }, { directoryId: undefined }])
  test(`upload reconciliation pauses the read clock while ${disconnect.connectionStatus || 'there is no directory'}`, async (t) => {
    const f = await deliveryFixture(t);
    const job = f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'publish',
      status: 'failed',
      uploadAttempted: true,
      uploadAttemptedAt: new Date(epoch).toISOString(),
      uploadDirectoryId: f.tenant.directoryId,
      payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: randomUUID() },
      uploadReconciliation: { readWaitStartedAt: epoch - day + minute },
    });
    f.store.put('tenant', { ...f.tenant, ...disconnect });
    await f.worker.reconcileUploads();
    await f.graph.sleep(2 * minute);
    f.store.put('tenant', f.tenant);
    let reads = 0;
    f.graph.list = async () => {
      reads++;
      throw Object.assign(Error('still throttled'), { status: 429 });
    };
    await f.worker.reconcileUploads();
    assert.equal(reads, 1);
    assert.notEqual(f.store.get('job', job.id).uploadReconciliation.state, 'operator');
    await f.graph.sleep(minute);
    await f.worker.reconcileUploads();
    assert.equal(f.store.get('job', job.id).uploadReconciliation.state, 'operator');
  });

test('failed reconnections preserve the directory episode and its eight-day outer deadline', async (t) => {
  const f = await deliveryFixture(t);
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    uploadAttemptedAt: new Date(epoch).toISOString(),
    uploadDirectoryId: f.tenant.directoryId,
    payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: randomUUID() },
  });
  const disconnected = { ...f.tenant, connectionStatus: 'disconnected' };
  const state = () => f.store.get('job', job.id).uploadReconciliation;
  f.store.put('tenant', disconnected);
  await f.worker.reconcileUploads();
  await f.graph.sleep(7 * day - minute);
  f.store.put('tenant', f.tenant);
  f.graph.list = async () => {
    throw Object.assign(Error('reconnect did not confirm the upload'), { status: 429 });
  };
  await f.worker.reconcileUploads();
  assert.equal(state().directoryWaitStartedAt, epoch);
  assert.notEqual(state().state, 'operator');
  await f.graph.sleep(minute);
  f.store.put('tenant', disconnected);
  await f.worker.reconcileUploads();
  assert.notEqual(state().state, 'operator', 'time spent reading consumed the directory allowance');
  await f.graph.sleep(day);
  await f.worker.reconcileUploads();
  assert.equal(state().state, 'operator');
});

test('a brief reconnect with an empty unconfirmed listing does not end the directory episode', async (t) => {
  const f = await deliveryFixture(t);
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    uploadAttemptedAt: new Date(epoch).toISOString(),
    uploadDirectoryId: f.tenant.directoryId,
    payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: randomUUID() },
  });
  const state = () => f.store.get('job', job.id).uploadReconciliation;
  f.store.put('tenant', { ...f.tenant, connectionStatus: 'disconnected' });
  await f.worker.reconcileUploads();
  await f.graph.sleep(minute);
  f.store.put('tenant', f.tenant);
  const list = f.graph.list.bind(f.graph);
  f.graph.list = async () => [];
  await f.worker.reconcileUploads();
  assert.equal(state().directoryWaitStartedAt, epoch);
  const app = f.graph.add(f.tenant.id);
  app.notes = 'FLYTIMP publication=' + job.payload.publicationKey;
  app.isAssigned = true;
  f.graph.list = list;
  await f.graph.sleep(minute);
  await f.worker.reconcileUploads();
  assert.equal(state().directoryWaitStartedAt, undefined);
});

test('a successful reconciliation read resets the continuous throttle deadline', async (t) => {
  const f = await deliveryFixture(t);
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    uploadAttemptedAt: new Date(epoch).toISOString(),
    uploadDirectoryId: f.tenant.directoryId,
    payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: randomUUID() },
  });
  let throttled = true;
  f.graph.list = async () => {
    if (throttled) throw Object.assign(Error('Throttled'), { status: 429 });
    return [];
  };
  const state = () => f.store.get('job', job.id).uploadReconciliation;
  await f.worker.reconcileUploads();
  assert.equal(state().readWaitStartedAt, epoch);
  await f.graph.sleep(minute);
  throttled = false;
  await f.worker.reconcileUploads();
  assert.equal(state().readWaitStartedAt, undefined);
  await f.graph.sleep(minute);
  throttled = true;
  await f.worker.reconcileUploads();
  assert.equal(state().readWaitStartedAt, epoch + 2 * minute);
});

test('a historical committed marker is linked with no automatic Intune writes', async (t) => {
  const f = await deliveryFixture(t);
  f.store.put('release', f.release);
  const app = f.graph.add(f.tenant.id);
  Object.assign(app, fixturePublicationScripts(f.build).rules);
  app.notes = 'FLYTIMP publication=committed-history';
  app.committedContentVersion = '4';
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    startedAt: new Date(epoch - 30 * 24 * 60 * minute).toISOString(),
    payload: {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      automatic: true,
      publicationKey: 'committed-history',
    },
  });
  await f.worker.reconcileUploads();
  const linked = f.store.get('job', job.id);
  assert.equal(linked.result.appId, app.id);
  assert.equal(linked.status, 'recovered');
  await f.worker.retryPublicationConfiguration();
  const publication = f.store.get('publication', linked.result.publicationId);
  assert.equal(publication.contentVersion, '4');
  assert.equal(publication.configurationRetry.state, 'operator');
  assert.equal(f.uploads, 0);
  assert.equal(f.graph.writes.length, 0);
});

test('startup settles old committed configurations in one read pass without requeueing them', async (t) => {
  const f = await deliveryFixture(t);
  const old = new Date(epoch - 400 * day).toISOString();
  const jobs = [];
  for (let i = 0; i < 5; i++) {
    const app = f.graph.add(f.tenant.id);
    Object.assign(app, fixturePublicationScripts(f.build).rules);
    const id = `old-config-${i}`;
    app.notes = `FLYTIMP publication=${id}`;
    app.committedContentVersion = '1';
    f.store.put('publication', {
      ...f.source,
      id,
      appId: app.id,
      version: `0.9.${i}`,
      createdAt: old,
      configurationStatus: i % 2 ? 'pending' : 'failed',
    });
    jobs.push(
      f.store.put('job', {
        tenantId: f.tenant.id,
        kind: 'publish',
        status: 'failed',
        createdAt: old,
        finishedAt: old,
        uploadAttempted: true,
        payload: {
          automatic: true,
          recipeId: f.recipe.id,
          buildId: f.build.id,
          publicationKey: id,
        },
      }),
    );
  }
  let reads = 0;
  const list = f.graph.list.bind(f.graph);
  f.graph.list = (...args) => {
    reads++;
    return list(...args);
  };
  f.worker.recover();
  for (const job of jobs) {
    assert.equal(
      f.store.get('publication', job.payload.publicationKey).configurationRetry.state,
      'operator',
    );
    assert.equal(jobNeedsAttention(f.store.get('job', job.id)), false);
  }
  const publications = f.store.all('publication');
  f.worker.recover();
  await f.worker.retryPublicationConfiguration();
  await f.worker.reconcileUploads();
  await f.worker.retryPublicationConfiguration();
  assert.equal(reads, 1);
  assert.deepEqual(f.store.all('publication'), publications);
  assert.ok(jobs.every((job) => f.store.get('job', job.id).status === 'recovered'));
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.uploads, 0);
});

for (const blocker of [
  'paused',
  'directory',
  'newer holder',
  'newer source release',
  'missing publication date',
  'invalid publication date',
])
  test(`automatic configuration retry respects ${blocker}`, async (t) => {
    const f = await deliveryFixture(t);
    const subId = `${f.tenant.id}:${f.recipe.id}`;
    const sub = f.store.get('subscription', subId);
    let configurations = 0;
    f.worker.intuneConfiguration.applyPublication = async (
      _tenant,
      _publication,
      { beforeWrite },
    ) => {
      beforeWrite();
      configurations++;
    };
    const undated = blocker.endsWith('publication date');
    const publication = f.store.put('publication', {
      ...f.source,
      automatic: true,
      directoryId: undated
        ? undefined
        : blocker === 'directory'
          ? 'original-directory'
          : f.tenant.directoryId,
      configurationStatus: 'failed',
      version: f.build.release.version,
      createdAt: undated
        ? blocker === 'invalid publication date'
          ? 'invalid date'
          : undefined
        : new Date(epoch - day).toISOString(),
    });
    if (blocker === 'newer holder')
      f.store.put('publication', {
        ...publication,
        id: randomUUID(),
        appId: randomUUID(),
        version: '5.0',
        configurationStatus: 'completed',
        assignmentsInheritedAt: new Date(epoch).toISOString(),
      });
    if (blocker === 'paused') f.store.put('subscription', { ...sub, paused: true });
    const owner =
      blocker === 'newer source release' &&
      f.store.put('job', {
        tenantId: f.tenant.id,
        kind: 'publish',
        origin: 'automatic',
        status: 'failed',
        uploadAttempted: true,
        result: { appId: publication.appId, publicationId: publication.id },
        payload: {
          recipeId: f.recipe.id,
          buildId: f.build.id,
          automatic: true,
          directoryId: f.tenant.directoryId,
          publicationKey: publication.id,
        },
      });
    if (owner) f.store.put('release', { ...f.release, version: '5.0' });
    await f.worker.retryPublicationConfiguration();
    if (owner) {
      const queued = f.store.get('job', owner.id);
      assert.equal(queued.status, 'queued');
      await f.worker.run(queued);
      assert.equal(f.store.get('job', owner.id).code, 'AUTOMATIC_UPLOAD_SUPERSEDED');
    }
    assert.equal(configurations, 0);
    assert.equal(f.graph.writes.length, 0);
    if (blocker === 'paused') {
      assert.deepEqual(f.store.get('publication', publication.id), publication);
      f.store.put('subscription', { ...sub, paused: false });
      await f.worker.retryPublicationConfiguration();
      await f.worker.retryPublicationConfiguration();
      assert.equal(configurations, 1);
      assert.equal(f.store.get('publication', publication.id).configurationStatus, 'completed');
    } else {
      const blocked = f.store.get('publication', publication.id);
      assert.equal(blocked.configurationRetry.state, 'operator');
      if (undated) assert.match(blocked.configurationError, /recovery period ended/);
      assert.equal(f.store.all('job').filter((job) => job.kind === 'assign').length, 0);
    }
  });

for (const connection of ['disconnected', 'no directory', 'different directory'])
  test(`uncertain uploads for a ${connection} customer can be acknowledged after seven days`, async (t) => {
    const f = await deliveryFixture(t);
    const tenant = f.store.put('tenant', {
      ...f.tenant,
      connectionStatus: connection === 'disconnected' ? 'disconnected' : undefined,
      directoryId:
        connection === 'no directory'
          ? null
          : connection === 'different directory'
            ? randomUUID()
            : f.tenant.directoryId,
    });
    const old = new Date(epoch - 30 * day).toISOString();
    const job = f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'publish',
      status: 'interrupted',
      uploadAttempted: true,
      uploadDirectoryId: f.tenant.directoryId,
      createdAt: old,
      payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: randomUUID() },
    });
    const saved = () => f.store.get('job', job.id);
    const dismiss = () =>
      dismissJobs(
        f.store,
        f.tenant.id,
        {
          jobs: [{ id: job.id, expectedUpdatedAt: saved().updatedAt }],
          attentionOnly: true,
        },
        'operator',
      );
    f.worker.recover();
    await f.worker.reconcileUploads();
    assert.equal(saved().uploadReconciliation.directoryWaitStartedAt, epoch);
    assert.equal(dismiss().dismissed, 0);
    await f.graph.sleep(7 * day - minute);
    f.worker.recover();
    await f.worker.reconcileUploads();
    assert.equal(saved().uploadReconciliation.directoryWaitStartedAt, epoch);
    assert.notEqual(saved().uploadReconciliation.state, 'operator');
    await f.graph.sleep(minute);
    await f.worker.reconcileUploads();
    assert.equal(saved().uploadReconciliation.state, 'operator');
    assert.equal(dismiss().dismissed, 1);
    assert.equal(jobNeedsAttention(saved(), undefined, tenant), false);
    assert.equal(blocksDelivery(saved()), true);
    const attention = new Attention(f.store, { now: f.store.now });
    const items = () =>
      attention.forTenant(tenant.id).filter((item) => item.id === `job:${job.id}`);
    assert.deepEqual(items(), []);
    f.store.put('tenant', f.tenant);
    assert.equal(jobAttentionState(saved(), undefined, f.tenant).dismissedAt, undefined);
    assert.equal(items().length, 1);
    const publish = (buildId) => ({
      id: randomUUID(),
      payload: { recipeId: f.recipe.id, buildId },
    });
    assert.throws(() => f.worker.uploadGuard(f.tenant, publish(f.build.id)), /earlier upload/);
    assert.doesNotThrow(() => f.worker.uploadGuard(f.tenant, publish(randomUUID())));
    assert.equal(f.graph.writes.length, 0);
  });

for (const acknowledged of [false, true])
  test(`restart preserves a historical operator upload${acknowledged ? ' with acknowledgement' : ''}`, async (t) => {
    const f = await deliveryFixture(t);
    const tenant = acknowledged
      ? f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() })
      : f.tenant;
    const old = new Date(epoch - 30 * day).toISOString();
    let job = f.store.put('job', {
      tenantId: tenant.id,
      kind: 'publish',
      status: 'interrupted',
      error: 'Upload needs operator review.',
      createdAt: old,
      finishedAt: old,
      uploadAttempted: true,
      uploadDirectoryId: f.tenant.directoryId,
      uploadReconciliation: { state: 'operator', attempts: 3 },
      payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: randomUUID() },
    });
    if (acknowledged) {
      assert.equal(
        dismissJobs(
          f.store,
          tenant.id,
          {
            jobs: [{ id: job.id, expectedUpdatedAt: job.updatedAt }],
            attentionOnly: true,
          },
          'operator',
        ).dismissed,
        1,
      );
      job = f.store.get('job', job.id, tenant.id);
    }
    const state = jobAttentionState(job, undefined, tenant);
    assert.equal(state.needsAttention, !acknowledged);
    let reads = 0;
    const list = f.graph.list.bind(f.graph);
    f.graph.list = (...args) => {
      reads++;
      return list(...args);
    };
    const restarted = new Worker(f.store, f.graph, f.worker.root, f.data, f.runner, {
      now: f.store.now,
    });
    restarted.recover();
    const preserved = f.store.get('job', job.id, tenant.id);
    assert.deepEqual(preserved, job);
    assert.deepEqual(jobAttentionState(preserved, undefined, tenant), state);
    await restarted.reconcileUploads();
    assert.deepEqual(f.store.get('job', job.id, tenant.id), job);
    assert.deepEqual(f.store.jobsWithStatus('queued'), []);
    assert.equal(reads, 0);
    assert.equal(f.graph.writes.length, 0);
  });

test('a throttled read of a recorded Intune app preserves the reconciliation budget', async (t) => {
  const f = await deliveryFixture(t);
  const previous = f.store.put('publication', {
    ...f.source,
    id: randomUUID(),
    appId: randomUUID(),
  });
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    startedAt: new Date(epoch - 15 * minute).toISOString(),
    payload: { recipeId: f.recipe.id, buildId: f.build.id, publicationKey: previous.id },
  });
  let throttle = true;
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (...args) => {
    if (throttle && args[1].endsWith('/' + previous.appId))
      throw Object.assign(Error('Graph throttled'), { status: 503 });
    return request(...args);
  };
  await f.worker.reconcileUploads();
  const saved = f.store.get('job', job.id);
  assert.equal(saved.uploadReconciliation.attempts, 0);
  assert.ok(saved.uploadReconciliation.notBefore);
  await f.graph.sleep(Date.parse(saved.uploadReconciliation.notBefore) - f.store.now());
  throttle = false;
  await f.worker.reconcileUploads();
  assert.equal(f.store.get('job', job.id).result.publicationId, previous.id);
});

test('historical reconciliation leaves even a single incomplete unassigned app for review', async (t) => {
  const f = await deliveryFixture(t);
  const old = new Date(epoch - 30 * 24 * 60 * minute).toISOString();
  const app = f.graph.add(f.tenant.id);
  Object.assign(app, {
    notes: 'FLYTIMP publication=incomplete-history',
    publishingState: 'processing',
    createdDateTime: old,
  });
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    startedAt: old,
    payload: {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      automatic: true,
      publicationKey: 'incomplete-history',
    },
  });
  for (let attempt = 0; attempt < 6; attempt++) {
    await f.worker.reconcileUploads();
    const state = f.store.get('job', job.id).uploadReconciliation;
    if (state.notBefore) await f.graph.sleep(Date.parse(state.notBefore) - f.store.now());
  }
  const saved = f.store.get('job', job.id);
  assert.equal(saved.uploadReconciliation?.state, 'operator');
  assert.equal(saved.uploadAttempted, true);
  assert.equal(f.graph.writes.length, 0);
});

test('an operator-review upload holds the same build while a newer build can publish', async (t) => {
  const f = await deliveryFixture(t);
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    uploadReconciliation: { state: 'operator', attempts: 6 },
    payload: {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      automatic: true,
      publicationKey: 'operator-review',
    },
  });
  const enqueue = (buildId) =>
    f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        ...job.payload,
        buildId,
        publicationKey: randomUUID(),
      },
      'automatic',
    );
  const same = enqueue(f.build.id);
  await f.worker.run(same);
  assert.equal(f.store.get('job', same.id).waitReason, 'deliveryDeferred');
  f.store.put('release', f.release);
  const build = f.store.put('build', { ...f.build, id: randomUUID(), release: f.release });
  const fresh = enqueue(build.id);
  await f.worker.run(fresh);
  assert.equal(f.store.get('job', fresh.id).status, 'succeeded');
  assert.equal(f.uploads, 1);
  assert.equal(jobNeedsAttention(f.store.get('job', job.id)), true);
});

for (const hold of [
  'pause',
  'workflow',
  'connection',
  'superseded release',
  'replaced installer',
  'installer replaced without an earlier hash',
  'replaced GitHub file',
])
  test(`a publish held for 15 days checks current intent before continuing (${hold})`, async (t) => {
    const f = await deliveryFixture(t);
    const sub = f.store.get('subscription', f.subscriptionId);
    const offered = f.store.get('release', f.release.id);
    // The version number stays. A source can say in three ways that the vendor replaced the file.
    const [packaged, replaced] =
      {
        'replaced installer': [{ sha256: 'A'.repeat(64) }, { sha256: 'b'.repeat(64) }],
        'installer replaced without an earlier hash': [{}, { sha256: 'b'.repeat(64) }],
        'replaced GitHub file': [
          { source: 'github', sourceFingerprint: 'asset 100' },
          { source: 'github', sourceFingerprint: 'asset 101' },
        ],
      }[hold] || [];
    const superseded = !!replaced || hold === 'superseded release';
    if (replaced) {
      f.store.put('release', { ...offered, ...packaged });
      const build = f.store.get('build', f.build.id);
      f.store.put('build', {
        ...build,
        installerSha256: 'A'.repeat(64),
        release: { ...build.release, ...packaged },
      });
    }
    const flow =
      hold === 'workflow' &&
      f.store.put('deploymentFlow', {
        tenantId: f.tenant.id,
        recipeId: f.recipe.id,
        status: 'active',
      });
    if (hold === 'connection')
      f.store.put('tenant', { ...f.tenant, connectionStatus: 'disconnected' });
    if (hold === 'pause' || superseded) f.store.put('subscription', { ...sub, paused: true });
    const job = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        automatic: true,
        updatesOnly: false,
        publicationKey: randomUUID(),
      },
      'automatic',
    );
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'queued');
    assert.equal(f.uploads, 0);
    await f.graph.sleep(15 * day);
    f.store.put('tenant', f.tenant);
    f.store.put('subscription', sub);
    if (flow) f.store.put('deploymentFlow', { ...flow, status: 'completed' });
    if (hold === 'superseded release') f.store.put('release', f.release);
    if (replaced) f.store.put('release', { ...offered, ...replaced });
    await f.worker.run(f.store.get('job', job.id));
    const finished = f.store.get('job', job.id);
    if (superseded) {
      assert.equal(finished.status, 'recovered');
      assert.equal(finished.code, 'AUTOMATIC_UPLOAD_SUPERSEDED');
      assert.equal(f.uploads, 0);
    } else {
      assert.equal(finished.status, 'succeeded', finished.error);
      assert.equal(f.uploads, 1);
      assert.ok(finished.result.assignmentJobId);
      assert.equal(
        f.store.get('publication', finished.result.publicationId).configurationStatus,
        'completed',
      );
    }
  });

for (const match of ['committed', 'missing', 'uncommitted orphan'])
  test(`a timed-out upload after a 15-day pause reconciles from the attempt date (${match})`, async (t) => {
    const f = await deliveryFixture(t);
    const policy = f.store.get('subscription', f.subscriptionId);
    f.store.put('subscription', { ...policy, paused: true });
    const job = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        automatic: true,
        updatesOnly: false,
        publicationKey: randomUUID(),
      },
      'automatic',
    );
    const runner = f.worker.runner;
    let attempts = 0;
    let timedOutAppId;
    f.worker.runner = async (...args) => {
      if (args[1] !== 'Publish' || ++attempts !== 1) return runner(...args);
      if (match !== 'missing') {
        const result = await runner(...args);
        timedOutAppId = result.appId;
        if (match === 'uncommitted orphan') f.app.committedContentVersion = undefined;
      }
      throw new DOMException('Timed out before recording the upload result', 'TimeoutError');
    };
    if (match === 'uncommitted orphan') {
      const request = f.graph.request.bind(f.graph);
      f.graph.request = async (tenant, path, method, body, options) => {
        if (method === 'DELETE' && path.endsWith(`/${timedOutAppId}`)) {
          await options.beforeWrite();
          f.graph.appsByTenant.delete(`${tenant.id}:${timedOutAppId}`);
          return {};
        }
        return request(tenant, path, method, body, options);
      };
    }

    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'queued');
    assert.equal(attempts, 0);
    await f.graph.sleep(15 * day);
    f.store.put('subscription', policy);
    await f.worker.run(f.store.get('job', job.id));
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'failed', failed.error);
    assert.equal(failed.uploadAttempted, true);
    assert.equal(Date.parse(failed.uploadAttemptedAt), f.store.now());
    assert.equal(failed.result?.publicationId, undefined);
    if (match === 'committed') {
      f.worker.recover();
      assert.notEqual(f.store.get('job', job.id).uploadReconciliation?.historical, true);
    }

    await f.graph.sleep(16 * minute);
    await f.worker.reconcileUploads();
    const retry = f.store.get('job', job.id);
    assert.equal(retry.status, 'queued', retry.error);
    if (match === 'uncommitted orphan')
      assert.equal(f.graph.appsByTenant.has(`${f.tenant.id}:${timedOutAppId}`), false);
    if (retry.notBefore) await f.graph.sleep(Date.parse(retry.notBefore) - f.store.now());
    await f.worker.run(retry);
    const finished = f.store.get('job', job.id);
    assert.equal(finished.status, 'succeeded', finished.error);
    assert.equal(attempts, match === 'committed' ? 1 : 2);
    if (match === 'committed') assert.equal(finished.result.appId, timedOutAppId);
    assert.equal(
      f.store.get('publication', finished.result.publicationId).configurationStatus,
      'completed',
    );
    const assignment = f.store.get('job', finished.result.assignmentJobId);
    assert.ok(assignment);
    await f.worker.run(assignment);
    const assigned = f.store.get('job', assignment.id);
    assert.equal(assigned.status, 'succeeded', assigned.error);
  });

for (const recoveredBy of ['restart', 'pre-write retry'])
  test(`a publish held for 15 days recovers before upload using its resumed start (${recoveredBy})`, async (t) => {
    const f = await deliveryFixture(t);
    const policy = f.store.get('subscription', f.subscriptionId);
    f.store.put('subscription', { ...policy, paused: true });
    const job = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        automatic: true,
        publicationKey: randomUUID(),
      },
      'automatic',
    );
    await f.worker.run(job);
    const held = f.store.get('job', job.id);
    assert.equal(held.status, 'queued');
    assert.equal(held.uploadAttempted, false);
    await f.graph.sleep(15 * day);
    f.store.put('subscription', policy);
    // Dispatch resumed delivery, but the bridge never started the upload.
    const at = new Date(f.store.now()).toISOString();
    f.store.put('job', {
      ...held,
      status: recoveredBy === 'restart' ? 'running' : 'failed',
      startedAt: at,
      finishedAt: recoveredBy === 'restart' ? undefined : at,
      notBefore: undefined,
      waitReason: undefined,
      code: undefined,
      error: 'The upload bridge did not start.',
    });
    if (recoveredBy === 'restart') f.worker.recover();
    else f.worker.retryPreWriteJobs();
    const retry = f.store.get('job', job.id);
    assert.equal(retry.status, 'queued', retry.error);
    assert.equal(f.uploads, 0);
    await f.graph.sleep(Date.parse(retry.notBefore) - f.store.now());
    await f.worker.run(retry);
    const finished = f.store.get('job', job.id);
    assert.equal(finished.status, 'succeeded', finished.error);
    assert.equal(f.uploads, 1);
    assert.ok(finished.result.assignmentJobId);
  });

for (const retry of [
  'queued',
  'restarted',
  'legacy timestamp',
  'restarted legacy timestamp',
  'expired legacy timestamp',
])
  test(`a publish held for 15 days uses the upload age after a configuration error (${retry})`, async (t) => {
    const f = await deliveryFixture(t, 'configure', '5xx');
    const sub = f.store.get('subscription', f.subscriptionId);
    f.store.put('subscription', { ...sub, paused: true });
    const job = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        automatic: true,
        updatesOnly: false,
        publicationKey: randomUUID(),
      },
      'automatic',
    );
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).status, 'queued');
    assert.equal(f.uploads, 0);

    await f.graph.sleep(15 * day);
    f.store.put('subscription', sub);
    const uploadedAt = f.store.now();
    await f.worker.run(f.store.get('job', job.id));
    const waiting = f.store.get('job', job.id);
    assert.ok(f.injected);
    assert.equal(f.uploads, 1);
    assert.equal(waiting.status, 'queued', waiting.error);
    const publication = f.store.get('publication', waiting.result.publicationId);
    assert.equal(publication.configurationStatus, 'failed');
    assert.equal(Date.parse(publication.createdAt), uploadedAt);
    assert.equal(Date.parse(waiting.uploadAttemptedAt), uploadedAt);

    const expired = retry === 'expired legacy timestamp';
    if (retry.startsWith('restarted')) {
      if (retry.endsWith('legacy timestamp'))
        f.store.put('publication', { ...publication, createdAt: undefined });
      f.store.put('job', { ...waiting, status: 'running' });
      f.worker.recover();
      assert.equal(f.store.get('job', job.id).status, 'queued');
    }
    const pending = f.store.get('job', job.id);
    await f.graph.sleep(expired ? 15 * day : Date.parse(pending.notBefore) - f.store.now());
    if (retry.endsWith('legacy timestamp'))
      f.store.put('publication', { ...publication, createdAt: undefined });
    await f.worker.run(pending);
    const finished = f.store.get('job', job.id);
    const configured = f.store.get('publication', publication.id);
    assert.equal(f.uploads, 1);
    if (expired) {
      assert.equal(finished.code, 'WRITE_CONFIGURATION_REVIEW');
      assert.equal(configured.configurationRetry.state, 'operator');
      assert.equal(f.graph.writes.length, 0);
    } else {
      assert.equal(finished.status, 'succeeded', finished.error);
      assert.ok(finished.result.assignmentJobId);
      assert.equal(configured.configurationStatus, 'completed');
    }
  });

for (const origin of ['operator', 'automatic', 'operator recovery'])
  test(`${origin} publication below the current assignment holder follows its write policy`, async (t) => {
    const f = await deliveryFixture(t);
    f.store.put('publication', {
      ...f.source,
      id: randomUUID(),
      appId: randomUUID(),
      version: '9.0.0',
      assignmentsInheritedAt: new Date(epoch).toISOString(),
      inheritedAssignmentCount: 1,
    });
    const automatic = origin === 'automatic';
    const job = f.worker.enqueue(
      'publish',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        automatic,
        updatesOnly: false,
        publicationKey: randomUUID(),
      },
      automatic ? 'automatic' : 'operator',
    );
    if (origin === 'operator recovery') {
      const app = f.graph.add(f.tenant.id);
      const publication = f.store.put('publication', {
        ...f.source,
        id: job.payload.publicationKey,
        appId: app.id,
        version: f.build.release.version,
        directoryId: f.tenant.directoryId,
        automatic: false,
        configurationStatus: 'failed',
        createdAt: new Date(epoch).toISOString(),
      });
      f.store.put('job', {
        ...job,
        origin: undefined,
        payload: { ...job.payload, automatic: undefined },
        result: { appId: app.id, publicationId: publication.id },
      });
    }
    await f.worker.run(f.store.get('job', job.id));
    const finished = f.store.get('job', job.id);
    if (automatic) {
      assert.equal(finished.status, 'recovered');
      assert.equal(finished.code, 'WRITE_VERSION_OBSOLETE');
      assert.equal(f.uploads, 0);
      assert.equal(f.graph.writes.length, 0);
    } else {
      assert.equal(finished.status, 'succeeded', finished.error);
      assert.equal(f.uploads, Number(origin === 'operator'));
      assert.equal(
        f.store.get('publication', finished.result.publicationId).configurationStatus,
        'completed',
      );
      assert.ok(
        f.graph.writes.some(
          (write) => write.method === 'PATCH' && write.id === finished.result.appId,
        ),
      );
    }
  });

test('a release change during verification keeps the committed upload and its forward assignment', async (t) => {
  const f = await deliveryFixture(t);
  const job = f.worker.enqueue(
    'publish',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      automatic: true,
      publicationKey: randomUUID(),
    },
    'automatic',
  );
  const runner = f.worker.runner;
  f.worker.runner = async (...args) => {
    const result = await runner(...args);
    if (args[1] === 'Publish') f.store.put('release', f.release);
    return result;
  };
  await f.worker.run(job);
  const saved = f.store.get('job', job.id);
  assert.equal(saved.status, 'succeeded');
  assert.ok(saved.result.assignmentJobId);
  assert.equal(f.uploads, 1);
});

test('automatic reconciliation caps reads and leaves ambiguous uploads visible', async (t) => {
  const f = await deliveryFixture(t);
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'interrupted',
    uploadAttempted: true,
    startedAt: new Date(epoch - 45 * minute).toISOString(),
    payload: {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      publicationKey: 'ambiguous',
      automatic: true,
    },
  });
  const list = f.graph.list.bind(f.graph);
  let reads = 0;
  f.graph.list = async (...args) => {
    reads++;
    return list(...args);
  };
  for (let i = 0; i < 2; i++) f.graph.add(f.tenant.id).notes = 'FLYTIMP publication=ambiguous';
  for (let attempt = 0; attempt < 6; attempt++) {
    await f.worker.reconcileUploads();
    const state = f.store.get('job', job.id).uploadReconciliation;
    if (state.notBefore) await f.graph.sleep(Date.parse(state.notBefore) - f.store.now());
  }
  const saved = f.store.get('job', job.id);
  assert.equal(saved.uploadReconciliation.state, 'operator');
  assert.match(saved.error, /needs operator review/);
  await f.worker.reconcileUploads();
  assert.equal(reads, 6);
  assert.equal(jobNeedsAttention(saved), true);
});

test('a recent unresolved upload with no match settles without requeuing its superseded build', async (t) => {
  const f = await deliveryFixture(t);
  f.store.put('release', f.release);
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: true,
    uploadAttemptedAt: new Date(epoch - 20 * minute).toISOString(),
    payload: {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      publicationKey: randomUUID(),
      automatic: true,
    },
  });
  await f.worker.reconcileUploads();
  const saved = f.store.get('job', job.id);
  assert.equal(saved.status, 'recovered');
  assert.equal(saved.code, 'AUTOMATIC_UPLOAD_SUPERSEDED');
  assert.equal(saved.uploadAttempted, false);
});

test('an app that already has its content is finished after the vendor replaced the installer', async (t) => {
  const f = await deliveryFixture(t);
  const offered = f.store.get('release', f.release.id);
  f.store.put('release', { ...offered, sha256: 'b'.repeat(64) });
  const build = f.store.get('build', f.build.id);
  const hashed = { ...build, release: { ...build.release, sha256: 'a'.repeat(64) } };
  const check = (result, packaged = hashed) =>
    f.worker.assertCurrentUploadRelease(
      f.tenant.id,
      { payload: { recipeId: f.recipe.id }, result },
      packaged,
    );
  assert.throws(() => check(undefined), { code: 'AUTOMATIC_UPLOAD_SUPERSEDED' });
  check({ publicationId: f.publication.id });
  // Without a hash from the source and from the build, nothing says that the file was replaced.
  check(undefined, { ...build, installerSha256: undefined });
});

test('an upload waits no longer when the profile selects another installer', async (t) => {
  const f = await deliveryFixture(t);
  const [recipe, build] = [f.store.get('recipe', f.recipe.id), f.store.get('build', f.build.id)];
  const check = (packaged = build, result = undefined) =>
    f.worker.assertCurrentUploadRelease(
      f.tenant.id,
      { payload: { recipeId: recipe.id }, result },
      packaged,
    );
  check();
  f.store.put('recipe', { ...recipe, name: recipe.name + ' for everyone' });
  check();
  const architecture = recipe.architecture === 'x86' ? 'x64' : 'x86';
  f.store.put('recipe', { ...recipe, architecture });
  assert.throws(() => check(), { code: 'AUTOMATIC_UPLOAD_SUPERSEDED' });
  check(build, { publicationId: f.publication.id });
  // A build that recorded no profile says nothing about it.
  check({ ...build, recipe: undefined });
});

test('only evidence about the same file counts as a replaced installer', () => {
  const [a, b] = ['a'.repeat(64), 'b'.repeat(64)];
  const replaced = (offered, packaged, installerSha256 = a.toUpperCase()) =>
    installerReplaced(offered, { release: packaged, installerSha256 });
  // The hash appears later: the measured one decides.
  assert.equal(replaced({ sha256: a }, {}), false);
  assert.equal(replaced({ sha256: b }, {}), true);
  assert.equal(replaced({ sha256: b }, {}, null), false);
  // The hash disappears.
  assert.equal(replaced({}, { sha256: a }), false);
  // A custom source publishes the hash of its manifest, not of the installer.
  const customSourceVersionId = 'version';
  assert.equal(replaced({ sha256: b, customSourceVersionId }, {}), false);
  assert.equal(replaced({ sha256: b, customSourceVersionId }, { sha256: b }), false);
  assert.equal(replaced({ sha256: b, customSourceVersionId }, { sha256: a }), true);
  // GitHub: the reviewed file, also without a hash. A new download address alone says nothing.
  const file = (sourceFingerprint, uri) => ({ source: 'github', sourceFingerprint, uri });
  assert.equal(replaced(file('1', 'x'), file('1', 'y')), false);
  assert.equal(replaced(file('2'), file('1')), true);
  assert.equal(replaced({ uri: 'x' }, { uri: 'y' }), false);
});

test('pre-write Graph reads cannot race a newer discovery into sending the old upload', async (t) => {
  const f = await deliveryFixture(t);
  const job = f.worker.enqueue(
    'publish',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      publicationKey: randomUUID(),
      automatic: true,
    },
    'automatic',
  );
  f.worker.inventory = {
    publishedRelease: async () => null,
    publication: async () => null,
    duplicates: async () => {
      f.store.put('release', f.release);
      return [];
    },
  };
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).code, 'AUTOMATIC_UPLOAD_SUPERSEDED');
  assert.equal(f.uploads, 0);
});

test('historical pre-write, retire and hand-over failures are outside automatic retry', async (t) => {
  const f = await deliveryFixture(t);
  const old = new Date(epoch - 15 * 24 * 60 * minute).toISOString();
  const jobs = ['publish', 'retire', 'handover'].map((kind) =>
    f.store.put('job', {
      tenantId: f.tenant.id,
      kind,
      status: kind === 'publish' ? 'failed' : 'running',
      startedAt: old,
      createdAt: old,
      uploadAttempted: false,
      error: 'Graph timed out',
      code: 'GRAPH_TIMEOUT',
      payload: {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        publicationKey: randomUUID(),
        automatic: true,
      },
    }),
  );
  f.worker.recover();
  f.worker.retryPreWriteJobs();
  assert.deepEqual(
    jobs.map(({ id }) => f.store.get('job', id).status),
    ['failed', 'interrupted', 'interrupted'],
  );
});
