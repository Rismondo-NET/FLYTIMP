import test from 'node:test';
import assert from 'node:assert/strict';
import { Graph } from '../server/graph.js';
import { encrypt } from '../server/security.js';

const epoch = Date.parse('2026-11-01T12:00:00Z');
const turn = () => new Promise((resolve) => setImmediate(resolve));

test('Graph shares a throttle gate by directory and sends one recovery request at a time', async (t) => {
  let time = epoch;
  const sleeps = [],
    graph = new Graph('.', Buffer.alloc(32), {
      now: () => time,
      random: () => 0.5,
      sleep(ms) {
        const task = Promise.withResolvers();
        sleeps.push({ at: time + ms, resolve: task.resolve });
        return task.promise;
      },
    }),
    advance = (offset) => {
      time = epoch + offset;
      for (const sleep of sleeps) if (sleep.at <= time) sleep.resolve();
    };
  graph.accessToken = async () => 'fixture-token';
  const recovery = Promise.withResolvers(),
    sends = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname.split('/').at(-1);
    sends.push(path);
    if (sends.length === 1)
      return Response.json({}, { status: 429, headers: { 'Retry-After': '2' } });
    if (path !== 'other' && sends.length === 3) return recovery.promise;
    return Response.json({});
  });
  const first = graph.request({ id: 'one', directoryId: 'directory' }, '/first');
  await turn();
  const second = graph.request({ id: 'two', directoryId: 'DIRECTORY' }, '/second');
  await graph.request({ id: 'other', directoryId: 'other' }, '/other');
  await turn();
  assert.deepEqual(sends, ['first', 'other']);
  advance(2099);
  await turn();
  assert.equal(sends.length, 2);
  advance(2100);
  try {
    await turn();
    assert.equal(sends.length, 3);
  } finally {
    recovery.resolve(Response.json({}));
  }
  await Promise.all([first, second]);
  assert.deepEqual(sends.slice(2).sort(), ['first', 'second']);
});

test('Graph caps shared Retry-After while respecting each request wait budget', async (t) => {
  let time = epoch;
  const graph = new Graph('.', Buffer.alloc(32), {
    now: () => time,
    random: () => 0.5,
    sleep: async (ms) => {
      time += ms;
    },
  });
  graph.accessToken = async () => 'fixture-token';
  const sends = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const first = url.pathname.endsWith('/first');
    sends.push([first ? 'first' : 'second', time - epoch]);
    return first
      ? Response.json({}, { status: 502, headers: { 'Retry-After': '120' } })
      : Response.json({ recovered: true });
  });
  const tenant = { id: 'one', directoryId: 'directory' };
  await assert.rejects(graph.request(tenant, '/first'), {
    code: 'GRAPH_THROTTLE_TIMEOUT',
    status: 502,
  });
  assert.deepEqual(await graph.request(tenant, '/second'), { recovered: true });
  assert.deepEqual(sends, [
    ['first', 0],
    ['first', 90000],
    ['second', 180000],
  ]);
});

test('Graph batches group checks in sets of 20 and retries only throttled items', async (t) => {
  let time = epoch;
  const graph = new Graph('.', Buffer.alloc(32), {
      now: () => time,
      random: () => 0,
      sleep: async (ms) => {
        time += ms;
      },
    }),
    ids = Array.from({ length: 22 }, (_, i) => 'group-' + i),
    batches = [];
  graph.accessToken = async () => 'fixture-token';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(new URL(url).pathname, '/v1.0/$batch');
    assert.equal(options.method, 'POST');
    const { requests } = JSON.parse(options.body);
    batches.push(requests.map((r) => r.url));
    return Response.json({
      responses: requests
        .map(({ id, method, url }, index) => {
          assert.equal(method, 'GET');
          if (batches.length === 1 && index === 2)
            return { id, status: 429, headers: { 'Retry-After': '1' } };
          return { id, status: 200, body: { id: url.split('/').at(-1).split('?')[0] } };
        })
        .reverse(),
    });
  });
  await graph.validateGroups({ id: 'one', directoryId: 'directory' }, [...ids, ids[4]]);
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [20, 1, 2],
  );
  assert.deepEqual(batches[1], ['/groups/group-2?$select=id']);
  assert.equal(time - epoch, 1000);
});

test('Graph preserves group validation errors from out-of-order batch items', async (t) => {
  const graph = new Graph('.', Buffer.alloc(32), { now: () => epoch });
  graph.accessToken = async () => 'fixture-token';
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const [a, b] = JSON.parse(options.body).requests;
    return Response.json({
      responses: [
        { id: b.id, status: 403, body: { error: { code: 'Denied' } } },
        { id: a.id, status: 404, body: { error: { code: 'Missing' } } },
      ],
    });
  });
  await assert.rejects(graph.validateGroups({ id: 'one' }, ['a', 'b']), {
    status: 404,
    message: /Missing/,
  });
});

test('batch 401 and aged batch 403 invalidate the token used for group validation', async (t) => {
  let time = epoch,
    issued = 0,
    groupStatus = 403;
  const key = Buffer.alloc(32, 1),
    graph = new Graph('.', key, { now: () => time }),
    tenant = {
      id: 'customer',
      directoryId: 'directory',
      clientId: 'client',
      updatedAt: new Date(epoch).toISOString(),
      secretEncrypted: encrypt('fixture-secret', key),
    },
    used = [],
    validate = () => graph.validateGroups(tenant, ['a', 'b']);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).includes('login.microsoftonline.com'))
      return Response.json({ access_token: 'token-' + ++issued, expires_in: 3600 });
    assert.equal(new URL(url).pathname, '/v1.0/$batch');
    used.push(options.headers.Authorization);
    const { requests } = JSON.parse(options.body);
    return Response.json({
      responses: requests.map(({ id }) => ({
        id,
        status: id === '1' ? 200 : groupStatus,
      })),
    });
  });
  await assert.rejects(validate(), { status: 403 });
  assert.equal(graph.tokens.size, 1);
  time += 5 * 60_000;
  await assert.rejects(validate(), { status: 403 });
  assert.equal(graph.tokens.size, 0);
  groupStatus = 401;
  await assert.rejects(validate(), { status: 401 });
  assert.equal(graph.tokens.size, 0);
  groupStatus = 200;
  await validate();
  assert.deepEqual(used, [
    'Bearer token-1',
    'Bearer token-1',
    'Bearer token-2',
    'Bearer token-3',
    'Bearer token-4',
  ]);
});
