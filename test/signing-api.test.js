import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { signingDefaults } from '../server/domain.js';
import { tempDir } from './temp.js';
test('only administrators can select certificates and tenant signing snapshots survive operator edits', async () => {
  const checks = [],
    profile = { ...signingDefaults, enabled: true, certificateThumbprint: 'A'.repeat(40) };
  const runner = async (_root, action, input) => {
    checks.push({ action, input });
    if (action === 'SigningCertificates') return { certificates: [] };
    if (action === 'ValidateSigning') {
      if (input.certificateThumbprint.startsWith('B')) throw Error('Certificate expired');
      return { valid: true };
    }
    throw Error('Unexpected action');
  };
  const { app, store } = createApplication({
    dataDir: tempDir('factory-signing-api-'),
    password: 'Admin signing test 2026',
    runner,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const request = async (path, method = 'GET', body) => {
    const r = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = async (username, password) => {
    const r = await request('/login', 'POST', { username, password });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  try {
    await login('admin', 'Admin signing test 2026');
    assert.equal((await request('/tenants/local/signing/certificates')).status, 200);
    assert.equal((await request('/tenants/local/signing', 'PUT', profile)).status, 200);
    assert.equal(
      (
        await request('/tenants/local/signing', 'PUT', {
          ...profile,
          certificateThumbprint: 'B'.repeat(40),
        })
      ).status,
      400,
    );
    assert.deepEqual(store.get('tenant', 'local').settings.codeSigning, profile);
    await request('/users', 'POST', {
      username: 'operator',
      name: 'Local operator',
      password: 'Operator signing test 2026',
      role: 'operator',
      tenantIds: ['local'],
    });
    await login('operator', 'Operator signing test 2026');
    for (const [path, method, body] of [
      ['/signing/certificates', 'GET'],
      ['/signing/validate', 'POST', profile],
      ['/signing', 'PUT', signingDefaults],
    ])
      assert.equal((await request('/tenants/local' + path, method, body)).status, 403);
    const settings = { ...store.get('tenant', 'local').settings };
    delete settings.codeSigning;
    settings.companyName = 'Changed by operator';
    assert.equal((await request('/tenants/local/settings', 'PUT', settings)).status, 200);
    assert.deepEqual(store.get('tenant', 'local').settings.codeSigning, profile);
    assert.equal(
      (
        await request('/tenants/local/settings', 'PUT', {
          ...settings,
          codeSigning: signingDefaults,
        })
      ).status,
      403,
    );
    const recipe = store.all('recipe', 'local')[0];
    store.put('release', {
      id: `local:${recipe.id}`,
      tenantId: 'local',
      version: '1.2.3',
      checkedAt: new Date().toISOString(),
    });
    const build = await request(`/tenants/local/recipes/${recipe.id}/build`, 'POST', {});
    assert.deepEqual(build.data.payload.settings.codeSigning, profile);
    await login('admin', 'Admin signing test 2026');
    await request('/tenants/local/signing', 'PUT', signingDefaults);
    assert.deepEqual(store.get('job', build.data.id).payload.settings.codeSigning, profile);
    assert.equal(checks.filter((c) => c.action === 'ValidateSigning').length, 2);
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});
