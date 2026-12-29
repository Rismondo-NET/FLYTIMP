import test from 'node:test';
import assert from 'node:assert/strict';
import { Graph, retryDelay } from '../server/graph.js';
import { encrypt } from '../server/security.js';

test('Graph keeps a valid cached token after 403 and refreshes it after 401', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const key = Buffer.alloc(32, 1),
    graph = new Graph('', key),
    tenant = {
      id: 'customer',
      directoryId: 'directory',
      updatedAt: new Date().toISOString(),
      secretEncrypted: encrypt('fixture-secret', key),
    },
    statuses = [403, 401, 200],
    used = [];
  let issued = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname === 'login.microsoftonline.com')
      return Response.json({ access_token: 'token-' + ++issued, expires_in: 3600 });
    used.push(options.headers.Authorization);
    return Response.json({}, { status: statuses.shift() });
  });
  await assert.rejects(graph.request(tenant, '/fixture'), { status: 403 });
  await graph.request(tenant, '/fixture');
  assert.deepEqual(used, ['Bearer token-1', 'Bearer token-1', 'Bearer token-2']);
});
test('a second 401 is a credentials failure after one token refresh', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const key = Buffer.alloc(32, 1);
  const graph = new Graph('', key);
  const tenant = {
    id: 'customer',
    directoryId: 'directory',
    secretEncrypted: encrypt('fixture', key),
  };
  let tokens = 0;
  const used = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (new URL(url).hostname === 'login.microsoftonline.com')
      return Response.json({ access_token: 'token-' + ++tokens, expires_in: 3600 });
    used.push(options.headers.Authorization);
    return Response.json({}, { status: 401 });
  });
  await assert.rejects(graph.request(tenant, '/fixture'), {
    code: 'GRAPH_AUTHENTICATION_FAILED',
    status: 401,
  });
  assert.deepEqual(used, ['Bearer token-1', 'Bearer token-2']);
});

test('403 replaces a cached token once it is older than the consent recheck window', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const key = Buffer.alloc(32, 2),
    graph = new Graph('', key),
    tenant = {
      id: 'fixture',
      directoryId: 'directory',
      updatedAt: '1',
      secretEncrypted: encrypt('secret', key),
    };
  let tokens = 0;
  t.mock.method(globalThis, 'fetch', async (url) =>
    String(url).includes('login.microsoftonline.com')
      ? Response.json({ access_token: 'fixture-' + ++tokens, expires_in: 3600 })
      : Response.json({ error: { code: 'Forbidden' } }, { status: 403 }),
  );
  for (let i = 0; i < 3; i++)
    await assert.rejects(graph.request(tenant, '/groups'), (e) => e.status === 403);
  assert.equal(tokens, 1, 'a fresh token is not replaced on every 403');
  assert.equal(graph.tokens.size, 1);
  t.mock.timers.tick(5 * 60 * 1000);
  await assert.rejects(graph.request(tenant, '/groups'), (e) => e.status === 403);
  assert.equal(graph.tokens.size, 0, 'an older token is dropped so consent is rechecked');
  await assert.rejects(graph.request(tenant, '/groups'), (e) => e.status === 403);
  assert.equal(tokens, 2);
});

for (const httpStatus of [403, 404, 502])
  test(`non-JSON ${httpStatus} carries diagnostic HTTP status without a Graph status`, async (t) => {
    const graph = new Graph('', '');
    graph.accessToken = async () => 'fixture-token';
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      return new Response('<html>gateway error</html>', { status: httpStatus });
    });
    await assert.rejects(
      graph.request({}, '/deviceAppManagement/mobileApps/app', 'DELETE', undefined, {
        beforeWrite: () => {},
      }),
      (error) => {
        assert.equal(error.code, 'GRAPH_NON_JSON');
        assert.equal(error.httpStatus, httpStatus);
        assert.equal('status' in error, false);
        return true;
      },
    );
    assert.equal(calls, 1);
  });

test('Graph rechecks write authorization after token acquisition', async (t) => {
  const graph = new Graph('', '');
  let cancelled = false,
    writes = 0;
  graph.accessToken = async () => {
    cancelled = true;
    return 'fixture-token';
  };
  t.mock.method(globalThis, 'fetch', async () => {
    writes++;
    return Response.json({});
  });
  await assert.rejects(
    graph.request(
      {},
      '/deviceAppManagement/mobileApps/app',
      'PATCH',
      {},
      {
        beforeWrite: () => {
          if (cancelled) throw Error('Cancelled');
        },
      },
    ),
    /Cancelled/,
  );
  assert.equal(writes, 0);
});

test('Graph never replays a throttled write and guards a later independent attempt', async (t) => {
  const graph = new Graph('', '');
  graph.accessToken = async () => 'fixture-token';
  let expired = false,
    writes = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    writes++;
    expired = true;
    return Response.json({}, { status: 429, headers: { 'retry-after': '0.001' } });
  });
  const remove = () =>
    graph.request({}, '/deviceAppManagement/mobileApps/app', 'DELETE', undefined, {
      beforeWrite: () => {
        if (expired) throw Error('Permit expired');
      },
    });
  await assert.rejects(remove(), { status: 429 });
  await assert.rejects(remove(), /Permit expired/);
  assert.equal(writes, 1);
});

test('Graph awaits asynchronous live checks on a later attempt after a throttle response', async (t) => {
  const graph = new Graph('', '');
  graph.accessToken = async () => 'fixture-token';
  let checks = 0,
    writes = 0,
    changed = false;
  t.mock.method(globalThis, 'fetch', async () => {
    writes++;
    changed = true;
    return Response.json({}, { status: 503, headers: { 'retry-after': '0.001' } });
  });
  const remove = () =>
    graph.request({}, '/deviceAppManagement/mobileApps/app', 'DELETE', undefined, {
      beforeWrite: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        checks++;
        if (changed) throw Error('Assignments changed');
      },
    });
  await assert.rejects(remove(), { status: 503 });
  await assert.rejects(remove(), /Assignments changed/);
  assert.equal(checks, 2);
  assert.equal(writes, 1);
});

test('Assignment writes forward cancellation through the actual Graph transport', async (t) => {
  const graph = new Graph('', '');
  graph.list = async () => [];
  let checks = 0,
    writes = 0;
  graph.accessToken = async () => 'fixture-token';
  t.mock.method(globalThis, 'fetch', async () => {
    writes++;
    return Response.json({ id: 'assignment' });
  });
  await assert.rejects(
    graph.ensureAssignment(
      {},
      'app',
      {
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
      },
      () => {
        if (++checks === 2) throw Error('Cancelled during token await');
      },
    ),
    /Cancelled/,
  );
  assert.equal(writes, 0);
  assert.equal(checks, 2);
});

test('Assignment live revalidation rejects authorization revoked during its awaited read', async (t) => {
  const graph = new Graph('', '');
  graph.accessToken = async () => 'fixture-token';
  let reads = 0,
    writes = 0,
    cancelled = false;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method === 'GET') {
      if (++reads > 1) cancelled = true;
      return Response.json({ value: [] });
    }
    writes++;
    return Response.json({ id: 'assignment' });
  });
  await assert.rejects(
    graph.ensureAssignment(
      {},
      'app',
      {
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
      },
      () => {
        if (cancelled) throw Error('Cancelled during live assignment read');
      },
      () => {},
    ),
    /Cancelled during live assignment read/,
  );
  assert.equal(writes, 0);
});

test('Assignment writes without live revalidation retain a single assignment collection request', async (t) => {
  const graph = new Graph('', '');
  graph.accessToken = async () => 'fixture-token';
  let reads = 0,
    writes = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    if (options.method === 'GET') {
      reads++;
      return Response.json({ value: [] });
    }
    writes++;
    return Response.json({ id: 'assignment' });
  });
  const result = await graph.ensureAssignment(
    {},
    'app',
    {
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
    },
    () => {},
  );
  assert.equal(result.id, 'assignment');
  assert.equal(reads, 1);
  assert.equal(writes, 1);
});

test('Read requests remain usable and conditional write headers are preserved', async (t) => {
  const graph = new Graph('', '');
  graph.accessToken = async () => 'fixture-token';
  const requests = [];
  let guards = 0;
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(options);
    return Response.json({ ok: true });
  });
  await graph.request({}, '/groups', 'GET', undefined, {
    beforeWrite: () => {
      throw Error('Read must not invoke write guard');
    },
  });
  await graph.request(
    {},
    '/deviceAppManagement/mobileApps/app',
    'PATCH',
    { displayName: 'Example' },
    { headers: { 'If-Match': 'revision' }, beforeWrite: () => guards++ },
  );
  assert.equal(guards, 1);
  assert.equal(requests[1].headers['If-Match'], 'revision');
  assert.equal(requests[1].body, JSON.stringify({ displayName: 'Example' }));
});

test('Assignment reconciliation rejects duplicate matching targets instead of confirming one arbitrarily', async () => {
  const graph = new Graph('', ''),
    body = {
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
    };
  graph.list = async () => [
    { ...body, id: 'first' },
    { ...body, id: 'second' },
  ];
  graph.request = async () => assert.fail('No write is allowed for ambiguous assignments');
  await assert.rejects(graph.ensureAssignment({}, 'app', body), /duplicate assignments/);
});

test('unguarded Graph mutations fail before authentication or fetch; report exceptions must be explicit', async (t) => {
  const graph = new Graph('', '');
  let tokens = 0,
    requests = 0;
  graph.accessToken = async () => {
    tokens++;
    return 'token';
  };
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json({});
  });
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE', 'HEAD', 'OPTIONS'])
    await assert.rejects(graph.request({}, '/test', method, {}), /require a beforeWrite/);
  assert.equal(tokens, 0);
  assert.equal(requests, 0);
  await graph.request({}, '/report', 'POST', {}, { unguarded: 'Read-only report query' });
  assert.equal(requests, 1);
});
test('Retry-After accepts delta seconds and HTTP dates, caps waits and falls back on invalid headers', () => {
  const now = Date.parse('2026-09-28T12:00:00Z');
  assert.equal(retryDelay('2.5', 0, now), 2500);
  assert.equal(retryDelay('Mon, 28 Sep 2026 12:00:05 GMT', 0, now), 5000);
  assert.equal(retryDelay('120', 0, now), 90000);
  assert.equal(retryDelay('Mon, 28 Sep 2026 12:05:00 GMT', 0, now), 90000);
  assert.equal(retryDelay('invalid', 3, now), 8000);
  assert.equal(retryDelay(null, 2, now), 4000);
  assert.equal(retryDelay(' ', 1, now), 2000);
  assert.equal(retryDelay('Mon, 28 Sep 2026 11:00:00 GMT', 0, now), 0);
});
test('four concurrent requests share token acquisition and failed acquisitions can retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
  const key = Buffer.alloc(32, 1),
    graph = new Graph('', key),
    tenant = {
      id: 'fixture',
      directoryId: 'directory',
      updatedAt: '1',
      clientId: 'client',
      secretEncrypted: encrypt('fixture-secret', key),
    };
  let tokens = 0,
    requests = 0,
    rejectToken = false;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).includes('login.microsoftonline.com')) {
      tokens++;
      await new Promise((r) => setImmediate(r));
      return rejectToken
        ? Response.json({ error: 'invalid_client' }, { status: 401 })
        : Response.json({ access_token: 'fixture', expires_in: 3600 });
    }
    requests++;
    return Response.json({});
  });
  await Promise.all(Array.from({ length: 4 }, () => graph.request(tenant, '/groups')));
  assert.equal(tokens, 1);
  assert.equal(requests, 4);
  graph.tokens.clear();
  rejectToken = true;
  const failures = await Promise.allSettled(
    Array.from({ length: 4 }, () => graph.accessToken(tenant)),
  );
  assert.ok(failures.every((r) => r.status === 'rejected'));
  assert.ok(
    failures.every((r) => r.reason.message === 'Tenant authentication failed: invalid_client'),
  );
  assert.equal(tokens, 2);
  assert.equal(graph.pendingTokens.size, 0);
  rejectToken = false;
  await graph.accessToken(tenant);
  assert.equal(tokens, 3);
  await graph.accessToken({ ...tenant, updatedAt: '2' });
  assert.equal(tokens, 4);
});

test('token error responses cannot expose echoed credentials', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T12:00:00Z') });
  const key = Buffer.alloc(32, 3),
    graph = new Graph('', key),
    secret = 'fixture-client-secret',
    tenant = {
      id: 'fixture',
      directoryId: 'directory',
      clientId: 'client',
      secretEncrypted: encrypt(secret, key),
    };
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ error: secret, error_description: 'fixture-token' }, { status: 401 }),
  );
  await assert.rejects(graph.accessToken(tenant), {
    message: 'Tenant authentication failed: 401',
  });
});
for (const [name, code] of [
  ['TimeoutError', 'GRAPH_TIMEOUT'],
  ['TypeError', 'GRAPH_NETWORK'],
])
  test(`Graph ${name} records a safe method/path template`, async (t) => {
    const graph = new Graph('', '');
    graph.accessToken = async () => 'fixture-token';
    t.mock.method(globalThis, 'fetch', async () => {
      throw Object.assign(Error('private request data'), { name });
    });
    await assert.rejects(
      graph.request({}, '/deviceAppManagement/mobileApps/private-app/assignments?$filter=secret'),
      (error) => {
        assert.equal(error.code, code);
        assert.deepEqual(error.details, {
          method: 'GET',
          path: '/deviceAppManagement/mobileApps/{id}/assignments',
        });
        assert.ok(!JSON.stringify(error.details).includes('private'));
        return true;
      },
    );
  });

test('Graph path templates replace identifiers even when they equal a route segment', async (t) => {
  const graph = new Graph('', '');
  graph.accessToken = async () => 'fixture-token';
  t.mock.method(globalThis, 'fetch', async () => {
    throw Object.assign(Error('timeout'), { name: 'TimeoutError' });
  });
  await assert.rejects(
    graph.request({}, '/deviceAppManagement/mobileApps/categories/assignments/groups'),
    (error) => {
      assert.equal(error.details.path, '/deviceAppManagement/mobileApps/{id}/assignments/{id}');
      return true;
    },
  );
});

for (const status of [429, 503])
  test(`Graph exhausted ${status} retains HTTP status after four existing attempts`, async (t) => {
    const graph = new Graph('', '');
    graph.accessToken = async () => 'fixture-token';
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls++;
      return Response.json(
        { error: { message: 'Unavailable' } },
        { status, headers: { 'retry-after': '0' } },
      );
    });
    await assert.rejects(graph.request({}, '/deviceAppManagement/mobileApps/app'), { status });
    assert.equal(calls, 4);
  });
