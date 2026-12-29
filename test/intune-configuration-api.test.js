import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { seedVersionTransitions } from './version-transitions-fixture.js';
import { IntuneConfigurationGraph } from './intune-configuration-fixture.js';
import { tempDir } from './temp.js';
test('mounted Intune configuration API enforces customer roles, CSRF, directory identity and publication ownership', async (t) => {
  const graph = new IntuneConfigurationGraph(),
    c = createApplication({
      dataDir: tempDir('factory-intune-api-'),
      graph,
      password: 'Intune configuration fixture password',
    }),
    f = seedVersionTransitions(c.store);
  c.store.put('tenant', { id: 'config-other', directoryId: 'other-directory', name: 'Other' });
  for (const role of ['operator', 'viewer'])
    c.store.put('user', {
      id: 'config-' + role,
      name: role,
      role,
      tenantIds: [f.tenant.id],
      passwordHash: passwordHash('Configuration fixture ' + role),
    });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`,
    prefix = '/tenants/' + f.tenant.id;
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body, token = csrf) => {
    const response = await fetch(base + path, {
      method,
      headers: { cookie, 'x-csrf-token': token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (role) => {
    const r = await api('/login', 'POST', {
      username: 'config-' + role,
      password: 'Configuration fixture ' + role,
    });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  assert.equal((await api(prefix + '/intune-configuration')).status, 401);
  await login('operator');
  assert.equal((await api('/tenants/config-other/intune-configuration')).status, 404);
  const body = {
    expectedDirectoryId: f.tenant.directoryId,
    scopeTagIds: ['7'],
    categoryIds: ['cat-b'],
    espProfileIds: ['esp-b'],
  };
  assert.equal(
    (await api(prefix + '/recipes/' + f.recipe.id + '/intune-configuration', 'PUT', body, 'wrong'))
      .status,
    403,
  );
  assert.equal(
    (
      await api(prefix + '/recipes/' + f.recipe.id + '/intune-configuration', 'PUT', {
        ...body,
        expectedDirectoryId: 'wrong',
      })
    ).status,
    409,
  );
  const saved = await api(
    prefix + '/recipes/' + f.recipe.id + '/intune-configuration',
    'PUT',
    body,
  );
  assert.equal(saved.status, 200, saved.data.error);
  assert.equal(graph.configurationWrites.length, 0);
  const picker = await api(prefix + '/intune-configuration/lookup/espProfiles?limit=1');
  assert.equal(picker.data.items.length, 1);
  assert.equal(picker.data.nextOffset, 1);
  c.store.put('recipe', { ...c.store.all('recipe', 'local')[0], ...f.recipe });
  await c.intuneConfiguration.save(
    f.tenant,
    f.recipe.id,
    { purpose: 'update', scopeTagIds: ['7'] },
    'operator',
  );
  c.store.put('intuneConfiguration', {
    id: 'stale-directory-binding',
    tenantId: f.tenant.id,
    directoryId: 'previous-directory',
    recipeId: f.recipe.id,
    purpose: 'install',
    categoryIds: ['stale'],
    scopeTagIds: [],
    espProfileIds: [],
  });
  const cloned = await api(prefix + '/recipes/' + f.recipe.id + '/clone', 'POST', {
    profileName: 'With Intune settings',
  });
  assert.equal(cloned.status, 201, cloned.data.error);
  const copied = c.store
    .all('intuneConfiguration', f.tenant.id)
    .filter((b) => b.recipeId === cloned.data.id);
  assert.equal(copied.length, 2);
  assert.ok(copied.every((b) => b.directoryId === f.tenant.directoryId));
  assert.deepEqual(copied.find((b) => b.purpose === 'install').categoryIds, ['cat-b']);
  assert.deepEqual(copied.find((b) => b.purpose === 'update').scopeTagIds, ['7']);
  assert.equal(graph.configurationWrites.length, 0);
  assert.equal(
    (
      await api(prefix + '/intune-configuration/publications/foreign/apply', 'POST', {
        expectedDirectoryId: f.tenant.directoryId,
      })
    ).status,
    404,
  );
  await login('viewer');
  assert.equal((await api(prefix + '/intune-configuration')).status, 200);
  assert.equal(
    (
      await api(prefix + '/intune-configuration/categories', 'POST', {
        displayName: 'Denied',
        expectedDirectoryId: f.tenant.directoryId,
      })
    ).status,
    403,
  );
  assert.equal(
    (await api(prefix + '/recipes/' + f.recipe.id + '/intune-configuration', 'PUT', body)).status,
    403,
  );
  assert.equal(graph.configurationWrites.length, 0);
  c.store.put('tenant', { ...f.tenant, directoryId: 'new-directory' });
  assert.deepEqual((await api(prefix + '/intune-configuration')).data.bindings, []);
});
