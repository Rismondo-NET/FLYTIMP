import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';
test('adding a customer recipe discovers automatically, build retries use fresh metadata and retain failed-attempt evidence', async () => {
  let version = '1.0',
    failBuild = false;
  const builds = [];
  const runner = async (_root, action, payload) => {
    if (action === 'Discover')
      return { version, type: 'msi', architecture: 'x64', uri: 'https://example.com/app.msi' };
    if (action === 'Build') {
      builds.push(payload);
      if (failBuild) throw Error('Installer SHA256 mismatch');
      return { packageBytes: 123 };
    }
    throw Error('Unexpected worker action');
  };
  const { app, store, worker } = createApplication({
    dataDir: tempDir('factory-auto-discover-'),
    password: 'Discovery test password 2026',
    runner,
  });
  worker.lastSyncAttempt = Date.now(); // This fixture tests job discovery, not a background network catalogue refresh.
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  try {
    const login = await api('/login', 'POST', { password: 'Discovery test password 2026' });
    cookie = login.headers.get('set-cookie').split(';')[0];
    csrf = login.data.csrf;
    const recipe = (
      await api('/tenants/local/recipes', 'POST', {
        ...store.all('recipe', 'local')[0],
        name: 'Automatic discovery test',
      })
    ).data;
    assert.equal(store.all('job').length, 1);
    assert.equal(store.all('job')[0].kind, 'discover');
    await api(`/tenants/local/recipes/${recipe.id}/discover`, 'POST', {});
    assert.equal(store.all('job').length, 1);
    await api(`/tenants/local/recipes/${recipe.id}/build`, 'POST', {});
    assert.equal(store.all('job').length, 1);
    assert.equal(store.all('job')[0].payload.buildAfterDiscovery, true);
    await worker.tick();
    assert.equal(store.get('release', `local:${recipe.id}`).version, '1.0');
    assert.equal(store.all('job').filter((j) => j.kind === 'build').length, 1);
    failBuild = true;
    await worker.tick();
    const failed = store.all('job').find((j) => j.kind === 'build');
    assert.equal(failed.status, 'failed');
    version = '1.1';
    failBuild = false;
    await api(`/tenants/local/recipes/${recipe.id}`, 'PUT', {
      ...recipe,
      installArgs: 'UPDATED=1',
    });
    const retry = await api(`/tenants/local/jobs/${failed.id}/retry`, 'POST', {});
    assert.equal(retry.data.kind, 'discover');
    await worker.tick();
    await worker.tick();
    assert.equal(builds.at(-1).release.version, '1.1');
    assert.equal(builds.at(-1).recipe.installArgs, 'UPDATED=1');
    const recovered = store.get('job', failed.id);
    assert.equal(recovered.status, 'recovered');
    assert.match(recovered.error, /SHA256/);
    assert.equal(store.get('job', recovered.recoveredBy).status, 'succeeded');
    await api(`/tenants/local/recipes/${recipe.id}`, 'PUT', { ...recipe, architecture: 'x86' });
    assert.equal(store.get('release', `local:${recipe.id}`), null);
    assert.equal(store.all('job').filter((j) => j.status === 'queued').length, 1);
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});
test('configure-only campaigns discover without building or publishing', async () => {
  const { store, worker } = createApplication({
    dataDir: tempDir('factory-enroll-'),
    password: 'Discovery test password 2026',
    runner: async () => ({ version: '1.0', type: 'msi' }),
  });
  worker.lastSyncAttempt = Date.now();
  try {
    const recipe = store.all('recipe', 'local')[0];
    store.put('campaign', { id: 'c', status: 'active' });
    worker.enqueue(
      'discover',
      'local',
      {
        recipeId: recipe.id,
        recipe,
        campaignId: 'c',
        stage: 'configure',
      },
      'operator',
    );
    await worker.tick();
    assert.equal(store.all('build').length, 0);
    assert.equal(store.all('job').length, 1);
    assert.equal(store.all('release').length, 1);
  } finally {
    store.close();
  }
});
