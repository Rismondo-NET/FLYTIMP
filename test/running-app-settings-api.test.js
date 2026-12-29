import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';
import { runningAppCodeDefaults } from '../server/running-app-defaults.js';
const now = () => Date.parse('2026-10-15T12:00:00Z');
test('console API enforces administrator, revision, confirmation, directory, audit and acknowledgement', async (t) => {
  const password = 'Running applications fixture 2026';
  const c = createApplication({
    dataDir: tempDir('running-settings-api-'),
    password,
    now,
    graph: {
      request() {
        throw Error('No network');
      },
    },
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (username) => {
    const r = await api('/login', 'POST', { username, password });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  await login('admin');
  for (const role of ['operator', 'viewer']) {
    assert.equal(
      (
        await api('/users', 'POST', {
          username: role,
          name: role,
          role,
          password,
          tenantIds: ['local'],
        })
      ).status,
      200,
    );
  }
  const path = '/tenants/local/running-app/settings';
  const body = {
    revision: 0,
    expectedDirectoryId: '',
    setting: { ...runningAppCodeDefaults, mode: 'prompt-close' },
  };
  assert.equal((await api(path)).data.setting.mode, 'prompt');
  assert.equal((await api(path, 'PUT', body)).status, 400, 'API unconfirmed closing is refused');
  for (const role of ['operator', 'viewer']) {
    await login(role);
    assert.equal(
      (await api(path, 'PUT', { ...body, confirmClose: true })).status,
      403,
      'only administrator can authorize closure',
    );
    assert.equal((await api('/tenants/local/running-app/notice/dismiss', 'POST', {})).status, 403);
  }
  await login('admin');
  const saved = await api(path, 'PUT', { ...body, confirmClose: true });
  assert.equal(saved.status, 200);
  assert.ok(saved.data.closeChosenBy);
  assert.equal(saved.data.notice, false);
  assert.equal(
    (await api(path, 'PUT', { ...body, confirmClose: true })).status,
    409,
    'API stale revision refused',
  );
  assert.equal(
    (
      await api(path, 'PUT', {
        ...body,
        revision: 1,
        expectedDirectoryId: 'different',
        confirmClose: true,
      })
    ).status,
    409,
  );
  assert.ok(
    c.store
      .events('local')
      .some(
        (e) => e.action === 'runningApp.settings.changed' && e.actor === saved.data.closeChosenBy,
      ),
  );
  const preview = await api('/tenants/local/running-app/preview', 'POST', {
    recipe: {},
    settings: { deployMode: 'Silent' },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.data.settings.deployMode, 'Auto');
  assert.equal(preview.data.recipe.runningApp.update.timeoutAction, 'close');
  for (const invalid of [null, { ...runningAppCodeDefaults, mode: 'prompt-close' }]) {
    c.store.put('runningAppPolicy', {
      id: 'local',
      tenantId: 'local',
      directoryId: '',
      revision: 9,
      setting: invalid,
    });
    assert.equal(
      (await api('/tenants/local/state')).status,
      200,
      'state stays available with corrupt policy',
    );
    const safe = await api(path);
    assert.equal(safe.status, 200);
    assert.equal(safe.data.setting.mode, 'prompt');
    assert.equal(
      (await api(path, 'PUT', { ...body, revision: 9, setting: runningAppCodeDefaults })).status,
      200,
      'repairing PUT remains available',
    );
  }
  const missing = await api('/tenants/local/running-app/preview', 'POST', {});
  assert.equal(missing.status, 400, 'missing preview recipe is a client error');
  assert.match(
    missing.data.error,
    /Provide a recipe object/,
    'missing preview recipe explains the required object',
  );
});
