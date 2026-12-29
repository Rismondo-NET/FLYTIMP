import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';

test('attention, update policy, permission and status routes require sign-in, CSRF, an operator role and customer access', async () => {
  const f = await packageRevisionFixture(),
    password = 'Fixture password 2026!';
  const c = createApplication({
      store: f.store,
      dataDir: f.data,
      graph: f.graph,
      runner: f.runner,
      password,
      statusAutomationOptions: { reconcileMs: 0 },
    }),
    server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api`,
      customer = `/tenants/${f.tenant.id}`;
    const other = f.store.put('tenant', {
      id: 'other-customer',
      name: 'Other customer',
      directoryId: randomUUID(),
      connectionStatus: 'connected',
    });
    f.store.put('user', {
      id: 'reader',
      name: 'Reader',
      role: 'viewer',
      tenantIds: [f.tenant.id],
      passwordHash: passwordHash(password),
    });
    f.store.put('user', {
      id: 'scoped',
      name: 'Scoped operator',
      role: 'operator',
      tenantIds: [f.tenant.id],
      passwordHash: passwordHash(password),
    });
    const login = async (username) => {
      const r = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      assert.equal(r.status, 200);
      const cookie = r.headers.get('set-cookie').split(';')[0],
        session = await (await fetch(base + '/session', { headers: { cookie } })).json();
      return { cookie, 'X-CSRF-Token': session.csrf, 'Content-Type': 'application/json' };
    };
    const call = async (headers, path, method = 'GET', body) => {
      const r = await fetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };
    assert.equal((await call({}, customer + '/attention')).status, 401);
    const [admin, reader, scoped] = [
      await login('admin'),
      await login('reader'),
      await login('scoped'),
    ];

    const state = await call(reader, customer + '/state');
    assert.equal(state.status, 200);
    assert.ok(state.data.updatePolicies[f.recipe.id]);
    assert.ok(Array.isArray(state.data.deviceStatus));
    assert.equal(state.data.statusAutomation.enabled, true);
    assert.ok(state.data.permissions.results.length);
    assert.equal((await call(reader, customer + '/attention')).status, 200);
    assert.equal(
      (await call(reader, `${customer}/recipes/${f.recipe.id}/update-policy`)).status,
      200,
    );

    const retention = `${customer}/recipes/${f.recipe.id}/intune-retention`,
      directory = { expectedDirectoryId: f.tenant.directoryId };
    assert.equal((await call({}, retention)).status, 401);
    assert.equal((await call(reader, retention)).data.policy.enabled, false);
    const retentionInput = {
      ...directory,
      enabled: true,
      keepVersions: 2,
      minAgeDays: 7,
      revision: 0,
    };
    assert.equal((await call(reader, retention, 'PUT', retentionInput)).status, 403);
    assert.equal(
      (
        await call(
          { cookie: scoped.cookie, 'Content-Type': 'application/json' },
          retention,
          'PUT',
          retentionInput,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await call(scoped, retention, 'PUT', {
          ...retentionInput,
          expectedDirectoryId: 'different',
        })
      ).status,
      409,
    );
    assert.equal((await call(scoped, retention, 'PUT', retentionInput)).status, 200);
    assert.equal((await call(scoped, retention, 'PUT', retentionInput)).status, 409);
    const plan = await call(scoped, retention + '/preview', 'POST', directory);
    assert.equal(plan.status, 200);
    const enable = { ...directory, revision: plan.data.revision, confirm: true };
    assert.equal((await call(reader, retention + '/automation', 'POST', enable)).status, 403);
    assert.equal(
      (await call(scoped, retention + '/automation', 'POST', { ...enable, confirm: false })).status,
      400,
    );
    assert.equal((await call(scoped, retention + '/automation', 'POST', enable)).status, 200);
    assert.equal((await call(reader, retention + '/automation', 'DELETE', directory)).status, 403);
    assert.equal(
      (await call(scoped, retention + '/automation', 'DELETE', directory)).data.enabled,
      false,
    );
    assert.equal(
      (await call(scoped, `/tenants/${other.id}/recipes/${f.recipe.id}/intune-retention`)).status,
      404,
    );
    assert.equal(
      (await call(scoped, `${customer}/recipes/${randomUUID()}/intune-retention`)).status,
      404,
    );
    assert.equal(
      (await call(reader, `${customer}/recipes/${f.recipe.id}/inheritance-preview`)).status,
      200,
    );
    assert.equal(
      (await call(scoped, `/tenants/${other.id}/recipes/${f.recipe.id}/inheritance-preview`))
        .status,
      404,
    );

    const policy = { mode: 'check', expectedUpdatedAt: null };
    assert.equal(
      (await call(reader, `${customer}/recipes/${f.recipe.id}/update-policy`, 'PUT', policy))
        .status,
      403,
    );
    assert.equal(
      (
        await call(
          { cookie: admin.cookie, 'Content-Type': 'application/json' },
          `${customer}/recipes/${f.recipe.id}/update-policy`,
          'PUT',
          policy,
        )
      ).status,
      403,
    );
    const saved = await call(
      scoped,
      `${customer}/recipes/${f.recipe.id}/update-policy`,
      'PUT',
      policy,
    );
    assert.equal(saved.status, 200, saved.data.error);
    assert.equal(saved.data.policy.mode, 'check');
    assert.equal(
      (await call(scoped, `${customer}/recipes/${f.recipe.id}/update-policy`, 'PUT', policy))
        .status,
      409,
      'a stale policy review is refused',
    );
    assert.equal(
      (
        await call(scoped, `${customer}/recipes/${f.recipe.id}/update-policy/pause`, 'POST', {
          paused: true,
          expectedUpdatedAt: saved.data.updatedAt,
        })
      ).status,
      200,
    );

    assert.equal(
      (
        await call(reader, customer + '/status-automation', 'PUT', {
          enabled: false,
          intervalHours: 24,
          expectedDirectoryId: f.tenant.directoryId,
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await call(scoped, customer + '/status-automation', 'PUT', {
          enabled: false,
          intervalHours: 24,
          expectedDirectoryId: randomUUID(),
        })
      ).status,
      409,
    );
    const status = await call(scoped, customer + '/status-automation', 'PUT', {
      enabled: false,
      intervalHours: 24,
      expectedDirectoryId: f.tenant.directoryId,
    });
    assert.equal(status.status, 200);
    assert.equal(status.data.enabled, false);

    // Bulk actions and saved views follow the same roles as the per-application actions.
    assert.equal(
      (
        await call(reader, customer + '/applications/bulk', 'POST', {
          action: 'check',
          recipeIds: [f.recipe.id],
        })
      ).status,
      403,
    );
    const bulk = await call(scoped, customer + '/applications/bulk', 'POST', {
      action: 'check',
      recipeIds: [f.recipe.id],
    });
    assert.equal(bulk.status, 200, bulk.data.error);
    assert.equal(bulk.data.changed, 1);
    assert.equal(
      (
        await call(scoped, customer + '/applications/bulk', 'POST', {
          action: 'policy',
          recipeIds: [f.recipe.id],
          mode: 'current',
        })
      ).status,
      400,
    );
    const view = await call(scoped, customer + '/applications/views', 'PUT', {
      name: 'Daily',
      view: { query: '', source: 'all', automation: 'update', sort: 'name' },
    });
    assert.equal(view.status, 200);
    assert.equal((await call(scoped, customer + '/applications/views')).data.views.length, 1);
    assert.equal(
      (await call(admin, customer + '/applications/views')).data.views.length,
      0,
      'saved views belong to one operator',
    );
    assert.equal(
      (
        await call(
          scoped,
          customer + '/applications/views/' + encodeURIComponent(view.data.id),
          'DELETE',
        )
      ).status,
      200,
    );
    // Risk findings are readable per customer; the feeds themselves are an administrator setting.
    const risk = await call(reader, customer + '/risk');
    assert.equal(risk.status, 200);
    assert.equal(risk.data.enabled, false);
    assert.equal(
      (await call(scoped, '/risk', 'PUT', { enabled: true, intervalHours: 24 })).status,
      403,
      'only an administrator changes the feeds',
    );
    assert.equal(
      (
        await call({ cookie: admin.cookie, 'Content-Type': 'application/json' }, '/risk', 'PUT', {
          enabled: true,
          intervalHours: 24,
        })
      ).status,
      403,
      'CSRF is required',
    );
    assert.equal(
      (await call(admin, '/risk', 'PUT', { enabled: true, intervalHours: 24 })).status,
      200,
    );
    assert.equal((await call(scoped, `/tenants/${other.id}/risk`)).status, 404);
    assert.equal((await call(reader, customer + '/permissions/check', 'POST', {})).status, 403);
    assert.equal(
      (await call(scoped, `/tenants/${other.id}/permissions`)).status,
      404,
      'other customers are not visible',
    );
    assert.equal((await call(scoped, `/tenants/${other.id}/attention`)).status, 404);
    f.store.put('recipe', {
      id: 'other-app',
      tenantId: other.id,
      name: 'Other',
      publisher: 'Vendor',
    });
    f.store.put('riskFeed', {
      id: 'nvd:cpe:2.3:a:private:product',
      error: 'Other customer private product',
    });
    f.store.put('riskRun', {
      id: 'last',
      at: new Date().toISOString(),
      errors: ['Other customer private product'],
      nvd: 999,
    });
    const scopedRisk = (await call(reader, customer + '/risk')).data;
    assert.doesNotMatch(
      JSON.stringify(scopedRisk),
      /Other customer private product|vendor\|other|"nvd":999/,
    );
    assert.equal((await call(reader, customer + '/risk/mappings')).status, 200);
    const mapping = {
      key: scopedRisk.products[0].key,
      identity: { label: 'Reviewed app', cpe: 'cpe:2.3:a:fixture:application' },
      expectedDirectoryId: f.tenant.directoryId,
      expectedUpdatedAt: null,
      confirm: true,
    };
    assert.equal((await call(reader, customer + '/risk/mapping', 'PUT', mapping)).status, 403);
    assert.equal(
      (
        await call(
          { cookie: scoped.cookie, 'Content-Type': 'application/json' },
          customer + '/risk/mapping',
          'PUT',
          mapping,
        )
      ).status,
      403,
    );
    assert.equal(
      (await call(scoped, customer + '/risk/mapping', 'PUT', { ...mapping, key: 'vendor|other' }))
        .status,
      404,
    );
    assert.equal(
      (
        await call(scoped, customer + '/risk/mapping', 'PUT', {
          ...mapping,
          expectedDirectoryId: 'different',
        })
      ).status,
      409,
    );
    assert.equal((await call(scoped, customer + '/risk/mapping', 'PUT', mapping)).status, 200);
    assert.equal((await call(scoped, customer + '/risk/mapping', 'PUT', mapping)).status, 409);
    assert.equal(f.store.all('riskMapping', other.id).length, 0);
    f.store.put('job', {
      id: 'other-job',
      tenantId: other.id,
      kind: 'discover',
      status: 'failed',
      payload: { recipeId: 'other-app' },
      finishedAt: new Date().toISOString(),
    });
    assert.equal(
      (await call(scoped, '/attention')).data.items.some((i) => i.customerId === other.id),
      false,
    );
    assert.equal(
      (await call(admin, '/attention')).data.items.some((i) => i.customerId === other.id),
      true,
    );
  } finally {
    await new Promise((r) => server.close(r));
    f.store.close();
  }
});
