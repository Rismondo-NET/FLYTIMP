import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { isCancellable } from '../server/job-cancel.js';
import { directAssignmentSchema } from '../server/domain.js';
import { at, automationApi, cancelFixture } from './job-cancel-fixture.js';

const uploads = [{ updatesOnly: true, published: null }];
const queueUpload = (f, build = f.build) =>
  f.worker.queueAutomaticUploads(f.tenant, f.recipe, build, uploads, 'automatic');
const handover = (f) => {
  const successor = f.store.put('publication', { ...f.publication, id: 'successor' });
  return f.worker.assignmentInheritance.queueHandover(
    f.tenant,
    f.publication,
    successor,
    { policyId: 'policy', directoryId: f.tenant.directoryId, line: 'update' },
    'automatic',
  );
};
const retry = (create, fields) => async (f) => {
  const job = f.fail(await create(f), fields);
  await f.send(`/jobs/${job.id}/retry`);
};
const bulk = async (f) => {
  const target = {
      tenantId: f.tenant.id,
      bindingKind: 'publication',
      bindingId: f.publication.id,
      expectedDirectoryId: f.tenant.directoryId,
      assignment: directAssignmentSchema.parse(f.assignment),
    },
    plan = await f.send('/msp/bulk/preview', { targets: [target] }, 'POST', '');
  await f.send(
    '/msp/bulk',
    {
      planId: plan.id,
      revision: plan.revision,
      operationKey: randomUUID(),
      targetIds: plan.targets.map((row) => row.id),
    },
    'POST',
    '',
  );
  f.worker.mspBulk.tick();
};
/** A policy that copies the assignments of the published app to a newer version. */
function inheriting(f) {
  const app = f.graph.add(f.tenant.id, randomUUID(), f.recipe.name);
  Object.assign(app, { committedContentVersion: '1', displayVersion: '1.2.4' });
  f.graph.assignments.set(
    f.tenant.id + ':' + app.id,
    structuredClone(f.graph.assignments.get(f.tenant.id + ':' + f.publication.appId)),
  );
  const successor = f.store.put('publication', {
    ...f.publication,
    id: randomUUID(),
    appId: app.id,
    version: '1.2.4',
    automatic: true,
    createdAt: new Date(at).toISOString(),
  });
  // What the simulated Intune does not know yet: no categories or enrollment pages, and /assign.
  const { request } = f.graph;
  f.graph.request = async (tenant, path, method = 'GET', body, options) => {
    if (/\/(categories|deviceEnrollmentConfigurations)$/.test(path)) return { value: [] };
    if (method !== 'POST' || !path.endsWith('/assign'))
      return request(tenant, path, method, body, options);
    f.graph.assignments.set(
      tenant.id + ':' + path.split('/').at(-2),
      body.mobileAppAssignments.map((row) => ({ ...row, id: randomUUID() })),
    );
    return {};
  };
  f.automate({
    assignmentMode: 'inherit',
    inheritanceBehavior: 'preserve',
    inheritFromPublicationId: f.publication.id,
    inheritancePolicyId: randomUUID(),
    inheritanceDirectoryId: f.tenant.directoryId,
    retirePreviousAssignments: true,
  });
  return { successor };
}
// The finding itself comes from vendor feeds; everything after it is the real request.
const riskFinding = (f) => {
  f.worker.riskInsight.remediationFinding = () => ({
    recipeId: f.recipe.id,
    behind: true,
    vendorVersion: f.release.version,
  });
};
const noRelease = (f) => f.store.remove('release', f.release.id);

// What a person asks for directly can be cancelled.
const own = {
  'source check': (f) => f.check(),
  build: (f) => f.startBuild(),
  'build that checks the source first': (f) => (noRelease(f), f.startBuild()),
  rebuild: (f) => f.rebuild(),
  'rebuild that checks the source first': (f) => (noRelease(f), f.rebuild()),
};
// Everything else the server queues cannot.
const other = {
  // They write to Intune, and an earlier failure can bring the same work back.
  upload: (f) => f.upload(),
  'assignment of a published app': (f) => f.assign(),
  'assignment of an app FLYTIMP did not publish': (f) => f.assignExternal(),
  'scheduled source check': (f) => {
    f.automate();
    f.worker.schedule();
  },
  'automatic build after a scheduled check': async (f) => {
    f.automate();
    for (const build of f.store.all('build')) f.store.remove('build', build.id);
    f.worker.schedule();
    await f.worker.run(f.jobs()[0]);
    assert.deepEqual(
      f.jobs().map((job) => job.kind),
      ['build'],
    );
  },
  'build that follows an own source check': async (f) => {
    noRelease(f);
    await f.worker.run(await f.startBuild());
    assert.deepEqual(
      f.jobs().map((job) => job.kind),
      ['build'],
    );
  },
  'automatic upload': (f) => {
    f.automate();
    queueUpload(f);
  },
  'automatic assignment after an upload': (f) => {
    f.automate({ assignmentMode: 'direct', directAssignment: f.assignment });
    f.worker.publicationFollowUps(
      f.tenant,
      { payload: { automatic: true }, tenantId: f.tenant.id },
      f.publication,
      'automatic',
    );
  },
  'hand-over': handover,
  // A new version whose assignments were copied: the one before it gives up its own.
  'removal after a hand-over': async (f) => {
    const { successor } = inheriting(f);
    f.graph.assignments.set(f.tenant.id + ':' + successor.appId, []);
    const queued = f.worker.assignmentInheritance.catchUp(
      f.tenant,
      f.recipe.id,
      successor,
      'automatic',
    );
    assert.equal(isCancellable(queued), false, 'the inherited assignment');
    await f.worker.run(queued);
    assert.deepEqual(
      f.jobs().map((job) => job.kind),
      ['retire'],
      f.store.get('job', queued.id).error,
    );
  },
  'clean-up removal': async (f) => {
    const { successor } = inheriting(f);
    f.automate({ ...f.store.all('subscription')[0], inheritFromPublicationId: successor.id });
    f.store.put('publication', {
      ...successor,
      assignmentsInheritedAt: new Date(at).toISOString(),
      handedOverAt: new Date(at).toISOString(),
      handedOverFromAppId: f.publication.appId,
    });
    await f.worker.assignmentSweep.tick();
    assert.equal(
      f.jobs()[0]?.payload.sweep,
      true,
      JSON.stringify(f.store.get('publication', f.publication.id).assignmentSweep),
    );
  },
  'risk finding: rebuild': async (f) => {
    riskFinding(f);
    f.store.remove('build', f.build.id);
    const path = '/risk/findings/finding/remediation',
      { preview } = await f.send(path, { action: 'update-now' });
    await f.send(path, { action: 'update-now', revision: preview.revision });
  },
  'risk finding: upload': async (f) => {
    riskFinding(f);
    await f.send('/risk/findings/finding/remediation', {
      action: 'update-now',
      publication: {
        buildId: f.build.id,
        updatesOnly: false,
        allowDuplicate: true,
        confirm: true,
      },
    });
  },
  'automation API: build': (f) => automationApi(f, 'builds', f.recipe.id, {}),
  'automation API: upload': (f) =>
    automationApi(f, 'publishes', f.build.id, { updatesOnly: false, allowDuplicate: true }),
  'Retry of a source check': retry((f) => f.check()),
  'Retry of a build': retry((f) => f.startBuild()),
  'Retry of an upload': retry((f) => f.upload(), { uploadAttempted: false }),
  'Retry of an automatic upload': retry(
    (f) => {
      f.automate();
      return queueUpload(f)[0];
    },
    { uploadAttempted: false },
  ),
  'Retry of an assignment': retry((f) => f.assign()),
  'Retry of an assignment of an external app': retry((f) => f.assignExternal()),
  'Retry of a hand-over': retry(handover),
  'Retry upload in the browser, which queues a new upload': async (f) => {
    f.fail(await f.upload(), { uploadAttempted: false });
    await f.upload();
  },
  'guided deployment': async (f) => {
    f.store.remove('publication', f.publication.id);
    f.graph.appsByTenant.clear();
    const { data } = await f.api(`${f.home}/deployment-flows/preview/${f.recipe.id}`);
    await f.send('/deployment-flows', {
      recipeId: f.recipe.id,
      revision: data.revision,
      requestId: randomUUID(),
      purpose: 'upload',
      future: 'keep',
    });
    await f.worker.guidedDeployment.tick();
  },
  campaign: async (f) => {
    const [library] = f.store.all('library'),
      { mspManagement } = f.worker,
      set = mspManagement.saveSet({ name: 'Set', libraryIds: [library.id] }, 'admin'),
      plan = await f.send(
        '/campaigns/preview',
        { appSetId: set.id, tenantIds: [f.tenant.id], stage: 'build' },
        'POST',
        '',
      );
    await f.send(
      '/campaigns',
      {
        planId: plan.id,
        revision: plan.revision,
        operationKey: randomUUID(),
        targetIds: plan.targets.map((row) => row.id),
      },
      'POST',
      '',
    );
    await mspManagement.tick();
  },
  'bulk assignment': bulk,
  'bulk source check': (f) =>
    f.send('/applications/bulk', { action: 'check', recipeIds: [f.recipe.id] }),
  'bulk retry': async (f) => {
    f.fail(await f.startBuild());
    await f.send('/applications/bulk', { action: 'retry', recipeIds: [f.recipe.id] });
  },
  'package update': async (f) => {
    const { data } = await f.api(
      `${f.home}/builds/${f.build.id}/update-preview/${f.publication.id}`,
    );
    await f.send(`/builds/${f.build.id}/update-publication`, {
      publicationId: f.publication.id,
      revision: data.revision,
      requestId: randomUUID(),
    });
  },
  'rebuild of stale packages': async (f) => {
    await f.contentRefresh.tick();
    f.store.remove('build', f.build.id);
    const { data } = await f.api(
        `${f.home}${f.recipePath}/rebuild-preview?version=${f.publication.version}`,
      ),
      { results } = await f.send('/content-refresh/queue-stale-rebuilds', {
        rows: [{ publicationId: f.publication.id, revision: data.revision }],
      });
    assert.equal(results[0].status, 'queued', JSON.stringify(results));
  },
  'rebuild for a fix': async (f) => {
    f.store.remove('build', f.build.id);
    f.store.put('build', { ...f.old, buildKey: 'previous-packaging-key' });
    f.automate();
    f.store.put('updateHealthIssue', {
      id: 'issue',
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      recipeId: f.recipe.id,
      appId: f.publication.appId,
      publicationId: f.publication.id,
      application: f.recipe.name,
      status: 'open',
      class: 'detection',
      version: f.publication.version,
      fingerprint: 'fingerprint',
      evidenceAt: new Date(at - 3600000).toISOString(),
      evidenceLabel: 'intune-reported',
      sampleDevices: [],
      deviceCount: 4,
      reportingDeviceCount: 10,
    });
    const review = {
        expectedFingerprint: 'fingerprint',
        expectedDirectoryId: f.tenant.directoryId,
      },
      fix = await f.send('/update-health/issues/issue/fixes', review);
    await f.send(`/update-health/fixes/${fix.id}/approve`, review);
    await f.updateHealthFixes.tick();
  },
  'first check of a new profile': async (f) => {
    await f.send(f.recipePath + '/clone', { profileName: 'Second' });
  },
};

for (const [expected, table] of [
  [true, own],
  [false, other],
])
  for (const [name, create] of Object.entries(table))
    test(`${expected ? 'can' : 'cannot'} be cancelled: ${name}`, async (t) => {
      const f = await cancelFixture(t);
      await create(f);
      const queued = f.jobs();
      assert.ok(queued.length, 'a job was queued');
      for (const job of queued) {
        assert.equal(isCancellable(job), expected);
        assert.equal(job.cancellable, expected || undefined);
        const { data } = await f.api(`${f.home}/jobs/${job.id}`);
        assert.equal(data.cancellable, expected || undefined);
        const { status, data: result } = await f.cancel(job.id);
        assert.equal(status, expected ? 200 : 409, JSON.stringify(result));
        if (!expected) {
          assert.match(result.error, /^[^.]+\.$/);
          assert.deepEqual(f.store.get('job', job.id), job);
        }
      }
    });
