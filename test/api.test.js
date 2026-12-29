import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';
test('authentication, CSRF, credential redaction and tenant boundaries', async () => {
  const { app, store } = createApplication({
    dataDir: tempDir('factory-test-'),
    password: 'testing password 123',
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const request = async (path, method = 'GET', body, csrfOverride = csrf) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrfOverride },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  try {
    const health = await request('/health');
    assert.equal(health.status, 200);
    assert.equal(
      health.data.version,
      JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
    );
    assert.equal((await request('/tenants')).status, 401);
    assert.equal((await request('/login', 'POST', { password: 'wrong' })).status, 401);
    const login = await request('/login', 'POST', { password: 'testing password 123' });
    cookie = login.headers.get('set-cookie').split(';')[0];
    csrf = login.data.csrf;
    assert.match(cookie, /factory_session=/);
    const input = {
      name: 'Customer A',
      directoryId: '11111111-2222-4333-8444-666666666666',
      clientId: '11111111-2222-4333-8444-555555555555',
      authType: 'secret',
      clientSecret: 'never-expose-this',
    };
    assert.equal((await request('/tenants', 'POST', input, 'bad')).status, 403);
    const created = await request('/tenants', 'POST', input);
    assert.equal(created.status, 201);
    assert.equal(created.data.secretEncrypted, undefined);
    assert.equal(created.data.clientSecret, undefined);
    const id = created.data.id;
    assert.ok(store.get('tenant', id).secretEncrypted);
    const other = await request('/tenants', 'POST', {
      ...input,
      name: 'Customer B',
      directoryId: '04943e0e-f207-4b78-b831-94895df8d9fc',
    });
    const recipe = store.all('recipe', 'local')[0];
    assert.equal(
      (await request(`/tenants/${id}/recipes/${recipe.id}/discover`, 'POST', {})).status,
      404,
    );
    assert.equal((await request(`/tenants/${other.data.id}/state`)).data.recipe.length, 0);
    assert.equal((await request('/tenants', 'POST', input)).status, 400);
    assert.equal((await request('/tenants/no-such-tenant/state')).status, 404);
    assert.equal((await request(`/tenants/${id}/settings`, 'PUT', {})).status, 400);
    const state = await request('/tenants/local/state');
    assert.equal(state.status, 200);
    assert.ok(state.data.recipe.length > 0);
    await request('/logout', 'POST', {});
    assert.equal((await request('/tenants')).status, 401);
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});

test('customer state carries summaries; record detail and branding images are fetched on demand', async () => {
  const { app, store } = createApplication({
    dataDir: tempDir('factory-state-'),
    password: 'testing password 123',
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const request = async (path, method = 'GET', body) => {
    const response = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json() };
  };
  try {
    const raw = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'testing password 123' }),
    });
    cookie = raw.headers.get('set-cookie').split(';')[0];
    csrf = (await raw.json()).csrf;

    const fat = 'x'.repeat(5000);
    store.put('build', {
      id: 'build-1',
      tenantId: 'local',
      recipeId: 'recipe-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      release: { version: '1.0' },
      settings: { psadtBranding: { logoBase64: fat } },
      recipe: {
        id: 'recipe-1',
        name: 'App',
        profileName: 'Default',
        architecture: 'x64',
        notes: fat,
      },
      sourceManifest: ['a', 'b', 'c'],
      generatedScripts: { Deploy: fat },
    });
    store.put('job', {
      id: 'job-1',
      tenantId: 'local',
      status: 'completed',
      createdAt: '2026-01-01T00:00:00.000Z',
      payload: {
        recipeId: 'recipe-1',
        guidedId: 'guided-1',
        campaignId: 'campaign-1',
        manifest: fat,
        inheritance: { plan: fat },
        externalApp: { name: 'Vendor app', icon: fat },
      },
      result: {
        version: '1.0',
        buildJobId: 'build-job',
        assignmentJobId: 'assign-job',
        log: fat,
        removed: 2,
        warnings: ['Grant a permission.'],
        iconFallback: 'The installer icon was used.',
      },
    });

    const state = (await request('/tenants/local/state')).data;
    const build = state.build.find((b) => b.id === 'build-1'),
      job = state.job.find((j) => j.id === 'job-1');
    // Detail that only one view renders must not travel with every record.
    for (const field of ['settings', 'sourceManifest', 'generatedScripts'])
      assert.equal(build[field], undefined, field);
    assert.equal(build.sourceManifestFiles, 3);
    assert.deepEqual(Object.keys(build.recipe).sort(), [
      'architecture',
      'id',
      'name',
      'profileName',
    ]);
    assert.equal(job.payload.manifest, undefined);
    assert.equal(job.payload.recipeId, 'recipe-1');
    assert.equal(job.result.log, undefined);
    assert.equal(job.result.version, '1.0');
    // What the job history puts into words travels with the summary; the bulk behind it does not.
    assert.deepEqual(
      [
        job.payload.inheritance,
        job.payload.externalApp,
        job.result.removed,
        job.result.warnings,
        job.result.iconFallback,
      ],
      [true, { name: 'Vendor app' }, 2, ['Grant a permission.'], 'The installer icon was used.'],
    );
    assert.ok(
      JSON.stringify([build, job]).length < 2000,
      'summaries must not carry the fat fields',
    );

    // The full records remain available to the views that show them.
    assert.equal(
      (await request('/tenants/local/builds/build-1')).data.settings.psadtBranding.logoBase64
        .length,
      5000,
    );
    assert.equal((await request('/tenants/local/jobs/job-1')).data.payload.manifest.length, 5000);
    assert.equal((await request('/tenants/local/builds/missing')).status, 404);

    const tenant = store.get('tenant', 'local');
    store.put('tenant', {
      ...tenant,
      settings: { ...tenant.settings, psadtBranding: { logoBase64: fat, dialogStyle: 'Fluent' } },
    });
    for (const payload of [
      (await request('/tenants')).data.find((t) => t.id === 'local'),
      (await request('/tenants/local/state')).data.tenant,
    ]) {
      assert.equal(payload.settings.psadtBranding.logoBase64, undefined);
      assert.equal(payload.settings.psadtBranding.dialogStyle, 'Fluent');
      assert.deepEqual(payload.brandingImages, ['logoBase64']);
    }
    assert.equal((await request('/tenants/local/psadt-branding')).data.logoBase64.length, 5000);
  } finally {
    server.close();
    store.close();
  }
});
