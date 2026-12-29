import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

async function fixture(t, now = undefined) {
  const dataDir = tempDir('msp-commit-boundary-');
  const graph = { request: async () => ({}), list: async () => [], validateGroups: async () => {} };
  const f = createApplication({ dataDir, password: 'Isolated boundary fixture 2026', graph, now });
  t.after(() => {
    f.store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  f.store.put('tenant', {
    id: 'alpha',
    name: 'Alpha',
    directoryId: randomUUID(),
    secretEncrypted: 'fixture-only',
    settings: {},
  });
  const management = f.worker.mspManagement,
    set = management.saveSet({ name: 'Already enrolled', libraryIds: ['GoogleChrome'] }, 'admin');
  const initial = await management.preview(
    { appSetId: set.id, tenantIds: ['alpha'], stage: 'configure' },
    'admin',
  );
  const request = (p) => ({
    planId: p.id,
    revision: p.revision,
    operationKey: randomUUID(),
    targetIds: p.targets.map((t) => t.id),
  });
  await management.commit(request(initial), 'admin');
  const plan = await management.preview(
    { appSetId: set.id, tenantIds: ['alpha'], stage: 'build' },
    'admin',
  );
  return { ...f, management, plan, request };
}

test('a campaign cannot replace the subscription of a profile with an open deployment', async (t) => {
  const f = await fixture(t, () => Date.parse('2026-10-25T10:00:00Z'));
  const plan = await f.management.preview({ ...f.plan.input, automation: 'build' }, 'admin');
  const target = plan.targets[0];
  const flow = f.store.put('deploymentFlow', {
    id: 'existing-flow',
    tenantId: target.tenantId,
    recipeId: target.recipeId,
    status: 'active',
  });
  const subscriptionId = `${target.tenantId}:${target.recipeId}`;
  const before = f.store.get('subscription', subscriptionId, target.tenantId);
  const campaigns = f.store.all('campaign').length;
  await assert.rejects(f.management.commit(f.request(plan), 'admin'), {
    status: 409,
    code: 'DEPLOYMENT_IN_PROGRESS',
  });
  assert.deepEqual(f.store.get('subscription', subscriptionId, target.tenantId), before);
  assert.deepEqual(f.store.get('deploymentFlow', flow.id, target.tenantId), flow);
  assert.equal(f.store.all('campaign').length, campaigns);
});

test('competing commits cannot create two active targets for an unchanged enrolled profile', async (t) => {
  const f = await fixture(t),
    requests = [f.request(f.plan), f.request(f.plan)];
  const results = await Promise.allSettled(
    requests.map((input) => f.management.commit(input, 'admin')),
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(
    results.find((r) => r.status === 'rejected').reason.message,
    /existing campaign target/,
  );
  assert.equal(
    f.store.all('campaignTarget', 'alpha').filter((t) => t.status === 'pending').length,
    1,
  );
  const winner = results.findIndex((r) => r.status === 'fulfilled');
  assert.equal((await f.management.commit(requests[winner], 'admin')).id, results[winner].value.id);
});

test('a preview expiring during asynchronous mapping validation cannot create a campaign', async (t) => {
  const f = await fixture(t),
    originalNow = Date.now,
    expiry = Date.parse(f.plan.expiresAt),
    before = f.store.all('campaign').length;
  t.after(() => {
    Date.now = originalNow;
  });
  f.management.validateMappings = async () => {
    Date.now = () => expiry + 1;
  };
  await assert.rejects(
    f.management.commit(f.request(f.plan), 'admin'),
    /expired during validation/,
  );
  assert.equal(f.store.all('campaign').length, before);
  assert.equal(
    f.store.all('campaignTarget', 'alpha').filter((t) => t.status === 'pending').length,
    0,
  );
});

test('a lifecycle lock acquired while a later target validates prevents every local mutation', async (t) => {
  const f = await fixture(t),
    set = f.management.saveSet({ name: 'Two customers', libraryIds: ['GoogleChrome'] }, 'admin');
  f.store.put('tenant', {
    ...f.store.get('tenant', 'alpha'),
    id: 'bravo',
    name: 'Bravo',
    directoryId: randomUUID(),
  });
  const plan = await f.management.preview(
    { appSetId: set.id, tenantIds: ['alpha', 'bravo'], stage: 'build' },
    'admin',
  );
  let blocked = false;
  f.management.validateMappings = async (tenant) => {
    if (tenant.id === 'bravo') blocked = true;
  };
  f.worker.deployment.assertLifecycleAvailable = (tenantId) => {
    if (tenantId === 'alpha' && blocked)
      throw Error('A lifecycle operation began during validation');
  };
  const before = f.store.all('campaign').length;
  await assert.rejects(f.management.commit(f.request(plan), 'admin'), /lifecycle operation began/);
  assert.equal(f.store.all('campaign').length, before);
  assert.equal(f.store.all('recipe', 'bravo').length, 0);
});
