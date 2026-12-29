import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../server/store.js';
import { PlatformUpdates, writeUpdateState } from '../server/platform-updates.js';
import * as https from '../server/https-settings.js';
import { profileFixture } from './profile-fixture.js';
import { tempDir } from './temp.js';
import { platformWorkerToken } from '../server/platform-credential.js';
test('independent worker reads the encrypted token without request files or restart', () => {
  const root = tempDir('flytimp-worker-token-'),
    store = new Store(join(root, 'factory.sqlite')),
    key = randomBytes(32);
  mkdirSync(join(root, 'private'));
  writeFileSync(join(root, 'private/master.key'), key);
  const service = new PlatformUpdates(store, {}, {}, root, root, '1.0.0', { key });
  try {
    assert.equal(typeof service.saveCredential, 'function');
    service.saveCredential('admin', { token: 'github_pat_first' });
    assert.equal(platformWorkerToken(root), 'github_pat_first');
    service.saveCredential('admin', { token: 'github_pat_second' });
    assert.equal(platformWorkerToken(root), 'github_pat_second');
  } finally {
    store.close();
  }
});
test('failed update exposes sanitized evidence and allows a fresh check and preparation', async () => {
  const root = tempDir('flytimp-console-failure-'),
    data = join(root, 'data'),
    store = new Store(join(data, 'factory.sqlite')),
    operationId = '11111111-1111-4111-8111-111111111111',
    folder = join(data, 'private/platform-updates', operationId),
    calls = [];
  mkdirSync(folder, { recursive: true });
  const record = {
    id: 'current',
    operationId,
    phase: 'failed',
    release: { version: '2.0.0' },
    message: 'Failed',
  };
  store.put('platformUpdate', record);
  writeUpdateState(join(folder, 'state.json'), record);
  writeUpdateState(join(folder, 'failure.json'), {
    phase: 'preparing',
    message: 'Archive validation failed',
    rollback: 'Not required',
    logExcerpt:
      'Authorization: Bearer github_pat_secret\npassword=fixture-password\n' + root + ' error',
  });
  const service = new PlatformUpdates(store, {}, {}, root, data, '1.0.0', {
    supported: true,
    token: 'github_pat_secret',
    launch: async (...args) => calls.push(args),
    fetcher: async () => ({
      ok: true,
      text: async () =>
        JSON.stringify([
          {
            id: 1,
            tag_name: 'v2.0.0',
            assets: [
              {
                id: 2,
                name: 'FLYTIMP-2.0.0.zip',
                state: 'uploaded',
                size: 123,
                digest: 'sha256:' + 'a'.repeat(64),
              },
            ],
          },
        ]),
    }),
  });
  try {
    const status = service.status();
    assert.equal(status.operation.failure?.phase, 'preparing');
    assert.equal(status.operation.failure.rollback, 'Not required');
    assert.doesNotMatch(
      JSON.stringify(status),
      /github_pat_secret|fixture-password|console-failure-/,
    );
    await service.check('admin');
    await service.prepare('admin', service.status().check.candidate.key);
    assert.equal(calls[0][0], 'prepare');
    assert.equal(store.all('platformUpdateHistory').length, 1);
  } finally {
    store.close();
  }
});
test('reviewed recovery launches the independent runner, remains exclusive and records its result', async () => {
  const root = tempDir('flytimp-console-recovery-'),
    data = join(root, 'data'),
    store = new Store(join(data, 'factory.sqlite')),
    operationId = '11111111-1111-4111-8111-111111111111',
    directory = join(data, 'private/platform-updates', operationId);
  mkdirSync(directory, { recursive: true });
  const record = {
    id: 'current',
    operationId,
    phase: 'failed',
    release: { version: '2.0.0' },
    installStartedAt: new Date().toISOString(),
    message: 'Stopped',
  };
  store.put('platformUpdate', record);
  writeUpdateState(join(directory, 'state.json'), record);
  writeUpdateState(join(directory, 'request.json'), {
    root,
    dataDir: data,
    directory,
    operationId,
    version: '1.0.0',
    release: record.release,
  });
  const calls = [],
    service = new PlatformUpdates(store, {}, {}, root, data, '1.0.0', {
      supported: true,
      probe: async () => ({ running: false }),
      launch: async (...args) => calls.push(args),
    });
  try {
    assert.equal(typeof service.recover, 'function');
    await assert.rejects(
      service.recover('admin', { operationId, version: 'wrong', confirm: true }),
      /exact/i,
    );
    service.options.probe = async () => ({ running: true });
    await assert.rejects(
      service.recover('admin', { operationId, version: '2.0.0', confirm: true }),
      /still running/,
    );
    assert.equal(service.record().phase, 'failed');
    service.options.probe = async () => ({ running: false });
    await service.recover('admin', { operationId, version: '2.0.0', confirm: true });
    assert.equal(calls[0][0], 'recover');
    assert.equal(service.locked, true);
    await assert.rejects(
      service.recover('admin', { operationId, version: '2.0.0', confirm: true }),
      /already/i,
    );
    writeUpdateState(join(directory, 'state.json'), {
      ...record,
      phase: 'failed',
      recovery: { rolledBack: true, version: '1.0.0' },
    });
    assert.match(service.status().operation.failure.rollback, /1\.0\.0/);
    assert.equal(service.locked, false);
    assert.ok(store.events('').some((e) => e.action === 'platform.update.recovery.requested'));
  } finally {
    store.close();
  }
});
test('platform credential is write-only, encrypted, audited and used immediately with environment fallback', async () => {
  const data = tempDir('flytimp-console-token-'),
    store = new Store(join(data, 'factory.sqlite')),
    key = randomBytes(32),
    headers = [];
  const service = new PlatformUpdates(store, {}, {}, data, data, '1.0.0', {
    key,
    token: 'environment-token',
    fetcher: async (_url, options) => {
      headers.push(options.headers);
      return { ok: true, text: async () => '[]' };
    },
  });
  try {
    assert.equal(typeof service.saveCredential, 'function');
    service.saveCredential('admin', { token: 'github_pat_console_secret' });
    assert.doesNotMatch(
      JSON.stringify(store.all('platformUpdateCredential')) +
        JSON.stringify(store.events('')) +
        JSON.stringify(service.status()),
      /github_pat_console_secret/,
    );
    assert.equal(service.status().credentialSource, 'console');
    await service.check('admin');
    assert.equal(headers[0].Authorization, 'Bearer github_pat_console_secret');
    service.saveCredential('admin', { token: 'github_pat_replacement' });
    await service.check('admin');
    assert.equal(headers[1].Authorization, 'Bearer github_pat_replacement');
    assert.throws(() => service.saveCredential('admin', { token: '' }), /confirm/i);
    service.saveCredential('admin', { token: '', confirmRemove: true });
    await service.check('admin');
    assert.equal(headers[2].Authorization, 'Bearer environment-token');
    assert.equal(service.status().credentialSource, 'environment');
  } finally {
    store.close();
  }
});
test('customer PFX import validates inputs, confirms the target, uses only the bridge and never persists the password', async () => {
  assert.equal(typeof https.CustomerCertificates, 'function');
  const root = tempDir('flytimp-console-pfx-'),
    store = new Store(join(root, 'factory.sqlite')),
    calls = [];
  const service = new https.CustomerCertificates(store, root, async (...args) => {
    calls.push([args[0], args[1], { ...args[2] }]);
    return { thumbprint: 'A'.repeat(40) };
  });
  const input = {
    fileName: 'customer.pfx',
    pfx: 'YQ==',
    password: 'never-store-password',
    confirm: true,
  };
  try {
    await assert.rejects(service.import('admin', { ...input, confirm: false }), /confirm/i);
    await assert.rejects(service.import('admin', { ...input, fileName: 'customer.exe' }), /PFX/);
    const result = await service.import('admin', input);
    assert.equal(result.thumbprint, 'A'.repeat(40));
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], 'ImportCustomerCertificate');
    assert.equal(calls[0][2].password, input.password);
    assert.doesNotMatch(
      JSON.stringify(result) +
        JSON.stringify(store.events('')) +
        readFileSync(join(root, 'factory.sqlite')).toString(),
      /never-store-password|YQ==/,
    );
    service.runner = async () => {
      throw Error('never-store-password');
    };
    await assert.rejects(
      service.import('admin', input),
      (e) => !e.message.includes(input.password) && /import/i.test(e.message),
    );
  } finally {
    store.close();
  }
});
test('console token and PFX endpoints reject unauthenticated and non-admin callers', async () => {
  const f = await profileFixture();
  try {
    for (const [path, method] of [
      ['/platform-updates/credential', 'PUT'],
      ['/customer-certificates', 'POST'],
    ]) {
      assert.equal(
        (
          await fetch(f.base + '/api' + path, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          })
        ).status,
        401,
      );
      f.store.put('user', { ...f.store.get('user', 'admin'), role: 'operator' });
      assert.equal((await f.api(path, method, {})).status, 403);
      f.store.put('user', { ...f.store.get('user', 'admin'), role: 'admin' });
    }
  } finally {
    await f.close();
  }
});
test('interrupted recovery reconciles task evidence without releasing an unresolved installation barrier', async () => {
  const root = tempDir('flytimp-recovery-probe-'),
    data = join(root, 'data'),
    store = new Store(join(data, 'factory.sqlite')),
    operationId = '11111111-1111-4111-8111-111111111111',
    directory = join(data, 'private/platform-updates', operationId);
  mkdirSync(directory, { recursive: true });
  const record = {
    id: 'current',
    operationId,
    phase: 'installing',
    release: { version: '2.0.0' },
    installStartedAt: '2026-01-01T00:00:00Z',
    recoveryRequestedAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  };
  store.put('platformUpdate', record);
  writeUpdateState(join(directory, 'state.json'), record);
  writeUpdateState(join(directory, 'request.json'), { operationId });
  writeUpdateState(join(data, 'update-in-progress.json'), { operationId });
  let running = true;
  const service = new PlatformUpdates(store, {}, {}, root, data, '1.0.0', {
    supported: true,
    probe: async () => ({ running }),
  });
  try {
    await service.reconcile();
    assert.equal(service.record().phase, 'installing');
    running = false;
    await service.reconcile();
    assert.equal(service.record().phase, 'failed');
    assert.equal(service.status().operation.recoveryAvailable, true);
    assert.equal(service.locked, true);
    await assert.rejects(service.prepare('admin', 'unused'), /Recover the interrupted update/);
    assert.ok(store.events('').some((e) => e.action === 'platform.update.recovery.interrupted'));
    writeUpdateState(join(directory, 'state.json'), record);
    service.options.probe = async () => {
      writeUpdateState(join(directory, 'state.json'), { ...record, phase: 'completed' });
      return { running: false };
    };
    await service.reconcile();
    assert.equal(service.record().phase, 'completed');
  } finally {
    store.close();
  }
});
test('failed GitHub access checks are audited without credentials', async () => {
  const root = tempDir('flytimp-check-audit-'),
    store = new Store(join(root, 'factory.sqlite')),
    service = new PlatformUpdates(store, {}, {}, root, root, '1.0.0', {
      token: 'github_pat_private',
      fetcher: async () => ({ ok: false, status: 401 }),
    });
  try {
    const status = await service.check('admin');
    assert.equal(status.check.status, 'unavailable');
    assert.ok(store.events('').some((e) => e.action === 'platform.update.check.failed'));
    assert.doesNotMatch(
      JSON.stringify(status) + JSON.stringify(store.events('')),
      /github_pat_private/,
    );
  } finally {
    store.close();
  }
});
test('maintenance actions require CSRF and recovery remains administrator-only', async () => {
  const f = await profileFixture();
  try {
    const login = await fetch(f.base + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'Isolated profiles fixture 2026' }),
      }),
      cookie = login.headers.get('set-cookie').split(';')[0];
    for (const [path, method] of [
      ['/platform-updates/credential', 'PUT'],
      ['/customer-certificates', 'POST'],
      ['/platform-updates/recover', 'POST'],
      ['/https-settings/renew', 'POST'],
    ])
      assert.equal(
        (
          await fetch(f.base + '/api' + path, {
            method,
            headers: { cookie, 'Content-Type': 'application/json' },
            body: '{}',
          })
        ).status,
        403,
      );
    f.store.put('user', { ...f.store.get('user', 'admin'), role: 'operator' });
    assert.equal((await f.api('/platform-updates/recover', 'POST', {})).status, 403);
  } finally {
    await f.close();
  }
});
test('administrators can sign in and sign out during recovery while configuration writes remain blocked', async () => {
  const f = await profileFixture();
  try {
    writeUpdateState(join(f.dataDir, 'update-in-progress.json'), {
      operationId: '11111111-1111-4111-8111-111111111111',
    });
    const response = await fetch(f.base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Isolated profiles fixture 2026' }),
    });
    assert.equal(response.status, 200);
    assert.equal(
      (await f.api('/platform-updates/credential', 'PUT', { token: 'github_pat_blocked' })).status,
      409,
    );
    assert.equal((await f.api('/logout', 'POST', {})).status, 200);
  } finally {
    await f.close();
  }
});
