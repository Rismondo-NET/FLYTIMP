import test from 'node:test';
import assert from 'node:assert/strict';
import { UpstreamClient, UpstreamError, parseRetryAfter } from '../server/upstream.js';
import { upstreamFixture } from './upstream-fixture.js';

const url = 'https://metadata.test/releases';
const http = (status, headers = {}) => new Response('', { status, headers });
const network = () => Object.assign(new Error('localized transport text'), { code: 'ECONNRESET' });

for (const kind of ['seconds', 'date', 'reset'])
  test(`429 ${kind} sets a hold and performs zero fetches before the retry date`, async () => {
    const f = upstreamFixture(),
      start = f.now();
    const headers =
      kind === 'seconds'
        ? { 'retry-after': '60' }
        : kind === 'date'
          ? { 'retry-after': new Date(start + 60000).toUTCString() }
          : {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(Math.ceil((start + 60000) / 1000)),
            };
    f.fetch = async (...args) => {
      f.starts.push(args);
      return http(429, headers);
    };
    const client = new UpstreamClient(f);
    await assert.rejects(client.read(url), (e) => {
      assert.ok(e instanceof UpstreamError);
      assert.equal(e.class, 'rate-limited');
      assert.equal(e.code, 'UPSTREAM_HTTP');
      assert.equal(e.httpStatus, 429);
      assert.equal(e.host, 'metadata.test');
      assert.equal(e.retryable, true);
      assert.ok(e.retryAfterMs >= 59000);
      return true;
    });
    assert.equal(f.starts.length, 1);
    assert.ok(client.holdUntil(url) >= start + 59000);
    await assert.rejects(client.read(url + '/other'), (e) => e.class === 'rate-limited');
    assert.equal(f.starts.length, 1);
    f.advance(61000);
    assert.equal(client.holdUntil(url), null);
  });

test('valid upstream dates are lower bounds; long holds are capped at six hours', async () => {
  const f = upstreamFixture([http(429, { 'retry-after': '9999999' })]),
    start = f.now();
  const c = new UpstreamClient(f);
  await assert.rejects(c.read(url), (e) => e.retryAfterMs === 21600000);
  assert.equal(c.holdUntil(url), start + 21600000);
  const short = upstreamFixture([http(429, { 'retry-after': '3' }), http(200)]);
  const s = new UpstreamClient(short);
  await s.read(url);
  assert.ok(short.starts[1].at - short.starts[0].at >= 3000);
  assert.ok(short.sleeps.every((ms) => ms <= 10000));
});

test('download retry bounds preserve seven-hour seconds, dates and exhausted-quota resets without changing metadata caps', () => {
  const now = Date.parse('2026-10-23T12:00:00.000Z');
  for (const values of [
    { 'retry-after': '25200' },
    { 'retry-after': 'Fri, 23 Oct 2026 19:00:00 GMT' },
    { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1792782000' },
  ]) {
    const headers = new Headers(values);
    assert.equal(parseRetryAfter(headers, now), 21600000);
    assert.equal(parseRetryAfter(headers, now, true, Infinity), 25200000);
  }
});

test('garbage Retry-After does not become a date or make 429 terminal', async () => {
  const f = upstreamFixture([http(429, { 'retry-after': 'tomorrow' }), http(200)]);
  assert.equal((await new UpstreamClient(f).read(url)).body, '');
  assert.equal(f.starts.length, 2);
  assert.ok(f.starts[1].at - f.starts[0].at >= 2000);
});

test('503 with Retry-After holds the origin; 403 without evidence is terminal', async () => {
  const f = upstreamFixture([http(503, { 'retry-after': '60' })]),
    c = new UpstreamClient(f);
  await assert.rejects(c.read(url), (e) => e.class === 'rate-limited' && e.retryAfterMs === 60000);
  await assert.rejects(c.read(url + '/blocked'));
  assert.equal(f.starts.length, 1);
  for (const status of [401, 403]) {
    const denied = upstreamFixture([http(status)]);
    await assert.rejects(
      new UpstreamClient(denied).read(url),
      (e) => e.class === 'configuration' && !e.retryable,
    );
    assert.equal(denied.starts.length, 1);
  }
  const missing = upstreamFixture([http(404)]);
  await assert.rejects(
    new UpstreamClient(missing).read(url),
    (e) => e.class === 'unclassified' && !e.retryable,
  );
  assert.equal(missing.starts.length, 1);
});

test('ordinary GitHub quota reset headers do not turn a 503 outage into a rate hold', async () => {
  const f = upstreamFixture(),
    start = f.now();
  const original = f.fetch;
  f.fetch = async (url, options) =>
    f.starts.length === 0
      ? (f.starts.push({ url, at: f.now(), options }),
        http(503, {
          'x-ratelimit-remaining': '100',
          'x-ratelimit-reset': String(Math.ceil((start + 3600000) / 1000)),
        }))
      : original(url, options);
  const c = new UpstreamClient(f);
  assert.equal((await c.read(url)).body, 'ok');
  assert.equal(f.starts.length, 2);
  assert.equal(c.holdUntil(url), null);
});

test('valid Retry-After on a 500 holds every same-origin read even though it is an outage', async () => {
  const f = upstreamFixture([http(500, { 'retry-after': '60' })]),
    c = new UpstreamClient(f),
    start = f.now();
  await assert.rejects(c.read(url), (e) => e.class === 'transient' && e.retryAfterMs === 60000);
  assert.equal(c.holdUntil(url), start + 60000);
  await assert.rejects(c.read(url + '/other'));
  assert.equal(f.starts.length, 1);
});

test('reported bridge holds share the same origin guard and six-hour cap', async () => {
  const f = upstreamFixture(),
    c = new UpstreamClient(f),
    start = f.now();
  c.hold(url, 999999999);
  assert.equal(c.holdUntil(url), start + 21600000);
  await assert.rejects(
    c.read(url),
    (e) =>
      e.code === 'UPSTREAM_ON_HOLD' && e.class === 'rate-limited' && e.httpStatus === undefined,
  );
  assert.equal(f.starts.length, 0);
  f.advance(21600000);
  assert.equal((await c.read(url)).body, 'ok');
});

test('the later valid Retry-After/reset date wins, and malformed values do not set a long hold', async () => {
  const f = upstreamFixture(),
    start = f.now();
  f.fetch = async (url, options) => {
    f.starts.push({ url, options });
    return http(429, {
      'retry-after': '60',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(Math.ceil((start + 120000) / 1000)),
    });
  };
  const c = new UpstreamClient(f);
  await assert.rejects(c.read(url), (e) => e.retryAfterMs >= 120000 && e.retryAfterMs <= 121000);
  for (const value of ['garbage', '-1', 'NaN', 'Infinity']) {
    assert.equal(parseRetryAfter(new Headers({ 'retry-after': value }), f.now()), undefined);
    const bad = upstreamFixture([http(429, { 'retry-after': value }), http(200)]);
    await new UpstreamClient(bad).read(url);
    assert.equal(bad.starts.length, 2);
  }
});

test('full jitter retries 503 then 200 and transport reset exactly three times', async () => {
  const f = upstreamFixture([http(503), http(200)]);
  await new UpstreamClient(f).read(url);
  assert.equal(f.starts.length, 2);
  assert.ok(f.sleeps.some((ms) => ms > 0 && ms < 1000));
  const resets = upstreamFixture([network(), network(), network()]);
  await assert.rejects(new UpstreamClient(resets).read(url), (e) => {
    assert.equal(e.class, 'transient');
    assert.equal(e.code, 'ECONNRESET');
    assert.equal(e.cause.code, 'ECONNRESET');
    return true;
  });
  assert.equal(resets.starts.length, 3);
  assert.ok(resets.sleeps.every((ms) => ms <= 10000));
});

test('timeouts preserve the deadline and are classified without matching error language', async () => {
  const f = upstreamFixture(
    Array.from({ length: 3 }, () => new DOMException('Zeitüberschreitung', 'TimeoutError')),
  );
  await assert.rejects(
    new UpstreamClient(f).read(url),
    (e) => e.code === 'UPSTREAM_TIMEOUT' && e.retryable,
  );
  assert.equal(f.starts.length, 3);
  assert.ok(f.starts.every((s) => s.options.signal instanceof AbortSignal));
});

test('redirect policy and two MB streaming size limit are enforced without retries', async () => {
  const redirects = upstreamFixture([http(302, { location: 'https://other.test/' })]);
  await assert.rejects(
    new UpstreamClient(redirects).read(url),
    (e) => e.code === 'UPSTREAM_REDIRECT' && !e.retryable,
  );
  assert.equal(redirects.starts.length, 1);
  const size = upstreamFixture([new Response(new Uint8Array(2097153))]);
  await assert.rejects(
    new UpstreamClient(size).read(url),
    (e) => e.code === 'UPSTREAM_TOO_LARGE' && e.class === 'upstream-content',
  );
  assert.equal(size.starts.length, 1);
});

test('body resets receive the same safe-read retries as failures before headers', async () => {
  const f = upstreamFixture([
    new Response(
      new ReadableStream({
        start(c) {
          c.error(network());
        },
      }),
    ),
    http(200),
  ]);
  await new UpstreamClient(f).read(url);
  assert.equal(f.starts.length, 2);
});

test('same-origin reads serialize through the body and start at least two seconds apart', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const f = upstreamFixture([
    async () => {
      await gate;
      return new Response('first');
    },
  ]);
  const c = new UpstreamClient(f),
    first = c.read(url),
    second = c.read(url + '/second');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(f.starts.length, 1);
  release();
  assert.equal((await first).body, 'first');
  await second;
  assert.equal(f.starts.length, 2);
  assert.ok(f.starts[1].at - f.starts[0].at >= 2000);
});

test('different origins progress independently while another origin is busy', async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const f = upstreamFixture([
    async () => {
      await gate;
      return new Response('first');
    },
  ]);
  const c = new UpstreamClient(f),
    first = c.read(url);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal((await c.read('https://other.test/releases')).body, 'ok');
  release();
  await first;
});

test('identical in-flight reads coalesce but credentials and representations remain isolated', async () => {
  const f = upstreamFixture([
    (_url, options) => new Response(options.headers.Authorization),
    (_url, options) => new Response(options.headers.Authorization),
    () => new Response('json'),
    () => new Response('other customer'),
  ]);
  const c = new UpstreamClient(f);
  const a = { headers: { Authorization: 'Bearer customer-a' }, credentialIdentity: 'a' };
  const b = { headers: { Authorization: 'Bearer customer-b' }, credentialIdentity: 'b' };
  const values = await Promise.all([
    c.read(url, a),
    c.read(url, a),
    c.read(url, b),
    c.read(url, { ...a, representation: 'json' }),
    c.read(url, { ...a, credentialIdentity: 'other' }),
  ]);
  assert.deepEqual(
    values.map((v) => v.body),
    ['Bearer customer-a', 'Bearer customer-a', 'Bearer customer-b', 'json', 'other customer'],
  );
  assert.equal(f.starts.length, 4);
  // Coalescing lasts only while a read is in flight; no stale metadata fallback.
  await c.read(url, a);
  assert.equal(f.starts.length, 5);
});

test('queued requests recheck a hold established by the read ahead of them', async () => {
  const f = upstreamFixture([http(429, { 'retry-after': '60' })]),
    c = new UpstreamClient(f);
  const outcomes = await Promise.allSettled([c.read(url), c.read(url + '/queued')]);
  assert.ok(outcomes.every((v) => v.status === 'rejected'));
  assert.equal(f.starts.length, 1);
});

test('five consecutive outage attempts open the circuit, allow one probe and escalate to one hour', async () => {
  const f = upstreamFixture(Array.from({ length: 30 }, network)),
    c = new UpstreamClient(f);
  await assert.rejects(c.read(url));
  await assert.rejects(c.read(url));
  assert.equal(f.starts.length, 5);
  assert.equal(c.holdUntil(url), f.now() + 300000);
  await assert.rejects(c.read(url), (e) => e.code === 'UPSTREAM_CIRCUIT_OPEN');
  assert.equal(f.starts.length, 5);
  for (const minutes of [10, 20, 40, 60, 60]) {
    f.advance(c.holdUntil(url) - f.now());
    const before = f.starts.length;
    const outcomes = await Promise.allSettled([c.read(url), c.read(url + '/second-probe')]);
    assert.ok(outcomes.every((v) => v.status === 'rejected'));
    assert.equal(f.starts.length, before + 1);
    assert.equal(c.holdUntil(url), f.now() + minutes * 60000);
  }
});

test('a successful half-open probe closes the circuit; ordinary 404 resets consecutive failures', async () => {
  const f = upstreamFixture([
      network(),
      network(),
      network(),
      http(404),
      network(),
      network(),
      network(),
      network(),
      network(),
      http(200),
    ]),
    c = new UpstreamClient(f);
  await assert.rejects(c.read(url));
  await assert.rejects(c.read(url));
  await assert.rejects(c.read(url));
  assert.equal(c.holdUntil(url), null);
  await assert.rejects(c.read(url));
  assert.equal(f.starts.length, 9);
  f.advance(300000);
  await c.read(url);
  assert.equal(c.holdUntil(url), null);
});
