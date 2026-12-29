import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { UpstreamClient, parseRetryAfter } from '../server/upstream.js';
import { classifySourceFailure } from '../server/source-failures.js';
import { upstreamFixture } from './upstream-fixture.js';

const url = 'https://metadata.test/releases';
const credentials = (name) => ({
  credentialIdentity: name,
  headers: { Authorization: `Bearer fixture-${name}` },
});
const rate = (now) =>
  new Response('', {
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String((now + 3480000) / 1000) },
  });

test('FIX3 quota holds ignore representation headers and remain discoverable by credential options', async () => {
  const f = upstreamFixture(),
    start = f.now(),
    a = credentials('a');
  f.fetch = async (url, options) => {
    f.starts.push({ url, options, at: f.now() });
    return f.starts.length === 1
      ? new Response('', { status: 429, headers: { 'retry-after': '60' } })
      : new Response('ok');
  };
  const c = new UpstreamClient(f);
  await assert.rejects(
    c.read(url, { ...a, headers: { ...a.headers, Accept: 'application/json' } }),
  );
  const changed = {
    ...a,
    headers: { ...a.headers, accept: 'text/plain', 'User-Agent': 'fixture' },
  };
  await assert.rejects(c.read(url + '/other', changed), (e) => e.code === 'UPSTREAM_ON_HOLD');
  assert.equal(c.holdUntil(url, a), start + 60000);
  assert.equal(c.holdUntil('metadata.test', changed), start + 60000);
  assert.equal(c.holdUntil(url, { ...a, headers: credentials('b').headers }), null);
  assert.equal((await c.read(url, { ...a, headers: credentials('b').headers })).body, 'ok');
  assert.equal(f.starts.length, 2);
});

test('FIX3 credential header kinds share holds across representation changes without sharing tokens', async () => {
  for (const header of ['Authorization', 'Proxy-Authorization', 'Cookie', 'X-Api-Key', 'Api-Key']) {
    const f = upstreamFixture([
        new Response('', { status: 429, headers: { 'retry-after': '60' } }),
      ]),
      c = new UpstreamClient(f),
      options = {
        credentialIdentity: 'customer-a',
        headers: { [header]: 'fixture-a', Accept: 'json' },
      };
    await assert.rejects(c.read(url, options));
    await assert.rejects(
      c.read(url, { ...options, headers: { [header]: 'fixture-a', Accept: 'text' } }),
      (e) => e.code === 'UPSTREAM_ON_HOLD',
    );
    assert.equal(
      (await c.read(url, { ...options, headers: { [header]: 'fixture-b' } })).body,
      'ok',
    );
    assert.equal(f.starts.length, 2);
  }
});

test('F1 a credential quota hold leaves other credentials and anonymous requests free', async () => {
  const f = upstreamFixture();
  // Epoch seconds are exact so the boundary assertion does not depend on wall-clock fractions.
  f.advance(-f.now() % 1000);
  const start = f.now();
  f.fetch = async (url, options) => {
    f.starts.push({ url, options, at: f.now() });
    return f.starts.length === 1 ? rate(start) : new Response('ok');
  };
  const c = new UpstreamClient(f),
    a = credentials('a'),
    b = credentials('b');
  await assert.rejects(c.read(url, a));
  assert.equal((await c.read(url, b)).body, 'ok');
  assert.equal((await c.read(url)).body, 'ok');
  // A replacement token cannot inherit the previous token's quota hold.
  assert.equal((await c.read(url, { ...a, headers: b.headers })).body, 'ok');
  assert.equal(c.holdUntil(url, a), start + 3480000);
  assert.equal(c.holdUntil(url, b), null);
  assert.equal(c.holdUntil(url), null);
  await assert.rejects(c.read(url + '/same-credential', a));
  assert.equal(f.starts.length, 4);
  f.advance(start + 3480000 - 1 - f.now());
  await assert.rejects(c.read(url, a));
  assert.equal(f.starts.length, 4);
  f.advance(1);
  assert.equal(c.holdUntil(url, a), null);
  assert.equal((await c.read(url, a)).body, 'ok');
  assert.equal(f.starts.length, 5);
  assert.ok(f.starts.slice(1).every((s, i) => s.at - f.starts[i].at >= 2000));
});

test('F1 anonymous quota holds share an anonymous scope while credentials keep working', async () => {
  const f = upstreamFixture();
  f.fetch = async (url, options) => {
    f.starts.push({ url, options, at: f.now() });
    return f.starts.length === 1 ? rate(f.now()) : new Response('ok');
  };
  const c = new UpstreamClient(f);
  await assert.rejects(c.read(url, { credentialIdentity: 'public-a' }));
  assert.equal((await c.read(url, credentials('a'))).body, 'ok');
  await assert.rejects(c.read(url + '/anonymous', { credentialIdentity: 'public-b' }));
  assert.equal(f.starts.length, 2);
});

test('F1 Retry-After with credentials scopes a hold; a credential-free host limit covers everyone', async () => {
  for (const authenticated of [true, false]) {
    const f = upstreamFixture([
        new Response('', { status: 503, headers: { 'retry-after': '60' } }),
      ]),
      c = new UpstreamClient(f);
    await assert.rejects(c.read(url, authenticated ? credentials('a') : {}));
    if (authenticated) assert.equal((await c.read(url, credentials('b'))).body, 'ok');
    else await assert.rejects(c.read(url, credentials('b')));
    assert.equal(f.starts.length, authenticated ? 2 : 1);
  }
});

test('F1 expired credential holds are removed and contain no credential secrets', async () => {
  const f = upstreamFixture();
  f.fetch = async (url, options) => {
    f.starts.push({ url, options, at: f.now() });
    return new Response('', { status: 429, headers: { 'retry-after': '60' } });
  };
  const c = new UpstreamClient(f);
  for (let i = 0; i < 80; i++) {
    await assert.rejects(c.read(url, credentials(String(i))));
    f.advance(60000);
    assert.equal(c.holdUntil(url, credentials(String(i))), null);
  }
  const state = c.origins.get('https://metadata.test');
  assert.equal(state.holds?.size, 0);
  assert.doesNotMatch(JSON.stringify([...state.holds]), /Bearer|fixture-/);
});

for (const status of [403, 429])
  for (const remaining of ['4000', null])
    test(`F3 HTTP ${status} remaining ${remaining} uses Retry-After rather than quota reset`, async () => {
      const f = upstreamFixture(),
        start = f.now();
      const headers = {
        'retry-after': '60',
        'x-ratelimit-reset': String(Math.ceil((start + 3000000) / 1000)),
        ...(remaining === null ? {} : { 'x-ratelimit-remaining': remaining }),
      };
      f.fetch = async () => new Response('', { status, headers });
      const c = new UpstreamClient(f);
      await assert.rejects(c.read(url), (e) => e.retryAfterMs === 60000);
      assert.equal(c.holdUntil(url), start + 60000);
    });

test('F3 exhausted quota accepts numeric zero and uses the later reset date', () => {
  const now = Date.UTC(2026, 9, 10, 12);
  assert.equal(
    parseRetryAfter(
      new Headers({
        'retry-after': '60',
        'x-ratelimit-remaining': 0,
        'x-ratelimit-reset': (now + 120000) / 1000,
      }),
      now,
    ),
    120000,
  );
});

test('F4 asctime Retry-After is UTC under two different server timezones', () => {
  for (const TZ of ['America/Los_Angeles', 'Asia/Tokyo']) {
    const run = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { parseRetryAfter } from './server/upstream.js';
      console.log(parseRetryAfter(new Headers({'retry-after':'Sat Oct 10 12:10:00 2026'}), Date.UTC(2026,9,10,12)));
    `,
      ],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env, TZ } },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(Number(run.stdout.trim()), 600000, TZ);
  }
});

test('F8 bare bridge host holds normalize to an HTTPS origin without a request', async () => {
  const f = upstreamFixture(),
    c = new UpstreamClient(f),
    start = f.now();
  c.hold('METADATA.test', 60000);
  assert.equal(c.holdUntil('metadata.test'), start + 60000);
  assert.equal(c.holdUntil(url), start + 60000);
  await assert.rejects(c.read(url));
  assert.equal(f.starts.length, 0);
  f.advance(60000);
  assert.equal((await c.read(url)).body, 'ok');
});

for (const status of [429, 500])
  test(`F9 a held HTTP ${status} defers honestly and retains its cause classification`, async () => {
    const f = upstreamFixture([new Response('', { status, headers: { 'retry-after': '60' } })]),
      c = new UpstreamClient(f),
      start = f.now();
    await assert.rejects(c.read(url));
    await assert.rejects(c.read(url + '/deferred'), (e) => {
      assert.equal(e.code, 'UPSTREAM_ON_HOLD');
      assert.equal(e.httpStatus, undefined);
      assert.equal(e.status, undefined);
      assert.deepEqual(e.heldBy, {
        code: 'UPSTREAM_HTTP',
        httpStatus: status,
        until: start + 60000,
      });
      assert.match(e.message, /Requests to metadata\.test are paused until .*no request was sent/);
      const facts = classifySourceFailure(e);
      assert.equal(facts.class, status === 429 ? 'rate-limited' : 'transient');
      assert.equal(facts.retryAfterMs, 60000);
      assert.equal(facts.httpStatus, undefined);
      return true;
    });
    assert.equal(f.starts.length, 1);
  });

test('F9 an open circuit defers honestly across credentials with the transport cause', async () => {
  const reset = () => Object.assign(new Error('reset'), { code: 'ECONNRESET' });
  const f = upstreamFixture(Array.from({ length: 5 }, reset)),
    c = new UpstreamClient(f);
  await assert.rejects(c.read(url, credentials('a')));
  await assert.rejects(c.read(url, credentials('b')));
  await assert.rejects(c.read(url), (e) => {
    assert.equal(e.code, 'UPSTREAM_CIRCUIT_OPEN');
    assert.equal(e.httpStatus, undefined);
    assert.equal(e.heldBy.code, 'ECONNRESET');
    assert.equal(e.heldBy.until, f.now() + 300000);
    assert.match(e.message, /paused until .*no request was sent/);
    assert.equal(classifySourceFailure(e).class, 'transient');
    assert.equal(classifySourceFailure(e).retryAfterMs, 300000);
    return true;
  });
  assert.equal(f.starts.length, 5);
});

test('F9 circuit retry delay does not reclassify an HTTP 503 outage as a rate limit', async () => {
  const f = upstreamFixture(Array.from({ length: 5 }, () => new Response('', { status: 503 }))),
    c = new UpstreamClient(f);
  await assert.rejects(c.read(url));
  await assert.rejects(c.read(url));
  await assert.rejects(c.read(url), (e) => {
    assert.equal(e.code, 'UPSTREAM_CIRCUIT_OPEN');
    assert.equal(classifySourceFailure(e).class, 'transient');
    assert.equal(classifySourceFailure(e).retryAfterMs, 300000);
    assert.equal(e.httpStatus, undefined);
    assert.equal(e.heldBy.httpStatus, 503);
    return true;
  });
  assert.equal(f.starts.length, 5);
});
