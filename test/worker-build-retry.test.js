import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync, writeFileSync, rmdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Attention, jobNeedsAttention } from '../server/attention.js';
import { defaults, recipeSchema } from '../server/domain.js';
import { tempDir } from './temp.js';
import { SourceStorage } from '../server/source-storage.js';
import { GuidedDeployment } from '../server/guided-deployment.js';
import { classifySourceFailure } from '../server/source-failures.js';
import { performancePng } from './perf-fixture.js';
import { Graph } from '../server/graph.js';

const seed = JSON.parse(readFileSync(new URL('../catalog/recipes.json', import.meta.url)))[0];
const start = Date.parse('2026-10-23T12:00:00Z');
const network = () =>
  Object.assign(
    Error('Client network socket disconnected before secure TLS connection was established'),
    {
      code: 'ECONNRESET',
      host: 'downloads.example',
    },
  );

function fixture(t, failures = [network()]) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  let time = start;
  const now = () => time;
  const dir = tempDir('build-retry-');
  let store = new Store(join(dir, 'store.db'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    directoryId: 'fixture-directory',
    settings: defaults,
  });
  const recipe = store.put('recipe', {
    ...recipeSchema.parse(seed),
    id: 'profile',
    tenantId: tenant.id,
  });
  const payload = {
    recipeId: recipe.id,
    recipe,
    release: {
      version: '2.0',
      type: 'msi',
      architecture: recipe.architecture,
      uri: 'https://downloads.example/setup.msi',
    },
    settings: defaults,
  };
  const calls = [];
  const uploads = [];
  const runner = async (_root, action, input) => {
    if (action === 'Publish') {
      uploads.push(input);
      return { appId: 'fixture-app' };
    }
    assert.equal(action, 'Build');
    calls.push(structuredClone(input));
    const error = failures.shift();
    if (error) throw error;
    return {};
  };
  const makeWorker = () =>
    new Worker(store, {}, resolve('.'), dir, runner, {
      now,
      random: () => 0,
      installerVersionInspector: async (_root, build) => ({
        declared: build.release.version,
        embedded: {},
        fileName: 'setup.msi',
        verdict: 'unavailable',
        checkedAt: new Date(now()).toISOString(),
      }),
    });
  let worker = makeWorker();
  return {
    get store() {
      return store;
    },
    get worker() {
      return worker;
    },
    tenant,
    dir,
    recipe,
    payload,
    calls,
    uploads,
    now,
    enqueue: (extra = {}) =>
      store.get('job', worker.enqueue('build', tenant.id, { ...payload, ...extra }, 'operator').id),
    advance(ms) {
      time += ms;
      t.mock.timers.tick(ms);
    },
    async due(id) {
      const job = store.get('job', id);
      this.advance(Math.max(0, Date.parse(job.notBefore) - now()));
      await worker.tick();
      return store.get('job', id);
    },
    restart() {
      store.close();
      store = new Store(join(dir, 'store.db'), { now });
      worker = makeWorker();
      worker.recover();
    },
  };
}

test('structured ECONNRESET retries minutes later as the same build intent and recovers without attention', async (t) => {
  const f = fixture(t),
    job = f.enqueue();
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.retry.state, 'waiting');
  assert.equal(waiting.retry.attempts, 1);
  assert.equal(Date.parse(waiting.notBefore) - f.now(), 5 * 60000);
  assert.equal(Date.parse(waiting.retry.deadline) - start, 6 * 3600000);
  assert.equal(waiting.retry.lastError, network().message);
  assert.match(waiting.message, /Retrying in 5 minutes after a network interruption/);
  assert.equal(jobNeedsAttention(waiting), false);
  assert.equal(
    new Attention(f.store, { now: f.now }).forTenant('customer').filter((i) => i.kind === 'job')
      .length,
    0,
  );
  assert.deepEqual(waiting.payload, job.payload);
  assert.equal(f.enqueue().id, job.id);
  f.advance(4 * 60000);
  await f.worker.tick();
  assert.equal(f.calls.length, 1);
  const passed = await f.due(job.id);
  assert.equal(passed.status, 'succeeded', passed.error);
  assert.equal(passed.retry.state, 'recovered');
  assert.equal(passed.error, undefined);
  assert.equal(passed.notBefore, undefined);
  assert.deepEqual(passed.payload, job.payload);
  const { outputRoot: firstOutput, ...firstIntent } = f.calls[0];
  const { outputRoot: retryOutput, ...retryIntent } = f.calls[1];
  assert.deepEqual(firstIntent, retryIntent);
  assert.equal(firstOutput, join(f.dir, 'artifacts', job.id));
  assert.equal(retryOutput, join(firstOutput, 'retry-1'));
  assert.equal(f.store.all('build').length, 1);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'build').length, 1);
  assert.equal(
    new Attention(f.store, { now: f.now }).forTenant('customer').filter((i) => i.kind === 'job')
      .length,
    0,
  );
});

test('a build retry after restart retains its exact historical image snapshots', async (t) => {
  const f = fixture(t);
  const historical = performancePng(2048, 51);
  const current = performancePng(2048, 52);
  const job = f.enqueue({ settings: { ...defaults, psadtBranding: { logoBase64: historical } } });
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'queued');
  f.store.put('tenant', {
    ...f.tenant,
    settings: { ...defaults, psadtBranding: { logoBase64: current } },
  });
  f.restart();
  const passed = await f.due(job.id);
  assert.equal(passed.status, 'succeeded', passed.error);
  assert.equal(f.calls.length, 2);
  for (const input of f.calls) assert.equal(input.settings.psadtBranding.logoBase64, historical);
  assert.equal(f.store.get('build', job.id).settings.psadtBranding.logoBase64, historical);
  assert.equal(f.store.get('tenant', f.tenant.id).settings.psadtBranding.logoBase64, current);
});

test('three build retry slots exhaust into a final attention item without renewing the deadline', async (t) => {
  const f = fixture(t, Array.from({ length: 4 }, network)),
    job = f.enqueue();
  await f.worker.run(job);
  for (const delay of [5, 15, 45]) {
    const waiting = f.store.get('job', job.id);
    assert.equal(Date.parse(waiting.notBefore) - f.now(), delay * 60000);
    assert.equal(Date.parse(waiting.retry.deadline), start + 6 * 3600000);
    assert.equal(jobNeedsAttention(waiting), false);
    await f.due(job.id);
  }
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(failed.retry.attempts, 4);
  assert.equal(jobNeedsAttention(failed), true);
  assert.equal(f.calls.length, 4);
});

for (const recovery of ['failure', 'restart'])
  for (const remaining of [2 * 60000, 15 * 60000])
    test(`${recovery} with ${remaining / 60000} minutes left exhausts immediately instead of promising an unusable slot`, async (t) => {
      const f = fixture(t, [network(), network()]),
        job = f.enqueue();
      await f.worker.run(job);
      const waiting = f.store.get('job', job.id);
      f.advance(6 * 3600000 - remaining);
      if (recovery === 'restart') {
        f.store.put('job', {
          ...waiting,
          status: 'running',
          startedAt: new Date(f.now()).toISOString(),
        });
        f.restart();
      } else await f.worker.tick();
      const failed = f.store.get('job', job.id);
      assert.equal(failed.status, recovery === 'restart' ? 'interrupted' : 'failed');
      assert.equal(failed.retry.state, 'exhausted');
      assert.equal(failed.retry.attempts, 2);
      assert.equal(failed.retry.deadline, waiting.retry.deadline);
      assert.equal(failed.finishedAt, new Date(f.now()).toISOString());
      assert.equal(failed.notBefore, undefined);
      assert.equal(failed.message, undefined, 'a final failure must not promise another attempt');
      assert.equal(jobNeedsAttention(failed), true);
      assert.equal(
        new Attention(f.store, { now: f.now })
          .forTenant('customer')
          .some((item) => item.kind === 'job' && item.id === `job:${job.id}`),
        true,
      );
      f.advance(remaining);
      await f.worker.tick();
      assert.equal(f.calls.length, recovery === 'restart' ? 1 : 2);
    });

for (const lateBy of [0, 1])
  test(`a retry scheduled one millisecond before the deadline ${lateBy ? 'cannot run at the deadline' : 'runs when due'}`, async (t) => {
    const f = fixture(t, [network(), network()]),
      job = f.enqueue();
    await f.worker.run(job);
    f.advance(6 * 3600000 - 15 * 60000 - 1);
    await f.worker.tick();
    const waiting = f.store.get('job', job.id);
    assert.equal(waiting.status, 'queued');
    assert.equal(waiting.retry.state, 'waiting');
    assert.equal(Date.parse(waiting.notBefore), start + 6 * 3600000 - 1);
    assert.equal(waiting.retry.slotAt, waiting.notBefore);
    assert.match(waiting.message, /Retrying in 15 minutes/);
    f.advance(15 * 60000 - 1);
    await f.worker.tick();
    assert.equal(f.calls.length, 2, 'the retry must not run early');
    f.advance(1 + lateBy);
    await f.worker.tick();
    const finished = f.store.get('job', job.id);
    assert.equal(finished.status, lateBy ? 'failed' : 'succeeded');
    assert.equal(finished.retry.state, lateBy ? 'exhausted' : 'recovered');
    assert.equal(f.calls.length, lateBy ? 2 : 3);
    assert.equal(finished.message, undefined);
  });

test('a host hold ending exactly at the build deadline exhausts without promising a held retry', async (t) => {
  const f = fixture(t),
    job = f.enqueue();
  await f.worker.run(job);
  f.worker.upstream.hold('downloads.example', 6 * 3600000);
  const failed = await f.due(job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(failed.notBefore, undefined);
  assert.equal(failed.message, undefined);
  assert.equal(jobNeedsAttention(failed), true);
  assert.equal(f.calls.length, 1);
});

for (const [name, facts] of [
  ['configuration', { code: 'SOURCE_CONFIGURATION' }],
  ['decision', { code: 'CUSTOM_DETECTION_REQUIRED' }],
  ['upstream-content', { code: 'MANIFEST_INVALID' }],
  ['installer-version mismatch', { code: 'INSTALLER_VERSION_MISMATCH' }],
  ['checksum mismatch', { code: 'CHECKSUM_MISMATCH' }],
  ['user context', { code: 'USER_CONTEXT_MSI_NOT_PER_USER' }],
  ['TLS trust', { code: 'CERT_HAS_EXPIRED' }],
  ['legacy message-only download', {}],
])
  test(`${name} build failure stays terminal and never guesses from network wording`, async (t) => {
    const f = fixture(t, [
        Object.assign(Error('HTTP 503 ECONNRESET TLS socket disconnected'), facts),
      ]),
      job = f.enqueue();
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'failed');
    assert.notEqual(failed.retry?.state, 'waiting');
    assert.equal(f.calls.length, 1);
    assert.equal(jobNeedsAttention(failed), true);
  });

test('waiting build retry survives store and worker restart with its original clock and intent', async (t) => {
  const f = fixture(t),
    job = f.enqueue();
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  f.advance(2 * 60000);
  f.restart();
  assert.deepEqual(f.store.get('job', job.id), waiting);
  assert.equal(f.enqueue().id, job.id);
  const passed = await f.due(job.id);
  assert.equal(passed.status, 'succeeded', passed.error);
  assert.equal(passed.retry.firstFailedAt, waiting.retry.firstFailedAt);
  assert.equal(passed.retry.deadline, waiting.retry.deadline);
  assert.deepEqual(passed.payload, waiting.payload);
});

test('restart during a build retry charges the interrupted attempt once and resumes in the next slot', async (t) => {
  const f = fixture(t),
    job = f.enqueue();
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  f.advance(5 * 60000);
  f.store.put('job', { ...waiting, status: 'running', startedAt: new Date(f.now()).toISOString() });
  f.restart();
  const resumed = f.store.get('job', job.id);
  assert.equal(resumed.status, 'queued');
  assert.equal(resumed.retry.state, 'waiting');
  assert.equal(resumed.retry.attempts, 2);
  assert.equal(Date.parse(resumed.notBefore) - f.now(), 15 * 60000);
  assert.equal(resumed.retry.deadline, waiting.retry.deadline);
  assert.equal(resumed.retry.firstFailedAt, waiting.retry.firstFailedAt);
  assert.deepEqual(resumed.payload, waiting.payload);
  f.restart();
  assert.deepEqual(f.store.get('job', job.id), resumed, 'recovery must not charge the crash twice');
  await f.worker.tick();
  assert.equal(f.calls.length, 1, 'recovery must not immediately retry');
  const passed = await f.due(job.id);
  assert.equal(passed.status, 'succeeded', passed.error);
  assert.equal(passed.retry.state, 'recovered');
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].outputRoot, join(f.dir, 'artifacts', job.id, 'retry-2'));
  assert.equal(f.store.all('build').length, 1);
  assert.equal(jobNeedsAttention(passed), false);
});

test('restart during a retry preserves partial download staging and resumes with fresh staging', async (t) => {
  const f = fixture(t);
  f.payload.recipe = f.store.put('recipe', {
    ...f.recipe,
    source: 'winget',
    wingetId: `${seed.publisher}.${seed.evergreenName}`,
  });
  const parent = join(f.dir, 'private', 'installer-downloads');
  mkdirSync(parent, { recursive: true });
  const stage = () => {
    f.worker.installerDownloads.download = async (_tenant, _recipe, _release, stagingId) => {
      const root = join(parent, stagingId);
      mkdirSync(root); // The real Node downloader exclusively creates this directory.
      return { plan: { root }, evidence: {}, cleanup: async () => rmdirSync(root) };
    };
  };
  stage();
  const job = f.enqueue();
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  const partial = join(parent, job.id);
  mkdirSync(partial);
  writeFileSync(join(partial, '0.msi'), 'interrupted download evidence');
  f.advance(5 * 60000);
  f.store.put('job', { ...waiting, status: 'running', startedAt: new Date(f.now()).toISOString() });
  f.restart();
  stage();
  const passed = await f.due(job.id);
  assert.equal(passed.status, 'succeeded', passed.error);
  assert.equal(f.store.all('build').length, 1);
  assert.equal(f.calls.length, 2);
  assert.deepEqual(passed.payload, job.payload);
  assert.equal(readFileSync(join(partial, '0.msi'), 'utf8'), 'interrupted download evidence');
  assert.notEqual(f.calls[0].verifiedInstaller.root, f.calls[1].verifiedInstaller.root);
});

test('an automatic build interrupted during its first download resumes beside the old staging', async (t) => {
  const f = fixture(t, []);
  f.payload.recipe = f.store.put('recipe', {
    ...f.recipe,
    source: 'winget',
    wingetId: `${seed.publisher}.${seed.evergreenName}`,
  });
  const job = f.enqueue({ automatic: true });
  const parent = join(f.dir, 'private', 'installer-downloads');
  const partial = join(parent, job.id);
  mkdirSync(partial, { recursive: true });
  writeFileSync(join(partial, '0.msi'), 'interrupted');
  f.store.put('job', { ...job, status: 'running', startedAt: new Date(f.now()).toISOString() });
  f.restart();
  f.worker.installerDownloads.download = async (_tenant, _recipe, _release, stagingId) => {
    const root = join(parent, stagingId);
    mkdirSync(root); // The real downloader refuses a folder that exists.
    return { plan: { root }, evidence: {}, cleanup: async () => rmdirSync(root) };
  };
  assert.equal(f.store.get('job', job.id).status, 'queued');
  const passed = await f.due(job.id);
  assert.equal(passed.status, 'succeeded', passed.error);
  assert.equal(f.store.all('build').length, 1);
  // The next start removes what the finished job left behind.
  f.restart();
  assert.equal(existsSync(partial), false);
});

for (const limit of ['budget', 'deadline'])
  test(`restart during a build retry with exhausted ${limit} becomes visible attention`, async (t) => {
    const f = fixture(t, [network(), network(), network()]),
      job = f.enqueue();
    await f.worker.run(job);
    if (limit === 'budget') {
      await f.due(job.id);
      await f.due(job.id);
    } else f.advance(6 * 3600000);
    const waiting = f.store.get('job', job.id);
    f.store.put('job', {
      ...waiting,
      status: 'running',
      startedAt: new Date(f.now()).toISOString(),
    });
    f.restart();
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'interrupted');
    assert.equal(failed.retry.state, 'exhausted');
    assert.equal(failed.retry.attempts, waiting.retry.attempts + 1);
    assert.equal(failed.retry.deadline, waiting.retry.deadline);
    assert.equal(failed.notBefore, undefined);
    assert.equal(jobNeedsAttention(failed), true);
    assert.equal(
      new Attention(f.store, { now: f.now })
        .forTenant('customer')
        .some((i) => i.kind === 'job' && i.id === `job:${job.id}`),
      true,
    );
    await f.worker.tick();
    assert.equal(f.calls.length, limit === 'budget' ? 3 : 1);
  });

for (const status of ['failed', 'interrupted'])
  test(`${status} build with a stale waiting retry still needs attention`, () => {
    assert.equal(jobNeedsAttention({ kind: 'build', status, retry: { state: 'waiting' } }), true);
  });

test('build retry respects structured Retry-After and active host holds without spending an attempt', async (t) => {
  const f = fixture(t, [
      Object.assign(Error('Limited'), {
        code: 'UPSTREAM_HTTP',
        httpStatus: 429,
        retryAfterSeconds: 600,
        host: 'downloads.example',
      }),
    ]),
    job = f.enqueue();
  await f.worker.run(job);
  assert.match(f.store.get('job', job.id).message, /because the source asked us to wait/);
  assert.equal(Date.parse(f.store.get('job', job.id).notBefore), start + 10 * 60000);
  f.worker.upstream.hold('downloads.example', 20 * 60000);
  const held = await f.due(job.id);
  assert.equal(held.status, 'queued');
  assert.equal(held.retry.attempts, 1);
  assert.match(held.message, /because the source asked us to wait/);
  assert.equal(Date.parse(held.notBefore), start + 20 * 60000);
  assert.equal(f.calls.length, 1);
  assert.equal((await f.due(job.id)).status, 'succeeded');
});

for (const [facts, reason] of [
  [{ code: 'UPSTREAM_HTTP', httpStatus: 503 }, 'because the source is temporarily unavailable'],
  [{ code: 'UPSTREAM_CIRCUIT_OPEN' }, 'because the source is temporarily unavailable'],
  [{ code: 'UPSTREAM_HOLD', retryAfterMs: 60000 }, 'because the source asked us to wait'],
  [{ code: 'SERVICE_RESTARTED' }, 'after the service restarted'],
])
  test(`build retry explains ${facts.code} ${facts.httpStatus || ''} without claiming a network interruption`, async (t) => {
    const f = fixture(t, [Object.assign(Error('Source failure'), facts)]),
      job = f.enqueue();
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).message, `Retrying in 5 minutes ${reason}.`);
  });

test('a trustworthy HTTP Retry-After header sets the durable build retry lower bound', async (t) => {
  const f = fixture(t, [
      Object.assign(Error('Limited'), {
        code: 'UPSTREAM_HTTP',
        httpStatus: 429,
        host: 'downloads.example',
        headers: { 'retry-after': '600' },
      }),
    ]),
    job = f.enqueue();
  await f.worker.run(job);
  assert.equal(Date.parse(f.store.get('job', job.id).notBefore), start + 10 * 60000);
});

test('a seven-hour Retry-After is final without shortening the upstream no-request bound', async (t) => {
  const f = fixture(t, [
      Object.assign(Error('Limited'), {
        code: 'UPSTREAM_HTTP',
        httpStatus: 429,
        host: 'downloads.example',
        retryAfterMs: 7 * 3600000,
      }),
    ]),
    job = f.enqueue();
  await f.worker.run(job);
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(f.calls.length, 1);
});

test('host hold beyond the six-hour build deadline exhausts without another download', async (t) => {
  const f = fixture(t),
    job = f.enqueue();
  await f.worker.run(job);
  f.advance(5 * 60000);
  f.worker.upstream.hold('downloads.example', 6 * 3600000);
  await f.worker.tick();
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(failed.retry.attempts, 1);
  assert.equal(f.calls.length, 1);
});

test('an expired six-hour build retry window sends no further download', async (t) => {
  const f = fixture(t, [network(), network()]),
    job = f.enqueue();
  await f.worker.run(job);
  f.advance(7 * 3600000);
  await f.worker.tick();
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(f.calls.length, 1);
  assert.equal(failed.retry.attempts, 1);
});

test('restart after the retry deadline exhausts without sending another request', async (t) => {
  const f = fixture(t),
    job = f.enqueue();
  await f.worker.run(job);
  f.advance(7 * 3600000);
  f.restart();
  await f.worker.tick();
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(failed.retry.attempts, 1);
  assert.equal(f.calls.length, 1);
});

test('successful automatic build retry queues exactly one automatic publication', async (t) => {
  const f = fixture(t),
    tenant = f.store.put('tenant', { ...f.tenant, directoryId: 'fixture-directory' });
  f.store.put('subscription', {
    tenantId: tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    lastCheckedAt: new Date(f.now()).toISOString(),
  });
  f.worker.automaticTargets = async () => [{ updatesOnly: false }];
  f.store.put('release', {
    id: tenant.id + ':' + f.recipe.id,
    tenantId: tenant.id,
    recipeId: f.recipe.id,
    ...f.payload.release,
  });
  const job = f.enqueue({ automatic: true });
  await f.worker.run(job);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'publish').length, 0);
  assert.equal((await f.due(job.id)).status, 'succeeded');
  const publish = f.store.all('job').filter((j) => j.kind === 'publish');
  assert.equal(publish.length, 1);
  assert.equal(publish[0].payload.buildId, job.id);
  assert.equal(publish[0].payload.automatic, true);
  assert.equal(
    f.worker.queueAutomaticUploads(
      tenant,
      f.recipe,
      f.store.get('build', job.id),
      [{ updatesOnly: false }],
      'automatic',
    ).length,
    0,
  );
  f.worker.graph = {
    credentials: () => ({}),
    request: async () => ({
      id: 'fixture-app',
      '@odata.type': '#microsoft.graph.win32LobApp',
      installExperience: { runAsAccount: 'system' },
      publishingState: 'published',
      committedContentVersion: '1',
    }),
  };
  await f.worker.run(publish[0]);
  assert.equal(
    f.store.get('job', publish[0].id).status,
    'succeeded',
    f.store.get('job', publish[0].id).error,
  );
  assert.equal(f.store.all('publication').length, 1);
  assert.equal(f.uploads.length, 1);
  assert.equal(
    f.worker.queueAutomaticUploads(
      tenant,
      f.recipe,
      f.store.get('build', job.id),
      [{ updatesOnly: false }],
      'automatic',
    ).length,
    0,
  );
});

test('storage and recipe preflight failures never enter automatic transport retry', async (t) => {
  const f = fixture(t, []),
    job = f.enqueue();
  f.worker.storage = {
    beforeBuild: async () => {
      throw network();
    },
  };
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'failed');
  assert.notEqual(f.store.get('job', job.id).retry?.state, 'waiting');
  assert.equal(f.calls.length, 0);
});

for (const operation of ['check', 'reserve'])
  test(`real SourceStorage.${operation} failure in the build transport window stays terminal`, async (t) => {
    const f = fixture(t, []),
      storage = new SourceStorage(f.store, f.dir, () => ({ bavail: 0, bsize: 4096 })),
      job = f.enqueue();
    const message =
      'Insufficient free disk space: source staging must preserve the storage policy minimum of 20 GiB. Remove unused content in the console and retry.';
    let calls = 0;
    f.worker.runner = async () => {
      calls++;
      if (operation === 'check') storage.check();
      else storage.reserve(job.id, 1024);
    };
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.retry, undefined);
    assert.equal(failed.error, message);
    assert.equal(failed.message, undefined);
    assert.equal(jobNeedsAttention(failed), true);
    f.advance(6 * 3600000);
    await f.worker.tick();
    assert.equal(calls, 1);
    assert.equal(f.store.all('build').length, 0);
  });

test('a real local guided-deployment conflict closes an existing retry without inventing HTTP facts', async (t) => {
  const f = fixture(t),
    job = f.enqueue(),
    guided = new GuidedDeployment(f.store, f.worker),
    runner = f.worker.runner;
  let conflict;
  f.worker.runner = async (...args) => {
    if (f.calls.length) {
      try {
        guided.guard({ tenantId: f.tenant.id, recipeId: f.recipe.id, revision: 'outdated' });
      } catch (error) {
        conflict = error;
        throw error;
      }
    }
    return runner(...args);
  };
  await f.worker.run(job);
  const failed = await f.due(job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(failed.retry.code, 'REVIEW_STALE');
  assert.equal(failed.retry.class, 'unclassified');
  assert.equal(failed.notBefore, undefined);
  assert.equal(conflict.status, 409);
  assert.equal(classifySourceFailure(conflict).httpStatus, undefined);
  assert.match(failed.error, /^Application, branding, customer or automation settings changed/);
  assert.equal(jobNeedsAttention(failed), true);
  assert.equal(f.calls.length, 1);
});

test('a bare service status is not evidence of an upstream HTTP failure', async (t) => {
  const f = fixture(t, [Object.assign(Error('Local service error'), { status: 502 })]),
    job = f.enqueue();
  await f.worker.run(job);
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retry, undefined);
  assert.equal(failed.error, 'Local service error');
});

for (const status of [403, 429, 502])
  test(`Graph non-JSON ${status} cannot start a source retry or host hold`, async (t) => {
    const transport = new Graph('', '');
    transport.accessToken = async () => 'fixture-token';
    t.mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response('<html>gateway</html>', {
          status,
          headers: { 'retry-after': '0' },
        }),
    );
    let failure;
    try {
      await transport.request({}, '/deviceAppManagement/mobileApps/app');
    } catch (error) {
      failure = error;
    }
    assert.equal(failure.code, 'GRAPH_NON_JSON');
    const f = fixture(t, [failure]);
    const job = f.enqueue();
    t.mock.method(f.worker.upstream, 'hold', () =>
      assert.fail('Graph must not hold source downloads'),
    );
    await f.worker.run(job);
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.retry, undefined);
    assert.equal(failed.sourceHold, undefined);
    assert.equal(f.store.all('sourceIssue').length, 0);
  });

for (const facts of [
  { code: 'EAI_AGAIN' },
  { code: 'ETIMEDOUT' },
  { code: 'UND_ERR_SOCKET' },
  { httpStatus: 503 },
  { code: 'UPSTREAM_HTTP', httpStatus: 502, host: 'downloads.example' },
])
  test(`structured transport facts ${JSON.stringify(facts)} authorize one bounded build retry`, async (t) => {
    const f = fixture(t, [Object.assign(Error('Transport failed'), facts)]),
      job = f.enqueue();
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).retry?.state, 'waiting');
    assert.equal((await f.due(job.id)).status, 'succeeded');
  });

test('a second caller cannot run the same build concurrently', async (t) => {
  const f = fixture(t, []);
  let release;
  const gate = new Promise((resolveGate) => {
    release = resolveGate;
  });
  const runner = f.worker.runner;
  f.worker.runner = async (...args) => {
    await gate;
    return runner(...args);
  };
  const job = f.enqueue();
  const running = f.worker.run(job);
  try {
    await f.worker.run(job);
    assert.equal(f.enqueue().id, job.id);
  } finally {
    release();
  }
  await running;
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.all('build').length, 1);
});

test('run guards separate durable jobs with the same build key without enqueue deduplication', async (t) => {
  const f = fixture(t, []),
    first = f.enqueue(),
    second = f.store.put('job', { ...first, id: 'overlapping-build' });
  assert.notEqual(first.id, second.id);
  assert.equal(first.payload.buildKey, second.payload.buildKey);
  let release;
  const gate = new Promise((resolveGate) => {
    release = resolveGate;
  });
  const runner = f.worker.runner;
  f.worker.runner = async (...args) => {
    await gate;
    return runner(...args);
  };
  const firstRun = f.worker.run(first),
    secondRun = f.worker.run(second);
  try {
    assert.equal(f.store.get('job', first.id).status, 'running');
    assert.equal(f.store.get('job', second.id).status, 'queued');
    assert.equal(f.store.get('job', second.id).startedAt, undefined);
  } finally {
    release();
    await Promise.all([firstRun, secondRun]);
  }
  assert.equal(f.calls.length, 1);
  assert.equal(f.store.all('build').length, 1);
});

test('changed retry inputs fail closed without rewriting the original build key', async (t) => {
  const f = fixture(t),
    job = f.enqueue();
  await f.worker.run(job);
  const current = f.worker.currentBuildPayload.bind(f.worker);
  f.worker.currentBuildPayload = (...args) => ({ ...current(...args), buildKey: 'changed' });
  const failed = await f.due(job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'BUILD_RETRY_INPUTS_CHANGED');
  assert.equal(failed.payload.buildKey, job.payload.buildKey);
  assert.equal(failed.retry.state, 'exhausted');
  assert.equal(f.calls.length, 1);
});

test('recipe preflight failure never reaches the downloader or retries', async (t) => {
  const f = fixture(t, []),
    queued = f.enqueue();
  const job = f.store.put('job', {
    ...queued,
    payload: { ...queued.payload, release: { ...queued.payload.release, type: 'exe' } },
  });
  await f.worker.run(job);
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /recipe is incomplete|Recipe needs configuration/);
  assert.notEqual(failed.retry?.state, 'waiting');
  assert.equal(f.calls.length, 0);
});

test('a retry preserves incomplete output and gives the immutable builder a fresh attempt directory', async (t) => {
  const f = fixture(t),
    job = f.enqueue(),
    runner = f.worker.runner;
  f.worker.runner = async (...args) => {
    const input = args[2];
    if (existsSync(input.outputRoot))
      throw Error('Build directory already exists. Create a new build job.');
    mkdirSync(input.outputRoot, { recursive: true });
    return runner(...args);
  };
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).retry.state, 'waiting');
  const completed = await f.due(job.id);
  assert.equal(completed.status, 'succeeded', completed.error);
  assert.equal(f.store.all('build').length, 1);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'build').length, 1);
  assert.equal(f.calls[0].outputRoot, join(f.dir, 'artifacts', job.id));
  assert.equal(f.calls[1].outputRoot, join(f.dir, 'artifacts', job.id, 'retry-1'));
  assert.equal(existsSync(f.calls[0].outputRoot), true);
});

test('reserved release text introduced during download blocks generation and cleans staging', async (t) => {
  const f = fixture(t, []);
  f.payload.recipe = f.store.put('recipe', {
    ...f.recipe,
    source: 'winget',
    wingetId: `${seed.publisher}.${seed.evergreenName}`,
  });
  let cleanups = 0;
  f.worker.installerDownloads.download = async (_tenant, _recipe, release) => {
    release.installArgs = '/S ##legacy';
    return { plan: {}, evidence: {}, cleanup: async () => cleanups++ };
  };
  const job = f.enqueue();
  await f.worker.run(job);
  assert.equal(cleanups, 1);
  assert.equal(f.calls.length, 0);
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'RELEASE_TEMPLATE_TEXT');
});

test('an obsolete packaging result cannot replace the new attempt’s build', async (t) => {
  const f = fixture(t, []),
    job = f.enqueue();
  f.worker.runner = async () => {
    f.store.put('job', { ...f.store.get('job', job.id), attemptId: 'next' });
    return {};
  };
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).attemptId, 'next');
  assert.equal(f.store.get('build', job.id), null);
});

test('cancelled retry cannot requeue after waiting for storage', async (t) => {
  const f = fixture(t),
    job = f.enqueue();
  await f.worker.run(job);
  f.worker.storage = {
    beforeBuild: async () => {
      f.store.put('job', { ...f.store.get('job', job.id), status: 'cancelled' });
      f.worker.buildRetryHold = () => ({ host: 'downloads.example', until: f.now() + 60000 });
    },
  };
  f.advance(300000);
  await f.worker.run(f.store.get('job', job.id));
  assert.equal(f.store.get('job', job.id).status, 'cancelled');
  assert.equal(f.calls.length, 1);
});

for (const race of ['cancelled', 'replaced'])
  test(`inspection ignores ${race} build during evidence read`, async (t) => {
    const f = fixture(t, []),
      job = f.enqueue();
    f.worker.installerVersionGate.inspect = async (_root, build) => {
      if (race === 'cancelled')
        f.store.put('job', { ...f.store.get('job', job.id), status: 'cancelled' });
      else f.store.put('build', { ...build, installerSha256: 'A'.repeat(64) });
      return { verdict: 'ok' };
    };
    await f.worker.run(job);
    assert.equal(f.store.get('build', job.id).installerVersionEvidence, undefined);
    assert.equal(f.store.get('job', job.id).status, race === 'cancelled' ? 'cancelled' : 'failed');
  });

test('cancelled automatic build cannot recover a failed parent during target lookup', async (t) => {
  const f = fixture(t, []);
  f.store.put('subscription', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
  });
  const job = f.enqueue({ automatic: true, retryOf: 'parent' });
  f.store.put('job', { ...job, id: 'parent', status: 'failed', payload: f.payload });
  f.worker.automaticTargets = async () => {
    f.store.put('job', { ...f.store.get('job', job.id), status: 'cancelled' });
    return [];
  };
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'cancelled');
  assert.equal(f.store.get('job', 'parent').status, 'failed');
});
