import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { IntuneConfigurationGraph } from './intune-configuration-fixture.js';
import { tempDir } from './temp.js';
test('campaigns resolve portable names per directory and commit no customer changes when one mapping fails', async (t) => {
  const graph = new IntuneConfigurationGraph(),
    original = graph.request.bind(graph);
  let missing = false,
    drift = false,
    c;
  graph.request = async (tenant, path, ...args) => {
    if (path.includes('/mobileAppCategories')) {
      const row = { id: 'category-' + tenant.id, displayName: 'Productivity' };
      if (missing && tenant.id === 'bravo') return { value: [] };
      if (drift && tenant.id === 'bravo')
        c.store.put('tenant', { ...c.store.get('tenant', 'alpha'), directoryId: 'changed' });
      return path.endsWith('/mobileAppCategories') ? { value: [row] } : row;
    }
    return original(tenant, path, ...args);
  };
  c = createApplication({
    dataDir: tempDir('factory-config-msp-'),
    graph,
    password: 'Campaign configuration fixture password',
  });
  for (const tenantId of ['alpha', 'bravo'])
    c.store.put('tenant', {
      id: tenantId,
      name: tenantId,
      directoryId: randomUUID(),
      settings: {},
    });
  const library = c.store.get('library', 'GoogleChrome');
  c.worker.mspManagement.saveLibrary(
    {
      recipe: library.recipe,
      expectedRevision: library.revision,
      intuneConfigurationIntent: {
        purpose: 'install',
        espProfiles: [],
        scopeTags: [],
        categories: ['Productivity'],
      },
    },
    'admin',
    library.id,
  );
  const appSet = c.worker.mspManagement.saveSet(
    { name: 'Config test', libraryIds: [library.id] },
    'admin',
  );
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const api = async (path, body) => {
    const r = await fetch(base + path, {
      method: 'POST',
      headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = await api('/login', {
    username: 'admin',
    password: 'Campaign configuration fixture password',
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = login.data.csrf;
  const input = {
    appSetId: appSet.id,
    tenantIds: ['alpha', 'bravo'],
    stage: 'configure',
    updatesOnly: false,
    operationKey: randomUUID(),
  };
  let preview = await api('/campaigns/preview', input);
  assert.equal(preview.data.valid, true);
  assert.deepEqual(
    preview.data.targets.map((v) => v.intuneConfiguration.categoryIds),
    [['category-alpha'], ['category-bravo']],
  );
  assert.equal(c.store.all('job').length, 0);
  const commit = {
    planId: preview.data.planId,
    revision: preview.data.revision,
    operationKey: input.operationKey,
    targetIds: preview.data.targets.map((t) => t.id),
  };
  missing = true;
  assert.equal((await api('/campaigns/preview', input)).data.valid, false);
  assert.equal((await api('/campaigns', commit)).status, 409);
  assert.equal(c.store.all('recipe', 'alpha').length, 0);
  assert.equal(c.store.all('intuneConfiguration').length, 0);
  assert.equal(c.store.all('job').length, 0);
  missing = false;
  drift = true;
  const alpha = c.store.get('tenant', 'alpha');
  assert.equal((await api('/campaigns', commit)).status, 409);
  assert.equal(c.store.all('job').length, 0);
  drift = false;
  c.store.put('tenant', alpha);
  const created = await api('/campaigns', commit);
  assert.equal(created.status, 201, created.data.error);
  assert.equal(c.store.all('job').length, 0);
  for (const tenantId of ['alpha', 'bravo']) {
    const binding = c.store.all('intuneConfiguration', tenantId)[0];
    assert.deepEqual(binding.categoryIds, ['category-' + tenantId]);
    assert.equal(binding.directoryId, c.store.get('tenant', tenantId).directoryId);
    assert.deepEqual(binding.intent.categories, ['Productivity']);
  }
  assert.equal((await api('/campaigns', commit)).data.id, created.data.id);
  assert.equal(c.store.all('job').length, 0);
  assert.equal(
    (
      await api('/library', {
        recipe: library.recipe,
        intuneConfigurationIntent: { categoryIds: ['foreign-guid'] },
      })
    ).status,
    400,
  );
});
