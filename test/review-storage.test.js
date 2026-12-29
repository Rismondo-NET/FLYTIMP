import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, utimesSync, existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { Store } from '../server/store.js';
import { Storage } from '../server/storage.js';
import { Worker } from '../server/worker.js';
import { RetentionRecovery, protectionReasons } from '../server/retention-recovery.js';
import { profileRemovalPreview } from '../server/management-removal.js';
import { tempDir } from './temp.js';

function fixture(t, { now = () => Date.parse('2026-10-02T12:00:00Z') } = {}) {
  const dir = tempDir('review-storage-'),
    store = new Store(join(dir, 'db.sqlite'), { now }),
    worker = new Worker(store, {}, '.', dir, undefined, { now }),
    storage = new Storage(store, worker, dir, {
      now,
      disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }),
    });
  worker.storage = storage;
  t.after(() => store.close());
  storage.save({ ...storage.policy(), keepVersions: 1, maxAgeDays: 1 }, 'test');
  const builds = [];
  for (const id of ['a', 'b', 'c']) {
    const path = join(storage.root, id);
    mkdirSync(path);
    writeFileSync(join(path, 'app.intunewin'), 'inert');
    for (const p of [join(path, 'app.intunewin'), path])
      utimesSync(p, new Date('2020-01-01'), new Date('2020-01-01'));
    builds.push(
      store.put('build', {
        id,
        tenantId: 't',
        recipeId: 'r',
        createdAt: '2020-01-0' + (builds.length + 1),
        release: { version: id },
        packagePath: join(path, 'app.intunewin'),
      }),
    );
  }
  return { store, worker, storage, builds };
}

test('storage ignores unrelated writes while planning and deleting', async (t) => {
  const { store, storage } = fixture(t),
    inspect = storage.inspect.bind(storage);
  storage.inspect = async (dir) => {
    const result = await inspect(dir);
    for (const kind of ['session', 'automationRate', 'notification', 'customerReportRun'])
      store.put(kind, { id: 'noise' });
    return result;
  };
  const plan = await storage.plan(),
    result = await storage.clean('test', false, plan.revision);
  assert.deepEqual(result.removed, ['a', 'b']);
  assert.deepEqual(result.errors, []);
});
test('cleanup rejects only the changed target and preserves unrelated candidates', async (t) => {
  const { store, storage, builds } = fixture(t),
    inspect = storage.inspect.bind(storage);
  let visits = 0;
  storage.inspect = async (dir) => {
    const result = await inspect(dir);
    if (dir.endsWith('a') && ++visits === 2) store.put('build', { ...builds[0], note: 'changed' });
    return result;
  };
  const result = await storage.clean();
  assert.deepEqual(result.removed, ['b']);
  assert.equal(result.errors[0].id, 'a');
  assert.ok(existsSync(builds[0].packagePath));
});
test('a failed automatic cleanup does not skip queued work and backs off fifteen minutes', async (t) => {
  let clock = Date.parse('2026-10-02T12:00:00Z');
  const { store, worker } = fixture(t, { now: () => clock });
  let cleanups = 0,
    ran = 0;
  worker.storage.automatic = async () => {
    cleanups++;
    throw Error('fixture failure');
  };
  worker.controlTick = async () => {};
  worker.schedule = () => {};
  worker.run = async () => {
    ran++;
  };
  store.put('job', { id: 'queued', status: 'queued' });
  await worker.tick();
  await worker.tick();
  assert.equal(ran, 2);
  assert.equal(cleanups, 1);
  assert.equal(store.events('').filter((e) => e.action === 'storage.cleanup.failed').length, 1);
  clock += 900000;
  await worker.tick();
  assert.equal(cleanups, 2);
});
test('cleanup permits unrelated downloads and blocks only the directory being removed', async (t) => {
  const { storage, builds } = fixture(t),
    rm = fs.rm;
  t.mock.method(fs, 'rm', async (path, options) => {
    if (path.endsWith('a')) {
      assert.throws(() => storage.lease(builds[0], new EventEmitter()), /cleanup|delet/i);
      const release = storage.lease(builds[2], new EventEmitter());
      release();
    }
    return rm(path, options);
  });
  const result = await storage.clean();
  assert.deepEqual(result.removed, ['a', 'b']);
  assert.equal(storage.deleting.size, 0);
});
test('removeBuild ignores unrelated records but refuses a changed target', async (t) => {
  const { store, storage, builds } = fixture(t),
    preview = await storage.previewBuild(builds[0]),
    inspect = storage.inspect.bind(storage);
  storage.inspect = async (dir) => {
    const result = await inspect(dir);
    store.put('session', { id: 'noise' });
    return result;
  };
  await storage.removeBuild(builds[0], preview, 'test');
  const next = await storage.previewBuild(builds[1]);
  storage.inspect = async (dir) => {
    const result = await inspect(dir);
    store.put('build', { ...builds[1], note: 'changed' });
    return result;
  };
  await assert.rejects(storage.removeBuild(builds[1], next, 'test'), /state changed/);
  assert.ok(existsSync(builds[1].packagePath));
});
test('all eleven shared protections agree through storage, retention and profile removal', (t) => {
  const { store, storage, worker, builds } = fixture(t),
    tenant = store.put('tenant', { id: 't', directoryId: 'd' });
  store.put('recipe', { id: 'r', tenantId: 't', evergreenName: 'Fixture' });
  store.put('publication', {
    id: 'p',
    tenantId: 't',
    recipeId: 'r',
    appId: 'app',
    buildId: 'a',
    configurationStatus: 'pending',
  });
  for (const [kind, value] of [
    [
      'profileDependencies',
      { recipeId: 'r', directoryId: 'd', enabled: true, dependencies: [{ appId: 'app' }] },
    ],
    ['subscription', { assignmentMode: 'inherit', inheritFromPublicationId: 'p' }],
    ['job', { kind: 'retire', status: 'failed', payload: { publicationId: 'p' } }],
    ['intuneConfigurationOperation', { status: 'failed', targetAppId: 'app' }],
    ['profileRetention', { id: 't:r', recipeId: 'r', protectedVersions: ['a'] }],
    ['versionTransition', { status: 'paused', sourceAppId: 'app' }],
    ['lifecycleJob', { status: 'approved', entries: [{ buildId: 'a' }] }],
    ['validationRun', { status: 'awaiting-results', buildId: 'a' }],
    ['vmValidationRun', { status: 'running', buildId: 'a' }],
    ['recoveryCapability', { enabled: true, buildId: 'a' }],
  ])
    store.put(kind, { tenantId: 't', ...value });
  const retention = new RetentionRecovery(store, {}, worker, storage, {}, { now: worker.now });
  retention.ignoredJobId = 'unrelated';
  const reasons = protectionReasons(store, 't', { buildId: 'a', recipeId: 'r', version: 'a' });
  assert.equal(reasons.length, 11);
  assert.deepEqual(storage.reasons(builds[0]), reasons);
  // Removing the profile also disables its own policies. Those references continue
  // protecting file/Intune deletion but cannot prevent removal of their owner.
  assert.deepEqual(
    profileRemovalPreview(store, tenant, 'r').reasons,
    reasons.filter(
      (reason) =>
        ![
          'Selected prerequisite in application dependency settings',
          'Explicitly protected version',
        ].includes(reason),
    ),
  );
});
test('per-kind revisions isolate record writes and roll back with transactions', (t) => {
  const { store } = fixture(t),
    before = store.revisions(['build']);
  store.put('session', { id: 's' });
  assert.equal(store.revisions(['build']), before);
  assert.throws(
    () =>
      store.transaction(() => {
        store.remove('build', 'a');
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(store.revisions(['build']), before);
  assert.ok(store.get('build', 'a'));
  store.remove('build', 'a');
  assert.notEqual(store.revisions(['build']), before);
});
