import test from 'node:test';
import assert from 'node:assert/strict';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { Attention } from '../server/attention.js';
import { createApplication } from '../server/index.js';
import { once } from 'node:events';
import { lifecycleWaitKey } from '../server/lifecycle-conflicts.js';

const minute = 60_000;
const hour = 60 * minute;

async function fixture(t) {
  let time = Date.parse('2026-12-08T08:00:00Z');
  const now = () => time;
  const f = await packageRevisionFixture({ now });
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
    alerts: (prefix, id) =>
      new Attention(f.store, { now })
        .forTenant(f.tenant.id)
        .filter((item) => item.id === prefix + id),
  };
}

test('item 1: a wait keeps its attention clock when its blocker flips to an operator', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  const rollout = f.store.put('rollout', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: f.app.id,
    status: 'active',
    rings: [{ status: 'pending' }],
  });
  await f.worker.run(job);
  const started = f.get(job).lifecycleWaitStartedAt;
  assert.equal(started, f.now());
  f.advance(4 * hour);
  await f.worker.run(f.get(job));
  // The rollout reaches a ring that needs approval: the wait now belongs to an operator.
  f.store.put('rollout', {
    ...f.store.get('rollout', rollout.id, f.tenant.id),
    rings: [{ status: 'assigned' }, { status: 'pending', requireApproval: true }],
  });
  f.advance(hour);
  await f.worker.run(f.get(job));
  assert.equal(f.get(job).status, 'queued');
  f.advance(hour);
  const alerts = f.alerts('delivery-wait:', job.id);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].since, new Date(started).toISOString());
});

for (const deferred of [false, true])
  test(`item 3: a newer job keeps waiting behind a job held for fix approval after 14 days (stale wait: ${deferred})`, async (t) => {
    const f = await fixture(t);
    const requestId = 'fix-request-held';
    const job = await f.queue();
    // A held job may still carry the wait it had before the fix needed a decision, here on an
    // active rollout that the platform would run by itself.
    const rollout =
      deferred &&
      f.store.put('rollout', {
        tenantId: f.tenant.id,
        recipeId: 'another-profile',
        appId: 'another-app',
        status: 'active',
        rings: [{ status: 'pending' }],
      });
    const blocker = f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'publish',
      status: 'queued',
      payload: { recipeId: f.recipe.id, replacement: { requestId } },
      createdAt: new Date(f.now() - minute).toISOString(),
      ...(deferred
        ? {
            waitReason: 'deliveryDeferred',
            code: 'PACKAGE_REVISION_ROLLOUT_PENDING',
            details: { rolloutId: rollout.id, status: 'active' },
          }
        : {}),
    });
    f.store.put('updateHealthFix', {
      tenantId: f.tenant.id,
      requestId,
      status: 'proposed',
      recipeId: f.recipe.id,
    });
    await f.worker.run(job);
    assert.equal(f.get(job).details?.blockingJobId, blocker.id);
    f.advance(14 * 24 * hour);
    await f.service.recovery.sweep();
    await f.worker.run(f.get(job));
    assert.equal(f.get(job).status, 'queued');
    assert.notEqual(f.get(job).replacementRecovery?.outcome, 'lifecycle-wait-ended');
    assert.equal(f.alerts('delivery-wait:', job.id).length, 1);
  });

function missingOnRead(t, f) {
  const request = f.graph.request.bind(f.graph);
  t.mock.method(f.graph, 'request', async (tenant, path, method = 'GET', ...rest) => {
    if (method === 'GET' && path.endsWith('/' + f.app.id))
      throw Object.assign(Error('Not found'), { status: 404 });
    return request(tenant, path, method, ...rest);
  });
}

test('item 2: Cancel does not record a missing app from a single read', async (t) => {
  const f = await fixture(t);
  const job = await f.queue();
  missingOnRead(t, f);
  const cancelled = await f.service.cancel(f.tenant, job.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.replacementRecovery.outcome, 'operator-cancelled');
  assert.doesNotMatch(cancelled.error, /^The Intune app no longer exists/);
  assert.match(cancelled.error, /not confirmed/);
});

test('item 2: Cancel records a missing app that two reads confirmed', async (t) => {
  const f = await fixture(t);
  const queued = await f.queue();
  const job = f.store.put('job', {
    ...queued,
    replacementRecovery: {
      verificationObservation: {
        firstAt: f.now(),
        key: JSON.stringify(['app-missing', undefined, undefined]),
        since: f.now(),
      },
    },
  });
  f.advance(5 * minute);
  missingOnRead(t, f);
  const cancelled = await f.service.cancel(f.tenant, job.id);
  assert.equal(cancelled.replacementRecovery.outcome, 'app-missing');
});

test('item 5: a store failure before configuration starts releases the publication lock', async (t) => {
  const f = await fixture(t);
  const put = f.store.put.bind(f.store);
  let fail = true;
  t.mock.method(f.store, 'put', (kind, value, ...rest) => {
    if (kind === 'publication' && fail) {
      fail = false;
      throw Object.assign(Error('database is locked'), { code: 'SQLITE_BUSY' });
    }
    return put(kind, value, ...rest);
  });
  await assert.rejects(
    f.worker.configurePublication(f.tenant, f.publication, f.old),
    /database is locked/,
  );
  await assert.doesNotReject(async () => {
    try {
      await f.worker.configurePublication(f.tenant, f.publication, f.old);
    } catch (error) {
      if (/already running/.test(error.message)) throw error;
    }
  });
});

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
    post: (path, body = {}) =>
      fetch(`${base}/tenants/${f.tenant.id}${path}`, {
        method: 'POST',
        headers: { cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': session.csrf },
        body: JSON.stringify(body),
      }),
  };
}

for (const replacementFirst of [false, true])
  test(`item 8: Resume rollout proceeds past a package update waiting for it (replacement ${replacementFirst ? 'older' : 'newer'})`, async (t) => {
    const f = await fixture(t);
    const c = await application(t, f);
    const rolloutAt = new Date(f.now() + (replacementFirst ? minute : -minute)).toISOString();
    const job = await f.queue();
    const rollout = f.store.put('rollout', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      appId: f.app.id,
      status: 'paused',
      createdAt: rolloutAt,
      rings: [{ status: 'assigned' }, { status: 'pending' }],
    });
    f.advance(2 * minute);
    await c.worker.run(job);
    assert.equal(f.get(job).code, 'PACKAGE_REVISION_ROLLOUT_PENDING');
    const response = await c.post(`/rollouts/${rollout.id}/resume`);
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(f.store.get('rollout', rollout.id).status, 'active');
    // Ring dispatch uses the rollout's own place in line; the waiting update never blocks it.
    assert.doesNotThrow(() =>
      c.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.app.id, f.recipe.id),
    );
    // The package update keeps waiting for the started rollout.
    await c.worker.run(f.get(job));
    assert.equal(f.get(job).status, 'queued');
    assert.equal(f.get(job).code, 'PACKAGE_REVISION_ROLLOUT_PENDING');
  });

test('item 8: a rollout that waits on another operation has a clock and a six-hour attention item', async (t) => {
  const f = await fixture(t);
  const rollout = f.store.put('rollout', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: f.app.id,
    status: 'active',
    rings: [{ status: 'pending' }],
  });
  const operation = { code: 'CONFIGURATION_OPERATION_PENDING', details: { operationId: 'op-1' } };
  const conflict = () =>
    Object.assign(Error('Another Intune configuration operation is running.'), operation);
  f.worker.handleRolloutError(f.store.get('rollout', rollout.id), 0, conflict());
  const started = f.store.get('rollout', rollout.id).lifecycleWait.startedAt;
  assert.equal(started, f.now());
  f.advance(2 * hour);
  f.worker.handleRolloutError(f.store.get('rollout', rollout.id), 0, conflict());
  const waiting = f.store.get('rollout', rollout.id);
  assert.equal(waiting.lifecycleWait.startedAt, started);
  assert.equal(Date.parse(waiting.deliveryRetry.notBefore), f.now() + 5 * minute);
  assert.equal(f.alerts('rollout-wait:', rollout.id).length, 0);
  f.advance(4 * hour);
  const [item] = f.alerts('rollout-wait:', rollout.id);
  assert.equal(item.since, new Date(started).toISOString());
  assert.match(item.action.href, /intune-configuration\?operation=op-1/);
});

const operationConflict = () =>
  Object.assign(Error('Another Intune configuration operation is running.'), {
    code: 'CONFIGURATION_OPERATION_PENDING',
    details: { operationId: 'op-1' },
  });

for (const delayHours of [48, 0])
  test(`item 8: Resume records a wait only for a ring that is due (delay ${delayHours} h)`, async (t) => {
    const f = await fixture(t);
    const c = await application(t, f);
    const operation = f.store.put('intuneConfigurationOperation', {
      tenantId: f.tenant.id,
      status: 'running',
      recipeId: f.recipe.id,
      targetAppId: f.app.id,
      steps: [],
      createdAt: new Date(f.now() - hour).toISOString(),
    });
    const rollout = f.store.put('rollout', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      appId: f.app.id,
      status: 'paused',
      createdAt: new Date(f.now()).toISOString(),
      rings: [{ status: 'pending', delayHours, groupIds: [] }],
      // The same blocker as before the pause: only the pause separates the two waits.
      lifecycleWait: {
        key: lifecycleWaitKey(
          { code: 'CONFIGURATION_OPERATION_PENDING', details: { operationId: operation.id } },
          f.store,
          f.tenant.id,
        ),
        startedAt: f.now() - 9 * hour,
        attentionStartedAt: f.now() - 9 * hour,
      },
    });
    const response = await c.post(`/rollouts/${rollout.id}/resume`);
    assert.equal(response.status, 200, await response.clone().text());
    const resumed = f.store.get('rollout', rollout.id);
    assert.equal(resumed.status, 'active');
    if (delayHours) assert.equal(resumed.lifecycleWait, undefined);
    else {
      // A wait from before the pause does not carry its clock across the resume.
      assert.equal(resumed.lifecycleWait.startedAt, f.now());
      assert.equal(resumed.lifecycleWait.attentionStartedAt, f.now());
      assert.equal(resumed.deliveryRetry.index, 0);
    }
  });

test('item 8: pause, an error pause and a tick without a due ring clear the rollout wait', async (t) => {
  const f = await fixture(t);
  const c = await application(t, f);
  const put = (changes) =>
    f.store.put('rollout', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      appId: f.app.id,
      status: 'active',
      createdAt: new Date(f.now()).toISOString(),
      rings: [{ status: 'pending', delayHours: 0, groupIds: [] }],
      ...changes,
    });
  const rollout = put({});
  c.worker.handleRolloutError(f.store.get('rollout', rollout.id), 0, operationConflict());
  const old = f.store.get('rollout', rollout.id).lifecycleWait;
  assert.ok(old);
  // Pause drops the wait; a later resume starts a new clock.
  assert.equal((await c.post(`/rollouts/${rollout.id}/pause`)).status, 200);
  assert.equal(f.store.get('rollout', rollout.id).lifecycleWait, undefined);
  // An error pause drops it too.
  const errored = put({});
  c.worker.handleRolloutError(f.store.get('rollout', errored.id), 0, operationConflict());
  c.worker.handleRolloutError(f.store.get('rollout', errored.id), 0, Error('Group not found'));
  assert.equal(f.store.get('rollout', errored.id).status, 'paused');
  assert.equal(f.store.get('rollout', errored.id).lifecycleWait, undefined);
  // A worker tick that finds no due ring drops a wait left over from earlier.
  const later = put({ rings: [{ status: 'pending', delayHours: 48, groupIds: [] }] });
  f.store.put('rollout', { ...later, lifecycleWait: old });
  await c.worker.rings();
  assert.equal(f.store.get('rollout', later.id).lifecycleWait, undefined);
});

test('item 8: a rollout wait without a current blocker raises no attention item', async (t) => {
  const f = await fixture(t);
  const rollout = f.store.put('rollout', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: f.app.id,
    status: 'active',
    rings: [{ status: 'pending' }],
    lifecycleWait: {
      key: 'x',
      startedAt: f.now(),
      code: 'PACKAGE_REVISION_ROLLOUT_PENDING',
      details: { rolloutId: 'gone' },
    },
  });
  f.advance(7 * hour);
  assert.equal(f.alerts('rollout-wait:', rollout.id).length, 0);
});

test('item 2: an unconfirmed Cancel read never states which package remains active', async (t) => {
  const f = await fixture(t);
  const queued = await f.queue();
  const stagedUpdate = await f.runner('.', 'StageUpdate', {});
  // Staged but never activated: Intune shows the staged version with different fields.
  const job = f.store.put('job', {
    ...queued,
    status: 'failed',
    error: 'Stopped before activation',
    stagedUpdate,
    stagingCompletedAt: new Date(f.now()).toISOString(),
    uploadAttempted: true,
  });
  Object.assign(f.app, stagedUpdate.patch, { installCommandLine: 'changed by someone else' });
  const cancelled = await f.service.cancel(f.tenant, job.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.replacementRecovery.outcome, 'operator-cancelled');
  assert.match(cancelled.error, /not confirmed/);
  assert.doesNotMatch(cancelled.error, /remains active/);
});
