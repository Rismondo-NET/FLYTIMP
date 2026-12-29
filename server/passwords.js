import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest, passwordHash, passwordMatches } from './security.js';

const fail = (message) => {
  throw Object.assign(Error(message), { status: 400 });
};
const firstLoginFile = (dataDir) => join(dataDir, 'private', 'first-login.txt');
const stagedFile = (dataDir) => join(dataDir, 'private', 'first-login.new.txt');
const passwordIn = (path) => readFileSync(path, 'utf8').match(/^Password: (.+?)\r?$/m)?.[1];
const holds = (path, hash) => passwordMatches(passwordIn(path), hash);

/** Whether the account still has a password FLYTIMP generated. Undefined when nobody recorded it: an
 * earlier release that changed the password meanwhile leaves a record of another password behind.
 * @param {Partial<import('../types/contracts.js').ConsoleUser> | undefined} user */
export const temporaryPassword = (user) =>
  user?.passwordHash && user.passwordOrigin?.of === digest(user.passwordHash)
    ? user.passwordOrigin.temporary
    : undefined;

/** Ends the sessions of one account, except the one that may stay.
 * @param {import('./store.js').Store} store
 * @param {string} userId
 * @param {string} [keepSession] */
export function endSessions(store, userId, keepSession) {
  for (const session of store.all('session'))
    if ((session.userId || 'admin') === userId && session.id !== keepSession)
      store.remove('session', session.id);
}

// An earlier recovery could not put its file in place, so the password in use is only there. Writing
// over it before this change is saved could lose both.
function keepStagedPassword(dataDir, currentHash) {
  const staged = stagedFile(dataDir),
    file = firstLoginFile(dataDir);
  let onlyThere = false;
  try {
    onlyThere = existsSync(staged) && holds(staged, currentHash);
  } catch (error) {
    throw new Error(`${staged} could not be read, so nothing was changed.`, { cause: error });
  }
  if (onlyThere)
    throw new Error(
      `The current password is in ${staged}. ${file} could not be replaced, so nothing was changed. Sign in with that password, or make ${file} writable and try again.`,
    );
}

/** The only place that sets a local password. Everything happens, or nothing does.
 * Callers decide who may call it and which session stays.
 * @param {import('./store.js').Store} store
 * @param {string} dataDir
 * @param {Partial<import('../types/contracts.js').ConsoleUser> & { id: string }} user The account as it is saved.
 * @param {string} password
 * @param {object} options
 * @param {string} options.actor
 * @param {string} [options.keepSession]
 * @param {boolean} [options.temporary] A generated password that only the file at firstLoginPath() holds.
 * @param {() => void} [options.alongside] Other records that belong to the same change. */
export function changePassword(
  store,
  dataDir,
  user,
  password,
  { actor, keepSession, temporary = false, alongside },
) {
  if (typeof password !== 'string' || password.length < 14)
    fail('Use a password with at least 14 characters.');
  if (password.length > 1000) fail('Use a password with at most 1,000 characters.');
  const save = () => {
    const current = store.get('user', user.id)?.passwordHash;
    if (passwordMatches(password, current))
      fail('Choose a password that is different from the current password.');
    if (temporary) keepStagedPassword(dataDir, current);
    alongside?.();
    const hash = passwordHash(password);
    const saved = store.put('user', {
      ...user,
      passwordHash: hash,
      // The day somebody chose a password. A generated one was not chosen.
      passwordChangedAt: temporary ? user.passwordChangedAt : new Date(store.now()).toISOString(),
      passwordOrigin: { of: digest(hash), temporary },
    });
    endSessions(store, user.id, keepSession);
    store.audit(actor, '', 'password.changed', {
      id: user.id,
      ...(temporary ? { temporary } : {}),
    });
    // Nobody could learn a generated password without a file. The old file stays until this is saved.
    if (temporary)
      try {
        writeFileSync(
          stagedFile(dataDir),
          `Username: ${user.id}\nPassword: ${password}\nChange this password in Settings after signing in.\n`,
          { mode: 0o600, flush: true },
        );
      } catch (error) {
        throw new Error(
          `The new password could not be written to ${stagedFile(dataDir)}, so nothing was changed.`,
          { cause: error },
        );
      }
    return saved;
  };
  // A password an earlier recovery could only stage moves to its place first, if that works now.
  if (temporary) settleFirstLogin(store, dataDir);
  try {
    return store.transaction(save);
  } finally {
    if (user.id === 'admin') settleFirstLogin(store, dataDir);
  }
}

/** Brings the files in line with the database, after a change and at every start. They never decide
 * anything: whatever cannot be done now is tried again at the next start.
 * @param {import('./store.js').Store} store
 * @param {string} dataDir */
export function settleFirstLogin(store, dataDir) {
  const staged = stagedFile(dataDir),
    file = firstLoginFile(dataDir);
  try {
    // The lock waits for a recovery that has written its file and not saved the password yet.
    store.transaction(() => {
      const admin = store.get('user', 'admin');
      if (existsSync(staged)) {
        if (holds(staged, admin?.passwordHash)) renameSync(staged, file);
        else rmSync(staged);
      }
      if (temporaryPassword(admin) === false && passwordIn(file))
        writeFileSync(file, 'Initial password has been changed.\n');
    });
  } catch {}
}

/** Where a generated password can be read: in the staged file if it could not replace the old one.
 * @param {string} dataDir */
export const firstLoginPath = (dataDir) =>
  existsSync(stagedFile(dataDir)) ? stagedFile(dataDir) : firstLoginFile(dataDir);

/** Whether first-login.txt shows the password in use. Compared once per password and file content.
 * @param {import('./store.js').Store} store
 * @param {string} dataDir */
export function firstPasswordAvailable(store, dataDir) {
  const admin = store.get('user', 'admin');
  if (!admin || temporaryPassword(admin) === false) return false;
  try {
    const password = passwordIn(firstLoginFile(dataDir)),
      key = digest(password + '\0' + admin.passwordHash);
    if (compared.key !== key)
      compared = { key, matches: passwordMatches(password, admin.passwordHash) };
    return compared.matches;
  } catch {
    return false;
  }
}
let compared = { key: '', matches: false };

/** The recovery administrator still has to choose a password. The database alone says so; earlier
 * releases only recorded the date of a change.
 * @param {import('./store.js').Store} store */
export function firstPasswordPending(store) {
  const admin = store.get('user', 'admin');
  return !!admin && (temporaryPassword(admin) ?? !admin.passwordChangedAt);
}
