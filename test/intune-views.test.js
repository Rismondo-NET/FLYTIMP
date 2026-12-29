import test from 'node:test';
import assert from 'node:assert/strict';
import { IntuneViews } from '../server/intune-views.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';
import { join } from 'node:path';
import { profileFixture } from './profile-fixture.js';
import { passwordHash } from '../server/security.js';

test('Intune views validate filters, replace names and remain scoped to customer and operator', (t) => {
  const store = new Store(join(tempDir('intune-views-'), 'store.sqlite'));
  t.after(() => store.close());
  const views = new IntuneViews(store),
    customer = { id: 'a' },
    user = { id: 'admin' };
  const first = views.save(customer, user, {
    name: ' Unassigned ',
    view: { status: 'unassigned' },
  });
  const next = views.save(customer, user, {
    name: 'unassigned',
    view: { management: 'external', sort: 'version-desc' },
  });
  assert.equal(first.id, next.id);
  assert.equal(views.list(customer, user).length, 1);
  assert.equal(next.view.query, '');
  assert.deepEqual(views.list({ id: 'b' }, user), []);
  assert.deepEqual(views.list(customer, { id: 'other' }), []);
  assert.throws(() => views.remove({ id: 'b' }, user, first.id), { status: 404 });
  assert.throws(() => views.remove(customer, { id: 'other' }, first.id), { status: 404 });
  for (const view of [
    { status: 'wrong' },
    { sort: 'wrong' },
    { management: 'wrong' },
    { script: 'bad' },
  ])
    assert.throws(() => views.save(customer, user, { name: 'Invalid', view }));
  views.remove(customer, user, first.id);
  assert.equal(views.list(customer, user).length, 0);
});

test('saved views enforce the limit while allowing replacement at capacity', (t) => {
  const store = new Store(join(tempDir('intune-view-limit-'), 'store.sqlite'));
  t.after(() => store.close());
  const views = new IntuneViews(store),
    customer = { id: 'a' },
    user = { id: 'admin' };
  for (let i = 0; i < 20; i++) views.save(customer, user, { name: 'View ' + i, view: {} });
  assert.throws(() => views.save(customer, user, { name: 'Extra', view: {} }), /20 Intune views/);
  views.save(customer, user, { name: 'VIEW 0', view: { query: 'Chrome' } });
  assert.equal(views.list(customer, user).length, 20);
});

test('static views API works before app routes and rejects unauthorized writes', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const path = '/tenants/local/deployments/views';
  const saved = await f.api(path, 'PUT', { name: 'Review', view: { status: 'unknown' } });
  assert.equal(saved.status, 200);
  assert.ok(saved.data.id);
  const list = await f.api(path);
  assert.equal(list.status, 200);
  assert.equal(list.data.views.length, 1);
  f.store.put('user', {
    id: 'viewer',
    username: 'viewer',
    name: 'Viewer',
    role: 'viewer',
    tenantIds: ['local'],
    passwordHash: passwordHash('Isolated profiles fixture 2026'),
  });
  await f.login('viewer');
  assert.equal((await f.api(path)).data.views.length, 0);
  assert.equal((await f.api(path, 'PUT', { name: 'No', view: {} })).status, 403);
  assert.equal((await f.api(path + '/' + saved.data.id, 'DELETE')).status, 403);
  f.store.put('user', {
    id: 'operator',
    username: 'operator',
    name: 'Operator',
    role: 'operator',
    tenantIds: ['local'],
    passwordHash: passwordHash('Isolated profiles fixture 2026'),
  });
  await f.login('operator');
  assert.equal((await f.api(path + '/' + saved.data.id, 'DELETE')).status, 404);
  await f.login();
  assert.equal((await f.api(path + '/' + saved.data.id, 'DELETE')).status, 200);
});
