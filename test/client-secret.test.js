import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { signInRefusal } from '../server/sign-in-refusal.js';
import { tempDir } from './temp.js';

const refused = (error, number) => ({
  error,
  error_codes: number ? [number] : undefined,
  error_description: number ? `AADSTS${number}: raw text about app 1234` : undefined,
});

test('a refused sign-in is one sentence, and an unknown reason is named without a guess', () => {
  for (const [status, body, words] of [
    [401, refused('invalid_client', 7000222), /secret has expired/],
    [401, refused('invalid_client', 7000215), /its value, not its ID/],
    [400, refused('invalid_request', 90002), /directory \(tenant\) ID/],
    [400, refused('unauthorized_client', 700016), /application \(client\) ID/],
    [401, refused('unauthorized_client', 7000112), /disabled/],
    [400, refused('invalid_grant', 53003), /Conditional Access/],
    [401, { error: 'invalid_client', error_codes: [70011, 7000222] }, /secret has expired/],
    [
      401,
      refused('invalid_client', 7999999),
      /^Microsoft did not accept the sign-in \(AADSTS7999999\)\.$/,
    ],
    [401, refused('invalid_client'), /^Microsoft did not accept the sign-in\.$/],
    [401, null, /^Microsoft did not accept the sign-in\.$/],
    [429, refused('invalid_client', 7000222), /at the moment/],
    [503, refused('server_error'), /at the moment/],
    [400, refused('temporarily_unavailable', 7000215), /at the moment/],
  ]) {
    assert.match(signInRefusal(status, body), words);
    assert.doesNotMatch(signInRefusal(status, body), /raw text/);
  }
});

/** The real server, with Microsoft's sign-in and Graph replaced at the network boundary. */
async function fixture(t) {
  const clock = Date.parse('2026-12-01T08:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: clock });
  const password = 'Isolated console password fixture',
    directoryId = randomUUID(),
    cloud = {
      secret: 'first-secret',
      signIns: [],
      graph: async () => Response.json({ value: [] }),
      token: async () => {},
    },
    network = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === '127.0.0.1') return network(input, init);
    if (url.hostname !== 'login.microsoftonline.com') return cloud.graph(url, init);
    const secret = init.body.get('client_secret');
    cloud.signIns.push(secret);
    const answer = await cloud.token();
    if (answer) return answer;
    if (secret !== cloud.secret)
      return Response.json(refused('invalid_client', 7000215), { status: 401 });
    const claims = { roles: ['DeviceManagementApps.ReadWrite.All'], tid: directoryId };
    return Response.json({
      access_token: `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${cloud.signIns.length}`,
      expires_in: 3600,
    });
  });
  const c = createApplication({ dataDir: tempDir('client-secret-'), now: () => clock, password });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await c.worker.waitForBackground();
    c.store.close();
  });
  let cookie = '',
    csrf = '';
  const request = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: JSON.stringify(body),
    });
    if (path === '/login') cookie = response.headers.get('set-cookie').split(';')[0];
    return { status: response.status, data: await response.json() };
  };
  const login = async (username, secret) =>
    (csrf = (await request('POST', '/login', { username, password: secret })).data.csrf);
  await login('admin', password);
  const connection = {
    name: 'Contoso',
    directoryId,
    clientId: randomUUID(),
    authType: 'secret',
    clientSecret: 'first-secret',
    clientSecretExpiresAt: '2026-12-10T00:00:00Z',
  };
  const { id } = (await request('POST', '/tenants', connection)).data;
  const check = () => request('POST', `/tenants/${id}/connection-test`, {});
  assert.equal((await check()).status, 200);
  const graph = c.worker.graph,
    tenant = () => c.store.get('tenant', id),
    revision = async () =>
      (await request('GET', '/tenants')).data.find((row) => row.id === id).connectionRevision;
  await graph.accessToken(tenant());
  cloud.signIns.length = 0;
  return {
    ...c,
    id,
    cloud,
    connection,
    graph,
    request,
    login,
    check,
    tenant,
    revision,
    stored: () => graph.credentials(tenant()).clientSecret,
    replace: async (clientSecret, fields = {}) =>
      request('PUT', `/tenants/${id}/client-secret`, {
        connectionRevision: await revision(),
        clientSecret,
        ...fields,
      }),
  };
}

test('a refused secret changes nothing: the old one and the token of running work stay', async (t) => {
  const f = await fixture(t),
    before = f.tenant(),
    token = f.graph.tokens.get(f.id),
    permissions = f.store.get('permissionCheck', f.id);
  const answer = await f.replace('mistyped-secret');
  assert.equal(answer.status, 400);
  assert.match(answer.data.error, /^The client secret is wrong\. Enter its value, not its ID\.$/);
  assert.equal(answer.data.details.failedStep, 'secret');
  assert.deepEqual(f.tenant(), before);
  assert.deepEqual(f.store.get('permissionCheck', f.id), permissions);
  assert.equal(f.graph.tokens.get(f.id), token);
  assert.equal(await f.graph.accessToken(f.tenant()), token.token);
  assert.equal(f.graph.tokens.size, 1, 'the trial leaves no token behind');
  assert.deepEqual(f.cloud.signIns, ['mistyped-secret']);
  assert.doesNotMatch(JSON.stringify([answer, f.store.events(f.id)]), /mistyped-secret/);
});

test('an accepted secret is saved, tested with the sign-in of its trial and then connected', async (t) => {
  const f = await fixture(t),
    revision = await f.revision();
  f.cloud.secret = 'second-secret';
  let during;
  f.cloud.graph = async () => {
    during ??= [f.tenant().connectionStatus, f.store.get('permissionCheck', f.id)];
    return Response.json({ value: [] });
  };
  const answer = await f.replace('second-secret', {
    clientSecretExpiresAt: '2027-06-01T00:00:00Z',
  });
  assert.equal(answer.status, 200);
  assert.deepEqual(during, ['untested', null], 'saved like any changed secret');
  assert.equal(answer.data.connectionStatus, 'connected');
  assert.ok(answer.data.permissions.checkedAt);
  assert.equal(answer.data.clientSecretExpiresAt, '2027-06-01T00:00:00.000Z');
  assert.equal(f.stored(), 'second-secret');
  assert.deepEqual(
    f.cloud.signIns,
    ['second-secret', 'second-secret'],
    'one for the trial and the test, one for the permission check',
  );
  assert.deepEqual([...f.graph.tokens.keys()], [f.id], 'the trial leaves no token behind');
  assert.notEqual(await f.revision(), revision);
  assert.doesNotMatch(JSON.stringify([answer, f.store.events(f.id)]), /(?:first|second)-secret/);
  await f.replace('second-secret');
  assert.equal(f.tenant().clientSecretExpiresAt, undefined, 'an old date never stays');
});

test('an accepted secret with denied Intune access is saved and not connected', async (t) => {
  const f = await fixture(t);
  f.cloud.secret = 'second-secret';
  f.cloud.graph = async () =>
    Response.json({ error: { code: 'Forbidden', message: 'No access' } }, { status: 403 });
  const answer = await f.replace('second-secret');
  assert.equal(answer.status, 403);
  assert.equal(answer.data.details.failedStep, 'connection-test');
  assert.equal(f.stored(), 'second-secret');
  assert.equal(f.tenant().connectionStatus, 'error');
  assert.equal(f.tenant().connectionError, answer.data.error);
});

test('a stale form is refused before Microsoft is asked', async (t) => {
  const f = await fixture(t),
    connectionRevision = await f.revision();
  // Another administrator saves another registration meanwhile.
  const other = { ...f.connection, clientId: randomUUID(), clientSecret: 'other-secret' };
  assert.equal((await f.request('PUT', `/tenants/${f.id}`, other)).status, 200);
  const before = f.tenant();
  const answer = await f.replace('first-secret', { connectionRevision });
  assert.equal(answer.status, 409);
  assert.deepEqual(f.cloud.signIns, []);
  assert.deepEqual(f.tenant(), before);
});

test('an edit that was opened before another one never brings the old connection back', async (t) => {
  const f = await fixture(t),
    save = (fields) => f.request('PUT', `/tenants/${f.id}`, { ...f.connection, ...fields }),
    opened = await f.revision(),
    other = randomUUID();
  const newer = await save({
    clientId: other,
    clientSecret: 'other-secret',
    connectionRevision: opened,
  });
  assert.equal(newer.status, 200);
  const before = f.tenant();
  const old = await save({ name: 'Renamed', clientSecret: undefined, connectionRevision: opened });
  assert.equal(old.status, 409);
  assert.equal(old.data.details.connectionChanged, true);
  assert.deepEqual(f.tenant(), before);

  // The answer to a save carries the connection that the next edit starts from.
  const { connectionRevision } = newer.data,
    renamed = await save({
      name: 'Renamed',
      clientId: other,
      clientSecret: undefined,
      connectionRevision,
    });
  assert.equal(renamed.status, 200);
  assert.equal(f.tenant().name, 'Renamed');
  assert.equal(f.tenant().clientId, other);
  assert.equal(f.stored(), 'other-secret');
});

test('of two forms for the same connection only the first is saved', async (t) => {
  const f = await fixture(t),
    connectionRevision = await f.revision();
  f.cloud.secret = 'second-secret';
  assert.equal((await f.replace('second-secret', { connectionRevision })).status, 200);
  f.cloud.signIns.length = 0;
  assert.equal((await f.replace('second-secret', { connectionRevision })).status, 409);
  assert.deepEqual(f.cloud.signIns, []);

  // Both are sent before either is saved: the second is stopped when it saves.
  const together = await Promise.all([f.replace('second-secret'), f.replace('second-secret')]);
  assert.deepEqual(together.map((answer) => answer.status).sort(), [200, 409]);
});

test('a connection changed during the trial is not overwritten', async (t) => {
  const f = await fixture(t),
    entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  f.cloud.token = async () => {
    entered.resolve();
    await release.promise;
  };
  const pending = f.replace('first-secret');
  await entered.promise;
  const other = { ...f.connection, clientId: randomUUID(), clientSecret: 'other-secret' };
  await f.request('PUT', `/tenants/${f.id}`, other);
  const before = f.tenant();
  release.resolve();
  assert.equal((await pending).status, 409);
  assert.deepEqual(f.tenant(), before);
});

for (const [name, status] of [
  ['accepted', 200],
  ['refused', 403],
])
  test(`a connection changed during the last request of the test answers 409 (${name})`, async (t) => {
    const f = await fixture(t),
      entered = Promise.withResolvers(),
      release = Promise.withResolvers();
    let requests = 0;
    f.cloud.graph = async () => {
      if (++requests < 3) return Response.json({ value: [] });
      entered.resolve();
      await release.promise;
      return Response.json({ value: [] }, { status });
    };
    const pending = f.check();
    await entered.promise;
    const other = { ...f.connection, clientId: randomUUID(), clientSecret: 'other-secret' };
    await f.request('PUT', `/tenants/${f.id}`, other);
    const before = f.tenant();
    release.resolve();
    const answer = await pending;
    assert.equal(answer.status, 409);
    assert.deepEqual(Object.keys(answer.data), ['error']);
    assert.deepEqual(f.tenant(), before);
  });

test('the connection test stores a readable sentence; running work keeps the exact error', async (t) => {
  const f = await fixture(t);
  // Work still has a valid token. That does not make the refused secret pass the test.
  f.cloud.secret = 'rotated elsewhere';
  const token = f.graph.tokens.get(f.id);
  const answer = await f.check();
  assert.equal(answer.status, 400);
  assert.equal(answer.data.error, 'The client secret is wrong. Enter its value, not its ID.');
  assert.equal(f.tenant().connectionStatus, 'error');
  assert.equal(f.tenant().connectionError, answer.data.error);
  assert.equal(f.graph.tokens.get(f.id), token, 'running work keeps its token');
  f.graph.tokens.clear();
  const error = await f.graph.accessToken(f.tenant()).catch((caught) => caught);
  assert.equal(error.message, 'Tenant authentication failed: invalid_client');
  assert.deepEqual({ ...error }, { httpStatus: 401 });
});

test('a test reads with its own sign-in only, and work beside it with the token it has', async (t) => {
  const f = await fixture(t),
    work = f.graph.tokens.get(f.id).token,
    reads = [];
  f.cloud.graph = async (url, init) => {
    const token = init.headers.Authorization.slice('Bearer '.length);
    reads.push([url.pathname.split('/').at(-1), token === work]);
    if (reads.length === 1) assert.equal(await f.graph.accessToken(f.tenant()), work);
    // The groups are open to the token of running work only.
    const denied = url.pathname.endsWith('/groups') && token !== work;
    return Response.json({ value: [] }, { status: denied ? 403 : 200 });
  };
  assert.equal((await f.check()).status, 403);
  assert.equal(f.tenant().connectionStatus, 'error');
  assert.deepEqual(reads, [
    ['mobileApps', false],
    ['groups', false],
  ]);
  assert.deepEqual([...f.graph.tokens.keys()], [f.id]);
});

test('a sign-in that Microsoft cannot check at once is tried again', async (t) => {
  const f = await fixture(t);
  f.graph.sleep = async () => {};
  let attempts = 0;
  f.cloud.token = async () =>
    ++attempts === 1 ? Response.json(refused('server_error'), { status: 503 }) : undefined;
  assert.equal((await f.check()).status, 200);
  assert.equal(f.tenant().connectionStatus, 'connected');
  assert.equal(attempts, 3, 'refused once, repeated, and the permission check');
});

test('a sign-in that answers after its test has ended is not kept', async (t) => {
  const f = await fixture(t),
    entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  f.cloud.token = async () => {
    entered.resolve();
    await release.promise;
  };
  const signIn = f.graph.accessToken.bind(f.graph);
  let late;
  f.graph.accessToken = async (tenant, budget) => {
    if (tenant.id === f.id) return signIn(tenant, budget);
    late = signIn(tenant, budget);
    await entered.promise;
    throw Object.assign(Error('The request exceeded its budget.'), { status: 400 });
  };
  assert.equal((await f.check()).status, 400);
  release.resolve();
  await late;
  assert.deepEqual([...f.graph.tokens.keys()], [f.id]);
});

test('only an administrator replaces a secret, and only of a customer that signs in with one', async (t) => {
  const f = await fixture(t);
  await f.request('POST', '/tenants', {
    name: 'Fabrikam',
    directoryId: randomUUID(),
    clientId: randomUUID(),
    authType: 'certificate',
    certificateThumbprint: 'A'.repeat(40),
  });
  const fabrikam = (await f.request('GET', '/tenants')).data.find((r) => r.name === 'Fabrikam');
  const answer = await f.request('PUT', `/tenants/${fabrikam.id}/client-secret`, {
    connectionRevision: fabrikam.connectionRevision,
    clientSecret: 'first-secret',
  });
  assert.equal(answer.status, 409);
  f.store.put('user', {
    id: 'operator',
    role: 'operator',
    tenantIds: [f.id],
    passwordHash: passwordHash('Operator fixture password'),
  });
  await f.login('operator', 'Operator fixture password');
  assert.equal((await f.replace('first-secret')).status, 403);
  assert.deepEqual(f.cloud.signIns, []);
});
