import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubReleases } from '../server/github-releases.js';
import { encrypt } from '../server/security.js';
import { discoveryKey } from '../server/domain.js';
import { lifecycleFixture } from './source-fix6-fixture.js';

test('SALV-1 worker prechecks find credential holds created with another representation', async (t) => {
  const f = lifecycleFixture(t),
    key = Buffer.alloc(32, 11),
    github = new GitHubReleases(f.store, key, f.dir, { upstream: f.upstream, now: f.now });
  f.worker.github = github;
  const recipe = f.store.put('recipe', {
    id: 'representation',
    tenantId: 'customer',
    name: 'GitHub',
    source: 'github',
    githubRepository: 'vendor/app',
    githubConnectionId: 'connection',
    architecture: 'x64',
    filters: {},
  });
  f.store.put('githubConnection', {
    id: 'connection',
    tenantId: 'customer',
    repository: 'vendor/app',
    tokenEncrypted: encrypt('fixture_representation', key),
  });
  f.store.put('job', {
    id: 'host-history',
    tenantId: 'customer',
    kind: 'discover',
    status: 'recovered',
    payload: { recipeId: recipe.id },
    retry: { host: 'api.github.com', class: 'rate-limited' },
  });
  let requests = 0,
    discoveries = 0;
  f.upstream.fetch = async () => {
    requests++;
    return new Response('{}', { status: 429, headers: { 'retry-after': '3600' } });
  };
  const options = github.discoveryReadOptions('customer', recipe);
  await assert.rejects(
    f.upstream.read('https://api.github.com/repos/vendor/app', {
      ...options,
      headers: { ...options.headers, Accept: 'application/octet-stream', 'User-Agent': 'fixture' },
    }),
    { httpStatus: 429 },
  );
  github.discover = async () => {
    discoveries++;
    throw new Error('Held discovery should not run');
  };
  for (const scheduled of [false, true]) {
    const job = f.worker.queueDiscovery('customer', recipe.id, { scheduled }, 'operator');
    if (!scheduled) assert.equal(job.waitReason, 'source-hold');
    await f.worker.run(job);
    const result = f.store.get('job', job.id);
    assert.equal(result.status, 'queued');
    assert.equal(result.sourceHold.until, new Date(f.now() + 3600000).toISOString());
    assert.equal(result.sourceReadFailed, false);
    f.store.remove('job', job.id);
  }
  assert.equal(requests, 1);
  assert.equal(discoveries, 0);
});

for (const condition of ['anonymous', 'token B', 'origin', 'bridge', 'circuit'])
  test(`FIX6 s2 ${condition} hold uses the same customer scope in queueDiscovery and run`, async (t) => {
    const f = lifecycleFixture(t),
      key = Buffer.alloc(32, 7),
      calls = [];
    const github = new GitHubReleases(f.store, key, f.dir, { upstream: f.upstream, now: f.now });
    f.worker.github = github;
    let limit = null;
    f.upstream.fetch = async (_url, init) => {
      const auth = new Headers(init.headers).get('authorization');
      calls.push(auth);
      if (auth === limit)
        return new Response('{}', {
          status: 403,
          headers: {
            'x-ratelimit-remaining': '0',
            'x-ratelimit-reset': String((f.now() + 3600000) / 1000),
          },
        });
      return new Response('{}');
    };
    const recipes = new Map();
    for (const tenantId of ['a', 'b', 'c']) {
      f.store.put('tenant', { id: tenantId, name: tenantId });
      const recipe = f.store.put('recipe', {
        id: 'r' + tenantId,
        tenantId,
        name: 'GitHub',
        source: 'github',
        githubRepository: 'vendor/app',
        ...(tenantId !== 'a' ? { githubConnectionId: 'connection-' + tenantId } : {}),
        architecture: 'x64',
        filters: {},
      });
      recipes.set(tenantId, recipe);
      if (tenantId !== 'a')
        f.store.put('githubConnection', {
          id: recipe.githubConnectionId,
          tenantId,
          repository: 'vendor/app',
          tokenEncrypted: encrypt('fixture_token_' + tenantId, key),
        });
      // Recovered host history is what enables worker prechecks in the reviewer reproduction.
      f.store.put('job', {
        id: 'history-' + tenantId,
        tenantId,
        kind: 'discover',
        status: 'recovered',
        payload: { recipeId: recipe.id, discoveryKey: discoveryKey(recipe) },
        retry: { state: 'recovered', host: 'api.github.com', class: 'rate-limited' },
        sourceFailure: {
          code: 'UPSTREAM_HTTP',
          httpStatus: 403,
          class: 'rate-limited',
          host: 'api.github.com',
        },
      });
    }
    // Only the external release-selection result is doubled: real credentials/json/upstream derive scope.
    github.discover = async (tenantId, recipe) => {
      await github.json(
        'https://api.github.com/repos/vendor/app/releases/latest',
        github.credentials(tenantId, recipe),
        `${tenantId}:${recipe.githubConnectionId || 'public'}`,
      );
      return {
        source: 'github',
        version: '1.0.0',
        type: 'exe',
        architecture: 'x64',
        uri: 'https://example.test/setup.exe',
      };
    };
    if (condition === 'anonymous' || condition === 'token B') {
      limit = condition === 'anonymous' ? null : 'Bearer fixture_token_b';
      const who = condition === 'anonymous' ? 'a' : 'b';
      await assert.rejects(
        github.json(
          'https://api.github.com/repos/vendor/app/releases/latest',
          github.credentials(who, recipes.get(who)),
          `${who}:${recipes.get(who).githubConnectionId || 'public'}`,
        ),
        { httpStatus: 403 },
      );
    } else if (condition === 'circuit') {
      f.upstream.fetch = async () => {
        throw Object.assign(Error('reset'), { code: 'ECONNRESET' });
      };
      for (let i = 0; i < 2; i++)
        await assert.rejects(github.json('https://api.github.com/repos/vendor/app'));
    } else {
      // Both anonymous Retry-After and bridge reports establish an origin-wide hold.
      if (condition === 'origin') {
        f.upstream.fetch = async () =>
          new Response('{}', { status: 429, headers: { 'retry-after': '3600' } });
        await assert.rejects(github.json('https://api.github.com/repos/vendor/app'), {
          httpStatus: 429,
        });
      } else f.upstream.hold('api.github.com', 3600000, { code: 'UPSTREAM_HTTP', httpStatus: 429 });
    }
    calls.length = 0;
    // Success after the condition has been established; held requests still never fetch.
    f.upstream.fetch = async (_url, init) => {
      calls.push(new Headers(init.headers).get('authorization'));
      return new Response('{}');
    };
    for (const who of ['a', 'b', 'c']) {
      const blocked =
        !['anonymous', 'token B'].includes(condition) ||
        who === (condition === 'anonymous' ? 'a' : 'b');
      const job = f.worker.queueDiscovery(who, recipes.get(who).id, {}, 'operator');
      assert.equal(job.waitReason, blocked ? 'source-hold' : undefined, who + ' queue scope');
      await f.worker.run(job);
      const result = f.store.get('job', job.id);
      assert.equal(result.status, blocked ? 'queued' : 'succeeded', who + ' execution scope');
      assert.equal(
        calls.filter((auth) => auth === (who === 'a' ? null : 'Bearer fixture_token_' + who))
          .length,
        blocked ? 0 : 1,
      );
      // Independently exercise execution on a scheduled job without a queue-time hold.
      f.store.remove('job', job.id);
      const scheduled = f.worker.queueDiscovery(
        who,
        recipes.get(who).id,
        { scheduled: true },
        'automatic',
      );
      await f.worker.run(scheduled);
      assert.equal(f.store.get('job', scheduled.id).status, blocked ? 'queued' : 'succeeded');
    }
  });

test('FIX6 unknown GitHub credential identity consults origin holds only and leaves quota enforcement to the client', async (t) => {
  const f = lifecycleFixture(t);
  const recipe = f.store.put('recipe', {
    id: 'unknown',
    tenantId: 'customer',
    name: 'GitHub',
    source: 'github',
    githubRepository: 'vendor/app',
    architecture: 'x64',
    filters: {},
  });
  f.store.put('job', {
    id: 'history',
    tenantId: 'customer',
    kind: 'discover',
    status: 'recovered',
    payload: { recipeId: recipe.id },
    retry: { host: 'api.github.com', class: 'rate-limited' },
  });
  f.upstream.hold('api.github.com', 3600000, {
    scope: 'anonymous',
    code: 'UPSTREAM_HTTP',
    httpStatus: 403,
  });
  let calls = 0;
  f.worker.github = {
    discover: async () => {
      calls++;
      return {
        source: 'github',
        version: '1.0.0',
        type: 'exe',
        architecture: 'x64',
        uri: 'https://example.test/setup.exe',
      };
    },
  };
  const job = f.worker.queueDiscovery('customer', recipe.id, {}, 'operator');
  assert.equal(job.notBefore, undefined);
  await f.worker.run(job);
  assert.equal(calls, 1);
  f.upstream.hold('api.github.com', 3600000);
  const held = f.worker.queueDiscovery('customer', recipe.id, {}, 'operator');
  assert.equal(held.waitReason, 'source-hold');
  await f.worker.run(held);
  assert.equal(calls, 1);
});

test("FIX6 equal credential reset timestamps retain each customer's own 403 or 429 hold facts", async (t) => {
  const f = lifecycleFixture(t),
    key = Buffer.alloc(32, 10);
  const github = new GitHubReleases(f.store, key, f.dir, { upstream: f.upstream, now: f.now });
  f.worker.github = github;
  const until = f.now() + 3600000;
  f.upstream.fetch = async (_url, init) =>
    new Response('{}', {
      status: new Headers(init.headers).get('authorization') === 'Bearer fixture_b' ? 403 : 429,
      headers: { 'retry-after': String((until - f.now()) / 1000) },
    });
  const recipes = [];
  for (const who of ['b', 'c']) {
    f.store.put('tenant', { id: who });
    const recipe = f.store.put('recipe', {
      id: 'quota-' + who,
      tenantId: who,
      name: 'Quota',
      source: 'github',
      githubRepository: 'vendor/app',
      githubConnectionId: 'connection-' + who,
      architecture: 'x64',
      filters: {},
    });
    recipes.push(recipe);
    f.store.put('githubConnection', {
      id: recipe.githubConnectionId,
      tenantId: who,
      repository: 'vendor/app',
      tokenEncrypted: encrypt('fixture_' + who, key),
    });
    f.store.put('job', {
      id: 'history-' + who,
      tenantId: who,
      kind: 'discover',
      status: 'succeeded',
      payload: { recipeId: recipe.id },
      retry: { host: 'api.github.com', class: 'rate-limited' },
    });
    await assert.rejects(
      github.json(
        'https://api.github.com/repos/vendor/app',
        github.credentials(who, recipe),
        `${who}:${recipe.githubConnectionId}`,
      ),
      { httpStatus: who === 'b' ? 403 : 429 },
    );
  }
  for (const recipe of recipes) {
    const job = f.worker.queueDiscovery(recipe.tenantId, recipe.id, {}, 'operator');
    assert.equal(job.retry.class, 'rate-limited');
    assert.equal(job.sourceHold.failure.heldBy.httpStatus, recipe.tenantId === 'b' ? 403 : 429);
    assert.equal(job.sourceHold.until, new Date(until).toISOString());
  }
});
