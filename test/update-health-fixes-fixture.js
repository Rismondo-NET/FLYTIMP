import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { UpdateHealth } from '../server/update-health.js';
import { UpdateHealthFixes } from '../server/update-health-fixes.js';
import { tempDir } from './temp.js';

/** @param {import('node:test').TestContext} t */
export function fixFixture(t, workflow = 'approve-first') {
  let clock = Date.parse('2026-10-01T12:00:00Z');
  const now = () => clock;
  const store = new Store(join(tempDir('update-health-fixes-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer-a',
    directoryId: 'directory-a',
    connectionStatus: 'connected',
  });
  const recipe = store.put('recipe', {
    id: 'recipe-a',
    tenantId: tenant.id,
    name: 'Example application',
  });
  const old = store.put('build', {
    id: 'build-old',
    tenantId: tenant.id,
    recipeId: recipe.id,
    buildKey: 'old-key',
    release: { version: '2.0' },
  });
  const latest = store.put('build', {
    id: 'build-latest',
    tenantId: tenant.id,
    recipeId: recipe.id,
    buildKey: 'latest-key',
    release: { version: '2.0' },
  });
  const publication = store.put('publication', {
    id: 'publication-a',
    tenantId: tenant.id,
    recipeId: recipe.id,
    appId: 'app-a',
    buildId: old.id,
    version: '2.0',
  });
  const issue = store.put('updateHealthIssue', {
    id: 'opaque_issue~a',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: recipe.id,
    appId: publication.appId,
    publicationId: publication.id,
    application: recipe.name,
    status: 'open',
    class: 'detection',
    version: publication.version,
    fingerprint: 'fingerprint-a',
    evidenceAt: new Date(clock - 3600000).toISOString(),
    evidenceStale: false,
    evidenceLabel: 'intune-reported',
    sampleDevices: [],
    deviceCount: 4,
    reportingDeviceCount: 10,
  });
  store.put('updateHealthPolicy', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    revision: 1,
    fixWorkflow: workflow,
  });
  store.put('subscription', {
    id: tenant.id + ':' + recipe.id,
    tenantId: tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    inheritFromPublicationId: publication.id,
  });
  const preview = {
    recipeId: recipe.id,
    version: '2.0',
    previousBuildId: latest.id,
    changed: [],
    revision: 'a'.repeat(64),
    hasBuild: true,
    current: false,
    requiresDiscovery: false,
  };
  const calls = [];
  let blocked = null;
  const revisions = {
    rebuildPreview: () => ({ ...preview }),
    guard: () => {
      if (blocked) throw Object.assign(Error(blocked), { status: 409 });
    },
    rebuild: (customer, recipeId, input, actor) => {
      calls.push({ method: 'rebuild', customer, recipeId, input, actor });
      return store.put('job', {
        id: randomUUID(),
        tenantId: customer.id,
        kind: 'build',
        payload: { recipeId },
        status: 'queued',
      });
    },
    preview: async () => ({ revision: 'b'.repeat(64) }),
    stopForReview: (_tenant, job, recovery) =>
      store.put('job', { ...job, status: 'cancelled', error: recovery.message }),
    queue: async (customer, buildId, input, actor) => {
      calls.push({ method: 'queue', customer, buildId, input, actor });
      const existing = store
        .all('job', customer.id)
        .find((j) => j.payload.replacement?.requestId === input.requestId);
      return (
        existing ||
        store.put('job', {
          id: randomUUID(),
          tenantId: customer.id,
          kind: 'publish',
          payload: {
            recipeId: recipe.id,
            buildId,
            replacement: {
              ...input,
              directoryId: customer.directoryId,
              reviewRevision: input.revision,
            },
          },
          status: 'queued',
        })
      );
    },
  };
  // Only the revision operations used by this engine are implemented by this fixture.
  const packageRevisions =
    /** @type {import('../server/package-revisions.js').PackageRevisions} */ (
      /** @type {unknown} */ (revisions)
    );
  const worker = /** @type {import('../server/worker.js').Worker} */ ({});
  const updateHealth = new UpdateHealth(store, {
    deviceReporting: /** @type {import('../server/device-reporting.js').DeviceReporting} */ ({
      detail: () => ({ devices: { rows: [] } }),
    }),
    now,
  });
  const service = new UpdateHealthFixes(store, { updateHealth, packageRevisions, worker, now });
  const expected = {
    expectedFingerprint: issue.fingerprint,
    expectedDirectoryId: tenant.directoryId,
  };
  return {
    store,
    tenant,
    recipe,
    old,
    latest,
    publication,
    issue,
    preview,
    revisions,
    calls,
    service,
    expected,
    now,
    advance: (ms) => {
      clock += ms;
    },
    block: (reason) => {
      blocked = reason;
    },
    context: () => service.context(tenant, issue, undefined),
    propose: () => service.propose(tenant, issue.id, 'operator', expected),
  };
}
