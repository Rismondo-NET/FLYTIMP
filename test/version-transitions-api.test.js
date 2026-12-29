import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { seedVersionTransitions, transitionIds as ids } from './version-transitions-fixture.js';

import { IntuneConfigurationGraph } from './intune-configuration-fixture.js';
import { tempDir } from './temp.js';

test('mounted transition API enforces authentication, tenant/role/CSRF boundaries and shared lifecycle mutation guards', async (t) => {
  const graph = new IntuneConfigurationGraph(),
    c = createApplication({
      dataDir: tempDir('factory-transition-api-'),
      password: 'Transition API fixture password',
      graph,
    }),
    f = seedVersionTransitions(c.store);
  c.store.put('tenant', { id: 'transition-other', directoryId: 'other-directory', name: 'Other' });
  c.store.put('user', {
    id: 'transition-operator',
    name: 'Operator',
    role: 'operator',
    tenantIds: [f.tenant.id],
    passwordHash: passwordHash('Operator transition password'),
  });
  c.store.put('user', {
    id: 'transition-viewer',
    name: 'Viewer',
    role: 'viewer',
    tenantIds: [f.tenant.id],
    passwordHash: passwordHash('Viewer transition password'),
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
  const login = async (username, password) => {
    const r = await api('/login', 'POST', { username, password });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  assert.equal((await api(prefix + '/version-transitions')).status, 401);
  await login('transition-operator', 'Operator transition password');
  assert.equal((await api('/tenants/transition-other/version-transitions')).status, 404);
  const choices = await api(
    prefix + '/version-transitions/candidates?sourcePublicationId=' + f.source.id,
  );
  assert.equal(choices.status, 200);
  assert.equal(choices.data.publications.length, 1);
  assert.equal(choices.data.publications[0].id, f.input.targetPublicationId);
  assert.equal((await api('/tenants/transition-other/version-transitions/candidates')).status, 404);
  assert.equal(
    (await api(prefix + '/version-transitions/preview', 'POST', f.input, 'wrong')).status,
    403,
  );
  const preview = await api(prefix + '/version-transitions/preview', 'POST', f.input);
  assert.equal(preview.status, 201, preview.data.error);
  assert.equal(graph.writes.length, 0);
  assert.equal((await api(prefix + '/version-transitions/' + preview.data.id)).status, 200);
  assert.equal(c.store.get('versionTransition', preview.data.id).reportTimes, 'utc');
  for (const answer of [
    preview.data,
    (await api(prefix + '/version-transitions/' + preview.data.id)).data,
    (await api(prefix + '/version-transitions')).data.transitions[0],
  ])
    assert.deepEqual([answer.id, Object.hasOwn(answer, 'reportTimes')], [preview.data.id, false]);
  assert.equal(
    (await api('/tenants/transition-other/version-transitions/' + preview.data.id)).status,
    404,
  );
  const direct = {
    target: 'groups',
    groupIds: [ids.pilot],
    excludeGroupIds: [],
    intent: 'required',
    deadlineDays: 0,
  };
  assert.equal(
    (await api(prefix + '/publications/' + f.source.id + '/assignments', 'POST', direct)).status,
    409,
  );
  assert.equal(
    (await api(prefix + '/deployments/' + ids.target + '/assignments', 'POST', direct)).status,
    409,
  );
  const meta = {
    revision: '0'.repeat(64),
    app: {
      displayName: 'Edited',
      publisher: 'Fixture',
      description: 'Edit',
      installCommandLine: 'install.exe /s',
      uninstallCommandLine: 'uninstall.exe /s',
    },
  };
  assert.equal((await api(prefix + '/deployments/' + ids.source, 'PUT', meta)).status, 409);
  assert.equal(
    (
      await api(prefix + '/deployments/' + ids.parent + '/dependencies', 'PUT', {
        revision: '0'.repeat(64),
        dependencies: [],
      })
    ).status,
    409,
  );
  const otherRecipe = c.store.put('recipe', {
      id: 'unrelated-transition-profile',
      tenantId: f.tenant.id,
      name: 'Other app',
      source: 'winget',
      wingetId: 'Example.Other',
    }),
    otherPub = c.store.put('publication', {
      id: 'unrelated-transition-publication',
      tenantId: f.tenant.id,
      recipeId: otherRecipe.id,
      appId: ids.dependency,
      version: '1',
      updatesOnly: false,
    });
  const unrelated = await api(
    prefix + '/publications/' + otherPub.id + '/assignments',
    'POST',
    direct,
  );
  assert.equal(unrelated.status, 202, unrelated.data.error);
  assert.equal(graph.writes.length, 0);
  await login('transition-viewer', 'Viewer transition password');
  assert.equal((await api(prefix + '/version-transitions')).status, 200);
  assert.equal(
    (await api(prefix + '/version-transitions/' + preview.data.id + '/start', 'POST', {})).status,
    403,
  );
  assert.equal(
    (
      await api(prefix + '/version-transitions/policy', 'PUT', {
        recipeId: f.recipe.id,
        purpose: 'install',
        enabled: true,
        rings: f.rings,
      })
    ).status,
    403,
  );
  c.store.put('tenant', { ...f.tenant, directoryId: 'changed-directory' });
  assert.equal((await api(prefix + '/version-transitions/' + preview.data.id)).status, 404);
  assert.deepEqual((await api(prefix + '/version-transitions')).data.transitions, []);
});
