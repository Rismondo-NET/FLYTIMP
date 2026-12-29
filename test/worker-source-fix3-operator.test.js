import test from 'node:test';
import assert from 'node:assert/strict';
import { revisionHash } from '../server/package-revisions.js';
import { effectiveSettings } from '../server/profiles.js';
import { jobNeedsAttention } from '../server/attention.js';
import { SourceFailureError } from '../server/source-failures.js';
import { createApplication } from '../server/index.js';
import { discoveryKey } from '../server/domain.js';
import { recordSourceIssue } from '../server/source-issues.js';
import { tempDir } from './temp.js';
import { fixture, day, epoch, at, stopped, closed } from './source-fix3-fixture.js';
import { fixture0451 } from './source-fix4-fixture.js';

test('FIX3 F2 frozen 0.45.1 rebuild stays failed after ownership repair and a plain success', async (t) => {
  const f = fixture0451(t, 'rebuild');
  const old = f.history.job[0];
  await f.heal();
  const { sourceIssueFingerprint, ...operatorJob } = old;
  assert.ok(sourceIssueFingerprint);
  assert.deepEqual(f.store.get('job', old.id), operatorJob);
  assert.equal(jobNeedsAttention(f.store.get('job', old.id)), true);
  await f.run();
  assert.deepEqual(f.store.get('job', old.id), operatorJob);
});

for (const intent of ['buildAfterDiscovery', 'forceBuild', 'rebuildRevision'])
  test(`FIX3 F2 0.45.2-shape ${intent} source failure is ordinary work without automatic retries or ownership`, async (t) => {
    const f = fixture(t);
    const value =
      intent === 'rebuildRevision'
        ? revisionHash({ recipe: f.recipe, settings: effectiveSettings(f.tenant, f.recipe) })
        : true;
    f.fail(new SourceFailureError(closed, { code: 'ECONNRESET' }));
    const job = f.worker.queueDiscovery('customer', 'profile', { [intent]: value }, 'operator');
    await f.worker.run(job);
    const old = f.store.get('job', job.id);
    assert.equal(old.status, 'failed');
    assert.equal(old.retry, undefined);
    assert.equal(old.sourceIssueId, undefined);
    assert.equal(old.sourceIssueFingerprint, undefined);
    assert.equal(jobNeedsAttention(old), true);
    assert.equal(f.store.all('sourceIssue').length, 0);
    f.fail(null);
    f.advance(day);
    await f.worker.run(f.worker.queueDiscovery('customer', 'profile', {}, 'operator'));
    await f.heal();
    assert.deepEqual(f.store.get('job', job.id), old);
  });

test('FIX3 F2 0.45.2-shape exhausted Build now ECONNRESET stays visible after a plain success', async (t) => {
  const f = fixture(t);
  const job = f.legacy('exhausted-build', {
    code: 'ECONNRESET',
    sourceReadFailed: true,
    sourceFailure: { class: 'transient', code: 'ECONNRESET', retryable: true, summary: closed },
    retry: {
      state: 'exhausted',
      attempts: 4,
      class: 'transient',
      firstFailedAt: at(-3 * day),
      deadline: at(-3 * day + 6 * 3600000),
    },
    payload: {
      recipeId: 'profile',
      discoveryKey: f.key,
      buildAfterDiscovery: true,
      forceBuild: true,
    },
  });
  assert.equal(
    recordSourceIssue(
      f.store,
      'customer',
      'profile',
      new SourceFailureError(closed, { code: 'ECONNRESET' }),
      { job, exhausted: true },
    ),
    null,
  );
  f.advance(day);
  await f.worker.run(f.worker.queueDiscovery('customer', 'profile', {}, 'operator'));
  await f.heal();
  assert.deepEqual(f.store.get('job', job.id), job);
  assert.equal(jobNeedsAttention(f.store.get('job', job.id)), true);
  assert.equal(
    f.store.all('job').some((row) => row.kind === 'build'),
    false,
  );
});

test('FIX3 F2 restart leaves exact running build-intent discovery interrupted for the operator', (t) => {
  const f = fixture(t);
  const job = f.legacy('running-build', {
    status: 'running',
    finishedAt: undefined,
    error: undefined,
    payload: { recipeId: 'profile', discoveryKey: f.key, buildAfterDiscovery: true },
  });
  f.worker.recover();
  const interrupted = f.store.get('job', job.id);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.retry, undefined);
  assert.equal(interrupted.error, stopped);
  assert.equal(jobNeedsAttention(interrupted), true);
});

test('FIX3 F2 Retry button API retains exact build/rebuild intent and retryOf', async (t) => {
  const application = createApplication({
    dataDir: tempDir('source-fix3-api-'),
    password: 'Source fix3 test password',
    now: () => epoch,
    runner: async () => ({}),
  });
  const { app, store } = application;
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
  for (const rebuild of [false, true]) {
    const intent = {
      buildAfterDiscovery: true,
      forceBuild: true,
      automatic: true,
      ...(rebuild ? { rebuildRevision: 'reviewed-revision' } : {}),
    };
    const old = store.put('job', {
      id: `operator-${rebuild}`,
      tenantId: 'local',
      kind: 'discover',
      status: 'failed',
      code: 'NO_COMPATIBLE_VARIANT',
      error: 'No compatible installer',
      payload: { recipeId: recipe.id, discoveryKey: discoveryKey(recipe), ...intent },
      createdAt: at(-day),
      startedAt: at(-day),
      finishedAt: at(-day + 30),
    });
    const response = await fetch(base + `/tenants/local/jobs/${old.id}/retry`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.equal(response.status, 202);
    const retry = await response.json();
    assert.equal(retry.payload.retryOf, old.id);
    for (const [field, value] of Object.entries(intent))
      assert.equal(retry.payload[field], value, field);
    store.put('job', { ...store.get('job', retry.id), status: 'cancelled' });
  }
});
