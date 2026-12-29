import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Authentication } from '../server/auth.js';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';

for (const method of ['local', 'ldap'])
  test(
    method +
      ' distributed guessing is bounded and only the matching trusted device bypasses the account lock',
    async (t) => {
      let now = Date.parse('2026-11-01T00:00:00Z');
      t.mock.method(Date, 'now', () => now);
      const store = new Store(join(tempDir('review-device-'), 'db.sqlite'));
      t.after(() => store.close());
      const auth = new Authentication({
        store,
        key: Buffer.alloc(32),
        verifyPassword: (p) => p === 'correct',
        protocols: {
          ldap: async (_p, name, password) => {
            if (password !== 'correct') throw Error('bad password');
            return { subject: name, groups: [] };
          },
        },
      });
      auth.delay = async () => {};
      store.put('authPolicy', { id: 'console', publicUrl: 'https://fixture.invalid' });
      store.put('user', { id: 'admin', role: 'admin' });
      store.put('user', { id: 'other', role: 'viewer' });
      const p = store.put('authProvider', {
          id: 'directory',
          type: 'ldap',
          enabled: true,
          revision: 1,
          defaultRole: 'viewer',
          accessTenantIds: ['local'],
          rules: [],
        }),
        request = (ip, username = 'admin', password = 'correct', cookie = '') => ({
          ip,
          secure: true,
          protocol: 'https',
          headers: { cookie },
          get: () => 'fixture.invalid',
          body: { username, password },
        }),
        cookies = [],
        response = () => ({
          cookie: (name, value, options) => cookies.push({ name, value, options }),
          json() {},
        }),
        login = (req) => auth[method](req, response(), p);
      await login(request('trusted'));
      const device = cookies.find((c) => c.name === 'factory_device');
      assert.ok(device);
      assert.deepEqual(device.options, {
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
        maxAge: 90 * 86400000,
        path: '/',
      });
      cookies.length = 0;
      await login(request('other', 'other'));
      const other = cookies.find((c) => c.name === 'factory_device');
      for (let i = 0; i < 100; i++)
        await assert.rejects(login(request('attacker-' + i, 'admin', 'wrong')), { status: 401 });
      await assert.rejects(login(request('fresh')), { status: 429 });
      for (const value of [other.value, device.value + 'x'])
        await assert.rejects(
          login(request('fresh', 'admin', 'correct', 'factory_device=' + value)),
          { status: 429 },
        );
      await login(request('trusted', 'admin', 'correct', 'factory_device=' + device.value));
      await assert.rejects(login(request('fresh')), { status: 429 });
      now += 91 * 86400000;
      for (let i = 0; i < 100; i++)
        await assert.rejects(login(request('new-' + i, 'admin', 'wrong')), { status: 401 });
      await assert.rejects(
        login(request('fresh', 'admin', 'correct', 'factory_device=' + device.value)),
        { status: 429 },
      );
      for (let i = 0; i < 11000; i++)
        try {
          await auth.rate(request('spray-' + i, 'user-' + i), 'local:user-' + i);
        } catch (error) {
          assert.equal(error.status, 429);
        }
      assert.ok(auth.attempts.size <= 10000);
      await assert.rejects(login(request('fresh')), { status: 429 });
    },
  );
