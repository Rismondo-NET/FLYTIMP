import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import fs, { readFile, access, mkdir, cp, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import {
  GitHubReleases,
  githubRepository,
  githubMatch,
  githubVersion,
} from '../server/github-releases.js';
import { Store } from '../server/store.js';
import { recipeSchema, discoveryKey, defaults } from '../server/domain.js';
import { buildKey, recipeIdentity } from '../server/reuse.js';
import { exportProfile } from '../server/portable-profiles.js';
import { Worker } from '../server/worker.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';

import { githubFixtureData } from './github-releases-fixture.js';
import { tempDir } from './temp.js';
import { fixtureDisk } from './storage-fixture.js';
import { UpstreamClient } from '../server/upstream.js';
import { classifySourceFailure } from '../server/source-failures.js';
import { upstreamFixture } from './upstream-fixture.js';

test('GitHub 403 requires evidence of a rate limit and preserves upstream facts', async (t) => {
  const dir = tempDir('github-http-'),
    f = upstreamFixture(),
    store = new Store(join(dir, 'db.sqlite'), { now: f.now });
  t.after(() => store.close());
  for (const [headers, expected] of [
    [{}, 'configuration'],
    [{ 'x-ratelimit-reset': String(Math.ceil((f.now() + 60000) / 1000)) }, 'configuration'],
    [{ 'x-ratelimit-remaining': '0' }, 'rate-limited'],
    [{ 'retry-after': '60' }, 'rate-limited'],
  ]) {
    const clock = upstreamFixture(
      Array.from({ length: 3 }, () => new Response('{}', { status: 403, headers })),
    );
    const github = new GitHubReleases(store, Buffer.alloc(32), dir, {
      upstream: new UpstreamClient(clock),
      fetch: clock.fetch,
    });
    await assert.rejects(
      github.json('https://api.github.com/repos/vendor/app'),
      (e) =>
        e.class === expected &&
        e.httpStatus === 403 &&
        e.host === 'api.github.com' &&
        e.retryable === (expected === 'rate-limited'),
    );
    if (expected === 'configuration') assert.equal(clock.starts.length, 1);
  }
});
for (const condition of ['hold', 'circuit', 'certificate'])
  test(`S1 review GitHub preserves ${condition} failure facts and honest wording`, async (t) => {
    const dir = tempDir('github-deferral-');
    const script =
      condition === 'hold'
        ? [new Response('', { status: 429, headers: { 'retry-after': '60' } })]
        : condition === 'circuit'
          ? Array.from({ length: 5 }, () => new Response('', { status: 503 }))
          : [
              Object.assign(new Error('localized certificate failure'), {
                code: 'CERT_HAS_EXPIRED',
              }),
            ];
    const clock = upstreamFixture(script),
      store = new Store(join(dir, 'db.sqlite'), { now: clock.now });
    t.after(() => store.close());
    const github = new GitHubReleases(store, Buffer.alloc(32), dir, {
      upstream: new UpstreamClient(clock),
    });
    const url = 'https://api.github.com/repos/vendor/app';
    if (condition !== 'certificate') await assert.rejects(github.json(url));
    if (condition === 'circuit') await assert.rejects(github.json(url));
    await assert.rejects(github.json(url), (e) => {
      if (condition === 'certificate') {
        assert.equal(e.code, 'UPSTREAM_TLS_TRUST');
        assert.equal(e.class, 'configuration');
        assert.equal(e.retryable, false);
        assert.match(e.message, /certificate/i);
        assert.doesNotMatch(e.message, /connectivity.*retry/i);
      } else {
        assert.equal(e.code, condition === 'hold' ? 'UPSTREAM_ON_HOLD' : 'UPSTREAM_CIRCUIT_OPEN');
        assert.equal(e.class, condition === 'hold' ? 'rate-limited' : 'transient');
        assert.equal(e.retryAfterMs, condition === 'hold' ? 60000 : 300000);
        assert.equal(e.heldBy.httpStatus, condition === 'hold' ? 429 : 503);
        assert.match(e.message, /paused until .*no request was sent/);
      }
      assert.equal(e.httpStatus, undefined);
      assert.equal(e.status, condition === 'hold' ? 429 : 502);
      return true;
    });
    assert.equal(clock.starts.length, condition === 'circuit' ? 5 : 1);
  });

test('GitHub metadata credentials, including identical tokens across customers, scope coalescing', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const a = await f.github.connect(
    'a',
    { repository: 'vendor/app', token: 'github_pat_shared_fixture' },
    'admin',
  );
  const b = await f.github.connect(
    'b',
    { repository: 'vendor/app', token: 'github_pat_shared_fixture' },
    'admin',
  );
  f.data.requests.length = 0;
  const releases = await Promise.all([
    f.github.discover('a', { ...recipe(), githubConnectionId: a.id }),
    f.github.discover('b', { ...recipe(), githubConnectionId: b.id }),
  ]);
  assert.equal(releases.length, 2);
  assert.equal(
    f.data.requests.filter((r) => r.url === 'https://api.github.com/repos/vendor/app').length,
    2,
  );
});

test('application wiring shares the injectable upstream client and transient discovery waits without advancing a release', async (t) => {
  const f = upstreamFixture(Array.from({ length: 3 }, () => new Response('{}', { status: 503 })));
  const upstream = new UpstreamClient(f),
    dir = tempDir('upstream-application-');
  const c = createApplication({
    dataDir: dir,
    password: 'fixture password',
    now: f.now,
    random: f.random,
    upstream,
  });
  t.after(() => c.store.close());
  assert.equal(c.worker.upstream, upstream);
  assert.equal(c.worker.catalogue.upstream, upstream);
  assert.equal(c.worker.github.upstream, upstream);
  const r = c.store.put('recipe', { ...recipe(), tenantId: 'local' });
  const checkedAt = new Date(f.now() - 86400000).toISOString();
  const previous = c.store.put('release', {
    id: `local:${r.id}`,
    tenantId: 'local',
    recipeId: r.id,
    version: '1.0',
    checkedAt,
  });
  const job = c.worker.queueDiscovery('local', r.id, {}, 'operator');
  await c.worker.run(job);
  const waiting = c.store.get('job', job.id);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.code, 'UPSTREAM_HTTP');
  assert.equal(waiting.retry.state, 'waiting');
  assert.equal(waiting.retry.attempts, 1);
  assert.equal(waiting.retry.class, 'transient');
  assert.equal(waiting.retry.code, 'UPSTREAM_HTTP');
  assert.equal(waiting.retry.host, 'api.github.com');
  assert.equal(waiting.retry.firstFailedAt, new Date(f.now()).toISOString());
  assert.equal(waiting.retry.lastFailedAt, waiting.retry.firstFailedAt);
  assert.equal(waiting.retry.deadline, new Date(f.now() + 6 * 3600000).toISOString());
  assert.ok(Date.parse(waiting.notBefore) >= f.now() + 5 * 60000);
  assert.ok(Date.parse(waiting.notBefore) <= f.now() + 6 * 60000);
  assert.equal(waiting.sourceIssueId, undefined);
  assert.deepEqual(c.store.get('release', `local:${r.id}`), previous);
});

test('application wiring keeps nonretryable discovery failed without advancing a release', async (t) => {
  const f = upstreamFixture([new Response('{}', { status: 403 })]),
    upstream = new UpstreamClient(f),
    dir = tempDir('upstream-application-terminal-');
  const c = createApplication({
    dataDir: dir,
    password: 'fixture password',
    now: f.now,
    random: f.random,
    upstream,
  });
  t.after(() => c.store.close());
  const r = c.store.put('recipe', { ...recipe(), tenantId: 'local' });
  const previous = c.store.put('release', {
    id: `local:${r.id}`,
    tenantId: 'local',
    recipeId: r.id,
    version: '1.0',
    checkedAt: new Date(f.now() - 86400000).toISOString(),
  });
  const job = c.worker.queueDiscovery('local', r.id, {}, 'operator');
  await c.worker.run(job);
  const failed = c.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'UPSTREAM_HTTP');
  assert.equal(failed.sourceFailure.class, 'configuration');
  assert.equal(failed.notBefore, undefined);
  assert.equal(failed.retry, undefined);
  assert.equal(f.starts.length, 1);
  assert.equal(c.store.get('sourceIssue', `local:${r.id}`).class, 'configuration');
  assert.deepEqual(c.store.get('release', `local:${r.id}`), previous);
});

const recipe = () =>
  recipeSchema.parse({
    name: 'App',
    publisher: 'Vendor',
    source: 'github',
    githubRepository: 'vendor/app',
    githubChannel: 'stable',
    githubTagPattern: '*',
    githubAssetPattern: 'App-*-x64.msi',
    githubInstallerType: 'msi',
    architecture: 'x64',
    allowedHosts: ['api.github.com'],
    iconSource: 'installer',
    signerPattern: '*Vendor*',
    requireSignature: true,
  });
async function fixture() {
  const clock = upstreamFixture(),
    dir = tempDir('github-source-'),
    store = new Store(join(dir, 'store.sqlite'), { now: clock.now }),
    data = githubFixtureData(),
    github = new GitHubReleases(store, Buffer.alloc(32, 9), dir, {
      fetch: data.fetch,
      now: clock.now,
      sleep: clock.sleep,
      random: clock.random,
      disk: fixtureDisk(),
    });
  return { dir, store, data, github, clock };
}

test('FIX3 GitHub API connectivity failures carry transport facts', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  f.github.fetch = async () => {
    throw new Error('scripted network interruption');
  };
  await assert.rejects(f.github.request('https://api.github.com/repos/vendor/app'), (e) => {
    assert.equal(e.code, 'UPSTREAM_NETWORK');
    assert.equal(e.class, 'transient');
    assert.equal(e.retryable, true);
    assert.equal(e.httpStatus, undefined);
    assert.equal(e.status, 502);
    return true;
  });
});

for (const delay of [120000, 25200000])
  test(`GitHub asset API Retry-After ${delay}ms reaches the durable retry classifier`, async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    f.github.fetch = async () =>
      new Response('', { status: 429, headers: { 'retry-after': String(delay / 1000) } });
    await assert.rejects(
      f.github.request('https://api.github.com/repos/vendor/app/releases/assets/300'),
      (error) => {
        const failure = classifySourceFailure(error);
        assert.equal(failure.code, 'UPSTREAM_HTTP');
        assert.equal(failure.class, 'rate-limited');
        assert.equal(failure.httpStatus, 429);
        assert.equal(failure.retryAfterMs, delay);
        assert.equal(failure.host, 'api.github.com');
        return true;
      },
    );
  });

for (const reset of [undefined, 'not-a-reset', '0'])
  test(`GitHub asset quota evidence with reset ${reset} survives Worker build classification and paces requests`, async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    const worker = new Worker(f.store, {}, '.', f.dir, undefined, {
      now: f.clock.now,
      random: () => 0,
      upstream: f.github.upstream,
    });
    worker.github = f.github;
    f.store.put('tenant', { id: 'a', settings: defaults });
    const r = f.store.put('recipe', { ...recipe(), tenantId: 'a' });
    const release = await f.github.discover('a', r);
    const job = worker.enqueue(
      'build',
      'a',
      {
        recipeId: r.id,
        recipe: r,
        release,
        settings: defaults,
      },
      'operator',
    );
    let calls = 0;
    f.github.fetch = async () => {
      calls++;
      return new Response('', {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          ...(reset === undefined ? {} : { 'x-ratelimit-reset': reset }),
        },
      });
    };
    await assert.rejects(
      f.github.request('https://api.github.com/repos/vendor/app/releases/assets/300'),
      (error) => {
        assert.equal(error.rateLimitEvidence, true);
        assert.equal(error.credentialSpecific, true);
        assert.equal(error.upstreamHeld, true);
        assert.equal(error.retryAfterMs, reset === '0' ? 0 : undefined);
        const outcome = worker.buildFailure(job, error, true);
        assert.equal(outcome.waiting, true);
        assert.equal(outcome.job.retry.class, 'rate-limited');
        assert.equal(outcome.job.retry.attempts, 1);
        assert.equal(Date.parse(outcome.job.notBefore) - f.clock.now(), 300000);
        return true;
      },
    );
    assert.equal(f.github.upstream.holdUntil('api.github.com'), f.clock.now() + 2000);
    assert.equal(
      f.github.upstream.holdUntil(
        'api.github.com',
        f.github.metadataOptions('other-token', 'other'),
      ),
      null,
    );
    await assert.rejects(
      f.github.request('https://api.github.com/repos/vendor/app/releases/assets/300'),
      (error) => {
        assert.equal(error.code, 'UPSTREAM_ON_HOLD');
        assert.equal(error.requestSent, false);
        return true;
      },
    );
    assert.equal(calls, 1);
  });

test('GitHub token asset Retry-After shares discovery identity without holding other credentials or customers', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const token = 'github_pat_asset_fixture';
  const a = await f.github.connect('a', { repository: 'vendor/app', token }, 'admin');
  const b = await f.github.connect('b', { repository: 'vendor/app', token }, 'admin');
  f.store.put('tenant', { id: 'a', settings: defaults });
  const r = f.store.put('recipe', { ...recipe(), tenantId: 'a', githubConnectionId: a.id });
  const other = { ...recipe(), githubConnectionId: b.id };
  const release = await f.github.discover('a', r);
  const worker = new Worker(f.store, {}, '.', f.dir, undefined, {
    now: f.clock.now,
    random: () => 0,
    upstream: f.github.upstream,
  });
  worker.github = f.github;
  const job = worker.enqueue(
    'build',
    'a',
    {
      recipeId: r.id,
      recipe: r,
      release,
      settings: defaults,
    },
    'operator',
  );
  let assetCalls = 0;
  f.github.fetch = async (url, options) => {
    if (String(url).includes('/releases/assets/')) {
      assetCalls++;
      return new Response('', { status: 429, headers: { 'retry-after': '600' } });
    }
    return f.data.fetch(url, options);
  };
  await assert.rejects(f.github.download('a', r, release, randomUUID()), (error) => {
    assert.equal(error.upstreamHeld, true);
    const outcome = worker.buildFailure(job, error, true);
    assert.equal(outcome.waiting, true);
    assert.equal(Date.parse(outcome.job.notBefore) - f.clock.now(), 600000);
    return true;
  });
  const options = f.github.discoveryReadOptions('a', r);
  assert.equal(f.github.upstream.holdUntil('api.github.com', options), f.clock.now() + 600000);
  assert.equal(f.github.upstream.holdUntil('api.github.com'), null);
  assert.equal(
    f.github.upstream.holdUntil('api.github.com', f.github.discoveryReadOptions('b', other)),
    null,
  );
  assert.equal(
    f.github.upstream.holdUntil(
      'api.github.com',
      f.github.metadataOptions('replacement-token', `a:${a.id}`),
    ),
    null,
  );
  await assert.rejects(
    f.github.request(
      'https://api.github.com/repos/vendor/app/releases/assets/300',
      token,
      'application/octet-stream',
      undefined,
      `a:${a.id}`,
    ),
    (error) => error.code === 'UPSTREAM_ON_HOLD' && error.requestSent === false,
  );
  assert.equal(assetCalls, 1);
  f.github.fetch = f.data.fetch;
  await f.github.request(
    'https://api.github.com/repos/vendor/app/releases/assets/300',
    token,
    'application/octet-stream',
    undefined,
    `b:${b.id}`,
  );
  await f.github.request(
    'https://api.github.com/repos/vendor/app/releases/assets/300',
    'replacement-token',
    'application/octet-stream',
    undefined,
    `a:${a.id}`,
  );
});

test('GitHub asset precheck respects an existing scoped hold and leaves an unrelated token free', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const heldOptions = f.github.metadataOptions('held-token', 'customer:connection');
  f.github.upstream.fetch = async () =>
    new Response('', { status: 429, headers: { 'retry-after': '600' } });
  await assert.rejects(
    f.github.upstream.read('https://api.github.com/repos/vendor/app', heldOptions),
  );
  let requests = 0;
  f.github.fetch = async () => {
    requests++;
    return new Response(f.data.bytes);
  };
  await assert.rejects(
    f.github.request(
      'https://api.github.com/repos/vendor/app/releases/assets/300',
      'held-token',
      'application/octet-stream',
      undefined,
      'customer:connection',
    ),
    (error) => error.code === 'UPSTREAM_ON_HOLD' && error.requestSent === false,
  );
  assert.equal(requests, 0);
  await f.github.request(
    'https://api.github.com/repos/vendor/app/releases/assets/300',
    'other-token',
    'application/octet-stream',
    undefined,
    'customer:connection',
  );
  assert.equal(requests, 1);
});

test('GitHub uncredentialed Retry-After without quota evidence holds the whole origin', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  f.github.fetch = async () => new Response('', { status: 429, headers: { 'retry-after': '600' } });
  await assert.rejects(
    f.github.request('https://api.github.com/repos/vendor/app/releases/assets/300'),
  );
  assert.equal(
    f.github.upstream.holdUntil('api.github.com', f.github.metadataOptions('other-token', 'other')),
    f.clock.now() + 600000,
  );
});

test('GitHub asset permission 403 remains terminal in Worker without creating a hold', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const worker = new Worker(f.store, {}, '.', f.dir, undefined, {
    now: f.clock.now,
    random: () => 0,
    upstream: f.github.upstream,
  });
  f.github.fetch = async () => new Response('', { status: 403 });
  await assert.rejects(
    f.github.request('https://api.github.com/repos/vendor/app/releases/assets/300'),
    (error) => {
      const outcome = worker.buildFailure({ payload: {} }, error, true);
      assert.equal(outcome.waiting, false);
      assert.equal(classifySourceFailure(error).class, 'configuration');
      return true;
    },
  );
  assert.equal(f.github.upstream.holdUntil('api.github.com'), null);
});

for (const [status, headers, classification] of [
  [401, {}, 'configuration'],
  [403, {}, 'configuration'],
  [403, { 'x-ratelimit-remaining': '0' }, 'rate-limited'],
  [404, {}, 'configuration'],
  [429, {}, 'rate-limited'],
  [503, {}, 'transient'],
])
  test(`FIX3 GitHub asset API HTTP ${status} ${classification} retains the actual HTTP facts`, async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    f.github.fetch = async () => new Response('', { status, headers });
    await assert.rejects(
      f.github.request('https://api.github.com/repos/vendor/app/releases/assets/300'),
      (e) => {
        assert.equal(e.code, 'UPSTREAM_HTTP');
        assert.equal(e.httpStatus, status);
        assert.equal(e.class, classification);
        assert.equal(e.retryable, classification !== 'configuration');
        return true;
      },
    );
  });

for (const condition of ['cdn-network', 'cdn-http', 'body-interrupted'])
  test(`FIX3 GitHub installer ${condition} remains a transport failure and releases staging`, async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    const r = recipe(),
      release = await f.github.discover('a', r),
      jobId = randomUUID();
    f.data.redirect = 'https://release-assets.githubusercontent.com/fixture';
    f.github.fetch = async (url, options) => {
      if (String(url).includes('githubusercontent.com')) {
        if (condition === 'cdn-network') throw new Error('scripted CDN interruption');
        if (condition === 'cdn-http') return new Response('', { status: 503 });
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('scripted body interruption'));
            },
          }),
        );
      }
      return f.data.fetch(url, options);
    };
    await assert.rejects(f.github.download('a', r, release, jobId), (e) => {
      assert.equal(e.code, condition === 'cdn-http' ? 'UPSTREAM_HTTP' : 'UPSTREAM_NETWORK');
      assert.equal(e.class, 'transient');
      assert.equal(e.retryable, true);
      assert.equal(e.httpStatus, condition === 'cdn-http' ? 503 : undefined);
      assert.equal(e.host, 'release-assets.githubusercontent.com');
      return true;
    });
    await assert.rejects(access(join(f.dir, 'private', 'github-downloads', jobId)));
    assert.equal(f.github.storage.pending.size, 0);
  });

for (const status of [429, 503])
  test(`GitHub CDN HTTP ${status} preserves the final host and dated Retry-After`, async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    const r = recipe(),
      release = await f.github.discover('a', r),
      jobId = randomUUID(),
      retryAt = new Date(f.clock.now() + 180000).toUTCString();
    f.data.redirect = 'https://release-assets.githubusercontent.com/fixture';
    f.github.fetch = async (url, options) => {
      if (String(url).startsWith('https://release-assets.githubusercontent.com/'))
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/fixture?private=token' },
        });
      if (String(url).startsWith('https://objects.githubusercontent.com/'))
        return new Response('', { status, headers: { 'retry-after': retryAt } });
      return f.data.fetch(url, options);
    };
    await assert.rejects(f.github.download('a', r, release, jobId), (error) => {
      const failure = classifySourceFailure(error);
      assert.equal(failure.code, 'UPSTREAM_HTTP');
      assert.equal(failure.httpStatus, status);
      assert.equal(failure.class, 'rate-limited');
      assert.equal(failure.retryAfterMs, Date.parse(retryAt) - f.clock.now());
      assert.equal(failure.host, 'objects.githubusercontent.com');
      assert.doesNotMatch(JSON.stringify(error), /private=token/);
      return true;
    });
    await assert.rejects(access(join(f.dir, 'private', 'github-downloads', jobId)));
    assert.equal(f.github.storage.pending.size, 0);
  });

for (const [status, cdn] of [
  [503, false],
  [503, true],
  [404, false],
  [404, true],
  [401, false],
  [401, true],
])
  test(`GitHub installer HTTP ${status} CDN ${cdn} body cancellation failure preserves HTTP facts`, async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    const r = recipe(),
      release = await f.github.discover('a', r),
      jobId = randomUUID();
    f.github.fetch = async (url, options) => {
      if (cdn && String(url).includes('/releases/assets/'))
        return new Response(null, {
          status: 302,
          headers: { location: 'https://release-assets.githubusercontent.com/fixture' },
        });
      if (
        String(url).includes('/releases/assets/') ||
        String(url).includes('githubusercontent.com')
      )
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('scripted body interruption before cancellation'));
            },
          }),
          { status },
        );
      return f.data.fetch(url, options);
    };
    await assert.rejects(f.github.download('a', r, release, jobId), (e) => {
      assert.equal(e.code, 'UPSTREAM_HTTP');
      assert.equal(e.httpStatus, status);
      assert.equal(e.class, status === 503 ? 'transient' : 'configuration');
      assert.equal(e.retryable, status === 503);
      return true;
    });
    await assert.rejects(access(join(f.dir, 'private', 'github-downloads', jobId)));
    assert.equal(f.github.storage.pending.size, 0);
  });

for (const cdn of [false, true])
  test(`GitHub installer HTTP 302 CDN ${cdn} body cancellation failure continues to the next hop`, async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    const r = recipe(),
      release = await f.github.discover('a', r),
      jobId = randomUUID(),
      destination = 'https://objects.githubusercontent.com/fixture';
    if (cdn) f.data.redirect = 'https://release-assets.githubusercontent.com/fixture';
    f.github.fetch = async (url, options) => {
      if (cdn ? String(url) === f.data.redirect : String(url).includes('/releases/assets/'))
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('scripted body interruption before cancellation'));
            },
          }),
          { status: 302, headers: { location: destination } },
        );
      return f.data.fetch(url, options);
    };
    const seen = [];
    // What the listener does with a report is not the download's concern.
    const download = await f.github.download('a', r, release, jobId, (...sizes) => {
      seen.push(sizes);
      throw Error('listener');
    });
    t.after(() => download.cleanup());
    assert.deepEqual(seen.at(-1), [f.data.bytes.length, f.data.bytes.length]);
    assert.deepEqual(await readFile(join(download.plan.root, '0.' + release.type)), f.data.bytes);
    assert.equal(download.plan.fingerprint, release.sha256.toUpperCase());
    assert.ok(f.data.requests.some((request) => request.url === destination));
    assert.equal(f.github.storage.pending.size, 0);
    await download.cleanup();
    await assert.rejects(access(join(f.dir, 'private', 'github-downloads', jobId)));
  });

for (const code of ['ENOSPC', 'EACCES'])
  for (const operation of ['mkdir', 'open', 'writeFile', 'sync'])
    for (const structured of [false, true])
      test(`GitHub local staging ${operation} ${code} (filesystem facts: ${structured}) stays unclassified`, async (t) => {
        const f = await fixture();
        t.after(() => f.store.close());
        const r = recipe(),
          release = await f.github.discover('a', r),
          jobId = randomUUID(),
          root = join(f.dir, 'private', 'github-downloads', jobId),
          file = join(root, '0.' + release.type),
          localError = Object.assign(new Error('scripted local staging failure'), {
            code,
            ...(structured ? { syscall: operation, path: file } : {}),
          });
        const open = fs.open;
        if (operation === 'mkdir' || operation === 'open') {
          const original = fs[operation];
          t.mock.method(fs, operation, async (path, ...args) => {
            if (path === (operation === 'mkdir' ? root : file)) throw localError;
            return original(path, ...args);
          });
        } else {
          t.mock.method(fs, 'open', async (path, ...args) => {
            const handle = await open(path, ...args);
            if (path === file)
              t.mock.method(handle, operation, async () => {
                throw localError;
              });
            return handle;
          });
        }
        syncBuiltinESMExports();
        t.after(() => {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        });
        await assert.rejects(f.github.download('a', r, release, jobId), (e) => {
          assert.equal(e, localError);
          const failure = classifySourceFailure(e, { source: 'github' });
          assert.equal(failure.code, code);
          assert.equal(failure.class, 'unclassified');
          assert.equal(failure.retryable, false);
          assert.notEqual(failure.entryId, 'upstream-network');
          return true;
        });
        await assert.rejects(access(root));
        assert.equal(f.github.storage.pending.size, 0);
      });

test('FIX3 genuine GitHub configuration failures remain configuration', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  assert.throws(
    () => githubRepository('https://other.test/vendor/app'),
    (e) => e.code === 'SOURCE_CONFIGURATION' && e.class === 'configuration',
  );
  await assert.rejects(
    f.github.request('https://other.test/asset'),
    (e) => e.code === 'SOURCE_CONFIGURATION' && e.class === 'configuration',
  );
  assert.throws(
    () => f.github.connection('a', randomUUID(), 'vendor/app'),
    (e) => e.code === 'SOURCE_CONFIGURATION' && e.class === 'configuration',
  );
});

test('GitHub disconnect refuses recipes in this customer and lists their names', async () => {
  const f = await fixture();
  try {
    f.store.put('githubConnection', {
      id: 'connection',
      tenantId: 'a',
      repository: 'vendor/app',
      tokenEncrypted: 'kept',
    });
    f.store.put('recipe', {
      ...recipe(),
      id: 'used',
      tenantId: 'a',
      name: 'Important app',
      githubConnectionId: 'connection',
    });
    assert.throws(
      () => f.github.remove('a', 'connection', 'admin'),
      (e) => e.status === 409 && e.message.includes('Important app'),
    );
    assert.equal(f.store.get('githubConnection', 'connection').tokenEncrypted, 'kept');
    f.store.remove('recipe', 'used');
    f.store.put('recipe', {
      ...recipe(),
      id: 'other',
      tenantId: 'b',
      githubConnectionId: 'connection',
    });
    assert.equal(f.github.remove('a', 'connection', 'admin').ok, true);
  } finally {
    f.store.close();
  }
});

test('repository and wildcard validation reject destinations, paths and invalid version tags', () => {
  assert.equal(githubRepository('https://github.com/Vendor/App.git'), 'vendor/app');
  for (const v of [
    'https://evil.test/vendor/app',
    'https://token@github.com/vendor/app',
    'https://github.com/vendor/app?token=x',
    'vendor/../app',
    'https://github.com/vendor/app/releases',
    'file:///tmp/a',
    'vendor/..',
  ])
    assert.throws(() => githubRepository(v));
  assert.equal(githubMatch('App-*-x64.msi', 'App-1.2.3-x64.msi'), true);
  assert.equal(githubMatch('App-*-x64.msi', 'App-1.2.3-arm64.msi'), false);
  assert.equal(githubMatch('app*', 'App'), false);
  assert.equal(githubVersion('desktop-v1.2.3-beta.1'), '1.2.3');
  for (const tag of ['nightly', 'v1.2.3-to-2.0.0', 'v999999.1', 'v1.2.3.4.5'])
    assert.throws(() => githubVersion(tag));
});
test('stable discovery pins repository, release, asset and digest; missing/ambiguous matches fail', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const r = recipe(),
    release = await f.github.discover('a', r);
  assert.equal(release.version, '1.2.3');
  assert.equal(release.github.asset.id, 300);
  assert.equal(release.sha256, f.data.assets[0].digest.slice(7).toUpperCase());
  f.data.assets.push({ ...f.data.assets[0], id: 301, name: 'App-1.2.4-x64.msi' });
  await assert.rejects(f.github.discover('a', r), /2 installers/);
  f.data.assets = [];
  await assert.rejects(f.github.discover('a', r), /0 installers/);
});
test('prerelease and product channel selection excludes drafts and chooses the highest version', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  f.data.releases = [
    { ...f.data.release, tag_name: 'desktop-v1.2.3-beta.1', prerelease: true },
    {
      ...f.data.release,
      id: 203,
      tag_name: 'desktop-v1.1.99-beta.1',
      prerelease: true,
      published_at: '2026-09-03T00:00:00Z',
    },
    {
      ...f.data.release,
      id: 201,
      tag_name: 'other-v9.0',
      prerelease: true,
      published_at: '2026-09-02T00:00:00Z',
    },
    { ...f.data.release, id: 202, tag_name: 'desktop-v9.0', prerelease: true, draft: true },
  ];
  const r = { ...recipe(), githubChannel: 'prerelease', githubTagPattern: 'desktop-*' },
    release = await f.github.discover('a', r);
  assert.equal(release.github.tag, 'desktop-v1.2.3-beta.1');
  f.data.releases = [];
  await assert.rejects(f.github.discover('a', r), /No published release/);
});

test('stable discovery does not choose a newer-dated backport', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  f.data.releases = [
    { ...f.data.release, id: 201, tag_name: 'v1.1.99', published_at: '2026-09-03T00:00:00Z' },
    f.data.release,
  ];
  f.data.release = f.data.releases[0];
  assert.equal((await f.github.discover('a', recipe())).version, '1.2.3');
  const requests = f.data.requests.filter((request) =>
    /\/releases(?:\/latest|\?)/.test(request.url),
  );
  assert.equal(requests.length, 2);
  assert.match(requests[0].url, /\/releases\/latest$/);
  assert.match(requests[1].url, /per_page=100/);
});
test('private credentials are encrypted, isolated, replaceable and excluded from portable profiles', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const token = 'github_pat_fixture_secret',
    connection = await f.github.connect('a', { repository: 'vendor/app', token }, 'admin');
  assert.ok(!JSON.stringify(f.github.list('a')).includes(token));
  assert.ok(!JSON.stringify(f.store.all('githubConnection')).includes(token));
  assert.deepEqual(f.github.list('b'), []);
  const r = { ...recipe(), githubConnectionId: connection.id };
  await assert.rejects(f.github.discover('b', r), /does not belong/);
  const release = await f.github.discover('a', r);
  assert.ok(!JSON.stringify(release).includes(token));
  assert.equal(f.data.requests.at(-1).options.headers.Authorization, 'Bearer ' + token);
  const portable = exportProfile(r);
  assert.equal(portable.spec.recipe.githubConnectionId, undefined);
  assert.equal(portable.spec.references.githubConnectionId, 'binding-githubConnectionId');
  await f.github.connect(
    'a',
    { repository: 'vendor/app', token: 'github_pat_replaced' },
    'admin',
    connection.id,
  );
  assert.equal(f.github.list('a').length, 1);
  f.github.remove('a', connection.id, 'admin');
  await assert.rejects(f.github.discover('a', r), /does not belong/);
});
test('downloads verify bytes, stage a standard packaging plan, and never forward tokens to CDN', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const c = await f.github.connect(
      'a',
      { repository: 'vendor/app', token: 'github_pat_download' },
      'admin',
    ),
    r = { ...recipe(), githubConnectionId: c.id };
  f.data.redirect = 'https://release-assets.githubusercontent.com/asset?signature=temporary';
  const release = await f.github.discover('a', r),
    download = await f.github.download('a', r, release, randomUUID());
  assert.equal(await readFile(join(download.plan.root, '0.msi'), 'utf8'), f.data.bytes.toString());
  assert.equal(download.plan.primaryPath, 'Installer.msi');
  assert.equal(f.data.requests.at(-1).options.headers.Authorization, undefined);
  assert.ok(!JSON.stringify(download.plan).includes('signature=temporary'));
  await download.cleanup();
  await assert.rejects(access(download.plan.root));
});
test('unsafe redirects, changed metadata, checksum mismatch and ambiguous replacement assets stop builds', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const r = recipe(),
    release = await f.github.discover('a', r);
  f.data.redirect = 'https://127.0.0.1/secret';
  await assert.rejects(f.github.download('a', r, release, randomUUID()), /unsupported destination/);
  assert.ok(!f.data.requests.some((x) => x.url.includes('127.0.0.1')));
  f.data.redirect = null;
  f.data.bytes = Buffer.from('xxxxxxxxxxxxxxxxxxxxxxx');
  await assert.rejects(
    f.github.download('a', r, release, randomUUID()),
    /size or SHA256|expected size/,
  );
  f.data.assets[0].updated_at = '2026-09-02T00:00:00Z';
  await assert.rejects(f.github.download('a', r, release, randomUUID()), /changed or disappeared/);
  f.data.assets[0].updated_at = release.github.asset.updatedAt;
  f.data.assets.push({ ...f.data.assets[0], id: 301, name: 'App-9.0-x64.msi' });
  await assert.rejects(f.github.download('a', r, release, randomUUID()), /ambiguous/);
  await assert.rejects(
    f.github.download('a', { ...r, githubAssetPattern: 'other*' }, release, randomUUID()),
    /selection changed/,
  );
});
test('missing digest requires a signature; HTTP failures do not select cached or older releases', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  f.data.assets[0].digest = null;
  await assert.rejects(
    f.github.discover('a', { ...recipe(), requireSignature: false }),
    /no SHA256/,
  );
  assert.equal((await f.github.discover('a', recipe())).sha256, null);
  for (const [status, pattern] of [
    [401, /invalid or expired/],
    [404, /not found/],
    [429, /rate-limited/],
    [500, /HTTP 500/],
  ]) {
    f.clock.advance(10000);
    f.data.status = status;
    await assert.rejects(f.github.discover('a', recipe()), pattern);
  }
});
test('GitHub recipe and build identities change with asset rules, versions and PSADT settings', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  const r = recipe(),
    release = await f.github.discover('a', r),
    payload = { recipe: r, release, settings: defaults };
  assert.notEqual(recipeIdentity(r), recipeIdentity({ ...r, githubAssetPattern: 'app-*-x64.msi' }));
  assert.notEqual(discoveryKey(r), discoveryKey({ ...r, githubChannel: 'prerelease' }));
  assert.notEqual(
    buildKey('.', payload),
    buildKey('.', { ...payload, settings: { ...defaults, companyName: 'Changed branding' } }),
  );
  assert.notEqual(
    buildKey('.', payload),
    buildKey('.', { ...payload, release: { ...release, sourceFingerprint: 'changed' } }),
  );
});
test('worker uses GitHub discovery and verified staging, preserves recipe settings and cleans temporary files', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  f.store.put('tenant', { id: 'a', settings: defaults });
  const r = f.store.put('recipe', { ...recipe(), tenantId: 'a' });
  let received;
  const worker = new Worker(f.store, {}, '.', f.dir, async (_root, action, payload) => {
    assert.equal(action, 'Build');
    received = payload;
    assert.equal(
      await readFile(join(payload.customSource.root, '0.msi'), 'utf8'),
      f.data.bytes.toString(),
    );
    return { signature: 'Valid' };
  });
  worker.github = f.github;
  const discover = worker.queueDiscovery('a', r.id, { buildAfterDiscovery: true }, 'operator');
  await worker.run(discover);
  assert.equal(f.store.get('job', discover.id).status, 'succeeded');
  const build = f.store.all('job', 'a').find((j) => j.kind === 'build');
  await worker.run(build);
  assert.equal(f.store.get('job', build.id).status, 'succeeded');
  assert.equal(received.recipe.source, 'github');
  assert.equal(received.settings.companyName, defaults.companyName);
  await assert.rejects(access(received.customSource.root));
  assert.equal(f.store.all('publication').length, 0);
});
windowsTest(
  'GitHub staging builds real PSADT source, branding and detection without executing the installer',
  async (t) => {
    const f = await fixture();
    t.after(() => f.store.close());
    f.data.release.tag_name = 'v1.0';
    f.data.assets[0].name = 'App-1.0-x64.msi';
    const runtime = join(f.dir, 'runtime');
    await mkdir(runtime, { recursive: true });
    await cp(resolve('runtime/PSADT'), join(runtime, 'PSADT'), { recursive: true });
    const tool = Buffer.from('Fixture executable; launching is replaced');
    await writeFile(join(runtime, 'IntuneWinAppUtil.exe'), tool);
    await writeFile(
      join(runtime, 'runtime-lock.json'),
      JSON.stringify({
        intuneWinSha256: createHash('sha256').update(tool).digest('hex').toUpperCase(),
      }),
    );
    const r = {
        ...recipe(),
        signerPattern: 'CN=Fixture Vendor, O=Fixture Vendor',
        detectionPath: 'C:\\Program Files\\App',
        detectionFile: 'App.exe',
        iconBase64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
      },
      release = await f.github.discover('a', r),
      download = await f.github.download('a', r, release, randomUUID()),
      outputRoot = join(f.dir, 'build'),
      payload = join(f.dir, 'payload.json');
    try {
      await writeFile(
        payload,
        JSON.stringify({
          recipe: r,
          release,
          customSource: download.plan,
          settings: { ...defaults, companyName: 'GitHub branding fixture' },
          runtimeRoot: runtime,
          outputRoot,
        }),
      );
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          resolve('test/custom-sources-build-fixture.ps1'),
          '-PayloadPath',
          payload,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000, maxBuffer: 2 * 1024 ** 2 },
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const build = JSON.parse(result.stdout.match(/CUSTOM_BUILD_RESULT:(.*)/)[1]);
      assert.equal(build.signature, 'Valid');
      assert.equal(build.installerSha256, release.sha256);
      assert.equal(build.updatesSupported, true);
      assert.match(
        await readFile(join(outputRoot, 'Source', 'Config', 'config.psd1'), 'utf8'),
        /GitHub branding fixture/,
      );
      assert.equal(
        await readFile(join(outputRoot, 'Source', 'Files', 'Installer.msi'), 'utf8'),
        f.data.bytes.toString(),
      );
      assert.match(await readFile(build.packagePath, 'utf8'), /simulated package/);
      assert.ok(!JSON.stringify(build).includes('github_pat_'));
    } finally {
      await download.cleanup();
    }
  },
);
test('mounted GitHub routes enforce session, CSRF, role, tenant and secret boundaries', async (t) => {
  const clock = upstreamFixture(),
    dir = tempDir('github-api-'),
    data = githubFixtureData(),
    c = createApplication({
      dataDir: dir,
      password: 'GitHub fixture password 2026',
      now: clock.now,
      upstream: new UpstreamClient({ ...clock, fetch: data.fetch }),
      githubOptions: { fetch: data.fetch },
    }),
    server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    c.store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body, token = csrf) => {
    const response = await fetch(base + path, {
      method,
      headers: { cookie, 'x-csrf-token': token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json(), headers: response.headers };
  };
  const login = async (username, password) => {
    const result = await api('/login', 'POST', { username, password });
    cookie = result.headers.get('set-cookie').split(';')[0];
    csrf = result.data.csrf;
  };
  assert.equal((await api('/tenants/local/github/connections')).status, 401);
  await login('admin', 'GitHub fixture password 2026');
  const input = { repository: 'vendor/app', token: 'github_pat_API_fixture' };
  assert.equal(
    (await api('/tenants/local/github/connections', 'POST', input, 'wrong')).status,
    403,
  );
  const connection = await api('/tenants/local/github/connections', 'POST', input);
  assert.equal(connection.status, 201);
  assert.ok(!JSON.stringify((await api('/tenants/local/state')).data).includes(input.token));
  c.store.put('tenant', { id: 'other', settings: defaults });
  const r = {
    ...recipe(),
    signerPattern: 'CN=Vendor, O=Vendor',
    githubConnectionId: connection.data.id,
  };
  assert.equal((await api('/tenants/other/recipes', 'POST', r)).status, 404);
  assert.equal((await api('/tenants/local/recipes', 'POST', r)).status, 201);
  assert.equal((await api('/library', 'POST', { recipe: r })).status, 409);
  c.store.put('user', {
    id: 'viewer',
    name: 'Viewer',
    role: 'viewer',
    tenantIds: ['local'],
    passwordHash: passwordHash('Viewer github fixture 2026'),
  });
  await login('viewer', 'Viewer github fixture 2026');
  assert.equal((await api('/tenants/local/github/connections')).status, 200);
  assert.equal((await api('/tenants/local/github/preview', 'POST', {})).status, 403);
  assert.equal((await api('/tenants/other/github/connections')).status, 404);
});
