import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { passwordHash } from '../server/security.js';
import { lifecycleTimeoutCode } from '../server/lifecycle-conflicts.js';
import { readLineStatuses } from '../server/line-status.js';
import { createApplication } from '../server/index.js';
import { cancelJob, joinJob } from '../server/job-cancel.js';
import { directAssignmentSchema } from '../server/domain.js';
import { at, automationApi, cancelFixture } from './job-cancel-fixture.js';

const offered = async (f, id) => {
  const { status, data } = await f.api(`${f.home}/jobs/${id}`);
  assert.equal(status, 200);
  return data.cancellable === true;
};
const refused = async (f, id) => {
  const before = f.store.get('job', id);
  assert.equal(await offered(f, id), false);
  const { status, data } = await f.cancel(id);
  assert.equal(status, 409, JSON.stringify(data));
  assert.match(data.error, /^[^.]+\.$/, 'one readable sentence');
  assert.deepEqual(f.store.get('job', id), before);
};
const cancelled = async (f, id) => {
  assert.equal(await offered(f, id), true);
  const { status, data } = await f.cancel(id);
  assert.equal(status, 200, JSON.stringify(data));
  assert.equal(data.status, 'cancelled');
};
/** Everything that puts failed work back in the queue, as after a restart. */
const recoverAll = (f) => {
  f.worker.recover();
  f.worker.retryPreWriteJobs();
};

// A cancellation must not be followed by the same work coming back from an earlier failure.
const timeout = { code: lifecycleTimeoutCode },
  recoverable = {
    'source check after one that timed out': ['check', timeout],
    'build after one that timed out': ['startBuild', timeout],
    'build after one that was dismissed': [
      'startBuild',
      { ...timeout, dismissedAt: '2026-11-30T12:00:00Z' },
    ],
    'build after one of long ago, as the clock can be set back': [
      'startBuild',
      { ...timeout, finishedAt: '2026-10-01T12:00:00Z' },
    ],
    'build after one without a creation time': ['startBuild', { ...timeout, createdAt: undefined }],
  };
for (const [name, [request, fields]] of Object.entries(recoverable))
  test(`cannot be cancelled while an earlier failure may come back: ${name}`, async (t) => {
    const f = await cancelFixture(t),
      first = f.fail(await f[request](), fields),
      again = await f[request]();
    assert.notEqual(again.id, first.id);
    await refused(f, again.id);
  });
for (const [earlier, request] of [
  ['check', 'startBuild'],
  ['startBuild', 'check'],
])
  test(`cannot be cancelled while an earlier ${earlier} may come back: ${request}`, async (t) => {
    const f = await cancelFixture(t);
    f.fail(await f[earlier](), timeout);
    await refused(f, (await f[request]()).id);
  });
test('a request whose mark cannot be saved is accepted all the same', async (t) => {
  const f = await cancelFixture(t),
    { put } = f.store;
  f.store.put = function (kind, record) {
    if (kind === 'job' && record.cancellable) throw Error('disk I/O error');
    return put.call(this, kind, record);
  };
  const job = await f.startBuild();
  f.store.put = put;
  assert.equal(f.store.get('job', job.id).status, 'queued');
  await refused(f, job.id);
});
test('a join that comes too late does not bring a cancelled job back', async (t) => {
  const f = await cancelFixture(t),
    read = f.store.get('job', (await f.check()).id);
  await cancelled(f, read.id);
  assert.equal(joinJob(f.store, read).status, 'cancelled');
  assert.equal(f.store.get('job', read.id).status, 'cancelled');
});
test('a request can join a build inside its own transaction, as an approved fix does', async (t) => {
  const f = await cancelFixture(t),
    build = await f.startBuild(),
    joined = f.store.transaction(() =>
      f.worker.enqueue('build', f.tenant.id, build.payload, 'operator'),
    );
  assert.equal(joined.id, build.id);
  await refused(f, build.id);
});
test('a refused build request keeps its audit entry', async (t) => {
  const f = await cancelFixture(t);
  f.store.put('release', { ...f.release, type: 'zip', archiveInstaller: undefined });
  const { status } = await f.api(`${f.home}/recipes/${f.recipe.id}/build`, 'POST', {});
  assert.ok(status >= 400, String(status));
  assert.ok(f.store.events(f.tenant.id).some((e) => e.action === 'build.requested'));
});
for (const request of ['check', 'startBuild'])
  test(`a cancelled job stays the last word after an ordinary failure: ${request}`, async (t) => {
    const f = await cancelFixture(t),
      first = f.fail(await f[request]()),
      again = await f[request]();
    await cancelled(f, again.id);
    recoverAll(f);
    assert.deepEqual(f.store.get('job', first.id), first);
    assert.equal(f.store.get('job', again.id).status, 'cancelled');
    assert.deepEqual(f.jobs(), []);
    assert.deepEqual(f.graph.writes, []);
  });

test('a second request of a person keeps the job cancellable', async (t) => {
  const f = await cancelFixture(t);
  f.store.remove('release', f.release.id);
  const check = await f.check();
  assert.equal((await f.startBuild()).id, check.id, 'the build waits for the same check');
  assert.equal((await f.check()).id, check.id);
  await cancelled(f, check.id);
});
test('a second build request of a person keeps the build cancellable', async (t) => {
  const f = await cancelFixture(t),
    build = await f.startBuild();
  assert.equal((await f.startBuild()).id, build.id);
  await cancelled(f, build.id);
});

// From then on somebody else relies on the job, and that stays so.
const joins = {
  'scheduled source check': [
    'check',
    (f) => {
      f.automate();
      f.worker.queueDiscovery(f.tenant.id, f.recipe.id, { scheduled: true }, 'automatic');
    },
  ],
  'bulk source check': [
    'check',
    (f) => f.send('/applications/bulk', { action: 'check', recipeIds: [f.recipe.id] }),
  ],
  'resumed update policy': [
    'check',
    async (f) => {
      const { updatedAt } = f.automate({ paused: true });
      await f.send(f.recipePath + '/update-policy/pause', {
        paused: false,
        expectedUpdatedAt: updatedAt,
      });
    },
  ],
  'automation API: build': ['startBuild', (f) => automationApi(f, 'builds', f.recipe.id, {})],
  'automatic build that leaves the work to it': [
    'startBuild',
    async (f) => {
      f.automate();
      for (const build of f.store.all('build')) f.store.remove('build', build.id);
      f.worker.schedule();
      await f.worker.run(f.jobs().find((job) => job.kind === 'discover'));
      assert.deepEqual(
        f.jobs().map((job) => job.kind),
        ['build'],
      );
    },
  ],
};
for (const [name, [request, join]] of Object.entries(joins))
  test(`another request ends the choice to cancel: ${name}`, async (t) => {
    const f = await cancelFixture(t),
      job = await f[request]();
    assert.equal(await offered(f, job.id), true);
    await join(f);
    assert.equal(f.store.get('job', job.id).status, 'queued');
    await refused(f, job.id);
    if (request !== 'startBuild') assert.equal((await f[request]()).id, job.id);
    await refused(f, job.id);
  });

test('jobs of unknown origin and work an earlier release started are not cancellable', async (t) => {
  const f = await cancelFixture(t);
  const own = await f.check(),
    unknown = f.store.put('job', {
      ...own,
      id: 'unknown',
      origin: undefined,
      cancellable: undefined,
    });
  await refused(f, unknown.id);
  // An earlier release keeps the mark when it picks the job up, and requeues it after a restart.
  f.store.put('job', {
    ...own,
    status: 'running',
    attemptId: 'attempt',
    startedAt: new Date(at).toISOString(),
  });
  f.worker.recover();
  assert.equal(f.store.get('job', own.id).status, 'queued');
  await refused(f, own.id);
  // A failed build from before the mark existed comes back without one.
  const { cancellable, ...build } = await f.startBuild();
  assert.equal(cancellable, true);
  f.store.put('job', {
    ...build,
    cancellable: undefined,
    status: 'failed',
    code: lifecycleTimeoutCode,
    startedAt: new Date(at).toISOString(),
    finishedAt: new Date(at).toISOString(),
  });
  f.worker.recover();
  assert.equal(f.store.get('job', build.id).status, 'queued');
  await refused(f, build.id);
});

test('a bulk target keeps its job: Cancel is refused and the target completes', async (t) => {
  const f = await cancelFixture(t),
    plan = await f.send(
      '/msp/bulk/preview',
      {
        targets: [
          {
            tenantId: f.tenant.id,
            bindingKind: 'publication',
            bindingId: f.publication.id,
            expectedDirectoryId: f.tenant.directoryId,
            assignment: directAssignmentSchema.parse(f.assignment),
          },
        ],
      },
      'POST',
      '',
    );
  await f.send(
    '/msp/bulk',
    {
      planId: plan.id,
      revision: plan.revision,
      operationKey: '00000000-0000-4000-8000-000000000001',
      targetIds: plan.targets.map((row) => row.id),
    },
    'POST',
    '',
  );
  f.worker.mspBulk.tick();
  const [job] = f.jobs();
  await refused(f, job.id);
  await f.worker.run(job);
  f.worker.mspBulk.tick();
  const [target] = f.store.all('mspBulkTarget');
  assert.equal(f.store.get('job', job.id).status, 'succeeded', f.store.get('job', job.id).error);
  assert.equal(target.status, 'completed');
});

test('incomplete jobs neither offer Cancel nor break a list', async (t) => {
  const f = await cancelFixture(t),
    own = await f.startBuild();
  for (const status of ['queued', 'running', 'failed', 'interrupted', 'cancelled'])
    for (const kind of ['build', 'assign', 'publish', 'discover'])
      f.store.put('job', {
        id: `${status}-${kind}`,
        tenantId: f.tenant.id,
        kind,
        status,
      });
  for (const job of f.store.all('job', f.tenant.id))
    if (job.id !== own.id) await refused(f, job.id);
  assert.equal((await f.api(f.home + '/state')).status, 200);
  // Not even a damaged record with the mark.
  for (const cancellable of [true, 'false']) {
    f.store.put('job', { ...f.store.get('job', 'queued-build'), cancellable });
    assert.equal((await f.cancel('queued-build')).status, 409);
  }
  await cancelled(f, own.id);
});

test('every list gives the same answer as the job itself', async (t) => {
  const f = await cancelFixture(t),
    own = await f.startBuild(),
    started = f.store.put('job', { ...own, id: 'started', attemptId: 'attempt' });
  for (const path of [f.home + '/state', '/msp']) {
    const { status, data } = await f.api(path);
    assert.equal(status, 200, path);
    const rows = data.job || data.jobs,
      answer = (id) => rows.find((row) => row.id === id).cancellable;
    assert.equal(answer(own.id), true, path);
    assert.notEqual(answer(started.id), true, path);
  }
  await cancelled(f, own.id);
});

test('a cancellation after the job was selected wins, and nothing is written', async (t) => {
  const f = await cancelFixture(t),
    job = await f.check();
  f.worker.fillQueue();
  assert.equal(f.worker.activeJobs.get(f.tenant.id).jobId, job.id, 'the job was selected');
  const selected = f.store.get('job', job.id);
  assert.equal(selected.status, 'queued');
  cancelJob(f.store, f.tenant.id, job.id, 'admin');
  await f.worker.waitForBackground();
  await f.worker.run(selected);
  const stored = f.store.get('job', job.id);
  assert.equal(stored.status, 'cancelled');
  assert.equal(stored.attemptId, undefined);
  assert.deepEqual(f.graph.writes, []);
});

test('a cancellation from another process during the pick-up wins as well', async (t) => {
  const f = await cancelFixture(t),
    job = await f.check(),
    other = new Store(join(f.data, 'db.sqlite'), { now: f.now }),
    { transaction } = f.store;
  // The worker has read the waiting job already and is about to take the lock for its pick-up.
  f.store.transaction = (work) => {
    f.store.transaction = transaction;
    try {
      cancelJob(other, f.tenant.id, job.id, 'admin');
    } finally {
      // Windows cannot delete the test folder while a second connection is open.
      other.close();
    }
    return transaction.call(f.store, work);
  };
  await f.worker.run(f.store.get('job', job.id));
  assert.equal(f.store.get('job', job.id).status, 'cancelled');
  assert.equal(f.store.get('job', job.id).attemptId, undefined);
  assert.deepEqual(f.graph.writes, []);
});

test('a pick-up before the cancellation wins, and the cancellation is refused', async (t) => {
  const f = await cancelFixture(t),
    job = await f.check(),
    running = f.worker.run(f.store.get('job', job.id));
  assert.equal(f.store.get('job', job.id).status, 'running');
  assert.equal(f.store.get('job', job.id).cancellable, undefined);
  const { status, data } = await f.cancel(job.id);
  assert.equal(status, 409);
  assert.match(data.error, /^This job has already (started|finished), so it can’t be cancelled\.$/);
  await running;
  assert.equal(f.store.get('job', job.id).status, 'succeeded', f.store.get('job', job.id).error);
  assert.match((await f.cancel(job.id)).data.error, /already finished/);
});

test('a restart keeps a waiting job cancellable and a cancelled one cancelled', async (t) => {
  const f = await cancelFixture(t),
    gone = await f.check(),
    kept = await f.startBuild();
  await cancelled(f, gone.id);
  const stored = f.store.get('job', gone.id),
    restarted = createApplication(f.options);
  t.after(() => restarted.worker.waitForBackground());
  restarted.worker.recover();
  restarted.worker.retryPreWriteJobs();
  assert.deepEqual(f.store.get('job', gone.id), stored);
  await restarted.worker.run(gone);
  assert.deepEqual(f.store.get('job', gone.id), stored);
  await cancelled(f, kept.id);
  await restarted.worker.run(kept);
  assert.equal(f.store.get('job', kept.id).status, 'cancelled');
  assert.deepEqual(f.graph.writes, []);
});

test('a cancellation changes neither the schedule nor the state of the delivery lines', async (t) => {
  const f = await cancelFixture(t);
  f.automate();
  const tenant = f.store.get('tenant', f.tenant.id),
    read = () => ({
      schedule: f.store.all('subscription', f.tenant.id),
      lines: readLineStatuses(f.store, tenant),
    }),
    before = read();
  for (const request of ['check', 'startBuild']) {
    await cancelled(f, (await f[request]()).id);
    assert.deepEqual(read(), before, request);
  }
  // Automation goes on as if the person had not asked.
  f.worker.schedule();
  assert.deepEqual(
    f.jobs().map((job) => [job.kind, job.origin]),
    [['discover', 'automatic']],
  );
});

test('a cancelled build does not hide that the package cannot be built', async (t) => {
  const f = await cancelFixture(t),
    first = await f.startBuild(),
    skipped = () => f.worker.skipUnchangedBuild(f.tenant.id, f.recipe.id, first.payload.buildKey);
  f.fail(first, { code: 'MSI_SCOPE_MISMATCH', createdAt: '2026-12-01T10:00:00Z' });
  assert.equal(skipped(), true);
  await cancelled(f, (await f.startBuild()).id);
  assert.equal(skipped(), true);
});

test('API: roles, request token, customer boundary, audit and a second cancellation', async (t) => {
  const f = await cancelFixture(t);
  f.store.put('tenant', { id: 'other', name: 'Other' });
  for (const role of ['viewer', 'operator'])
    f.store.put('user', {
      id: role,
      name: role === 'operator' ? 'Alex Operator' : 'Viewer',
      role,
      tenantIds: [f.tenant.id],
      passwordHash: passwordHash(f.password),
    });
  const job = await f.startBuild(),
    foreign = f.store.put('job', { ...job, id: 'foreign', tenantId: 'other' }),
    events = () => f.store.events(f.tenant.id).filter((e) => e.action === 'job.cancelled');
  await f.login('viewer');
  assert.equal((await f.cancel(job.id)).status, 403);
  await f.login('operator');
  const token = await f.api(`${f.home}/jobs/${job.id}/cancel`, 'POST', {}, { 'x-csrf-token': 'x' });
  assert.equal(token.status, 403);
  assert.equal((await f.cancel(foreign.id)).status, 404);
  assert.equal((await f.cancel(foreign.id, 'other')).status, 404);
  assert.equal((await f.cancel('missing')).status, 404);
  assert.deepEqual(f.store.get('job', foreign.id), foreign);
  assert.equal(events().length, 0);

  await cancelled(f, job.id);
  const { data } = await f.api(`${f.home}/jobs/${job.id}`);
  assert.deepEqual(
    [data.status, data.error, data.cancelledBy, data.finishedAt, data.cancellable],
    ['cancelled', 'Cancelled by Alex Operator.', 'operator', new Date(at).toISOString(), undefined],
  );
  assert.deepEqual(
    events().map(({ actor, detail }) => [actor, detail]),
    [['operator', { jobId: job.id, kind: 'build', recipeId: f.recipe.id }]],
  );
  const again = await f.cancel(job.id);
  assert.equal(again.status, 409);
  assert.equal(again.data.error, 'This job has already finished, so it can’t be cancelled.');
  assert.equal(events().length, 1);
  assert.equal((await f.api(`${f.home}/jobs/${job.id}/retry`, 'POST', {})).status, 400);
  assert.deepEqual(f.jobs(), []);
  // The work itself can be requested again right away.
  assert.equal((await f.startBuild()).cancellable, true);
});
