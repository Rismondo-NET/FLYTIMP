import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { desiredFixture } from './desired-configuration-fixture.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { tempDir } from './temp.js';

test('actual viewer action binding permits desired inspection while retaining mutation restrictions', () => {
  const actions = ['desired-configuration', 'deployment-delete', 'build', 'report'].map(
      (action) => ({ dataset: { action }, disabled: false }),
    ),
    context = {
      page: 'deployments',
      currentUser: { role: 'viewer' },
      document: { querySelectorAll: () => [] },
      $: () => ({
        querySelectorAll(selector) {
          return selector === '[data-action]' ? actions : [];
        },
      }),
    };
  runInNewContext(
    readFileSync(new URL('../public/msp-ui.js', import.meta.url), 'utf8') +
      "\ncurrentUser={role:'viewer'};bindMsp();",
    context,
  );
  assert.equal(actions.find((a) => a.dataset.action === 'desired-configuration').disabled, false);
  assert.equal(actions.find((a) => a.dataset.action === 'report').disabled, false);
  assert.equal(actions.find((a) => a.dataset.action === 'deployment-delete').disabled, true);
  assert.equal(actions.find((a) => a.dataset.action === 'build').disabled, true);
});

test('desired routes enforce customer, viewer, CSRF and lifecycle ownership boundaries', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-08T12:00:00Z') });
  const f = desiredFixture();
  f.app.installExperience.deviceRestartBehavior = 'force';
  const c = createApplication({
      store: f.store,
      graph: f.graph,
      dataDir: tempDir('desired-api-'),
      password: 'Desired API password 2026',
    }),
    server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    f.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body, validCsrf = true) => {
      const r = await fetch(base + path, {
        method,
        headers: {
          cookie,
          'x-csrf-token': validCsrf ? csrf : 'wrong',
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, headers: r.headers, data: await r.json() };
    },
    login = async (name, password) => {
      const r = await api('/login', 'POST', { username: name, password });
      cookie = r.headers.get('set-cookie').split(';')[0];
      csrf = r.data.csrf;
    };
  const path = `/tenants/alpha/deployments/${f.appId}/desired`;
  assert.equal((await api(path)).status, 401);
  await login('admin', 'Desired API password 2026');
  let result = await api(path + '/inspect');
  assert.equal(result.status, 200);
  assert.equal(result.data.live.raw, undefined);
  const input = {
    snapshotId: result.data.id,
    expectedDesiredRevision: result.data.desired.revision,
    choices: [{ key: 'app.restartBehavior', action: 'restore-desired' }],
    reason: 'Fixture approved restore',
  };
  assert.equal((await api(path + '/preview', 'POST', input, false)).status, 403);
  result = await api(path + '/preview', 'POST', input);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  const plan = result.data;
  assert.throws(
    () => c.worker.deployment.assertLifecycleAvailable('alpha', f.appId, f.recipe.id),
    /desired configuration plan/,
  );
  assert.equal(
    (
      await api(`/tenants/alpha/desired-plans/${plan.id}/start`, 'POST', {
        revision: plan.revision,
      })
    ).status,
    200,
  );
  await c.desiredConfiguration.tick();
  assert.equal(f.store.get('desiredPlan', plan.id).status, 'completed');
  f.store.put('user', {
    id: 'second-operator',
    name: 'Second operator',
    role: 'operator',
    tenantIds: ['alpha'],
    passwordHash: passwordHash('Second desired operator password'),
  });
  const startPath = `/tenants/alpha/desired-plans/${plan.id}/start`;
  const completed = f.store.get('desiredPlan', plan.id, 'alpha');
  f.store.put('desiredPlan', { ...completed, status: 'partial' });
  await login('second-operator', 'Second desired operator password');
  const resumed = await api(startPath, 'POST', { revision: plan.revision });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.data.actor, plan.actor);
  assert.equal(resumed.data.resumedBy, 'second-operator');
  assert.equal(resumed.data.executionExpiresAt, completed.executionExpiresAt);
  assert.equal(resumed.data.expiresAt, plan.expiresAt);
  assert.equal(
    (await api(startPath.replace('/alpha/', '/foreign/'), 'POST', { revision: plan.revision }))
      .status,
    404,
  );
  f.store.put('user', {
    id: 'viewer',
    name: 'Viewer',
    role: 'viewer',
    tenantIds: ['alpha'],
    passwordHash: passwordHash('Viewer desired password 2026'),
  });
  await login('viewer', 'Viewer desired password 2026');
  assert.equal((await api(startPath, 'POST', { revision: plan.revision })).status, 403);
  assert.equal((await api(path + '/inspect')).status, 200);
  assert.equal((await api(path + '/preview', 'POST', input)).status, 403);
  assert.equal((await api(path.replace('/alpha/', '/foreign/'))).status, 404);
  assert.equal(f.graph.writes.length, 1);
});

test('desired UI escapes external values and offers viewers only inspection controls', () => {
  const source = readFileSync(
      new URL('../public/desired-configuration-ui.js', import.meta.url),
      'utf8',
    ),
    context = {
      esc: (v) =>
        String(v ?? '')
          .replaceAll('&', '&amp;')
          .replaceAll('<', '&lt;')
          .replaceAll('>', '&gt;')
          .replaceAll('"', '&quot;'),
      date: (v) => v,
    };
  runInNewContext(source, context);
  const snapshot = {
    desired: { source: {} },
    live: { collectedAt: '2026-09-11T12:00:00Z', unavailable: {} },
    diff: [
      {
        key: 'app.restartBehavior',
        desired: '<script>bad</script>',
        live: 'force',
        owner: 'shared',
        source: '<img onerror=bad>',
        managed: true,
        status: 'changed',
        affectedGroups: [],
      },
    ],
  };
  const view = context.desiredSnapshotMarkup(snapshot, false);
  assert.equal(view.includes('<script>'), false);
  assert.equal(view.includes('<img '), false);
  assert.equal(view.includes('<select'), false);
  assert.equal(view.includes('Review selected'), false);
  assert.ok(context.desiredSnapshotMarkup(snapshot, true).includes('Restore desired'));
});

test('operators can inspect the installation context in fresh and previously saved snapshots', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-08T12:00:00Z') });
  const f = desiredFixture();
  t.after(() => f.store.close());
  const context = { esc: String, date: String };
  runInNewContext(
    readFileSync(new URL('../public/desired-configuration-ui.js', import.meta.url), 'utf8'),
    context,
  );
  const fresh = await f.service.inspect(f.tenant, f.appId, 'operator');
  const saved = structuredClone(fresh);
  delete saved.diff.find((row) => row.key === 'app.runAsAccount').affectedGroups;
  for (const snapshot of [saved, fresh]) {
    const markup = context.desiredSnapshotMarkup(snapshot, true);
    assert.match(markup, /<h3>Installation context<\/h3>/);
    assert.doesNotMatch(markup, /data-desired-key="app\.runAsAccount"/);
  }
  assert.deepEqual(fresh.diff.find((row) => row.key === 'app.runAsAccount').affectedGroups, []);
});
