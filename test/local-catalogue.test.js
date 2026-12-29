import { updateBlockers } from '../server/platform-updates.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { execFileSync } from 'node:child_process';
import { trackedReleaseFiles } from '../tools/release-build.mjs';
import { Catalogue } from '../server/catalogue.js';
import { Worker } from '../server/worker.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';
import { evergreenFixture } from './evergreen-renames-fixture.js';

const start = Date.parse('2026-10-12T12:00:00Z');
const item = { id: 'Fixture.Editor', name: 'Editor', version: '2.0' };
function setup(t, local) {
  const { root, dataDir } = evergreenFixture();
  const old = { provider: 'winget', updatedAt: new Date(start).toISOString(), items: [item] };
  if (local) writeFileSync(join(root, 'catalog/winget.json'), JSON.stringify(old));
  mkdirSync(join(dataDir, 'catalogue'), { recursive: true });
  const file = join(dataDir, 'catalogue/winget.json');
  if (local && local !== 'legacy')
    writeFileSync(file, local === 'valid' ? JSON.stringify(old) : local);
  let time = start,
    calls = 0;
  const now = () => time;
  const store = new Store(join(dataDir, 'db.sqlite'), { now });
  t.after(() => store.close());
  const indexPath = join(dataDir, 'test.db');
  const db = new DatabaseSync(indexPath);
  db.exec('CREATE TABLE packages (id TEXT, name TEXT, latest_version TEXT)');
  db.prepare('INSERT INTO packages VALUES (?, ?, ?)').run(item.id, item.name, item.version);
  db.close();
  const runner = async (_, action) => {
    assert.equal(action, 'SyncCatalogue');
    if (++calls <= 2) throw Error('offline');
    return { indexPath };
  };
  const worker = new Worker(store, {}, root, dataDir, runner, { now });
  const catalogue = (worker.catalogue = new Catalogue(root, dataDir, runner, { now }));
  return {
    worker,
    catalogue,
    store,
    file,
    calls: () => calls,
    async tick(ms = 0) {
      time += ms;
      worker.schedule();
      await Promise.all(worker.backgroundWork);
    },
  };
}

test('a slow first fetch is shared without delaying an Evergreen check', async (t) => {
  const { catalogue, worker } = setup(t);
  const gate = Promise.withResolvers();
  let requests = 0;
  catalogue.runner = async (_, action) => {
    if (action === 'SyncCatalogue') {
      requests++;
      return gate.promise;
    }
    assert.equal(action, 'Discover');
    return {
      type: 'msi',
      version: '1.0',
      uri: 'https://example.test/fixture.msi',
      sha256: 'A'.repeat(64),
      architecture: 'x64',
    };
  };
  worker.schedule();
  await new Promise(setImmediate);
  worker.schedule();
  const attempt = catalogue.sync();
  assert.equal(requests, 1);
  try {
    const release = await catalogue.discover({
      source: 'evergreen',
      evergreenName: 'Fixture',
      architecture: 'x64',
      filters: {},
    });
    assert.equal(release.version, '1.0');
  } finally {
    gate.reject(Error('offline'));
    await assert.rejects(attempt, /offline/);
    await Promise.all(worker.backgroundWork);
  }
});
test('upgrade without a private list ignores the former bundled file', async (t) => {
  const f = setup(t, 'legacy');
  assert.equal(f.catalogue.status().counts.winget, null);
  await f.tick();
  assert.equal(f.calls(), 1);
  assert.equal(existsSync(f.file), false);
});
test('first start retries in the background and resumes daily checks', async (t) => {
  const f = setup(t);
  const c = f.catalogue;
  assert.equal(c.sources.winget.updatedAt, null);
  assert.equal(c.status().error, null);
  assert.equal(c.search({ provider: 'winget' }).counts.winget, null);
  assert.ok(c.search({ provider: 'evergreen' }).total);
  await f.tick();
  assert.equal(f.calls(), 1);
  assert.equal(c.status().winget.retryAt, new Date(start + 60000).toISOString());
  await f.tick(59999);
  assert.equal(f.calls(), 1);
  await f.tick(1);
  await f.tick(119999);
  assert.equal(f.calls(), 2);
  await f.tick(1);
  assert.equal(f.calls(), 3);
  assert.equal(c.get('winget', item.id).version, item.version);
  assert.equal(c.status().winget, undefined);
  await f.tick(86400000);
  assert.equal(f.calls(), 3);
  await f.tick(1);
  assert.equal(f.calls(), 4);
});
test('upgrade keeps a local list through a failed daily refresh and respects the hourly guard', async (t) => {
  const f = setup(t, 'valid');
  const before = readFileSync(f.file);
  await f.tick();
  assert.equal(f.calls(), 0);
  await f.tick(86400001);
  await f.tick(3600000);
  assert.equal(f.calls(), 1);
  assert.deepEqual(readFileSync(f.file), before);
  assert.equal(f.catalogue.get('winget', item.id).name, item.name);
  await f.tick(1);
  assert.equal(f.calls(), 2);
});
for (const damaged of ['{', '{"items":[{}],"updatedAt":"2026-10-11"}']) {
  test('damaged local list is reported and replaced automatically: ' + damaged, async (t) => {
    const f = setup(t, damaged);
    assert.equal(f.catalogue.status().winget.damaged, true);
    await f.tick();
    await f.tick(60000);
    await f.tick(120000);
    assert.equal(f.catalogue.status().winget, undefined);
    assert.equal(JSON.parse(readFileSync(f.file)).items[0].id, item.id);
  });
}
function subscribed(t) {
  const f = setup(t);
  const { store } = f;
  store.put('tenant', { id: 'tenant' });
  store.put('recipe', {
    id: 'profile',
    tenantId: 'tenant',
    source: 'winget',
    wingetId: item.id,
    name: item.name,
    architecture: 'x64',
    filters: {},
  });
  store.put('subscription', { id: 'sub', tenantId: 'tenant', recipeId: 'profile', enabled: true });
  return f;
}
test('three offline days leave WinGet due without blocking platform updates, then run one check', async (t) => {
  const f = subscribed(t);
  const { worker, store, catalogue } = f;
  const clear = () => assert.deepEqual(updateBlockers(store, worker, {}), []);
  let reads = 0;
  catalogue.discover = async () => {
    reads++;
    return {
      version: item.version,
      type: 'msi',
      uri: 'https://example.test/editor.msi',
      architecture: 'x64',
    };
  };
  for (const ms of [0, 86400000]) {
    await f.tick(ms);
    clear();
    assert.equal(store.all('job').length, 0);
    assert.equal(store.get('subscription', 'sub').lastCheckedAt, undefined);
  }
  await f.tick(2 * 86400000);
  clear();
  assert.equal(catalogue.wingetPending, false);
  await f.tick();
  worker.fillQueue();
  await Promise.all([...worker.activeJobs.values()].map((j) => j.task));
  await f.tick();
  clear();
  assert.equal(reads, 1);
  assert.deepEqual(
    store.all('job').map((j) => j.status),
    ['succeeded'],
  );
  assert.equal(store.all('sourceIssue').length, 0);
});
test('manual checks return a loading message without a job and restored checks end quietly', (t) => {
  const { worker, store } = subscribed(t);
  assert.throws(
    () => worker.queueDiscovery('tenant', 'profile', {}, 'operator'),
    /WinGet list.*loading/,
  );
  assert.equal(store.all('job').length, 0);
  assert.equal(
    worker.queueSourceVersionCheck({ tenantId: 'tenant', recipeId: 'profile' }, '1', []),
    false,
  );
  store.put('subscription', {
    ...store.get('subscription', 'sub'),
    lastCheckedAt: new Date(start).toISOString(),
  });
  store.put('job', {
    id: 'restored',
    kind: 'discover',
    tenantId: 'tenant',
    status: 'queued',
    notBefore: new Date(start + 86400000).toISOString(),
    payload: { recipeId: 'profile', scheduled: true },
  });
  worker.recover();
  assert.deepEqual(updateBlockers(store, worker, {}), []);
  const done = store.get('job', 'restored');
  assert.equal(done.status, 'cancelled');
  assert.match(done.message, /not run/i);
  assert.equal(done.error, undefined);
  assert.equal(store.get('subscription', 'sub').lastCheckedAt, undefined);
  assert.equal(store.all('sourceIssue').length, 0);
});
test('console search explains unavailable WinGet results and the next retry', async (t) => {
  const f = setup(t);
  const nodes = {};
  const context = {
    tenantId: 't',
    state: { tenant: {} },
    page: 'discover',
    URLSearchParams,
    Date: class extends Date {
      static now() {
        return start;
      }
    },
    setTimeout() {},
    api: async () => f.catalogue.search({ provider: 'winget' }),
    $: (key) => (nodes[key] ??= { querySelectorAll: () => [] }),
    date: (s) => s,
    bindImageFallbacks() {},
    listPagerFocus: () => () => {},
    listRange: () => '',
    listPager: () => '',
    empty: () => 'No matching applications',
  };
  runInNewContext(
    readFileSync('public/msp-ui.js', 'utf8') +
      "\ncatalogueQuery.provider='winget'; renderCatalogueTray=()=>{};",
    context,
  );
  await context.loadCatalogue();
  assert.match(nodes['#catalogue-source-progress'].textContent, /WinGet list is being loaded/);
  assert.doesNotMatch(nodes['#catalogue-result-total'].textContent, /0 applications/);
  assert.doesNotMatch(nodes['#source-results'].innerHTML, /No matching/);
  await f.tick();
  await context.loadCatalogue();
  assert.match(
    nodes['#catalogue-source-progress'].textContent,
    /could not be loaded.*next try at/i,
  );
});

test('repository and release sources exclude vendor lists and renamed copies', () => {
  const files = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { encoding: 'utf8' },
  ).split('\0');
  for (const path of new Set([...files, ...trackedReleaseFiles(process.cwd())])) {
    if (!path || !existsSync(path)) continue;
    assert.doesNotMatch(path, /(^|\/)(winget|intune-client-error-codes)\.json$/i);
    if (!path.endsWith('.json')) continue;
    const content = readFileSync(path, 'utf8');
    assert.ok(
      new Set(content.match(/"[\w+-]+(?:\.[\w+-]+)+"/g)?.filter((x) => /[a-z]/i.test(x)) || [])
        .size < 300,
      path,
    );
    assert.doesNotMatch(
      content,
      /"clientEvidence"\s*:\s*\{[^}]*"members"|"hex"\s*:\s*"0x87D[\dA-F]{5}"[^}]*"dll"/i,
      path,
    );
  }
});

test('pending WinGet also defers explicit enrichment at every check entry point', async (t) => {
  const f = subscribed(t);
  const recipe = f.store.put('recipe', {
    ...f.store.get('recipe', 'profile'),
    source: 'evergreen',
    evergreenName: 'Fixture',
  });
  assert.throws(() => f.worker.queueDiscovery('tenant', 'profile', {}, 'operator'), {
    code: 'WINGET_LOADING',
  });
  await assert.rejects(f.catalogue.discover(recipe), { code: 'WINGET_LOADING' });
  await f.tick();
  assert.equal(f.store.all('job').length, 0);
  assert.equal(f.store.get('subscription', 'sub').lastCheckedAt, undefined);
  const job = f.worker.enqueue('discover', 'tenant', { recipeId: recipe.id }, 'operator');
  f.worker.recover();
  assert.equal(f.store.get('job', job.id).status, 'cancelled');
  assert.equal(f.store.all('release').length, 0);
});

test('editing a profile during a check can defer the replacement check', async (t) => {
  const { store, catalogue, worker } = subscribed(t);
  const recipe = store.get('recipe', 'profile');
  store.put('recipe', {
    ...recipe,
    source: 'evergreen',
    evergreenName: 'Fixture',
    wingetId: undefined,
  });
  const job = worker.queueDiscovery('tenant', recipe.id, {}, 'operator');
  catalogue.discover = async () => {
    store.put('recipe', recipe);
    return { type: 'msi', version: '1.0', uri: 'https://example.test/editor.msi' };
  };
  await worker.run(job);
  assert.equal(store.get('job', job.id).status, 'cancelled');
  assert.match(store.get('job', job.id).message, /Waiting for the WinGet list/);
  assert.equal(store.all('job').length, 1);
  assert.equal(store.all('sourceIssue').length, 0);
  assert.equal(store.all('release').length, 0);
});

test('a due source probe checks the live profile before admitting a provider read', async (t) => {
  const { store, worker, catalogue } = subscribed(t);
  const recipe = store.put('recipe', {
    ...store.get('recipe', 'profile'),
    source: 'github',
    wingetId: undefined,
  });
  const key = 'tenant:profile';
  const record = { id: key, tenantId: 'tenant', recipeId: recipe.id };
  store.put('release', { ...record, version: '1.0' });
  store.put('sourceIssue', { ...record, fingerprint: 'fixture', count: 1 });
  store.put('subscription', {
    ...store.get('subscription', 'sub'),
    lastCheckedAt: new Date(start - 86400001).toISOString(),
  });
  const records = () => ['release', 'sourceIssue', 'subscription'].map((kind) => store.all(kind));
  const before = records();
  catalogue.wingetRetryAt = start + 60000;
  worker.schedule();
  assert.equal(worker.sourceChecks.length, 1);
  store.put('recipe', { ...recipe, wingetId: item.id });
  let reads = 0;
  worker.github = {
    discover: async () => {
      reads++;
      return { type: 'msi', version: '2.0', uri: 'https://example.test/editor.msi' };
    },
  };
  await worker.dispatch();
  assert.equal(reads, 0);
  assert.deepEqual(records(), before);
  assert.equal(store.all('job').length, 0);
  assert.equal(worker.sourceChecks.length, 0);
  worker.catalogue = null;
  worker.schedule();
  assert.equal(worker.sourceChecks.length, 1);
});
