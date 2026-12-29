import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { HealthGates, healthPolicySchema } from '../server/health-gates.js';

function fixture(t, count = 2) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  let now = Date.now();
  const at = new Date(now).toISOString(),
    tenant = { id: 't', directoryId: 'd' },
    ring = {
      name: 'Ring',
      intent: 'required',
      target: 'allDevices',
      groupIds: [],
      excludeGroupIds: [],
      status: 'pending',
      requireApproval: false,
    };
  store.put('tenant', tenant);
  store.put('rollout', {
    id: 'r',
    tenantId: 't',
    appId: 'app',
    version: '2',
    status: 'active',
    rings: Array.from({ length: count }, () => ({ ...ring })),
  });
  const telemetry = (states) =>
    store.put('deploymentTelemetry', {
      id: JSON.stringify(['t', 'app']),
      tenantId: 't',
      directoryId: 'd',
      appStatus: 'available',
      collectedAt: at,
      devices: {
        complete: true,
        rows: states.map((state, i) => ({
          deviceId: 'd' + i,
          state,
          installedVersion: '2',
          reportedAt: at,
        })),
      },
    });
  let reads = 0,
    onRead = () => {};
  const graph = {
      list: async () => {
        onRead(++reads);
        return [
          { id: 'd0', operatingSystem: 'Windows' },
          { id: 'd1', operatingSystem: 'Windows' },
        ];
      },
    },
    health = new HealthGates(store, graph, { now: () => now });
  health.configure(
    tenant,
    {
      expectedDirectoryId: 'd',
      policy: healthPolicySchema.parse({
        enabled: true,
        minimumDevices: 2,
        coveragePercent: 100,
        successPercent: 100,
        observationHours: 0,
      }),
    },
    'admin',
  );
  const assign = (index) => {
    const row = store.get('rollout', 'r');
    row.rings[index] = { ...row.rings[index], status: 'assigned', assignedAt: at };
    store.put('rollout', row);
  };
  return {
    store,
    health,
    telemetry,
    assign,
    advance: (ms) => {
      now += ms;
    },
    inject: (fn) => {
      reads = 0;
      onRead = fn;
    },
  };
}

test('failed telemetry arriving while the next ring population freezes is never authorized', async (t) => {
  const f = fixture(t);
  await f.health.before('rollout', 'r', 0);
  f.assign(0);
  f.telemetry(['installed', 'installed']);
  f.inject((read) => {
    if (read === 2) f.telemetry(['failed', 'installed']);
  });
  assert.equal(await f.health.before('rollout', 'r', 1), false);
  assert.throws(
    () => f.health.beforeWrite('rollout', 'r', 1),
    /authorization expired|evidence changed/,
  );
  assert.equal(f.store.get('healthDecision', f.health.key('rollout', 'r', 1)).status, 'wait');
  f.inject(() => {});
  assert.equal(await f.health.before('rollout', 'r', 1), false);
  assert.equal(f.store.get('rollout', 'r').status, 'paused');
});

test('one exact telemetry snapshot covers all prior rings and failed reevaluation clears old permits', async (t) => {
  const f = fixture(t, 3);
  await f.health.before('rollout', 'r', 0);
  f.assign(0);
  f.telemetry(['installed', 'installed']);
  await f.health.before('rollout', 'r', 1);
  f.assign(1);
  assert.equal(await f.health.before('rollout', 'r', 2), true);
  assert.doesNotThrow(() => f.health.beforeWrite('rollout', 'r', 2));
  f.advance(300000);
  // Both prior populations are re-read after the five-minute verification cache expires. New evidence between them must not become
  // the final permit without a complete evaluation against that same evidence.
  f.inject((read) => {
    if (read === 2) f.telemetry(['failed', 'installed']);
  });
  assert.equal(await f.health.before('rollout', 'r', 2), false);
  assert.equal(f.health.authorizations.has(f.health.key('rollout', 'r', 2)), false);
  assert.throws(
    () => f.health.beforeWrite('rollout', 'r', 2),
    /authorization expired|evidence changed/,
  );
});
