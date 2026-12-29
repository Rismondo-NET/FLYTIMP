import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { profileFixture } from './profile-fixture.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { ContentRefresh } from '../server/content-refresh.js';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';
import { tempDir } from './temp.js';

const at = Date.parse('2026-10-23T12:00:00Z');
const checkedAt = '2026-10-23T12:00:00Z';
const evidence = {
  declared: '1.142.0',
  embedded: { FileVersion: '1.141.2', ProductVersion: '1.141.2' },
  fileName: 'setup-1.141.2.exe',
  verdict: 'mismatch',
  checkedAt,
};
const message =
  'The source lists version 1.142.0, but its installer reports 1.141.2 (file name setup-1.141.2.exe). FLYTIMP did not publish it. This clears when the source lists a matching installer.';
const mismatch = { code: 'INSTALLER_VERSION_MISMATCH', message, status: 409 };
const pin = (t) => t.mock.timers.enable({ apis: ['Date'], now: at });
const markMismatch = (f) =>
  f.store.put('build', {
    ...f.store.get('build', f.build.id),
    installerVersionEvidence: structuredClone(evidence),
  });
const assertHttpMismatch = (response) => {
  assert.equal(response.status, 409, JSON.stringify(response.data));
  assert.equal(response.data.code, mismatch.code);
  assert.equal(response.data.error, message);
};

async function revisions(t) {
  pin(t);
  const f = await packageRevisionFixture({ now: () => Date.now() });
  t.after(() => f.store.close());
  return f;
}

test('manual publishing, rollout actions and retries reject persisted mismatches before Graph access', async (t) => {
  pin(t);
  const f = await profileFixture(tempDir('factory-installer-publish-'));
  t.after(f.close);
  const tenant = f.store.put('tenant', {
    ...f.store.get('tenant', 'local'),
    id: 'customer-a',
    name: 'Customer A',
    directoryId: randomUUID(),
  });
  const other = f.store.put('tenant', {
    ...tenant,
    id: 'customer-b',
    name: 'Customer B',
    directoryId: randomUUID(),
  });
  const recipe = f.store.put('recipe', {
    ...f.store.all('recipe', 'local')[0],
    id: randomUUID(),
    tenantId: tenant.id,
    installContext: 'system',
  });
  const build = f.store.put('build', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    recipe,
    release: { version: '1.142.0', type: 'exe', architecture: 'x64' },
    installerVersionEvidence: structuredClone(evidence),
    createdAt: checkedAt,
  });
  const app = f.graph.add(tenant.id, randomUUID(), recipe.name);
  const publication = f.store.put('publication', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    buildId: build.id,
    appId: app.id,
    version: build.release.version,
    updatesOnly: false,
    configurationStatus: 'completed',
  });
  const ring = {
    name: 'Pilot',
    groupIds: [randomUUID()],
    excludeGroupIds: [],
    target: 'groups',
    delayHours: 0,
    requireApproval: true,
    intent: 'required',
    deadlineDays: 0,
    status: 'pending',
  };
  const rollout = f.store.put('rollout', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    publicationId: publication.id,
    appId: app.id,
    version: build.release.version,
    status: 'paused',
    rings: [ring],
  });
  const failed = f.store.put('job', {
    tenantId: tenant.id,
    kind: 'publish',
    status: 'failed',
    uploadAttempted: false,
    code: mismatch.code,
    error: message,
    createdAt: checkedAt,
    finishedAt: checkedAt,
    payload: { recipeId: recipe.id, buildId: build.id, automatic: true, updatesOnly: false },
  });
  f.store.put('subscription', {
    id: `${tenant.id}:${recipe.id}`,
    tenantId: tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    updatesOnly: false,
  });
  let graphReads = 0;
  const request = f.graph.request.bind(f.graph);
  f.graph.request = (...args) => {
    graphReads++;
    return request(...args);
  };
  const validateGroups = f.graph.validateGroups.bind(f.graph);
  f.graph.validateGroups = (...args) => {
    graphReads++;
    return validateGroups(...args);
  };
  const base = `/tenants/${tenant.id}`;
  const beforeJobs = f.store.all('job').length;
  const beforeRollout = f.store.get('rollout', rollout.id);
  assertHttpMismatch(
    await f.api(`${base}/builds/${build.id}/publish`, 'POST', { updatesOnly: false }),
  );
  assertHttpMismatch(
    await f.api(`${base}/publications/${publication.id}/rollouts`, 'POST', { rings: [ring] }),
  );
  for (const action of ['resume', 'approve'])
    assertHttpMismatch(
      await f.api(`${base}/rollouts/${rollout.id}/${action}`, 'POST', { index: 0 }),
    );
  assert.deepEqual(f.store.get('rollout', rollout.id), beforeRollout);
  assertHttpMismatch(await f.api(`${base}/jobs/${failed.id}/retry`, 'POST', {}));
  assert.throws(() => f.worker.automaticPublishRetry(tenant, failed, 'operator'), mismatch);
  const bulk = await f.api(`${base}/applications/bulk`, 'POST', {
    action: 'retry',
    recipeIds: [recipe.id],
  });
  assert.equal(bulk.status, 200, JSON.stringify(bulk.data));
  assert.equal(bulk.data.changed, 0);
  assert.equal(bulk.data.failed, 1);
  assert.equal(bulk.data.results[0].error, message);
  assert.equal(f.store.all('job').length, beforeJobs);
  assert.equal(f.graph.writes.length, 0);
  assert.equal(graphReads, 0);
  assert.deepEqual(f.counts(), { buildCalls: 0, publishCalls: 0 });

  for (const path of [`/builds/${build.id}/publish`, `/publications/${publication.id}/rollouts`]) {
    const response = await f.api(`/tenants/${other.id}${path}`, 'POST', {
      updatesOnly: false,
      rings: [ring],
    });
    assert.equal(response.status, 404, JSON.stringify(response.data));
    assert.doesNotMatch(
      JSON.stringify(response.data),
      /1\.142\.0|1\.141\.2|INSTALLER_VERSION_MISMATCH/,
    );
  }
  assert.equal(graphReads, 0);
});

test('replacement preview and queue reject mismatch evidence without staging or modifying Intune', async (t) => {
  const f = await revisions(t);
  const preview = await f.service.preview(f.tenant, f.build.id, f.publication.id);
  markMismatch(f);
  await assert.rejects(f.service.preview(f.tenant, f.build.id, f.publication.id), mismatch);
  await assert.rejects(
    f.service.queue(
      f.tenant,
      f.build.id,
      {
        publicationId: f.publication.id,
        revision: preview.revision,
        requestId: randomUUID(),
      },
      'operator',
      'operator',
    ),
    mismatch,
  );
  assert.equal(f.store.all('job').length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.app.committedContentVersion, '1');
});

test('replacement execution rereads evidence added after review and queue', async (t) => {
  const f = await revisions(t);
  const job = await f.queue();
  markMismatch(f);
  await f.worker.run(job);
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, mismatch.code);
  assert.equal(failed.error, message);
  assert.equal(f.calls.length, 0);
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.app.committedContentVersion, '1');
  assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
  assert.throws(() => f.service.retry(f.tenant, job.id, 'operator'), mismatch);
});

test('replacement activation rereads evidence discovered while content is staging', async (t) => {
  const f = await revisions(t);
  const job = await f.queue();
  const runner = f.worker.runner;
  f.worker.runner = async (...args) => {
    const result = await runner(...args);
    if (args[1] === 'StageUpdate') markMismatch(f);
    return result;
  };
  await f.worker.run(job);
  const failed = f.store.get('job', job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, mismatch.code);
  assert.equal(failed.error, message);
  assert.equal(
    f.calls.length,
    1,
    'The reviewed payload was staged once before contradictory evidence arrived',
  );
  assert.equal(f.graph.writes.length, 0, 'The contradictory payload is never activated');
  assert.equal(f.app.committedContentVersion, '1');
  assert.equal(f.store.get('publication', f.publication.id).buildId, f.old.id);
});

test('replacement customer boundaries hide mismatched builds in another tenant', async (t) => {
  const f = await revisions(t);
  markMismatch(f);
  await assert.rejects(
    f.service.preview({ ...f.tenant, id: randomUUID() }, f.build.id, f.publication.id),
    { status: 404 },
  );
  assert.equal(f.calls.length, 0);
  assert.equal(f.graph.writes.length, 0);
});

async function refreshFixture(t) {
  const f = await revisions(t);
  const fingerprints = (old) => ({
    schema: 1,
    detection: old ? 'old' : 'current',
    requirement: 'same',
    requirementProperties: 'same',
    commands: 'same',
    updateCommands: 'same',
    payload: 'same',
    cosmetic: 'same',
  });
  const model = new ContentRefresh(f.store, f.worker, {
    now: () => Date.now(),
    measure: async (_root, input) => fingerprints(input.build.id === f.old.id),
  });
  const refresh = new ContentRefreshRevisions(f.store, f.worker, model, f.service);
  f.worker.contentRefreshRevisions = refresh;
  return { ...f, refresh };
}

test('content refresh review exposes the exact mismatch and refuses a previously approved decision', async (t) => {
  const f = await refreshFixture(t);
  const preview = await f.refresh.preview(f.tenant, f.build.id);
  assert.equal(preview.publications.length, 1);
  assert.ok(preview.publications[0].revision);
  markMismatch(f);
  const blocked = await f.refresh.preview(f.tenant, f.build.id);
  assert.equal(blocked.publications[0].error, message);
  assert.equal(blocked.publications[0].revision, null);
  await assert.rejects(
    f.refresh.queue(
      f.tenant,
      f.build.id,
      {
        fingerprint: preview.fingerprint,
        publicationIds: [f.publication.id],
        requestId: randomUUID(),
      },
      'operator',
    ),
    /publication or its assignments changed/i,
  );
  await assert.rejects(
    f.refresh.queue(
      f.tenant,
      f.build.id,
      {
        fingerprint: blocked.fingerprint,
        publicationIds: [f.publication.id],
        requestId: randomUUID(),
      },
      'operator',
    ),
    /Resolve the blocked publication reviews/,
  );
  assert.equal(f.store.all('contentRefreshOperation').length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.graph.writes.length, 0);
});

test('queued content refresh rereads mismatch evidence before creating its replacement job', async (t) => {
  const f = await refreshFixture(t);
  const preview = await f.refresh.preview(f.tenant, f.build.id);
  const operation = await f.refresh.queue(
    f.tenant,
    f.build.id,
    {
      fingerprint: preview.fingerprint,
      publicationIds: [f.publication.id],
      requestId: randomUUID(),
    },
    'operator',
  );
  markMismatch(f);
  const stopped = await f.refresh.advance(f.tenant, operation);
  assert.equal(stopped.status, 'partial');
  assert.equal(stopped.publications[0].error, message);
  assert.equal(f.store.all('job').length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.graph.writes.length, 0);
  assert.equal(f.app.committedContentVersion, '1');
});

test('legacy builds without installer evidence retain successful reviewed replacement behavior', async (t) => {
  const f = await revisions(t);
  assert.equal(f.build.installerVersionEvidence, undefined);
  const assignments = structuredClone(f.graph.assignments);
  const job = await f.queue();
  await f.worker.run(job);
  const completed = f.store.get('job', job.id);
  assert.equal(completed.status, 'succeeded', completed.error);
  assert.equal(f.app.committedContentVersion, '2');
  assert.equal(f.calls.length, 1);
  assert.equal(f.graph.writes.length, 1);
  assert.deepEqual(f.graph.assignments, assignments);
  assert.equal(f.store.get('publication', f.publication.id).buildId, f.build.id);
});

async function inheritanceFixture(t, { mismatchAtWrite = false } = {}) {
  pin(t);
  const f = await profileFixture(tempDir('factory-installer-inheritance-'));
  t.after(f.close);
  const tenant = f.store.put('tenant', {
    ...f.store.get('tenant', 'local'),
    id: 'inheritance-customer',
    name: 'Customer',
    directoryId: randomUUID(),
    connectionStatus: 'connected',
  });
  const recipe = f.store.put('recipe', {
    ...f.store.all('recipe', 'local')[0],
    id: randomUUID(),
    tenantId: tenant.id,
    installContext: 'system',
  });
  const sourceBuild = f.store.put('build', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    recipe,
    release: { version: '1.142.0', type: 'exe', architecture: 'x64' },
    installerVersionEvidence: structuredClone(evidence),
    createdAt: checkedAt,
  });
  const destinationBuild = f.store.put('build', {
    ...sourceBuild,
    id: randomUUID(),
    release: { ...sourceBuild.release, version: '1.143.0' },
    installerVersionEvidence: {
      declared: '1.143.0',
      embedded: { FileVersion: '1.143.0', ProductVersion: '1.143.0' },
      fileName: 'setup-1.143.0.exe',
      verdict: 'ok',
      checkedAt,
    },
  });
  const sourceApp = f.graph.add(tenant.id, randomUUID(), recipe.name);
  const destinationApp = f.graph.add(tenant.id, randomUUID(), recipe.name);
  sourceApp.displayVersion = '1.142.0';
  destinationApp.displayVersion = '1.143.0';
  sourceApp.committedContentVersion = destinationApp.committedContentVersion = '1';
  const source = f.store.put('publication', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    buildId: sourceBuild.id,
    appId: sourceApp.id,
    version: sourceApp.displayVersion,
    updatesOnly: false,
    configurationStatus: 'completed',
    createdAt: checkedAt,
  });
  const destination = f.store.put('publication', {
    ...source,
    id: randomUUID(),
    buildId: destinationBuild.id,
    appId: destinationApp.id,
    version: destinationApp.displayVersion,
  });
  f.graph.assignments.set(tenant.id + ':' + source.appId, [
    {
      id: randomUUID(),
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: randomUUID() },
      settings: { notifications: 'showAll' },
    },
  ]);
  const service = f.worker.assignmentInheritance;
  const snapshot = await service.snapshot(tenant, recipe.id, source.id);
  const settings = await service.configure(tenant, recipe.id, {
    inheritFromPublicationId: source.id,
    inheritanceRevision: snapshot.revision,
    inheritanceBehavior: 'preserve',
  });
  assert.equal(settings.inheritFromPublicationId, source.id);
  f.store.put('subscription', {
    id: tenant.id + ':' + recipe.id,
    tenantId: tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    ...settings,
  });
  let writeBoundaryReached = false;
  const original = f.graph.request.bind(f.graph);
  f.graph.request = async (customer, path, method = 'GET', body, options = {}) => {
    if (path.endsWith('/assign') && method === 'POST') {
      writeBoundaryReached = true;
      if (mismatchAtWrite)
        f.store.put('build', {
          ...f.store.get('build', destinationBuild.id),
          installerVersionEvidence: {
            declared: '1.143.0',
            embedded: { FileVersion: '1.142.0', ProductVersion: '1.142.0' },
            fileName: 'setup-1.142.0.exe',
            verdict: 'mismatch',
            checkedAt,
          },
        });
      await options.beforeWrite?.();
      const id = path.split('/').at(-2);
      f.graph.writes.push({ id, method, body: structuredClone(body) });
      f.graph.assignments.set(
        customer.id + ':' + id,
        body.mobileAppAssignments.map((row) => ({ ...structuredClone(row), id: randomUUID() })),
      );
      return {};
    }
    return original(customer, path, method, body, options);
  };
  const job = f.worker.enqueue(
    'assign',
    tenant.id,
    {
      recipeId: recipe.id,
      publicationId: destination.id,
      automatic: true,
      inheritance: {
        sourcePublicationId: source.id,
        policyId: settings.inheritancePolicyId,
        directoryId: tenant.directoryId,
        updatesOnly: false,
        behavior: 'preserve',
      },
    },
    'automatic',
  );
  return {
    ...f,
    tenant,
    recipe,
    source,
    destination,
    sourceBuild,
    job,
    sourceRows: () => f.graph.assignments.get(tenant.id + ':' + source.appId),
    destinationRows: () => f.graph.assignments.get(tenant.id + ':' + destination.appId) || [],
    writeBoundaryReached: () => writeBoundaryReached,
  };
}

test('a clean successor inherits reviewed assignments from a mismatched published source without changing the source', async (t) => {
  const f = await inheritanceFixture(t);
  const sourceRows = structuredClone(f.sourceRows());
  const sourceBytes = JSON.stringify(sourceRows);
  const sourcePublication = f.store.get('publication', f.source.id);
  await f.worker.run(f.job);
  const completed = f.store.get('job', f.job.id);
  assert.equal(completed.status, 'succeeded', completed.error);
  assert.deepEqual(f.sourceRows(), sourceRows);
  assert.equal(JSON.stringify(f.sourceRows()), sourceBytes);
  assert.deepEqual(f.store.get('publication', f.source.id), sourcePublication);
  assert.deepEqual(f.store.get('build', f.sourceBuild.id).installerVersionEvidence, evidence);
  assert.equal(f.graph.writes.length, 1);
  assert.equal(f.graph.writes[0].method, 'POST');
  assert.equal(f.graph.writes[0].id, f.destination.appId);
  const withoutIds = (rows) => rows.map(({ id: _id, ...row }) => row);
  assert.deepEqual(
    withoutIds(f.destinationRows()).map(({ '@odata.type': _type, ...row }) => row),
    withoutIds(sourceRows),
  );
  assert.equal(f.source.buildId, f.sourceBuild.id);
  assert.notEqual(f.source.buildId, f.destination.buildId);
});

test('successor inheritance rereads destination evidence at the final assignment write boundary', async (t) => {
  const f = await inheritanceFixture(t, { mismatchAtWrite: true });
  const sourceRows = structuredClone(f.sourceRows());
  await f.worker.run(f.job);
  const failed = f.store.get('job', f.job.id);
  assert.equal(
    f.writeBoundaryReached(),
    true,
    'The destination changes after all preceding checks',
  );
  assert.equal(failed.status, 'failed');
  assert.equal(failed.code, mismatch.code);
  assert.equal(
    failed.error,
    'The source lists version 1.143.0, but its installer reports 1.142.0 (file name setup-1.142.0.exe). FLYTIMP did not publish it. This clears when the source lists a matching installer.',
  );
  assert.equal(f.graph.writes.length, 0);
  assert.deepEqual(f.destinationRows(), []);
  assert.deepEqual(f.sourceRows(), sourceRows);
  assert.deepEqual(f.store.get('build', f.sourceBuild.id).installerVersionEvidence, evidence);
  assert.equal(
    f.worker.assignmentInheritance.subscription(f.tenant, f.recipe.id).inheritFromPublicationId,
    f.source.id,
  );
});
