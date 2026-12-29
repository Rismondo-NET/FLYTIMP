import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { browserSource, consoleBadgeSource, consoleFormatSource } from './browser-source.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { FakeDeploymentGraph, fixturePublicationScripts } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';
import { discoveryKey } from '../server/domain.js';
import { guidedDeploymentRefusals } from '../server/guided-deployment.js';

async function fixture(now = undefined) {
  const graph = new FakeDeploymentGraph(),
    c = createApplication({
      dataDir: tempDir('guided-api-'),
      password: 'Guided test password 2026',
      graph,
      now,
    });
  const tenant = c.store.put('tenant', {
      ...c.store.get('tenant', 'local'),
      id: 'customer',
      name: 'Customer',
      directoryId: randomUUID(),
    }),
    recipe = c.store.put('recipe', {
      ...c.store.all('recipe', 'local')[0],
      id: randomUUID(),
      tenantId: tenant.id,
    });
  c.store.put('tenant', { ...tenant, id: 'other', directoryId: randomUUID() });
  c.store.put('user', {
    id: 'viewer',
    name: 'Viewer',
    role: 'viewer',
    tenantIds: [tenant.id],
    passwordHash: passwordHash('Viewer password 2026'),
  });
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body, headers) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = async (username = 'admin', password = 'Guided test password 2026') => {
    const r = await api('/login', 'POST', { username, password });
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  await login();
  return {
    ...c,
    graph,
    tenant,
    recipe,
    api,
    login,
    close: async () => {
      await new Promise((r) => server.close(r));
      c.store.close();
    },
  };
}

test('open workflows protect the reviewed subscription from policy, pause, legacy and profile-ring changes', async (t) => {
  const now = () => Date.parse('2026-10-25T10:00:00Z'),
    f = await fixture(now);
  t.after(() => f.close());
  const base = `/tenants/${f.tenant.id}/recipes/${f.recipe.id}`,
    sub = f.store.put('subscription', {
      id: `${f.tenant.id}:${f.recipe.id}`,
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      enabled: true,
      autoBuild: false,
      autoPublish: false,
      assignmentMode: 'none',
      paused: false,
      updatePurpose: 'follow',
    }),
    guided = f.worker.guidedDeployment;
  for (const status of ['active', 'attention']) {
    const flow = f.store.put('deploymentFlow', {
      id: 'open-companion',
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      recipeName: f.recipe.name,
      companionPhase: true,
      status,
      revision: guided.context(f.tenant.id, f.recipe.id).revision,
    });
    const { data: view } = await f.api(`${base}/update-policy`);
    assert.equal(view.deploymentBlocker?.flowId, flow.id);
    for (const [suffix, method, body] of [
      ['/update-policy', 'PUT', { mode: 'off', expectedUpdatedAt: sub.updatedAt }],
      ['/update-policy', 'PUT', { mode: 'off', expectedUpdatedAt: '2026-10-25T09:00:00Z' }],
      ['/update-policy/pause', 'POST', { paused: true, expectedUpdatedAt: sub.updatedAt }],
      ['/update-policy/pause', 'POST', { paused: true, expectedUpdatedAt: '2026-10-25T09:00:00Z' }],
      ['/subscription', 'PUT', { enabled: true, autoBuild: true, autoPublish: false }],
      ['/rings', 'PUT', { rings: null }],
    ]) {
      const { status, data } = await f.api(base + suffix, method, body);
      assert.equal(status, 409, suffix);
      assert.equal(data.code, 'DEPLOYMENT_IN_PROGRESS', suffix);
      assert.match(
        data.error,
        /Add update-only companion.*finish|Add update-only companion.*Finish/,
      );
      assert.match(data.error, /Deployment progress/);
      assert.deepEqual(f.store.get('subscription', sub.id, f.tenant.id), sub);
      assert.deepEqual(f.store.get('deploymentFlow', flow.id, f.tenant.id), flow);
      assert.doesNotThrow(() => guided.guard(flow));
    }
  }
  assert.equal(f.store.all('job', f.tenant.id).length, 0);
  const noChange = await f.api(`${base}/update-policy/pause`, 'POST', {
    paused: false,
    expectedUpdatedAt: sub.updatedAt,
  });
  assert.equal(noChange.status, 200);
  assert.doesNotThrow(() =>
    guided.guard(f.store.get('deploymentFlow', 'open-companion', f.tenant.id)),
  );

  const otherRecipe = f.store.put('recipe', {
    ...f.recipe,
    id: randomUUID(),
    profileName: 'Independent profile',
    isDefaultProfile: false,
  });
  const unrelated = await f.api(
    `/tenants/${f.tenant.id}/recipes/${otherRecipe.id}/update-policy`,
    'PUT',
    {
      mode: 'check',
      expectedUpdatedAt: null,
    },
  );
  assert.equal(unrelated.status, 200);
  const rings = await f.api(`/tenants/${f.tenant.id}/rings`, 'PUT', [
    {
      name: 'Pilot',
      target: 'allDevices',
      intent: 'required',
      delayHours: 0,
      requireApproval: false,
      deadlineDays: 0,
    },
  ]);
  assert.equal(rings.status, 200, JSON.stringify(rings.data));
  const cancel = await f.api(
    `/tenants/${f.tenant.id}/deployment-flows/open-companion/cancel`,
    'POST',
    {},
  );
  assert.equal(cancel.status, 200);
  assert.equal(
    (await f.api(`${base}/update-policy`, 'PUT', { mode: 'off', expectedUpdatedAt: sub.updatedAt }))
      .status,
    200,
  );
});

test(
  'a policy save rechecks workflow ownership after reviewing Intune sources',
  { timeout: 60000 },
  async (t) => {
    const f = await fixture(() => Date.parse('2026-10-25T10:00:00Z')),
      reviewing = Promise.withResolvers(),
      finishReview = Promise.withResolvers();
    f.worker.assignmentInheritance.configureAll = async () => {
      reviewing.resolve();
      return finishReview.promise;
    };
    const pending = f.api(`/tenants/${f.tenant.id}/recipes/${f.recipe.id}/update-policy`, 'PUT', {
      mode: 'current',
      deploymentScope: 'all',
      sourcesRevision: 'reviewed-sources',
      expectedUpdatedAt: null,
    });
    t.after(async () => {
      finishReview.resolve({ inheritancePolicyId: 'new-policy' });
      await pending;
      await f.close();
    });
    await reviewing.promise;
    const flow = f.store.put('deploymentFlow', {
      id: 'opened-during-review',
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      status: 'active',
      revision: f.worker.guidedDeployment.context(f.tenant.id, f.recipe.id).revision,
    });
    finishReview.resolve({ inheritancePolicyId: 'new-policy' });
    const { status, data } = await pending;
    assert.equal(status, 409);
    assert.equal(data.code, 'DEPLOYMENT_IN_PROGRESS');
    assert.equal(f.store.get('subscription', `${f.tenant.id}:${f.recipe.id}`), null);
    assert.deepEqual(f.store.get('deploymentFlow', flow.id, f.tenant.id), flow);
  },
);

test('a cancelled workflow retains its stopping reason and reports a later delivery on the same line', async (t) => {
  const now = () => Date.parse('2026-10-25T10:00:00Z'),
    f = await fixture(now),
    base = `/tenants/${f.tenant.id}`;
  t.after(() => f.close());
  const flow = f.store.put('deploymentFlow', {
    id: 'stopped-companion',
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    companionPhase: true,
    status: 'attention',
    code: 'REVIEW_STALE',
    error: 'Reviewed application settings changed.',
  });
  const build = f.store.put('build', {
    id: 'reviewed-package',
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    release: { version: '2.0' },
  });
  const job = f.store.put('job', {
    id: 'unstarted-upload',
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'failed',
    error: 'Deployment is no longer active.',
    finishedAt: '2026-10-25T09:45:00Z',
    uploadAttempted: false,
    payload: { guidedId: flow.id, recipeId: f.recipe.id, buildId: build.id, updatesOnly: true },
  });
  const basePublication = {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    directoryId: f.tenant.directoryId,
    appId: randomUUID(),
    version: '2.0',
    createdAt: '2026-10-25T09:55:00Z',
    configurationStatus: 'completed',
    updatesOnly: true,
  };
  for (const row of [
    { id: 'wrong-line', updatesOnly: false },
    { id: 'wrong-profile', recipeId: 'other-recipe' },
    { id: 'older-version', version: '1.9' },
    { id: 'earlier-delivery', createdAt: '2026-10-25T09:30:00Z' },
    { id: 'other-directory', directoryId: randomUUID() },
    { id: 'unconfigured', configurationStatus: 'pending' },
    { id: 'deleted', deletedAt: '2026-10-25T09:56:00Z' },
  ])
    f.store.put('publication', { ...basePublication, ...row });

  const { data: done } = await f.api(`${base}/deployment-flows/${flow.id}/cancel`, 'POST', {});
  assert.equal(done.stoppedError, flow.error);
  assert.equal(done.stoppedCode, flow.code);
  const read = () => f.api(`${base}/jobs/${job.id}`);
  const { data: stopped } = await read();
  assert.equal(stopped.retryWorkflow, 'deployment workflow');
  assert.deepEqual(stopped.deploymentWorkflow, {
    status: 'cancelled',
    stoppedError: flow.error,
    stoppedCode: flow.code,
  });
  assert.equal(stopped.laterDelivery, undefined);
  const refusal = await f.api(`${base}/jobs/${job.id}/retry`, 'POST', {});
  assert.ok(refusal.status >= 400);
  assert.match(refusal.data.error, /Continue this job from its deployment workflow/);

  f.store.put('publication', { ...basePublication, id: 'later-publication' });
  const { data: delivered } = await read();
  assert.deepEqual(delivered.laterDelivery, { application: f.recipe.name, version: '2.0' });
  let dialog = '';
  const browser = vm.createContext({
    state: { tenant: f.tenant, job: [delivered], build: [], recipe: [f.recipe] },
    currentUser: { role: 'admin' },
    tenantId: f.tenant.id,
    esc: String,
    date: String,
    recipeName: () => f.recipe.name,
    modal: (html) => (dialog = html),
    closeModal() {},
    $: (selector) => (selector === '#job-done' ? {} : null),
  });
  vm.runInContext(
    [
      consoleBadgeSource,
      consoleFormatSource,
      ...['installation-context-ui.js', 'publisher-trust-ui.js', 'job-ui.js'].map(browserSource),
      'showJobDetails(state.job[0].id, true)',
    ].join('\n'),
    browser,
  );
  assert.match(dialog, /was delivered afterwards/);
  assert.match(dialog, /id="job-dismiss" class="primary"/);
  assert.doesNotMatch(dialog, /id="job-retry|Back to deployment/);
  const anotherJob = f.store.put('job', { ...job, id: 'another-stopped-upload' });
  const scans = t.mock.method(f.store, 'all');
  const { data: activity } = await f.api(`${base}/jobs/activity`);
  for (const id of [job.id, anotherJob.id])
    assert.deepEqual(
      activity.jobs.find((row) => row.id === id).laterDelivery,
      delivered.laterDelivery,
    );
  assert.equal(
    scans.mock.calls.filter(
      ({ arguments: [kind, tenant] }) => kind === 'publication' && tenant === f.tenant.id,
    ).length,
    1,
  );
});

test('job reads identify a legacy delivery deferral from its server code', async (t) => {
  const f = await fixture(() => Date.parse('2026-10-25T10:00:00Z'));
  t.after(() => f.close());
  const job = f.store.put('job', {
    id: 'legacy-delivery-deferral',
    tenantId: f.tenant.id,
    kind: 'build',
    status: 'queued',
    code: 'WRITE_POLICY_PAUSED',
    message: 'Updates are paused.',
    notBefore: '2026-10-25T10:01:00Z',
  });
  const base = `/tenants/${f.tenant.id}/jobs`;
  const { data: detail } = await f.api(`${base}/${job.id}`);
  assert.equal(detail.deliveryDeferred, true);
  assert.equal(detail.message, job.message);
  assert.equal(detail.notBefore, job.notBefore);
  const { data: activity } = await f.api(`${base}/activity`);
  assert.equal(activity.jobs.find((row) => row.id === job.id).deliveryDeferred, true);
});

test('recovery and Intune deletion cannot change an open companion’s reviewed policy', async (t) => {
  const now = () => Date.parse('2026-10-25T10:00:00Z'),
    f = await fixture(now),
    base = `/tenants/${f.tenant.id}`,
    app = f.graph.add(f.tenant.id);
  t.after(() => f.close());
  const publication = f.store.put('publication', {
    id: 'available-source',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    appId: app.id,
    version: '1.0',
  });
  const sub = f.store.put('subscription', {
    id: `${f.tenant.id}:${f.recipe.id}`,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoPublish: true,
    paused: false,
    assignmentMode: 'inherit',
    inheritFromPublicationId: publication.id,
  });
  f.store.put('deploymentFlow', {
    id: 'protected-companion',
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    status: 'attention',
    companionPhase: true,
    revision: f.worker.guidedDeployment.context(f.tenant.id, f.recipe.id).revision,
  });
  const recovery = { recipeId: f.recipe.id, mode: 'pause' };
  const { data: review } = await f.api(`${base}/retention-recovery/preview`, 'POST', recovery);
  const pause = await f.api(`${base}/retention-recovery/recover`, 'POST', {
    ...recovery,
    confirm: true,
    revision: review.revision,
  });
  assert.equal(pause.status, 409);
  assert.equal(pause.data.code, 'DEPLOYMENT_IN_PROGRESS');
  assert.equal(f.store.all('lifecycleJob', f.tenant.id).length, 0);

  const { data: deletion } = await f.api(`${base}/deployments/${app.id}/deletion`);
  const remove = await f.api(`${base}/deployments/${app.id}`, 'DELETE', {
    confirmAppId: app.id,
    disableAutoPublish: true,
    revision: deletion.revision,
  });
  assert.equal(remove.status, 409);
  assert.equal(remove.data.code, 'DEPLOYMENT_IN_PROGRESS');
  assert.equal(f.store.all('appRemoval', f.tenant.id).length, 0);
  assert.deepEqual(f.store.get('subscription', sub.id, f.tenant.id), sub);
  assert.deepEqual(f.graph.writes, []);
});

test('guided API rejects Available with future same before creating any flow', async () => {
  const f = await fixture();
  try {
    const preview = await f.api(`/tenants/customer/deployment-flows/preview/${f.recipe.id}`),
      body = {
        recipeId: f.recipe.id,
        revision: preview.data.revision,
        requestId: randomUUID(),
        purpose: 'available',
        assignment: { target: 'allUsers', intent: 'available' },
        future: 'same',
      },
      result = await f.api('/tenants/customer/deployment-flows', 'POST', body);
    assert.equal(result.status, 400);
    assert.match(result.data.error, /Available|available/);
    assert.deepEqual(result.data, {
      error: result.data.error,
      code: 'VALIDATION_FAILED',
      created: false,
    });
    assert.equal(f.store.all('deploymentFlow').length, 0);
  } finally {
    await f.close();
  }
});

test('rollout preview and submit agree and remain scoped to authorized customers and recipes', async () => {
  const f = await fixture();
  try {
    const path = `/tenants/customer/deployment-flows/preview/${f.recipe.id}`;
    assert.equal((await f.api(path)).data.deploymentBlocker, null);
    f.store.put('rollout', { tenantId: 'other', recipeId: f.recipe.id, status: 'active' });
    f.store.put('rollout', { tenantId: 'customer', recipeId: randomUUID(), status: 'paused' });
    assert.equal((await f.api(path)).data.deploymentBlocker, null);
    for (const status of ['active', 'paused']) {
      const rollout = f.store.put('rollout', {
        tenantId: 'customer',
        recipeId: f.recipe.id,
        status,
      });
      const preview = await f.api(path);
      assert.equal(preview.status, 200);
      assert.match(preview.data.deploymentBlocker, /Finish or cancel.*update-ring rollout/);
      const result = await f.api('/tenants/customer/deployment-flows', 'POST', {
        recipeId: f.recipe.id,
        revision: preview.data.revision,
        requestId: randomUUID(),
        purpose: 'upload',
        future: 'keep',
      });
      assert.equal(result.status, 409);
      assert.equal(result.data.error, preview.data.deploymentBlocker);
      assert.deepEqual(result.data, {
        error: result.data.error,
        code: 'DEPLOYMENT_BLOCKED',
        created: false,
      });
      assert.equal(f.store.all('deploymentFlow').length, 0);
      f.store.put('rollout', { ...rollout, status: 'completed' });
      assert.equal((await f.api(path)).data.deploymentBlocker, null);
    }
    assert.equal(
      (await f.api(`/tenants/other/deployment-flows/preview/${f.recipe.id}`)).status,
      409,
    );
    await f.login('viewer', 'Viewer password 2026');
    assert.equal((await f.api(path)).status, 200);
    assert.equal(
      (await f.api(`/tenants/other/deployment-flows/preview/${f.recipe.id}`)).status,
      404,
    );
    await f.api('/logout', 'POST', {});
    assert.equal((await f.api(path)).status, 401);
  } finally {
    await f.close();
  }
});

test('preview reports the same lifecycle conflicts as submitting a new deployment', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await fixture();
  t.after(() => f.close());
  const path = `/tenants/customer/deployment-flows/preview/${f.recipe.id}`;
  for (const [kind, record, message] of [
    ['versionTransition', { status: 'active', steps: [] }, /version transition/],
    [
      'desiredPlan',
      { status: 'planned', expiresAt: '2026-11-26T00:00:00Z' },
      /desired configuration/,
    ],
    ['lifecycleJob', { kind: 'retention', status: 'planned' }, /retention plan/],
    ['intuneConfigurationOperation', { status: 'pending', steps: [] }, /Intune configuration/],
    [
      'job',
      {
        kind: 'publish',
        status: 'queued',
        payload: { recipeId: f.recipe.id, replacement: { appId: randomUUID() } },
      },
      /package update/,
    ],
  ]) {
    const blocker = f.store.put(kind, {
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      recipeId: f.recipe.id,
      ...record,
    });
    const preview = await f.api(path);
    const result = await f.api('/tenants/customer/deployment-flows', 'POST', {
      recipeId: f.recipe.id,
      revision: preview.data.revision,
      requestId: randomUUID(),
      purpose: 'upload',
    });
    assert.equal(result.status, 409, kind);
    assert.match(result.data.error, message);
    assert.equal(preview.status, 200, kind);
    assert.equal(preview.data.deploymentBlocker, result.data.error, kind);
    f.store.remove(kind, blocker.id);
  }
  assert.equal((await f.api(path)).data.deploymentBlocker, null);
  // A stopped package update that never staged content no longer holds the recipe.
  const stopped = f.store.put('job', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    kind: 'publish',
    status: 'failed',
    payload: { recipeId: f.recipe.id, replacement: { appId: randomUUID() } },
  });
  assert.equal((await f.api(path)).data.deploymentBlocker, null);
  f.store.remove('job', stopped.id);
  assert.equal(f.store.all('deploymentFlow').length, 0);
});

test('a rollout appearing after preview refuses before saving any flow with definitive refusal codes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 15, 12) });
  const f = await fixture();
  try {
    const path = `/tenants/customer/deployment-flows/preview/${f.recipe.id}`;
    const preview = await f.api(path);
    assert.equal(preview.data.deploymentBlocker, null);
    const body = {
      recipeId: f.recipe.id,
      revision: preview.data.revision,
      requestId: randomUUID(),
      purpose: 'upload',
      future: 'keep',
    };
    const rollout = f.store.put('rollout', {
      tenantId: 'customer',
      recipeId: f.recipe.id,
      status: 'paused',
    });
    const blocked = await f.api('/tenants/customer/deployment-flows', 'POST', body);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, 'DEPLOYMENT_BLOCKED');
    assert.match(blocked.data.error, /Finish or cancel.*update-ring rollout/);
    assert.equal(f.store.all('deploymentFlow').length, 0);
    assert.equal(f.store.all('job').length, 0);

    const stale = await f.api('/tenants/customer/deployment-flows', 'POST', {
      ...body,
      revision: '0'.repeat(64),
    });
    assert.equal(stale.status, 409);
    assert.deepEqual(stale.data, { error: stale.data.error, code: 'REVIEW_STALE', created: false });
    assert.equal(f.store.all('deploymentFlow').length, 0);

    f.store.put('rollout', { ...rollout, status: 'completed' });
    const started = await f.api('/tenants/customer/deployment-flows', 'POST', body);
    assert.equal(started.status, 202, JSON.stringify(started.data));
    f.store.put('rollout', { ...rollout, status: 'active' });
    const repeat = await f.api('/tenants/customer/deployment-flows', 'POST', body);
    assert.equal(repeat.status, 202);
    assert.equal(repeat.data.id, started.data.id);
    const changed = await f.api('/tenants/customer/deployment-flows', 'POST', {
      ...body,
      future: 'manual',
    });
    assert.equal(changed.status, 409);
    assert.deepEqual(changed.data, {
      error: changed.data.error,
      code: 'VALIDATION_FAILED',
      created: false,
    });
    assert.equal(f.store.all('deploymentFlow').length, 1);
  } finally {
    await f.close();
  }
});
test('guided API enforces roles, recipe scope, idempotency and cancellation', async () => {
  const f = await fixture();
  try {
    const preview = await f.api(`/tenants/customer/deployment-flows/preview/${f.recipe.id}`);
    assert.equal(preview.status, 200);
    const body = {
      recipeId: f.recipe.id,
      revision: preview.data.revision,
      requestId: randomUUID(),
      purpose: 'available',
      assignment: { target: 'allUsers', intent: 'available' },
      future: 'keep',
    };
    const started = await f.api('/tenants/customer/deployment-flows', 'POST', body);
    assert.equal(started.status, 202, JSON.stringify(started.data));
    assert.equal(
      (await f.api('/tenants/customer/deployment-flows', 'POST', body)).data.id,
      started.data.id,
    );
    assert.equal(
      (await f.api(`/tenants/other/deployment-flows/preview/${f.recipe.id}`)).status,
      409,
    );
    assert.equal(
      (await f.api(`/tenants/other/deployment-flows/${started.data.id}/cancel`, 'POST', {})).status,
      409,
    );
    await f.login('viewer', 'Viewer password 2026');
    assert.equal((await f.api('/tenants/customer/deployment-flows')).status, 200);
    assert.equal((await f.api('/tenants/other/deployment-flows')).status, 404);
    assert.equal(
      (await f.api(`/tenants/customer/deployment-flows/${started.data.id}/cancel`, 'POST', {}))
        .status,
      403,
    );
    assert.equal((await f.api('/tenants/customer/deployment-flows', 'POST', body)).status, 403);
    await f.login();
    assert.equal(
      (await f.api(`/tenants/customer/deployment-flows/${started.data.id}/cancel`, 'POST', {})).data
        .status,
      'cancelled',
    );
  } finally {
    await f.close();
  }
});
test('upload discovery links only one matching committed app in the correct customer and never uploads a replacement', async () => {
  let clock = Date.parse('2026-11-27T12:00:00Z');
  const f = await fixture(() => clock);
  try {
    const build = f.store.put('build', {
        tenantId: 'customer',
        recipeId: f.recipe.id,
        recipe: f.recipe,
        ...fixturePublicationScripts().hashes,
        release: { version: '1.0' },
      }),
      key = randomUUID(),
      job = f.store.put('job', {
        tenantId: 'customer',
        kind: 'publish',
        status: 'failed',
        uploadAttempted: true,
        payload: {
          recipeId: f.recipe.id,
          buildId: build.id,
          publicationKey: key,
          updatesOnly: true,
          overrideId: 'fixture-override',
        },
      });
    const path = `/tenants/customer/jobs/${job.id}/find-upload`;
    const wrong = f.graph.add('other');
    Object.assign(wrong, {
      notes: 'PackageFactoryConsole publication=' + key,
      committedContentVersion: '1',
    });
    const waiting = await f.api(path, 'POST', {});
    assert.equal(waiting.status, 409);
    assert.equal(waiting.data.code, 'UPLOAD_RECONCILING');
    assert.match(waiting.data.error, /Checking Intune/);
    assert.equal(f.store.get('job', job.id).uploadAttempted, true);
    assert.equal(
      f.store.get('job', job.id).uploadReconciliation.notBefore,
      '2026-11-27T12:15:00.000Z',
    );
    const state = await f.api('/tenants/customer/state');
    const summary = state.data.job.find((row) => row.id === job.id);
    assert.equal(summary.payload.hasValidationOverride, true);
    assert.equal(summary.payload.updatesOnly, true);
    assert.equal(summary.payload.overrideId, undefined);
    clock += 15 * 60_000;
    assert.equal((await f.api(path, 'POST', {})).status, 400);
    assert.equal(f.store.get('job', job.id).uploadAttempted, false);
    assert.equal(f.store.all('publication').length, 0);
    const retried = await f.api(`/tenants/customer/jobs/${job.id}/retry`, 'POST', {});
    assert.equal(retried.status, 202, JSON.stringify(retried.data));
    assert.equal(retried.data.payload.publicationKey, key);
    const retry = f.store.put('job', {
      ...f.store.get('job', retried.data.id),
      status: 'failed',
      uploadAttempted: true,
    });
    const retryPath = `/tenants/customer/jobs/${retry.id}/find-upload`;
    const app = f.graph.add('customer');
    app.notes = 'PackageFactoryConsole publication=' + key;
    assert.equal((await f.api(retryPath, 'POST', {})).status, 400);
    assert.equal(f.store.get('job', retry.id).status, 'failed');
    app.committedContentVersion = '1';
    const duplicate = f.graph.add('customer');
    duplicate.notes = app.notes;
    assert.equal((await f.api(retryPath, 'POST', {})).status, 400);
    f.graph.appsByTenant.delete('customer:' + duplicate.id);
    // Content is committed, but this lost upload is only safe to adopt after both rules match.
    Object.assign(app, fixturePublicationScripts().rules);
    assert.match((await f.api(retryPath, 'POST', {})).data.error, /update eligibility/);
    assert.equal(f.store.all('publication').length, 0);
    Object.assign(app, fixturePublicationScripts({}, true).rules);
    app.requirementRules[0].detectionValue = 'True';
    const linked = await f.api(retryPath, 'POST', {});
    assert.equal(linked.status, 200, JSON.stringify(linked.data));
    assert.equal(linked.data.appId, app.id);
    assert.equal(linked.data.contentVersion, '1');
    assert.equal(f.store.get('publication', key).publishedDetectionSha256, build.detectionSha256);
    assert.equal(f.store.get('job', retry.id).result.publicationId, key);
    assert.equal(f.store.get('job', job.id).status, 'recovered');
    assert.equal(f.store.all('job').length, 2);
    assert.equal(f.graph.writes.filter((w) => w.method === 'POST').length, 0);
  } finally {
    await f.close();
  }
});

test('scheduler timestamps leave a review valid and concurrent starts receive a definite refusal', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await fixture();
  t.after(() => f.close());
  const path = '/tenants/customer/deployment-flows';
  const sub = f.store.put('subscription', {
    id: `customer:${f.recipe.id}`,
    tenantId: 'customer',
    recipeId: f.recipe.id,
    enabled: true,
  });
  const preview = (await f.api(`${path}/preview/${f.recipe.id}`)).data;
  t.mock.timers.tick(1000);
  f.store.put('subscription', { ...sub, lastCheckedAt: new Date().toISOString() });
  const body = {
    recipeId: f.recipe.id,
    revision: preview.revision,
    requestId: randomUUID(),
    purpose: 'upload',
  };
  assert.equal((await f.api(path, 'POST', body)).status, 202);
  const refused = await f.api(path, 'POST', { ...body, requestId: randomUUID() });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.data, {
    error: refused.data.error,
    code: 'IN_PROGRESS',
    created: false,
  });
  assert.equal(f.store.all('deploymentFlow').length, 1);
});

test('one-time deployment checks the reviewed release before saving and after discovery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await fixture();
  t.after(() => f.close());
  const path = '/tenants/customer/deployment-flows';
  const release = f.store.put('release', {
    id: `customer:${f.recipe.id}`,
    tenantId: 'customer',
    recipeId: f.recipe.id,
    discoveryKey: discoveryKey(f.recipe),
    version: '3.7.4',
    uri: 'https://example.com/installer.exe',
  });
  const preview = (await f.api(`${path}/preview/${f.recipe.id}`)).data;
  assert.deepEqual(preview.release, {
    version: '3.7.4',
    sourceIdentity: preview.release?.sourceIdentity,
  });
  assert.match(preview.release.sourceIdentity, /^[a-f0-9]{64}$/);
  assert.equal(preview.defaultFuture, 'keep-up-to-date');
  const body = {
    recipeId: f.recipe.id,
    revision: preview.revision,
    requestId: randomUUID(),
    purpose: 'upload',
    future: 'manual',
    releaseVersion: '3.7.4',
  };
  const wrongVersion = await f.api(path, 'POST', { ...body, releaseVersion: '3.7.3' });
  assert.equal(wrongVersion.status, 409);
  assert.equal(wrongVersion.data.code, 'RELEASE_CHANGED');
  f.store.put('release', { ...release, uri: 'https://example.com/changed.exe' });
  const sameVersion = await f.api(path, 'POST', body);
  assert.equal(sameVersion.status, 409);
  assert.equal(sameVersion.data.code, 'RELEASE_CHANGED');
  f.store.put('release', { ...release, version: '3.7.5' });
  const refused = await f.api(path, 'POST', body);
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.data, {
    error: refused.data.error,
    code: 'RELEASE_CHANGED',
    created: false,
  });
  assert.equal(f.store.all('deploymentFlow').length, 0);
  f.store.put('release', release);
  const legacyBody = { ...body };
  delete legacyBody.releaseVersion;
  assert.equal((await f.api(path, 'POST', legacyBody)).status, 202);
  await f.worker.guidedDeployment.tick();
  const job = f.store.all('job')[0];
  assert.equal(job.kind, 'discover');
  f.store.put('release', { ...release, version: '3.7.5', checkedBy: job.id });
  f.store.put('job', { ...job, status: 'succeeded' });
  await f.worker.guidedDeployment.tick();
  const detail = await f.api(`${path}/${body.requestId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.status, 'attention');
  assert.equal(detail.data.code, 'RELEASE_CHANGED');
  assert.equal(detail.data.recovery, 'review');
  assert.equal(f.store.get('deploymentFlow', body.requestId).recovery, 'review');
  assert.match(detail.data.error, /review/i);
  assert.deepEqual(detail.data.jobs, [job.id]);
  assert.deepEqual(detail.data.tasks, [{ id: job.id, kind: 'discover', status: 'succeeded' }]);
  assert.equal(f.store.all('job').length, 1);
});

test('guided flow history pages by ID and only detail expands child jobs', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await fixture();
  t.after(() => f.close());
  const path = '/tenants/customer/deployment-flows';
  const job = f.store.put('job', {
    tenantId: 'customer',
    kind: 'build',
    status: 'succeeded',
    payload: {},
  });
  const flows = Array.from({ length: 3 }, (_, i) =>
    f.store.put('deploymentFlow', {
      tenantId: 'customer',
      recipeId: f.recipe.id,
      status: i === 1 ? 'attention' : 'completed',
      jobs: [job.id],
      recovery: i === 1 ? 'verify' : undefined,
      step: 'build',
      createdAt: new Date(Date.UTC(2026, 10, 25, i)).toISOString(),
    }),
  );
  const originalGet = f.store.get.bind(f.store);
  const reads = t.mock.method(f.store, 'get', (kind, ...args) => {
    assert.notEqual(kind, 'job', 'list must not load child jobs');
    return originalGet(kind, ...args);
  });
  const first = await f.api(`${path}?limit=2`);
  assert.deepEqual(
    first.data.map(({ id }) => id),
    [flows[2].id, flows[1].id],
  );
  assert.ok(first.data.every((flow) => !Object.hasOwn(flow, 'tasks')));
  assert.deepEqual(
    first.data.map(({ jobs, recovery }) => ({ jobs, recovery })),
    [
      { jobs: [job.id], recovery: null },
      { jobs: [job.id], recovery: 'verify' },
    ],
  );
  const next = await f.api(`${path}?limit=2&before=${flows[1].id}`);
  assert.deepEqual(
    next.data.map(({ id }) => id),
    [flows[0].id],
  );
  assert.equal((await f.api(path)).data.length, 3);
  reads.mock.restore();
  const detail = await f.api(`${path}/${flows[2].id}`);
  assert.deepEqual(detail.data.tasks, [{ id: job.id, kind: 'build', status: 'succeeded' }]);
  assert.equal((await f.api(`/tenants/other/deployment-flows/${flows[2].id}`)).status, 404);
});

test('early guided POST refusals use the same response shape when mounted before auth and parsing', () => {
  const req = { method: 'POST', path: '/api/tenants/customer/deployment-flows' };
  const res = { statusCode: 403, json: (body) => body };
  guidedDeploymentRefusals(req, res, () => {});
  assert.deepEqual(res.json({ error: 'Invalid request token' }), {
    error: 'Invalid request token',
    code: 'VALIDATION_FAILED',
    created: false,
  });
  res.statusCode = 202;
  assert.deepEqual(res.json({ id: 'flow' }), { id: 'flow' });
});

test('guided POST formats parser, session and CSRF refusals before creating work', async (t) => {
  const f = await fixture(() => Date.UTC(2026, 10, 27));
  t.after(() => f.close());
  const path = '/tenants/customer/deployment-flows';
  for (const [status, body, headers] of [
    [400, '{', {}],
    [401, {}, { cookie: '' }],
    [403, {}, { 'x-csrf-token': 'wrong' }],
  ]) {
    const result = await f.api(path, 'POST', body, headers);
    assert.equal(result.status, status);
    assert.ok(result.data.error);
    assert.deepEqual(result.data, {
      error: result.data.error,
      code: status === 401 ? 'SESSION_INVALID' : 'VALIDATION_FAILED',
      created: false,
    });
  }
  assert.equal(f.store.all('deploymentFlow').length, 0);
  assert.equal(f.store.all('job').length, 0);
});

test('guided follow-latest builds the current Evergreen release after discovery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await fixture();
  t.after(() => f.close());
  const path = '/tenants/customer/deployment-flows';
  const recipe = f.store.put('recipe', {
    ...f.recipe,
    source: 'evergreen',
    evergreenName: 'FixtureApp',
  });
  const release = f.store.put('release', {
    id: 'customer:' + recipe.id,
    tenantId: 'customer',
    recipeId: recipe.id,
    discoveryKey: discoveryKey(recipe),
    version: '3.7.4',
    type: 'msi',
    architecture: 'x64',
    uri: 'https://example.com/installer.msi',
  });
  const preview = (await f.api(path + '/preview/' + recipe.id)).data;
  f.store.put('release', { ...release, version: '3.7.5' });
  const body = {
    recipeId: recipe.id,
    revision: preview.revision,
    requestId: randomUUID(),
    purpose: 'upload',
    future: 'upload',
  };
  assert.equal((await f.api(path, 'POST', body)).status, 202);
  const guided = f.worker.guidedDeployment;
  await guided.tick();
  const discover = f.store.all('job', 'customer')[0];
  f.store.put('release', { ...release, version: '3.7.6', checkedBy: discover.id });
  f.store.put('job', { ...discover, status: 'succeeded' });
  await guided.tick();
  assert.equal(
    f.store.all('job', 'customer').find((j) => j.kind === 'build')?.payload.release.version,
    '3.7.6',
  );
});

test('guided preview marks unreadable assignments unknown and keeps the other line visible', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = await fixture();
  t.after(() => f.close());
  const install = f.graph.add('customer'),
    update = f.graph.add('customer');
  const publish = (appId, updatesOnly) =>
    f.store.put('publication', {
      tenantId: 'customer',
      recipeId: f.recipe.id,
      appId,
      updatesOnly,
      version: '3.7.4',
    });
  publish(install.id, false);
  const updatePub = publish(update.id, true);
  f.graph.assignments.set('customer:' + update.id, [
    {
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
    },
  ]);
  const list = f.graph.list.bind(f.graph);
  f.graph.list = (tenant, path) => {
    if (path.endsWith('/' + install.id + '/assignments'))
      throw Object.assign(Error('internal diagnostic'), { status: 403 });
    return list(tenant, path);
  };
  const path = '/tenants/customer/deployment-flows/preview/' + f.recipe.id;
  const preview = await f.api(path);
  assert.equal(preview.status, 200);
  assert.equal(preview.data.currentTargets, null);
  assert.match(preview.data.currentTargetsReason, /could not read.*Intune/i);
  assert.equal(preview.data.coverage.install.currentSource, null);
  assert.equal(preview.data.coverage.install.reason, preview.data.currentTargetsReason);
  assert.equal(preview.data.coverage.update.currentSource.publicationId, updatePub.id);
  assert.equal(preview.data.deploymentBlocker, null);
  const updatePreview = await f.api(path + '?purpose=update');
  assert.deepEqual(updatePreview.data.currentTargets, [
    { target: 'allDevices', groupId: null, intent: 'required' },
  ]);
  assert.equal(updatePreview.data.currentTargetsReason, undefined);
});

test('saving another publisher records its old and new settings', async (t) => {
  let now = Date.UTC(2026, 9, 25, 12);
  const f = await fixture(() => now);
  t.after(() => f.close());
  f.store.put('user', {
    id: 'operator',
    name: 'Operator',
    role: 'operator',
    tenantIds: [f.tenant.id],
    passwordHash: passwordHash('Operator password 2026'),
  });
  await f.login('operator', 'Operator password 2026');
  const { recipe } = f;
  const path = '/tenants/customer/recipes/' + recipe.id;
  const save = async (changes) => {
    now += 60000;
    const saved = await f.api(path, 'PUT', { ...f.store.get('recipe', recipe.id), ...changes });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    return f.store
      .events(f.tenant.id)
      .filter((event) => event.action === 'recipe.updated')
      .map(({ detail }) => (typeof detail === 'string' ? JSON.parse(detail) : detail))
      .find((detail) => detail.after?.signerPattern === (changes.signerPattern || null));
  };
  const signerPattern = 'CN="Chosen Publisher", O="Chosen Publisher"';
  const signerIssuer = 'CN=Chosen Issuer';
  assert.deepEqual(await save({ signerPattern, signerIssuer }), {
    recipeId: recipe.id,
    profileName: recipe.profileName,
    before: {
      requireSignature: recipe.requireSignature,
      signerPattern: recipe.signerPattern,
      signerIssuer: '',
    },
    after: { requireSignature: true, signerPattern, signerIssuer },
  });
  const entries = f.store.events(f.tenant.id).filter((e) => e.action === 'recipe.updated').length;
  await save({ installArgs: '/other' });
  const events = f.store.events(f.tenant.id).filter((e) => e.action === 'recipe.updated');
  assert.equal(events.length, entries + 1);
  assert.equal(
    events.filter((event) => JSON.stringify(event.detail).includes('before')).length,
    1,
    'a save with the same publisher records no publisher change',
  );
});
