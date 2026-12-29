import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { recipeSchema, defaults, discoveryKey } from '../server/domain.js';
import { approvedReleaseDownload } from '../server/download-source.js';

function fixture(t, jobTenant = 'customer') {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const recipe = store.put('recipe', {
    id: 'profile',
    tenantId: 'customer',
    ...recipeSchema.parse({
      name: 'Example App',
      publisher: 'Example Vendor',
      source: 'evergreen',
      evergreenName: 'ExampleApp',
      architecture: 'x64',
      allowedHosts: ['approved.example'],
      iconSource: 'installer',
      requireSignature: true,
      signerPattern: '*Example Vendor*',
    }),
  });
  const release = {
    version: '1.2.3',
    architecture: 'x64',
    type: 'msi',
    uri: 'https://new-mirror.example/releases/1.2.3/setup.msi',
    sha256: null,
  };
  const previous = { ...release, uri: 'http://approved.example/releases/1.2.3/setup.msi' };
  const job = store.put('job', {
    id: 'failed-build',
    tenantId: jobTenant,
    kind: 'build',
    status: 'failed',
    payload: { recipeId: recipe.id, recipe, release: previous },
    error: 'Transport error',
  });
  return {
    store,
    recipe,
    release,
    previous,
    job,
    resolve: () => approvedReleaseDownload(store, 'customer', recipe, release),
  };
}

test('mirror changes reuse an exact approved URL without changing the recipe, publisher policy or discovered metadata', (t) => {
  const f = fixture(t),
    snapshot = JSON.stringify(f.recipe),
    result = f.resolve();
  assert.equal(result.uri, f.previous.uri);
  assert.equal(result.discoveredUri, f.release.uri);
  assert.equal(result.downloadReference, f.job.id);
  assert.equal(result.downloadSource, 'approved-release-history');
  assert.equal(JSON.stringify(f.recipe), snapshot);
  assert.equal(f.release.uri, 'https://new-mirror.example/releases/1.2.3/setup.msi');
});

test('approved current URLs take precedence over history', (t) => {
  const f = fixture(t);
  f.release.uri = 'https://approved.example/other/setup.msi';
  assert.equal(f.resolve(), f.release);
});

test('WinGet manifest verification keeps the selected current URL instead of substituting history', (t) => {
  const f = fixture(t);
  f.recipe.source = 'winget';
  f.recipe.wingetId = 'Vendor.App';
  f.job.payload.recipe = { ...f.recipe };
  f.store.put('job', f.job);
  assert.equal(f.resolve(), f.release);
  f.recipe.downloadPolicy = 'approved-hosts';
  assert.equal(f.resolve().uri, f.previous.uri);
});

test('SourceForge mirror approval keeps the fresh provider URL when retrying an older mirror build', async (t) => {
  const f = fixture(t);
  const recipe = f.store.put('recipe', {
    ...f.recipe,
    allowedHosts: ['deac-fra.dl.sourceforge.net'],
  });
  const release = {
    ...f.release,
    uri: 'https://downloads.sourceforge.net/project/crystaldiskmark/9.0.3/setup.msi',
  };
  f.store.put('job', {
    ...f.job,
    payload: {
      ...f.job.payload,
      recipe,
      release: {
        ...release,
        uri: 'https://deac-fra.dl.sourceforge.net/project/crystaldiskmark/9.0.3/setup.msi',
      },
    },
  });
  f.store.put('tenant', { id: 'customer', settings: defaults });
  const worker = new Worker(f.store, {}, '.', '.', async () => release);
  const job = worker.queueDiscovery(
    'customer',
    recipe.id,
    {
      buildAfterDiscovery: true,
      retryOf: f.job.id,
    },
    'operator',
  );
  await worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
  const build = f.store.all('job').find((j) => j.kind === 'build' && j.status === 'queued');
  assert.equal(build.payload.release.uri, release.uri);
  assert.equal(build.payload.release.downloadSource, undefined);
  assert.deepEqual(f.store.get('recipe', recipe.id), recipe);
});

test('SourceForge approval never trusts project subdomains or lookalike hosts ahead of approved history', (t) => {
  for (const [approved, current] of [
    ['sourceforge.net', 'evil.sourceforge.net'],
    ['sourceforge.net', 'mirror.dl.sourceforge.net.evil.example'],
    ['sourceforge.net', 'nested.mirror.dl.sourceforge.net'],
    ['project.sourceforge.net', 'downloads.sourceforge.net'],
    ['downloads.sourceforge.net.evil.example', 'downloads.sourceforge.net'],
    ['vendor.example', 'downloads.sourceforge.net'],
  ]) {
    const f = fixture(t);
    f.recipe.allowedHosts.push(approved);
    f.release.uri = `https://${current}/releases/1.2.3/setup.msi`;
    assert.equal(f.resolve().uri, f.previous.uri, `${approved} must not approve ${current}`);
  }
});

test('source history is isolated by customer, profile, provider, architecture, filters, version, installer type and checksum', (t) => {
  for (const change of [
    { tenantId: 'other' },
    { payload: { recipeId: 'other' } },
    { payload: { recipe: { source: 'winget', wingetId: 'Other.App' } } },
    { payload: { recipe: { filters: { Language: 'Other' } } } },
    { payload: { release: { version: '1.2.4' } } },
    { payload: { release: { architecture: 'arm64' } } },
    { payload: { release: { type: 'exe' } } },
    { payload: { release: { sha256: 'A'.repeat(64) } } },
    { payload: { release: { uri: 'http://approved.example/release/other.msi' } } },
  ]) {
    const f = fixture(t, change.tenantId),
      payload = {
        ...f.job.payload,
        ...change.payload,
        recipe: { ...f.recipe, ...change.payload?.recipe },
        release: { ...f.previous, ...change.payload?.release },
      };
    f.store.put('job', { ...f.job, ...change, payload });
    assert.equal(f.resolve(), f.release, JSON.stringify(change));
  }
});

test('history never approves an unknown host, restores a revoked host, or uses credentials and unusual ports', (t) => {
  for (const uri of [
    'https://unknown.example/setup.msi',
    'https://user:password@approved.example/setup.msi',
    'http://approved.example:8080/setup.msi',
    'https://approved.example:8443/setup.msi',
    'file:///setup.msi',
  ]) {
    const f = fixture(t);
    f.store.put('job', {
      ...f.job,
      payload: { ...f.job.payload, release: { ...f.previous, uri } },
    });
    assert.equal(f.resolve(), f.release, uri);
  }
  const f = fixture(t);
  f.recipe.allowedHosts = [];
  assert.equal(f.resolve(), f.release);
});

test('history fallback requires a pinned publisher policy or a matching independently supplied SHA256', (t) => {
  for (const policy of [{ requireSignature: false }, { signerPattern: '*' }]) {
    const f = fixture(t);
    Object.assign(f.recipe, policy);
    assert.equal(f.resolve(), f.release);
  }
  const f = fixture(t);
  f.recipe.requireSignature = false;
  f.release.sha256 = 'a'.repeat(64);
  f.store.put('job', {
    ...f.job,
    payload: { ...f.job.payload, release: { ...f.previous, sha256: 'A'.repeat(64) } },
  });
  assert.equal(f.resolve().uri, f.previous.uri);
});

test('discovery history and saved releases can establish an approved URL, but changed discovery identities cannot', (t) => {
  for (const kind of ['release', 'discover']) {
    const f = fixture(t);
    f.store.remove('job', f.job.id);
    const key = discoveryKey(f.recipe);
    if (kind === 'release')
      f.store.put('release', {
        ...f.previous,
        id: 'customer:profile',
        tenantId: 'customer',
        recipeId: 'profile',
        discoveryKey: key,
      });
    else
      f.store.put('job', {
        id: 'old-discovery',
        tenantId: 'customer',
        kind: 'discover',
        status: 'succeeded',
        payload: { recipeId: 'profile', discoveryKey: key },
        result: f.previous,
      });
    assert.equal(f.resolve().uri, f.previous.uri);
    f.recipe.filters = { Language: 'Other' };
    assert.equal(f.resolve(), f.release);
  }
});

test('worker retry checks fresh metadata and queues the approved historical URL without publishing or editing the profile', async (t) => {
  const f = fixture(t);
  f.store.put('tenant', { id: 'customer', settings: defaults });
  const worker = new Worker(f.store, {}, '.', '.', async (_r, action) => {
    assert.equal(action, 'Discover');
    return f.release;
  });
  const job = worker.queueDiscovery(
    'customer',
    f.recipe.id,
    {
      buildAfterDiscovery: true,
      retryOf: f.job.id,
    },
    'operator',
  );
  await worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
  const build = f.store.all('job').find((j) => j.kind === 'build' && j.status === 'queued');
  assert.equal(build.payload.release.uri, f.previous.uri);
  assert.equal(build.payload.release.discoveredUri, f.release.uri);
  assert.equal(build.payload.retryOf, f.job.id);
  assert.equal(build.payload.automatic, undefined);
  assert.deepEqual(f.store.get('recipe', f.recipe.id), f.recipe);
  assert.equal(f.store.all('job').filter((j) => j.kind === 'publish').length, 0);
});
