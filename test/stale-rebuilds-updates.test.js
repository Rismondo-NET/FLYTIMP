import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { UpdatePolicies } from '../server/update-policy.js';
import { scopedBuildKeyVersion } from '../server/reuse.js';
import { selectQueuedJob } from '../server/worker.js';
import { fixturePublicationScripts } from './fake-deployment-graph.js';
import { staleFixture } from './stale-rebuilds-fixture.js';

// The update path does not see a rebuild: an update always gets its own job.

const hour = 3600000;
/** Checks run every hour, so one can run while a build waits for its retry. */
async function hourly(t) {
  const f = await staleFixture(t);
  const settings = { ...f.tenant.settings, catalogIntervalHours: 1 };
  f.store.put('tenant', { ...f.tenant, settings });
  await f.compare();
  let blocked = true;
  f.busy(({ release }) => blocked && release.version === f.release.version);
  await f.check(hour);
  await f.run('build');
  const [job] = f.builds();
  assert.deepEqual([job.status, job.retry.state], ['queued', 'waiting']);
  assert.equal(job.payload.staleRebuild, true);
  return { ...f, job, unblock: () => (blocked = false) };
}

test('a newer version is built while the rebuild of the older one waits', async (t) => {
  const f = await hourly(t);
  const inner = f.worker.runner;
  f.worker.runner = async (root, action, input) =>
    action === 'Discover' ? { ...f.found, version: '2.0.0' } : inner(root, action, input);
  const [check] = await f.check(hour);
  assert.equal(check.status, 'succeeded', check.error);
  const states = () =>
    f.builds().map(({ status, payload }) => [payload.release.version, !!payload.automatic, status]);
  assert.deepEqual(states(), [
    [f.release.version, false, 'queued'],
    ['2.0.0', true, 'queued'],
  ]);
  // The old rebuild may finish; it uploads nothing.
  f.unblock();
  f.wait(2 * hour);
  await f.run('build');
  assert.deepEqual(
    states().map((state) => state[2]),
    ['succeeded', 'succeeded'],
  );
  assert.ok(f.uploads().length);
  const newer = f.builds()[1];
  for (const { payload } of f.uploads()) assert.equal(payload.buildId, newer.result.buildId);
});

test('an update that only checks for builds also gets the newer version', async (t) => {
  const f = await hourly(t);
  f.keepUpToDate({ autoPublish: false, lastCheckedAt: new Date(f.now()).toISOString() });
  await f.check(hour);
  assert.equal(f.builds().length, 1, 'the same version is already being built');
  assert.equal(f.builds()[0].payload.staleRebuild, true);
  const inner = f.worker.runner;
  f.worker.runner = async (root, action, input) =>
    action === 'Discover' ? { ...f.found, version: '2.0.0' } : inner(root, action, input);
  await f.check(hour);
  assert.deepEqual(
    f.builds().map((job) => job.payload.release.version),
    [f.release.version, '2.0.0'],
  );
});

const digest = (letter) => letter.repeat(64);
const busy = (hours) =>
  Object.assign(Error('Installer HTTP 429'), {
    code: 'UPSTREAM_HTTP',
    httpStatus: 429,
    retryAfterMs: hours * hour,
    host: 'packages.example.org',
  });

/** Checks run every hour, the queue does what it says, and the test tenant receives the uploads.
 * `building` runs at each start of the packaging tool. */
async function delivery(t, staleRebuilds = 'automatic', building = async (_number) => {}) {
  const f = await staleFixture(t),
    { store, worker, tenant, recipe } = f;
  f.save(tenant, { staleRebuilds });
  const settings = { ...tenant.settings, catalogIntervalHours: 1 };
  store.put('tenant', { ...store.get('tenant', tenant.id), settings });
  const source = { ...f.found, sha256: digest('A') },
    packaged = [],
    published = [];
  store.put('build', {
    ...f.old,
    release: { ...f.release, sha256: source.sha256 },
    installerSha256: source.sha256,
  });
  worker.readiness.claimOverride = /** @type {any} */ (() => ({ enabled: false }));
  worker.verifyOptions = { sleep: async () => {}, random: () => 0 };
  worker.random = () => 0;
  f.graph.list = async () => [...f.graph.appsByTenant.values()];
  let starts = 0;
  const runner = async (root, action, input) => {
    if (action === 'Discover') return { ...source };
    if (action === 'Build') {
      await building(++starts);
      const result = await f.runner(root, action, input),
        { version } = input.release,
        // The measured hash; a source does not have to publish one.
        sha256 = input.release.sha256 || digest('A');
      packaged.push(version + ' ' + sha256[0]);
      return {
        ...result,
        installerSha256: sha256,
        installerBytes: 100,
        installerFacts: { modules: [], type: 'msi' },
      };
    }
    const { build, updatesOnly } = input,
      app = f.graph.add(tenant.id, randomUUID(), build.recipe.name);
    published.push([build.release.version, build.installerSha256[0], updatesOnly]);
    Object.assign(app, fixturePublicationScripts(build, updatesOnly).rules, {
      committedContentVersion: '1',
      displayVersion: build.release.version,
    });
    return { appId: app.id };
  };
  worker.runner = /** @type {any} */ (runner);
  const policies = new UpdatePolicies(store, { worker }),
    revision = () => ({
      expectedUpdatedAt: policies.subscription(tenant.id, recipe.id).updatedAt,
    });
  /** Everything that is due now. */
  const drain = async () => {
    for (let index = 0; index < 20; index++) {
      const job = selectQueuedJob(store.all('job'), f.now(), undefined, worker.lastJobStarts);
      if (!job) return;
      await worker.run(job);
    }
    assert.fail('The queue does not get empty.');
  };
  await f.compare();
  return {
    ...f,
    source,
    packaged,
    published,
    drain,
    pause: (paused) => policies.pause(tenant, recipe.id, { paused, ...revision() }, 'operator'),
    mode: (mode) =>
      policies.save(tenant, recipe.id, { mode, uploadAs: 'install', ...revision() }, 'operator'),
    pass: async (hours = 1) => {
      f.wait(hours * hour);
      worker.schedule();
      await drain();
    },
    states: () =>
      f
        .builds()
        .map(({ status, payload }) => [
          payload.staleRebuild ? 'rebuild' : payload.automatic ? 'update' : 'person',
          status,
        ]),
  };
}

for (const [name, { stop, end = stop, packages = 1 }] of Object.entries({
  waits: { stop: 'busy', end: 'succeeded' },
  'waits for a paused download host': { stop: 'hold', end: 'succeeded' },
  'goes on after a restart in its second attempt': { stop: 'again', end: 'succeeded', packages: 2 },
  runs: { stop: 'check', end: 'succeeded' },
  'is retried': { stop: 'check and reset', end: 'succeeded' },
  failed: { stop: 'failed' },
  'failed for a lasting reason': { stop: 'MSI_SCOPE_MISMATCH', end: 'failed' },
  'was cancelled': { stop: 'cancelled' },
  // Only a package that was saved can be used again.
  'was interrupted while it was packaged': { stop: 'building', end: 'interrupted', packages: 2 },
  'was interrupted after its package was saved': { stop: 'inspecting', end: 'interrupted' },
}))
  test(`the update gets its own job and uploads the missing line once when the rebuild ${name}`, async (t) => {
    const waiting = ['busy', 'hold', 'again'].includes(stop);
    const f = await delivery(t, 'automatic', async (number) => {
      if (number === 2 && stop === 'again') f.worker.recover();
      if (number > 1) return;
      if (waiting) throw busy(3);
      if (stop === 'failed') throw Error('The installer returned 1603.');
      if (stop === 'MSI_SCOPE_MISMATCH') throw Object.assign(Error('Scope'), { code: stop });
      if (stop === 'building') f.worker.recover();
      if (!stop.startsWith('check')) return;
      await f.mode('upload');
      await f.run('discover');
      assert.deepEqual(f.states(), [
        ['rebuild', 'running'],
        ['update', 'queued'],
      ]);
      if (stop !== 'check') throw Object.assign(Error('socket reset'), { code: 'ECONNRESET' });
    });
    const gate = f.worker.installerVersionGate,
      inspect = gate.check.bind(gate);
    gate.check = async (...args) => {
      const result = await inspect(...args);
      if (stop === 'inspecting' && f.builds().length === 1) f.worker.recover();
      return result;
    };
    await f.check(hour);
    const [rebuild] = f.builds();
    if (stop === 'cancelled') f.store.put('job', { ...rebuild, status: stop });
    await f.run('build');
    if (stop === 'again') {
      f.wait(3 * hour);
      await f.run('build');
    }
    if (stop === 'hold') {
      const job = f.builds()[0],
        retryAfterUntil = new Date(f.now() + 5 * hour).toISOString();
      f.wait(3 * hour);
      f.store.put('job', { ...job, retry: { ...job.retry, retryAfterUntil } });
      await f.run('build');
      assert.equal(f.builds()[0].waitReason, 'source-hold');
    }
    if (!stop.startsWith('check')) {
      assert.deepEqual(f.states(), [['rebuild', waiting ? 'queued' : end]]);
      assert.equal(!!f.store.get('build', rebuild.id), stop === 'inspecting');
      f.wait(60000);
      await f.mode('upload');
    }
    await f.drain();
    for (let index = 0; index < 6; index++) await f.pass();
    assert.deepEqual(f.published, [[f.release.version, 'A', false]]);
    assert.deepEqual(f.states(), [
      ['rebuild', end],
      ['update', 'succeeded'],
    ]);
    assert.equal(f.uploads().length, 1);
    assert.equal(f.packaged.length, packages, 'the second job uses the package of the first');
  });

const revised = { sha256: digest('B'), uri: 'https://alternate.example/revised.msi' };
/** What reaches Intune must not depend on the rebuild, which waits for its download from the start. */
for (const [name, [steps, expected]] of Object.entries({
  'the installer was replaced while updates were paused': [
    async (f) => {
      await f.mode('upload');
      await f.run('discover');
      f.pause(true);
      await f.drain();
      Object.assign(f.source, revised);
      f.wait(hour);
      f.pause(false);
    },
    [['1.2.3', 'B', false]],
  ],
  'the installer was replaced while updates were off': [
    async (f) => {
      await f.mode('upload');
      await f.run('discover');
      await f.mode('off');
      await f.drain();
      Object.assign(f.source, revised);
      f.wait(hour);
      await f.mode('upload');
    },
    [['1.2.3', 'B', false]],
  ],
  'the next check finds a newer version': [
    async (f) => {
      await f.mode('upload');
      await f.drain();
      Object.assign(f.source, revised, { version: '2.0.0' });
    },
    [
      ['1.2.3', 'A', false],
      ['2.0.0', 'B', false],
    ],
  ],
}))
  test(`uploads are the same with and without a waiting rebuild: ${name}`, async (t) => {
    for (const setting of ['manual', 'automatic']) {
      const f = await delivery(t, setting, async (number) => {
        if (setting === 'automatic' && number === 1) throw busy(3);
      });
      await f.pass();
      assert.deepEqual(f.states(), setting === 'manual' ? [] : [['rebuild', 'queued']]);
      f.wait(60000);
      await steps(f);
      await f.drain();
      for (let index = 0; index < 8; index++) await f.pass();
      assert.deepEqual(f.published, expected, setting);
    }
  });

for (const [name, change] of Object.entries({
  paused: (f) => f.pause(true),
  'switched off': (f) => f.mode('off'),
  'only built': (f) => f.mode('build'),
}))
  test(`nothing is uploaded when updates are ${name} while the check looks for the missing line`, async (t) => {
    const f = await delivery(t, 'automatic', async (number) => {
      if (number === 1) throw busy(3);
    });
    await f.pass();
    f.wait(60000);
    await f.mode('upload');
    const targets = f.worker.automaticTargets.bind(f.worker);
    f.worker.automaticTargets = async (...args) => {
      f.worker.automaticTargets = targets;
      const found = await targets(...args);
      await change(f);
      return found;
    };
    await f.drain();
    for (let index = 0; index < 5; index++) await f.pass();
    assert.equal(f.states()[0][1], 'succeeded');
    assert.deepEqual(f.published, []);
  });

test('updates that are only built get a replaced installer while the rebuild waits', async (t) => {
  const f = await delivery(t, 'automatic', async (number) => {
    if (number === 1) throw busy(3);
  });
  // Without this the published package alone stops a second build.
  const old = f.store.get('build', f.old.id);
  f.store.put('build', { ...old, buildKeyVersion: scopedBuildKeyVersion, buildKey: 'earlier' });
  await f.compare();
  await f.pass();
  assert.deepEqual(f.states(), [['rebuild', 'queued']]);
  f.wait(60000);
  await f.mode('build');
  await f.pass();
  assert.deepEqual(f.states(), [['rebuild', 'queued']], 'the same package is not queued twice');
  Object.assign(f.source, revised);
  await f.pass();
  assert.deepEqual(f.states()[1], ['update', 'succeeded']);
  assert.deepEqual(f.packaged, ['1.2.3 B']);
  assert.deepEqual(f.published, []);
});

test('no other request joins a rebuild; a rebuild joins every open build of its package', async (t) => {
  const f = await staleFixture(t);
  await f.check();
  const [rebuild] = f.builds();
  const { requestKey, buildKey, staleRebuild, ...request } = rebuild.payload;
  const enqueue = (patch, origin) =>
    f.worker.enqueue('build', f.tenant.id, { ...request, ...patch }, origin);
  assert.equal(enqueue({ staleRebuild }, 'automatic').id, rebuild.id);
  const update = enqueue({ automatic: true }, 'automatic'),
    guided = enqueue({ guidedId: 'flow' }, 'operator'),
    repair = enqueue({ forceBuild: true }, 'automatic');
  assert.equal(new Set([rebuild, update, guided, repair].map((job) => job.id)).size, 4);
  assert.equal(enqueue({}, 'operator').id, update.id, 'ordinary requests share a job as before');
  assert.deepEqual(f.store.get('job', rebuild.id), rebuild);
  f.store.put('job', { ...rebuild, status: 'cancelled' });
  assert.equal(enqueue({ staleRebuild }, 'automatic').id, update.id);
});

for (const [mode, before] of [
  ['automatic', 'a published hash'],
  ['manual', 'a published hash'],
  ['automatic', 'no hash'],
  ['manual', 'no hash'],
])
  test(`an installer that was replaced during a pause is the one that is uploaded (${mode}, ${before} before)`, async (t) => {
    const f = await delivery(t, mode);
    if (before === 'no hash') f.source.sha256 = undefined;
    await f.pass();
    await f.mode('upload');
    f.wait(hour);
    f.worker.schedule();
    await f.run('discover');
    f.pause(true);
    await f.drain();
    // The version stays 1.2.3; the vendor publishes another file for it.
    f.source.sha256 = digest('B');
    await f.pass();
    assert.deepEqual(f.published, []);
    f.pause(false);
    for (let pass = 0; pass < 3; pass++) await f.pass();
    assert.deepEqual(f.published, [[f.release.version, 'B', false]]);
  });
