import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import {
  UpdatePolicies,
  describePolicy,
  uploadPurpose,
  uploadPurposes,
  deploymentLines,
  policyDeployments,
} from '../server/update-policy.js';
import { AssignmentInheritance } from '../server/assignment-inheritance.js';
import { Inventory } from '../server/inventory.js';

test('policy coverage names each deployment and its actual assignment source', () => {
  const publications = [
      {
        id: 'update',
        appId: 'update-app',
        version: '1.1.23',
        updatesOnly: true,
        createdAt: '2026-09-01',
      },
      {
        id: 'install-old',
        appId: 'install-old-app',
        version: '1.1.25',
        updatesOnly: false,
        createdAt: '2026-09-02',
      },
      {
        id: 'install',
        appId: 'install-app',
        version: '1.1.26',
        updatesOnly: false,
        createdAt: '2026-09-03',
      },
    ],
    sub = {
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritFromPublicationId: 'install',
    };
  const policy = describePolicy(sub, { publications });
  assert.deepEqual(
    policy.deployments.map((line) => [
      line.version,
      line.covered,
      line.sourceVersion,
      line.sourcePublicationId,
    ]),
    [
      ['1.1.26', true, '1.1.26', 'install'],
      ['1.1.23', false, null, null],
    ],
  );
  assert.equal(policy.deploymentScope, 'selected');
  assert.deepEqual(policy.lineLeftBehind, { label: 'Update-only app', version: '1.1.23' });
  assert.deepEqual(
    policyDeployments(
      { ...sub, inheritanceSources: { install: 'install-old', update: 'update' } },
      publications,
    ).map((line) => [line.covered, line.sourceVersion]),
    [
      [true, '1.1.25'],
      [true, '1.1.23'],
    ],
    'the assignment source is independent of the newest upload',
  );
  const partial = describePolicy(
    { ...sub, inheritanceSources: { install: 'install' } },
    { publications },
  );
  assert.deepEqual(
    partial.lineLeftBehind,
    policy.lineLeftBehind,
    'a newly added deployment without a reviewed source is excluded',
  );
  assert.match(partial.summary, /update-only app is excluded/);
  const converted = policyDeployments({ ...sub, inheritanceBehavior: 'updateOnly' }, publications);
  assert.equal(converted[0].covered, false);
  assert.equal(converted[1].covered, true);
  assert.equal(
    converted[1].sourceUpdatesOnly,
    false,
    'an update-only destination can copy from an installation source',
  );
  const deleted = policyDeployments(
    sub,
    publications.map((p) => (p.id === 'install' ? { ...p, deletedAt: '2026-09-04' } : p)),
  );
  assert.equal(deleted[0].sourcePublicationId, 'install');
  assert.equal(deleted[0].sourceVersion, null, 'a removed source must not be shown as available');
  for (const assignmentMode of ['rings', 'none']) {
    assert.deepEqual(
      policyDeployments({ ...sub, assignmentMode, updatePurpose: 'follow' }, publications).map(
        (line) => line.covered,
      ),
      [true, true],
    );
    assert.deepEqual(
      policyDeployments({ ...sub, assignmentMode, updatePurpose: 'install' }, publications).map(
        (line) => line.covered,
      ),
      [true, false],
    );
  }
  for (const flags of [{ enabled: false }, { autoBuild: false }, { autoPublish: false }])
    assert.ok(policyDeployments({ ...sub, ...flags }, publications).every((line) => !line.covered));
});

async function fixture(options) {
  const f = await packageRevisionFixture(options);
  const inheritance = new AssignmentInheritance(f.store, f.worker);
  f.worker.assignmentInheritance = inheritance;
  const discoveries = [];
  const queueDiscovery = f.worker.queueDiscovery.bind(f.worker);
  f.worker.queueDiscovery = (...args) => {
    discoveries.push(args);
    return queueDiscovery(...args);
  };
  const policies = new UpdatePolicies(f.store, {
    worker: f.worker,
    assignmentInheritance: inheritance,
  });
  const sub = () => f.store.get('subscription', `${f.tenant.id}:${f.recipe.id}`);
  const save = async (body) =>
    policies.save(
      f.tenant,
      f.recipe.id,
      { expectedUpdatedAt: sub()?.updatedAt || null, ...body },
      'operator',
    );
  return { ...f, inheritance, policies, sub, save, discoveries };
}

test('each policy describes the automation it stands for; fixed targets are shown as custom', () => {
  const cases = [
    [null, 'off'],
    [{ enabled: true }, 'check'],
    [{ enabled: true, autoBuild: true }, 'build'],
    [{ enabled: true, autoBuild: true, autoPublish: true, assignmentMode: 'none' }, 'upload'],
    [{ enabled: true, autoBuild: true, autoPublish: true }, 'rings'],
    [
      {
        enabled: true,
        autoBuild: true,
        autoPublish: true,
        assignmentMode: 'inherit',
        inheritFromPublicationId: 'p',
      },
      'current',
    ],
    [{ enabled: true, autoBuild: true, autoPublish: true, assignmentMode: 'direct' }, 'custom'],
  ];
  for (const [sub, mode] of cases)
    assert.equal(describePolicy(sub).mode, mode, JSON.stringify(sub));
  const current = describePolicy(
    {
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritFromPublicationId: 'p',
      retirePreviousAssignments: true,
      paused: true,
    },
    { publications: [{ id: 'p', version: '1.2.3' }] },
  );
  assert.deepEqual(
    [current.retirePrevious, current.paused, current.sourceVersion],
    [true, true, '1.2.3'],
  );
  assert.equal(
    describePolicy({ paused: true }).paused,
    false,
    'a policy that is off cannot be paused',
  );
});

test('saving a policy sets the matching automation, and keep-up-to-date needs a fresh review of the source assignments', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.save({ mode: 'check' })).policy.mode, 'check');
    assert.deepEqual(
      [f.sub().enabled, f.sub().autoBuild, f.sub().autoPublish],
      [true, false, false],
    );
    await assert.rejects(f.save({ mode: 'rings' }), /Required assignment rings/);
    f.store.put('ringTemplate', {
      id: f.tenant.id,
      tenantId: f.tenant.id,
      rings: [
        {
          name: 'Pilot',
          target: 'allDevices',
          groupIds: [],
          excludeGroupIds: [],
          intent: 'required',
          delayHours: 0,
          requireApproval: false,
          deadlineDays: 0,
        },
      ],
    });
    assert.equal((await f.save({ mode: 'rings' })).policy.mode, 'rings');
    await assert.rejects(
      f.save({ mode: 'current', sourcePublicationId: f.publication.id }),
      /Review the current version/,
    );
    const preview = await f.inheritance.snapshot(f.tenant, f.recipe.id, f.publication.id);
    const saved = await f.save({
      mode: 'current',
      sourcePublicationId: f.publication.id,
      inheritanceRevision: preview.revision,
    });
    assert.deepEqual(
      [saved.policy.mode, saved.policy.retirePrevious, f.sub().inheritFromPublicationId],
      ['current', true, f.publication.id],
    );
    const policyId = f.sub().inheritancePolicyId;
    assert.ok(policyId);
    // Changing only whether assignments move keeps the reviewed policy.
    await f.save({ mode: 'current', retirePrevious: false });
    assert.equal(f.sub().inheritancePolicyId, policyId);
    assert.equal(f.sub().retirePreviousAssignments, false);
    // Supersedence is its own choice: off unless chosen, and switching it on keeps the reviewed policy.
    assert.equal(saved.policy.supersedePrevious, false);
    const superseding = await f.save({
      mode: 'current',
      retirePrevious: false,
      supersedePrevious: true,
    });
    assert.deepEqual(
      [
        f.sub().inheritancePolicyId,
        f.sub().supersedePrevious,
        superseding.policy.supersedePrevious,
      ],
      [policyId, true, true],
    );
    assert.match(superseding.policy.summary, /Each new version supersedes the one it replaces\./);
    await assert.rejects(
      f.save({ mode: 'current', behavior: 'updateOnly' }),
      /Review the current version/,
    );
    await assert.rejects(
      f.policies.save(
        f.tenant,
        f.recipe.id,
        { mode: 'off', expectedUpdatedAt: '2000-01-01T00:00:00.000Z' },
        'operator',
      ),
      { status: 409, code: 'UPDATE_POLICY_CHANGED', message: /changed since you opened it/ },
    );
    assert.equal((await f.save({ mode: 'off' })).policy.mode, 'off');
    assert.equal(f.sub().enabled, false);
  } finally {
    f.store.close();
  }
});

test('a new version is uploaded as the same kind of app as the deployment it replaces', async () => {
  const install = {
    id: 'i',
    appId: 'app-i',
    version: '2.0',
    updatesOnly: false,
    createdAt: '2026-09-10T00:00:00Z',
  };
  const update = {
    id: 'u',
    appId: 'app-u',
    version: '1.0',
    updatesOnly: true,
    createdAt: '2026-09-01T00:00:00Z',
  };
  assert.equal(
    uploadPurpose({ updatePurpose: 'follow' }, [update, install]),
    false,
    'the newest deployment is an installation app',
  );
  assert.equal(
    uploadPurpose({ updatePurpose: 'follow' }, [
      install,
      { ...update, createdAt: '2026-09-12T00:00:00Z' },
    ]),
    true,
  );
  assert.equal(
    uploadPurpose({ updatePurpose: 'follow' }, [{ ...install, deletedAt: '2026-09-11T00:00:00Z' }]),
    false,
    'without a deployment the first upload installs the application',
  );
  assert.deepEqual(
    [
      uploadPurpose({ updatePurpose: 'install' }, [update]),
      uploadPurpose({ updatePurpose: 'update' }, [install]),
    ],
    [false, true],
    'a pinned choice wins',
  );
  assert.equal(
    uploadPurpose({}, [install]),
    false,
    'a policy saved before this choice follows the deployment it replaces',
  );
  assert.deepEqual(
    deploymentLines([install, update]).map((l) => [l.label, l.version]),
    [
      ['Installation app', '2.0'],
      ['Update-only app', '1.0'],
    ],
  );

  // Every deployment gets the new version. An application that has both an installation app and an
  // update-only app must not have one of them left behind at an old version.
  assert.deepEqual(uploadPurposes({ updatePurpose: 'follow' }, [install, update]), [false, true]);
  assert.deepEqual(
    uploadPurposes({}, [install, update]),
    [false, true],
    'a policy saved before this choice reaches both deployments',
  );
  assert.deepEqual(
    uploadPurposes({}, [update]),
    [true],
    'an application deployed only as an update-only app keeps that deployment',
  );
  assert.deepEqual(
    uploadPurposes({}, [install]),
    [false],
    'an application deployed only as an installation app is not succeeded by an update-only app',
  );
  assert.deepEqual(uploadPurposes({}, []), [false], 'the first upload installs the application');
  assert.deepEqual(
    uploadPurposes({ updatePurpose: 'update' }, [install, update]),
    [true],
    'a pinned choice uploads one kind of app',
  );
  assert.deepEqual(uploadPurposes({ updatePurpose: 'install' }, [install, update]), [false]);
  const both = { enabled: true, autoBuild: true, autoPublish: true, assignmentMode: 'none' };
  assert.match(
    describePolicy(both, { publications: [install, update] }).summary,
    /Install and Update deployment/,
    'a policy saved before this choice says both deployments are updated',
  );
  assert.equal(describePolicy(both, { publications: [install, update] }).uploadChoice, null);
  assert.match(
    describePolicy({ ...both, updatePurpose: 'update' }, { publications: [install, update] })
      .summary,
    /an update-only app/,
    'a pinned choice still describes one kind of app',
  );

  const f = await fixture();
  try {
    f.store.put('publication', {
      id: 'installation',
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      appId: randomUUID(),
      version: '2.0',
      updatesOnly: false,
      configurationStatus: 'completed',
      createdAt: new Date().toISOString(),
    });
    const before = await f.save({ mode: 'upload', uploadAs: 'update' });
    assert.equal(before.policy.uploadsUpdateOnly, true);
    assert.equal(f.inheritance.purpose(f.tenant, f.recipe.id), true);
    const saved = await f.save({ mode: 'upload' });
    assert.equal(f.sub().updatePurpose, 'follow');
    assert.equal(
      saved.policy.uploadsUpdateOnly,
      false,
      'the newest deployment is an installation app',
    );
    assert.match(saved.policy.summary, /Install and Update deployment/);
    assert.equal(
      f.inheritance.purpose(f.tenant, f.recipe.id),
      false,
      'the worker uploads the next version as an installation app',
    );
    assert.deepEqual(
      saved.lines.map((l) => l.label),
      ['Installation app', 'Update-only app'],
    );
    assert.deepEqual(
      f.inheritance.purposes(f.tenant, f.recipe.id),
      [false, true],
      'both deployments receive the next version',
    );
  } finally {
    f.store.close();
  }
});

test('resume finds the completed automatic build behind an identical build without automatic provenance', async (t) => {
  const f = await fixture();
  t.after(() => f.store.close());
  await f.save({ mode: 'upload' });
  const automatic = f.store.put('build', {
    ...f.build,
    id: 'automatic-copy',
    runningAppPolicySource: 'platform',
  });
  f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'build',
    status: 'succeeded',
    payload: { recipeId: f.recipe.id, automatic: true },
    result: { buildId: automatic.id },
  });
  const paused = f.policies.pause(
    f.tenant,
    f.recipe.id,
    {
      paused: true,
      expectedUpdatedAt: f.sub().updatedAt,
    },
    'operator',
  );
  assert.equal(paused.policy.paused, true);
  f.policies.pause(
    f.tenant,
    f.recipe.id,
    {
      paused: false,
      expectedUpdatedAt: f.sub().updatedAt,
    },
    'operator',
  );
  const check = f.worker.enqueue('discover', f.tenant.id, { recipeId: f.recipe.id }, 'operator');
  await f.worker.run(check);
  const done = f.store.get('job', check.id);
  assert.equal(done.status, 'succeeded', done.error);
  const uploads = f.store.all('job').filter((j) => j.kind === 'publish' && j.status === 'queued');
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].payload.buildId, automatic.id);
  assert.equal(
    f.store.all('job').filter((j) => j.kind === 'build' && j.status === 'queued').length,
    0,
  );
});

test('resume upload deduplication follows package identity and deployment line', async (t) => {
  const now = () => Date.parse('2026-10-16T12:00:00Z');
  const cases = [
    ...[false, true].flatMap((updatesOnly) =>
      ['queued', 'running', 'failed', 'succeeded'].map((status) => ({
        name: `${updatesOnly ? 'update' : 'install'}: ${status} same-key upload`,
        updatesOnly,
        status,
        additional: 0,
      })),
    ),
    {
      name: 'legacy installation upload with omitted purpose',
      updatesOnly: false,
      omitPurpose: true,
      additional: 0,
    },
    {
      name: 'same version with a different build key',
      buildChange: { buildKey: 'previous-package-key' },
      additional: 1,
    },
    { name: 'cancelled same-key upload', status: 'cancelled', additional: 1 },
    { name: 'other deployment line', jobPurpose: false, additional: 1 },
    { name: 'legacy installation purpose is omitted', omitPurpose: true, additional: 1 },
    { name: 'other version', buildChange: { release: { version: '1.2.2' } }, additional: 1 },
    { name: 'other recipe', otherRecipe: true, additional: 1 },
    { name: 'other customer', otherCustomer: true, additional: 1 },
    { name: 'unknown build key', buildChange: { buildKey: undefined }, additional: 1 },
    { name: 'unknown version', buildChange: { release: {} }, additional: 1 },
    { name: 'missing build reference', omitBuild: true, additional: 1 },
  ];
  for (const c of cases)
    await t.test(c.name, async (t) => {
      const f = await fixture({ now });
      t.after(() => f.store.close());
      const updatesOnly = c.updatesOnly ?? true;
      await f.save({ mode: 'upload', uploadAs: updatesOnly ? 'update' : 'install' });
      const automatic = f.store.put('build', { ...f.build, id: 'automatic-copy' });
      f.store.put('job', {
        tenantId: f.tenant.id,
        kind: 'build',
        status: 'succeeded',
        payload: { recipeId: f.recipe.id, automatic: true },
        result: { buildId: automatic.id },
      });
      const customer = c.otherCustomer
        ? f.store.put('tenant', { ...f.tenant, id: 'other-customer', directoryId: randomUUID() })
        : f.tenant;
      const recipe = c.otherRecipe
        ? f.store.put('recipe', {
            ...f.recipe,
            id: 'other-recipe',
            profileName: 'Other deployment',
            isDefaultProfile: false,
          })
        : f.recipe;
      const prior = f.store.put('build', {
        ...f.build,
        id: c.otherCustomer ? 'other-customer-build' : f.build.id,
        tenantId: customer.id,
        recipeId: recipe.id,
        ...c.buildChange,
      });
      const status = c.status ?? 'queued';
      const original = f.store.put('job', {
        ...f.worker.enqueue(
          'publish',
          customer.id,
          {
            recipeId: recipe.id,
            ...(c.omitBuild ? {} : { buildId: prior.id }),
            ...(c.omitPurpose ? {} : { updatesOnly: c.jobPurpose ?? updatesOnly }),
            publicationKey: randomUUID(),
            // Both explicit manual jobs and legacy jobs without this field must suppress duplicates.
            ...(status === 'queued' ? { automatic: false } : {}),
          },
          'operator',
        ),
        status,
        uploadAttempted: !['queued', 'cancelled'].includes(status),
      });
      const initialApps = f.graph.appsByTenant.size;
      const publish = (build) => {
        const app = f.graph.add(f.tenant.id, randomUUID(), f.recipe.name);
        Object.assign(app, {
          displayVersion: build.release.version,
          committedContentVersion: '1',
        });
        return { appId: app.id };
      };
      if (['running', 'failed', 'succeeded'].includes(status)) {
        const result = publish(prior);
        if (status === 'succeeded')
          f.store.put('publication', {
            id: original.payload.publicationKey,
            tenantId: customer.id,
            recipeId: recipe.id,
            buildId: prior.id,
            buildKey: prior.buildKey,
            version: prior.release.version,
            updatesOnly,
            ...result,
            configurationStatus: 'completed',
            createdAt: new Date(now()).toISOString(),
          });
      }
      f.worker.runner = async (root, action, payload) =>
        action === 'Publish' ? publish(payload.build) : f.runner(root, action, payload);
      f.worker.readiness = {
        claimOverride: () => ({ enabled: false }),
        assertPublish: () => ({ enabled: false }),
      };
      for (const paused of [true, false]) {
        const result = f.policies.pause(
          f.tenant,
          f.recipe.id,
          { paused, expectedUpdatedAt: f.sub().updatedAt },
          'operator',
        );
        assert.equal(result.policy.paused, paused);
      }
      for (let check = 0; check < 2; check++) {
        const job = f.worker.queueDiscovery(f.tenant.id, f.recipe.id, {}, 'operator');
        await f.worker.run(job);
        const done = f.store.get('job', job.id);
        assert.equal(done.status, 'succeeded', done.error);
        const additional = f.store
          .all('job')
          .filter((j) => j.kind === 'publish' && j.id !== original.id);
        assert.equal(
          additional.length,
          c.additional,
          'resume must queue only a distinct package/line',
        );
        for (const upload of additional) {
          assert.equal(upload.tenantId, f.tenant.id);
          assert.equal(upload.payload.recipeId, f.recipe.id);
          assert.equal(upload.payload.buildId, automatic.id);
          assert.equal(upload.payload.updatesOnly, updatesOnly);
        }
      }
      assert.deepEqual(f.store.get('job', original.id), original, 'retain the original attempt');
      if (c.additional === 0) {
        const uploads = f.store.all('job').filter((j) => j.kind === 'publish');
        assert.equal(uploads.length, 1, 'one upload for the deployment across both build records');
        for (const job of uploads.filter((j) => j.status === 'queued')) {
          await f.worker.run(job);
          const done = f.store.get('job', job.id);
          assert.equal(done.status, 'succeeded', done.error);
        }
        assert.equal(
          f.graph.appsByTenant.size,
          initialApps + 1,
          'no second Intune object is created',
        );
      }
    });
});

test('pausing holds a queued upload and creates no new work; resuming continues the upload once', async () => {
  let now = Date.UTC(2026, 10, 27);
  const f = await fixture({ now: () => now });
  try {
    f.worker.readiness = {
      claimOverride: () => ({ enabled: false }),
      assertPublish: () => ({ enabled: false }),
    };
    await f.save({ mode: 'upload' });
    assert.throws(
      () =>
        f.policies.pause(
          f.tenant,
          randomUUID(),
          { paused: true, expectedUpdatedAt: null },
          'operator',
        ),
      /not found/,
    );
    const paused = f.policies.pause(
      f.tenant,
      f.recipe.id,
      { paused: true, expectedUpdatedAt: f.sub().updatedAt },
      'operator',
    );
    assert.equal(paused.policy.paused, true);
    // A queued automatic upload stops before any Intune write.
    const calls = f.calls.length,
      queued = f.worker.enqueue(
        'publish',
        f.tenant.id,
        {
          recipeId: f.recipe.id,
          buildId: f.build.id,
          updatesOnly: true,
          automatic: true,
          publicationKey: randomUUID(),
        },
        'automatic',
      );
    await f.worker.run(queued);
    const held = f.store.get('job', queued.id);
    assert.equal(held.status, 'queued');
    assert.ok(Date.parse(held.notBefore) > now);
    assert.equal(held.uploadAttempted, false);
    assert.equal(f.calls.length, calls);
    // A build that finishes while paused is not uploaded.
    const build = f.worker.enqueue(
      'build',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        recipe: f.recipe,
        release: f.release,
        settings: f.tenant.settings,
        automatic: true,
      },
      'automatic',
    );
    await f.worker.run(build);
    const built = f.store.get('job', build.id);
    assert.equal(built.status, 'succeeded', built.error);
    assert.deepEqual(built.result.publishJobIds || [], []);
    // Checking while paused does not build or upload either.
    const check = f.worker.enqueue('discover', f.tenant.id, { recipeId: f.recipe.id }, 'operator');
    await f.worker.run(check);
    assert.equal(
      f.store
        .all('job', f.tenant.id)
        .filter(
          (j) =>
            ['build', 'publish'].includes(j.kind) && j.status === 'queued' && j.id !== queued.id,
        ).length,
      0,
    );
    const resumed = f.policies.pause(
      f.tenant,
      f.recipe.id,
      { paused: false, expectedUpdatedAt: f.sub().updatedAt },
      'operator',
    );
    assert.equal(resumed.policy.paused, false);
    assert.equal(f.discoveries.length > 0, true);
    const recheck = f.store
      .all('job', f.tenant.id)
      .find((j) => j.kind === 'discover' && j.status === 'queued');
    await f.worker.run(recheck);
    const upload = f.store
      .all('job', f.tenant.id)
      .find((j) => j.kind === 'publish' && j.status === 'queued');
    assert.equal(upload?.id, queued.id);
    assert.equal(upload.payload.automatic, true);
    // A second check does not queue the same upload twice.
    await f.worker.run(
      f.worker.enqueue('discover', f.tenant.id, { recipeId: f.recipe.id }, 'operator'),
    );
    assert.equal(
      f.store.all('job', f.tenant.id).filter((j) => j.kind === 'publish' && j.status === 'queued')
        .length,
      1,
    );
    now = Date.parse(held.notBefore);
    let writes = 0;
    f.worker.runner = async (_root, action, input) => {
      assert.equal(action, 'Publish');
      writes++;
      const app = f.graph.add(f.tenant.id);
      Object.assign(app, {
        committedContentVersion: '1',
        displayVersion: input.build.release.version,
      });
      return { appId: app.id };
    };
    await f.worker.run(f.store.get('job', queued.id));
    const published = f.store.get('job', queued.id);
    assert.equal(published.status, 'succeeded', published.error);
    assert.equal(writes, 1);
  } finally {
    f.store.close();
  }
});
test('an all-deployment policy reviews both sources and queues one upload per purpose from one build', async () => {
  const f = await fixture({ now: () => Date.UTC(2026, 10, 27) });
  try {
    const app = f.graph.add(f.tenant.id);
    app.committedContentVersion = '1';
    f.graph.assignments.set(f.tenant.id + ':' + app.id, [
      {
        id: randomUUID(),
        intent: 'available',
        target: { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' },
        settings: null,
      },
    ]);
    const install = f.store.put('publication', {
      ...f.publication,
      id: randomUUID(),
      appId: app.id,
      updatesOnly: false,
    });
    const review = await f.inheritance.snapshots(f.tenant, f.recipe.id);
    assert.equal(review.sources.length, 2);
    await assert.rejects(
      f.save({ mode: 'current', deploymentScope: 'all', sourcesRevision: 'stale' }),
      /changed/,
    );
    await f.save({ mode: 'current', deploymentScope: 'all', sourcesRevision: review.revision });
    assert.deepEqual(f.sub().inheritanceSources, { install: install.id, update: f.publication.id });
    const release = f.store.put('release', { ...f.release, version: '1.2.4' });
    const build = f.worker.enqueue(
      'build',
      f.tenant.id,
      {
        recipeId: f.recipe.id,
        recipe: f.recipe,
        release,
        settings: f.tenant.settings,
        automatic: true,
      },
      'automatic',
    );
    await f.worker.run(build);
    const finished = f.store.get('job', build.id);
    assert.equal(finished.status, 'succeeded', finished.error);
    const uploads = f.store.all('job', f.tenant.id).filter((j) => j.kind === 'publish');
    assert.deepEqual(uploads.map((j) => j.payload.updatesOnly).sort(), [false, true]);
    assert.equal(new Set(uploads.map((j) => j.payload.buildId)).size, 1);
    f.worker.readiness = {
      claimOverride: () => ({ enabled: false }),
      assertPublish: () => ({ enabled: false }),
    };
    f.worker.runner = async (_root, action, input) => {
      assert.equal(action, 'Publish');
      const app = f.graph.add(f.tenant.id);
      Object.assign(app, {
        committedContentVersion: '1',
        displayVersion: input.build.release.version,
      });
      return { appId: app.id };
    };
    const request = f.graph.request;
    f.graph.request = async (t, path, method = 'GET', body, options = {}) => {
      if (path.endsWith('/assign') && method === 'POST') {
        await options.beforeWrite?.();
        f.graph.assignments.set(
          t.id + ':' + path.split('/').at(-2),
          body.mobileAppAssignments.map((a) => ({ ...structuredClone(a), id: randomUUID() })),
        );
        return {};
      }
      return request(t, path, method, body, options);
    };
    for (const job of uploads) {
      await f.worker.run(job);
      const saved = f.store.get('job', job.id);
      assert.equal(saved.status, 'succeeded', saved.error);
      assert.equal(
        saved.payload.inheritance.sourcePublicationId,
        job.payload.updatesOnly ? f.publication.id : install.id,
      );
    }
    const assignments = f.store.all('job', f.tenant.id).filter((j) => j.kind === 'assign');
    assert.equal(assignments.length, 2);
    for (const job of assignments) {
      await f.worker.run(job);
      const saved = f.store.get('job', job.id);
      assert.equal(saved.status, 'succeeded', saved.error);
    }
    assert.notEqual(f.sub().inheritanceSources.install, install.id);
    assert.notEqual(f.sub().inheritanceSources.update, f.publication.id);
    const retirements = f.store.all('job', f.tenant.id).filter((j) => j.kind === 'retire');
    assert.equal(retirements.length, 2);
    for (const job of retirements) {
      await f.worker.run(job);
      const saved = f.store.get('job', job.id);
      assert.equal(saved.status, 'succeeded', saved.error);
    }
    await f.save({ mode: 'off' });
    assert.equal(f.sub().enabled, false);
  } finally {
    f.store.close();
  }
});

// The production shape behind this test: an application switched to Keep up to date after its current
// version had already been uploaded as an update-only app without assignments. The newest app on that
// line had nothing to copy, so the current version stayed unassigned and every later version would too,
// while the older app that really carries the deployment was never retired.
test('a deployment is copied from the app that carries its assignments, and a current version already in Intune receives them', async () => {
  const f = await fixture();
  try {
    f.worker.inventory = new Inventory(f.store, f.graph, f.worker.deployment);
    f.worker.readiness = {
      claimOverride: () => ({ enabled: false }),
      assertPublish: () => ({ enabled: false }),
    };
    const app = (version, rows = []) => {
      const a = f.graph.add(f.tenant.id);
      Object.assign(a, { committedContentVersion: '1', displayVersion: version });
      f.graph.assignments.set(f.tenant.id + ':' + a.id, rows);
      return a;
    };
    const row = () => ({
      id: randomUUID(),
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: randomUUID() },
      settings: null,
    });
    // Update-only line: the fixture's app is the older version and carries the assignment; the current version is newer and has none.
    f.app.displayVersion = '1.2.2';
    const olderUpdate = f.store.put('publication', {
      ...f.publication,
      version: '1.2.2',
      createdAt: '2026-01-01T00:00:00Z',
    });
    const currentUpdate = f.store.put('publication', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      buildId: f.build.id,
      version: '1.2.3',
      updatesOnly: true,
      automatic: true,
      appId: app('1.2.3').id,
      configurationStatus: 'completed',
      createdAt: '2026-02-01T00:00:00Z',
    });
    // Installation line: already current and assigned, as it was after its own inheritance.
    const currentInstall = f.store.put('publication', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      buildId: f.build.id,
      version: '1.2.3',
      updatesOnly: false,
      appId: app('1.2.3', [row()]).id,
      configurationStatus: 'completed',
      createdAt: '2026-02-02T00:00:00Z',
    });

    const review = await f.inheritance.snapshots(f.tenant, f.recipe.id);
    const update = review.sources.find((s) => s.updatesOnly),
      install = review.sources.find((s) => !s.updatesOnly);
    assert.equal(
      update.publicationId,
      olderUpdate.id,
      'the app that carries the update deployment is its source, not the newest app',
    );
    assert.deepEqual(
      update.newerUnassigned.map((p) => p.version),
      ['1.2.3'],
      'the review names the newer app it passed over',
    );
    assert.equal(
      install.publicationId,
      currentInstall.id,
      'a newest app with assignments is still the source',
    );
    await f.save({ mode: 'current', deploymentScope: 'all', sourcesRevision: review.revision });
    assert.deepEqual(f.sub().inheritanceSources, {
      install: currentInstall.id,
      update: olderUpdate.id,
    });

    // Saving applies the policy now. The check finds the current version on both lines, uploads nothing
    // again and gives the one without assignments the deployment's assignments.
    const check = f.store
      .all('job', f.tenant.id)
      .find((j) => j.kind === 'discover' && j.status === 'queued');
    assert.ok(check, 'saving a publishing policy checks the current version straight away');
    await f.worker.run(check);
    const checked = f.store.get('job', check.id);
    assert.equal(checked.status, 'succeeded', checked.error);
    assert.equal(
      f.store.all('job', f.tenant.id).filter((j) => j.kind === 'publish').length,
      0,
      'nothing is uploaded again',
    );
    const assign = f.store.all('job', f.tenant.id).filter((j) => j.kind === 'assign');
    assert.deepEqual(
      assign.map((j) => [
        j.payload.publicationId,
        j.payload.inheritance.sourcePublicationId,
        j.payload.inheritance.line,
      ]),
      [[currentUpdate.id, olderUpdate.id, 'update']],
    );
    assert.deepEqual(checked.result.assignJobIds, [assign[0].id]);

    const request = f.graph.request;
    f.graph.request = async (t, path, method = 'GET', body, options = {}) => {
      if (path.endsWith('/assign') && method === 'POST') {
        await options.beforeWrite?.();
        f.graph.assignments.set(
          t.id + ':' + path.split('/').at(-2),
          body.mobileAppAssignments.map((a) => ({ ...structuredClone(a), id: randomUUID() })),
        );
        return {};
      }
      return request(t, path, method, body, options);
    };
    await f.worker.run(assign[0]);
    const assigned = f.store.get('job', assign[0].id);
    assert.equal(assigned.status, 'succeeded', assigned.error);
    assert.equal(
      f.graph.assignments.get(f.tenant.id + ':' + currentUpdate.appId).length,
      1,
      'the current version now carries the deployment',
    );
    assert.equal(
      f.sub().inheritanceSources.update,
      currentUpdate.id,
      'the current version is the source for the next release',
    );
    const retire = f.store.all('job', f.tenant.id).find((j) => j.kind === 'retire');
    assert.equal(retire?.payload.publicationId, olderUpdate.id);
    await f.worker.run(retire);
    const retired = f.store.get('job', retire.id);
    assert.equal(retired.status, 'succeeded', retired.error);
    assert.equal(
      f.graph.assignments.get(f.tenant.id + ':' + olderUpdate.appId).length,
      0,
      'the app that carried the deployment is retired',
    );

    // The next check has nothing left to do.
    await f.worker.run(
      f.worker.enqueue('discover', f.tenant.id, { recipeId: f.recipe.id }, 'operator'),
    );
    assert.equal(f.store.all('job', f.tenant.id).filter((j) => j.kind === 'assign').length, 1);
  } finally {
    f.store.close();
  }
});

// Catching up never runs backwards, twice, over manual assignments, or outside Keep up to date.
test('catching up assigns only a newer version, once, and never one that already has assignments', async () => {
  const f = await fixture({ now: () => Date.UTC(2026, 10, 27) });
  try {
    const current = f.store.put('publication', {
      id: randomUUID(),
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      buildId: f.build.id,
      version: '1.2.4',
      updatesOnly: true,
      automatic: true,
      appId: f.graph.add(f.tenant.id).id,
      configurationStatus: 'completed',
      createdAt: '2026-03-01T00:00:00Z',
    });
    const id = `${f.tenant.id}:${f.recipe.id}`;
    f.store.put('subscription', {
      id,
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'none',
    });
    assert.equal(
      f.inheritance.catchUp(f.tenant, f.recipe.id, current, 'automatic'),
      null,
      'upload-only policies write no assignments',
    );
    const sub = {
      id,
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'inherit',
      inheritanceSources: { update: f.publication.id },
      inheritanceBehavior: 'preserve',
      inheritancePolicyId: randomUUID(),
      inheritanceDirectoryId: f.tenant.directoryId,
      retirePreviousAssignments: true,
    };
    f.store.put('subscription', sub);
    assert.equal(
      f.inheritance.catchUp(f.tenant, f.recipe.id, f.publication, 'automatic'),
      null,
      'the source itself is never a destination',
    );
    assert.equal(
      f.inheritance.catchUp(
        f.tenant,
        f.recipe.id,
        {
          ...current,
          createdAt: '2025-01-01T00:00:00Z',
        },
        'automatic',
      ),
      null,
      'an app older than the source is not given its assignments',
    );
    assert.equal(
      f.inheritance.catchUp(
        f.tenant,
        f.recipe.id,
        {
          ...current,
          assignmentsInheritedAt: '2026-03-02T00:00:00Z',
        },
        'automatic',
      ),
      null,
    );
    assert.equal(
      f.inheritance.catchUp(f.tenant, f.recipe.id, { ...current, automatic: false }, 'automatic'),
      null,
      'a version published by hand is not assigned by automation',
    );
    f.store.put('subscription', { ...sub, paused: true });
    assert.equal(
      f.inheritance.catchUp(f.tenant, f.recipe.id, current, 'automatic'),
      null,
      'paused updates write nothing',
    );
    f.store.put('subscription', sub);
    f.store.put('inventory', {
      id: f.tenant.id,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      apps: [{ id: current.appId, assigned: true }],
    });
    assert.equal(
      f.inheritance.catchUp(f.tenant, f.recipe.id, current, 'automatic'),
      null,
      'an app assigned by hand is left alone',
    );
    f.store.put('inventory', {
      id: f.tenant.id,
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      apps: [{ id: current.appId, assigned: false }],
    });
    const first = f.inheritance.catchUp(f.tenant, f.recipe.id, current, 'automatic');
    assert.equal(first.kind, 'assign');
    assert.equal(first.payload.inheritance.sourcePublicationId, f.publication.id);
    assert.equal(
      f.inheritance.catchUp(f.tenant, f.recipe.id, current, 'automatic')?.id,
      first.id,
      'a second check returns the same queued job',
    );
    assert.equal(f.store.all('job', f.tenant.id).filter((j) => j.kind === 'assign').length, 1);
  } finally {
    f.store.close();
  }
});

test('an already current Install deployment does not suppress a missing Update upload or create duplicate attempts', async () => {
  const f = await fixture();
  try {
    await f.save({ mode: 'upload' });
    const targets = [
      { updatesOnly: false, published: { appId: 'current-install' } },
      { updatesOnly: true, published: null },
    ];
    const queued = f.worker.queueAutomaticUploads(
      f.tenant,
      f.recipe,
      f.build,
      targets,
      'automatic',
    );
    assert.equal(queued.length, 1);
    assert.equal(queued[0].payload.updatesOnly, true);
    assert.equal(
      f.worker.queueAutomaticUploads(f.tenant, f.recipe, f.build, targets, 'automatic').length,
      0,
    );
    f.store.put('job', { ...queued[0], status: 'failed', uploadAttempted: true });
    assert.equal(
      f.worker.queueAutomaticUploads(f.tenant, f.recipe, f.build, targets, 'automatic').length,
      0,
      'an uncertain upload is reconciled before creating another object',
    );
  } finally {
    f.store.close();
  }
});

test('single-source recommendation uses the newest publication with assignment evidence', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await packageRevisionFixture();
  t.after(() => f.store.close());
  const older = f.publication;
  const newer = f.store.put('publication', {
    ...older,
    id: randomUUID(),
    appId: randomUUID(),
    createdAt: new Date().toISOString(),
  });
  f.store.put('publication', { ...older, createdAt: new Date(Date.now() - 1000).toISOString() });
  f.store.put('inventory', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    complete: true,
    checkedAt: new Date().toISOString(),
    apps: [
      { id: older.appId, assignmentKnown: true, assigned: true },
      { id: newer.appId, assignmentKnown: true, assigned: false },
    ],
  });
  const policies = new UpdatePolicies(f.store, {});
  assert.equal(policies.view(f.tenant, older.recipeId).recommendedSourceId, older.id);
});

test('pending WinGet permits policy saves and resumes, leaving the check due', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 1) });
  const f = await fixture();
  t.after(() => f.store.close());
  f.store.put('recipe', { ...f.recipe, source: 'winget', wingetId: 'Fixture.Editor' });
  f.worker.catalogue = { wingetPending: true };
  const saved = await f.save({ mode: 'upload' });
  assert.equal(saved.checkDeferred, true);
  f.store.put('subscription', {
    ...f.sub(),
    paused: true,
    lastCheckedAt: new Date().toISOString(),
  });
  const result = f.policies.pause(
    f.tenant,
    f.recipe.id,
    { paused: false, expectedUpdatedAt: f.sub().updatedAt },
    'operator',
  );
  assert.equal(result.checkDeferred, true);
  assert.equal(f.sub().paused, false);
  assert.equal(f.sub().lastCheckedAt, undefined);
  assert.equal(f.discoveries.length, 0);
  assert.throws(() => f.worker.queueDiscovery(f.tenant.id, f.recipe.id, {}, 'operator'), {
    status: 409,
  });
});
