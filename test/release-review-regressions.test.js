import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { liveFixFixture } from './update-health-fixes-safety-fixture.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { buildKey } from '../server/reuse.js';
import { runningAppBuildPayload } from '../server/running-app-settings.js';
import { applyInstallerRule } from '../server/catalogue.js';
import { createApplication } from '../server/index.js';
import { discoveryKey } from '../server/domain.js';
import { ContentRefresh } from '../server/content-refresh.js';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';

test('a completed build schedules published-content assessment on the next control tick', async (t) => {
  const now = () => Date.parse('2026-10-03T12:00:00Z');
  const f = await packageRevisionFixture({ now });
  t.after(() => f.store.close());
  const model = new ContentRefresh(f.store, f.worker, {
    now,
    measure: async () => ({
      schema: 1,
      detection: 'detection',
      requirement: 'requirement',
      commands: 'commands',
      payload: 'payload',
      payloadExceptDetection: 'payload',
      cosmetic: 'cosmetic',
    }),
  });
  f.worker.contentRefresh = model;
  model.nextScan = now() + 3600000;
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'build',
    payload: {
      recipeId: f.recipe.id,
      recipe: f.recipe,
      release: f.release,
      settings: f.tenant.settings,
      forceBuild: true,
    },
    status: 'queued',
    createdAt: new Date(now()).toISOString(),
  });
  await f.worker.run(job);
  const done = f.store.get('job', job.id);
  assert.equal(done.status, 'succeeded', done.error);
  assert.equal(done.result.buildId, job.id);
  assert.ok(f.calls.some((call) => call.action === 'Build'));
  assert.equal(model.nextScan, 0);
});

test('an older-version rebuild preserves the current package and latest-version self-repair', async (t) => {
  const f = await liveFixFixture(t);
  assert.equal(f.service.rebuildPreview(f.tenant, f.recipe.id).current, true);
  f.store.put('build', {
    ...f.old,
    id: randomUUID(),
    release: { ...f.release, version: '0.9.0' },
    buildKey: 'older-version-previous-generator',
    createdAt: '2025-12-01T00:00:00Z',
  });
  f.advance(1000);
  const preview = f.service.rebuildPreview(f.tenant, f.recipe.id, { version: '0.9.0' });
  const oldJob = f.service.rebuild(
    f.tenant,
    f.recipe.id,
    { version: '0.9.0', revision: preview.revision },
    'operator',
    'operator',
  );
  await f.worker.run(oldJob);
  assert.equal(f.store.get('job', oldJob.id).status, 'succeeded');
  assert.equal(f.store.get('build', oldJob.id).release.version, '0.9.0');

  // Both the default and an explicit current-version review must ignore the newer-created old build.
  for (const options of [{}, { version: f.release.version }]) {
    const current = f.service.rebuildPreview(f.tenant, f.recipe.id, options);
    assert.equal(current.previousBuildId, f.build.id);
    assert.equal(current.current, true);
  }
  assert.deepEqual(f.fixes.eligibility(f.tenant, f.issue).plan.steps, ['publish']);
  await f.fixes.tick();
  const fix = f.store.all('updateHealthFix', f.tenant.id)[0];
  assert.ok(fix.publishJobId);
  assert.equal(fix.buildJobId, undefined);
  await f.worker.run(f.store.get('job', fix.publishJobId));
  await f.fixes.tick();
  assert.equal(f.store.get('updateHealthFix', fix.id).status, 'applied');
  assert.equal(f.store.get('publication', f.publication.id).buildId, f.build.id);
});

async function installerRuleFixture(t) {
  const f = await packageRevisionFixture();
  // Synthetic manifest hashes must never fetch or execute real vendor installers.
  f.worker.installerDownloads.download = async () => ({
    plan: { mode: 'installer' },
    evidence: {},
    cleanup: async () => {},
  });
  t.after(() => f.store.close());
  const recipe = f.store.put('recipe', {
    ...f.recipe,
    source: 'winget',
    wingetId: 'CPUID.HWMonitor',
    architecture: 'x86',
    name: 'CPUID HWMonitor',
    publisher: 'CPUID',
    installArgs: '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-',
    uninstallMode: 'installer',
    uninstallArgs: '/VERYSILENT /NORESTART',
  });
  const release = f.store.put('release', {
    ...f.release,
    source: 'winget',
    type: 'exe',
    version: '1.56',
    architecture: 'x86',
    installerType: 'inno',
    uri: 'https://download.cpuid.com/hwmonitor/hwmonitor_1.56.exe',
    productCode: 'CPUID HWMonitor_is1',
    sha256: 'a'.repeat(64),
    discoveryKey: discoveryKey(recipe),
  });
  const expectedRelease = applyInstallerRule(recipe, release);
  assert.deepEqual(expectedRelease.applicationArchitectures, ['x64', 'x86']);
  const expectedKey = buildKey(
    resolve('.'),
    runningAppBuildPayload(f.store, f.tenant, {
      recipe,
      release: expectedRelease,
      settings: f.tenant.settings,
    }),
  );
  return { ...f, recipe, release, expectedKey };
}

async function assertCurrentBuild(f, job) {
  await f.worker.run(job);
  const done = f.store.get('job', job.id);
  assert.equal(done.status, 'succeeded', done.error);
  const built = f.store.get('build', done.result.buildId);
  const runnerRelease = f.calls.find((call) => call.action === 'Build').input.release;
  assert.deepEqual(runnerRelease.applicationArchitectures, ['x64', 'x86']);
  assert.deepEqual(built.release.applicationArchitectures, ['x64', 'x86']);
  assert.equal(built.buildKey, f.expectedKey);
  assert.equal(done.payload.buildKey, f.expectedKey);
  assert.deepEqual(done.payload.release.applicationArchitectures, ['x64', 'x86']);
  // The same package must also satisfy the refresh service's current-catalogue guard.
  const model = new ContentRefresh(f.store, f.worker);
  const refresh = new ContentRefreshRevisions(f.store, f.worker, model, f.service);
  assert.doesNotThrow(() => refresh.current(f.tenant, built));
  // Preparing a build must not rewrite the source discovery record.
  assert.equal(f.store.get('release', f.release.id).applicationArchitectures, undefined);
}

test('the direct build API applies the current catalogue rule before building a fresh stored release', async (t) => {
  const f = await installerRuleFixture(t);
  const password = 'Synthetic release review password 2026!';
  const c = createApplication({
    store: f.store,
    dataDir: f.data,
    graph: f.graph,
    runner: f.runner,
    password,
    storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
  });
  c.worker.installerDownloads.download = f.worker.installerDownloads.download;
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  assert.equal(login.status, 200);
  const auth = await login.json();
  const response = await fetch(base + `/tenants/${f.tenant.id}/recipes/${f.recipe.id}/build`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      cookie: login.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': auth.csrf,
    },
    body: '{}',
  });
  assert.equal(response.status, 202);
  const job = await response.json();
  assert.equal(job.kind, 'build', 'a fresh release should not need discovery');
  assert.equal(job.payload.buildKey, f.expectedKey);
  await assertCurrentBuild(f, job);
});

test('a build queued before the catalogue rule existed applies it when executed after an upgrade', async (t) => {
  const f = await installerRuleFixture(t);
  const payload = {
    recipeId: f.recipe.id,
    recipe: f.recipe,
    release: f.release,
    settings: f.tenant.settings,
  };
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'build',
    payload: { ...payload, buildKey: buildKey(resolve('.'), payload) },
    status: 'queued',
    createdAt: new Date().toISOString(),
  });
  assert.notEqual(job.payload.buildKey, f.expectedKey);
  await assertCurrentBuild(f, job);
});
