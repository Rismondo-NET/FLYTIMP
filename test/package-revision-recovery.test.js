import test from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { Attention } from '../server/attention.js';
import { lifecycleConflict } from '../server/lifecycle-conflicts.js';
import { AssignmentInheritance } from '../server/assignment-inheritance.js';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { dismissJobs } from '../server/job-dismissal.js';
import { once } from 'node:events';

const minute = 60_000;
const hour = 60 * minute;
async function fixture(t) {
  let time = Date.parse('2026-12-07T21:20:00Z');
  const now = () => time;
  const f = await packageRevisionFixture({ now, memory: true });
  t.after(() => f.store.close());
  f.worker.deployment.assertLifecycleAvailable = (
    tenantId,
    appId,
    recipeId,
    _operationId,
    options,
  ) => f.service.assertAvailable(tenantId, appId, recipeId, options);
  return {
    ...f,
    now,
    advance: (ms) => (time += ms),
    get: (job) => f.store.get('job', job.id, f.tenant.id),
    stop: (job, error, extra = {}) =>
      f.store.put('job', { ...job, status: 'failed', error, ...extra }),
  };
}

async function acceptedReplacement(t, f) {
  const job = await f.queue();
  const request = f.graph.request.bind(f.graph);
  let patched = false;
  const mock = t.mock.method(f.graph, 'request', async (...args) => {
    if (patched) throw Object.assign(Error('Graph timeout'), { code: 'GRAPH_TIMEOUT' });
    const result = await request(...args);
    if (args[2] === 'PATCH') patched = true;
    return result;
  });
  await f.worker.run(job);
  mock.mock.restore();
  assert.ok(f.get(job).activationAcceptedAt);
  f.app.committedContentVersion = '3';
  return f.get(job);
}

async function application(t, f) {
  const password = 'Local fixture password 2026';
  const app = createApplication({
    store: f.store,
    dataDir: f.data,
    graph: f.graph,
    runner: f.runner,
    now: f.now,
    password,
  });
  const server = app.app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const session = await (await fetch(base + '/session', { headers: { cookie } })).json();
  return {
    ...app,
    cancel: (job) =>
      fetch(`${base}/tenants/${f.tenant.id}/jobs/${job.id}/cancel-update`, {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf },
        body: '{}',
      }),
  };
}

function installRollout(f, status = 'paused') {
  return f.store.put('rollout', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: f.app.id,
    status,
    rings: [],
  });
}

test('E1 real Cancel closes a queued replacement blocked by a rollout', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const rollout = installRollout(f);
  const c = await application(t, f);
  await c.worker.run(job);
  assert.equal(f.get(job).code, 'PACKAGE_REVISION_ROLLOUT_PENDING');
  const response = await c.cancel(job);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).status, 'cancelled');
  assert.doesNotThrow(() =>
    c.worker.packageRevisions.assertAvailable(f.tenant.id, f.app.id, f.recipe.id),
  );
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.store.get('rollout', rollout.id).status, 'paused');
});

test('E2 a six-hour replacement wait links to the blocking rollout', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const rollout = installRollout(f);
  await f.worker.run(job);
  f.advance(6 * hour);
  const item = new Attention(f.store, { now: f.now })
    .forTenant(f.tenant.id)
    .find((entry) => entry.id === `delivery-wait:${job.id}`);
  assert.equal(item.action.href, `#rings?rollout=${rollout.id}`);
});

test('E2 a replacement releases a persistent system-owned lifecycle wait after 14 days', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  // An earlier assignment the platform runs and that never finishes.
  f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'assign',
    status: 'running',
    payload: { recipeId: f.recipe.id },
    createdAt: new Date(f.now() - minute).toISOString(),
  });
  await f.worker.run(job);
  f.advance(14 * 24 * hour);
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'queued');
  await f.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(f.get(job).replacementRecovery.outcome, 'lifecycle-wait-ended');
  assert.equal(f.graph.writes.length, 0);
});

test('E2 a replacement behind an active rollout keeps waiting after 14 days, then proceeds', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const rollout = installRollout(f, 'active');
  await f.worker.run(job);
  const started = f.get(job).lifecycleWaitStartedAt;
  f.advance(14 * 24 * hour);
  await f.service.recovery.sweep();
  await f.worker.run(f.get(job));
  // The rollout is the exit: nothing closes at 14 days only because it waits for one.
  assert.equal(f.get(job).status, 'queued');
  assert.equal(f.get(job).lifecycleWaitStartedAt, started);
  f.store.put('rollout', { ...rollout, status: 'completed' });
  await f.service.recovery.sweep();
  await f.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'succeeded');
});

test('R8.6 an assignment completed before the sweep frees the waiting replacement', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const blocker = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'assign',
    status: 'queued',
    payload: { recipeId: f.recipe.id },
    createdAt: new Date(f.now() - minute).toISOString(),
  });
  await f.worker.run(job);
  assert.equal(f.get(job).details?.blockingJobId, blocker.id);
  f.advance(14 * 24 * hour);
  f.store.put('job', { ...blocker, status: 'succeeded' });
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'queued');
  await f.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'succeeded');
});

test('R5 a paused rollout keeps a replacement waiting after 14 days', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const c = await application(t, f);
  const rollout = installRollout(f);
  await c.worker.run(job);
  f.advance(14 * 24 * hour);
  await c.worker.packageRevisions.recovery.sweep();
  assert.equal(f.get(job).status, 'queued');
  const alert = new Attention(f.store, { now: f.now })
    .forTenant(f.tenant.id)
    .find((item) => item.id === 'delivery-wait:' + job.id);
  assert.equal(alert.action.href, '#rings?rollout=' + rollout.id);
  f.store.put('rollout', { ...rollout, status: 'active' });
  await c.worker.packageRevisions.recovery.sweep();
  await c.worker.run(f.get(job));
  assert.equal(f.get(job).lifecycleWaitStartedAt, f.now());
  f.store.put('rollout', { ...rollout, status: 'completed' });
  await c.worker.packageRevisions.recovery.sweep();
  assert.equal(f.get(job).status, 'queued');
  await c.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'succeeded');
});

test('R5 a campaign waiting on a paused rollout names and links the blocker after six hours', async (t) => {
  const f = await fixture(t);
  const c = await application(t, f);
  const management = c.worker.mspManagement;
  t.mock.method(management, 'assertTarget', () => f.tenant);
  const campaign = f.store.put('campaign', { status: 'active', appSetName: 'Pilot campaign' });
  const target = f.store.put('campaignTarget', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    campaignId: campaign.id,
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
  const rollout = installRollout(f);
  const alerts = () =>
    new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .filter((item) => item.id === 'campaign-wait:' + target.id);
  await management.tick();
  assert.equal(alerts().length, 0);
  f.advance(6 * hour);
  await management.tick();
  assert.equal(alerts().length, 1);
  assert.match(alerts()[0].detail, /Pilot campaign.*paused rollout/i);
  assert.equal(alerts()[0].action.href, '#rings?rollout=' + rollout.id);
  f.advance(21 * 24 * hour);
  await management.tick();
  assert.equal(f.store.get('campaignTarget', target.id).status, 'waiting');
  f.store.put('rollout', { ...rollout, status: 'completed' });
  f.advance(minute);
  await management.tick();
  assert.equal(alerts().length, 0);
});

test('R5 a worker upload names its operator-owned workflow blocker at six hours', async (t) => {
  const f = await fixture(t);
  const c = await application(t, f);
  // A guided deployment stopped for attention: only a person moves it on.
  const flow = f.store.put('deploymentFlow', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    status: 'attention',
  });
  const job = c.worker.enqueue(
    'publish',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      updatesOnly: true,
      automatic: true,
    },
    'automatic',
  );
  const alerts = () =>
    new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .filter((item) => item.id === 'delivery-wait:' + job.id);
  await c.worker.run(job);
  assert.equal(f.get(job).code, 'DEPLOYMENT_WORKFLOW_PENDING', f.get(job).error);
  assert.equal(alerts().length, 0);
  f.advance(6 * hour);
  await c.worker.run(f.get(job));
  assert.equal(alerts().length, 1);
  assert.equal(alerts()[0].action.id, flow.id);
  assert.match(alerts()[0].detail, /Upload for .+open/i);
  assert.equal(alerts()[0].severity, 'critical');
  assert.match(alerts()[0].detail, /It does not continue on its own/);
  f.advance(21 * 24 * hour);
  await c.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'queued');
  assert.equal(alerts().length, 1);
  f.store.put('deploymentFlow', { ...flow, status: 'cancelled' });
  f.advance(15 * minute);
  await c.worker.run(f.get(job));
  assert.equal(alerts().length, 0);
});

for (const status of ['failed', 'interrupted']) {
  for (const staged of [false, true])
    test(`R5 a campaign cycle releases a legacy ${status} replacement (staged: ${staged})`, async (t) => {
      const f = await fixture(t);
      const job = await f.queue();
      const c = await application(t, f);
      const rollout = f.store.put('rollout', {
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        appId: f.app.id,
        recipeId: f.recipe.id,
        campaignId: randomUUID(),
        status: 'active',
        createdAt: new Date(f.now()).toISOString(),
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
            status: 'pending',
          },
        ],
      });
      const stagedUpdate = staged ? await f.runner('.', 'StageUpdate', {}) : undefined;
      f.stop(job, 'Finish the current deployment or rollout before updating this package.', {
        status,
        stagedUpdate,
        ...(status === 'failed' ? { code: 'PACKAGE_REVISION_ROLLOUT_PENDING' } : {}),
        finishedAt: new Date(f.now()).toISOString(),
      });
      await c.worker.rings();
      assert.notEqual(
        f.store.get('rollout', rollout.id).deliveryRetry?.code,
        'PACKAGE_REVISION_PENDING',
      );
      const writes = f.graph.writes.length;
      f.advance(minute);
      if (staged) Object.assign(f.app, stagedUpdate.patch);
      await c.worker.packageRevisions.recovery.sweep();
      assert.equal(f.get(job).status, staged ? 'recovered' : status);
      assert.equal(f.graph.writes.length, writes);
      assert.doesNotThrow(() =>
        c.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.app.id, f.recipe.id),
      );
    });
}

for (const readFails of [false, true]) {
  test(`R5 cancelling an automatic accepted activation explains the late write (read fails: ${readFails})`, async (t) => {
    const f = await fixture(t);
    const job = f.store.put('job', { ...(await acceptedReplacement(t, f)), origin: 'automatic' });
    const c = await application(t, f);
    if (readFails)
      t.mock.method(f.graph, 'request', async () => {
        throw Error('Graph timeout');
      });
    const response = await c.cancel(job);
    assert.equal(response.status, 200);
    const closed = await response.json();
    assert.equal(closed.status, 'cancelled');
    assert.equal(closed.replacementRecovery.notice, true);
    assert.match(
      closed.error,
      /Intune had accepted.*may change to the staged package.*Check the app in Intune/,
    );
    assert.equal(f.graph.writes.length, 1);
  });
}

test('R5 cancelling never-activated staged content is operator-cancelled', async (t) => {
  const f = await fixture(t);
  const job = f.stop(await f.queue(), 'Restart during staging', {
    stagedUpdate: await f.runner('.', 'StageUpdate', {}),
  });
  const c = await application(t, f);
  const response = await c.cancel(job);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).replacementRecovery.outcome, 'operator-cancelled');
  assert.equal(f.graph.writes.length, 0);
});

test('R5 a recovery failure is recorded once and does not starve the next job', async (t) => {
  const f = await fixture(t);
  const first = f.stop(await f.queue(), 'Review changed');
  const second = f.store.put('job', {
    ...first,
    id: randomUUID(),
    finishedAt: new Date(f.now() - 14 * 24 * hour).toISOString(),
  });
  const c = await application(t, f);
  const recovery = c.worker.packageRevisions.recovery;
  const resolve = recovery.resolve.bind(recovery);
  t.mock.method(recovery, 'resolve', (tenant, job) => {
    if (job.id === first.id) throw Error('Fixture recovery failure');
    return resolve(tenant, job);
  });
  await recovery.sweep();
  f.advance(minute);
  await recovery.sweep();
  assert.equal(f.get(second).status, 'cancelled');
  assert.match(f.get(first).replacementRecovery.failure.message, /Fixture recovery failure/);
  const events = f.store
    .events(f.tenant.id)
    .filter((entry) => entry.action === 'publication.update.recovery.failed');
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.jobId, first.id);
});

test('R5 a broken update-health fix link cannot roll back operator cancellation', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const c = await application(t, f);
  t.mock.method(c.updateHealthFixes, 'replacementFix', () => {
    throw Error('Broken fix link');
  });
  const response = await c.cancel(job);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(f.get(job).status, 'cancelled');
  const events = f.store
    .events(f.tenant.id)
    .filter((entry) => entry.action === 'publication.update.recovery.failed');
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.jobId, job.id);
});

test('R5 a lifecycle timeout exactly 14 days old stays stopped at restart', async (t) => {
  const f = await fixture(t);
  const c = await application(t, f);
  const job = f.stop(
    c.worker.enqueue('assign', f.tenant.id, { recipeId: f.recipe.id }, 'operator'),
    'Delivery waited 24 hours.',
    {
      code: 'LIFECYCLE_CONFLICT_TIMEOUT',
      finishedAt: new Date(f.now() - 14 * 24 * hour).toISOString(),
    },
  );
  c.worker.recover();
  assert.equal(f.get(job).status, 'failed');
});

for (const existing of [false, true])
  test(`E2 a campaign and replacement resolve in order (existing rollout: ${existing})`, async (t) => {
    const f = await fixture(t);
    const job = await f.queue();
    const c = await application(t, f);
    const management = c.worker.mspManagement;
    t.mock.method(management, 'assertTarget', () => f.tenant);
    const { id: campaignId } = f.store.put('campaign', { status: 'active' });
    const target = f.store.put('campaignTarget', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      campaignId,
      input: { stage: 'rollout' },
      status: 'running',
      publicationKey: f.publication.id,
      checkpoints: Object.fromEntries(
        ['discover', 'build', 'publish', 'dependencies'].map((step) => [
          step,
          { status: 'completed' },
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
    if (existing)
      f.store.put('rollout', {
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        appId: f.app.id,
        recipeId: f.recipe.id,
        campaignId,
        status: 'active',
        createdAt: new Date(f.now()).toISOString(),
        rings: target.rings.map((ring) => ({ ...ring, status: 'pending' })),
      });
    await management.tick();
    const [rollout] = f.store.all('rollout', f.tenant.id);
    if (existing) {
      await c.worker.run(job);
      assert.equal(f.get(job).status, 'succeeded', f.get(job).error || f.get(job).message);
      await c.worker.rings();
      assert.notEqual(
        f.store.get('rollout', rollout.id).deliveryRetry?.code,
        'PACKAGE_REVISION_PENDING',
      );
      return;
    }
    assert.equal(rollout, undefined);
    assert.equal(f.store.get('campaignTarget', target.id).status, 'waiting');
    await c.worker.run(job);
    assert.equal(f.get(job).status, 'succeeded');
    f.advance(minute);
    await management.tick();
    assert.equal(f.store.all('rollout', f.tenant.id).length, 1);
  });

test('R9.2 an unavailable read after edited fields starts a new confirmation pair', async (t) => {
  const f = await fixture(t);
  const job = await acceptedReplacement(t, f);
  f.app.committedContentVersion = job.stagedUpdate.contentVersion;
  f.app.installCommandLine = 'Edited live command';
  await f.service.recovery.sweep();
  t.mock.method(f.graph, 'request', async () => {
    throw Object.assign(Error('Graph timeout'), { code: 'GRAPH_TIMEOUT' });
  });
  f.advance(6 * hour);
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'failed');
  f.advance(5 * minute);
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(f.get(job).replacementRecovery?.outcome, 'verification-unavailable');
  assert.match(f.get(job).error, /Intune state unknown/);
});

for (const mode of ['operator Cancel', 'recovery sweep']) {
  test(`E2 edited live package fields close through the ${mode}`, async (t) => {
    const f = await fixture(t);
    const job = await acceptedReplacement(t, f);
    f.app.committedContentVersion = job.stagedUpdate.contentVersion;
    f.app.installCommandLine = 'Edited live command';
    if (mode === 'operator Cancel') await f.service.cancel(f.tenant, job.id);
    else {
      await f.service.recovery.sweep();
      assert.equal(f.get(job).status, 'failed');
      f.advance(6 * hour);
      await f.service.recovery.sweep();
    }
    assert.equal(f.get(job).status, 'cancelled');
    if (mode === 'operator Cancel') {
      assert.equal(f.get(job).replacementRecovery?.outcome, 'operator-cancelled');
      assert.match(f.get(job).error, /Intune showed version 2 at .*Check the app in Intune/);
    } else {
      assert.match(f.get(job).error, /content, but some package fields differ/);
    }
    assert.equal(f.graph.writes.length, 1);
    assert.equal(
      new Attention(f.store, { now: f.now })
        .forTenant(f.tenant.id)
        .filter((entry) => entry.id === `package-update:${job.id}`).length,
      1,
    );
  });
}

for (const staged of [false, true]) {
  test(`E2 real recovery releases an app returning 404 (staged: ${staged})`, async (t) => {
    const f = await fixture(t);
    const queued = await f.queue();
    const stagedUpdate = staged ? await f.runner('.', 'StageUpdate', {}) : undefined;
    const job = f.stop(queued, 'Graph 503', { stagedUpdate });
    const other = f.store.put('job', { ...job, id: randomUUID() });
    const c = await application(t, f);
    t.mock.method(f.graph, 'request', async () => {
      throw Object.assign(Error('Intune app missing'), { status: 404 });
    });
    const response = await c.cancel(other);
    assert.equal(response.status, 200, await response.clone().text());
    assert.match((await response.json()).error, /The Intune app no longer exists/);
    await c.worker.packageRevisions.recovery.sweep();
    assert.equal(f.get(job).status, 'failed');
    f.advance(5 * minute);
    await c.worker.packageRevisions.recovery.sweep();
    assert.equal(f.get(job).status, 'cancelled');
    assert.match(f.get(job).error, /The Intune app no longer exists/);
    assert.equal(f.graph.writes.length, 0);
    assert.doesNotThrow(() =>
      c.worker.packageRevisions.assertAvailable(f.tenant.id, f.app.id, f.recipe.id),
    );
  });
}

for (const status of ['active', 'paused']) {
  test(`E2 successful read-only verification bypasses a ${status} rollout`, async (t) => {
    const f = await fixture(t);
    const job = await acceptedReplacement(t, f);
    f.app.committedContentVersion = job.stagedUpdate.contentVersion;
    installRollout(f, status);
    if (status === 'active') {
      await f.worker.run(f.service.retry(f.tenant, job.id, 'operator'));
    } else await f.service.cancel(f.tenant, job.id);
    assert.equal(f.get(job).status, 'recovered');
    assert.equal(f.graph.writes.length, 1);
  });
}

test('E1 an in-flight cancellation survives the staging checkpoint and prevents activation', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const staged = Promise.withResolvers();
  const continueStaging = Promise.withResolvers();
  t.mock.method(f.worker, 'runner', async (...args) => {
    staged.resolve();
    await continueStaging.promise;
    return f.runner(...args);
  });
  const running = f.worker.run(job);
  await staged.promise;
  try {
    const requested = await f.service.cancel(f.tenant, job.id);
    assert.ok(requested.cancelRequestedAt);
    assert.equal(requested.status, 'running');
  } finally {
    continueStaging.resolve();
    await running;
  }
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(f.graph.writes.length, 0);
});

test('E1 an orphaned running job with a lost directory cancels with state unknown', async (t) => {
  const f = await fixture(t);
  const job = f.store.put('job', { ...(await f.queue()), status: 'running' });
  const tenant = f.store.put('tenant', { ...f.tenant, directoryId: null });
  const read = t.mock.method(f.graph, 'request', async () =>
    assert.fail('Read in a different directory'),
  );
  const closed = await f.service.cancel(tenant, job.id);
  assert.equal(closed.status, 'cancelled');
  assert.match(closed.error, /Intune state unknown at cancel/);
  assert.equal(read.mock.callCount(), 0);
});

test('E1 a durable cancellation request finishes after restart without another write', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  f.store.put('job', {
    ...job,
    status: 'running',
    cancelRequestedAt: new Date(f.now()).toISOString(),
  });
  f.worker.recover();
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(f.graph.writes.length, 0);
});

test('E2 accepted activation with unreadable Intune state releases the recipe at six hours', async (t) => {
  const f = await fixture(t);
  const job = await acceptedReplacement(t, f);
  t.mock.method(f.graph, 'request', async () => {
    throw Object.assign(Error('Graph timeout'), { code: 'GRAPH_TIMEOUT' });
  });
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'failed');
  f.advance(6 * hour);
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'cancelled');
  assert.match(f.get(job).error, /Intune state unknown/);
});

test('F6 startup leaves dismissed or expired legacy lifecycle timeouts stopped', async (t) => {
  const f = await fixture(t);
  const old = new Date(f.now() - 200 * 24 * hour).toISOString();
  const recent = new Date(f.now()).toISOString();
  const stopped = [
    { finishedAt: old },
    { finishedAt: recent, dismissedAt: recent },
    { finishedAt: old, dismissedAt: old },
  ].map((extra) =>
    f.stop(
      f.worker.enqueue('assign', f.tenant.id, { recipeId: f.recipe.id }, 'operator'),
      'Delivery waited 24 hours.',
      { ...extra, code: 'LIFECYCLE_CONFLICT_TIMEOUT' },
    ),
  );
  f.worker.recover();
  for (const job of stopped) assert.equal(f.get(job).status, 'failed');
});

test('F7 a dismissal during a recovery read prevents retrying a staged update', async (t) => {
  const f = await fixture(t);
  const job = f.stop(await f.queue(), 'Graph 503', {
    stagedUpdate: await f.runner('.', 'StageUpdate', {}),
    finishedAt: new Date(f.now() - minute).toISOString(),
  });
  const request = f.graph.request.bind(f.graph);
  const readStarted = Promise.withResolvers();
  const readDone = Promise.withResolvers();
  t.mock.method(f.graph, 'request', async (...args) => {
    readStarted.resolve();
    await readDone.promise;
    return request(...args);
  });
  const sweeping = f.service.recovery.sweep();
  await readStarted.promise;
  dismissJobs(
    f.store,
    f.tenant.id,
    { jobs: [{ id: job.id, expectedUpdatedAt: job.updatedAt }] },
    'operator',
  );
  readDone.resolve();
  await sweeping;
  assert.notEqual(f.get(job).status, 'queued');
  assert.ok(f.get(job).dismissedAt);
  assert.equal(f.graph.writes.length, 0);
});

for (const mode of ['sweep', 'verification after Continue update', 'operator Cancel']) {
  test(`V1 accepted activation with different live content closes through the ${mode}`, async (t) => {
    const f = await fixture(t);
    const job = await acceptedReplacement(t, f);
    if (mode === 'operator Cancel') await f.service.cancel(f.tenant, job.id);
    else {
      if (mode === 'verification after Continue update')
        await f.worker.run(f.service.retry(f.tenant, job.id, 'operator'));
      for (const delay of [1, 5, 15]) {
        await f.service.recovery.sweep();
        const saved = f.get(job);
        assert.equal(saved.status, 'failed');
        assert.equal(
          Date.parse(saved.notBefore || saved.replacementRecovery?.notBefore),
          f.now() + delay * minute,
        );
        f.advance(delay * minute);
      }
      f.advance(6 * hour);
      await f.service.recovery.sweep();
    }
    const closed = f.get(job);
    assert.equal(closed.status, 'cancelled');
    if (mode === 'operator Cancel') {
      assert.equal(closed.replacementRecovery?.outcome, 'operator-cancelled');
      assert.match(closed.error, /Intune showed version 3 at .*Check the app in Intune/);
    } else {
      assert.match(closed.error, /Intune shows different content than this update staged/);
    }
    assert.equal(f.graph.writes.length, 1);
    const items = () =>
      new Attention(f.store, { now: f.now })
        .forTenant(f.tenant.id)
        .filter((item) => item.id === `package-update:${job.id}`);
    assert.equal(items().length, 1);
    dismissJobs(
      f.store,
      f.tenant.id,
      { jobs: [{ id: closed.id, expectedUpdatedAt: closed.updatedAt }] },
      'operator',
    );
    assert.equal(items().length, 0);
  });
}

test('V8 the real deployment lifecycle permits a newer upload past accepted but unverified content', async (t) => {
  const f = await fixture(t);
  const job = await acceptedReplacement(t, f);
  const c = createApplication({
    store: f.store,
    dataDir: f.data,
    graph: f.graph,
    runner: f.runner,
    now: f.now,
    password: 'Local fixture password 2026',
  });
  assert.throws(
    () => c.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.app.id, f.recipe.id),
    { code: 'PACKAGE_REVISION_PENDING' },
  );
  assert.doesNotThrow(() =>
    c.worker.deployment.assertLifecycleAvailable(f.tenant.id, null, f.recipe.id, undefined, {
      newPublication: true,
      version: '2.0.0',
    }),
  );
  assert.equal(f.get(job).status, 'failed');
  const release = f.store.put('release', { ...f.release, version: '2.0.0' });
  const build = f.store.put('build', { ...f.build, id: randomUUID(), release });
  const runner = t.mock.method(c.worker, 'runner', async (_root, step) => {
    assert.equal(step, 'Publish');
    const app = f.graph.add(f.tenant.id, randomUUID(), f.recipe.name);
    Object.assign(app, { displayVersion: release.version, committedContentVersion: '1' });
    return { appId: app.id };
  });
  const upload = c.worker.enqueue(
    'publish',
    f.tenant.id,
    { recipeId: f.recipe.id, buildId: build.id, updatesOnly: true, publicationKey: randomUUID() },
    'operator',
  );
  await c.worker.run(upload);
  assert.equal(f.get(upload).status, 'succeeded', f.get(upload).error || f.get(upload).message);
  assert.equal(runner.mock.callCount(), 1);
  await c.worker.packageRevisions.recovery.sweep();
  assert.equal(f.get(job).status, 'failed');
  f.advance(6 * hour);
  await c.worker.packageRevisions.recovery.sweep();
  assert.equal(f.get(job).status, 'cancelled');
});

for (const stoppedKind of ['dismissed', 'expired', 'permanent']) {
  test(`V6 ${stoppedKind} operator replacement remains safe without activation`, async (t) => {
    const f = await fixture(t);
    const queued = await f.queue();
    const { version, buildKey, packageSha256, ...legacy } = queued.payload.replacement;
    const old = new Date(f.now() - 120 * 24 * hour).toISOString();
    const job = f.stop(
      queued,
      stoppedKind === 'permanent' ? 'The reviewed publication changed' : 'Graph 503',
      {
        payload: { ...queued.payload, replacement: legacy },
        finishedAt: stoppedKind === 'expired' ? old : new Date(f.now() - minute).toISOString(),
        ...(stoppedKind === 'dismissed' ? { dismissedAt: old } : {}),
      },
    );
    await f.service.recovery.sweep();
    assert.equal(f.get(job).status, stoppedKind === 'expired' ? 'cancelled' : 'failed');
    assert.equal(f.graph.writes.length, 0);
    const items = new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .filter((item) => item.id === `package-update:${job.id}`);
    assert.equal(items.length, stoppedKind === 'expired' ? 1 : 0);
  });
}

test('V7 a replaced directory releases the recipe at the 14-day recovery limit without an Intune read', async (t) => {
  const f = await fixture(t);
  const job = f.stop(await f.queue(), 'Graph timeout');
  f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
  const read = t.mock.method(f.graph, 'request', async () => {
    throw Error('Unexpected request');
  });
  await f.service.recovery.sweep();
  f.advance(14 * 24 * hour);
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(read.mock.callCount(), 0);
  assert.doesNotThrow(() => f.service.assertAvailable(f.tenant.id, null, f.recipe.id));
  assert.ok(
    new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .some((item) => item.id === `package-update:${job.id}`),
  );
});

test('R1 a blocked upload stays queued and surfaces one actionable item until it is cancelled', async (t) => {
  const f = await fixture(t);
  const blocker = await f.queue();
  f.advance(minute);
  const job = f.worker.enqueue(
    'publish',
    f.tenant.id,
    { recipeId: f.recipe.id, buildId: f.build.id, updatesOnly: true },
    'operator',
  );
  await f.worker.run(job);
  const waiting = f.get(job);
  assert.equal(waiting.status, 'queued', waiting.error);
  assert.equal(waiting.details.blockingJobId, blocker.id);
  assert.equal(Date.parse(waiting.notBefore), f.now() + minute);
  const attention = () =>
    new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .filter((item) => item.title === 'Delivery is still waiting');
  f.advance(6 * 60 * minute);
  await f.worker.run(waiting);
  assert.equal(attention().length, 1);
  assert.equal(attention()[0].action.id, blocker.id);
  assert.ok(attention()[0].detail.includes(f.recipe.name));
  f.advance(24 * 60 * minute);
  await f.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'queued');
  assert.equal(Date.parse(f.get(job).notBefore), f.now() + 15 * minute);
  const c = await application(t, f);
  assert.equal((await c.cancel(blocker)).status, 200);
  await c.worker.run(f.get(job));
  assert.equal(attention().length, 0);
});

test('R1 restart requeues an old lifecycle timeout under its original job ID', async (t) => {
  const f = await fixture(t);
  const job = f.worker.enqueue(
    'publish',
    f.tenant.id,
    { recipeId: f.recipe.id, buildId: f.build.id },
    'operator',
  );
  f.stop(job, 'Delivery waited 24 hours.', { code: 'LIFECYCLE_CONFLICT_TIMEOUT' });
  f.worker.recover();
  assert.equal(f.get(job).status, 'queued');
  assert.equal(f.store.all('job', f.tenant.id).length, 1);
});

test('R2 a different blocker starts a fresh wait and a transport retry clears it', async (t) => {
  const f = await fixture(t);
  let job = f.worker.enqueue(
    'publish',
    f.tenant.id,
    { recipeId: f.recipe.id, buildId: f.build.id },
    'operator',
  );
  for (const id of ['first', 'second']) {
    const error = lifecycleConflict(f.store, f.tenant.id, 'PACKAGE_REVISION_PENDING', 'Waiting', {
      details: { blockingJobId: id },
    });
    f.worker.deferJob(job, error);
    job = f.get(job);
    assert.equal(job.lifecycleWaitStartedAt, f.now());
    f.advance(60 * minute);
  }
  f.worker.deferJob(job, Error('Network timeout'), true);
  assert.equal(f.get(job).lifecycleWaitStartedAt, undefined);
});

test('only a published newer app supersedes a stopped replacement even after dismissal', async (t) => {
  const f = await fixture(t);
  const replacement = f.stop(await f.queue(), 'Service stopped during this job.', {
    dismissedAt: new Date(f.now()).toISOString(),
  });
  const next = f.store.put('build', {
    ...f.build,
    id: 'newer-build',
    release: { ...f.release, version: '2.0.0' },
  });
  f.worker.enqueue(
    'publish',
    f.tenant.id,
    { recipeId: f.recipe.id, buildId: next.id, updatesOnly: true, automatic: true },
    'automatic',
  );
  await f.service.recovery.sweep();
  assert.equal(f.get(replacement).status, 'failed');
  f.advance(5 * minute);
  f.store.put('publication', {
    ...f.publication,
    id: randomUUID(),
    appId: randomUUID(),
    buildId: next.id,
    version: '2.0.0',
    directoryId: f.tenant.directoryId,
    createdAt: new Date(f.now()).toISOString(),
  });
  await f.service.recovery.sweep();
  assert.equal(f.get(replacement).status, 'cancelled');
  assert.match(f.get(replacement).error, /Version 2\.0\.0 is already published/i);
  assert.equal(f.app.committedContentVersion, '1');
  assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
  assert.ok(
    f.store.events(f.tenant.id).some((event) => event.action === 'publication.update.recovered'),
  );
});

test('superseding a stopped replacement records already-active staged content without writing again', async (t) => {
  const f = await fixture(t);
  const replacement = await f.queue();
  const request = f.graph.request.bind(f.graph);
  t.mock.method(f.graph, 'request', async (...args) => {
    const result = await request(...args);
    if (args[2] === 'PATCH') throw Error('Connection lost after activation');
    return result;
  });
  await f.worker.run(replacement);
  assert.equal(f.get(replacement).status, 'failed');
  assert.equal(f.app.committedContentVersion, '2');
  const newBuild = f.store.put('build', {
    ...f.build,
    id: 'later-build',
    release: { ...f.release, version: '2.0.0' },
  });
  f.worker.enqueue(
    'publish',
    f.tenant.id,
    { recipeId: f.recipe.id, buildId: newBuild.id, updatesOnly: true, automatic: true },
    'automatic',
  );
  await f.service.recovery.sweep();
  assert.equal(f.get(replacement).status, 'recovered');
  assert.equal(f.store.get('publication', f.publication.id).buildId, f.build.id);
  assert.equal(f.graph.writes.length, 1);
  assert.equal(f.calls.length, 1);
});

test('a queued job waiting on a replacement lets that replacement finish first', async (t) => {
  const f = await fixture(t);
  const replacement = await f.queue();
  f.advance(minute);
  const next = f.worker.enqueue(
    'publish',
    f.tenant.id,
    { recipeId: f.recipe.id, buildId: f.build.id, updatesOnly: true },
    'operator',
  );
  await f.worker.run(next);
  assert.equal(f.get(next).details.blockingJobId, replacement.id);
  await f.worker.run(replacement);
  assert.equal(f.get(replacement).status, 'succeeded', f.get(replacement).error);
});

test('a change to the reviewed local build prevents the operator from activating a stopped job', async (t) => {
  const f = await fixture(t);
  const job = f.stop(await f.queue(), 'Graph timeout');
  f.store.put('build', { ...f.build, buildKey: 'changed-after-review' });
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'failed');
  await f.worker.run(f.service.retry(f.tenant, job.id, 'operator'));
  assert.equal(f.get(job).status, 'failed');
  assert.match(f.get(job).error, /reviewed package identity/i);
  assert.equal(f.calls.length, 0);
});

test('R3 routine publication stamps do not supersede a reviewed replacement', async (t) => {
  const f = await fixture(t);
  const job = f.stop(await f.queue(), 'Graph timeout');
  f.advance(minute);
  f.store.put('publication', {
    ...f.publication,
    assignmentSweepAt: new Date(f.now()).toISOString(),
  });
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'failed');
  await f.worker.run(f.service.retry(f.tenant, job.id, 'operator'));
  assert.equal(f.get(job).status, 'succeeded');
});

for (const resolution of ['dismissed', 'later success']) {
  test(`R4 exhausted replacement attention clears after ${resolution}`, async (t) => {
    const f = await fixture(t);
    const old = f.stop(await f.queue(), 'Network timeout', {
      status: 'cancelled',
      finishedAt: new Date(f.now()).toISOString(),
      replacementRecovery: { outcome: 'retry-exhausted' },
    });
    await f.service.recovery.sweep();
    const count = () =>
      new Attention(f.store, { now: f.now })
        .forTenant(f.tenant.id)
        .filter((item) => item.id === `package-update:${old.id}`).length;
    assert.equal(count(), 1);
    f.advance(minute);
    if (resolution === 'dismissed')
      f.store.put('job', { ...f.get(old), dismissedAt: new Date(f.now()).toISOString() });
    else await f.worker.run(await f.queue());
    assert.equal(count(), 0);
  });
}

test('R5 a manual Continue update clears the automatic retry budget', async (t) => {
  const f = await fixture(t);
  const job = f.stop(await f.queue(), 'Network timeout', { replacementRecovery: { attempts: 3 } });
  assert.equal(f.service.retry(f.tenant, job.id, 'operator').replacementRecovery, undefined);
});

test('R6 refused verification closes an accepted activation at the six-hour deadline', async (t) => {
  const f = await fixture(t);
  const job = await acceptedReplacement(t, f);
  t.mock.method(f.graph, 'request', async () => {
    throw Object.assign(Error('Graph timeout'), { code: 'GRAPH_TIMEOUT' });
  });
  await f.service.recovery.sweep();
  f.advance(6 * 60 * minute);
  await f.service.recovery.sweep();
  const items = new Attention(f.store, { now: f.now })
    .forTenant(f.tenant.id)
    .filter((item) => item.id === 'package-update:' + job.id);
  assert.equal(items.length, 1);
  assert.equal(items[0].action.id, job.id);
  assert.equal(f.get(job).status, 'cancelled');
});

test('R6/C5 an accepted replacement with missing files keeps the previous binding', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const request = f.graph.request.bind(f.graph);
  let activationReturned = false;
  const mock = t.mock.method(f.graph, 'request', async (...args) => {
    if (activationReturned && args[2] !== 'PATCH')
      throw Object.assign(Error('Graph timeout'), { code: 'GRAPH_TIMEOUT' });
    const result = await request(...args);
    if (args[2] === 'PATCH') activationReturned = true;
    return result;
  });
  await f.worker.run(job);
  assert.equal(f.app.committedContentVersion, '2');
  mock.mock.restore();
  unlinkSync(f.build.packagePath);
  f.store.put('job', { ...f.get(job), status: 'running' });
  f.worker.recover();
  f.advance(minute);
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'interrupted');
  f.advance(5 * minute);
  await f.service.recovery.sweep();
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(f.get(job).replacementRecovery.outcome, 'identity-unverified');
  assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
  assert.equal(f.graph.writes.length, 1);
});

test('C1 a queued daily source check does not block the replacement worker', async (t) => {
  const f = await fixture(t);
  const replacement = await f.queue();
  f.worker.queueDiscovery(f.tenant.id, f.recipe.id, { scheduled: true }, 'automatic');
  await f.worker.run(replacement);
  assert.equal(f.get(replacement).status, 'succeeded');
});

test('C2 an unstaged replacement yields to a new upload and is closed after publication', async (t) => {
  const f = await fixture(t);
  const replacement = await f.queue();
  assert.doesNotThrow(() =>
    f.service.assertAvailable(f.tenant.id, null, f.recipe.id, {
      newPublication: true,
      version: '2.0.0',
    }),
  );
  f.store.put('publication', {
    ...f.publication,
    id: 'later-publication',
    appId: 'later-app',
    directoryId: f.tenant.directoryId,
    version: '2.0.0',
    createdAt: new Date(f.now()).toISOString(),
  });
  await f.service.recovery.sweep();
  assert.equal(f.get(replacement).status, 'cancelled');
});

for (const newerAfterReview of [true, false]) {
  test(`C2 replacement pickup honors ${newerAfterReview ? 'later publication' : 'an explicit review of an older version'}`, async (t) => {
    const f = await fixture(t);
    const later = {
      ...f.publication,
      id: 'later-publication',
      appId: 'later-app',
      version: '2.0.0',
      createdAt: new Date(f.now()).toISOString(),
    };
    if (!newerAfterReview) f.store.put('publication', later);
    const replacement = await f.queue();
    if (newerAfterReview) f.store.put('publication', later);
    f.advance(minute);
    await f.worker.run(replacement);
    assert.equal(f.get(replacement).status, newerAfterReview ? 'cancelled' : 'succeeded');
    assert.equal(f.calls.length, newerAfterReview ? 0 : 1);
  });
}

for (const legacy of [false, true]) {
  test(`R8.5 a same-tick higher version visible before review keeps the replacement (legacy: ${legacy})`, async (t) => {
    const f = await fixture(t);
    f.store.put('publication', {
      ...f.publication,
      id: 'existing-publication',
      appId: randomUUID(),
      version: '2.0.0',
      createdAt: new Date(f.now()).toISOString(),
    });
    let job = await f.queue();
    if (legacy) {
      const { reviewedPublicationIds, ...replacement } = job.payload.replacement;
      job = f.store.put('job', { ...job, payload: { ...job.payload, replacement } });
    }
    await f.service.recovery.sweep();
    assert.equal(f.get(job).status, 'queued');
    await f.worker.run(f.get(job));
    assert.equal(f.get(job).status, 'succeeded');
  });
}

test('C2 a new automatic upload can read the original assignment source with a parked replacement', async (t) => {
  const f = await fixture(t);
  const replacement = await f.queue();
  const publicationKey = '00000000-0000-4000-8000-000000000000';
  assert.ok(publicationKey < replacement.id);
  f.worker.deployment.assertLifecycleAvailable = (
    tenantId,
    appId,
    recipeId,
    _operationId,
    options,
  ) => f.service.assertAvailable(tenantId, appId, recipeId, options);
  f.worker.assignmentInheritance = new AssignmentInheritance(f.store, f.worker, { now: f.now });
  f.worker.readiness.claimOverride = () => undefined;
  f.store.put('subscription', {
    id: `${f.tenant.id}:${f.recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    inheritFromPublicationId: f.publication.id,
    inheritancePolicyId: 'policy',
    inheritanceDirectoryId: f.tenant.directoryId,
  });
  const release = f.store.put('release', { ...f.release, version: '2.0.0' });
  const newBuild = f.store.put('build', { ...f.build, id: 'later-build', release });
  const runner = t.mock.method(f.worker, 'runner', async (_root, step) => {
    assert.equal(step, 'Publish');
    const app = f.graph.add(f.tenant.id, randomUUID(), f.recipe.name);
    Object.assign(app, { displayVersion: release.version, committedContentVersion: '1' });
    return { appId: app.id };
  });
  const job = f.worker.enqueue(
    'publish',
    f.tenant.id,
    {
      recipeId: f.recipe.id,
      buildId: newBuild.id,
      automatic: true,
      updatesOnly: true,
      publicationKey,
    },
    'automatic',
  );
  await f.worker.run(job);
  assert.equal(f.get(job).status, 'succeeded', f.get(job).error || f.get(job).message);
  assert.equal(runner.mock.callCount(), 1);
  assert.equal(f.store.get('publication', publicationKey).createdAt, replacement.createdAt);
  await f.service.recovery.sweep();
  assert.equal(f.get(replacement).status, 'cancelled');
});

for (const kind of ['assign', 'publish']) {
  test(`R7 an active rollout remains a safety stop for ${kind}`, async (t) => {
    const f = await fixture(t);
    f.store.put('rollout', { tenantId: f.tenant.id, recipeId: f.recipe.id, status: 'active' });
    f.store.put('campaign', { id: 'existing-campaign', status: 'active' });
    let job = f.worker.enqueue(
      kind,
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        buildId: f.build.id,
        publicationId: f.publication.id,
        assignment: {
          target: 'groups',
          intent: 'required',
          groupIds: ['68a22eea-0fd6-4f82-88ed-d9c8b315a567'],
        },
        campaignId: 'existing-campaign',
        stage: 'rollout',
      },
      'operator',
    );
    if (kind === 'publish')
      job = f.store.put('job', {
        ...job,
        result: { publicationId: f.publication.id, appId: f.app.id },
      });
    await f.worker.run(job);
    assert.equal(f.get(job).status, 'failed');
    assert.match(f.get(job).error, /rollout is active|finish the existing application rollout/);
  });
}

test('an expired replacement closes with an unknown Intune observation', async (t) => {
  const f = await fixture(t);
  const job = f.stop(await f.queue(), 'The publication changed.', {
    finishedAt: new Date(f.now() - 14 * 24 * hour).toISOString(),
  });
  const request = t.mock.method(f.graph, 'request', async () => {
    throw Object.assign(Error('Network timeout'), { code: 'ETIMEDOUT' });
  });
  await f.service.recovery.sweep();
  assert.equal(request.mock.callCount(), 1);
  assert.equal(f.get(job).status, 'cancelled');
  assert.equal(f.get(job).replacementRecovery.outcome, 'recovery-expired');
  assert.match(f.get(job).error, /Intune state unknown/);
  assert.equal(f.app.committedContentVersion, '1');
});
