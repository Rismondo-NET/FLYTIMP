import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, day, epoch, at, closed } from './source-fix3-fixture.js';
import { SourceFailureError } from '../server/source-failures.js';
import { jobNeedsAttention } from '../server/attention.js';
import { createApplication } from '../server/index.js';
import { effectiveSettings } from '../server/profiles.js';
import { tempDir } from './temp.js';

test('FIX3 review F2 exact failed forced build Retry API preserves forceBuild', async (t) => {
  const application = createApplication({
    dataDir: tempDir('fix3-forced-build-'),
    password: 'Source fix3 test password',
    now: () => epoch,
    runner: async () => ({}),
  });
  const { app, store, worker } = application;
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'Source fix3 test password' }),
  });
  const auth = await login.json();
  const headers = {
    'Content-Type': 'application/json',
    cookie: login.headers.get('set-cookie').split(';')[0],
    'x-csrf-token': auth.csrf,
  };
  const recipe = store.all('recipe', 'local')[0];
  const queued = worker.enqueue(
    'build',
    'local',
    {
      recipeId: recipe.id,
      recipe,
      release: {
        version: '1.2.3',
        type: 'msi',
        architecture: 'x64',
        uri: 'https://example.test/setup.msi',
      },
      settings: effectiveSettings(store.get('tenant', 'local'), recipe),
      forceBuild: true,
    },
    'operator',
  );
  // 0.45.1 build enqueue + terminal persistence, including the real computed build key.
  const old = store.put('job', {
    ...queued,
    status: 'failed',
    startedAt: at(-day),
    finishedAt: at(-day + 30),
    error: 'Packaging failed',
  });
  const response = await fetch(base + `/tenants/local/jobs/${old.id}/retry`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  assert.equal(response.status, 202);
  const retry = await response.json();
  assert.equal(retry.payload.retryOf, old.id);
  assert.equal(retry.payload.buildAfterDiscovery, true);
  assert.equal(retry.payload.forceBuild, true);
});

test('FIX3 review F2 forced discovery replacement retains the requested build intent after source change', async (t) => {
  const f = fixture(t);
  f.worker.catalogue.discover = async () => {
    f.store.put('recipe', { ...f.recipe, wingetId: 'Fixture.NewSource' });
    return {
      version: '2.0',
      type: 'msi',
      architecture: 'x64',
      uri: 'https://example.test/setup.msi',
    };
  };
  const old = f.worker.queueDiscovery(
    'customer',
    'profile',
    {
      buildAfterDiscovery: true,
      forceBuild: true,
      automatic: true,
      retryOf: 'failed-build',
    },
    'automatic',
  );
  await f.worker.run(old);
  assert.equal(f.store.get('job', old.id).status, 'cancelled');
  const fresh = f.store.all('job').find((row) => row.status === 'queued');
  assert.equal(fresh.payload.buildAfterDiscovery, true);
  assert.equal(fresh.payload.forceBuild, true);
  assert.equal(fresh.payload.retryOf, 'failed-build');
  assert.equal(fresh.payload.automatic, true);
});

for (const path of ['promotion', 'restart'])
  test(`FIX3 review F2 0.45.2-shape waiting check promoted to Build now sheds background retry on ${path}`, async (t) => {
    const f = fixture(t);
    f.fail(new SourceFailureError(closed, { code: 'ECONNRESET' }));
    const check = f.worker.queueDiscovery('customer', 'profile', { scheduled: true }, 'automatic');
    await f.worker.run(check);
    assert.equal(f.store.get('job', check.id).retry.state, 'waiting');
    const build = f.worker.queueDiscovery(
      'customer',
      'profile',
      {
        buildAfterDiscovery: true,
        forceBuild: true,
      },
      'operator',
    );
    assert.equal(build.id, check.id);
    if (path === 'restart') {
      f.store.put('job', { ...build, status: 'running', startedAt: at() });
      f.worker.recover();
      const interrupted = f.store.get('job', build.id);
      assert.equal(interrupted.status, 'interrupted');
      assert.equal(jobNeedsAttention(interrupted), true);
      assert.equal(interrupted.retry, undefined);
    } else {
      assert.equal(build.retry, undefined);
      assert.equal(build.notBefore, undefined);
      assert.equal(build.sourceFailure, undefined);
      assert.equal(build.sourceIssueId, undefined);
    }
  });
