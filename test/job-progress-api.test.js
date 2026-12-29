import test from 'node:test';
import assert from 'node:assert/strict';
import { passwordHash } from '../server/security.js';
import { cancelFixture } from './job-cancel-fixture.js';

const live = ({ progress, usualMs, waitingFor }) => ({ progress, usualMs, waitingFor });

test('a running upload shows its progress to its readers until it ends, and stores none of it', async (t) => {
  const f = await cancelFixture(t),
    hold = Promise.withResolvers(),
    reached = Promise.withResolvers();
  let show, cycle;
  f.worker.runner = async (_root, action, _payload, _timeout, onProgress) => {
    if (action !== 'Publish') throw Error('Unexpected ' + action);
    show = onProgress;
    reached.resolve();
    await hold.promise;
    throw Error('The upload stopped.');
  };
  const queued = await f.upload(),
    path = `${f.home}/jobs/${queued.id}`,
    activity = async () =>
      (await f.api(`${f.home}/jobs/activity`)).data.jobs.find((job) => job.id === queued.id);
  try {
    assert.deepEqual(live((await f.api(path)).data), live({}));
    cycle = f.worker.tick();
    await Promise.race([reached.promise, cycle.then(() => f.worker.waitForBackground())]);
    assert.ok(show, JSON.stringify(f.store.get('job', queued.id)));

    // The scheduler works on beside this job, so both reads happen in one turn.
    const written = () => [
      JSON.stringify(f.store.get('job', queued.id)),
      f.store.revisions(['job', 'audit', 'tenant', 'build', 'publication']),
    ];
    const before = written();
    show({ step: 'connect' });
    show({ step: 'upload', done: 2, total: 16 });
    f.worker.progress.view(f.store.get('job', queued.id));
    assert.deepEqual(written(), before, 'a tick writes nothing and moves no revision');
    const expected = {
      steps: ['connect', 'upload'],
      step: 'upload',
      done: 2,
      total: 16,
      since: new Date(f.now()).toISOString(),
    };
    const read = await f.api(path);
    assert.equal(read.data.status, 'running');
    assert.deepEqual(read.data.progress, expected);
    assert.deepEqual((await activity()).progress, expected);

    // A job of another customer waits for this one. Only a reader of both learns for what.
    f.store.put('tenant', { id: 'other', name: 'Other customer' });
    f.store.put('job', {
      id: 'waiting',
      tenantId: 'other',
      kind: 'build',
      status: 'queued',
      payload: { recipeId: 'other-app' },
      createdAt: new Date(f.now()).toISOString(),
    });
    const waiting = async () => (await f.api('/tenants/other/jobs/waiting')).data.waitingFor;
    assert.deepEqual(await waiting(), { application: f.recipe.name, customer: f.tenant.name });
    f.store.put('user', {
      id: 'scoped',
      name: 'scoped',
      role: 'operator',
      tenantIds: ['other'],
      passwordHash: passwordHash(f.password),
    });
    // The scheduler gives this deployment its first job only when the worker is free.
    const flow = { id: 'flow', tenantId: 'other', step: 'discover', status: 'active', jobs: [] };
    f.store.put('deploymentFlow', flow);
    const flowWaits = async () =>
      (await f.api('/tenants/other/deployment-flows/flow')).data.waitingFor;
    assert.deepEqual(await flowWaits(), { application: f.recipe.name, customer: f.tenant.name });
    await f.login('scoped');
    assert.deepEqual(await flowWaits(), {});
    assert.deepEqual(await waiting(), {});
    const list = await f.api('/tenants/other/jobs/activity');
    assert.deepEqual(list.data.jobs.find((job) => job.id === 'waiting').waitingFor, {});
    assert.equal((await f.api(path)).status, 404);
    await f.login('admin');

    f.store.remove('job', 'waiting');
    f.store.put('deploymentFlow', { ...flow, status: 'cancelled' });
    assert.equal(await flowWaits(), undefined);
    f.store.remove('deploymentFlow', 'flow');
    hold.resolve();
    await cycle;
    await f.worker.waitForBackground();
    const ended = (await f.api(path)).data;
    assert.notEqual(ended.status, 'running');
    assert.equal(ended.progress, undefined);
    assert.equal(f.worker.progress.running.size, 0);
    show({ step: 'finish' });
    assert.equal((await f.api(path)).data.progress, undefined);
  } finally {
    hold.resolve();
    await cycle;
  }
});
