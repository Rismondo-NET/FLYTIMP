import test from 'node:test';
import { Graph } from '../server/graph.js';
import assert from 'node:assert/strict';
import { rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Storage } from '../server/storage.js';
import { Removal } from '../server/removal.js';
import { RetentionRecovery } from '../server/retention-recovery.js';
import { retentionStatus } from '../server/retention-status.js';
import { Attention } from '../server/attention.js';
import { CleanupHistory } from '../server/cleanup-history.js';
import { Worker } from '../server/worker.js';
import { Deployment } from '../server/deployment.js';
import { GuidedDeployment } from '../server/guided-deployment.js';
import { AssignmentInheritance } from '../server/assignment-inheritance.js';
import { RetentionRecoveryGraph, seedRetentionRecovery } from './retention-recovery-fixture.js';
import { profileFixture } from './profile-fixture.js';
import { passwordHash } from '../server/security.js';
import { tempDir } from './temp.js';
function fixture(t) {
  let now = Date.parse('2026-11-23T12:00:00Z');
  const clock = () => now;
  const dataDir = tempDir('factory-auto-retention-'),
    store = new Store(join(dataDir, 'db.sqlite'), { now: clock }),
    graph = new RetentionRecoveryGraph(),
    worker = { busy: false, deployment: { locks: new Set() } },
    storage = new Storage(store, worker, dataDir, {
      disk: () => ({ bavail: 500 * 1024 ** 3, bsize: 1 }),
    }),
    removal = new Removal(store, graph, worker, storage);
  const r = new RetentionRecovery(store, graph, worker, storage, removal),
    ctx = {
      dataDir,
      store,
      graph,
      worker,
      storage,
      removal,
      r,
      ...seedRetentionRecovery({ dataDir, store, graph }),
    };
  t.after(() => {
    if (store.db.isOpen) store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  for (const pub of ctx.pubs) {
    const app = graph.appsByTenant.get(ctx.tenant.id + ':' + pub.appId);
    app.publishingState = 'published';
    app.committedContentVersion = '1';
  }
  r.savePolicy(
    ctx.tenant,
    ctx.recipe.id,
    {
      enabled: true,
      keepVersions: 1,
      minAgeDays: 0,
      localArtifacts: true,
      intuneApps: true,
      protectedVersions: [],
      revision: 0,
    },
    'operator',
  );
  return {
    ...ctx,
    advance: (ms = 3600001) => {
      now += ms;
    },
  };
}
async function authorize(c, intervalHours = 1) {
  const plan = await c.r.preview(c.tenant, c.recipe.id, { automatic: true });
  return c.r.automatic.enable(
    c.tenant,
    c.recipe.id,
    { revision: plan.revision, intervalHours, maxDeletionsPerRun: 20, confirm: true },
    'operator',
  );
}

async function authorizeIntune(c, intervalHours = 24) {
  c.r.saveIntunePolicy(
    c.tenant,
    c.recipe.id,
    { enabled: true, keepVersions: 1, minAgeDays: 0, revision: 0 },
    'operator',
  );
  const plan = await c.r.preview(c.tenant, c.recipe.id, { automatic: true, intuneOnly: true });
  return c.r.intuneAutomatic.enable(
    c.tenant,
    c.recipe.id,
    { revision: plan.revision, intervalHours, confirm: true },
    'operator',
  );
}

test('an hourly replan after temporary closure still holds a new replacement for the normal interval', async (t) => {
  const c = fixture(t),
    hour = 3600000;
  for (const publication of c.pubs) {
    const app = c.graph.add(c.tenant.id);
    Object.assign(app, { displayVersion: publication.version, committedContentVersion: '1' });
    c.store.put('publication', {
      ...publication,
      id: randomUUID(),
      updatesOnly: true,
      appId: app.id,
    });
  }
  const authorized = await authorizeIntune(c);
  c.advance(24 * hour - 600000);
  const app = c.graph.add(c.tenant.id);
  Object.assign(app, { displayVersion: '3.0', committedContentVersion: '1' });
  c.store.put('publication', {
    ...c.pubs[1],
    id: randomUUID(),
    appId: app.id,
    version: '3.0',
    createdAt: new Date(c.r.now()).toISOString(),
  });
  c.advance(600000);
  await c.r.schedule();
  const plan = c.store.all('lifecycleJob')[0];
  assert.equal(plan.intuneOnly, true);
  assert.ok(plan.entries.every((entry) => entry.updatesOnly));
  const upload = c.store.put('job', {
    tenantId: c.tenant.id,
    kind: 'publish',
    status: 'queued',
    payload: { recipeId: c.recipe.id },
  });
  await c.r.schedule();
  assert.equal(c.store.get('lifecycleJob', plan.id).status, 'cancelled');
  const schedule = c.r.intuneAutomatic.record(c.tenant, c.recipe.id);
  assert.equal(schedule.status, 'scheduled');
  assert.equal(schedule.nextRunAt, c.r.now() + hour);
  assert.equal(schedule.lastError, undefined);
  assert.equal(schedule.lastReviewedAt, authorized.authorizedAt);
  c.store.put('job', { ...upload, status: 'succeeded' });
  c.advance(hour);
  await c.r.schedule();
  const early = c.store.all('lifecycleJob').find((row) => row.id !== plan.id);
  assert.ok(early.entries.every((entry) => entry.updatesOnly));
  await c.r.schedule();
  assert.equal(c.store.get('lifecycleJob', early.id).status, 'completed');
  c.advance(24 * hour);
  await c.r.schedule();
  assert.ok(
    c.store
      .all('lifecycleJob')
      .some(
        (row) =>
          row.status === 'approved' && row.entries.some((entry) => entry.appId === c.pubs[0].appId),
      ),
  );
});

test('overlapping automatic schedules wait quietly without advancing their review cutoff', async (t) => {
  const c = fixture(t);
  const authorized = await authorizeIntune(c);
  await authorize(c, 24);
  c.advance(24 * 3600000);
  await c.r.schedule();
  assert.equal(c.store.all('lifecycleJob').length, 1);
  assert.equal(c.store.all('lifecycleJob')[0].intuneOnly, false);
  const waiting = c.r.intuneAutomatic.record(c.tenant, c.recipe.id);
  assert.equal(waiting.status, 'scheduled');
  assert.equal(waiting.lastError, undefined);
  assert.equal(waiting.lastReviewedAt, authorized.authorizedAt);
  assert.equal(waiting.nextRunAt, c.r.now() + 3600000);
  assert.ok(
    !new Attention(c.store).forTenant(c.tenant.id).some((item) => item.kind === 'retention'),
  );
  await c.r.schedule();
  c.advance();
  await c.r.schedule();
  assert.ok(c.store.all('lifecycleJob').some((job) => job.intuneOnly && job.status === 'approved'));
});

test('a preview that yields to a busy worker leaves the completed-review cutoff alone', async (t) => {
  const c = fixture(t);
  const authorization = await authorize(c, 24);
  c.advance(24 * 3600000);
  const preview = c.r.preview.bind(c.r);
  t.mock.method(c.r, 'preview', async (...args) => {
    const result = await preview(...args);
    c.worker.busy = true;
    return result;
  });
  await c.r.schedule();
  const schedule = c.r.automatic.record(c.tenant, c.recipe.id);
  assert.equal(schedule.lastAttemptAt, new Date(c.r.now()).toISOString());
  assert.equal(schedule.lastReviewedAt, authorization.authorizedAt);
  assert.equal(schedule.nextRunAt, c.r.now() + 3600000);
  assert.equal(schedule.status, 'scheduled');
  assert.equal(c.store.all('lifecycleJob').length, 0);
});

test('joined temporary preconditions keep an automatic retry quiet', async (t) => {
  const c = fixture(t);
  await authorize(c, 24);
  c.advance(24 * 3600000);
  await c.r.schedule();
  const job = c.store.all('lifecycleJob')[0];
  const reason =
    'Profile jobs or rollout rings are unfinished; Replacement publication configuration is unfinished';
  const validate = c.r.validateEntry.bind(c.r);
  t.mock.method(c.r, 'validateEntry', async (...args) => ({
    ...(await validate(...args)),
    eligible: false,
    reasons: reason.split('; '),
  }));
  await assert.rejects(c.r.run(c.tenant, job.id), { message: reason });
  const schedule = c.r.automatic.record(c.tenant, c.recipe.id);
  assert.equal(schedule.nextRunAt, c.r.now() + 3600000);
  assert.equal(schedule.lastError, undefined);
  const { detail, attention } = retentionStatus(c.store, c.tenant, c.recipe, { now: c.r.now() });
  assert.equal(detail, reason + '. Cleanup will check again with fresh evidence.');
  assert.equal(attention, false);
});

test('HTTP Publish and Retry accept only approved or running automatic plans as queue blockers', async (t) => {
  const c = await profileFixture(undefined, 0, '127.0.0.1', () =>
    Date.parse('2026-11-23T12:00:00Z'),
  );
  t.after(c.close);
  const directoryId = randomUUID();
  c.store.put('tenant', { ...c.store.get('tenant', 'local'), directoryId });
  const { tenant, recipe, builds, pubs } = seedRetentionRecovery({ ...c });
  c.store.remove('publication', pubs[0].id);
  for (const spec of [
    { automatic: true, status: 'approved', response: 202 },
    { automatic: true, status: 'running', response: 202 },
    { automatic: true, status: 'paused', response: 409 },
    { automatic: false, status: 'approved', response: 409 },
  ]) {
    const plan = c.store.put('lifecycleJob', {
      tenantId: tenant.id,
      recipeId: recipe.id,
      kind: 'cleanup',
      directoryId,
      automatic: spec.automatic,
      status: spec.status,
      entries: [],
    });
    const manual = await c.api('/tenants/local/builds/' + builds[0].id + '/publish', 'POST', {
      updatesOnly: false,
      allowDuplicate: true,
    });
    assert.equal(manual.status, spec.response, JSON.stringify(manual.data));
    if (manual.status === 202) {
      assert.equal(c.store.get('job', manual.data.id).status, 'queued');
      c.store.remove('job', manual.data.id);
    }
    c.store.put('subscription', {
      id: tenant.id + ':' + recipe.id,
      tenantId: tenant.id,
      recipeId: recipe.id,
      enabled: true,
      autoPublish: true,
    });
    c.store.put('release', {
      id: tenant.id + ':' + recipe.id,
      tenantId: tenant.id,
      recipeId: recipe.id,
      version: builds[1].release.version,
    });
    const original = c.store.put('job', {
      tenantId: tenant.id,
      kind: 'publish',
      status: 'failed',
      uploadAttempted: false,
      payload: { automatic: true, recipeId: recipe.id, buildId: builds[1].id, updatesOnly: false },
    });
    const retry = await c.api('/tenants/local/jobs/' + original.id + '/retry', 'POST', {});
    assert.equal(retry.status, spec.response, JSON.stringify(retry.data));
    if (retry.status === 202) {
      assert.equal(c.store.get('job', retry.data.id).status, 'queued');
      c.store.remove('job', retry.data.id);
    } else {
      for (const result of [manual, retry]) {
        assert.equal(result.data.code, 'RETENTION_PLAN_PROTECTED');
        assert.equal(result.data.details.planId, plan.id);
      }
    }
    c.store.remove('job', original.id);
    c.store.remove('lifecycleJob', plan.id);
  }
});

test('explicit resume leaves busy or locked plans for the scheduler', async (t) => {
  const c = await profileFixture(undefined, 0, '127.0.0.1', () =>
    Date.parse('2026-11-23T12:00:00Z'),
  );
  t.after(c.close);
  const tenant = c.store.get('tenant', 'local');
  const appId = randomUUID(),
    lock = tenant.id + ':' + appId;
  for (const mode of ['busy', 'locked']) {
    c.worker.busy = mode === 'busy';
    if (mode === 'locked') c.worker.deployment.locks.add(lock);
    for (const automatic of [true, false]) {
      const plan = c.store.put('lifecycleJob', {
        tenantId: tenant.id,
        appId,
        automatic,
        kind: 'cleanup',
        directoryId: tenant.directoryId || '',
        status: 'approved',
        entries: [],
      });
      const response = await c.api(
        '/tenants/local/retention-recovery/jobs/' + plan.id + '/resume',
        'POST',
        {},
      );
      assert.equal(response.status, 409);
      assert.equal(
        response.data.code,
        mode === 'busy' ? 'RETENTION_WORK_BUSY' : 'LIFECYCLE_LOCKED',
      );
      assert.match(
        response.data.error,
        mode === 'busy' ? /Wait for active work/ : /application is being updated/,
      );
      assert.deepEqual(c.store.get('lifecycleJob', plan.id), plan);
      await c.retentionRecovery.schedule();
      assert.equal(
        c.store.get('lifecycleJob', plan.id).status,
        automatic && mode === 'locked' ? 'cancelled' : 'approved',
      );
      c.store.remove('lifecycleJob', plan.id);
    }
  }
});

test('HTTP assignment retry queues during active automatic cleanup and refuses other plans', async (t) => {
  const c = await profileFixture(undefined, 0, '127.0.0.1', () =>
    Date.parse('2026-11-23T12:00:00Z'),
  );
  t.after(c.close);
  const directoryId = randomUUID();
  c.store.put('tenant', { ...c.store.get('tenant', 'local'), directoryId });
  const { tenant, recipe, pubs } = seedRetentionRecovery({ ...c });
  const policyId = randomUUID();
  c.store.put('subscription', {
    id: tenant.id + ':' + recipe.id,
    tenantId: tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    inheritFromPublicationId: pubs[0].id,
    inheritanceBehavior: 'preserve',
    inheritancePolicyId: policyId,
    inheritanceDirectoryId: directoryId,
  });
  for (const [automatic, status, queued] of [
    [true, 'approved', true],
    [true, 'running', true],
    [true, 'paused', false],
    [false, 'approved', false],
  ]) {
    const plan = c.store.put('lifecycleJob', {
      tenantId: tenant.id,
      recipeId: recipe.id,
      directoryId,
      kind: 'cleanup',
      automatic,
      status,
      entries: [],
    });
    for (const spec of [
      { assignment: { target: 'allDevices', intent: 'required' } },
      {
        inheritance: {
          directoryId,
          policyId,
          sourcePublicationId: pubs[0].id,
          behavior: 'preserve',
          updatesOnly: false,
        },
      },
    ]) {
      const original = c.store.put('job', {
        tenantId: tenant.id,
        status: 'failed',
        kind: 'assign',
        payload: { recipeId: recipe.id, publicationId: pubs[1].id, ...spec },
      });
      const result = await c.api('/tenants/local/jobs/' + original.id + '/retry', 'POST', {});
      assert.equal(result.status, queued ? 202 : 409, JSON.stringify(result.data));
      if (queued) {
        const retry = c.store.get('job', result.data.id);
        assert.equal(retry.status, 'queued');
        assert.equal(retry.payload.retryOf, original.id);
        c.store.remove('job', retry.id);
      } else {
        assert.equal(result.data.code, 'RETENTION_PLAN_PROTECTED');
        assert.equal(result.data.details.planId, plan.id);
      }
      c.store.remove('job', original.id);
    }
    c.store.remove('lifecycleJob', plan.id);
  }
});

test('profile work changing during replacement reads causes a quiet hourly retry', async (t) => {
  const c = fixture(t);
  await authorize(c, 24);
  c.advance(24 * 3600000);
  await c.r.schedule();
  const plan = c.store.all('lifecycleJob')[0],
    request = c.graph.request.bind(c.graph);
  let changed = false;
  t.mock.method(c.graph, 'request', async (tenant, path, ...args) => {
    const result = await request(tenant, path, ...args);
    if (!changed && path.endsWith('/' + c.pubs[1].appId)) {
      changed = true;
      c.store.put('subscription', { tenantId: tenant.id, recipeId: c.recipe.id, enabled: true });
    }
    return result;
  });
  await assert.rejects(
    c.r.run(c.tenant, plan.id),
    /Profile work changed during replacement verification/,
  );
  assert.equal(c.store.get('lifecycleJob', plan.id).status, 'cancelled');
  const schedule = c.r.automatic.record(c.tenant, c.recipe.id);
  assert.equal(schedule.status, 'scheduled');
  assert.equal(schedule.lastError, undefined);
  assert.equal(schedule.nextRunAt, c.r.now() + 3600000);
  assert.equal(c.graph.writes.length, 0);
  assert.ok(
    !new Attention(c.store).forTenant(c.tenant.id).some((item) => item.kind === 'retention'),
  );
});

test('obsolete automatic plans close on the next scheduler pass and keep completed entries', async (t) => {
  const c = fixture(t),
    hour = 3600000;
  await authorize(c, 24);
  c.advance(24 * hour);
  await c.r.schedule();
  const job = c.store.all('lifecycleJob')[0];
  const completed = { ...job.entries[0], status: 'completed' };
  const reason = 'Profile has queued or running work';
  c.store.put('lifecycleJob', {
    ...job,
    entries: [completed, ...job.entries.slice(1)],
    status: 'paused',
    error: reason,
  });
  await c.r.schedule();
  const closed = c.store.get('lifecycleJob', job.id);
  assert.equal(closed.status, 'cancelled');
  assert.equal(closed.closedBy, 'automatic');
  assert.equal(closed.cancelledAt, new Date(c.r.now()).toISOString());
  assert.equal(closed.error, reason);
  assert.deepEqual(closed.entries[0], completed);
  assert.equal(c.r.automatic.record(c.tenant, c.recipe.id).nextRunAt, c.r.now() + hour);
  assert.ok(
    !new Attention(c.store).forTenant(c.tenant.id).some((item) => item.kind === 'retention'),
  );
  assert.doesNotThrow(() => c.r.assertAvailable(c.tenant.id, null, c.recipe.id));
  await c.r.schedule();
  assert.equal(
    c.store.events(c.tenant.id).filter((e) => e.action === 'lifecycle.cancelled').length,
    1,
  );
});

test('automatic cleanup cancelled for queued work records the skip and replans within an hour', async (t) => {
  const c = fixture(t),
    hour = 3600000;
  await new CleanupHistory(c.store).ready;
  await authorize(c, 24);
  c.advance(24 * hour);
  await c.r.schedule();
  const job = c.store.all('lifecycleJob')[0];
  const upload = c.store.put('job', {
    tenantId: c.tenant.id,
    kind: 'publish',
    status: 'queued',
    payload: { recipeId: c.recipe.id },
  });
  await c.r.schedule();
  const closed = c.store.get('lifecycleJob', job.id);
  assert.equal(closed.status, 'cancelled');
  assert.match(closed.error, /queued or running work/);
  assert.ok(
    c.store
      .all('cleanupHistory', c.tenant.id)
      .some((row) => row.outcome === 'skipped' && row.reason === closed.error),
  );
  assert.equal(c.r.automatic.record(c.tenant, c.recipe.id).nextRunAt, c.r.now() + hour);
  assert.ok(
    !new Attention(c.store).forTenant(c.tenant.id).some((item) => item.kind === 'retention'),
  );
  assert.equal(c.graph.writes.length, 0);
  c.store.put('job', { ...upload, status: 'succeeded' });
  c.advance(hour);
  await c.r.schedule();
  const replanned = c.store.all('lifecycleJob').find((row) => row.id !== job.id);
  assert.equal(replanned.status, 'approved');
  await c.r.schedule();
  assert.equal(c.store.get('lifecycleJob', replanned.id).status, 'completed');
});

test('automatic cleanup closes for application locks, a busy worker or a missing or changed customer', async (t) => {
  for (const mode of ['lock', 'busy', 'directory', 'missing']) {
    const c = fixture(t),
      hour = 3600000;
    await authorize(c, 24);
    c.advance(24 * hour);
    await c.r.schedule();
    const job = c.store.all('lifecycleJob')[0];
    if (mode === 'lock') {
      const key = c.tenant.id + ':' + c.pubs[0].appId;
      c.worker.deployment.locks.add(key);
      await c.r.schedule();
      assert.ok(c.worker.deployment.locks.has(key));
    } else if (mode === 'busy') {
      c.worker.busy = true;
      await assert.rejects(c.r.run(c.tenant, job.id), /Wait for active work/);
      assert.equal(c.worker.busy, true);
    } else {
      if (mode === 'directory') c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
      else c.store.remove('tenant', c.tenant.id);
      await c.r.schedule();
    }
    assert.equal(c.store.get('lifecycleJob', job.id).status, 'cancelled', mode);
    const schedule = c.r.automatic.record(c.tenant, c.recipe.id);
    assert.equal(schedule.status, mode === 'lock' || mode === 'busy' ? 'scheduled' : 'blocked');
    assert.equal(
      schedule.nextRunAt,
      c.r.now() + (mode === 'lock' || mode === 'busy' ? 1 : 24) * hour,
    );
    assert.equal(c.graph.writes.length, 0);
  }
});

for (const [kind, status] of [
  ['publish', 'approved'],
  ['publish', 'running'],
  ['assign', 'approved'],
  ['retire', 'approved'],
])
  test(`the worker holds a queued ${kind} while automatic cleanup is ${status}`, async (t) => {
    const c = fixture(t);
    const blocker = c.store.put('lifecycleJob', {
      tenantId: c.tenant.id,
      recipeId: 'unrelated',
      directoryId: c.tenant.directoryId,
      kind: 'recovery',
      status: 'approved',
      actor: 'operator',
    });
    await authorize(c);
    c.advance();
    await c.r.automatic.tick();
    const cleanup = c.store.all('lifecycleJob').find((job) => job.kind === 'cleanup');
    c.store.put('lifecycleJob', { ...cleanup, status });
    c.graph.credentials = () => ({});
    let uploads = 0;
    const worker = new Worker(c.store, c.graph, '.', c.dataDir, async (_root, action) => {
      assert.equal(action, 'Publish');
      assert.equal(c.store.get('lifecycleJob', cleanup.id).status, 'cancelled');
      uploads++;
      const app = c.graph.add(c.tenant.id);
      app.committedContentVersion = '1';
      return { appId: app.id };
    });
    worker.deployment = new Deployment(c.store, c.graph);
    worker.deployment.assertLifecycleAvailable = (...args) => c.r.assertAvailable(...args);
    worker.retentionRecovery = c.r;
    c.r.worker = worker;
    if (kind === 'retire') {
      worker.assignmentInheritance = new AssignmentInheritance(c.store, worker);
      t.mock.method(worker.assignmentInheritance, 'retire', async (tenant, job) => {
        c.r.assertAvailable(tenant.id, c.pubs[1].appId, job.payload.recipeId);
        return { removed: 0 };
      });
    }
    const nextBuild = kind === 'publish' && currentRetentionBuild(c);
    const upload = worker.enqueue(
      kind,
      c.tenant.id,
      kind === 'publish'
        ? { recipeId: c.recipe.id, buildId: nextBuild.id, automatic: true }
        : {
            recipeId: c.recipe.id,
            publicationId: c.pubs[1].id,
            assignment: {
              target: 'allDevices',
              groupIds: [],
              excludeGroupIds: [],
              intent: 'required',
            },
          },
      'automatic',
    );
    await worker.tick();
    assert.equal(c.store.get('lifecycleJob', blocker.id).status, 'completed');
    assert.equal(c.store.get('lifecycleJob', cleanup.id).status, status);
    assert.equal(c.store.get('job', upload.id).status, 'queued');
    assert.equal(c.store.get('job', upload.id).startedAt, undefined);
    assert.equal(uploads, 0);
    await worker.tick();
    const published = c.store.get('job', upload.id);
    assert.equal(published.status, 'succeeded', published.error);
    assert.equal(c.store.get('lifecycleJob', cleanup.id).status, 'cancelled');
    assert.equal(uploads, kind === 'publish' ? 1 : 0);
    assert.equal(c.graph.writes.length, kind === 'assign' ? 1 : 0);
  });

test('an active rollout waits for automatic cleanup and then assigns the same ring', async (t) => {
  const c = fixture(t),
    appId = c.pubs[1].appId,
    worker = new Worker(c.store, c.graph, '.', c.dataDir);
  worker.deployment = new Deployment(c.store, c.graph);
  worker.deployment.assertLifecycleAvailable = (...args) => c.r.assertAvailable(...args);
  worker.retentionRecovery = c.r;
  const plan = c.store.put('lifecycleJob', {
    tenantId: c.tenant.id,
    recipeId: c.recipe.id,
    directoryId: c.tenant.directoryId,
    automatic: true,
    kind: 'cleanup',
    status: 'approved',
  });
  const rollout = c.store.put('rollout', {
    tenantId: c.tenant.id,
    recipeId: c.recipe.id,
    publicationId: c.pubs[1].id,
    appId,
    status: 'active',
    createdAt: new Date(c.r.now()).toISOString(),
    rings: [
      {
        name: 'Pilot',
        status: 'pending',
        target: 'allDevices',
        intent: 'required',
        groupIds: [],
        delayHours: 0,
      },
    ],
  });
  await worker.rings();
  assert.deepEqual(c.store.get('rollout', rollout.id), rollout);
  assert.equal(c.graph.writes.length, 0);
  c.r.cancel(c.tenant, plan.id, 'operator');
  await worker.rings();
  const finished = c.store.get('rollout', rollout.id);
  assert.equal(finished.status, 'completed', finished.rings[0].error);
  assert.equal(finished.rings[0].status, 'assigned');
  assert.equal(c.graph.writes.length, 1);
});

test('guided deployment keeps its checkpoint while automatic cleanup is active', async (t) => {
  const c = fixture(t),
    worker = new Worker(c.store, c.graph, '.', c.dataDir);
  worker.deployment = new Deployment(c.store, c.graph);
  worker.deployment.assertLifecycleAvailable = (...args) => c.r.assertAvailable(...args);
  const guided = new GuidedDeployment(c.store, worker),
    { revision } = guided.context(c.tenant.id, c.recipe.id);
  const flow = c.store.put('deploymentFlow', {
    tenantId: c.tenant.id,
    recipeId: c.recipe.id,
    status: 'active',
    step: 'discover',
    revision,
    jobs: [],
  });
  const plan = c.store.put('lifecycleJob', {
    tenantId: c.tenant.id,
    recipeId: c.recipe.id,
    directoryId: c.tenant.directoryId,
    automatic: true,
    kind: 'cleanup',
    status: 'approved',
  });
  await guided.tick();
  assert.deepEqual(c.store.get('deploymentFlow', flow.id), flow);
  assert.equal(c.store.all('job').length, 0);
  c.r.cancel(c.tenant, plan.id, 'operator');
  await guided.tick();
  const resumed = c.store.get('deploymentFlow', flow.id);
  assert.equal(resumed.status, 'active', resumed.error);
  assert.equal(c.store.get('job', resumed.jobId).status, 'queued');
});

function currentRetentionBuild(c) {
  const build = c.store.put('build', {
    ...c.builds[1],
    id: randomUUID(),
    release: { ...c.builds[1].release, version: '3.0' },
  });
  c.store.put('release', {
    ...build.release,
    id: `${c.tenant.id}:${c.recipe.id}`,
    tenantId: c.tenant.id,
    recipeId: c.recipe.id,
  });
  return build;
}

test('an operator plan refusal identifies the plan in a persisted upload wait', async (t) => {
  const c = fixture(t);
  const build = currentRetentionBuild(c);
  const worker = new Worker(c.store, c.graph, '.', c.dataDir, () => assert.fail('upload started'));
  worker.deployment = { assertLifecycleAvailable: (...args) => c.r.assertAvailable(...args) };
  const plan = c.store.put('lifecycleJob', {
    tenantId: c.tenant.id,
    directoryId: c.tenant.directoryId,
    recipeId: c.recipe.id,
    kind: 'recovery',
    status: 'paused',
    error: 'Assignments changed outside this approved plan',
  });
  const upload = worker.enqueue(
    'publish',
    c.tenant.id,
    { recipeId: c.recipe.id, buildId: build.id, automatic: true },
    'automatic',
  );
  await worker.tick();
  const waiting = c.store.get('job', upload.id);
  assert.equal(waiting.status, 'queued');
  assert.ok(Date.parse(waiting.notBefore) > c.store.now());
  assert.equal(waiting.code, 'RETENTION_PLAN_PROTECTED');
  assert.equal(waiting.details.planId, plan.id);
  assert.match(waiting.message, /recovery plan is paused/i);
  assert.ok(waiting.message.includes(plan.error + '. Open Retention & recovery'));
  assert.equal(waiting.uploadAttempted, false);
});

test('protection-check HTTP previews fully scan retained apps while the review and enable modes still match', async (t) => {
  for (const intuneOnly of [true, false]) {
    const c = await profileFixture();
    t.after(c.close);
    const graph = new RetentionRecoveryGraph(),
      r = c.retentionRecovery;
    r.graph = graph;
    c.removal.graph = graph;
    c.store.put('tenant', { ...c.store.get('tenant', 'local'), directoryId: randomUUID() });
    const { tenant, recipe, pubs } = seedRetentionRecovery({ ...c, graph });
    for (const p of pubs)
      Object.assign(graph.appsByTenant.get(tenant.id + ':' + p.appId), {
        publishingState: 'published',
        committedContentVersion: '1',
      });
    const settings = { revision: 0, enabled: true, keepVersions: 1, minAgeDays: 0 };
    if (intuneOnly) r.saveIntunePolicy(tenant, recipe.id, settings, 'admin');
    else
      r.savePolicy(
        tenant,
        recipe.id,
        { ...settings, localArtifacts: false, intuneApps: true },
        'admin',
      );
    c.store.put('subscription', { tenantId: tenant.id, recipeId: recipe.id, autoPublish: true });
    graph.assignments.set(tenant.id + ':' + pubs[1].appId, [
      {
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
      },
    ]);
    const base = `/tenants/${tenant.id}/recipes/${recipe.id}/${intuneOnly ? 'intune-retention' : 'retention'}`,
      mode = intuneOnly ? {} : { automatic: true };
    const checked = await c.api(base + '/preview', 'POST', { ...mode, fullScan: true });
    assert.equal(checked.status, 200);
    const retained = checked.data.entries.find(
      (e) => e.kind === 'intune' && e.appId === pubs[1].appId,
    );
    assert.ok(retained.reasons.includes('Recent version retained'));
    assert.ok(retained.reasons.includes('Existing Intune assignments'));
    assert.equal(retained.eligible, false);
    const old = checked.data.entries.find((e) => e.kind === 'intune' && e.appId === pubs[0].appId);
    assert.equal(old.eligible, true);
    assert.ok(old.replacements.length);
    assert.ok(!old.reasons.some((r) => r.startsWith('Automatic publishing enabled')));
    const reviewed = await c.api(base + '/preview', 'POST', mode);
    assert.equal(reviewed.status, 200);
    assert.ok(
      !reviewed.data.entries
        .find((e) => e.kind === 'intune' && e.appId === pubs[1].appId)
        .reasons.includes('Existing Intune assignments'),
    );
    assert.notEqual(reviewed.data.revision, checked.data.revision);
    const enabled = await c.api(base + '/automation', 'POST', {
      revision: reviewed.data.revision,
      confirm: true,
    });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.data));
    assert.equal(enabled.data.enabled, true);
    assert.equal(graph.writes.length, 0);
  }
});
test('separate Intune retention keeps local settings and files and only retires eligible Intune objects', async (t) => {
  const c = fixture(t),
    before = c.r.policy(c.tenant, c.recipe.id);
  c.r.saveIntunePolicy(
    c.tenant,
    c.recipe.id,
    { enabled: true, keepVersions: 1, minAgeDays: 0, revision: 0 },
    'operator',
  );
  assert.deepEqual(
    c.r.policy(c.tenant, c.recipe.id),
    before,
    'local package policy remains independent',
  );
  const plan = await c.r.preview(c.tenant, c.recipe.id, { automatic: true, intuneOnly: true });
  assert.equal(plan.entries.length, 2);
  assert.ok(plan.entries.every((e) => e.kind === 'intune'));
  assert.deepEqual(
    plan.entries.filter((e) => e.eligible).map((e) => e.appId),
    [c.pubs[0].appId],
  );
  await c.r.intuneAutomatic.enable(
    c.tenant,
    c.recipe.id,
    { revision: plan.revision, intervalHours: 1, confirm: true },
    'operator',
  );
  assert.equal(c.r.automatic.record(c.tenant, c.recipe.id), null);
  c.advance();
  await c.r.schedule();
  const job = c.store.all('lifecycleJob')[0];
  assert.equal(job.intuneOnly, true);
  assert.equal(job.entries.length, 1);
  await c.r.schedule();
  assert.equal(c.store.get('lifecycleJob', job.id).status, 'completed');
  assert.ok(c.store.get('publication', c.pubs[0].id).deletedAt);
  assert.ok(existsSync(c.builds[0].packagePath));
  assert.ok(existsSync(c.builds[1].packagePath));
});
test('separate Intune retention validates revisions and directory, and changed authorization stops queued retirement', async (t) => {
  for (const change of ['disable', 'directory']) {
    const c = fixture(t);
    c.r.saveIntunePolicy(
      c.tenant,
      c.recipe.id,
      { enabled: true, keepVersions: 1, minAgeDays: 0, revision: 0 },
      'operator',
    );
    assert.throws(
      () =>
        c.r.saveIntunePolicy(
          c.tenant,
          c.recipe.id,
          { enabled: true, keepVersions: 1, minAgeDays: 0, revision: 0 },
          'operator',
        ),
      /changed/,
    );
    const plan = await c.r.preview(c.tenant, c.recipe.id, { automatic: true, intuneOnly: true });
    await c.r.intuneAutomatic.enable(
      c.tenant,
      c.recipe.id,
      { revision: plan.revision, intervalHours: 1, confirm: true },
      'operator',
    );
    c.advance();
    await c.r.schedule();
    const job = c.store.all('lifecycleJob')[0];
    if (change === 'disable') c.r.intuneAutomatic.disable(c.tenant, c.recipe.id, 'operator');
    else c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
    await assert.rejects(c.r.run(c.tenant, job.id), /authorization|directory/i);
    assert.equal(c.graph.writes.length, 0);
  }
});
test('disabling a separate Intune policy cannot reactivate remote deletion through local package retention', async (t) => {
  const c = fixture(t);
  c.r.saveIntunePolicy(
    c.tenant,
    c.recipe.id,
    { enabled: false, keepVersions: 2, minAgeDays: 7, revision: 0 },
    'operator',
  );
  const plan = await c.r.preview(c.tenant, c.recipe.id, { automatic: true });
  assert.ok(
    plan.entries
      .filter((e) => e.kind === 'intune')
      .every(
        (e) => !e.eligible && e.reasons.includes('Managed by the separate Intune retention policy'),
      ),
  );
  assert.equal(
    c.r.policy(c.tenant, c.recipe.id).intuneApps,
    true,
    'the old policy is preserved without controlling remote retention',
  );
});
function deferred() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

test('disabling during first enable or re-enable revokes the earlier asynchronous authorization request', async (t) => {
  for (const alreadyEnabled of [false, true]) {
    const c = fixture(t);
    if (alreadyEnabled) await authorize(c);
    const plan = await c.r.preview(c.tenant, c.recipe.id, { automatic: true }),
      entered = deferred(),
      resume = deferred(),
      request = c.graph.request.bind(c.graph);
    c.graph.request = async (...args) => {
      if (args[1].endsWith('/' + c.pubs[1].appId)) {
        entered.resolve();
        await resume.promise;
      }
      return request(...args);
    };
    const pending = c.r.automatic.enable(
      c.tenant,
      c.recipe.id,
      { revision: plan.revision, confirm: true },
      'operator',
    );
    await entered.promise;
    const disabled = c.r.automatic.disable(c.tenant, c.recipe.id, 'operator');
    resume.resolve();
    await assert.rejects(pending, /authorization changed during review/);
    const stored = c.r.automatic.record(c.tenant, c.recipe.id);
    assert.equal(stored.enabled, false);
    assert.equal(stored.generation, disabled.generation);
    assert.equal(c.graph.writes.length, 0);
    assert.equal(c.store.all('lifecycleJob').length, 0);
  }
});

test('a retention policy edit during the enable preview requires a fresh authorization', async (t) => {
  const c = fixture(t),
    plan = await c.r.preview(c.tenant, c.recipe.id, { automatic: true }),
    entered = deferred(),
    resume = deferred(),
    request = c.graph.request.bind(c.graph);
  c.graph.request = async (...args) => {
    if (args[1].endsWith('/' + c.pubs[1].appId)) {
      entered.resolve();
      await resume.promise;
    }
    return request(...args);
  };
  const pending = c.r.automatic.enable(
    c.tenant,
    c.recipe.id,
    { revision: plan.revision, confirm: true },
    'operator',
  );
  await entered.promise;
  c.r.savePolicy(
    c.tenant,
    c.recipe.id,
    {
      enabled: true,
      keepVersions: 2,
      minAgeDays: 0,
      localArtifacts: true,
      intuneApps: true,
      protectedVersions: [],
      revision: plan.policy.revision,
    },
    'operator',
  );
  resume.resolve();
  await assert.rejects(pending, /policy changed during review/);
  assert.equal(c.r.automatic.record(c.tenant, c.recipe.id), null);
  assert.equal(c.graph.writes.length, 0);
});

test('authenticated HTTP revocation remains available during running cleanup reads and stops local and Intune deletion', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  for (const kind of ['local', 'intune', 'separate-intune']) {
    const c = await profileFixture();
    t.after(c.close);
    const graph = new RetentionRecoveryGraph(),
      r = c.retentionRecovery;
    r.graph = graph;
    c.removal.graph = graph;
    const seeded = seedRetentionRecovery({ ...c, graph });
    for (const pub of seeded.pubs)
      Object.assign(graph.appsByTenant.get(seeded.tenant.id + ':' + pub.appId), {
        publishingState: 'published',
        committedContentVersion: '1',
      });
    let now = Date.now();
    r.options.now = () => now;
    r.savePolicy(
      seeded.tenant,
      seeded.recipe.id,
      {
        enabled: true,
        keepVersions: 1,
        minAgeDays: 0,
        localArtifacts: kind === 'local',
        intuneApps: kind === 'intune',
        protectedVersions: [],
        revision: 0,
      },
      'admin',
    );
    if (kind === 'separate-intune') {
      seeded.tenant = c.store.put('tenant', { ...seeded.tenant, directoryId: randomUUID() });
      r.saveIntunePolicy(
        seeded.tenant,
        seeded.recipe.id,
        { enabled: true, keepVersions: 1, minAgeDays: 0, revision: 0 },
        'admin',
      );
      const plan = await r.preview(seeded.tenant, seeded.recipe.id, {
        automatic: true,
        intuneOnly: true,
      });
      await r.intuneAutomatic.enable(
        seeded.tenant,
        seeded.recipe.id,
        { revision: plan.revision, intervalHours: 1, confirm: true },
        'admin',
      );
    } else await authorize({ ...c, ...seeded, r });
    now += 3600001;
    await r.schedule();
    const job = c.store.all('lifecycleJob')[0];
    assert.equal(job.entries.length, 1);
    assert.equal(job.entries[0].kind, kind === 'local' ? 'local' : 'intune');
    const entered = deferred(),
      resume = deferred(),
      request = graph.request.bind(graph);
    graph.request = async (...args) => {
      if (r.running && args[1].endsWith('/' + seeded.pubs[1].appId)) {
        entered.resolve();
        await resume.promise;
      }
      return request(...args);
    };
    const running = assert.rejects(r.run(seeded.tenant, job.id), /authorization changed/);
    await entered.promise;
    const path =
      '/tenants/local/recipes/' +
      seeded.recipe.id +
      (kind === 'separate-intune' ? '/intune-retention/automation' : '/retention/automation');
    try {
      assert.equal(c.storage.locked, false);
      assert.equal(c.store.get('lifecycleJob', job.id).status, 'running');
      assert.equal(
        (await c.api(path, 'DELETE', { expectedDirectoryId: 'wrong-directory' })).status,
        409,
        'revocation still verifies directory',
      );
      assert.equal(
        (await fetch(c.base + '/api' + path, { method: 'DELETE' })).status,
        401,
        'revocation still requires authentication',
      );
      const admin = c.store.get('user', 'admin');
      c.store.put('user', { ...admin, role: 'viewer' });
      try {
        assert.equal(
          (await c.api(path, 'DELETE', { expectedDirectoryId: seeded.tenant.directoryId || '' }))
            .status,
          403,
          'revocation still requires an operator',
        );
      } finally {
        c.store.put('user', admin);
      }
      const revoked = await c.api(path, 'DELETE', {
        expectedDirectoryId: seeded.tenant.directoryId || '',
      });
      assert.equal(revoked.status, 200);
      assert.equal(revoked.data.enabled, false);
      assert.equal(c.store.get('lifecycleJob', job.id).status, 'running');
    } finally {
      resume.resolve();
      await running;
    }
    assert.equal(c.store.get('lifecycleJob', job.id).status, 'cancelled');
    assert.equal(graph.writes.length, 0);
    assert.ok(existsSync(seeded.builds[0].packagePath));
  }
});
test('automatic retention stays opt-in, waits its interval and deletes only old unreferenced versions without disabling publication', async (t) => {
  const c = fixture(t);
  const sub = c.store.put('subscription', {
    tenantId: c.tenant.id,
    recipeId: c.recipe.id,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'none',
  });
  await c.r.schedule();
  assert.equal(c.store.all('lifecycleJob').length, 0);
  assert.equal(
    (await c.r.preview(c.tenant, c.recipe.id)).entries.find(
      (e) => e.kind === 'intune' && e.appId === c.pubs[0].appId,
    ).eligible,
    false,
  );
  await authorize(c);
  await c.r.schedule();
  assert.equal(c.store.all('lifecycleJob').length, 0);
  c.advance();
  await c.r.schedule();
  const job = c.store.all('lifecycleJob')[0];
  assert.equal(job.automatic, true);
  await c.r.schedule();
  assert.equal(c.store.get('lifecycleJob', job.id).status, 'completed');
  assert.ok(c.store.get('publication', c.pubs[0].id).deletedAt);
  assert.equal(c.store.get('publication', c.pubs[1].id).deletedAt, undefined);
  assert.equal(c.store.get('subscription', sub.id).autoPublish, true);
  assert.equal(existsSync(c.builds[0].packagePath), false);
  assert.ok(existsSync(c.builds[1].packagePath));
});
test('latest installation and update-only publications are retained independently', async (t) => {
  const c = fixture(t);
  c.store.put('publication', { ...c.pubs[1], updatesOnly: true });
  const plan = await c.r.preview(c.tenant, c.recipe.id, { automatic: true });
  assert.ok(plan.entries.filter((e) => e.kind === 'intune').every((e) => !e.eligible));
  assert.ok(
    plan.entries
      .find((e) => e.kind === 'local' && e.id === c.builds[0].id)
      .reasons.some((x) => x.includes('latest publication')),
  );
});
test('unknown live references, unfinished rollout and unfinished replacement configuration prevent automatic deletion', async (t) => {
  for (const mode of ['references', 'rollout', 'configuration']) {
    const c = fixture(t);
    await authorize(c);
    if (mode === 'references') c.graph.referenceError = Error('Permission missing');
    if (mode === 'rollout')
      c.store.put('rollout', {
        tenantId: c.tenant.id,
        recipeId: c.recipe.id,
        appId: c.pubs[1].appId,
        status: 'active',
      });
    if (mode === 'configuration')
      c.store.put('publication', { ...c.pubs[1], configurationStatus: 'failed' });
    c.advance();
    await c.r.schedule();
    assert.equal(c.store.all('lifecycleJob').length, 0, mode);
    assert.equal(c.graph.writes.length, 0);
  }
});
test('policy edits, directory changes and disabling automation invalidate already queued automatic cleanup', async (t) => {
  for (const mode of ['policy', 'directory', 'disabled']) {
    const c = fixture(t);
    await authorize(c);
    c.advance();
    await c.r.schedule();
    const job = c.store.all('lifecycleJob')[0];
    if (mode === 'policy') {
      const p = c.r.policy(c.tenant, c.recipe.id);
      const { id, tenantId, recipeId, updatedAt, ...input } = p;
      c.r.savePolicy(c.tenant, c.recipe.id, { ...input, keepVersions: 2 }, 'operator');
    }
    if (mode === 'directory') c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
    if (mode === 'disabled') c.r.automatic.disable(c.tenant, c.recipe.id, 'operator');
    await assert.rejects(() => c.r.run(c.tenant, job.id), /policy|authorization|directory/i);
    assert.equal(c.graph.writes.length, 0);
    assert.ok(existsSync(c.builds[0].packagePath));
  }
});
test('replacement app identity is revalidated after approval and direct HTTP deletion cannot bypass automatic publication protection', async (t) => {
  const c = fixture(t);
  c.store.put('subscription', {
    tenantId: c.tenant.id,
    recipeId: c.recipe.id,
    autoPublish: true,
    assignmentMode: 'none',
  });
  const hour = 3600000;
  await authorize(c, 24);
  const normal = await c.removal.preview(c.tenant, c.pubs[0].appId);
  await assert.rejects(
    () =>
      c.removal.remove(
        c.tenant,
        c.pubs[0].appId,
        { revision: normal.revision, confirmAppId: c.pubs[0].appId, retentionJobId: 'invented' },
        'operator',
      ),
    /automatic publishing/,
  );
  c.advance(24 * hour);
  await c.r.schedule();
  const job = c.store.all('lifecycleJob')[0];
  c.graph.appsByTenant.get(c.tenant.id + ':' + c.pubs[1].appId).committedContentVersion = 'changed';
  await assert.rejects(() => c.r.run(c.tenant, job.id), /Replacement application content changed/);
  const closed = c.store.get('lifecycleJob', job.id);
  assert.equal(closed.status, 'cancelled');
  assert.equal(c.r.automatic.record(c.tenant, c.recipe.id).nextRunAt, c.r.now() + 24 * hour);
  const blocked = new Attention(c.store)
    .forTenant(c.tenant.id)
    .find((item) => item.kind === 'retention');
  assert.match(blocked.title, /blocked/);
  assert.equal(blocked.detail, closed.error);
  assert.equal(c.graph.writes.length, 0);
  assert.ok(existsSync(c.builds[0].packagePath));
});
test('concurrent scheduler calls queue once and restart resumes a running cleanup', async (t) => {
  const c = fixture(t);
  await authorize(c);
  c.advance();
  await Promise.all([c.r.schedule(), c.r.schedule(), c.r.schedule()]);
  assert.equal(c.store.all('lifecycleJob').length, 1);
  const job = c.store.all('lifecycleJob')[0];
  c.store.put('lifecycleJob', {
    ...job,
    status: 'running',
    entries: [{ ...job.entries[0], status: 'running' }, ...job.entries.slice(1)],
  });
  c.store.close();
  const reopened = new Store(join(c.dataDir, 'db.sqlite'), { now: c.store.now });
  try {
    const storage = new Storage(reopened, c.worker, c.dataDir, {
      disk: () => ({ bavail: 500 * 1024 ** 3, bsize: 1 }),
    });
    const removal = new Removal(reopened, c.graph, c.worker, storage);
    const restarted = new RetentionRecovery(reopened, c.graph, c.worker, storage, removal);
    await restarted.schedule();
    assert.equal(reopened.get('lifecycleJob', job.id).status, 'completed');
    assert.equal(c.graph.writes.filter((x) => x.method === 'DELETE').length, 1);
  } finally {
    reopened.close();
  }
});
test('new replacement is retained through its first sync and cancelled replacement rollout never qualifies', async (t) => {
  const c = fixture(t),
    authorization = await authorize(c);
  c.store.put('publication', {
    ...c.pubs[1],
    createdAt: new Date(Date.parse(authorization.authorizedAt) + 1000).toISOString(),
  });
  c.advance();
  await c.r.schedule();
  assert.equal(c.store.all('lifecycleJob').length, 0);
  c.advance();
  await c.r.schedule();
  assert.equal(c.store.all('lifecycleJob').length, 1);
  const job = c.store.all('lifecycleJob')[0];
  c.store.put('rollout', {
    tenantId: c.tenant.id,
    recipeId: c.recipe.id,
    publicationId: c.pubs[1].id,
    status: 'cancelled',
  });
  await assert.rejects(() => c.r.run(c.tenant, job.id), /did not complete/);
  assert.ok(existsSync(c.builds[0].packagePath));
  assert.equal(c.graph.writes.length, 0);
});
test('mounted automatic retention routes require role, customer, current preview and explicit future-deletion authorization', async (t) => {
  const c = await profileFixture();
  t.after(c.close);
  const recipe = c.store.all('recipe', 'local')[0],
    path = '/tenants/local/recipes/' + recipe.id + '/retention';
  let policy = await c.api(path, 'PUT', {
    expectedDirectoryId: '',
    enabled: true,
    keepVersions: 1,
    minAgeDays: 0,
    localArtifacts: true,
    intuneApps: false,
    protectedVersions: [],
    revision: 0,
  });
  assert.equal(policy.status, 200);
  const plan = await c.api(path + '/preview', 'POST', { automatic: true, expectedDirectoryId: '' });
  assert.equal(plan.status, 200);
  const input = {
    revision: plan.data.revision,
    intervalHours: 1,
    maxDeletionsPerRun: 5,
    confirm: true,
    expectedDirectoryId: '',
  };
  assert.notEqual(
    (await c.api(path + '/automation', 'POST', { ...input, confirm: false })).status,
    200,
  );
  assert.notEqual(
    (await c.api(path + '/automation', 'POST', { ...input, expectedDirectoryId: 'wrong' })).status,
    200,
  );
  const enabled = await c.api(path + '/automation', 'POST', input);
  assert.equal(enabled.status, 200);
  assert.equal(enabled.data.enabled, true);
  const state = await c.api('/tenants/local/retention-recovery');
  assert.equal(state.data.policies.find((p) => p.recipeId === recipe.id).automation.enabled, true);
  c.store.put('user', {
    id: 'retention-viewer',
    name: 'Viewer',
    role: 'viewer',
    tenantIds: ['local'],
    enabled: true,
    passwordHash: passwordHash('Viewer retention fixture 2026'),
  });
  await c.login('retention-viewer', 'Viewer retention fixture 2026');
  assert.equal((await c.api(path + '/automation', 'POST', input)).status, 403);
  assert.equal((await c.api(path + '/automation', 'DELETE', {})).status, 403);
  await c.login();
  assert.equal(
    (await c.api(path + '/automation', 'DELETE', { expectedDirectoryId: '' })).data.enabled,
    false,
  );
  assert.equal(c.store.all('lifecycleJob').length, 0);
});
test('an inheriting replacement qualifies only after its assignments were inherited or it was reviewed as the source', async (t) => {
  const c = fixture(t);
  const newer = c.store.put('publication', {
      ...c.pubs[1],
      automatic: true,
      assignmentMode: 'inherit',
    }),
    sub = c.store.put('subscription', {
      id: c.tenant.id + ':' + c.recipe.id,
      tenantId: c.tenant.id,
      recipeId: c.recipe.id,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritFromPublicationId: randomUUID(),
    });
  await assert.rejects(
    c.r.automatic.replacement(c.tenant, c.recipe.id, c.pubs[0].appId),
    /inheritance has not completed/,
  );
  c.store.put('subscription', { ...sub, inheritFromPublicationId: newer.id });
  assert.equal(
    (await c.r.automatic.replacement(c.tenant, c.recipe.id, c.pubs[0].appId)).publicationId,
    newer.id,
  );
  c.store.put('subscription', sub);
  c.store.put('publication', {
    ...c.store.get('publication', newer.id),
    assignmentsInheritedAt: new Date(c.r.now()).toISOString(),
  });
  assert.equal(
    (await c.r.automatic.replacement(c.tenant, c.recipe.id, c.pubs[0].appId)).publicationId,
    newer.id,
  );
});

test('Intune DELETE retries recheck revocation and directory after a 429 response', async (t) => {
  for (const change of ['revoke', 'directory']) {
    const c = fixture(t);
    await authorize(c);
    c.advance();
    await c.r.automatic.tick();
    const job = c.store.all('lifecycleJob')[0];
    assert.ok(job);
    const transport = new Graph('', '', { now: c.store.now });
    transport.accessToken = async () => 'fixture-token';
    const request = c.graph.request.bind(c.graph);
    c.graph.request = (tenant, path, method = 'GET', body, options) =>
      method === 'DELETE'
        ? transport.request(tenant, path, method, body, options)
        : request(tenant, path, method, body, options);
    let attempts = 0;
    const mock = t.mock.method(globalThis, 'fetch', async () => {
      attempts++;
      if (change === 'directory') c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
      else c.r.automatic.disable(c.tenant, c.recipe.id, 'operator');
      return Response.json({}, { status: 429, headers: { 'retry-after': '0.001' } });
    });
    await assert.rejects(c.r.run(c.tenant, job.id), /authorization|directory|running/i);
    assert.equal(attempts, 1);
    assert.equal(c.store.get('lifecycleJob', job.id).status, 'cancelled');
    assert.ok(c.graph.appsByTenant.has(c.tenant.id + ':' + c.pubs[0].appId));
    mock.mock.restore();
  }
});

test('G3 unrelated job updates during Graph reads do not fail retention preview or pause cleanup', async (t) => {
  const c = fixture(t),
    request = c.graph.request.bind(c.graph);
  let reads = 0;
  c.store.put('job', {
    id: 'background',
    tenantId: 'other',
    kind: 'discover',
    status: 'succeeded',
    payload: { recipeId: 'other' },
  });
  c.graph.request = async (...args) => {
    c.store.put('job', { ...c.store.get('job', 'background'), progress: ++reads });
    return request(...args);
  };
  const plan = await c.r.preview(c.tenant, c.recipe.id, { automatic: true });
  assert.ok(plan.entries.some((e) => e.kind === 'intune' && e.eligible));
  await authorize(c);
  c.advance();
  await c.r.schedule();
  const job = c.store.all('lifecycleJob')[0];
  assert.ok(job);
  await c.r.schedule();
  assert.equal(c.store.get('lifecycleJob', job.id).status, 'completed');
  assert.equal(c.graph.writes.filter((w) => w.method === 'DELETE').length, 1);
  assert.ok(reads > 0);
});
