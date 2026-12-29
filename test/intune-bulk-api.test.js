import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { profileFixture } from './profile-fixture.js';

test('several app assignments queue independently while duplicate and active rollout guards still apply', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const tenant = f.store.put('tenant', {
    ...f.store.get('tenant', 'local'),
    directoryId: randomUUID(),
  });
  const apps = Array.from({ length: 3 }, (_, i) =>
    f.graph.add(tenant.id, randomUUID(), 'Bulk app ' + i),
  );
  const body = {
    target: 'groups',
    groupIds: [randomUUID()],
    excludeGroupIds: [],
    intent: 'required',
    deadlineDays: 0,
  };
  for (const app of apps) {
    const review = await f.api('/tenants/local/deployments/' + app.id);
    assert.equal(review.status, 200);
    assert.equal(review.data.id, app.id);
    const result = await f.api(
      '/tenants/local/deployments/' + app.id + '/assignments',
      'POST',
      body,
    );
    assert.equal(result.status, 202, JSON.stringify(result.data));
    assert.equal(result.data.payload.externalApp.appId, app.id);
  }
  assert.equal(f.store.all('job', 'local').filter((j) => j.kind === 'assign').length, 3);
  const duplicate = await f.api(
    '/tenants/local/deployments/' + apps[0].id + '/assignments',
    'POST',
    body,
  );
  assert.equal(duplicate.status, 409);
  const blocked = f.graph.add(tenant.id);
  f.store.put('rollout', { tenantId: tenant.id, appId: blocked.id, status: 'active' });
  assert.equal(
    (await f.api('/tenants/local/deployments/' + blocked.id + '/assignments', 'POST', body)).status,
    409,
  );
});

test('inventory reports known publication purpose separately from unknown external purpose', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const tenant = f.store.put('tenant', {
      ...f.store.get('tenant', 'local'),
      directoryId: randomUUID(),
    }),
    recipe = f.store.all('recipe', 'local')[0],
    install = f.graph.add(tenant.id),
    update = f.graph.add(tenant.id),
    external = f.graph.add(tenant.id);
  for (const [app, updatesOnly] of [
    [install, false],
    [update, true],
  ])
    f.store.put('publication', {
      tenantId: tenant.id,
      recipeId: recipe.id,
      appId: app.id,
      updatesOnly,
      installContext: 'system',
    });
  const result = await f.api('/tenants/local/deployments');
  assert.equal(result.status, 200);
  assert.equal(result.data.apps.find((a) => a.id === install.id).updatesOnly, false);
  assert.equal(result.data.apps.find((a) => a.id === update.id).updatesOnly, true);
  assert.equal(result.data.apps.find((a) => a.id === external.id).updatesOnly, undefined);
});
