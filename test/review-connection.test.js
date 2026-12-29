import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { PermissionCheck } from '../server/permissions.js';
import { SoftwareDiscovery } from '../server/software-discovery.js';
import { tempDir } from './temp.js';

for (const service of ['permissions', 'discovery'])
  for (const failure of [false, true])
    test(
      service + ' skips stale connection results and preserves the original failure: ' + failure,
      async (t) => {
        const store = new Store(join(tempDir('review-connection-'), 'db.sqlite'));
        t.after(() => store.close());
        const tenant = store.put('tenant', {
            id: 't',
            directoryId: 'd',
            clientId: 'client',
            secretEncrypted: 'old',
          }),
          gate = Promise.withResolvers(),
          entered = Promise.withResolvers(),
          operation = async () => {
            entered.resolve();
            await gate.promise;
            if (failure) throw Error('Original token failure');
            return service === 'permissions'
              ? 'e30.' +
                  Buffer.from(JSON.stringify({ tid: 'd', roles: [] })).toString('base64url') +
                  '.fixture'
              : {};
          },
          checker =
            service === 'permissions'
              ? new PermissionCheck(store, { accessToken: operation })
              : new SoftwareDiscovery(store, { request: operation }, {}),
          pending =
            service === 'permissions' ? checker.check(tenant) : checker.checkPermission(tenant),
          rejected = assert.rejects(
            pending,
            failure ? /Original token failure/ : /connection changed/,
          );
        await entered.promise;
        store.put('tenant', { ...tenant, secretEncrypted: 'new' });
        gate.resolve();
        await rejected;
        assert.equal(
          store.all(service === 'permissions' ? 'permissionCheck' : 'softwareDiscoverySync').length,
          0,
        );
      },
    );
