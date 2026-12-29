import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { profileFixture } from './profile-fixture.js';
import { writeUpdateState } from '../server/platform-updates.js';
import { digest } from '../server/security.js';
import { validatePlatformUpdateMonitorGrant } from '../tools/platform-update-monitor.mjs';

const operationId = '11111111-1111-4111-8111-111111111111';
function preparedMonitor(f, phase = 'prepared', id = operationId) {
  f.platformUpdates.options.supported = true;
  f.platformUpdates.options.probe = async () => ({ running: true });
  const directory = join(f.platformUpdates.folder, id),
    record = {
      id: 'current',
      operationId: id,
      phase,
      release: { version: '0.99.0' },
      updatedAt: new Date().toISOString(),
    };
  mkdirSync(join(directory, 'runner', 'tools'), { recursive: true });
  writeFileSync(join(directory, 'runner', 'tools', 'platform-update-monitor.mjs'), '// fixture');
  f.store.put('platformUpdate', record);
  writeUpdateState(join(directory, 'state.json'), record);
  return { directory, record };
}
async function login(f, username = 'admin') {
  const response = await fetch(f.base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Isolated profiles fixture 2026' }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie').split(';')[0],
    body = await response.json(),
    sessionId = digest(cookie.slice('factory_session='.length));
  return { cookie, csrf: body.csrf, sessionId };
}
const get = (f, cookie = '') => fetch(f.base + '/api/platform-updates', { headers: { cookie } });
const grantToken = (response) =>
  response.headers.get('set-cookie')?.match(/factory_update_status=([a-f0-9]{64});/)?.[1];
const authorized = (directory, token, admin) =>
  validatePlatformUpdateMonitorGrant(
    directory,
    operationId,
    token,
    Date.now(),
    admin.cookie.slice('factory_session='.length),
  );
const assertClearedMonitorCookie = (response) => {
  const value = response.headers
    .getSetCookie()
    .find((cookie) => cookie.startsWith('factory_update_status='));
  assert.match(value, /^factory_update_status=;/);
  assert.match(value, /; Path=\/api\/platform-updates(?:;|$)/);
  assert.match(value, /; HttpOnly(?:;|$)/);
  assert.match(value, /; Secure(?:;|$)/);
  assert.match(value, /; SameSite=Strict(?:;|$)/);
  assert.ok(Date.parse(value.match(/Expires=([^;]+)/)[1]) < Date.now());
};

test('logout revokes maintenance access and clears its scoped cookie', async () => {
  const f = await profileFixture();
  try {
    const { directory } = preparedMonitor(f),
      admin = await login(f),
      token = grantToken(await get(f, admin.cookie));
    assert.equal(authorized(directory, token, admin), true);
    const response = await fetch(f.base + '/api/logout', {
      method: 'POST',
      headers: {
        cookie: admin.cookie + '; factory_update_status=' + token,
        'x-csrf-token': admin.csrf,
      },
    });
    assert.equal(response.status, 200);
    await nextTurn();
    assert.equal(authorized(directory, token, admin), false);
    assertClearedMonitorCookie(response);
  } finally {
    await f.close();
  }
});

test('successful account switch revokes the old session grant and clears its scoped cookie', async () => {
  const f = await profileFixture();
  try {
    const { directory } = preparedMonitor(f),
      admin = await login(f),
      token = grantToken(await get(f, admin.cookie));
    f.store.put('user', { ...f.store.get('user', 'admin'), id: 'second', username: 'second' });
    const response = await fetch(f.base + '/api/login', {
      method: 'POST',
      headers: {
        cookie: admin.cookie + '; factory_update_status=' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username: 'second', password: 'Isolated profiles fixture 2026' }),
    });
    assert.equal(response.status, 200);
    await nextTurn();
    assert.equal(authorized(directory, token, admin), false);
    assert.match(response.headers.getSetCookie()[0], /^factory_session=/);
    assertClearedMonitorCookie(response);
  } finally {
    await f.close();
  }
});

test('a maintenance cookie cannot be reused by another authorized session', async () => {
  const f = await profileFixture();
  try {
    const { directory } = preparedMonitor(f),
      first = await login(f),
      firstToken = grantToken(await get(f, first.cookie)),
      second = await login(f),
      secondToken = grantToken(
        await get(f, second.cookie + '; factory_update_status=' + firstToken),
      );
    assert.notEqual(secondToken, firstToken);
    assert.equal(authorized(directory, firstToken, first), true);
    assert.equal(authorized(directory, firstToken, second), false);
    assert.equal(authorized(directory, secondToken, second), true);
    assert.equal(authorized(directory, secondToken, first), false);
    assert.ok(
      !readFileSync(join(directory, 'monitor-access.json'), 'utf8').includes(
        first.cookie.slice('factory_session='.length),
      ),
    );
  } finally {
    await f.close();
  }
});

test('live authorization changes revoke maintenance grants on the next event-loop turn', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  for (const change of [
    'disabled',
    'demoted',
    'portalOnly',
    'providerDisabled',
    'providerRevision',
    'providerRevoked',
    'localDisabled',
    'sessionRemoved',
  ])
    await t.test(change, async () => {
      const f = await profileFixture();
      try {
        const { directory } = preparedMonitor(f),
          admin = await login(f),
          user = f.store.get('user', 'admin');
        if (change.startsWith('provider')) {
          f.store.put('authProvider', { id: 'directory', enabled: true, revision: 1 });
          f.store.put('session', {
            ...f.store.get('session', admin.sessionId),
            providerId: 'directory',
            providerRevision: 1,
          });
        }
        const token = grantToken(await get(f, admin.cookie));
        assert.equal(authorized(directory, token, admin), true);
        if (change === 'disabled') {
          assert.throws(
            () =>
              f.store.transaction(() => {
                f.store.put('user', { ...user, disabled: true });
                throw Error('Rolled back');
              }),
            /Rolled back/,
          );
          assert.equal(authorized(directory, token, admin), true);
          f.store.transaction(() => {
            f.store.put('user', { ...user, disabled: true });
            assert.equal(authorized(directory, token, admin), true);
          });
        }
        if (change === 'demoted') f.store.put('user', { ...user, role: 'operator' });
        if (change === 'portalOnly') f.store.put('user', { ...user, portalOnly: true });
        if (change === 'providerDisabled')
          f.store.put('authProvider', { id: 'directory', enabled: false, revision: 1 });
        if (change === 'providerRevision')
          f.store.put('authProvider', { id: 'directory', enabled: true, revision: 2 });
        if (change === 'providerRevoked') f.authentication.revoke('directory');
        if (change === 'localDisabled')
          f.store.put('authPolicy', {
            ...f.authentication.policy(),
            id: 'console',
            localEnabled: false,
          });
        if (change === 'sessionRemoved') f.store.remove('session', admin.sessionId);
        await nextTurn();
        assert.equal(authorized(directory, token, admin), false);
      } finally {
        await f.close();
      }
    });
});

test('session and user writes coalesce grant pruning off the authorization path', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await profileFixture();
  t.after(() => f.close());
  const { directory } = preparedMonitor(f),
    admin = await login(f),
    token = grantToken(await get(f, admin.cookie));
  await nextTurn();
  const prune = t.mock.method(f.platformUpdates, 'pruneMonitorGrants');
  const session = f.store.get('session', admin.sessionId);
  t.mock.timers.tick(60_000);
  f.authentication.touch(session);
  assert.equal(f.store.get('session', admin.sessionId).lastSeen, Date.now());
  f.store.put('user', { ...f.store.get('user', 'admin'), role: 'operator' });
  f.store.remove('session', admin.sessionId);
  assert.equal(prune.mock.callCount(), 0);
  assert.equal(authorized(directory, token, admin), true);
  await nextTurn();
  assert.equal(prune.mock.callCount(), 1);
  assert.equal(authorized(directory, token, admin), false);
});

test('ordinary API and auth responses do not trigger a grant scan', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await profileFixture();
  t.after(() => f.close());
  const { directory } = preparedMonitor(f),
    admin = await login(f),
    token = grantToken(await get(f, admin.cookie));
  const prune = t.mock.method(f.platformUpdates, 'pruneMonitorGrants');
  await (await fetch(f.base + '/api/session', { headers: { cookie: admin.cookie } })).text();
  await (await fetch(f.base + '/auth/unavailable')).text();
  assert.equal(authorized(directory, token, admin), true);
  assert.equal(prune.mock.callCount(), 0);
});

test('install and recovery prune revoked grants immediately before handover', async (t) => {
  for (const mode of ['install', 'recover'])
    await t.test(mode, async () => {
      const f = await profileFixture();
      try {
        const { directory, record } = preparedMonitor(f),
          admin = await login(f),
          token = grantToken(await get(f, admin.cookie));
        let launched = false,
          authorizedAtHandover;
        f.platformUpdates.options.launch = async (actualMode) => {
          launched = true;
          assert.equal(actualMode, mode);
          authorizedAtHandover = authorized(directory, token, admin);
        };
        if (mode === 'install') {
          f.platformUpdates.root = f.dataDir;
          writeFileSync(
            join(f.dataDir, 'release-manifest.json'),
            JSON.stringify({ version: '0.42.0' }),
          );
          f.store.put('user', { ...f.store.get('user', 'admin'), disabled: true });
          await f.platformUpdates.install('admin', operationId, record.release.version);
        } else {
          writeFileSync(join(directory, 'request.json'), '{}');
          writeUpdateState(join(directory, 'state.json'), {
            ...record,
            phase: 'failed',
            installStartedAt: new Date().toISOString(),
          });
          f.platformUpdates.options.probe = async () => {
            f.authentication.revoke('local');
            return { running: false };
          };
          await f.platformUpdates.recover('admin', {
            operationId,
            version: record.release.version,
            confirm: true,
          });
        }
        assert.equal(launched, true);
        assert.equal(authorizedAtHandover, false);
      } finally {
        await f.close();
      }
    });
});

test('only authenticated administrators receive a scoped secure monitor cookie with no JSON secrets', async () => {
  const f = await profileFixture();
  try {
    const { directory } = preparedMonitor(f),
      accessFile = join(directory, 'monitor-access.json'),
      admin = await login(f),
      session = f.store.get('session', admin.sessionId),
      now = Date.now(),
      idleExpires = now + 5 * 60000;
    f.store.put('session', {
      ...session,
      expires: now + 45 * 60000,
      idleExpires,
      lastSeen: now,
    });
    const anonymous = await get(f);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.headers.get('set-cookie'), null);
    const user = f.store.get('user', 'admin');
    for (const role of ['viewer', 'operator']) {
      f.store.put('user', { ...user, role });
      const denied = await get(f, admin.cookie);
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get('set-cookie'), null);
    }
    f.store.put('user', user);
    const response = await get(f, admin.cookie),
      token = grantToken(response),
      setCookie = response.headers.get('set-cookie'),
      text = await response.text(),
      grantFile = readFileSync(accessFile, 'utf8');
    assert.equal(response.status, 200);
    assert.match(token, /^[a-f0-9]{64}$/);
    assert.match(setCookie, /; Path=\/api\/platform-updates(?:;|$)/);
    assert.match(setCookie, /; HttpOnly(?:;|$)/);
    assert.match(setCookie, /; Secure(?:;|$)/);
    assert.match(setCookie, /; SameSite=Strict(?:;|$)/);
    const maxAge = Number(setCookie.match(/Max-Age=(\d+)/)[1]);
    assert.ok(maxAge > 0 && maxAge <= 300);
    const cookieExpires = Date.parse(setCookie.match(/Expires=([^;]+)/)[1]);
    assert.ok(cookieExpires <= idleExpires);
    assert.equal(JSON.parse(text).operation.monitoringAvailable, true);
    assert.ok(!text.includes(token) && !text.includes(directory));
    const hash = createHash('sha256').update(token).digest('hex');
    assert.ok(grantFile.includes(hash) && !grantFile.includes(token));
    assert.ok(!text.includes(hash) && !text.includes('monitor-access.json'));
    assert.equal(f.store.get('session', admin.sessionId).idleExpires, idleExpires);

    const reused = await get(f, admin.cookie + '; factory_update_status=' + token);
    assert.equal(grantToken(reused), token);
    assert.equal(readFileSync(accessFile, 'utf8'), grantFile);
    f.store.put('user', { ...user, id: 'second-admin', username: 'second-admin' });
    const second = await login(f, 'second-admin'),
      secondSession = f.store.get('session', second.sessionId),
      expires = Date.now() + 2 * 60000;
    f.store.put('session', {
      ...secondSession,
      expires,
      idleExpires: Date.now() + 5 * 60000,
      lastSeen: Date.now(),
    });
    const secondResponse = await get(f, second.cookie),
      secondToken = grantToken(secondResponse),
      bothGrants = readFileSync(accessFile, 'utf8');
    assert.match(secondToken, /^[a-f0-9]{64}$/);
    assert.notEqual(secondToken, token);
    assert.ok(Number(secondResponse.headers.get('set-cookie').match(/Max-Age=(\d+)/)[1]) <= 120);
    assert.ok(bothGrants.includes(hash));
    assert.ok(bothGrants.includes(createHash('sha256').update(secondToken).digest('hex')));
    assert.ok(!bothGrants.includes(token) && !bothGrants.includes(secondToken));
    assert.equal(
      grantToken(await get(f, admin.cookie + '; factory_update_status=' + token)),
      token,
    );
    const tokenOnly = await get(f, 'factory_update_status=' + token);
    assert.equal(tokenOnly.status, 401);
    assert.equal(tokenOnly.headers.get('set-cookie'), null);
    const shortenedExpiry = Date.now() + 60000;
    f.store.put('session', {
      ...f.store.get('session', admin.sessionId),
      expires: shortenedExpiry,
      idleExpires: shortenedExpiry,
      lastSeen: Date.now(),
    });
    const shortened = await get(f, admin.cookie + '; factory_update_status=' + token);
    assert.equal(grantToken(shortened), token);
    assert.ok(Number(shortened.headers.get('set-cookie').match(/Max-Age=(\d+)/)[1]) <= 60);
    assert.ok(
      JSON.parse(readFileSync(accessFile, 'utf8')).grants.find((grant) => grant.hash === hash)
        .expiresAt <= shortenedExpiry,
    );
    preparedMonitor(f, 'prepared', '22222222-2222-4222-8222-222222222222');
    const nextOperation = await get(f, admin.cookie + '; factory_update_status=' + token);
    assert.match(grantToken(nextOperation), /^[a-f0-9]{64}$/);
    assert.notEqual(grantToken(nextOperation), token);
  } finally {
    await f.close();
  }
});

test('monitor capability requires supported preserved runner and fresh eligible operation state', async () => {
  const f = await profileFixture();
  try {
    const admin = await login(f);
    for (const phase of ['preparing', 'completed', 'cancelled']) {
      preparedMonitor(f, phase);
      const response = await get(f, admin.cookie);
      assert.equal(response.status, 200);
      assert.equal(grantToken(response), undefined);
      assert.equal((await response.json()).operation.monitoringAvailable, undefined);
    }
    preparedMonitor(f, 'prepared', 'legacy-operation');
    assert.equal(grantToken(await get(f, admin.cookie)), undefined);
    const { directory } = preparedMonitor(f),
      monitorFile = join(directory, 'runner', 'tools', 'platform-update-monitor.mjs');
    f.platformUpdates.options.supported = false;
    assert.equal(grantToken(await get(f, admin.cookie)), undefined);
    f.platformUpdates.options.supported = true;
    renameSync(monitorFile, monitorFile + '.unavailable');
    assert.equal(grantToken(await get(f, admin.cookie)), undefined);
    renameSync(monitorFile + '.unavailable', monitorFile);
    for (const phase of ['prepared', 'installing', 'failed']) {
      preparedMonitor(f, phase);
      const response = await get(f, admin.cookie);
      assert.match(grantToken(response), /^[a-f0-9]{64}$/);
      assert.equal((await response.json()).operation.monitoringAvailable, true);
    }
    const stateFile = join(directory, 'state.json');
    renameSync(stateFile, stateFile + '.unavailable');
    const unavailableState = await get(f, admin.cookie);
    assert.equal(grantToken(unavailableState), undefined);
    assert.equal((await unavailableState.json()).operation.monitoringAvailable, false);
    renameSync(stateFile + '.unavailable', stateFile);
    const session = f.store.get('session', admin.sessionId);
    f.store.put('session', { ...session, idleExpires: Date.now() - 1 });
    const expired = await get(f, admin.cookie);
    assert.equal(expired.status, 401);
    assert.equal(grantToken(expired), undefined);
  } finally {
    await f.close();
  }
});

test('monitor grant issuance failure is reported before installation can stop the console', async () => {
  const f = await profileFixture();
  try {
    const { directory } = preparedMonitor(f),
      admin = await login(f);
    writeFileSync(join(directory, 'monitor-access.json'), '{invalid');
    const response = await get(f, admin.cookie);
    assert.equal(response.status, 200);
    assert.equal(grantToken(response), undefined);
    const status = await response.json();
    assert.equal(status.operation.phase, 'prepared');
    assert.equal(status.operation.monitoringAvailable, false);
    assert.equal(f.platformUpdates.status().operation.monitoringAvailable, true);
  } finally {
    await f.close();
  }
});

test('main console exposes a recovered version only from explicit valid terminal evidence', async () => {
  const f = await profileFixture();
  try {
    const { directory, record } = preparedMonitor(f),
      admin = await login(f);
    for (const phase of ['completed', 'failed']) {
      writeUpdateState(join(directory, 'state.json'), {
        ...record,
        phase,
        recovery: { version: '0.31.0', rolledBack: true },
      });
      const response = await get(f, admin.cookie);
      assert.equal((await response.json()).operation.outcomeVersion, '0.31.0');
    }
    for (const phase of ['installing', 'prepared']) {
      writeUpdateState(join(directory, 'state.json'), {
        ...record,
        phase,
        recovery: { version: '0.31.0', rolledBack: true },
      });
      assert.equal(f.platformUpdates.status().operation.outcomeVersion, undefined);
    }
    for (const recoveryVersion of [undefined, 'not-a-version', '0.31.0-beta', ['0.31.0']]) {
      writeUpdateState(join(directory, 'state.json'), {
        ...record,
        phase: 'failed',
        recovery: { version: recoveryVersion },
      });
      assert.equal(f.platformUpdates.status().operation.outcomeVersion, undefined);
    }
    writeUpdateState(join(directory, 'state.json'), { ...record, phase: 'completed' });
    assert.equal(f.platformUpdates.status().operation.outcomeVersion, undefined);
  } finally {
    await f.close();
  }
});

test('read-only monitor grants do not authorize mutations or bypass exact installation guards', async () => {
  const f = await profileFixture();
  try {
    const { record } = preparedMonitor(f),
      admin = await login(f),
      status = await get(f, admin.cookie),
      token = grantToken(status),
      body = JSON.stringify({ operationId: record.operationId, version: record.release.version });
    f.platformUpdates.options.launch = async () => assert.fail('denied requests must not launch');
    for (const path of ['check', 'prepare', 'install', 'recover']) {
      const anonymous = await fetch(f.base + '/api/platform-updates/' + path, {
        method: 'POST',
        headers: { cookie: 'factory_update_status=' + token, 'Content-Type': 'application/json' },
        body,
      });
      assert.equal(anonymous.status, 401);
      const withoutCsrf = await fetch(f.base + '/api/platform-updates/' + path, {
        method: 'POST',
        headers: {
          cookie: admin.cookie + '; factory_update_status=' + token,
          'Content-Type': 'application/json',
        },
        body,
      });
      assert.equal(withoutCsrf.status, 403);
    }
    const wrongVersion = await fetch(f.base + '/api/platform-updates/install', {
      method: 'POST',
      headers: {
        cookie: admin.cookie + '; factory_update_status=' + token,
        'x-csrf-token': admin.csrf,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ operationId: record.operationId, version: '0.98.0' }),
    });
    assert.equal(wrongVersion.status, 409);
    assert.match((await wrongVersion.json()).error, /exact release/);
    assert.equal(f.platformUpdates.record().phase, 'prepared');
    assert.equal(wrongVersion.headers.get('set-cookie'), null);
  } finally {
    await f.close();
  }
});
