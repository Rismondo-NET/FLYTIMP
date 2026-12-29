import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Attention } from '../server/attention.js';
import { StatusAutomation } from '../server/status-automation.js';
import { ASSIGNMENT_SETTLE_MS } from '../server/inventory-settle.js';
import { tempDir } from './temp.js';

const H = 3600000,
  M = 60000,
  START = Date.parse('2026-11-16T12:00:00Z');

// One customer with an application deployed as installation and update-only apps. The stored Intune
// snapshot still shows the previous update-only app assigned and the new one unassigned.
function fixture(t) {
  let now = START;
  const clock = () => now;
  const store = new Store(join(tempDir('inventory-settle-'), 'db.sqlite'), { now: clock });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'a',
    name: 'Test customer',
    directoryId: randomUUID(),
    connectionStatus: 'connected',
  });
  for (const id of ['app', 'other'])
    store.put('recipe', {
      id,
      tenantId: 'a',
      name: 'Fixture',
      publisher: 'Vendor',
      ...(id === 'app' ? {} : { profileName: id, isDefaultProfile: false }),
    });
  const at = (hours) => new Date(START - hours * H).toISOString();
  const pub = (id, version, updatesOnly, hours) =>
    store.put('publication', {
      id,
      tenantId: 'a',
      recipeId: 'app',
      appId: 'app-' + id,
      version,
      updatesOnly,
      createdAt: at(hours),
    });
  pub('old-update', '1.0', true, 100);
  pub('new-update', '2.0', true, 3);
  pub('install', '2.0', false, 2);
  const inventory = (checkedAt) =>
    store.put('inventory', {
      id: 'a',
      tenantId: 'a',
      directoryId: tenant.directoryId,
      checkedAt: new Date(checkedAt).toISOString(),
      apps: [
        { id: 'app-old-update', assigned: true },
        { id: 'app-new-update', assigned: false },
        { id: 'app-install', assigned: true },
      ],
      catalogApps: [],
    });
  const job = (kind, finishedAt, fields = {}) =>
    store.put('job', {
      id: randomUUID(),
      tenantId: 'a',
      kind,
      status: 'succeeded',
      payload: { recipeId: 'app' },
      finishedAt: new Date(finishedAt).toISOString(),
      ...fields,
    });
  const policy = (mode) =>
    store.put('subscription', {
      id: 'a:app',
      tenantId: 'a',
      recipeId: 'app',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: mode,
      ...(mode === 'inherit'
        ? {
            inheritanceSources: { install: 'install', update: 'new-update' },
            inheritanceBehavior: 'preserve',
            inheritancePolicyId: 'p',
          }
        : {}),
    });
  const attention = new Attention(store, { now: clock });
  return {
    store,
    tenant,
    attention,
    inventory,
    job,
    policy,
    clock,
    set: (value) => {
      now = value;
    },
    items: (kind) => attention.forTenant('a').filter((i) => i.kind === kind),
  };
}

test('the settle window is one shared 30-minute constant', () => {
  assert.equal(ASSIGNMENT_SETTLE_MS, 30 * M);
});

for (const [mode, kind] of [
  ['none', 'unassigned'],
  ['inherit', 'source-unassigned'],
])
  test(`${kind} is not raised from a snapshot an assignment change may not show yet`, (t) => {
    const f = fixture(t);
    f.policy(mode);
    const checked = START - 5 * M;
    f.inventory(checked);
    assert.equal(f.items(kind).length, 1, 'control: the snapshot shows the dead end');
    for (const jobKind of ['assign', 'retire']) {
      // Finished after the snapshot, or shortly before it: the list may still show the old state.
      for (const finished of [checked + M, checked - 20 * M]) {
        const job = f.job(jobKind, finished);
        assert.equal(f.items(kind).length, 0, `${jobKind} finished at ${finished - checked}`);
        f.store.remove('job', job.id);
      }
      // Finished well before the snapshot: Intune had time to show it, so the snapshot is trusted.
      const settled = f.job(jobKind, checked - ASSIGNMENT_SETTLE_MS - M);
      assert.equal(f.items(kind).length, 1, `${jobKind} that settled before the snapshot`);
      f.store.remove('job', settled.id);
    }
    // Only succeeded assignment changes of this application count.
    for (const fields of [
      { payload: { recipeId: 'other' } },
      { status: 'failed' },
      { kind: 'handover' },
      { kind: 'publish' },
    ]) {
      const job = f.job(fields.kind || 'assign', checked + M, fields);
      assert.equal(f.items(kind).length, 1, JSON.stringify(fields));
      f.store.remove('job', job.id);
    }
  });

function automation(f) {
  const syncs = [];
  const service = new StatusAutomation(f.store, {
    now: f.clock,
    reconcileMs: 0,
    retryMs: 30 * M,
    inventory: {
      // A successful sync stores a fresh snapshot, as Inventory.sync does.
      sync: async () => {
        syncs.push(f.clock());
        f.inventory(f.clock());
      },
    },
  });
  return { service, syncs };
}

test('a pending publication refreshes after a minute and stops when the app is visible', async (t) => {
  const f = fixture(t),
    { service, syncs } = automation(f);
  f.policy('none');
  const snapshot = f.inventory(START);
  f.store.put('inventory', { ...snapshot, pending: [{ appId: 'app-new-update' }] });
  service.attempts.set('inventory:a', START);
  await service.tick();
  assert.deepEqual(syncs, []);
  f.set(START + M);
  await service.tick();
  assert.deepEqual(syncs, [START + M]);
  f.set(START + 2 * M);
  await service.tick();
  assert.deepEqual(syncs, [START + M]);
});

test('the inventory refreshes once after an assignment change settled, not before and not again', async (t) => {
  const f = fixture(t),
    { service, syncs } = automation(f);
  f.policy('inherit');
  f.inventory(START - 10 * M);
  // The last retire job finished just before the snapshot was read.
  const finished = START - 10 * M - 20 * 1000;
  f.job('retire', finished);
  await service.tick();
  assert.deepEqual(syncs, [], 'nothing is due before the change settled');
  assert.equal(f.items('source-unassigned').length, 0, 'the unsettled snapshot raises nothing');
  f.set(finished + ASSIGNMENT_SETTLE_MS - M);
  await service.tick();
  assert.deepEqual(syncs, [], 'still inside the settle window');
  f.set(finished + ASSIGNMENT_SETTLE_MS);
  await service.tick();
  assert.deepEqual(syncs, [finished + ASSIGNMENT_SETTLE_MS], 'one refresh once settled');
  // The fresh snapshot still shows the source unassigned, so the item appears now.
  assert.equal(f.items('source-unassigned').length, 1);
  for (const step of [M, 31 * M, 2 * H]) {
    f.set(f.clock() + step);
    await service.tick();
  }
  assert.equal(syncs.length, 1, 'the newer snapshot ends the condition: no repeated syncs');
});

test('a settled refresh respects the retry throttle and covers changes to any application', async (t) => {
  const f = fixture(t),
    { service, syncs } = automation(f);
  f.policy('none');
  f.inventory(START - 40 * M);
  // An attempt for this customer was made a moment ago (for example a failed sync).
  service.attempts.set('inventory:a', START - 5 * M);
  f.job('assign', START - 35 * M, { payload: { recipeId: 'other' } });
  await service.tick();
  assert.deepEqual(syncs, [], 'the retry throttle still applies');
  f.set(START + 25 * M);
  await service.tick();
  assert.deepEqual(syncs, [START + 25 * M]);
  f.set(START + 2 * H);
  await service.tick();
  assert.equal(syncs.length, 1);
});

test('the settled-refresh condition is read at most once a minute and still fires its one refresh', async (t) => {
  const f = fixture(t),
    { service, syncs } = automation(f);
  f.policy('inherit');
  const reads = [];
  const overviews = f.store.overviews.bind(f.store);
  f.store.overviews = (kind, tenant) => {
    if (kind === 'job') reads.push(f.clock());
    return overviews(kind, tenant);
  };
  f.inventory(START - 10 * M);
  const finished = START - 10 * M - 20 * 1000;
  f.job('retire', finished);
  // Thirty seconds before the change settles: evaluated once, nothing due yet.
  f.set(finished + ASSIGNMENT_SETTLE_MS - 30 * 1000);
  await service.tick();
  assert.equal(reads.length, 1);
  assert.deepEqual(syncs, []);
  // Settled, but inside the minute: the job list is not read again and nothing syncs.
  f.set(finished + ASSIGNMENT_SETTLE_MS);
  for (let i = 0; i < 3; i++) await service.tick();
  assert.equal(reads.length, 1, 'no second read inside the minute');
  assert.deepEqual(syncs, []);
  // A minute after the last read: evaluated again, and the one refresh happens.
  f.set(finished + ASSIGNMENT_SETTLE_MS + 30 * 1000);
  await service.tick();
  assert.equal(reads.length, 2);
  assert.deepEqual(syncs, [finished + ASSIGNMENT_SETTLE_MS + 30 * 1000]);
  for (const step of [10 * 1000, 61 * 1000, 31 * M]) {
    f.set(f.clock() + step);
    await service.tick();
  }
  assert.equal(syncs.length, 1, 'no repeated syncs');
});
