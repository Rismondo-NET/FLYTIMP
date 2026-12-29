import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import * as catalogue from '../server/catalogue.js';
import { defaults, recipeSchema } from '../server/domain.js';
import { tempDir } from './temp.js';

// The worker's two integration points with the catalogue service:
//  - discovery hands it the published release whose switches equal the saved arguments;
//  - a build recovers a stored release's MSI properties before the build key is derived.
const seed = JSON.parse(readFileSync(new URL('../catalog/recipes.json', import.meta.url)))[0];
const start = Date.parse('2026-11-27T12:00:00Z');
const network = () =>
  Object.assign(
    Error('Client network socket disconnected before secure TLS connection was established'),
    { code: 'ECONNRESET', host: 'downloads.example' },
  );

function clock(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  let time = start;
  return {
    now: () => time,
    advance(ms) {
      time += ms;
      t.mock.timers.tick(ms);
    },
  };
}

// ---------------------------------------------------------------- discovery

/** The real catalogue service, fed one MSI whose own switches differ from the saved ones. */
function wingetCatalogue() {
  const service = Object.create(catalogue.Catalogue.prototype);
  const requests = [];
  service.cache = new Map();
  service.variants = async () => ({
    entry: { version: '2.0.0' },
    variants: catalogue.normalizeWinget({
      PackageVersion: '2.0.0',
      Installers: [
        {
          Architecture: 'x64',
          Scope: 'machine',
          InstallerType: 'msi',
          InstallerUrl: 'https://example.test/install.msi',
          InstallerSha256: 'a'.repeat(64),
          InstallerSwitches: { Custom: 'FEATURE=current' },
        },
      ],
    }),
  });
  const discover = service.discover;
  service.discover = function (recipe, options = {}) {
    requests.push(options);
    return discover.call(this, recipe, options);
  };
  return { service, requests };
}

function discoveryFixture(t, { saved = '/old', published = '/old', editedAfterPublish = false }) {
  const time = clock(t);
  const dir = tempDir('integration-hooks-discovery-');
  const store = new Store(join(dir, 'store.db'), { now: time.now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'customer', directoryId: 'dir', settings: defaults });
  // A profile saved before the argument mode existed: no installArgsMode, only the saved switches.
  const recipe = store.put('recipe', {
    ...recipeSchema.parse({
      name: 'Fixture',
      publisher: 'Fixture',
      source: 'winget',
      wingetId: 'Fixture.App',
      architecture: 'x64',
      allowedHosts: ['example.test'],
      signerPattern: '*',
      iconSource: 'installer',
      installArgs: saved,
    }),
    id: 'profile',
    tenantId: tenant.id,
  });
  assert.equal(recipe.installArgsMode, undefined);
  // The published build keeps the recipe revision it was built from and the release it installed.
  const build = store.put('build', {
    id: 'published-build',
    tenantId: tenant.id,
    recipeId: recipe.id,
    recipe,
    release: {
      version: '1.0.0',
      type: 'msi',
      architecture: 'x64',
      uri: 'https://example.test/install.msi',
      installArgs: published,
    },
    settings: defaults,
  });
  store.put('publication', {
    id: 'published',
    tenantId: tenant.id,
    recipeId: recipe.id,
    buildId: build.id,
    appId: 'app-1',
    version: '1.0.0',
  });
  // A later edit of the profile is a new revision: the published evidence no longer corroborates it.
  if (editedAfterPublish) {
    time.advance(60000);
    store.put('recipe', { ...recipe, notes: 'edited after publication' });
  }
  const { service, requests } = wingetCatalogue();
  const worker = new Worker(
    store,
    {},
    resolve('.'),
    dir,
    async (_root, action) => {
      throw Error('Unexpected runner action ' + action);
    },
    { now: time.now, random: () => 0 },
  );
  worker.catalogue = service;
  return {
    store,
    tenant,
    recipe,
    requests,
    async discover() {
      const job = worker.queueDiscovery(tenant.id, recipe.id, {}, 'operator');
      await worker.run(job);
      return store.get('job', job.id);
    },
  };
}

test('discovery passes the published release whose switches equal the saved arguments, so the profile follows the source', async (t) => {
  const f = discoveryFixture(t, { saved: '/old', published: '/old' });
  const job = await f.discover();
  assert.equal(job.status, 'succeeded', job.error);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].historicalRelease?.installArgs, '/old');
  const release = f.store.get('release', 'customer:profile');
  assert.deepEqual(release.installArgsProfile, {
    installArgsMode: 'source',
    installArgsNeedsReview: false,
  });
  // Source-following: the release carries the source's own switches, not the saved ones.
  assert.equal(release.installArgs, 'FEATURE=current');
});

test('discovery keeps saved arguments that differ from the published release as an override', async (t) => {
  const f = discoveryFixture(t, { saved: '/override', published: '/old' });
  const job = await f.discover();
  assert.equal(job.status, 'succeeded', job.error);
  assert.equal(f.requests.length, 1);
  // The worker hands over the published release; the catalogue finds that the saved switches differ from it.
  assert.equal(f.requests[0].historicalRelease?.installArgs, '/old');
  const release = f.store.get('release', 'customer:profile');
  assert.deepEqual(release.installArgsProfile, {
    installArgsMode: 'override',
    installArgsNeedsReview: true,
  });
});

test('discovery does not treat a published release of an earlier profile revision as evidence', async (t) => {
  const f = discoveryFixture(t, { saved: '/old', published: '/old', editedAfterPublish: true });
  const job = await f.discover();
  assert.equal(job.status, 'succeeded', job.error);
  assert.equal(f.requests[0].historicalRelease, undefined);
  assert.equal(
    f.store.get('release', 'customer:profile').installArgsProfile.installArgsMode,
    'override',
  );
});

// ------------------------------------------------------------------- builds

const stored = {
  version: '2.0',
  type: 'msi',
  architecture: 'x64',
  uri: 'https://downloads.example/setup.msi',
};
const recovered = {
  ...stored,
  installArgs: 'FEATURE=stored',
  msiCustomInstallArgs: 'FEATURE=stored',
};

/**
 * A fake catalogue with the recovery hook. `enrich` decides per call whether the stored
 * release gains its MSI properties; a call that returns the release it was given changed nothing.
 */
function recoveringCatalogue(now, enrich = () => true) {
  const calls = [];
  return {
    calls,
    // The control tick reads this to decide whether the catalogue needs a refresh.
    sources: { winget: { updatedAt: new Date(now()).toISOString() } },
    syncing: false,
    discover: async () => {
      throw Error('Unexpected discovery');
    },
    resolveStoredMsiInstallArguments: async (recipe, release) => {
      calls.push({ recipe: structuredClone(recipe), release: structuredClone(release) });
      return enrich(calls.length) ? { ...release, ...recovered } : release;
    },
  };
}

function buildFixture(t, { catalogue: makeCatalogue, failures = [] } = {}) {
  const time = clock(t);
  const dir = tempDir('integration-hooks-build-');
  const store = new Store(join(dir, 'store.db'), { now: time.now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'customer', directoryId: 'dir', settings: defaults });
  const recipe = store.put('recipe', {
    ...recipeSchema.parse(seed),
    id: 'profile',
    tenantId: tenant.id,
  });
  const runs = [];
  const worker = new Worker(
    store,
    {},
    resolve('.'),
    dir,
    async (_root, action, input) => {
      assert.equal(action, 'Build');
      runs.push(structuredClone(input));
      const error = failures.shift();
      if (error) throw error;
      return {};
    },
    {
      now: time.now,
      random: () => 0,
      installerVersionInspector: async (_root, build) => ({
        declared: build.release.version,
        embedded: {},
        fileName: 'setup.msi',
        verdict: 'unavailable',
        checkedAt: new Date(time.now()).toISOString(),
      }),
    },
  );
  const fake = makeCatalogue?.(time.now);
  if (fake) worker.catalogue = fake;
  const payload = { recipeId: recipe.id, recipe, release: stored, settings: defaults };
  return {
    store,
    worker,
    fake,
    runs,
    recipe,
    payload,
    time,
    enqueue: () => store.get('job', worker.enqueue('build', tenant.id, payload, 'operator').id),
    async due(id) {
      const job = store.get('job', id);
      time.advance(Math.max(0, Date.parse(job.notBefore) - time.now()));
      await worker.tick();
      return store.get('job', id);
    },
  };
}

test('a build recovers the stored release before the key is derived, keeps it on the job and derives the key from it', async (t) => {
  const f = buildFixture(t, { catalogue: (now) => recoveringCatalogue(now) });
  const job = f.enqueue();
  const originalKey = job.payload.buildKey;
  await f.worker.run(job);
  const done = f.store.get('job', job.id);
  assert.equal(done.status, 'succeeded', done.error);
  // The hook saw the stored recipe and the stored release exactly as queued.
  assert.equal(f.fake.calls.length, 1);
  assert.equal(f.fake.calls[0].recipe.id, f.recipe.id);
  assert.deepEqual(f.fake.calls[0].release, stored);
  // The recovered release is persisted on the job for a retry, and is what is built and recorded.
  assert.equal(done.payload.release.msiCustomInstallArgs, 'FEATURE=stored');
  assert.equal(done.payload.release.installArgs, 'FEATURE=stored');
  const build = f.store.get('build', job.id);
  assert.equal(build.release.msiCustomInstallArgs, 'FEATURE=stored');
  assert.equal(f.runs[0].release.msiCustomInstallArgs, 'FEATURE=stored');
  // The key was derived from the recovered release: it differs from the key of the stored one.
  assert.notEqual(done.payload.buildKey, originalKey);
  assert.equal(build.buildKey, done.payload.buildKey);
  // ...and it is the key the current inputs give that exact release.
  assert.equal(
    f.worker.currentBuildPayload(
      { ...f.payload, release: done.payload.release },
      undefined,
      'customer',
    ).buildKey,
    done.payload.buildKey,
  );
});

test('a retry whose only input change is the recovered release is not refused', async (t) => {
  // The first attempt cannot recover anything (the hook returns the release it was given),
  // fails on the network and waits; the retry recovers the MSI properties, which moves the key.
  const f = buildFixture(t, {
    catalogue: (now) => recoveringCatalogue(now, (call) => call > 1),
    failures: [network()],
  });
  const job = f.enqueue();
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.retry.state, 'waiting');
  assert.equal(waiting.payload.release.msiCustomInstallArgs, undefined);
  const keyBeforeRetry = waiting.payload.buildKey;

  const passed = await f.due(job.id);
  assert.equal(passed.status, 'succeeded', passed.error);
  assert.notEqual(passed.code, 'BUILD_RETRY_INPUTS_CHANGED');
  assert.equal(passed.retry.state, 'recovered');
  assert.equal(f.fake.calls.length, 2);
  assert.equal(f.runs.length, 2);
  assert.equal(f.runs[1].release.msiCustomInstallArgs, 'FEATURE=stored');
  assert.equal(passed.payload.release.msiCustomInstallArgs, 'FEATURE=stored');
  assert.notEqual(passed.payload.buildKey, keyBeforeRetry);
  assert.equal(f.store.get('build', job.id).buildKey, passed.payload.buildKey);
});

test('a retry whose inputs changed for another reason is still refused even when the release is not recovered', async (t) => {
  const f = buildFixture(t, {
    catalogue: (now) => recoveringCatalogue(now, () => false),
    failures: [network()],
  });
  const job = f.enqueue();
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).retry.state, 'waiting');
  const current = f.worker.currentBuildPayload.bind(f.worker);
  f.worker.currentBuildPayload = (...args) => ({ ...current(...args), buildKey: 'changed' });
  const failed = await f.due(job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, 'BUILD_RETRY_INPUTS_CHANGED');
  assert.equal(failed.payload.buildKey, job.payload.buildKey);
  assert.equal(f.runs.length, 1);
});

test('a catalogue without the recovery hook still builds the release as queued', async (t) => {
  const f = buildFixture(t, {
    catalogue: (now) => {
      const { resolveStoredMsiInstallArguments, ...withoutHook } = recoveringCatalogue(now);
      assert.equal(typeof resolveStoredMsiInstallArguments, 'function');
      return withoutHook;
    },
  });
  assert.equal(f.fake.resolveStoredMsiInstallArguments, undefined);
  const job = f.enqueue();
  await f.worker.run(job);
  const done = f.store.get('job', job.id);
  assert.equal(done.status, 'succeeded', done.error);
  assert.deepEqual(done.payload.release, stored);
  assert.equal(f.store.get('build', job.id).buildKey, job.payload.buildKey);
  assert.equal(f.fake.calls.length, 0);
});
