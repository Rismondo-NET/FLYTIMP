import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import {
  PermissionCheck,
  evaluatePermissions,
  tokenRoles,
  featureUsage,
} from '../server/permissions.js';
import { tempDir } from './temp.js';

const now = () => Date.parse('2026-10-01T12:00:00Z');
const token = (claims) =>
  ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'signature'].join('.');
function fixture(roles, { directoryId = randomUUID() } = {}) {
  const store = new Store(join(tempDir('factory-permissions-'), 'db.sqlite'));
  const tenant = store.put('tenant', {
    id: 'customer',
    name: 'Customer',
    directoryId,
    clientId: randomUUID(),
    connectionStatus: 'connected',
  });
  const calls = { deleted: 0, issued: 0 };
  const graph = {
    tokens: { delete: () => calls.deleted++ },
    accessToken: async () => {
      calls.issued++;
      if (roles instanceof Error) throw roles;
      return token({
        roles,
        tid: directoryId,
        appid: tenant.clientId,
        exp: Math.floor(now() / 1000) + 3600,
      });
    },
  };
  return { store, tenant, graph, calls, check: new PermissionCheck(store, graph, { now }) };
}

test('token roles are read without trusting malformed tokens', () => {
  assert.deepEqual(tokenRoles(token({ roles: ['b', 'a', 5], tid: 't' })).roles, ['a', 'b']);
  assert.throws(() => tokenRoles('not-a-token'), /unexpected format/);
  assert.throws(() => tokenRoles('a.%%%.c'), /unexpected format/);
});

test('required permissions are missing when absent; optional ones only when their feature is in use', () => {
  const none = evaluatePermissions([], {});
  assert.equal(
    none.find((r) => r.permission === 'DeviceManagementApps.ReadWrite.All').status,
    'missing',
  );
  assert.equal(none.find((r) => r.permission === 'Mail.Send').status, 'optional');
  assert.equal(
    evaluatePermissions([], { email: true }).find((r) => r.permission === 'Mail.Send').status,
    'missing',
  );
  const broader = evaluatePermissions(
    ['Directory.Read.All', 'DeviceManagementManagedDevices.ReadWrite.All'],
    { inventory: true },
  );
  assert.equal(
    broader.find((r) => r.permission === 'Group.Read.All').grantedAs,
    'Directory.Read.All',
  );
  assert.equal(
    broader.find((r) => r.permission === 'DeviceManagementManagedDevices.Read.All').status,
    'granted',
  );
});

test('a check reads a fresh token, records granted roles per directory and never writes to the tenant', async () => {
  const f = fixture(['DeviceManagementApps.ReadWrite.All', 'Group.Read.All']);
  try {
    assert.equal(f.check.view('customer').results[0].status, 'unknown');
    f.store.put('softwareDiscoveryConfig', {
      id: 'customer',
      tenantId: 'customer',
      enabled: true,
      intervalHours: 24,
    });
    const view = await f.check.check(f.tenant, { actor: 'operator' });
    assert.equal(f.calls.deleted, 1);
    assert.equal(f.calls.issued, 1);
    assert.equal(
      view.results.find((r) => r.permission === 'DeviceManagementManagedDevices.Read.All').status,
      'missing',
    );
    assert.equal(
      view.results.filter((r) => r.required).every((r) => r.status === 'granted'),
      true,
    );
    assert.match(
      view.consentUrl,
      /^https:\/\/login\.microsoftonline\.com\/.+\/adminconsent\?client_id=/,
    );
    assert.ok(
      f.store
        .events('customer')
        .some(
          (e) =>
            e.action === 'permissions.checked' &&
            e.detail.missing.includes('DeviceManagementManagedDevices.Read.All'),
        ),
    );
    // A reconnected directory does not show the previous directory's results.
    f.store.put('tenant', { ...f.tenant, directoryId: randomUUID() });
    assert.equal(f.check.view('customer').checkedAt, null);
  } finally {
    f.store.close();
  }
});

test('failed checks keep the last known roles, and a token for another directory is rejected', async () => {
  const f = fixture(['DeviceManagementApps.ReadWrite.All']);
  try {
    await f.check.check(f.tenant);
    f.graph.accessToken = async () => {
      throw Error('Tenant authentication failed: invalid_client');
    };
    const failed = await f.check.check(f.tenant);
    assert.match(failed.error, /invalid_client/);
    assert.equal(
      failed.results.find((r) => r.permission === 'DeviceManagementApps.ReadWrite.All').status,
      'granted',
    );
    f.graph.accessToken = async () => token({ roles: ['Group.Read.All'], tid: randomUUID() });
    const other = await f.check.check(f.tenant);
    assert.match(other.error, /different directory/);
    assert.equal(other.results.find((r) => r.permission === 'Group.Read.All').status, 'missing');
  } finally {
    f.store.close();
  }
});

test('feature usage follows saved configuration', () => {
  const f = fixture([]);
  try {
    assert.equal(featureUsage(f.store, 'customer').remediations, true);
    f.store.put('updateHealthDefaults', {
      id: 'platform',
      revision: 1,
      remediation: {
        mode: 'off',
        scope: 'targeted',
        groupIds: [],
        schedule: { kind: 'daily', interval: 1 },
      },
    });
    assert.deepEqual(Object.values(featureUsage(f.store, 'customer')).filter(Boolean), []);
    f.store.put('healthPolicy', {
      id: 'customer',
      tenantId: 'customer',
      directoryId: f.tenant.directoryId,
      policy: { enabled: true },
    });
    f.store.put('intuneConfiguration', {
      id: 'binding',
      tenantId: 'customer',
      recipeId: 'r',
      espProfileIds: ['esp'],
      scopeTagIds: [],
    });
    f.store.put('subscription', {
      id: 'customer:r',
      tenantId: 'customer',
      recipeId: 'r',
      directAssignment: { filter: { id: randomUUID(), mode: 'include' } },
    });
    const usage = featureUsage(f.store, 'customer', {
      notifications: { config: () => ({ destinations: [{ type: 'email', enabled: true }] }) },
    });
    assert.deepEqual(
      [usage.healthGates, usage.inventory, usage.esp, usage.scopeTags, usage.filters, usage.email],
      [true, true, true, false, true, true],
    );
    // Email through the mail server of the installation needs no permission of the customer.
    const smtp = featureUsage(f.store, 'customer', {
      notifications: { config: () => ({ destinations: [{ type: 'smtp', enabled: true }] }) },
    });
    assert.equal(smtp.email, false);
  } finally {
    f.store.close();
  }
});

test('customer and application Intune retention require the enrollment reference permission', () => {
  const f = fixture([]);
  try {
    for (const kind of ['customerIntuneRetention', 'intuneRetention']) {
      const row = {
        id: kind === 'customerIntuneRetention' ? 'customer' : 'customer:r',
        tenantId: 'customer',
        recipeId: 'r',
        enabled: true,
      };
      f.store.put(kind, row);
      assert.equal(featureUsage(f.store, 'customer').retention, true);
      assert.equal(featureUsage(f.store, 'other').retention, false);
      assert.equal(
        evaluatePermissions([], featureUsage(f.store, 'customer')).find(
          (r) => r.permission === 'DeviceManagementServiceConfig.Read.All',
        ).status,
        'missing',
      );
      f.store.put(kind, { ...row, enabled: false });
      assert.equal(featureUsage(f.store, 'customer').retention, false);
    }
  } finally {
    f.store.close();
  }
});

test('update stages that still read devices use the permissions for it, and nothing else does', () => {
  const f = fixture([]);
  try {
    const group = () => ({
        name: 'Stage',
        target: 'groups',
        intent: 'required',
        groupIds: [randomUUID()],
        delayHours: 0,
        requireApproval: false,
        deadlineDays: 0,
      }),
      rings = [group(), group(), group()],
      reads = ['Device.Read.All', 'DeviceManagementManagedDevices.Read.All'],
      used = () =>
        evaluatePermissions([], featureUsage(f.store, 'customer'))
          .filter((row) => reads.includes(row.permission) && row.inUse)
          .map((row) => row.featureLabel),
      both = Array(2).fill('Check between update stages'),
      rollout = (change) =>
        f.store.put('rollout', {
          id: 'roll',
          tenantId: 'customer',
          status: 'active',
          stageCheck: true,
          healthDirectoryId: f.store.get('tenant', 'customer')?.directoryId,
          rings,
          ...change,
        }),
      policy = (change) =>
        f.store.put('subscription', {
          id: 'customer:r',
          tenantId: 'customer',
          recipeId: 'r',
          enabled: true,
          autoPublish: true,
          assignmentMode: 'rings',
          rings,
          ...change,
        }),
      begun = { status: 'assigned', members: ['d0'] },
      filter = { filter: { id: randomUUID(), mode: 'include' } },
      [first, second, last] = rings;
    assert.deepEqual(used(), []);
    for (const [change, expected] of [
      [{}, both],
      [{ status: 'paused' }, both],
      [{ rings: [{ ...first, ...begun }, second, last] }, both],
      [{ rings: [{ ...first, ...begun }, { ...second, ...begun }, last] }, []],
      [{ rings: [last] }, []],
      [{ rings: [{ ...first, ...filter }, last] }, []],
      // The check ends with the filtered stage, so the one after it is never read.
      [{ rings: [{ ...first, ...filter }, second, last] }, []],
      [{ rings: [{ ...first, ...begun }, { ...second, ...filter }, group(), last] }, []],
      [{ healthDirectoryId: 'previous' }, []],
      [{ stageCheck: undefined }, []],
      [{ status: 'completed' }, []],
      [{ status: 'cancelled' }, []],
    ]) {
      rollout(change);
      assert.deepEqual(used(), expected, JSON.stringify(change));
    }
    for (const [change, expected] of [
      [{}, both],
      [{ rings: [last] }, []],
      [{ rings: [{ ...first, ...filter }, second, last] }, []],
      [{ enabled: false }, []],
      [{ autoPublish: false }, []],
      [{ assignmentMode: 'inherit' }, []],
      [{ rings: undefined }, []],
    ]) {
      policy(change);
      assert.deepEqual(used(), expected, JSON.stringify(change));
    }
    f.store.put('ringTemplate', { id: 'customer', tenantId: 'customer', rings });
    assert.deepEqual(used(), both, 'the stages of the customer template');
    // A saved health policy replaces the check for new updates. One of another directory does not.
    const saved = (directoryId) =>
      f.store.put('healthPolicy', {
        id: 'customer',
        tenantId: 'customer',
        directoryId,
        policy: { enabled: false },
      });
    saved(f.tenant.directoryId);
    assert.deepEqual(used(), []);
    saved('other');
    assert.deepEqual(used(), both);
  } finally {
    f.store.close();
  }
});
