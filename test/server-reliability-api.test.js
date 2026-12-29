import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

async function fixture(t, options = {}) {
  const password = 'testing password 123',
    now = Date.parse('2026-11-01T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const { app, store } = createApplication({
    dataDir: tempDir('server-reliability-'),
    password,
    now: () => now,
    ...options,
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`,
    login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password }),
    }),
    headers = {
      cookie: login.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': (await login.json()).csrf,
      'content-type': 'application/json',
    };
  return {
    store,
    request: async (path, method = 'GET', body) => {
      const response = await fetch(base + path, { method, headers, body });
      return { status: response.status, body: await response.json() };
    },
  };
}

test('a programming error in a route returns a reference and records its stack frames', async (t) => {
  const sensitive = 'private request data',
    graph = {
      request: async () => {
        throw new TypeError(sensitive);
      },
    };
  const { store, request } = await fixture(t, { graph });
  store.put('publication', { id: 'upload', tenantId: 'local', appId: 'app' });
  const logged = t.mock.method(console, 'error', () => {});
  const response = await request('/tenants/local/publications/upload/report?token=query-value');
  assert.equal(response.status, 500);
  assert.match(response.body.reference, /^[a-f0-9]{8}$/);
  assert.deepEqual(response.body, {
    error: `The console hit an internal error. Reference ${response.body.reference}.`,
    reference: response.body.reference,
  });
  assert.equal(logged.mock.callCount(), 1);
  const entry = JSON.stringify(logged.mock.calls[0].arguments);
  assert.ok(entry.includes(response.body.reference));
  assert.ok(entry.includes('GET'));
  assert.ok(entry.includes('/publications/:id/report'));
  assert.ok(entry.includes('local'));
  assert.match(entry, /at .*server-reliability-api\.test\.js/);
  assert.ok(!entry.includes(sensitive));
  assert.ok(!entry.includes('query-value'));
});

test('operator errors, explicit input errors, Zod errors and malformed JSON keep their responses', async (t) => {
  let error = new Error('operator-readable text');
  const { store, request } = await fixture(t, {
    graph: {
      request: async () => {
        throw error;
      },
    },
  });
  store.put('publication', { id: 'upload', tenantId: 'local', appId: 'app' });
  const logged = t.mock.method(console, 'error', () => {});
  const route = '/tenants/local/publications/upload/report';
  assert.deepEqual(await request(route), { status: 400, body: { error: error.message } });
  error = Object.assign(new TypeError('explicit input error'), { status: 422 });
  assert.deepEqual(await request(route), { status: 422, body: { error: error.message } });
  error = Object.assign(new RangeError('legacy input error'), { statusCode: 409 });
  assert.deepEqual(await request(route), { status: 400, body: { error: error.message } });
  const socketError = Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
    fetchError = new TypeError('fetch failed', { cause: socketError });
  error = fetchError;
  assert.deepEqual(await request(route), { status: 400, body: { error: 'fetch failed' } });
  error = new TypeError('request interrupted', {
    cause: new Error('wrapper', { cause: socketError }),
  });
  assert.deepEqual(await request(route), { status: 400, body: { error: 'request interrupted' } });
  error = new SyntaxError('request interrupted while decoding', { cause: fetchError });
  assert.deepEqual(await request(route), {
    status: 400,
    body: { error: 'request interrupted while decoding' },
  });
  assert.deepEqual(await request('/tenants/local/rings', 'PUT', '{}'), {
    status: 400,
    body: { error: ': Expected array, received object' },
  });
  const malformed = await request('/tenants/local/rings', 'PUT', '{');
  assert.equal(malformed.status, 400);
  assert.equal(typeof malformed.body.error, 'string');
  assert.equal(malformed.body.reference, undefined);
  assert.equal(logged.mock.callCount(), 0);
});

test('client-secret token outages and proxy HTML give readable Graph errors through a route', async (t) => {
  const { store, request } = await fixture(t);
  const secret = 'fixture-secret-never-returned',
    token = 'fixture-token-never-returned';
  const tenant = await request(
    '/tenants',
    'POST',
    JSON.stringify({
      name: 'Test customer',
      directoryId: '11111111-2222-4333-8444-666666666666',
      clientId: '11111111-2222-4333-8444-555555555555',
      authType: 'secret',
      clientSecret: secret,
    }),
  );
  assert.equal(tenant.status, 201);
  store.put('publication', { id: 'upload', tenantId: tenant.body.id, appId: 'app' });
  const localFetch = globalThis.fetch,
    logged = t.mock.method(console, 'error', () => {});
  let proxy = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const host = new URL(url).hostname;
    if (host === '127.0.0.1') return localFetch(url, options);
    assert.equal(host, 'login.microsoftonline.com');
    if (!proxy)
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error(`connection failed ${secret}`), { code: 'ENOTFOUND' }),
      });
    return new Response(`<html>proxy ${secret} ${token}</html>`, { status: 502 });
  });
  const route = `/tenants/${tenant.body.id}/publications/upload/report`;
  assert.deepEqual(await request(route), {
    status: 400,
    body: {
      error: 'Could not reach the Microsoft identity platform because the network request failed.',
      code: 'GRAPH_NETWORK',
    },
  });
  proxy = true;
  assert.deepEqual(await request(route), {
    status: 400,
    body: {
      error: 'Microsoft identity platform returned non-JSON (502).',
      code: 'GRAPH_NON_JSON',
    },
  });
  assert.equal(logged.mock.callCount(), 0);
});

test('customer ring templates protect only automatic rings policies that inherit them', async (t) => {
  const { store, request } = await fixture(t);
  const [first, second] = store.all('recipe', 'local'),
    ring = {
      name: 'Pilot',
      target: 'allDevices',
      intent: 'required',
      delayHours: 0,
      requireApproval: false,
      deadlineDays: 0,
    },
    available = {
      ...ring,
      target: 'groups',
      groupIds: ['12345678-1234-4234-8234-123456789abc'],
      intent: 'available',
    },
    put = (ring) => request('/tenants/local/rings', 'PUT', JSON.stringify([ring])),
    policy = (recipeId, extra) =>
      store.put('subscription', {
        id: `local:${recipeId}`,
        tenantId: 'local',
        recipeId,
        enabled: true,
        autoPublish: true,
        assignmentMode: 'rings',
        ...extra,
      });
  policy(first.id, { rings: null, assignmentMode: undefined });
  policy(second.id, {});
  const saved = await put(ring);
  assert.equal(saved.status, 200);
  const refused = await put(available);
  assert.equal(refused.status, 400);
  assert.match(
    refused.body.error,
    /Automatic update rollouts need Required assignment rings.*2 applications/,
  );
  assert.deepEqual(store.get('ringTemplate', 'local'), saved.body);
  const saveProfile = (ring) =>
    request(`/tenants/local/recipes/${first.id}/rings`, 'PUT', JSON.stringify({ rings: [ring] }));
  assert.equal((await saveProfile(available)).status, 400);
  const profile = await saveProfile(ring);
  assert.equal(profile.status, 200);
  assert.equal(profile.body.assignmentMode, 'rings');
  policy(second.id, { assignmentMode: 'direct' });
  store.put('subscription', {
    id: 'another-customer:profile',
    tenantId: 'another-customer',
    recipeId: 'profile',
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
  });
  assert.equal((await put(available)).status, 200);
  policy(second.id, { enabled: false, autoBuild: true });
  assert.equal((await put(available)).status, 200);
  assert.equal(store.get('ringTemplate', 'local').rings[0].intent, 'available');
  store.put('tenant', {
    ...store.get('tenant', 'local'),
    directoryId: '12345678-1234-4234-8234-123456789abc',
  });
  const reenabled = await request(
    `/tenants/local/recipes/${second.id}/subscription`,
    'PUT',
    JSON.stringify({ enabled: true, autoBuild: true, autoPublish: true, assignmentMode: 'rings' }),
  );
  assert.equal(reenabled.status, 400);
  assert.match(reenabled.body.error, /Required assignment rings/);
  assert.equal(store.get('subscription', `local:${second.id}`).enabled, false);
});

test('an authenticated source check keeps its origin in job responses', async (t) => {
  const { store, request } = await fixture(t);
  const [recipe] = store.all('recipe', 'local');
  const created = await request(`/tenants/local/recipes/${recipe.id}/discover`, 'POST');
  assert.equal(created.status, 202);
  assert.equal(created.body.origin, 'operator');
  const detail = await request(`/tenants/local/jobs/${created.body.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.origin, 'operator');
  const state = await request('/tenants/local/state');
  assert.equal(state.status, 200);
  assert.equal(state.body.job.find((job) => job.id === created.body.id).origin, 'operator');
});
