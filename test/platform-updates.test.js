import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, renameSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../server/store.js';
import {
  PlatformUpdates,
  releaseCandidate,
  newerVersion,
  githubReleaseJson,
  writeUpdateState,
  updateBlockers,
} from '../server/platform-updates.js';
import { verifyPlatformStage, safeReleasePath } from '../server/platform-release.js';
import { profileFixture } from './profile-fixture.js';
import { tempDir } from './temp.js';
import { fixtureDiskPreload } from './storage-fixture.js';
const digest = 'a'.repeat(64),
  commit = 'b'.repeat(40);
const release = (version = '0.32.0') => ({
  id: 1,
  tag_name: 'v' + version,
  draft: false,
  prerelease: false,
  body: 'Notes',
  assets: [
    {
      id: 2,
      name: `FLYTIMP-${version}.zip`,
      state: 'uploaded',
      size: 123,
      digest: 'sha256:' + digest,
    },
  ],
});
test('release selection accepts only newer stable complete assets with trusted digests', () => {
  assert.equal(newerVersion('0.31.10', '0.31.9'), true);
  assert.equal(newerVersion('0.31.0', '0.31.0'), false);
  assert.equal(newerVersion('0.31.0-beta', '0.30.0'), false);
  assert.equal(releaseCandidate(release(), '0.31.0').sha256, digest);
  for (const value of [
    { ...release(), draft: true },
    { ...release(), prerelease: true },
    release('0.30.0'),
    { ...release(), assets: [] },
    { ...release(), assets: [{ ...release().assets[0], digest: null }] },
    { ...release(), assets: [{ ...release().assets[0], size: 2 * 1024 ** 3 }] },
  ])
    assert.equal(releaseCandidate(value, '0.31.0'), null);
});

test('a verified newer installation retires a completed updater operation and preserves its history', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-06T16:00:00Z') });
  const root = tempDir('flytimp-update-superseded-'),
    store = new Store(join(root, 'test.sqlite')),
    updater = new PlatformUpdates(store, {}, {}, root, root, '0.44.4', { supported: true }),
    record = {
      id: 'current',
      operationId: '11111111-1111-4111-8111-111111111111',
      phase: 'preparing',
      release: { version: '0.44.1', key: 'original-asset' },
      createdAt: '2026-10-06T14:56:36.489Z',
    },
    finishedAt = '2026-10-06T15:03:01.300Z',
    directory = join(updater.folder, record.operationId),
    file = join(directory, 'state.json');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(root, 'release-manifest.json'), JSON.stringify({ version: '0.44.4' }));
  try {
    store.put('platformUpdate', record);
    writeUpdateState(file, {
      ...record,
      phase: 'completed',
      step: 'restart',
      updatedAt: finishedAt,
      finishedAt,
      backup: 'original-backup',
    });
    const originalState = readFileSync(file, 'utf8'),
      originalJob = updater.jobs()[0];
    await updater.reconcile();
    assert.equal(updater.status().operation, null);
    assert.equal(store.get('platformUpdate', 'current'), null);
    assert.deepEqual(updater.jobs(), [originalJob]);
    const history = store.get('platformUpdateHistory', record.operationId);
    assert.equal(history.phase, 'completed');
    assert.equal(history.release.version, '0.44.1');
    assert.equal(history.release.key, 'original-asset');
    assert.equal(history.backup, 'original-backup');
    assert.equal(history.finishedAt, finishedAt);
    assert.equal(readFileSync(file, 'utf8'), originalState);
    await updater.reconcile();
    assert.equal(store.all('platformUpdateHistory').length, 1);
    assert.equal(
      store.events('').filter((e) => e.action === 'platform.update.superseded').length,
      1,
    );
  } finally {
    store.close();
  }
});

test('completed-operation retirement preserves pending work and unverified installation outcomes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-06T16:00:00Z') });
  const cases = [
    { phase: 'preparing' },
    { phase: 'prepared' },
    { phase: 'installing' },
    { phase: 'failed' },
    { phase: 'completed', version: '0.44.4' },
    { phase: 'completed', version: '0.44.5' },
    { phase: 'completed', version: 'unknown' },
    { phase: 'completed', recovery: { version: '0.44.5' } },
    { phase: 'completed', manifest: '0.44.3' },
    { phase: 'completed', manifest: null },
    { phase: 'completed', unreadableState: true },
    { phase: 'completed', barrier: true },
    { phase: 'completed', supported: false },
  ];
  for (const value of cases) {
    const root = tempDir('flytimp-update-superseded-guard-'),
      store = new Store(join(root, 'test.sqlite')),
      updater = new PlatformUpdates(store, {}, {}, root, root, '0.44.4', {
        supported: value.supported ?? true,
      }),
      record = {
        id: 'current',
        operationId: '11111111-1111-4111-8111-111111111111',
        phase: value.phase,
        release: { version: value.version ?? '0.44.1' },
        updatedAt: new Date().toISOString(),
        ...(value.recovery ? { recovery: value.recovery } : {}),
      },
      directory = join(updater.folder, record.operationId),
      file = join(directory, 'state.json');
    mkdirSync(directory, { recursive: true });
    if (value.manifest !== null)
      writeFileSync(
        join(root, 'release-manifest.json'),
        JSON.stringify({ version: value.manifest ?? '0.44.4' }),
      );
    if (value.barrier) writeFileSync(join(root, 'update-in-progress.json'), '{}');
    try {
      store.put('platformUpdate', record);
      writeUpdateState(file, record);
      if (value.unreadableState) {
        updater.record();
        renameSync(file, file + '.unavailable');
      }
      await updater.reconcile();
      assert.equal(store.get('platformUpdate', 'current').operationId, record.operationId);
      assert.deepEqual(store.all('platformUpdateHistory'), [], JSON.stringify(value));
      assert.equal(store.events('').length, 0);
    } finally {
      store.close();
    }
  }
});

test('retiring a completed operation is atomic when recording its audit fails', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-06T16:00:00Z') });
  const root = tempDir('flytimp-update-superseded-atomic-'),
    store = new Store(join(root, 'test.sqlite')),
    updater = new PlatformUpdates(store, {}, {}, root, root, '0.44.4', { supported: true }),
    record = {
      id: 'current',
      operationId: '11111111-1111-4111-8111-111111111111',
      phase: 'completed',
      release: { version: '0.44.1' },
      updatedAt: '2026-10-06T15:03:01.300Z',
    },
    directory = join(updater.folder, record.operationId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(root, 'release-manifest.json'), JSON.stringify({ version: '0.44.4' }));
  try {
    const original = store.put('platformUpdate', record);
    writeUpdateState(join(directory, 'state.json'), record);
    store.db.exec(`CREATE TRIGGER refuse_superseded_audit BEFORE INSERT ON audit
      WHEN NEW.action='platform.update.superseded'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
    await assert.rejects(updater.reconcile(), /audit unavailable/);
    assert.deepEqual(store.get('platformUpdate', 'current'), original);
    assert.deepEqual(store.all('platformUpdateHistory'), []);
    assert.equal(updater.status().operation.phase, 'completed');
  } finally {
    store.close();
  }
});
test('GitHub errors never expose credentials and only fixed repository API URLs receive them', async () => {
  await assert.rejects(
    githubReleaseJson('/releases', {
      token: 'secret-test-token',
      fetcher: async (url, options) => {
        assert.equal(url, 'https://api.github.com/repos/Rismondo-NET/FLYTIMP/releases');
        assert.equal(options.headers.Authorization, 'Bearer secret-test-token');
        return { ok: false, status: 404 };
      },
    }),
    (e) => e.message.includes('private') && !e.message.includes('secret-test-token'),
  );
});
test('prepare pins the reviewed asset; install blocks active work and duplicate requests', async () => {
  const data = tempDir('flytimp-update-'),
    store = new Store(join(data, 'test.sqlite'));
  try {
    writeFileSync(join(data, 'release-manifest.json'), JSON.stringify({ version: '0.31.0' }));
    const calls = [],
      worker = { busy: false, controlBusy: false },
      storage = { locked: false, mutations: 1 };
    const updater = new PlatformUpdates(store, worker, storage, data, data, '0.31.0', {
      supported: true,
      fetcher: async () => ({ ok: true, text: async () => JSON.stringify([release()]) }),
      launch: async (...args) => calls.push(args),
    });
    await updater.check('admin');
    const key = updater.status().check.candidate.key;
    await assert.rejects(updater.prepare('admin', 'wrong'), /Check for updates/);
    await updater.prepare('admin', key);
    assert.equal(calls[0][0], 'prepare');
    await assert.rejects(updater.prepare('admin', key), /already running/);
    const record = updater.record(),
      stateFile = join(updater.folder, record.operationId, 'state.json');
    writeUpdateState(stateFile, { ...record, phase: 'prepared' });
    store.put('job', { id: 'busy', kind: 'build', status: 'queued' });
    await assert.rejects(
      updater.install('admin', record.operationId, '0.32.0'),
      /Wait for package/,
    );
    store.remove('job', 'busy');
    await assert.rejects(updater.install('admin', record.operationId, '0.33.0'), /exact release/);
    await updater.install('admin', record.operationId, '0.32.0');
    assert.equal(updater.locked, true);
    assert.equal(calls[1][0], 'install');
    await assert.rejects(updater.install('admin', record.operationId, '0.32.0'), /exact release/);
    writeUpdateState(stateFile, { ...record, phase: 'completed' });
    assert.equal(updater.locked, false);
    store.put('rollout', { status: 'active' });
    assert.match(updateBlockers(store, worker, storage).join(), /Pause active rollouts/);
    for (const rollout of store.all('rollout')) store.remove('rollout', rollout.id);
    writeUpdateState(stateFile, { ...record, phase: 'prepared' });
    updater.options.launch = async () => {
      throw Error('Launch transport timed out');
    };
    await assert.rejects(updater.install('admin', record.operationId, '0.32.0'), /not confirmed/);
    assert.equal(updater.locked, true, 'an uncertain launch must not permit new work');
  } finally {
    store.close();
  }
});
test('transient progress read failures preserve the last phase only for the same operation', () => {
  const root = tempDir('flytimp-update-progress-read-'),
    store = new Store(join(root, 'test.sqlite')),
    updater = new PlatformUpdates(store, {}, {}, root, root, '0.31.0'),
    record = {
      id: 'current',
      operationId: '11111111-1111-4111-8111-111111111111',
      phase: 'preparing',
      release: { version: '0.32.0' },
    },
    directory = join(updater.folder, record.operationId),
    file = join(directory, 'state.json');
  mkdirSync(directory, { recursive: true });
  try {
    store.put('platformUpdate', record);
    writeUpdateState(file, { ...record, phase: 'installing', step: 'health' });
    assert.equal(updater.status().operation.phase, 'installing');
    renameSync(file, file + '.unavailable');
    assert.equal(updater.status().operation.phase, 'installing');
    assert.equal(updater.status().operation.step, 'health');
    assert.equal(updater.jobs()[0].status, 'running');
    assert.equal(updater.locked, true);
    writeUpdateState(file, { ...record, phase: 'completed', step: 'restart' });
    assert.equal(updater.status().operation.phase, 'completed');
    assert.equal(updater.locked, false);
    store.put('platformUpdate', { ...record, operationId: 'new-preparation' });
    assert.equal(updater.status().operation.phase, 'preparing');
    assert.equal(updater.status().operation.step, undefined);
  } finally {
    store.close();
  }
});

test('install, recovery and reconciliation require fresh state before overwriting progress', async () => {
  for (const action of ['install', 'recover', 'reconcile']) {
    const root = tempDir('flytimp-update-fresh-state-'),
      store = new Store(join(root, 'test.sqlite')),
      operationId = '11111111-1111-4111-8111-111111111111',
      updater = new PlatformUpdates(store, {}, {}, root, root, '0.31.0', {
        supported: true,
        launch: async () => assert.fail('unverified state must not launch a task'),
      }),
      directory = join(updater.folder, operationId),
      file = join(directory, 'state.json'),
      record = {
        id: 'current',
        operationId,
        phase: action === 'install' ? 'prepared' : 'installing',
        release: { version: '0.32.0' },
        updatedAt: new Date(Date.now() - 120000).toISOString(),
        ...(action === 'reconcile' ? { recoveryRequestedAt: '2026-10-03T10:00:00Z' } : {}),
      };
    mkdirSync(directory, { recursive: true });
    try {
      store.put('platformUpdate', { ...record, phase: 'preparing' });
      writeUpdateState(file, record);
      writeUpdateState(join(directory, 'request.json'), { operationId });
      assert.equal(updater.record().phase, record.phase);
      if (action === 'install') {
        renameSync(file, file + '.unavailable');
        await assert.rejects(updater.install('admin', operationId, '0.32.0'), /exact release/);
        assert.deepEqual(JSON.parse(readFileSync(file + '.unavailable', 'utf8')), record);
      } else {
        updater.options.probe = async () => {
          writeUpdateState(file, { ...record, phase: 'completed' });
          renameSync(file, file + '.unavailable');
          return { running: false };
        };
        if (action === 'recover') {
          await assert.rejects(
            updater.recover('admin', { operationId, version: '0.32.0', confirm: true }),
            /changed.*Refresh/,
          );
        } else await updater.reconcile();
        assert.equal(JSON.parse(readFileSync(file + '.unavailable', 'utf8')).phase, 'completed');
      }
      assert.equal(updater.record({ fresh: true }), null);
      renameSync(file + '.unavailable', file);
      assert.equal(updater.record().phase, action === 'install' ? 'prepared' : 'completed');
    } finally {
      store.close();
    }
  }
});

test('install status distinguishes running, stopped, unknown and recovering maintenance tasks', async () => {
  const root = tempDir('flytimp-update-status-'),
    data = join(root, 'data'),
    operationId = '11111111-1111-4111-8111-111111111111',
    directory = join(data, 'private/platform-updates', operationId);
  mkdirSync(directory, { recursive: true });
  const store = new Store(join(data, 'test.sqlite')),
    updater = new PlatformUpdates(store, {}, {}, root, data, '0.31.0', {
      supported: true,
      token: 'github_pat_private',
      probe: async () => ({ running: true }),
      launch: async () => {},
    }),
    record = {
      id: 'current',
      operationId,
      phase: 'installing',
      step: 'backup',
      release: { version: '0.32.0' },
      updatedAt: new Date(Date.now() - 120000).toISOString(),
      message: 'Backing up the platform.',
    },
    stateFile = join(directory, 'state.json');
  try {
    store.put('platformUpdate', record);
    writeUpdateState(stateFile, record);
    writeUpdateState(join(directory, 'request.json'), { operationId });
    assert.equal(updater.status().operation.failure, null);
    assert.equal(updater.status().operation.recoveryAvailable, false);
    assert.equal(updater.status().operation.taskState, undefined);
    await updater.reconcile();
    let operation = updater.status().operation;
    assert.equal(operation.taskState, 'running');
    assert.equal(operation.step, 'backup');
    assert.equal(operation.recovering, false);
    assert.equal(operation.failure, null);
    assert.equal(operation.recoveryAvailable, false);
    assert.equal(updater.jobs()[0].status, 'running');

    updater.options.probe = async () => ({ running: false });
    await updater.reconcile();
    operation = updater.status().operation;
    assert.equal(operation.taskState, 'stopped');
    assert.equal(operation.recoveryAvailable, true);
    assert.match(operation.message, /Recover this operation/);
    assert.match(operation.failure.message, /stopped/);
    assert.equal(updater.jobs()[0].status, 'interrupted');
    assert.match(updater.jobs()[0].message, /recover this operation/);
    assert.equal(updater.locked, true, 'stopped tasks must retain the installation barrier');

    updater.options.probe = async () => {
      throw Error('Task status unavailable');
    };
    await updater.reconcile();
    operation = updater.status().operation;
    assert.equal(operation.taskState, 'unknown');
    assert.equal(operation.failure, null);
    assert.equal(operation.recoveryAvailable, false);
    assert.equal(updater.locked, true);

    updater.options.probe = async () => {
      writeUpdateState(stateFile, { ...record, updatedAt: new Date().toISOString() });
      return { running: false };
    };
    await updater.reconcile();
    assert.equal(
      updater.status().operation.recoveryAvailable,
      false,
      'stale probes cannot classify a changed operation',
    );
    assert.equal(updater.status().operation.taskState, undefined);
    updater.options.probe = async () => ({ running: false });
    await updater.recover('admin', { operationId, version: '0.32.0', confirm: true });
    writeUpdateState(join(directory, 'failure.json'), {
      phase: 'installing',
      message: 'github_pat_private original failure',
      logExcerpt: root + ' github_pat_private',
    });
    operation = updater.status().operation;
    assert.equal(operation.recovering, true);
    assert.equal(operation.step, 'recover');
    assert.equal(
      operation.failure,
      null,
      'active recovery must not present the prior failure as current status',
    );
    assert.equal(operation.recoveryAvailable, false);
    writeUpdateState(stateFile, { ...record, phase: 'failed', installStartedAt: record.updatedAt });
    operation = updater.status().operation;
    assert.equal(operation.recovering, false);
    assert.equal(operation.recoveryAvailable, true);
    assert.match(operation.failure.message, /original failure/);
    assert.doesNotMatch(JSON.stringify(operation), /github_pat_private|flytimp-update-status-/);
    await updater.reconcile();
    assert.equal(
      updater.status().operation.taskState,
      'stopped',
      'failed installations must verify task status for recovery',
    );
  } finally {
    store.close();
  }
});
test('terminal host recovery preserves the original failure details and verified rollback outcome', () => {
  const root = tempDir('flytimp-host-recovery-details-'),
    operationId = '11111111-1111-4111-8111-111111111111',
    directory = join(root, 'private/platform-updates', operationId),
    store = new Store(join(root, 'test.sqlite')),
    updater = new PlatformUpdates(store, {}, {}, root, root, '0.31.0', { supported: true }),
    now = new Date().toISOString();
  mkdirSync(directory, { recursive: true });
  try {
    store.put('platformUpdate', {
      id: 'current',
      operationId,
      phase: 'failed',
      release: { version: '0.32.0' },
      installStartedAt: now,
      recoveryRequestedAt: now,
      recovery: { version: '0.31.0', rolledBack: true },
      message: 'Host recovery verified the previous release.',
    });
    writeUpdateState(join(directory, 'request.json'), { operationId });
    writeUpdateState(join(directory, 'failure.json'), {
      phase: 'installing',
      message: 'The installed assets failed verification.',
      logExcerpt: 'Original asset verification failure.',
    });
    const operation = updater.status().operation;
    assert.equal(operation.recovering, false);
    assert.equal(operation.recoveryAvailable, false);
    assert.match(operation.failure.message, /installed assets failed verification/);
    assert.equal(operation.failure.logExcerpt, 'Original asset verification failure.');
    assert.equal(operation.failure.rollback, 'Restored previous version 0.31.0');
  } finally {
    store.close();
  }
});
test('installation launch grace does not offer recovery before the maintenance task starts', async () => {
  let probed = false;
  const root = tempDir('flytimp-update-grace-'),
    store = new Store(join(root, 'test.sqlite')),
    operationId = '11111111-1111-4111-8111-111111111111',
    updater = new PlatformUpdates(store, {}, {}, root, root, '0.31.0', {
      supported: true,
      probe: async () => {
        probed = true;
        return { running: false };
      },
    });
  try {
    store.put('platformUpdate', {
      id: 'current',
      operationId,
      phase: 'installing',
      release: { version: '0.32.0' },
      updatedAt: new Date().toISOString(),
    });
    await updater.reconcile();
    assert.equal(probed, false, 'recent installations must wait for the task launch grace');
    assert.equal(updater.status().operation.taskState, undefined);
    assert.equal(updater.status().operation.failure, null);
    assert.equal(updater.status().operation.recoveryAvailable, false);
  } finally {
    store.close();
  }
});
test('release integrity rejects unsafe paths, extra files and mismatched contents', () => {
  for (const path of [
    '../secret',
    'server/../../secret',
    'C:/secret',
    'server/a:ads',
    'server\\a',
    'server/CON.txt',
    'server/a.',
    'server//b',
  ])
    assert.equal(safeReleasePath(path), false, path);
  const stage = tempDir('flytimp-stage-'),
    names = [
      'server/index.js',
      'public/index.html',
      'package.json',
      'package-lock.json',
      'tools/Deploy-Release.ps1',
      'node_modules/express/package.json',
    ];
  const files = names.map((path) => {
    const content =
      path === 'package.json'
        ? JSON.stringify({ version: '0.32.0', engines: { node: '>=24.0.0' } })
        : 'fixture';
    mkdirSync(join(stage, path, '..'), { recursive: true });
    writeFileSync(join(stage, path), content);
    return { path, sha256: createHash('sha256').update(content).digest('hex') };
  });
  const manifest = { version: '0.32.0', commit, dirty: false, files };
  writeFileSync(join(stage, 'release-manifest.json'), JSON.stringify(manifest));
  assert.equal(verifyPlatformStage(stage, '0.32.0', commit).commit, commit);
  assert.throws(() => verifyPlatformStage(stage, '0.32.0', 'c'.repeat(40)), /identity/);
  writeFileSync(join(stage, 'server/index.js'), 'changed');
  assert.throws(() => verifyPlatformStage(stage, '0.32.0', commit), /checksum/);
  writeFileSync(join(stage, 'server/index.js'), 'fixture');
  writeFileSync(join(stage, 'extra.txt'), 'unexpected');
  assert.throws(() => verifyPlatformStage(stage, '0.32.0', commit), /outside its manifest/);
});
test('platform administration endpoints retain authentication, CSRF and administrator requirements', async () => {
  const f = await profileFixture();
  try {
    const { api, store } = f;
    assert.equal((await api('/platform-updates')).status, 200);
    assert.equal((await api('/setup')).status, 200);
    const admin = store.get('user', 'admin');
    store.put('user', { ...admin, role: 'operator' });
    assert.equal((await api('/platform-updates')).status, 403);
    assert.equal((await api('/setup')).status, 403);
    assert.equal((await api('/setup/optional')).status, 403);
    assert.equal((await api('/setup/optional', 'PUT', { key: 'backup' })).status, 403);
    assert.equal((await api('/operations-guide')).status, 403);
    store.put('user', admin);
    assert.ok((await api('/setup/optional')).data.includes('backup'));
    assert.equal((await api('/setup/optional', 'PUT', { key: 'unknown' })).status, 400);
    const left = (await api('/setup/optional', 'PUT', { key: 'backup' })).data;
    assert.equal(left.includes('backup'), false);
    assert.deepEqual((await api('/setup/optional')).data, left);
    const login = await fetch(f.base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Isolated profiles fixture 2026' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal(
      (
        await fetch(f.base + '/api/platform-updates/check', {
          method: 'POST',
          headers: { cookie, 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(f.base + '/api/setup', {
          method: 'PUT',
          headers: { cookie, 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
      403,
    );
    assert.equal((await fetch(f.base + '/api/platform-updates')).status, 401);
  } finally {
    await f.close();
  }
});

test('prepared release must still be newer than the installed manifest at install time', async () => {
  const root = tempDir('review-downgrade-'),
    store = new Store(join(root, 'test.sqlite'));
  try {
    const updater = new PlatformUpdates(store, {}, {}, root, root, '0.31.0', {
      supported: true,
      launch: async () => assert.fail('must not launch'),
    });
    const record = {
      id: 'current',
      operationId: 'prepared',
      phase: 'prepared',
      release: { version: '0.32.0' },
    };
    store.put('platformUpdate', record);
    mkdirSync(join(updater.folder, record.operationId), { recursive: true });
    writeUpdateState(join(updater.folder, record.operationId, 'state.json'), record);
    writeFileSync(join(root, 'release-manifest.json'), JSON.stringify({ version: '0.33.0' }));
    await assert.rejects(updater.install('admin', 'prepared', '0.32.0'), /newer|downgrade/);
  } finally {
    store.close();
  }
});

test('independent update worker refuses a prepared downgrade before remote checks or deployment', () => {
  const root = tempDir('review-worker-upgrade-'),
    operationId = '11111111-1111-4111-8111-111111111111',
    directory = join(root, 'data/private/platform-updates', operationId);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(root, 'release-manifest.json'), JSON.stringify({ version: '3.0.0' }));
  writeFileSync(
    join(directory, 'state.json'),
    JSON.stringify({ phase: 'installing', operationId }),
  );
  const request = join(directory, 'request.json');
  writeFileSync(
    request,
    JSON.stringify({
      root,
      directory,
      operationId,
      version: '1.0.0',
      release: { version: '2.0.0' },
    }),
  );
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      fixtureDiskPreload(root),
      resolve('tools/platform-update-worker.mjs'),
      'install',
      request,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(JSON.parse(readFileSync(join(directory, 'failure.json'), 'utf8')).message, /newer/);
  assert.equal(JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8')).phase, 'failed');
});
