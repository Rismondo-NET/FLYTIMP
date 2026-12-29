import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createApplication } from '../server/index.js';
import { changePassword } from '../server/passwords.js';
import { digest, passwordHash, passwordMatches } from '../server/security.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';

const start = Date.parse('2026-12-23T12:00:00Z');
const initial = 'Temporary-fixture-password';
const replacement = 'Permanent fixture password';
const administrator = {
  username: 'admin',
  name: 'Administrator',
  role: 'admin',
  tenantIds: ['*'],
};
const fileIn = (dataDir) => join(dataDir, 'private', 'first-login.txt');
const stagedIn = (dataDir) => join(dataDir, 'private', 'first-login.new.txt');
const readFirstLogin = (dataDir) => readFileSync(fileIn(dataDir), 'utf8');

// A started console. `restart` opens the same data folder again, as an update or a reboot does.
async function consoleFixture(t, { dataDir = tempDir('first-password-'), ...options } = {}) {
  const f = { dataDir, clock: start };
  let server;
  async function open() {
    const { app, store } = createApplication({
      now: () => f.clock,
      password: initial,
      dataDir,
      platformUpdateOptions: { supported: false },
      setupOptions: { checks: () => [{ name: 'Fixture tools', ready: true }] },
      ...options,
    });
    f.store = store;
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
  }
  async function close() {
    await new Promise((resolve) => server.close(resolve));
    f.store.close();
  }
  f.restart = async () => {
    await close();
    await open();
  };
  // Every browser keeps its own cookie.
  f.browser = () => {
    const headers = { 'Content-Type': 'application/json' };
    const call = async (path, method = 'GET', body) => {
      const response = await fetch('http://127.0.0.1:' + server.address().port + '/api' + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return {
        status: response.status,
        data: await response.json(),
        cookie: response.headers.get('set-cookie')?.split(';')[0],
      };
    };
    call.use = (cookie, csrf) => Object.assign(headers, { cookie, 'x-csrf-token': csrf });
    call.signIn = async (username, password) => {
      const result = await call('/login', 'POST', { username, password });
      if (result.status === 200) {
        headers.cookie = result.cookie;
        headers['x-csrf-token'] = result.data.csrf;
      }
      return result.status;
    };
    return call;
  };
  f.signedIn = async (username = 'admin', password = initial) => {
    const call = f.browser();
    assert.equal(await call.signIn(username, password), 200);
    return call;
  };
  f.hint = async () => (await f.browser()('/auth/options')).data.firstPasswordAvailable;
  f.audits = (action) =>
    f.store
      .prepare('SELECT actor,detail FROM audit WHERE action=? ORDER BY seq')
      .all(action)
      .map((row) => ({ actor: row.actor, ...JSON.parse(String(row.detail)) }));
  await open();
  t.after(close);
  return f;
}
// What the database keeps for a generated password.
function generated(password) {
  const hash = passwordHash(password);
  return { passwordHash: hash, passwordOrigin: { of: digest(hash), temporary: true } };
}
// Runs beside the server, which keeps answering meanwhile.
const recover = async (dataDir, ...args) =>
  (
    await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL('../tools/recover-auth.mjs', import.meta.url)),
      '--data',
      dataDir,
      '--confirm-local-recovery',
      ...args,
    ])
  ).stdout;

test('a first-login file that cannot be written never leaves a half-done password change', async (t) => {
  const f = await consoleFixture(t);
  const own = await f.signedIn(),
    other = await f.signedIn();
  chmodSync(fileIn(f.dataDir), 0o444);
  t.after(() => chmodSync(fileIn(f.dataDir), 0o600));
  const changed = await own('/password', 'PUT', { current: initial, password: replacement });
  assert.equal(changed.status, 200, changed.data.error);
  assert.equal((await own('/session')).status, 200);
  assert.equal((await other('/session')).status, 401);
  assert.equal(f.audits('password.changed').at(-1).actor, 'admin');
  assert.equal(await f.browser().signIn('admin', initial), 401);
  // The file still shows the old password; the sign-in page no longer points to it.
  assert.match(readFirstLogin(f.dataDir), /Password: /);
  assert.equal(await f.hint(), false);
  assert.equal((await own('/setup')).data.passwordPending, false);
  chmodSync(fileIn(f.dataDir), 0o600);
  await f.restart();
  assert.doesNotMatch(readFirstLogin(f.dataDir), /Password: /);
  assert.equal(await f.hint(), false);
});

test('no way of setting a password accepts the password already in use', async (t) => {
  const f = await consoleFixture(t);
  const call = await f.signedIn();
  for (const [path, body] of [
    ['/users/admin', { ...administrator, name: 'Renamed', password: initial }],
    ['/password', { current: initial, password: initial }],
    ['/password', { password: initial }],
  ]) {
    const refused = await call(path, 'PUT', body);
    assert.equal(refused.status, 400, path);
    assert.match(refused.data.error, /different from the current password/);
  }
  assert.equal(f.store.get('user', 'admin').name, 'Administrator');
  assert.equal(await f.hint(), true);
  assert.equal((await call('/setup')).data.passwordPending, true);
  assert.deepEqual(
    f.audits('password.changed').filter((entry) => entry.actor === 'admin'),
    [],
  );
});

test('Operators ends the temporary state, the other sessions and the hint', async (t) => {
  const f = await consoleFixture(t);
  const call = await f.signedIn(),
    other = await f.signedIn();
  const reset = await call('/users/admin', 'PUT', { ...administrator, password: replacement });
  assert.equal(reset.status, 200, reset.data.error);
  assert.equal(reset.data.passwordHash, undefined);
  assert.equal((await other('/session')).status, 401);
  assert.equal((await call('/session')).data.firstPasswordProven, false);
  assert.equal(await f.hint(), false);
  assert.equal((await call('/setup')).data.passwordPending, false);
  assert.equal((await call('/password', 'PUT', { password: initial })).status, 403);
  assert.ok(f.store.get('user', 'admin').passwordChangedAt);
  assert.doesNotMatch(readFirstLogin(f.dataDir), /Password: /);
  assert.deepEqual(f.audits('password.changed').at(-1), { actor: 'admin', id: 'admin' });
  // A new password for somebody else leaves the administrator signed in and signs that account out.
  const viewer = { username: 'viewer', name: 'Viewer', role: 'viewer', tenantIds: ['*'] };
  assert.equal((await call('/users', 'POST', { ...viewer, password: initial })).status, 200);
  const session = await f.signedIn('viewer');
  const short = await call('/users/viewer', 'PUT', { ...viewer, password: 'too short' });
  assert.equal(short.status, 400);
  assert.match(short.data.error, /^Use a password with at least 14 characters/);
  assert.equal((await session('/session')).status, 200);
  assert.equal(
    (await call('/users/viewer', 'PUT', { ...viewer, password: replacement })).status,
    200,
  );
  assert.equal((await session('/session')).status, 401);
  assert.equal((await call('/session')).status, 200);
});

test('a refused operator change keeps the old password and every session', async (t) => {
  const f = await consoleFixture(t);
  const call = await f.signedIn(),
    other = await f.signedIn();
  const audit = f.store.audit.bind(f.store);
  t.mock.method(f.store, 'audit', (...args) => {
    if (args[2] === 'operator.updated') throw Error('fixture audit failure');
    return audit(...args);
  });
  const failed = await call('/users/admin', 'PUT', { ...administrator, password: replacement });
  assert.equal(failed.status, 400);
  assert.equal((await other('/session')).status, 200);
  assert.ok(passwordMatches(initial, f.store.get('user', 'admin').passwordHash));
  assert.equal(await f.hint(), true);
  assert.match(readFirstLogin(f.dataDir), /Password: /);
});

test('the first password stands in for the current one for 15 minutes after its own sign-in', async (t) => {
  const f = await consoleFixture(t);
  const call = await f.signedIn();
  assert.equal((await call('/session')).data.firstPasswordProven, true);
  const wrong = await call('/password', 'PUT', { current: 'wrong', password: replacement });
  assert.equal(wrong.status, 403);
  f.clock += 15 * 60000 + 1;
  assert.equal((await call('/session')).data.firstPasswordProven, false);
  const late = await call('/password', 'PUT', { password: replacement });
  assert.equal(late.status, 403);
  assert.equal(late.data.details.field, 'current');
  const again = await f.signedIn();
  assert.equal((await again('/password', 'PUT', { password: replacement })).status, 200);
  assert.equal((await call('/session')).status, 401);
  assert.equal((await again('/session')).data.firstPasswordProven, false);
  assert.equal(await f.hint(), false);
});

test('an older installation never gets the exception, and a matching file only shows the hint', async (t) => {
  for (const [file, hint] of [
    [`Username: admin\r\nPassword: ${initial}\r\n`, true],
    ['Username: admin\nPassword: replaced-long-ago\n', false],
    ['Initial password has been changed.\n', false],
    [null, false],
  ]) {
    const dataDir = tempDir('first-password-older-');
    mkdirSync(join(dataDir, 'private'));
    if (file) writeFileSync(fileIn(dataDir), file);
    const older = new Store(join(dataDir, 'factory.sqlite'), { now: () => start });
    older.put('user', {
      id: 'admin',
      name: 'Administrator',
      role: 'admin',
      tenantIds: ['*'],
      passwordHash: passwordHash(initial),
    });
    older.put('platformSetup', {
      id: 'installation',
      fresh: true,
      status: 'active',
      step: 1,
      revision: 1,
      tenantId: 'local',
      completed: [0],
      skipped: [],
    });
    older.close();
    const f = await consoleFixture(t, { dataDir });
    const call = await f.signedIn();
    assert.equal(await f.hint(), hint, file);
    assert.equal((await call('/setup')).data.passwordPending, true, file);
    assert.equal((await call('/session')).data.firstPasswordProven, false, file);
    if (file) assert.equal(readFirstLogin(dataDir), file);
    assert.equal((await call('/password', 'PUT', { password: replacement })).status, 403, file);
    const typed = await call('/password', 'PUT', { current: initial, password: replacement });
    assert.equal(typed.status, 200, file);
    assert.equal((await call('/setup')).data.passwordPending, false, file);
    assert.equal(await f.hint(), false, file);
    if (file) assert.doesNotMatch(readFirstLogin(dataDir), /Password: /);
  }
});

test('an edited, damaged or deleted file only removes the hint', async (t) => {
  for (const content of ['Username: admin\nPassword: edited by hand\n', '\0damaged', null]) {
    const f = await consoleFixture(t);
    assert.equal(await f.hint(), true);
    if (content === null) rmSync(fileIn(f.dataDir));
    else writeFileSync(fileIn(f.dataDir), content);
    for (const restarted of [false, true]) {
      if (restarted) await f.restart();
      assert.equal(await f.hint(), false);
      const call = await f.signedIn();
      assert.equal((await call('/setup')).data.passwordPending, true);
      assert.equal((await call('/session')).data.firstPasswordProven, true);
      if (content !== null) assert.equal(readFirstLogin(f.dataDir), content);
    }
  }
});

const administratorRecord = { id: 'admin', role: 'admin', tenantIds: ['*'] };
const issued = (password) => `Username: admin\nPassword: ${password}\n`;

test('a generated password whose save fails leaves the working password and its file', async (t) => {
  const f = await consoleFixture(t);
  const call = await f.signedIn(),
    before = readFirstLogin(f.dataDir),
    exec = f.store.db.exec.bind(f.store.db);
  let failures = 1;
  const mock = t.mock.method(f.store.db, 'exec', (sql) => {
    // The new password is on disk at this moment, beside the old file.
    if (sql === 'COMMIT' && existsSync(stagedIn(f.dataDir)) && failures-- > 0) {
      assert.match(readFileSync(stagedIn(f.dataDir), 'utf8'), /Password: Generated/);
      assert.equal(readFirstLogin(f.dataDir), before);
      throw Error('fixture commit failure');
    }
    return exec(sql);
  });
  assert.throws(
    () =>
      changePassword(f.store, f.dataDir, administratorRecord, 'Generated-password', {
        actor: 'fixture',
        temporary: true,
      }),
    /fixture commit failure/,
  );
  mock.mock.restore();
  assert.equal(failures, 0);
  assert.equal(existsSync(stagedIn(f.dataDir)), false);
  assert.equal(readFirstLogin(f.dataDir), before);
  assert.equal(await f.hint(), true);
  assert.equal((await call('/session')).status, 200);
});

test('a start after an interrupted recovery follows the database on both sides of the save', async (t) => {
  const f = await consoleFixture(t);
  // Interrupted before the save: the staged password was never in use.
  const before = readFirstLogin(f.dataDir);
  writeFileSync(stagedIn(f.dataDir), issued('Never-saved-password'));
  await f.restart();
  assert.equal(existsSync(stagedIn(f.dataDir)), false);
  assert.equal(readFirstLogin(f.dataDir), before);
  assert.equal(await f.hint(), true);
  // Interrupted after the save: only the staged file holds the password.
  f.store.put('user', {
    ...f.store.get('user', 'admin'),
    ...generated('Saved-generated-password'),
  });
  writeFileSync(stagedIn(f.dataDir), issued('Saved-generated-password'));
  assert.equal(await f.hint(), false);
  await f.restart();
  assert.equal(existsSync(stagedIn(f.dataDir)), false);
  assert.equal(readFirstLogin(f.dataDir), issued('Saved-generated-password'));
  assert.equal(await f.hint(), true);
});

test('host recovery is one unit, and says where the password is when the old file cannot be replaced', async (t) => {
  const f = await consoleFixture(t);
  const call = await f.signedIn();
  assert.equal((await call('/password', 'PUT', { password: replacement })).status, 200);
  assert.equal(await f.hint(), false);
  // Nobody could read the new password, so the known one has to stay.
  mkdirSync(stagedIn(f.dataDir));
  await assert.rejects(recover(f.dataDir, '--reset-admin-password'), /nothing was changed/);
  assert.equal((await call('/session')).status, 200);
  assert.deepEqual(f.audits('auth.recovery'), []);
  rmSync(stagedIn(f.dataDir), { recursive: true });
  // The password is saved, but its file cannot take the place of the old one.
  rmSync(fileIn(f.dataDir));
  mkdirSync(join(fileIn(f.dataDir), 'blocked'), { recursive: true });
  assert.ok((await recover(f.dataDir, '--reset-admin-password')).includes(stagedIn(f.dataDir)));
  assert.equal((await call('/session')).status, 401);
  assert.equal(await f.browser().signIn('admin', replacement), 401);
  assert.equal(await f.hint(), false);
  assert.deepEqual(f.audits('password.changed').at(-1), {
    actor: 'host-administrator',
    id: 'admin',
    temporary: true,
  });
  rmSync(fileIn(f.dataDir), { recursive: true });
  await f.restart();
  assert.equal(existsSync(stagedIn(f.dataDir)), false);
  assert.equal(await f.hint(), true);
  const password = readFirstLogin(f.dataDir).match(/^Password: (.+)$/m)[1];
  const recovered = await f.signedIn('admin', password);
  // The account chose a password before, so only a stated current password changes it again.
  assert.equal((await recovered('/session')).data.firstPasswordProven, false);
  assert.equal(
    (await recovered('/password', 'PUT', { current: password, password: replacement })).status,
    200,
  );
  assert.equal(await f.hint(), false);
  // Without a new password, recovery leaves the password and its state alone.
  await recover(f.dataDir);
  assert.equal(await f.hint(), false);
  await f.signedIn('admin', replacement);
  assert.ok((await recover(f.dataDir, '--reset-admin-password')).includes(fileIn(f.dataDir)));
  assert.equal(await f.hint(), true);
});

test('the hint needs local sign-in', async (t) => {
  const f = await consoleFixture(t);
  assert.equal(await f.hint(), true);
  f.store.put('authPolicy', { id: 'console', mode: 'multiple', localEnabled: false });
  assert.equal(await f.hint(), false);
  f.store.remove('authPolicy', 'console');
  assert.equal(await f.hint(), true);
});

test('a named administrator continues setup while the administrator account keeps its password step', async (t) => {
  const f = await consoleFixture(t);
  const call = await f.signedIn();
  await call('/users', 'POST', {
    ...administrator,
    username: 'named',
    name: 'Named',
    password: replacement,
  });
  const named = await f.signedIn('named', replacement);
  const advance = async (browser, action) =>
    browser('/setup', 'PUT', { action, revision: (await browser('/setup')).data.revision });
  await advance(named, 'continue');
  assert.equal((await advance(call, 'continue')).status, 409);
  const onward = await advance(named, 'continue');
  assert.deepEqual([onward.status, onward.data.step], [200, 2]);
  assert.equal(onward.data.completed.includes(1), false);
  for (const action of ['continue', 'continue', 'skip', 'skip', 'skip'])
    assert.equal((await advance(named, action)).status, 200);
  assert.equal((await named('/setup')).data.step, 7);
  const finish = await advance(named, 'finish');
  assert.equal(finish.status, 409);
  assert.match(finish.data.error, /temporary password for admin/);
  // The account it belongs to is asked first and then returns to where setup stands.
  assert.equal((await call('/setup')).data.step, 1);
  assert.equal((await call('/password', 'PUT', { password: replacement + ' 2' })).status, 200);
  const review = (await call('/setup')).data;
  assert.deepEqual([review.step, review.completed.includes(1)], [7, true]);
  assert.equal((await advance(named, 'finish')).data.status, 'completed');
});

test('with local sign-in off, an administrator from a provider can end the block from Operators', async (t) => {
  const f = await consoleFixture(t);
  const admin = await f.signedIn();
  await admin('/users', 'POST', {
    ...administrator,
    username: 'named',
    name: 'Named',
    password: replacement,
  });
  const named = await f.signedIn('named', replacement);
  f.store.put('authProvider', {
    id: 'sso',
    tenantId: 'local',
    type: 'oidc',
    enabled: true,
    revision: 1,
  });
  f.store.put('user', {
    id: 'idp-fixture',
    name: 'Provider administrator',
    role: 'admin',
    tenantIds: ['*'],
    providerId: 'sso',
  });
  f.store.put('session', {
    id: digest('fixture'),
    userId: 'idp-fixture',
    csrf: 'csrf',
    providerId: 'sso',
    providerRevision: 1,
    createdAt: start,
    expires: start + 3600000,
  });
  const federated = f.browser();
  federated.use('factory_session=fixture', 'csrf');
  f.store.put('platformSetup', { ...f.store.get('platformSetup', 'installation'), step: 7 });
  const finish = async (call) =>
    call('/setup', 'PUT', { action: 'finish', revision: (await call('/setup')).data.revision });
  for (const policy of [
    { mode: 'multiple', localEnabled: false, providerId: 'local' },
    { mode: 'single', localEnabled: true, providerId: 'sso' },
  ]) {
    f.store.put('authPolicy', { id: 'console', ...policy });
    // Local accounts are signed out by the policy, so only provider accounts can be in this state.
    assert.equal((await admin('/session')).status, 401);
    assert.equal((await named('/session')).status, 401);
    const status = (await federated('/setup')).data;
    assert.deepEqual(
      [status.step, status.passwordPending, status.loginPolicy.localEnabled],
      [7, true, false],
    );
    assert.equal((await finish(federated)).status, 409);
  }
  const reset = await federated('/users/admin', 'PUT', { ...administrator, password: replacement });
  assert.equal(reset.status, 200, reset.data.error);
  assert.equal((await finish(federated)).data.status, 'completed');
});

test('a repeated recovery never loses the password that only the staged file holds', async (t) => {
  const f = await consoleFixture(t);
  rmSync(fileIn(f.dataDir));
  mkdirSync(join(fileIn(f.dataDir), 'blocked'), { recursive: true });
  await recover(f.dataDir, '--reset-admin-password');
  const staged = readFileSync(stagedIn(f.dataDir), 'utf8'),
    password = staged.match(/^Password: (.+)$/m)[1],
    audits = f.audits('auth.recovery').length;
  await assert.rejects(recover(f.dataDir, '--reset-admin-password'), (error) => {
    assert.ok(error.stderr.includes(`The current password is in ${stagedIn(f.dataDir)}.`));
    return true;
  });
  assert.equal(readFileSync(stagedIn(f.dataDir), 'utf8'), staged);
  assert.equal(f.audits('auth.recovery').length, audits);
  await f.restart();
  assert.equal(readFileSync(stagedIn(f.dataDir), 'utf8'), staged);
  await f.signedIn('admin', password);
  // Once the file can be replaced, the same command works again.
  rmSync(fileIn(f.dataDir), { recursive: true });
  assert.ok((await recover(f.dataDir, '--reset-admin-password')).includes(fileIn(f.dataDir)));
  assert.equal(existsSync(stagedIn(f.dataDir)), false);
  assert.notEqual(readFirstLogin(f.dataDir), staged);
});

test('a password changed by an earlier release is judged as that release did', async (t) => {
  const f = await consoleFixture(t);
  const earlierRelease = (password, changes) =>
    f.store.put('user', {
      ...f.store.get('user', 'admin'),
      passwordHash: passwordHash(password),
      ...changes,
    });
  // Replaced there: setup must not ask again.
  earlierRelease(replacement, { passwordChangedAt: '2026-12-23T12:30:00.000Z' });
  await f.restart();
  assert.equal(
    (await (await f.signedIn('admin', replacement))('/setup')).data.passwordPending,
    false,
  );
  // Replaced here, then recovered there: the file it wrote is the only place with the password.
  const call = await f.signedIn('admin', replacement);
  await call('/password', 'PUT', { current: replacement, password: replacement + ' two' });
  earlierRelease('Recovered-by-an-earlier-release');
  const file = 'Username: admin\nPassword: Recovered-by-an-earlier-release\n';
  writeFileSync(fileIn(f.dataDir), file);
  await f.restart();
  assert.equal(readFirstLogin(f.dataDir), file);
  assert.equal(await f.hint(), true);
  await f.signedIn('admin', 'Recovered-by-an-earlier-release');
});
