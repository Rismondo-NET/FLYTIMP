import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { defaults } from '../server/domain.js';
import { passwordHash } from '../server/security.js';

for (const edit of ['credentials', 'settings'])
  for (const failure of [false, true])
    test(`connection ${failure ? 'failure' : 'success'} cannot revert a concurrent ${edit} save`, async (t) => {
      const entered = Promise.withResolvers(),
        release = Promise.withResolvers(),
        graph = new FakeDeploymentGraph(),
        directoryId = '11111111-1111-1111-1111-111111111111';
      graph.request = async () => {
        if (failure) {
          entered.resolve();
          await release.promise;
          throw Error('Old credential rejected');
        }
        return { value: [] };
      };
      // The last await includes certificate token acquisition; the tenant must still be checked afterwards.
      graph.accessToken = async () => {
        entered.resolve();
        await release.promise;
        return (
          'e30.' +
          Buffer.from(
            JSON.stringify({
              roles: ['DeviceManagementApps.ReadWrite.All', 'Group.Read.All'],
              tid: directoryId,
            }),
          ).toString('base64url') +
          '.fixture'
        );
      };
      const { app, store } = createApplication({
        graph,
        dataDir: tempDir('customer-connection-race-'),
        password: 'Customer test password 2026',
      });
      const original = store.put('tenant', {
        ...store.get('tenant', 'local'),
        directoryId,
        clientId: '22222222-2222-2222-2222-222222222222',
        authType: 'secret',
        secretEncrypted: 'old-encrypted-secret',
        connectionStatus: 'untested',
        connectionError: 'Previous check',
        connectionCheckedAt: '2026-01-01T00:00:00.000Z',
      });
      store.put('user', {
        id: 'operator',
        role: 'operator',
        tenantIds: ['local'],
        passwordHash: passwordHash('Operator fixture password'),
      });
      const server = app.listen(0, '127.0.0.1');
      await new Promise((r) => server.once('listening', r));
      t.after(async () => {
        release.resolve();
        await new Promise((r) => server.close(r));
        store.close();
      });
      const base = `http://127.0.0.1:${server.address().port}/api`,
        login = async (username, password) => {
          const result = await fetch(base + '/login', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ username, password }),
            }),
            session = await result.json();
          assert.equal(result.status, 200);
          return {
            'Content-Type': 'application/json',
            cookie: result.headers.get('set-cookie').split(';')[0],
            'x-csrf-token': session.csrf,
          };
        },
        headers = await login('admin', 'Customer test password 2026'),
        operator = await login('operator', 'Operator fixture password');
      const pending = fetch(base + '/tenants/local/connection-test', {
        method: 'POST',
        headers,
        body: '{}',
      });
      await entered.promise;
      const saved = await fetch(
        base + '/tenants/local' + (edit === 'settings' ? '/settings' : ''),
        {
          method: 'PUT',
          headers: edit === 'settings' ? operator : headers,
          body: JSON.stringify(
            edit === 'settings'
              ? { ...defaults, companyName: 'Concurrent operator settings' }
              : { ...original, clientSecret: 'new-secret-from-concurrent-save' },
          ),
        },
      );
      assert.equal(saved.status, 200, await saved.text());
      const expected = store.get('tenant', 'local');
      assert.notEqual(expected.updatedAt, original.updatedAt);
      if (edit === 'credentials')
        assert.notEqual(expected.secretEncrypted, original.secretEncrypted);
      else assert.equal(expected.settings.companyName, 'Concurrent operator settings');
      release.resolve();
      const result = await pending;
      assert.equal(result.status, edit === 'credentials' ? 409 : failure ? 400 : 200);
      const body = await result.json();
      if (edit === 'credentials') {
        assert.match(body.error, /connection changed/);
        assert.deepEqual(Object.keys(body), ['error'], 'nothing about either registration');
      } else if (failure) assert.equal(body.error, 'Old credential rejected');
      const actual = store.get('tenant', 'local');
      if (edit === 'credentials') assert.deepEqual(actual, expected);
      else {
        assert.deepEqual(actual.settings, expected.settings);
        assert.equal(actual.secretEncrypted, expected.secretEncrypted);
        assert.equal(actual.connectionStatus, failure ? 'error' : 'connected');
        assert.equal(actual.connectionError, failure ? 'Old credential rejected' : undefined);
      }
      assert.equal(
        store.events('local').some((event) => event.action === 'tenant.connected'),
        !failure && edit === 'settings',
      );
    });
import { tempDir } from './temp.js';

test('a verified connection clears the earlier error from persisted and public state', async () => {
  let failed = true;
  const graph = new FakeDeploymentGraph();
  graph.request = async () => {
    if (failed) throw Error('Consent missing');
    return { value: [] };
  };
  let tokenReads = 0;
  graph.accessToken = async () => {
    tokenReads++;
    return (
      'e30.' +
      Buffer.from(
        JSON.stringify({
          roles: ['DeviceManagementApps.ReadWrite.All', 'Group.Read.All'],
          tid: '11111111-1111-1111-1111-111111111111',
        }),
      ).toString('base64url') +
      '.fixture'
    );
  };
  const { app, store } = createApplication({
    graph,
    dataDir: tempDir('customer-connection-'),
    password: 'Customer test password 2026',
  });
  store.put('tenant', {
    ...store.get('tenant', 'local'),
    directoryId: '11111111-1111-1111-1111-111111111111',
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const login = await fetch(base + '/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'Customer test password 2026' }),
      }),
      session = await login.json();
    const headers = {
      'Content-Type': 'application/json',
      cookie: login.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': session.csrf,
    };
    const first = await fetch(base + '/tenants/local/connection-test', {
      method: 'POST',
      headers,
      body: '{}',
    });
    assert.notEqual(first.status, 200);
    await first.json();
    assert.equal(store.get('tenant', 'local').connectionError, 'Consent missing');
    assert.ok(store.get('tenant', 'local').connectionCheckedAt);
    failed = false;
    const second = await fetch(base + '/tenants/local/connection-test', {
        method: 'POST',
        headers,
        body: '{}',
      }),
      result = await second.json();
    assert.equal(second.status, 200);
    assert.equal(result.connectionStatus, 'connected');
    assert.equal(result.connectionError, undefined);
    assert.equal(store.get('tenant', 'local').connectionError, undefined);
    assert.equal(tokenReads, 1);
    assert.ok(result.permissions.checkedAt);
    assert.equal(
      result.permissions.results.find((r) => r.permission === 'Device.Read.All').granted,
      false,
    );
    const tenants = await (await fetch(base + '/tenants', { headers })).json();
    assert.equal(tenants.find((t) => t.id === 'local').connectionError, undefined);
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});
