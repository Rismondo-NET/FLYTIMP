import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { deviceReportingFixture } from './device-reporting-fixture.js';
import { tempDir } from './temp.js';

const password = 'Fixture admin password 2026';
const START = Date.parse('2026-10-02T12:00:00Z');

async function open(t, dir) {
  const fake = deviceReportingFixture(),
    c = createApplication({
      dataDir: dir,
      password,
      graph: fake.graph,
      deviceReportingOptions: fake.options,
      managementRemovalOptions: { now: () => Date.now() },
    }),
    server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    c.store.close();
  };
  t.after(close);
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api` + path, {
      method,
      headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: r.status, data, headers: r.headers };
  };
  const login = async (id = 'admin') => {
    cookie = '';
    const r = await api('/login', 'POST', { username: id, password });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  const signOut = () => (cookie = '');
  return { ...c, api, login, signOut, close };
}
async function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const dir = tempDir('console-revision-');
  const c = await open(t, dir);
  await c.login();
  return { ...c, dir };
}
const revision = async (c, tenant = 'local') => {
  const r = await c.api(`/tenants/${tenant}/console-revision`);
  assert.equal(r.status, 200);
  return r.data.revision;
};

test('console revision requires a session and the same customer access as the state read', async (t) => {
  const c = await fixture(t);
  c.store.put('user', {
    id: 'scoped',
    name: 'Scoped',
    role: 'operator',
    tenantIds: ['local'],
    passwordHash: passwordHash(password),
  });
  c.store.put('tenant', { id: 'other', name: 'Other', directoryId: 'dir-other' });
  c.signOut();
  assert.equal((await c.api('/tenants/local/console-revision')).status, 401);
  assert.equal((await c.api('/tenants/local/state')).status, 401);
  await c.login('admin');
  assert.equal((await c.api('/tenants/other/console-revision')).status, 200);
  await c.login('scoped');
  for (const tenant of ['other', 'missing']) {
    const gate = await c.api(`/tenants/${tenant}/console-revision`),
      state = await c.api(`/tenants/${tenant}/state`);
    assert.equal(gate.status, 404);
    assert.equal(gate.status, state.status);
    assert.deepEqual(gate.data, state.data);
  }
  assert.equal((await c.api('/tenants/local/console-revision')).status, 200);
  const post = await c.api('/tenants/local/console-revision', 'POST', {});
  assert.notEqual(post.status, 200, 'read only');
});

test('console revision is an opaque no-store string and reads no records', async (t) => {
  const c = await fixture(t);
  const reads = [];
  for (const method of [
    'all',
    'overviews',
    'buildsForRecipe',
    'scoped',
    'reportHistory',
    'events',
  ]) {
    const original = c.store[method].bind(c.store);
    c.store[method] = (...args) => (reads.push(method), original(...args));
  }
  const original = c.store.get.bind(c.store);
  c.store.get = (kind, ...rest) => (reads.push('get:' + kind), original(kind, ...rest));
  const r = await c.api('/tenants/local/console-revision');
  assert.equal(r.status, 200);
  assert.match(r.data.revision, /^[\w-]{8,}\.\d+$/);
  assert.deepEqual(Object.keys(r.data), ['revision']);
  assert.match(r.headers.get('cache-control'), /no-store/);
  // Only the authentication path reads records: session, operator, customer and login policy.
  assert.deepEqual(
    [...new Set(reads)].sort(),
    ['get:authPolicy', 'get:session', 'get:tenant', 'get:user'].sort(),
  );
});

test('the revision of a scoped console follows changes in every customer its fleet can show', async (t) => {
  const c = await fixture(t);
  c.store.put('tenant', { id: 'other', name: 'Other' });
  for (const [id, tenantIds] of [
    ['fleet', ['local', 'other']],
    ['scoped', ['local']],
    ['wildcard', ['*']],
  ]) {
    c.store.put('user', {
      id,
      name: id,
      role: 'operator',
      tenantIds,
      passwordHash: passwordHash(password),
    });
  }
  for (const user of ['admin', 'fleet', 'wildcard', 'scoped']) {
    await c.login(user);
    const before = await revision(c, 'local');
    c.store.put('job', {
      id: user,
      tenantId: 'other',
      kind: 'build',
      status: 'queued',
      payload: { recipeId: 'fleet-fixture' },
    });
    assert.equal((await revision(c, 'local')) === before, user === 'scoped', user);
    const { status, data } = await c.api('/msp');
    assert.equal(status, 200);
    assert.equal(
      data.customers.some((customer) => customer.id === 'other'),
      user !== 'scoped',
    );
  }
});

test('console revision is stable while idle, including session touches and repeated reads', async (t) => {
  const c = await fixture(t);
  const first = await revision(c);
  assert.equal(await revision(c), first);
  await c.api('/tenants/local/state');
  await c.api('/tenants/local/jobs/activity');
  assert.equal(await revision(c), first, 'reads do not move it');
  // The session is touched once a minute; the revision request itself is such a request.
  const sessions = c.store.revisions(['session']);
  t.mock.timers.tick(5 * 60000);
  assert.equal(await revision(c), first);
  assert.notEqual(c.store.revisions(['session']), sessions, 'the session was in fact written');
  // Platform audits without a customer (scheduler failures) are not in the state read.
  c.store.audit('scheduler', '', 'control.failed', { error: 'x' });
  assert.equal(await revision(c), first);
});

test('console revision moves after any record the console can show changes', async (t) => {
  const c = await fixture(t);
  let last = await revision(c);
  const moved = async (label) => {
    const next = await revision(c);
    assert.notEqual(next, last, label);
    last = next;
  };
  const recipe = c.store.all('recipe', 'local')[0];
  c.store.put('recipe', { ...recipe, notes: 'changed' });
  await moved('record write');
  c.store.put('job', { id: 'job-1', tenantId: 'local', kind: 'build', status: 'queued' });
  await moved('job write');
  c.store.put('job', { id: 'job-1', tenantId: 'local', kind: 'build', status: 'running' });
  await moved('job update');
  c.store.remove('job', 'job-1');
  await moved('record removal');
  c.store.audit('admin', 'local', 'settings.updated', {});
  await moved('customer audit event, which the state read returns');
  assert.equal(await revision(c), last);
  c.store.transaction(() => c.store.put('job', { id: 'job-2', tenantId: 'local', kind: 'build' }));
  await moved('committed transaction');
  const before = last;
  assert.throws(() =>
    c.store.transaction(() => {
      c.store.put('job', { id: 'job-3', tenantId: 'local', kind: 'build' });
      throw new Error('rollback');
    }),
  );
  assert.equal(await revision(c), before, 'a rolled-back write changed nothing');
});

test('console revision differs after a restart even if the counter is equal', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const dir = tempDir('console-revision-restart-');
  const first = await open(t, dir);
  await first.login();
  const a = await revision(first);
  await first.close();
  const second = await open(t, dir);
  await second.login();
  const b = await revision(second);
  assert.notEqual(a, b);
  assert.notEqual(a.split('.')[0], b.split('.')[0], 'the boot nonce differs');
});
