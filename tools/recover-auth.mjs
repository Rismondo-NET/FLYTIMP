import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { Store } from '../server/store.js';
import { changePassword, firstLoginPath } from '../server/passwords.js';
import { token } from '../server/security.js';

// Host filesystem access is the recovery authority. The installed data directory
// must remain restricted to SYSTEM and local administrators, as setup configures it.
const args = process.argv.slice(2);
if (!args.includes('--confirm-local-recovery'))
  throw new Error(
    'Run with --confirm-local-recovery to restore local-only sign-in and revoke all sessions. Optional: --reset-admin-password',
  );
const dataArg = args.indexOf('--data');
if (dataArg >= 0 && !args[dataArg + 1]) throw new Error('--data requires a directory');
const dataDir = resolve(
  dataArg >= 0 ? args[dataArg + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', 'data'),
);
if (!existsSync(join(dataDir, 'factory.sqlite')))
  throw new Error('Existing installation database not found');
const store = new Store(join(dataDir, 'factory.sqlite'));
try {
  const admin = store.get('user', 'admin');
  if (!admin?.passwordHash) throw new Error('Recovery administrator is missing');
  const password = args.includes('--reset-admin-password') ? token() : undefined;
  const recovered = { ...admin, role: 'admin', tenantIds: ['*'], disabled: false };
  const restoreLocalSignIn = () => {
    const policy = store.get('authPolicy', 'console') || {};
    store.put('authPolicy', {
      ...policy,
      id: 'console',
      mode: 'single',
      providerId: 'local',
      localEnabled: true,
      revision: (policy.revision || 0) + 1,
    });
    for (const kind of ['session', 'authFlow', 'samlRequest'])
      for (const item of store.all(kind)) store.remove(kind, item.id);
    store.put('authRecovery', { id: 'console', epoch: token() });
    store.audit('host-administrator', '', 'auth.recovery', { resetPassword: !!password });
  };
  if (password)
    changePassword(store, dataDir, recovered, password, {
      actor: 'host-administrator',
      temporary: true,
      alongside: restoreLocalSignIn,
    });
  else
    store.transaction(() => {
      restoreLocalSignIn();
      store.put('user', recovered);
    });
  console.log(
    'Local-only sign-in restored. All sessions have been revoked.' +
      (password ? ' Read the new admin password in ' + firstLoginPath(dataDir) + '.' : ''),
  );
} finally {
  store.close();
}
