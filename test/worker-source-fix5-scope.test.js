import test from 'node:test';
import assert from 'node:assert/strict';
import { UpstreamClient } from '../server/upstream.js';
import { SourceFailureError } from '../server/source-failures.js';
import { fixture0451 } from './source-fix4-fixture.js';

for (const quota of [
  'credential-quota',
  'credential-retry-after',
  'anonymous-quota',
  'anonymous-host',
])
  test(`FIX5 F2 ${quota} survives worker classification without widening`, async (t) => {
    const anonymous = quota.startsWith('anonymous');
    const hostWide = quota === 'anonymous-host';
    const f = fixture0451(t, 'uncoded', { jobs: false });
    const calls = [];
    const optionsA = anonymous
      ? {}
      : { headers: { authorization: 'token A' }, credentialIdentity: 'a:conn' };
    const optionsB = { headers: { authorization: 'token B' }, credentialIdentity: 'b:conn' };
    const upstream = new UpstreamClient({
      now: f.now,
      random: () => 0,
      sleep: async () => {},
      fetch: async (_url, init) => {
        const auth = new Headers(init.headers).get('authorization');
        calls.push(auth);
        return auth === 'token B'
          ? new Response('{"tag_name":"v1"}')
          : new Response(
              '{}',
              quota.endsWith('retry-after') || hostWide
                ? { status: 429, headers: { 'retry-after': '3600' } }
                : {
                    status: 403,
                    headers: {
                      'x-ratelimit-remaining': '0',
                      'x-ratelimit-reset': String((f.now() + 3600000) / 1000),
                    },
                  },
            );
      },
    });
    f.worker.upstream = upstream;
    let error;
    try {
      await upstream.read('https://api.github.com/repos/a/a/releases/latest', optionsA);
    } catch (caught) {
      error = caught;
    }
    assert.equal(error.class, 'rate-limited');
    assert.equal(upstream.holdUntil('api.github.com', optionsB) !== null, hostWide);
    const before = upstream.holdUntil('api.github.com', optionsB);
    f.worker.discoveryFailure(
      f.worker.queueDiscovery('customer', f.recipe.id, {}, 'operator'),
      error,
    );
    assert.equal(upstream.holdUntil('api.github.com', optionsB), before);
    calls.length = 0;
    if (hostWide) {
      await assert.rejects(
        upstream.read('https://api.github.com/repos/b/b/releases/latest', optionsB),
        { code: 'UPSTREAM_ON_HOLD' },
      );
      assert.equal(calls.length, 0);
    } else {
      await upstream.read('https://api.github.com/repos/b/b/releases/latest', optionsB);
      assert.deepEqual(calls, ['token B']);
    }
  });

for (const credentialSpecific of [false, true])
  test(`FIX5 F2 bridge ${credentialSpecific ? 'credential-specific' : 'host-wide'} report respects scope`, (t) => {
    const f = fixture0451(t, 'uncoded', { jobs: false });
    const error = Object.assign(
      new SourceFailureError('Bridge reported HTTP 429', {
        code: 'UPSTREAM_HTTP',
        httpStatus: 429,
        retryAfterSeconds: 3600,
        upstreamHost: 'cdn.example.test',
      }),
      { credentialSpecific },
    );
    f.worker.discoveryFailure(
      f.worker.queueDiscovery('customer', f.recipe.id, {}, 'operator'),
      error,
    );
    assert.equal(f.worker.upstream.holdUntil('cdn.example.test') !== null, !credentialSpecific);
  });
