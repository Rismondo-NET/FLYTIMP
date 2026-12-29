import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { desiredFixture } from './desired-configuration-fixture.js';
import { createApplication } from '../server/index.js';
import {
  configurationPendingCode,
  desiredConfigurationPendingCode,
  publicationConfigurationPendingCode,
  systemOwnedLifecycleBlocker,
  withLifecycleRequester,
} from '../server/lifecycle-conflicts.js';
import { Store } from '../server/store.js';
import { HandoverRecovery } from '../server/handover-recovery.js';
import { Attention } from '../server/attention.js';
import { Worker } from '../server/worker.js';
import { IntuneConfiguration } from '../server/intune-configuration.js';
import { VersionTransitions } from '../server/version-transitions.js';
import { resolve } from 'node:path';
import { tempDir } from './temp.js';
import { IntuneConfigurationGraph } from './intune-configuration-fixture.js';
import { seedVersionTransitions } from './version-transitions-fixture.js';
import { passwordHash } from '../server/security.js';

const minute = 60_000;

// A queued job the worker deferred because `details` names its blocker, as deferJob stores it.
function waitingJob(store, tenantId, fields) {
  return store.put('job', {
    id: randomUUID(),
    tenantId,
    status: 'queued',
    waitReason: 'deliveryDeferred',
    origin: 'automatic',
    ...fields,
  });
}

async function desiredApplication(t) {
  const start = Date.parse('2026-12-09T08:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const f = desiredFixture();
  f.app.installExperience.deviceRestartBehavior = 'force';
  const c = createApplication({
    store: f.store,
    graph: f.graph,
    dataDir: tempDir('mutual-desired-'),
    password: 'Mutual wait fixture password',
  });
  t.after(() => f.store.close());
  const service = c.desiredConfiguration;
  const plan = async () => {
    const snapshot = await service.inspect(f.tenant, f.appId, 'operator');
    return service.preview(
      f.tenant,
      f.appId,
      {
        snapshotId: snapshot.id,
        expectedDesiredRevision: snapshot.desired.revision,
        choices: [{ key: 'app.restartBehavior', action: 'restore-desired' }],
        reason: 'Reviewed fixture reconciliation',
      },
      'operator',
    );
  };
  return { ...f, c, service, plan, start };
}

test('item 9: a desired configuration plan proceeds past an assignment that waits for it', async (t) => {
  const f = await desiredApplication(t);
  const plan = await f.plan();
  t.mock.timers.tick(minute);
  const later = { id: randomUUID(), createdAt: new Date().toISOString() };
  // The assignment queued after the plan: it waits for the plan.
  assert.throws(
    () =>
      f.c.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.appId, f.recipe.id, undefined, {
        requester: later,
      }),
    (error) => error.code === desiredConfigurationPendingCode && error.details.planId === plan.id,
  );
  const job = waitingJob(f.store, f.tenant.id, {
    id: later.id,
    createdAt: later.createdAt,
    kind: 'assign',
    payload: { recipeId: f.recipe.id, publicationId: f.publication.id },
    code: desiredConfigurationPendingCode,
    details: { planId: plan.id, status: plan.status, appId: f.appId },
    lifecycleWaitStartedAt: Date.now(),
  });
  // The plan never waits for the assignment that waits for it.
  f.service.start(f.tenant, plan.id, { revision: plan.revision }, 'operator');
  await f.service.tick();
  assert.equal(f.store.get('desiredPlan', plan.id, f.tenant.id).status, 'completed');
  assert.equal(f.store.get('job', job.id, f.tenant.id).status, 'queued');
  // With the plan finished, the assignment's own guard passes.
  f.c.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.appId, f.recipe.id, undefined, {
    requester: later,
  });
});

test('item 9: a desired configuration plan keeps its place in line until it starts writing', async (t) => {
  const f = await desiredApplication(t);
  const earlier = { id: randomUUID(), createdAt: new Date(f.start - minute).toISOString() };
  const plan = await f.plan();
  const guard = () =>
    f.c.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.appId, f.recipe.id, undefined, {
      requester: earlier,
    });
  // Work queued before the plan was reviewed goes first.
  guard();
  // Without a place in line the plan still protects the deployment.
  assert.throws(
    () => f.c.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.appId, f.recipe.id),
    { code: desiredConfigurationPendingCode },
  );
  // Work that has started is never reordered.
  f.store.put('desiredPlan', { ...f.store.get('desiredPlan', plan.id), status: 'running' });
  assert.throws(guard, { code: desiredConfigurationPendingCode });
});

// A queued job that has not run yet, before the worker ever deferred it.
function queuedJob(f, fields) {
  return f.store.put('job', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    status: 'queued',
    kind: 'assign',
    origin: 'automatic',
    createdAt: new Date().toISOString(),
    payload: { recipeId: f.recipe.id, publicationId: f.publication.id },
    ...fields,
  });
}
const jobGuard = (f, requester) =>
  f.c.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.appId, f.recipe.id, undefined, {
    requester,
  });

test('item 9: an older plan goes first past a later job that has not run, then the job proceeds', async (t) => {
  const f = await desiredApplication(t);
  const plan = await f.plan();
  f.service.start(f.tenant, plan.id, { revision: plan.revision }, 'operator');
  t.mock.timers.tick(minute);
  const job = queuedJob(f, {});
  const requester = { id: job.id, createdAt: job.createdAt };
  // The later job waits for the plan.
  assert.throws(() => jobGuard(f, requester), { code: desiredConfigurationPendingCode });
  // The plan does not wait for the job behind it and never stops as partial.
  await f.service.tick();
  assert.equal(f.store.get('desiredPlan', plan.id, f.tenant.id).status, 'completed');
  // The job then proceeds.
  jobGuard(f, requester);
});

test('item 9: a plan waits with a clock behind an older job and never turns partial', async (t) => {
  const f = await desiredApplication(t);
  const plan = await f.plan();
  f.service.start(f.tenant, plan.id, { revision: plan.revision }, 'operator');
  t.mock.timers.tick(minute);
  // A guided deployment reviewed before the plan queued its job after the plan started.
  const order = { id: randomUUID(), createdAt: new Date(f.start - minute).toISOString() };
  const job = queuedJob(f, {
    payload: { recipeId: f.recipe.id, publicationId: f.publication.id, lifecycleOrder: order },
  });
  await f.service.tick();
  let waiting = f.store.get('desiredPlan', plan.id, f.tenant.id);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.lifecycleWait.startedAt, Date.now());
  assert.equal(waiting.lifecycleWait.details.blockingJobId, job.id);
  assert.equal(waiting.waitNotBefore, new Date(Date.now() + minute).toISOString());
  // The older job is not held back by the waiting plan.
  jobGuard(f, order);
  // Inside the back-off the plan does not run again.
  await f.service.tick();
  assert.deepEqual(f.store.get('desiredPlan', plan.id, f.tenant.id), waiting);
  // Still blocked after the back-off: the wait keeps its clock.
  t.mock.timers.tick(minute);
  await f.service.tick();
  waiting = f.store.get('desiredPlan', plan.id, f.tenant.id);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.lifecycleWait.startedAt, Date.now() - minute);
  // Once the job finished, the plan runs and clears its wait.
  f.store.put('job', { ...f.store.get('job', job.id, f.tenant.id), status: 'succeeded' });
  t.mock.timers.tick(minute);
  await f.service.tick();
  const done = f.store.get('desiredPlan', plan.id, f.tenant.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.lifecycleWait, undefined);
  assert.equal(done.waitNotBefore, undefined);
});

test('item 9: starting a plan behind an older queued job queues it with a wait and says why', async (t) => {
  const f = await desiredApplication(t);
  const plan = await f.plan();
  t.mock.timers.tick(minute);
  const order = { id: randomUUID(), createdAt: new Date(f.start - minute).toISOString() };
  const job = queuedJob(f, {
    payload: { recipeId: f.recipe.id, publicationId: f.publication.id, lifecycleOrder: order },
  });
  // The operator's start succeeds: the plan is queued and waits behind the earlier job.
  const started = f.service.start(f.tenant, plan.id, { revision: plan.revision }, 'operator');
  assert.equal(started.status, 'queued');
  assert.match(started.error, /Waiting for the earlier profile job on this deployment to finish/);
  assert.equal(started.lifecycleWait.startedAt, Date.now());
  assert.equal(started.lifecycleWait.details.blockingJobId, job.id);
  assert.equal(started.waitNotBefore, new Date(Date.now() + minute).toISOString());
  assert.deepEqual(f.store.get('desiredPlan', plan.id, f.tenant.id), started);
  // The earlier job is not held back, and the plan runs once it finished.
  jobGuard(f, order);
  f.store.put('job', { ...f.store.get('job', job.id, f.tenant.id), status: 'succeeded' });
  t.mock.timers.tick(minute);
  await f.service.tick();
  const done = f.store.get('desiredPlan', plan.id, f.tenant.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.lifecycleWait, undefined);
});

function ownerlessFixture(t) {
  let time = Date.parse('2026-12-09T08:00:00Z');
  const now = () => time;
  const store = new Store(':memory:', { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'alpha',
    name: 'Alpha',
    directoryId: randomUUID(),
    connectionStatus: 'connected',
  });
  const recipe = store.put('recipe', { id: 'profile-one', tenantId: tenant.id, name: 'Fixture' });
  const worker = { deployment: { locks: new Set() }, intuneConfiguration: { locks: new Set() } };
  const recovery = new HandoverRecovery(store, worker, { now });
  const operation = (fields) =>
    store.put('intuneConfigurationOperation', {
      id: randomUUID(),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId: recipe.id,
      targetAppId: randomUUID(),
      status: 'partial',
      failureClass: 'transient',
      error: 'Graph 503',
      steps: [{ id: '0', kind: 'tags', status: 'pending' }],
      ...fields,
    });
  // The wait an assignment records behind the operation, as the lifecycle guard reports it.
  const waitFor = (op) => ({
    code: configurationPendingCode,
    details: { operationId: op.id, status: op.status, failureClass: op.failureClass },
  });
  const get = (op) => store.get('intuneConfigurationOperation', op.id, tenant.id);
  return {
    store,
    tenant,
    recipe,
    worker,
    recovery,
    operation,
    waitFor,
    get,
    now,
    advance: (ms) => (time += ms),
  };
}

test('item 11: a publication configuration the platform started is closed once its publication has finished', async (t) => {
  const f = ownerlessFixture(t);
  const publication = (fields) =>
    f.store.put('publication', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      appId: randomUUID(),
      ...fields,
    });
  const deleted = publication({ deletedAt: new Date(f.now()).toISOString() });
  const finished = publication({ configurationStatus: 'completed' });
  const byDeleted = f.operation({ origin: 'publication', publicationId: deleted.id });
  const running = f.operation({
    origin: 'publication',
    publicationId: finished.id,
    status: 'running',
    failureClass: undefined,
  });
  // The waiting assignment counts the operation as platform-owned: it would only time out.
  assert.equal(systemOwnedLifecycleBlocker(f.store, f.tenant.id, f.waitFor(byDeleted)), true);
  f.recovery.heal();
  assert.equal(f.get(byDeleted).status, 'partial', 'an operation keeps a five-minute grace');
  f.advance(5 * minute);
  f.recovery.heal();
  for (const op of [byDeleted, running]) {
    const closed = f.get(op);
    assert.equal(closed.status, 'cancelled', closed.id);
    assert.equal(closed.cancelledBy, 'worker');
    assert.match(closed.closureReason, /without an owner/);
  }
  // A cancelled operation holds nothing: the waiting work passes it on its own next check, so its
  // wait stays platform work until then and never asks for a person.
  assert.equal(systemOwnedLifecycleBlocker(f.store, f.tenant.id, f.waitFor(byDeleted)), true);
  const audits = f.store
    .prepare('SELECT detail FROM audit WHERE action = ?')
    .all('intune.configuration.ownerless.closed')
    .map((row) => JSON.parse(row.detail));
  assert.equal(audits.length, 2);
  assert.ok(audits.every((detail) => detail.retainedAppliedChanges === true));
});

test('item 11: an operation with a live owner, its own recovery or a held lock is left alone', async (t) => {
  const f = ownerlessFixture(t);
  const pending = f.store.put('publication', {
    id: 'publication-pending',
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: randomUUID(),
    configurationStatus: 'pending',
  });
  const ops = [
    f.operation({ origin: 'publication', publicationId: pending.id }),
    f.operation({ origin: 'publication', failureClass: 'permanent' }),
    // Hand-over journals keep their own recovery.
    f.operation({ origin: 'handover', publicationId: 'missing-publication' }),
  ];
  // A version transition closes its own operations, finished or not.
  for (const status of ['paused', 'completed']) {
    const owned = f.operation({ origin: 'transition' });
    f.store.put('versionTransition', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      status,
      steps: [{ kind: 'integration', snapshot: { id: owned.id } }],
    });
    ops.push(owned);
  }
  const locked = f.operation({ origin: 'operator', publicationId: pending.id });
  f.worker.deployment.locks.add(f.tenant.id + ':' + locked.targetAppId);
  f.advance(10 * minute);
  f.recovery.heal();
  for (const op of [...ops, locked]) {
    assert.equal(f.get(op).status, op.status, op.id);
    assert.equal(f.get(op).failureClass, op.failureClass, op.id);
  }
});

test('item 11: an operator-started or unrecorded operation is handed back with high attention, never closed', async (t) => {
  const f = ownerlessFixture(t);
  // Its publication's configuration had already finished: only a person knows why it was applied.
  const finished = f.store.put('publication', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: randomUUID(),
    configurationStatus: 'completed',
  });
  const operator = f.operation({ origin: 'operator', publicationId: finished.id });
  // Earlier releases did not record who started a publication configuration.
  const legacy = f.operation({ publicationId: finished.id });
  const unreferenced = f.operation({ origin: 'transition' });
  f.advance(5 * minute);
  f.recovery.heal();
  const attention = new Attention(f.store, { now: f.now }).forTenant(f.tenant.id);
  for (const [op, failureClass, title, detail] of [
    [operator, 'operator', 'Intune configuration needs attention', /started by an operator/],
    [legacy, 'ownerless', 'Intune configuration operation has no owner', /No owner can finish/],
    [unreferenced, 'ownerless', 'Intune configuration operation has no owner', /No owner/],
  ]) {
    const handed = f.get(op);
    assert.equal(handed.status, 'partial', op.id);
    assert.equal(handed.failureClass, failureClass, op.id);
    // The waiting assignment now belongs to an operator: it keeps waiting instead of timing out.
    assert.equal(systemOwnedLifecycleBlocker(f.store, f.tenant.id, f.waitFor(handed)), false);
    const item = attention.find((row) => row.id === 'configuration-operation:' + op.id);
    assert.equal(item?.severity, 'critical', op.id);
    assert.equal(item.title, title);
    assert.match(item.detail, detail);
    // Only a publication's configuration can be resumed; any other operation offers cancel only.
    if (op === unreferenced) {
      assert.match(
        item.detail,
        /cannot be resumed. Review the changes it applied, then cancel it./,
      );
      assert.doesNotMatch(item.detail, /resume or cancel/);
      assert.equal(item.action.label, 'Review and cancel operation');
    } else assert.match(item.detail, /resume or cancel it/);
  }
});

test('item 6: a handed-back operation whose publication was deleted offers cancel only', async (t) => {
  const f = ownerlessFixture(t);
  const publication = (fields = {}) =>
    f.store.put('publication', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      appId: randomUUID(),
      configurationStatus: 'completed',
      ...fields,
    });
  // Deleted before the hand-back: its publicationId is still set, but nothing can apply it again.
  const deleted = f.operation({
    origin: 'operator',
    publicationId: publication({ deletedAt: new Date(f.now()).toISOString() }).id,
  });
  // Deleted after the hand-back.
  const later = publication();
  const deletedLater = f.operation({ origin: 'operator', publicationId: later.id });
  f.advance(5 * minute);
  f.recovery.heal();
  assert.match(
    f.get(deleted).error,
    /stopped before it finished. It cannot be resumed. Review the changes it applied, then cancel it./,
  );
  assert.match(f.get(deletedLater).error, /Review it, then resume or cancel it./);
  const items = () =>
    new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .filter((row) => row.kind === 'configuration');
  const view = () => new IntuneConfiguration(f.store, {}, { now: f.now }).view(f.tenant).operations;
  const offered = (op) => {
    const item = items().find((row) => row.id === 'configuration-operation:' + op.id);
    return {
      cancelOnly: item.action.label === 'Review and cancel operation',
      resumeOffered: /resume or cancel/.test(item.detail),
      resumable: view().find((row) => row.id === op.id).resumable,
    };
  };
  const cancelOnly = { cancelOnly: true, resumeOffered: false, resumable: false };
  assert.deepEqual(offered(deleted), cancelOnly);
  assert.deepEqual(offered(deletedLater), {
    cancelOnly: false,
    resumeOffered: true,
    resumable: true,
  });
  f.store.put('publication', { ...later, deletedAt: new Date(f.now()).toISOString() });
  assert.deepEqual(offered(deletedLater), cancelOnly);
  assert.match(
    items().find((row) => row.id === 'configuration-operation:' + deletedLater.id).detail,
    /Its publication no longer exists, so it cannot be resumed./,
  );
});

// The application with the publication configuration fixture, the real API and one pinned clock.
// The fixture records are dated 2026-01-01 and 2026-02-01, with a deadline on 2027-01-01.
async function configurationApplication(t, name) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-03-01T08:00:00Z') });
  const now = () => Date.now();
  const graph = new IntuneConfigurationGraph();
  const c = createApplication({
    dataDir: tempDir(name),
    graph,
    now,
    password: 'Configuration origin fixture password',
  });
  const f = seedVersionTransitions(c.store);
  c.store.put('user', {
    id: 'origin-operator',
    name: 'operator',
    role: 'operator',
    tenantIds: [f.tenant.id],
    passwordHash: passwordHash('Configuration origin operator'),
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  c.store.put('recipe', { ...c.store.all('recipe', 'local')[0], ...f.recipe });
  for (const purpose of ['install', 'update'])
    await c.intuneConfiguration.save(
      f.tenant,
      f.recipe.id,
      { purpose, scopeTagIds: ['7'] },
      'operator',
    );
  const operation = (publication) =>
    c.store
      .all('intuneConfigurationOperation', f.tenant.id)
      .find((o) => o.publicationId === publication.id);
  // An operator acting from the console.
  const operatorPost = async (path, body = {}) => {
    const base = `http://127.0.0.1:${server.address().port}/api`;
    const login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username: 'origin-operator',
        password: 'Configuration origin operator',
      }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const { csrf } = await login.json();
    return fetch(`${base}/tenants/${f.tenant.id}${path}`, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ expectedDirectoryId: f.tenant.directoryId, ...body }),
    });
  };
  const operatorApply = (publication) =>
    operatorPost(`/intune-configuration/publications/${publication.id}/apply`);
  // An automatic configuration stopped and recovery handed its operation back to an operator.
  const handBack = (publication) => {
    const build = c.store.put('build', { tenantId: f.tenant.id, recipeId: f.recipe.id });
    c.store.put('publication', {
      ...c.store.get('publication', publication.id, f.tenant.id),
      directoryId: f.tenant.directoryId,
      buildId: build.id,
      configurationStatus: 'pending',
      createdAt: new Date(now() - 60 * minute).toISOString(),
    });
    const completed = operation(publication);
    return c.store.put('intuneConfigurationOperation', {
      ...completed,
      status: 'partial',
      failureClass: 'ownerless',
      handedBackAt: new Date(now()).toISOString(),
      error: 'No owner can resume this Intune configuration operation.',
      steps: completed.steps.map((step) => ({ ...step, status: 'pending' })),
    });
  };
  return { c, f, graph, operation, operatorApply, operatorPost, handBack, now };
}

test('item 11: production records who started a publication configuration', async (t) => {
  const { c, f, operation, operatorApply } = await configurationApplication(
    t,
    'configuration-origin-',
  );
  // The automatic publication configuration, as the worker runs it.
  const result = await c.worker.intuneConfiguration.applyPublication(f.tenant, f.source);
  assert.equal(operation(f.source)?.origin, 'publication', JSON.stringify(result));
  const response = await operatorApply(f.target);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(operation(f.target)?.origin, 'operator');
});

test('item 5: a handed-back operation is resumed only by an operator, never by the automatic retry', async (t) => {
  const { c, f, operation, operatorApply, handBack } = await configurationApplication(
    t,
    'configuration-handed-back-',
  );
  await c.worker.intuneConfiguration.applyPublication(f.tenant, f.source);
  const handedBack = handBack(f.source);
  // The automatic retry loop picks up the pending publication configuration.
  t.mock.timers.tick(10 * minute);
  t.mock.method(c.worker.assignmentControls, 'applyPublication', async () => ({}));
  await c.worker.retryPublicationConfiguration();
  const untouched = operation(f.source);
  assert.equal(untouched.status, 'partial');
  assert.equal(untouched.failureClass, 'ownerless');
  assert.equal(untouched.handedBackAt, handedBack.handedBackAt);
  assert.ok(untouched.steps.every((step) => step.status === 'pending'));
  const publication = c.store.get('publication', f.source.id, f.tenant.id);
  assert.equal(publication.configurationRetry?.state, 'operator');
  assert.match(publication.configurationError, /An operator must resume or cancel/);
  // The operator's explicit apply resumes it and ends the hand-back.
  const response = await operatorApply(f.source);
  assert.equal(response.status, 200, await response.clone().text());
  const resumed = operation(f.source);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.failureClass, undefined);
  assert.equal(resumed.handedBackAt, undefined);
  assert.equal(resumed.resumedBy, 'operator');
  // The same action finished the publication's configuration: the app is unblocked.
  const finished = c.store.get('publication', f.source.id, f.tenant.id);
  assert.equal(finished.configurationStatus, 'completed');
  assert.equal(finished.configurationRetry, undefined);
});

test('item 4: one operator configuration retry recovers a handed-back operation and its publication', async (t) => {
  const { c, f, operation, operatorPost, handBack } = await configurationApplication(
    t,
    'configuration-operator-retry-',
  );
  await c.worker.intuneConfiguration.applyPublication(f.tenant, f.source);
  handBack(f.source);
  t.mock.method(c.worker.assignmentControls, 'applyPublication', async () => ({}));
  const response = await operatorPost(`/publications/${f.source.id}/configuration/retry`);
  assert.equal(response.status, 200, await response.clone().text());
  const resumed = operation(f.source);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.failureClass, undefined);
  assert.equal(resumed.handedBackAt, undefined);
  const publication = c.store.get('publication', f.source.id, f.tenant.id);
  assert.equal(publication.configurationStatus, 'completed');
  assert.equal(publication.configurationRetry, undefined);
});

test('item 5: an earlier-release operation whose publication still owns it is not handed back', async (t) => {
  const f = ownerlessFixture(t);
  const publication = (configurationStatus) =>
    f.store.put('publication', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      appId: randomUUID(),
      configurationStatus,
    });
  // No origin: recorded before this release.
  const owned = f.operation({ status: 'running', publicationId: publication('pending').id });
  const finished = f.operation({ status: 'running', publicationId: publication('completed').id });
  f.advance(5 * minute);
  f.recovery.heal();
  const left = f.get(owned);
  assert.equal(left.status, 'running');
  assert.equal(left.failureClass, 'transient');
  assert.equal(left.handedBackAt, undefined);
  // Once its publication finished, the unknown starter decides: handed back, never closed.
  assert.equal(f.get(finished).status, 'partial');
  assert.equal(f.get(finished).failureClass, 'ownerless');
});

test('round 11 item 7: a crashed operation whose publication was handed to an operator goes to that operator', async (t) => {
  const f = ownerlessFixture(t);
  const publication = f.store.put('publication', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: randomUUID(),
    configurationStatus: 'failed',
    configurationRetry: { attempts: 3, state: 'operator' },
  });
  const crashed = f.operation({
    origin: 'publication',
    publicationId: publication.id,
    status: 'running',
    failureClass: undefined,
  });
  // Running looks like platform work, but the automatic retry never picks this publication up.
  f.advance(5 * minute);
  f.recovery.heal();
  const handed = f.get(crashed);
  assert.equal(handed.status, 'partial');
  assert.equal(handed.failureClass, 'ownerless');
  assert.ok(handed.handedBackAt);
  assert.match(handed.error, /handed to an operator\. Review it, then resume or cancel it\./);
  assert.equal(systemOwnedLifecycleBlocker(f.store, f.tenant.id, f.waitFor(handed)), false);
  // Nothing was undone or closed, and its publication is unchanged.
  assert.deepEqual(handed.steps, crashed.steps);
  assert.deepEqual(f.store.get('publication', publication.id, f.tenant.id), publication);
});

test('item 11: a pending publication configuration that nothing can finish goes to an operator', async (t) => {
  const f = ownerlessFixture(t);
  const data = tempDir('ownerless-publication-');
  const worker = new Worker(f.store, {}, resolve('.'), data, async () => {
    throw Error('No runner in this fixture');
  });
  worker.now = f.now;
  const publication = (fields) =>
    f.store.put('publication', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      recipeId: f.recipe.id,
      appId: randomUUID(),
      version: '1.0',
      configurationStatus: 'pending',
      createdAt: new Date(f.now()).toISOString(),
      ...fields,
    });
  const build = f.store.put('build', { tenantId: f.tenant.id, recipeId: f.recipe.id });
  const withoutPackage = publication({});
  const exhausted = publication({ buildId: build.id, configurationRetry: { attempts: 6 } });
  const ownedByUpload = publication({});
  f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'queued',
    payload: { recipeId: f.recipe.id },
    result: { publicationId: ownedByUpload.id },
  });
  const wait = (p) => ({
    code: publicationConfigurationPendingCode,
    details: { publicationId: p.id, status: 'pending' },
  });
  assert.equal(systemOwnedLifecycleBlocker(f.store, f.tenant.id, wait(withoutPackage)), true);
  worker.handBackOwnerlessConfiguration();
  // A retry needs the package build: without one, the message names what does work instead.
  const handBackMessage = new Map([
    [
      withoutPackage,
      /no longer exists, so its configuration cannot be retried. Remove this version, or publish the application again./,
    ],
    [exhausted, /No automatic step can finish/],
  ]);
  for (const p of [withoutPackage, exhausted]) {
    const current = f.store.get('publication', p.id, f.tenant.id);
    assert.equal(current.configurationStatus, 'failed');
    assert.equal(current.configurationRetry.state, 'operator');
    assert.match(current.configurationError, handBackMessage.get(p));
    assert.equal(systemOwnedLifecycleBlocker(f.store, f.tenant.id, wait(p)), false);
  }
  assert.equal(
    f.store.get('publication', ownedByUpload.id, f.tenant.id).configurationStatus,
    'pending',
  );
  // The hand-back is high attention, not the ordinary configuration review.
  const items = new Map(
    new Attention(f.store, { now: f.now }).forTenant(f.tenant.id).map((item) => [item.id, item]),
  );
  for (const p of [withoutPackage, exhausted]) {
    const item = items.get('configuration:' + p.id);
    assert.equal(item?.severity, 'critical');
    assert.equal(item.title, 'Intune app configuration has no automatic owner');
    assert.match(
      item.detail,
      p === exhausted
        ? /Review the publication, then retry its configuration/
        : /Remove this version, or publish the application again/,
    );
    if (p === withoutPackage) assert.doesNotMatch(item.detail, /retry its configuration/);
  }
});

test('item 3: a wait only a person can end is high and names the step; platform work continues automatically', async (t) => {
  const f = ownerlessFixture(t);
  const rollout = f.store.put('rollout', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: randomUUID(),
    version: '1.0',
    status: 'active',
    rings: [{ name: 'Pilot', status: 'pending', groupIds: [] }],
  });
  const transition = f.store.put('versionTransition', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    targetVersion: '2.0',
    status: 'active',
    error: 'Waiting for the earlier rollout of this application to finish.',
    lifecycleWait: {
      key: 'rollout-wait',
      startedAt: f.now() - 7 * 3600_000,
      code: 'DELIVERY_DEFERRED',
      details: { rolloutId: rollout.id, status: 'active' },
    },
  });
  const item = () =>
    new Attention(f.store, { now: f.now })
      .forTenant(f.tenant.id)
      .find((entry) => entry.id === 'transition-wait:' + transition.id);
  // The rollout the platform runs: the transition continues automatically.
  assert.equal(item().severity, 'warning');
  assert.match(item().detail, /It continues automatically./);
  const cases = [
    [{ status: 'paused' }, /Resume or cancel the paused rollout./],
    [
      { rings: [{ name: 'Pilot', status: 'pending', groupIds: [], requireApproval: true }] },
      /Approve the next ring of the rollout, or cancel it./,
    ],
  ];
  for (const [fields, step] of cases) {
    f.store.put('rollout', { ...rollout, ...fields });
    const shown = item();
    assert.equal(shown.severity, 'critical');
    assert.equal(shown.title, 'Version transition is waiting for a person');
    assert.match(shown.detail, step);
    assert.doesNotMatch(shown.detail, /continues automatically/);
  }
});

test('item 11: paused automatic updates make a pending publication configuration operator-owned', async (t) => {
  const f = ownerlessFixture(t);
  const publication = f.store.put('publication', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: randomUUID(),
    automatic: true,
    configurationStatus: 'pending',
  });
  const subscription = f.store.put('subscription', {
    id: `${f.tenant.id}:${f.recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoPublish: true,
    paused: false,
  });
  const wait = {
    code: publicationConfigurationPendingCode,
    details: { publicationId: publication.id, status: 'pending' },
  };
  assert.equal(systemOwnedLifecycleBlocker(f.store, f.tenant.id, wait), true);
  f.store.put('subscription', { ...subscription, paused: true });
  assert.equal(systemOwnedLifecycleBlocker(f.store, f.tenant.id, wait), false);
});

test('item 11c: an application lock held by one holder for 6 hours raises high attention and is never released', async (t) => {
  let time = Date.parse('2026-12-09T08:00:00Z');
  const now = () => time;
  const password = 'Lock attention fixture password 2026';
  const c = createApplication({ dataDir: tempDir('lock-attention-'), now, password });
  const tenant = c.store.put('tenant', { id: 'alpha', name: 'Alpha', directoryId: randomUUID() });
  const recipe = c.store.put('recipe', { id: randomUUID(), tenantId: tenant.id, name: 'Fixture' });
  const appId = randomUUID();
  c.store.put('publication', {
    id: randomUUID(),
    tenantId: tenant.id,
    recipeId: recipe.id,
    appId,
    version: '1.0',
  });
  const holder = c.store.put('job', {
    id: randomUUID(),
    tenantId: tenant.id,
    kind: 'assign',
    status: 'running',
    payload: { recipeId: recipe.id },
    createdAt: new Date(time).toISOString(),
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  // A fresh session per read: the fixture clock moves past the session lifetime.
  const items = async () => {
    const login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const response = await fetch(base + '/attention', { headers: { cookie } });
    assert.equal(response.status, 200);
    const body = await response.json();
    return (Array.isArray(body) ? body : body.items || []).filter((row) =>
      String(row.id).startsWith('application-lock:'),
    );
  };
  const locks = c.worker.deployment.locks;
  const key = tenant.id + ':' + appId;
  // The worker takes the lock while it runs the job, as job runs do.
  withLifecycleRequester(holder, () => locks.add(key));
  const token = locks.token(key);
  time += 6 * 60 * minute;
  assert.deepEqual(await items(), [], 'exactly 6 hours is not yet a long hold');
  time += minute;
  const [item] = await items();
  assert.equal(item?.id, 'application-lock:' + token);
  assert.equal(item.severity, 'critical');
  assert.equal(item.application, 'Fixture');
  assert.match(item.detail, /Fixture is locked/);
  assert.match(item.detail, new RegExp(`by the assign job ${holder.id}`));
  assert.match(item.detail, /never released automatically/);
  assert.deepEqual(item.action, { type: 'job', id: holder.id, label: 'Review holding job' });
  // Reading attention and a later pass change nothing: the same holder keeps the same lock.
  time += 24 * 60 * minute;
  assert.equal((await items())[0]?.id, 'application-lock:' + token);
  assert.equal(locks.has(key), true);
  assert.equal(locks.token(key), token);
  // Released: the item clears, and the next holder starts its own clock.
  locks.delete(key);
  assert.deepEqual(await items(), []);
  locks.add(key);
  assert.deepEqual(await items(), []);
});

test('item 11c: a long-held lock names and links its real holder: the running job or the transition', async (t) => {
  let time = Date.parse('2026-12-09T08:00:00Z');
  const now = () => time;
  const c = createApplication({
    dataDir: tempDir('lock-holder-'),
    now,
    password: 'Lock holder fixture password 2026',
  });
  t.after(() => c.store.close());
  const tenant = c.store.put('tenant', {
    id: 'alpha',
    name: 'Alpha',
    directoryId: randomUUID(),
    connectionStatus: 'connected',
  });
  const locks = c.worker.deployment.locks;
  const held = new Map();
  // A guided deployment's job: it carries the deployment's place in line, but the job holds the lock.
  const flowJob = c.store.put('job', {
    id: randomUUID(),
    tenantId: tenant.id,
    kind: 'assign',
    status: 'queued',
    createdAt: new Date(time).toISOString(),
    payload: { lifecycleOrder: { id: randomUUID(), createdAt: new Date(time).toISOString() } },
  });
  const jobKey = tenant.id + ':' + randomUUID();
  t.mock.method(c.worker, 'runJob', async () => locks.add(jobKey));
  await c.worker.run(flowJob);
  // A version transition takes its locks for its own writes.
  const transition = c.store.put('versionTransition', {
    tenantId: tenant.id,
    recipeId: randomUUID(),
    status: 'active',
    sourceAppId: randomUUID(),
    targetAppId: randomUUID(),
    steps: [],
  });
  const service = new VersionTransitions(c.store, c.worker.graph, c.worker, { now });
  t.mock.method(service, 'writeGate', () => {
    for (const row of locks.holders()) held.set(row.key, row.holder);
    throw Object.assign(Error('Fixture stopped the transition before writing'), { status: 409 });
  });
  await service.advance(tenant, transition.id).catch(() => {});
  const transitionKey = tenant.id + ':' + transition.targetAppId;
  assert.deepEqual(held.get(transitionKey), { type: 'transition', id: transition.id });
  locks.add(transitionKey, held.get(transitionKey));
  time += 7 * 60 * minute;
  const items = new Attention(c.store, { now, applicationLocks: [locks] })
    .forTenant(tenant.id)
    .filter((row) => row.id.startsWith('application-lock:'));
  const byJob = items.find((row) => row.detail.includes(flowJob.id));
  assert.match(byJob?.detail, new RegExp(`by the assign job ${flowJob.id}`));
  assert.deepEqual(byJob.action, { type: 'job', id: flowJob.id, label: 'Review holding job' });
  const byTransition = items.find((row) => row.detail.includes(transition.id));
  assert.match(byTransition?.detail, new RegExp(`by the version transition ${transition.id}`));
  assert.equal(byTransition.action?.href, '#transitions?transition=' + transition.id);
});

test('item 4: a transition configuration lock and a publication configuration retry lock name their holders', async (t) => {
  let time = Date.parse('2026-12-09T08:00:00Z');
  const now = () => time;
  const c = createApplication({
    dataDir: tempDir('lock-holder-typed-'),
    now,
    password: 'Lock holder fixture password 2026',
  });
  t.after(() => c.store.close());
  const tenant = c.store.put('tenant', {
    id: 'alpha',
    name: 'Alpha',
    directoryId: randomUUID(),
    connectionStatus: 'connected',
  });
  const configurationLocks = c.intuneConfiguration.locks;
  const configurationKey = tenant.id + ':configuration';
  // A transition step takes the tenant configuration lock through the configuration service.
  const transition = c.store.put('versionTransition', {
    tenantId: tenant.id,
    recipeId: randomUUID(),
    status: 'active',
    sourceAppId: randomUUID(),
    targetAppId: randomUUID(),
    steps: [],
  });
  const service = new VersionTransitions(c.store, c.worker.graph, c.worker, { now });
  t.mock.method(service, 'writeGate', () => {
    c.intuneConfiguration.acquireConfigurationLock(configurationKey);
    throw Object.assign(Error('Fixture stopped the transition after taking the lock'), {
      status: 409,
    });
  });
  await service.advance(tenant, transition.id).catch(() => {});
  assert.deepEqual(
    configurationLocks.holders().find((row) => row.key === configurationKey)?.holder,
    { type: 'transition', id: transition.id },
  );
  // The publication configuration retry runs outside any job.
  const recipe = c.store.put('recipe', { id: randomUUID(), tenantId: tenant.id, name: 'Fixture' });
  const build = c.store.put('build', { tenantId: tenant.id, recipeId: recipe.id });
  const publication = c.store.put('publication', {
    id: randomUUID(),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: recipe.id,
    appId: randomUUID(),
    version: '1.0',
    buildId: build.id,
    configurationStatus: 'pending',
    createdAt: new Date(time - 10 * minute).toISOString(),
  });
  time += 10 * minute;
  const appKey = tenant.id + ':' + publication.appId;
  t.mock.method(c.worker, 'configurePublication', async () =>
    c.worker.deployment.locks.add(appKey),
  );
  await c.worker.retryPublicationConfiguration();
  assert.deepEqual(c.worker.deployment.locks.holders().find((row) => row.key === appKey)?.holder, {
    type: 'publication',
    id: publication.id,
  });
  time += 7 * 60 * minute;
  const items = new Attention(c.store, {
    now,
    applicationLocks: [c.worker.deployment.locks, configurationLocks],
  })
    .forTenant(tenant.id)
    .filter((row) => row.id.startsWith('application-lock:'));
  const byTransition = items.find((row) => row.detail.startsWith('Intune configuration'));
  assert.match(byTransition?.detail, new RegExp(`by the version transition ${transition.id}`));
  assert.equal(byTransition.action?.href, '#transitions?transition=' + transition.id);
  const byRetry = items.find((row) => row.detail.includes(publication.id));
  assert.match(
    byRetry?.detail,
    new RegExp(`by the configuration retry of publication ${publication.id}`),
  );
  assert.match(byRetry.action?.href, new RegExp(`publication=${publication.id}`));
});

test('item 5b: locks taken by an operator request name the operator', async (t) => {
  const { c, f, graph, operatorApply, now } = await configurationApplication(
    t,
    'configuration-operator-holder-',
  );
  const held = new Map();
  const request = graph.request.bind(graph);
  t.mock.method(graph, 'request', (...args) => {
    for (const locks of [c.worker.deployment.locks, c.intuneConfiguration.locks])
      for (const row of locks.holders()) held.set(row.key, row.holder);
    return request(...args);
  });
  const response = await operatorApply(f.target);
  assert.equal(response.status, 200, await response.clone().text());
  const appKey = f.tenant.id + ':' + f.target.appId;
  const configurationKey = f.tenant.id + ':configuration';
  const operator = { type: 'operator', id: 'origin-operator' };
  assert.deepEqual(held.get(appKey), operator);
  assert.deepEqual(held.get(configurationKey), operator);
  // The six-hour item names the operator who holds the lock.
  const locks = c.worker.deployment.locks;
  locks.add(appKey, held.get(appKey));
  t.mock.timers.tick(7 * 60 * minute);
  const item = new Attention(c.store, { now, applicationLocks: [locks] })
    .forTenant(f.tenant.id)
    .find((row) => row.id.startsWith('application-lock:'));
  assert.match(item?.detail, /is locked by a console request by operator\./);
});

test('item 4b: an operator resume that fails before its first write leaves the operation handed back', async (t) => {
  const { c, f, graph, operation, operatorApply, handBack, now } = await configurationApplication(
    t,
    'configuration-resume-before-write-',
  );
  await c.worker.intuneConfiguration.applyPublication(f.tenant, f.source);
  const handedBack = handBack(f.source);
  // Intune fails the read that comes before the first write.
  const request = graph.request.bind(graph);
  let failRead = true;
  t.mock.method(graph, 'request', (tenant, path, ...rest) => {
    if (failRead && path.endsWith('/mobileApps/' + handedBack.targetAppId) && !rest[0]) {
      failRead = false;
      throw Object.assign(Error('Graph 503 service unavailable'), { status: 503 });
    }
    return request(tenant, path, ...rest);
  });
  const failed = await operatorApply(f.source);
  assert.notEqual(failed.status, 200);
  assert.equal(failRead, false, 'the read before the first write failed');
  const kept = operation(f.source);
  assert.equal(kept.status, 'partial');
  assert.equal(kept.failureClass, 'ownerless');
  assert.equal(kept.handedBackAt, handedBack.handedBackAt);
  assert.equal(kept.error, handedBack.error);
  assert.ok(kept.steps.every((step) => step.status === 'pending'));
  const item = new Attention(c.store, { now })
    .forTenant(f.tenant.id)
    .find((row) => row.id === 'configuration-operation:' + kept.id);
  assert.equal(item?.severity, 'critical');
  // The next operator resume writes and ends the hand-back. The publication's full configuration
  // follows; this fixture's build has no assignment controls to apply.
  t.mock.method(c.worker.assignmentControls, 'applyPublication', async () => ({}));
  const resumed = await operatorApply(f.source);
  assert.equal(resumed.status, 200, await resumed.clone().text());
  const done = operation(f.source);
  assert.equal(done.status, 'completed');
  assert.equal(done.failureClass, undefined);
  assert.equal(done.handedBackAt, undefined);
  assert.equal(done.resumedBy, 'operator');
});

test('item 5c: a console publish that reuses a publication starts its configuration as the operator', async (t) => {
  const { c, f, operation, operatorPost } = await configurationApplication(
    t,
    'configuration-publish-reuse-',
  );
  const build = c.store.put('build', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    release: { version: f.target.version },
  });
  const reused = c.store.put('publication', {
    ...c.store.get('publication', f.target.id, f.tenant.id),
    directoryId: f.tenant.directoryId,
    buildId: build.id,
    configurationStatus: 'pending',
  });
  // The fixture has no package files or live inventory: the publish finds the uploaded copy.
  t.mock.method(c.storage, 'requireAvailable', () => {});
  t.mock.method(c.readiness, 'assertPublish', () => {});
  t.mock.method(c.worker.inventory, 'publication', async () => reused);
  t.mock.method(c.worker.assignmentControls, 'applyPublication', async () => ({}));
  const response = await operatorPost(`/builds/${build.id}/publish`, { updatesOnly: false });
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).reused, true);
  assert.equal(operation(f.target)?.origin, 'operator');
  // Outside a console request the same call starts it as the publication configuration.
  assert.equal(
    (
      await c.worker.intuneConfiguration
        .applyPublication(f.tenant, f.source)
        .then(() => operation(f.source))
    )?.origin,
    'publication',
  );
});

test('reviewer note: a guided deployment waits with a clock behind a queued or running plan and stops behind one in review or partial', async (t) => {
  const f = await desiredApplication(t);
  const plan = await f.plan();
  const guided = f.c.worker.guidedDeployment;
  // The deployment's guard meets the plan, as every guided step does before it writes.
  t.mock.method(guided, 'advance', async () =>
    f.service.assertAvailable(f.tenant.id, f.appId, f.recipe.id),
  );
  for (const [status, waits] of [
    ['queued', true],
    ['running', true],
    ['planned', false],
    ['partial', false],
  ]) {
    f.store.put('desiredPlan', { ...f.store.get('desiredPlan', plan.id, f.tenant.id), status });
    const flow = f.store.put('deploymentFlow', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      appId: f.appId,
      recipeId: f.recipe.id,
      status: 'active',
    });
    await guided.tick();
    const after = f.store.get('deploymentFlow', flow.id);
    assert.equal(after.code, desiredConfigurationPendingCode, status);
    if (waits) {
      // Platform work with an exit: the deployment keeps its place and a clock.
      assert.equal(after.status, 'active', status);
      assert.ok(after.lifecycleWait?.startedAt, status);
      assert.ok(Date.parse(after.waitNotBefore) > Date.now(), status);
    } else {
      // Only an operator can move the plan on: the deployment stops for attention.
      assert.equal(after.status, 'attention', status);
      assert.equal(after.lifecycleWait, undefined, status);
    }
    f.store.put('deploymentFlow', { ...after, status: 'cancelled' });
  }
});

test('round 5 finding 1: a waiting rollout or transition is only as platform-owned as what it waits for', (t) => {
  const f = ownerlessFixture(t);
  const plan = (status) =>
    f.store.put('desiredPlan', { id: randomUUID(), tenantId: f.tenant.id, status });
  const planWait = (p) => ({
    key: 'plan',
    startedAt: f.now(),
    code: desiredConfigurationPendingCode,
    details: { planId: p.id, status: p.status },
  });
  const ring = { name: 'Pilot', status: 'pending' };
  const record = (kind, fields) =>
    f.store.put(kind, {
      id: randomUUID(),
      tenantId: f.tenant.id,
      status: 'active',
      rings: [ring],
      ...fields,
    });
  const owned = (details, code) =>
    systemOwnedLifecycleBlocker(f.store, f.tenant.id, { code, details, lifecycleLock: true });
  for (const [kind, key, code] of [
    ['rollout', 'rolloutId', 'INHERITANCE_ROLLOUT_PENDING'],
    ['versionTransition', 'transitionId', 'VERSION_TRANSITION_PENDING'],
  ]) {
    // Not waiting: active ring work is platform work.
    assert.equal(owned({ [key]: record(kind).id }, code), true, kind);
    // Waiting for a queued plan: still platform work.
    const queued = record(kind, { lifecycleWait: planWait(plan('queued')) });
    assert.equal(owned({ [key]: queued.id }, code), true, kind);
    // Waiting for a plan in review: only a person can end it.
    const reviewed = record(kind, { lifecycleWait: planWait(plan('planned')) });
    assert.equal(owned({ [key]: reviewed.id }, code), false, kind);
  }
  // A rollout and a transition that wait for each other end the walk as operator-owned.
  const rolloutId = randomUUID();
  const transition = record('versionTransition', {
    lifecycleWait: {
      key: 'r',
      startedAt: f.now(),
      code: 'INHERITANCE_ROLLOUT_PENDING',
      details: { rolloutId },
    },
  });
  record('rollout', {
    id: rolloutId,
    lifecycleWait: {
      key: 't',
      startedAt: f.now(),
      code: 'VERSION_TRANSITION_PENDING',
      details: { transitionId: transition.id },
    },
  });
  assert.equal(owned({ rolloutId }, 'INHERITANCE_ROLLOUT_PENDING'), false);
});

test('round 5 finding 2: a console resume completes the publication only through its full configuration', async (t) => {
  const { c, f, operation, operatorApply, handBack } = await configurationApplication(
    t,
    'configuration-resume-full-',
  );
  await c.worker.intuneConfiguration.applyPublication(f.tenant, f.source);
  handBack(f.source);
  // A later configuration attempt failed in the installer-family stage.
  const installerError = 'Installer family relationship could not be written.';
  c.store.put('publication', {
    ...c.store.get('publication', f.source.id, f.tenant.id),
    configurationStatus: 'failed',
    configurationError: installerError,
  });
  const stages = [];
  t.mock.method(c.worker.installerFamilies, 'applyPublication', async () => {
    stages.push('installer-family');
    throw Error(installerError);
  });
  t.mock.method(c.worker.assignmentControls, 'applyPublication', async () => {
    stages.push('assignment-controls');
    return {};
  });
  const response = await operatorApply(f.source);
  assert.notEqual(response.status, 200);
  assert.match(await response.text(), /Installer family relationship could not be written/);
  // The Intune operation itself completed and is no longer handed back.
  const resumed = operation(f.source);
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.handedBackAt, undefined);
  // The installer-family stage ran again and its failure stays on the publication.
  assert.deepEqual(stages, ['installer-family']);
  const failed = c.store.get('publication', f.source.id, f.tenant.id);
  assert.equal(failed.configurationStatus, 'failed');
  assert.match(failed.configurationError, /Installer family relationship could not be written/);
});

test('round 5 finding 2: one console resume still completes a publication when nothing else is wrong', async (t) => {
  const { c, f, operation, operatorApply, handBack } = await configurationApplication(
    t,
    'configuration-resume-plain-',
  );
  await c.worker.intuneConfiguration.applyPublication(f.tenant, f.source);
  handBack(f.source);
  const stages = [];
  t.mock.method(c.worker.installerFamilies, 'applyPublication', async () => {
    stages.push('installer-family');
  });
  t.mock.method(c.worker.assignmentControls, 'applyPublication', async () => {
    stages.push('assignment-controls');
    return {};
  });
  const response = await operatorApply(f.source);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await response.json()).status, 'completed');
  assert.equal(operation(f.source).status, 'completed');
  // Every configuration stage ran once, then the publication was completed.
  assert.deepEqual(stages, ['installer-family', 'assignment-controls']);
  const publication = c.store.get('publication', f.source.id, f.tenant.id);
  assert.equal(publication.configurationStatus, 'completed');
  assert.equal(publication.configurationError, undefined);
  assert.equal(publication.configurationRetry, undefined);
});

test('round 6 finding 3: a plan waiting for a publish job keeps waiting for the rollout that job creates', async (t) => {
  const f = await desiredApplication(t);
  const plan = await f.plan();
  // The publish job (with rings) was queued before the plan was reviewed.
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'queued',
    createdAt: new Date(Date.parse(plan.createdAt) - 60_000).toISOString(),
    payload: { recipeId: f.recipe.id, publicationId: f.publication.id },
  });
  const started = f.service.start(f.tenant, plan.id, { revision: plan.revision }, 'operator');
  assert.equal(started.status, 'queued');
  assert.equal(started.lifecycleWait?.details.blockingJobId, job.id);
  // The job finishes and creates its rollout, which keeps the job's place in line.
  f.store.put('job', { ...f.store.get('job', job.id, f.tenant.id), status: 'succeeded' });
  const rollout = f.store.put('rollout', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    publicationId: f.publication.id,
    appId: f.appId,
    status: 'active',
    createdAt: new Date().toISOString(),
    lifecycleOrder: { id: job.id, createdAt: job.createdAt },
    rings: [{ name: 'Pilot', status: 'pending', target: 'allDevices', intent: 'required' }],
  });
  t.mock.timers.tick(16 * minute);
  await f.service.tick();
  const waiting = f.store.get('desiredPlan', plan.id, f.tenant.id);
  // The plan never wrote: it keeps waiting with its clock and is not partial.
  assert.equal(waiting.status, 'queued', waiting.error);
  assert.equal(waiting.lifecycleWait?.details.rolloutId, rollout.id);
  assert.ok(Date.parse(waiting.waitNotBefore) > Date.now());
  // The rollout's ring dispatch is not held back by the later plan.
  assert.doesNotThrow(() =>
    f.c.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.appId, f.recipe.id, undefined, {
      rollout,
    }),
  );
  // Once the rollout finished, the plan proceeds by itself.
  f.store.put('rollout', {
    ...f.store.get('rollout', rollout.id, f.tenant.id),
    status: 'completed',
  });
  t.mock.timers.tick(16 * minute);
  await f.service.tick();
  assert.equal(f.store.get('desiredPlan', plan.id, f.tenant.id).status, 'completed');
});

test('round 6 finding 6: retrying a configuration whose package build is gone names an action that works', async (t) => {
  const { c, f, operatorPost } = await configurationApplication(t, 'configuration-build-gone-');
  c.store.put('publication', {
    ...c.store.get('publication', f.source.id, f.tenant.id),
    buildId: randomUUID(),
    configurationStatus: 'failed',
  });
  const response = await operatorPost(`/publications/${f.source.id}/configuration/retry`);
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.match(
    body.error,
    /cannot be retried. Remove this version, or publish the application again./,
  );
  assert.equal(c.store.get('publication', f.source.id, f.tenant.id).configurationStatus, 'failed');
});
