import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { createApplication } from '../server/index.js';
import { jobAttentionResolutions, jobNeedsAttention } from '../server/attention.js';
import { profileRemovalPreview, removeProfile } from '../server/management-removal.js';
import { retryChains, recoverRetryChain, healRetryChains } from '../server/retry-chains.js';
import { removeOrphanedSourceIssues } from '../server/source-issues.js';
import { tempDir } from './temp.js';

const NOW = Date.parse('2026-11-10T12:00:00Z'),
  at = (minutes) => new Date(NOW + minutes * 60000).toISOString();

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const dir = tempDir('failed-job-cleanup-'),
    store = new Store(join(dir, 'data.sqlite'));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}
const job = (store, id, extra = {}) =>
  store.put('job', {
    id,
    tenantId: 'a',
    kind: 'build',
    status: 'failed',
    payload: { recipeId: 'profile' },
    createdAt: at(0),
    finishedAt: at(1),
    ...extra,
    ...(extra.retryOf ? { payload: { recipeId: 'profile', retryOf: extra.retryOf } } : {}),
  });
const retryOf = (parent, finishedAt) => ({ retryOf: parent, finishedAt: at(finishedAt) });
const status = (store, id) => store.get('job', id).status;

test('chains are shared: ancestors, descendants and siblings of a succeeded job are recovered', (t) => {
  const store = fixture(t);
  job(store, 'root');
  job(store, 'sibling-a', retryOf('root', 2));
  job(store, 'sibling-b', retryOf('root', 3));
  job(store, 'grandchild', retryOf('sibling-a', 4));
  job(store, 'unrelated');
  const done = job(store, 'done', { status: 'succeeded', ...retryOf('sibling-b', 5) });
  assert.equal(retryChains(store.overviews('job', 'a')).get('done').length, 5);
  assert.equal(recoverRetryChain(store, done, NOW), 4);
  for (const id of ['root', 'sibling-a', 'sibling-b', 'grandchild']) {
    assert.equal(status(store, id), 'recovered');
    assert.equal(store.get('job', id).recoveredBy, 'done');
    assert.equal(store.get('job', id).recoveredAt, new Date(NOW).toISOString());
  }
  assert.equal(status(store, 'unrelated'), 'failed');
  assert.equal(status(store, 'done'), 'succeeded');
  assert.equal(recoverRetryChain(store, done, NOW), 0);
});

test('a descendant of the succeeded job and interrupted attempts are recovered; other kinds are not', (t) => {
  const store = fixture(t);
  const root = job(store, 'root', { status: 'succeeded' });
  job(store, 'child', { status: 'interrupted', ...retryOf('root', 2) });
  job(store, 'other-kind', { kind: 'assign', ...retryOf('root', 2) });
  recoverRetryChain(store, root, NOW);
  assert.equal(status(store, 'child'), 'recovered');
  assert.equal(status(store, 'other-kind'), 'failed');
});

test('publish attempts are only recovered when the upload never started', (t) => {
  const store = fixture(t);
  job(store, 'uncertain', { kind: 'publish', uploadAttempted: true });
  job(store, 'not-started', {
    kind: 'publish',
    uploadAttempted: false,
    ...retryOf('uncertain', 2),
  });
  const done = job(store, 'done', {
    kind: 'publish',
    status: 'succeeded',
    ...retryOf('not-started', 3),
  });
  recoverRetryChain(store, done, NOW);
  assert.equal(status(store, 'uncertain'), 'failed');
  assert.equal(status(store, 'not-started'), 'recovered');
});

test('a plain source check does not recover a failed build-intent check', (t) => {
  const store = fixture(t);
  job(store, 'intent', { kind: 'discover', payload: { recipeId: 'profile', forceBuild: true } });
  const plain = job(store, 'plain', {
    kind: 'discover',
    status: 'succeeded',
    ...retryOf('intent', 2),
  });
  recoverRetryChain(store, plain, NOW);
  assert.equal(status(store, 'intent'), 'failed');
});

test('the tick heals stored data, is idempotent, writes nothing when unchanged and respects locks and throttle', (t) => {
  const store = fixture(t);
  job(store, 'root');
  job(store, 'late-failure', retryOf('root', 20));
  job(store, 'sibling', retryOf('root', 3));
  job(store, 'done', { status: 'succeeded', ...retryOf('root', 10) });
  job(store, 'lonely');
  let clock = NOW,
    locked = true;
  const state = {},
    run = () => healRetryChains(store, { now: () => clock, state, locked: () => locked });
  const revision = store.revision;
  assert.deepEqual(run(), { recovered: 0 }, 'locked: nothing happens');
  assert.equal(store.revision, revision);
  locked = false;
  assert.deepEqual(run(), { recovered: 2 });
  assert.equal(status(store, 'root'), 'recovered');
  assert.equal(store.get('job', 'root').recoveredBy, 'done');
  assert.equal(status(store, 'sibling'), 'recovered');
  assert.equal(status(store, 'late-failure'), 'failed', 'a failure after the success stays open');
  assert.equal(status(store, 'lonely'), 'failed');
  const written = store.revision;
  clock += 60000;
  assert.deepEqual(run(), { recovered: 0 }, 'throttled');
  clock += 6 * 60000;
  assert.deepEqual(run(), { recovered: 0 }, 'idempotent');
  assert.equal(store.revision, written, 'no write when nothing changes');
});

test('removed application: failed jobs stop needing attention in the shared rule, history stays, customers are scoped', (t) => {
  const store = fixture(t);
  store.put('recipe', { id: 'profile', tenantId: 'a', name: 'Profile' });
  store.put('removedRecipe', { id: 'gone', tenantId: 'a', name: 'Gone' });
  job(store, 'kept');
  job(store, 'removed', { payload: { recipeId: 'gone' } });
  job(store, 'removed-interrupted', { status: 'interrupted', payload: { recipeId: 'gone' } });
  job(store, 'platform', { kind: 'retire', payload: {} });
  job(store, 'foreign', { tenantId: 'b' });
  const rows = store.overviews('job'),
    resolutions = jobAttentionResolutions(rows, store);
  const needs = Object.fromEntries(rows.map((j) => [j.id, jobNeedsAttention(j, resolutions)]));
  assert.deepEqual(needs, {
    kept: true,
    removed: false,
    'removed-interrupted': false,
    platform: true,
    // The removal record belongs to customer a, so customer b's job is unaffected.
    foreign: true,
  });
  assert.deepEqual(resolutions.get('removed'), { reason: 'applicationRemoved' });
  assert.equal(jobAttentionResolutions(rows).size, 0, 'derived only with a store');
  const record = store.get('job', 'removed');
  assert.equal(record.status, 'failed');
  assert.equal(record.dismissedAt, undefined);
});

test('absence of a recipe alone is not removal: external Intune apps and unknown ids keep needing attention', (t) => {
  const store = fixture(t);
  job(store, 'external', { kind: 'assign', payload: { recipeId: 'intune:1111-2222' } });
  job(store, 'external-interrupted', {
    kind: 'assign',
    status: 'interrupted',
    payload: { recipeId: 'intune:1111-2222' },
  });
  job(store, 'absent', { payload: { recipeId: 'never-existed' } });
  const rows = store.overviews('job'),
    resolutions = jobAttentionResolutions(rows, store);
  assert.equal(resolutions.size, 0);
  for (const row of rows) assert.equal(jobNeedsAttention(row, resolutions), true, row.id);
});

test('a recreated recipe makes the jobs of its earlier removal count again; another customer is unaffected', (t) => {
  const store = fixture(t);
  store.put('removedRecipe', { id: 'gone', tenantId: 'a', name: 'Gone' });
  job(store, 'old', { payload: { recipeId: 'gone' } });
  const resolved = () => jobAttentionResolutions(store.overviews('job'), store).has('old');
  assert.equal(resolved(), true);
  // The removal record stays when an application is restored or transferred to the same id.
  store.put('recipe', { id: 'gone', tenantId: 'a', name: 'Gone' });
  assert.equal(resolved(), false, 'the application exists again, so its failure counts again');
  store.remove('recipe', 'gone');
  assert.equal(resolved(), true);
});

test('orphaned source issues need removal evidence, are swept per customer, throttled, locked and silent when unchanged', (t) => {
  const store = fixture(t);
  store.put('recipe', { id: 'profile', tenantId: 'a', name: 'Profile' });
  store.put('removedRecipe', { id: 'gone', tenantId: 'a', name: 'Gone' });
  store.put('removedRecipe', { id: 'old', tenantId: 'b', name: 'Old' });
  for (const [tenantId, recipeId] of [
    ['a', 'profile'],
    ['a', 'gone'],
    ['b', 'old'],
    // No recipe and no removal record: an id form that never has a recipe stays.
    ['a', 'intune:1111'],
    // The removal record of this id belongs to customer a only.
    ['b', 'gone'],
  ])
    store.put('sourceIssue', { id: `${tenantId}:${recipeId}`, tenantId, recipeId });
  let clock = NOW,
    locked = true;
  const state = {},
    run = () =>
      removeOrphanedSourceIssues(store, { now: () => clock, state, locked: () => locked });
  assert.deepEqual(run(), { removed: 0 });
  locked = false;
  assert.deepEqual(run(), { removed: 2 });
  assert.deepEqual(
    store
      .all('sourceIssue')
      .map((i) => i.id)
      .sort(),
    ['a:intune:1111', 'a:profile', 'b:gone'],
  );
  const revision = store.revision;
  clock += 6 * 60000;
  assert.deepEqual(run(), { removed: 0 });
  assert.equal(store.revision, revision);
});

test('removing an application removes its source issue; every view agrees and Details keep the job', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const dir = tempDir('failed-job-cleanup-api-'),
    c = createApplication({ dataDir: dir, password: 'Fixture password 2026' }),
    store = c.store;
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const r = await fetch('http://127.0.0.1:' + server.address().port + '/api' + path, {
      method,
      headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = await api('/login', 'POST', {
    username: 'admin',
    password: 'Fixture password 2026',
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = login.data.csrf;
  const tenant = store.get('tenant', 'local'),
    recipe = store.all('recipe', 'local')[0];
  store.put('sourceIssue', {
    id: 'local:' + recipe.id,
    tenantId: 'local',
    recipeId: recipe.id,
    class: 'transient',
    firstSeenAt: at(-60),
  });
  store.put('job', {
    id: 'failed-build',
    tenantId: 'local',
    kind: 'build',
    status: 'failed',
    error: 'Original failure',
    payload: { recipeId: recipe.id },
    createdAt: at(-30),
    finishedAt: at(-29),
  });
  const failedCount = async () => ({
    msp: (await api('/msp')).data.counts.failed,
    state: (await api('/tenants/local/state')).data.job.filter((j) => j.needsAttention).length,
    activity: (await api('/tenants/local/jobs/activity')).data.jobs.filter((j) => j.needsAttention)
      .length,
    home: (await api('/tenants/local/attention')).data.items.filter((i) => i.recipeId === recipe.id)
      .length,
  });
  const before = await failedCount();
  assert.deepEqual([before.msp, before.state, before.activity], [1, 1, 1]);
  assert.ok(before.home > 0);
  const preview = profileRemovalPreview(store, tenant, recipe.id);
  removeProfile(store, tenant, recipe.id, { revision: preview.revision }, 'admin');
  assert.equal(store.get('sourceIssue', 'local:' + recipe.id), null);
  assert.deepEqual(await failedCount(), { msp: 0, state: 0, activity: 0, home: 0 });
  const details = await api('/tenants/local/jobs/failed-build');
  assert.equal(details.status, 200);
  assert.equal(details.data.status, 'failed');
  assert.equal(details.data.error, 'Original failure');
  assert.equal(details.data.needsAttention, false);
  assert.deepEqual(details.data.resolution, { reason: 'applicationRemoved' });
  const history = (await api('/tenants/local/state')).data.job.find((j) => j.id === 'failed-build');
  assert.equal(history.status, 'failed');
  assert.equal(history.dismissedAt, undefined);
});

test('interrupted jobs without a finish time heal only with a safe ordering fact', (t) => {
  const store = fixture(t),
    open = (id, extra = {}) =>
      job(store, id, { status: 'interrupted', createdAt: at(0), ...extra, finishedAt: undefined });
  const run = () =>
    healRetryChains(store, { now: () => NOW + 60 * 60000, state: {}, locked: false });
  // Fact 1: the success is a retry descendant of the interrupted job.
  open('descended');
  job(store, 'descended-retry', { status: 'succeeded', ...retryOf('descended', 5) });
  // Fact 2: the success was created after the interrupted job's latest known timestamp.
  open('before', { ...retryOf('parent', 3), updatedAt: at(2) });
  job(store, 'newer-success', { status: 'succeeded', createdAt: at(10), ...retryOf('parent', 12) });
  // Must stay open: a success created before the interrupted job's timestamps, not its descendant.
  open('late', { ...retryOf('stale-parent', 0), createdAt: at(20), updatedAt: at(21) });
  job(store, 'early-success', {
    status: 'succeeded',
    createdAt: at(1),
    ...retryOf('stale-parent', 2),
  });
  assert.equal(run().recovered, 2);
  assert.equal(status(store, 'descended'), 'recovered');
  assert.equal(store.get('job', 'descended').recoveredBy, 'descended-retry');
  assert.equal(status(store, 'before'), 'recovered');
  assert.equal(status(store, 'late'), 'interrupted');
});

test('the tick runs the sweeps, skips them while storage or platform updates are locked and throttles them', async (t) => {
  const store = fixture(t),
    dir = tempDir('failed-job-cleanup-tick-'),
    worker = new Worker(store, {}, dir, dir, async () => ({}), { now: () => Date.now() });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  worker.storage = { locked: true, mutations: 0, automatic: async () => {} };
  const seed = (suffix) => {
    job(store, 'failed-' + suffix, { createdAt: at(0), finishedAt: at(1) });
    job(store, 'success-' + suffix, { status: 'succeeded', ...retryOf('failed-' + suffix, 2) });
    store.put('removedRecipe', { id: 'gone-' + suffix, tenantId: 'a', name: 'Gone' });
    store.put('sourceIssue', { id: 'a:gone-' + suffix, tenantId: 'a', recipeId: 'gone-' + suffix });
  };
  seed('one');
  await worker.tick();
  assert.equal(status(store, 'failed-one'), 'failed', 'storage locked');
  worker.storage.locked = false;
  worker.platformUpdates = { locked: true };
  await worker.tick();
  assert.equal(status(store, 'failed-one'), 'failed', 'platform updates locked');
  assert.ok(store.get('sourceIssue', 'a:gone-one'));
  worker.platformUpdates.locked = false;
  await worker.tick();
  assert.equal(status(store, 'failed-one'), 'recovered');
  assert.equal(store.get('sourceIssue', 'a:gone-one'), null);
  seed('two');
  t.mock.timers.tick(60000);
  await worker.tick();
  assert.equal(status(store, 'failed-two'), 'failed', 'throttled within five minutes');
  assert.ok(store.get('sourceIssue', 'a:gone-two'));
  t.mock.timers.tick(6 * 60000);
  await worker.tick();
  assert.equal(status(store, 'failed-two'), 'recovered');
  assert.equal(store.get('sourceIssue', 'a:gone-two'), null);
});
