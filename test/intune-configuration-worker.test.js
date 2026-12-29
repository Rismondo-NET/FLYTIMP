import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from '../server/index.js';
import { protectionReasons } from '../server/retention-recovery.js';
import { IntuneConfigurationGraph } from './intune-configuration-fixture.js';
import { seedVersionTransitions } from './version-transitions-fixture.js';
import { tempDir } from './temp.js';
import { captureUpdatePolicy } from '../server/write-gate.js';

for (const kind of ['publication', 'operation']) {
  test(`an operator assignment defers while ${kind} configuration owns the app`, async (t) => {
    const now = () => Date.UTC(2026, 11, 7, 21, 20);
    const c = createApplication({
      dataDir: tempDir('factory-pending-configuration-'),
      graph: new IntuneConfigurationGraph(),
      password: 'Configuration worker fixture password',
      now,
    });
    t.after(() => c.store.close());
    const f = seedVersionTransitions(c.store);
    const blocker = c.store.put('job', {
      tenantId: f.tenant.id,
      kind: kind === 'publication' ? 'publish' : 'retire',
      status: 'failed',
      payload: { recipeId: f.recipe.id },
      result: { publicationId: f.target.id },
    });
    if (kind === 'publication')
      c.store.put('publication', { ...f.target, configurationStatus: 'pending' });
    else
      c.store.put('intuneConfigurationOperation', {
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        recipeId: f.recipe.id,
        targetAppId: f.target.appId,
        owningJobId: blocker.id,
        origin: 'handover',
        status: 'partial',
        steps: [],
      });
    const job = c.worker.enqueue(
      'assign',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        publicationId: f.target.id,
      },
      'operator',
    );
    await c.worker.run(job);
    const waiting = c.store.get('job', job.id);
    assert.equal(waiting.status, 'queued', waiting.error);
    assert.equal(
      waiting.code,
      kind === 'publication'
        ? 'PUBLICATION_CONFIGURATION_PENDING'
        : 'CONFIGURATION_OPERATION_PENDING',
    );
    assert.equal(waiting.details.blockingJobId, blocker.id);
    assert.equal(Date.parse(waiting.notBefore), now() + 60_000);
  });
}

test('configuration retry uses the current policy after a change', async (t) => {
  const c = createApplication({
    dataDir: tempDir('factory-config-current-policy-'),
    graph: new IntuneConfigurationGraph(),
    password: 'Configuration worker fixture password',
    now: () => Date.UTC(2026, 10, 27),
  });
  t.after(() => c.store.close());
  const f = seedVersionTransitions(c.store);
  const sub = c.store.put('subscription', {
    id: `${f.tenant.id}:${f.recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'rings',
    rings: f.rings,
  });
  const publication = c.store.put('publication', {
    ...f.target,
    automatic: true,
    directoryId: f.tenant.directoryId,
    configurationStatus: 'failed',
    writePolicy: captureUpdatePolicy(sub),
  });
  c.store.put('subscription', { ...sub, assignmentMode: 'none' });
  const result = await c.worker.configurePublication(f.tenant, publication, { recipe: {} });
  assert.equal(result.configurationStatus, 'completed');
});

test('failed publication configuration blocks automatic rollouts and direct edits before a journal exists, while explicit retry remains possible', async () => {
  const c = createApplication({
      dataDir: tempDir('factory-config-worker-'),
      graph: new IntuneConfigurationGraph(),
      password: 'Configuration worker fixture password',
    }),
    f = seedVersionTransitions(c.store);
  try {
    c.worker.catalogue = null;
    c.worker.groupDirectory = null;
    c.store.put('publication', {
      ...f.target,
      automatic: true,
      configurationStatus: 'failed',
      assignmentMode: 'rings',
    });
    c.store.put('subscription', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      enabled: true,
      autoPublish: true,
      assignmentMode: 'rings',
      rings: f.rings.map((r) => ({ ...r, intent: 'required' })),
      lastCheckedAt: new Date().toISOString(),
    });
    assert.equal(c.store.all('intuneConfigurationOperation').length, 0);
    assert.throws(
      () => c.worker.deployment.assertLifecycleAvailable(f.tenant.id, f.target.appId, f.recipe.id),
      /publication configuration/,
    );
    assert.throws(
      () => c.worker.deployment.assertLifecycleAvailable(f.tenant.id, undefined, f.recipe.id),
      /publication configuration/,
    );
    assert.doesNotThrow(() =>
      c.worker.deployment.assertLifecycleAvailable(f.tenant.id, 'unrelated', 'unrelated'),
    );
    assert.doesNotThrow(() =>
      c.worker.deployment.assertLifecycleAvailable(f.tenant.id, 'later-app', f.recipe.id),
    );
    assert.doesNotThrow(() =>
      c.worker.deployment.assertLifecycleAvailable(f.tenant.id, undefined, f.recipe.id, undefined, {
        queueDeployment: true,
      }),
    );
    await assert.rejects(
      () => c.transitions.preview(f.tenant, f.input),
      /publication configuration/,
    );
    c.worker.schedule();
    assert.equal(c.store.all('rollout').length, 0);
    const publication = c.store.get('publication', f.target.id);
    await c.worker.configurePublication(f.tenant, publication, { recipe: {} });
    assert.equal(c.store.get('publication', publication.id).configurationStatus, 'completed');
    assert.doesNotThrow(() =>
      c.worker.deployment.assertLifecycleAvailable(
        f.tenant.id,
        publication.appId,
        publication.recipeId,
      ),
    );
    c.worker.schedule();
    assert.equal(c.store.all('rollout').length, 1);
  } finally {
    c.store.close();
  }
});
test('concurrent configuration retry cannot change a running publication state', async () => {
  const c = createApplication({
      dataDir: tempDir('factory-config-concurrent-'),
      graph: new IntuneConfigurationGraph(),
      password: 'Configuration worker fixture password',
    }),
    f = seedVersionTransitions(c.store);
  let release;
  try {
    c.worker.assignmentControls = {
      applyPublication: () =>
        new Promise((r) => {
          release = r;
        }),
    };
    const pending = c.worker.configurePublication(f.tenant, f.target, { recipe: {} });
    assert.equal(c.store.get('publication', f.target.id).configurationStatus, 'pending');
    await assert.rejects(
      () => c.worker.configurePublication(f.tenant, f.target, { recipe: {} }),
      /already running/,
    );
    assert.equal(c.store.get('publication', f.target.id).configurationStatus, 'pending');
    release();
    await pending;
    assert.equal(c.store.get('publication', f.target.id).configurationStatus, 'completed');
  } finally {
    release?.();
    c.store.close();
  }
});
test('a busy Intune configuration lock defers publication configuration without spending a retry', async (t) => {
  const now = () => Date.parse('2026-11-27T12:00:00Z');
  const c = createApplication({
    dataDir: tempDir('factory-config-deferred-'),
    graph: new IntuneConfigurationGraph(),
    password: 'Configuration worker fixture password',
    now,
  });
  t.after(() => c.store.close());
  const f = seedVersionTransitions(c.store);
  c.worker.assignmentControls = {
    applyPublication: async () => {
      throw Object.assign(Error('The Intune configuration lock is busy'), {
        status: 409,
        code: 'INTUNE_CONFIGURATION_BUSY',
      });
    },
  };
  await assert.rejects(() => c.worker.configurePublication(f.tenant, f.target, { recipe: {} }), {
    code: 'INTUNE_CONFIGURATION_BUSY',
  });
  const publication = c.store.get('publication', f.target.id);
  assert.equal(publication.configurationStatus, 'pending');
  assert.deepEqual(publication.configurationRetry, {
    attempts: 0,
    notBefore: '2026-11-27T12:01:00.000Z',
  });
});
test('the application configuration lock leaves publication configuration pending for retry', async (t) => {
  const now = () => Date.parse('2026-11-27T12:00:00Z');
  const c = createApplication({
    dataDir: tempDir('factory-config-app-lock-'),
    graph: new IntuneConfigurationGraph(),
    password: 'Configuration worker fixture password',
    now,
  });
  t.after(() => c.store.close());
  const f = seedVersionTransitions(c.store);
  const key = f.tenant.id + ':' + f.target.appId;
  c.worker.deployment.locks.add(key);
  await assert.rejects(
    () => c.worker.configurePublication(f.tenant, f.target, { recipe: { installerPolicy: {} } }),
    { code: 'DELIVERY_DEFERRED' },
  );
  const publication = c.store.get('publication', f.target.id);
  assert.equal(publication.configurationStatus, 'pending');
  assert.equal(publication.configurationRetry.attempts, 0);
  assert.equal(c.worker.deployment.locks.has(key), true);
});
test('cancelled configuration journals release retention protection without changing applied state', () => {
  const c = createApplication({
      dataDir: tempDir('factory-config-retention-'),
      graph: new IntuneConfigurationGraph(),
      password: 'Configuration worker fixture password',
    }),
    f = seedVersionTransitions(c.store);
  try {
    const op = c.store.put('intuneConfigurationOperation', {
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      recipeId: f.recipe.id,
      targetAppId: f.target.appId,
      status: 'partial',
      steps: [],
    });
    assert.ok(
      protectionReasons(c.store, f.tenant.id, {
        recipeId: f.recipe.id,
        appId: f.target.appId,
      }).includes('Unresolved Intune configuration operation'),
    );
    c.store.put('intuneConfigurationOperation', { ...op, status: 'cancelled' });
    assert.ok(
      !protectionReasons(c.store, f.tenant.id, {
        recipeId: f.recipe.id,
        appId: f.target.appId,
      }).includes('Unresolved Intune configuration operation'),
    );
  } finally {
    c.store.close();
  }
});
