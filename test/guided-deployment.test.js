import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Deployment } from '../server/deployment.js';
import { GuidedDeployment } from '../server/guided-deployment.js';
import { createApplication } from '../server/index.js';
import { Attention } from '../server/attention.js';
import { passwordHash } from '../server/security.js';
import { defaults, directAssignmentSchema, assignmentBody } from '../server/domain.js';
import { fileHash } from '../server/reuse.js';
import { FakeDeploymentGraph, fixturePublicationScripts } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';

function fakeRunner(graph, tenantId, calls, vendor = { version: '1.2.3' }) {
  return async (root, kind, input) => {
    calls.push(kind);
    if (kind === 'Discover')
      return {
        version: vendor.version,
        type: 'msi',
        architecture: 'x64',
        uri: 'https://example.com/setup.msi',
        sha256: 'A'.repeat(64),
      };
    if (kind === 'Build') {
      mkdirSync(input.outputRoot, { recursive: true });
      const result = {
        installerFacts: { type: input.release.type, modules: ['powershell/Detection.ps1'] },
        installerSha256: input.release.sha256,
        installerBytes: 512,
        updatesSupported: true,
        updateResilience: {
          version: 1,
          enabled: true,
          markerId: input.markerId,
          verification: true,
        },
      };
      for (const name of ['package', 'detection', 'requirement', 'icon']) {
        const path = join(input.outputRoot, name + '.fixture');
        writeFileSync(path, name);
        result[name + 'Path'] = path;
        result[name + 'Sha256'] = await fileHash(path);
      }
      return result;
    }
    if (kind === 'Publish') {
      const app = graph.add(tenantId);
      Object.assign(app, {
        ...fixturePublicationScripts(input.build, input.updatesOnly).rules,
        notes: 'PackageFactoryConsole publication=' + input.publicationKey,
        committedContentVersion: '1',
        displayVersion: input.build.release.version,
      });
      return { appId: app.id };
    }
    throw Error('Unexpected runner operation');
  };
}
function guidedControls(store, worker, guided, tenant, recipe) {
  const start = async (overrides = {}) =>
    guided.start(
      tenant.id,
      {
        recipeId: recipe.id,
        revision: (await guided.preview(tenant.id, recipe.id)).revision,
        requestId: randomUUID(),
        purpose: 'required',
        assignment: { target: 'allUsers', intent: 'required' },
        future: 'keep',
        ...overrides,
      },
      'tester',
    );
  const step = async () => {
    await guided.tick();
    const job = store.all('job').find((j) => j.status === 'queued');
    if (job) await worker.run(job);
    await guided.tick();
  };
  return { start, step };
}
function fixture() {
  const data = tempDir('guided-deployment-'),
    store = new Store(join(data, 'db.sqlite')),
    graph = new FakeDeploymentGraph();
  const tenant = store.put('tenant', {
    id: randomUUID(),
    directoryId: randomUUID(),
    name: 'Fixture customer',
    settings: defaults,
  });
  const seed = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0],
    recipe = store.put('recipe', { ...seed, id: randomUUID(), tenantId: tenant.id });
  const calls = [];
  graph.credentials = () => ({});
  const worker = new Worker(store, graph, resolve('.'), data, fakeRunner(graph, tenant.id, calls));
  worker.deployment = new Deployment(store, graph);
  worker.inventory = {
    publication: async (t, b, u) =>
      store.all('publication', t.id).find((p) => p.buildId === b.id && p.updatesOnly === u),
    duplicates: async () => [],
  };
  const guided = new GuidedDeployment(store, worker);
  worker.guidedDeployment = guided;
  return {
    store,
    graph,
    tenant,
    recipe,
    worker,
    guided,
    calls,
    ...guidedControls(store, worker, guided, tenant, recipe),
  };
}
test('guided deployment reports a transition policy conflict before creating an inheriting flow', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-08T12:00:00Z') });
  const f = fixture();
  t.after(() => f.store.close());
  f.store.put('transitionPolicy', {
    id: `${f.tenant.id}:${f.recipe.id}:install`,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    purpose: 'install',
    enabled: true,
  });
  for (const future of ['inherit', 'inheritUpdate']) {
    assert.match(
      (await f.guided.preview(f.tenant.id, f.recipe.id, future)).deploymentBlocker,
      /Disable the Version Transition policy/,
    );
    await assert.rejects(f.start({ future }), { status: 409, code: 'DEPLOYMENT_BLOCKED' });
  }
  assert.deepEqual(f.store.all('deploymentFlow', f.tenant.id), []);
  assert.deepEqual(f.store.all('job', f.tenant.id), []);
  for (const future of ['keep', 'manual', 'same'])
    assert.equal(
      (await f.guided.preview(f.tenant.id, f.recipe.id, future)).deploymentBlocker,
      null,
    );
  assert.equal((await f.start()).status, 'active');
  assert.equal(f.graph.writes.length, 0);
});

test('a guided preview without a future choice reports only the affected choices', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-08T12:00:00Z') });
  const f = fixture();
  t.after(() => f.store.close());
  const preview = () => f.guided.preview(f.tenant.id, f.recipe.id);
  assert.deepEqual((await preview()).futureConflicts, { inherit: null, inheritUpdate: null });
  f.store.put('transitionPolicy', {
    id: `${f.tenant.id}:${f.recipe.id}:install`,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    purpose: 'install',
    enabled: true,
  });
  const value = await preview();
  assert.equal(value.deploymentBlocker, null);
  assert.match(value.futureConflicts.inherit, /Disable the Version Transition policy/);
  assert.equal(value.futureConflicts.inheritUpdate, value.futureConflicts.inherit);
  f.store.put('rollout', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    status: 'paused',
  });
  assert.match(
    (await preview()).deploymentBlocker,
    /Finish or cancel the existing update-ring rollout/,
  );
});

// The complete application wires publication configuration and the lifecycle guards the worker fixture leaves out.
function applicationFixture(t) {
  const dataDir = tempDir('guided-application-'),
    graph = new FakeDeploymentGraph(),
    tenantId = randomUUID(),
    calls = [],
    vendor = { version: '1.2.3' };
  graph.credentials = () => ({});
  const c = createApplication({
    dataDir,
    graph,
    runner: fakeRunner(graph, tenantId, calls, vendor),
    password: 'Guided application fixture password',
  });
  t.after(() => {
    c.store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const tenant = c.store.put('tenant', {
    id: tenantId,
    directoryId: randomUUID(),
    name: 'Fixture customer',
    settings: defaults,
  });
  const seed = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0],
    recipe = c.store.put('recipe', { ...seed, id: randomUUID(), tenantId });
  const guided = c.worker.guidedDeployment;
  // Stops one publication configuration after the upload is committed, as a lost Graph response would.
  const failConfigurationOnce = () => {
    const apply = c.profileDependencies.applyPublication.bind(c.profileDependencies);
    let once = true;
    c.profileDependencies.applyPublication = async (...args) => {
      if (once) {
        once = false;
        throw Error('Connection lost during configuration');
      }
      return apply(...args);
    };
  };
  return {
    ...c,
    graph,
    tenant,
    recipe,
    guided,
    calls,
    failConfigurationOnce,
    vendor,
    ...guidedControls(c.store, c.worker, guided, tenant, recipe),
  };
}
const available = { purpose: 'available', assignment: { target: 'allUsers', intent: 'available' } };
const hour = 60 * 60_000;
const zeroFilterId = '00000000-0000-0000-0000-000000000000';
function fixtureAssignmentWrites(f, { fillAssignmentDefaults = false, exclusionSettings } = {}) {
  if (fillAssignmentDefaults) f.worker.assignmentInheritance.pollWindowMs = 0;
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (tenant, path, method, body, options = {}) => {
    if ((!method || method === 'GET') && path.endsWith('/categories')) return { value: [] };
    if (method !== 'POST' || !path.endsWith('/assign'))
      return request(tenant, path, method, body, options);
    await options.beforeWrite?.();
    const appId = path.split('/').at(-2);
    const rows = body.mobileAppAssignments.map((row) => {
      const readBack = { ...structuredClone(row), id: randomUUID() };
      if (fillAssignmentDefaults && row.intent === 'required') {
        readBack.settings = {
          '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
          notifications: 'showAll',
          deliveryOptimizationPriority: 'notConfigured',
          restartSettings: null,
          installTimeSettings: null,
          autoUpdateSettings: null,
          inUseSettings: null,
          ...readBack.settings,
        };
        readBack.target = {
          deviceAndAppManagementAssignmentFilterType: 'none',
          deviceAndAppManagementAssignmentFilterId:
            row.target['@odata.type'] === '#microsoft.graph.allDevicesAssignmentTarget'
              ? null
              : zeroFilterId,
          ...readBack.target,
        };
      }
      if (row.target['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget') {
        if (exclusionSettings === 'null') readBack.settings = null;
        if (exclusionSettings === 'missing') delete readBack.settings;
      }
      return readBack;
    });
    f.graph.assignments.set(`${tenant.id}:${appId}`, rows);
    f.graph.writes.push({ method, id: appId, body });
    return {};
  };
}
async function operatorApi(f, t) {
  f.store.put('user', {
    id: 'operator',
    role: 'operator',
    name: 'operator',
    tenantIds: [f.tenant.id],
    passwordHash: passwordHash('Fixture operator'),
  });
  const server = f.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/api`,
    login = await fetch(base + '/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'operator', password: 'Fixture operator' }),
    }),
    { csrf } = await login.json(),
    cookie = login.headers.get('set-cookie').split(';')[0];
  return async (path, method = 'GET', body) => {
    const response = await fetch(`${base}/tenants/${f.tenant.id}${path}`, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
}
test('a guided Available deployment creates a Required update-only companion when selected', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = applicationFixture(t);
  fixtureAssignmentWrites(f);
  const preview = await f.guided.preview(f.tenant.id, f.recipe.id, 'inherit', 'available');
  assert.deepEqual(preview.companion, { recommended: true, present: false, targets: [] });
  const flow = await f.start({ ...available, future: 'inherit', companion: true });
  assert.equal(flow.companion, true);
  for (let i = 0; i < 9; i++) await f.step();
  const completed = f.store.get('deploymentFlow', flow.id);
  assert.equal(completed.status, 'completed', completed.error);
  const [source, companion] = f.store.all('publication', f.tenant.id);
  assert.equal(source.updatesOnly, false);
  assert.equal(companion.updatesOnly, true);
  const availableRows = f.graph.assignments.get(`${f.tenant.id}:${source.appId}`);
  const updateRows = f.graph.assignments.get(`${f.tenant.id}:${companion.appId}`);
  assert.equal(availableRows[0].intent, 'available');
  assert.equal(updateRows[0].intent, 'required');
  assert.deepEqual(updateRows[0].target, availableRows[0].target);
  assert.equal(f.calls.filter((call) => call === 'Publish').length, 2);
});

for (const [mode, graphType, exclusionSettings, drift, variant] of [
  ['allDevices', 'allDevicesAssignmentTarget', 'null'],
  ['allUsers', 'allLicensedUsersAssignmentTarget'],
  ['groups', 'groupAssignmentTarget', 'missing'],
  ['groups', 'groupAssignmentTarget', 'null', 'exclusion'],
  ['groups', 'groupAssignmentTarget', 'missing', 'exclusion'],
  ['groups', 'groupAssignmentTarget', undefined, 'filter'],
  // No drift: the retirement plan must still trust the saved comparison digest alone.
  ['groups', 'groupAssignmentTarget', 'null', undefined, 'withoutRawDigest'],
]) {
  const readBack = exclusionSettings ? ` with ${exclusionSettings} exclusion settings` : '';
  const saved = variant ? ' from its comparison digest' : '';
  test(`guided companion review binds ${mode}${readBack}${drift ? ` and detects ${drift} drift` : ''}${saved}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const f = applicationFixture(t);
    fixtureAssignmentWrites(f, { fillAssignmentDefaults: true, exclusionSettings });
    const groupIds = mode === 'groups' ? [randomUUID(), randomUUID()].sort() : [];
    // Keep an old-style record in the matrix and exercise written exclusions and retirement
    // with an unchanged exclusion and an exclusion that an administrator changes in Intune.
    const excludeGroupIds = exclusionSettings ? [randomUUID()] : [];
    const companionTargets = {
      mode,
      ...(groupIds.length ? { groupIds } : {}),
      ...(excludeGroupIds.length ? { excludeGroupIds } : {}),
    };
    const api = await operatorApi(f, t);
    const previewPath = `/deployment-flows/preview/${f.recipe.id}?purpose=available&future=inherit`;
    const initial = await api(previewPath);
    const reviewed = await api(
      previewPath +
        `&targetMode=${mode}` +
        (groupIds.length ? `&groupIds=${groupIds.join(',')}` : '') +
        (excludeGroupIds.length ? `&excludeGroupIds=${excludeGroupIds.join(',')}` : ''),
    );
    assert.equal(reviewed.status, 200, reviewed.data.error);
    assert.notEqual(reviewed.data.revision, initial.data.revision);
    assert.deepEqual(
      reviewed.data.companion.targets.filter((row) => row.target === 'excludeGroup'),
      excludeGroupIds.map((groupId) => ({ intent: 'required', target: 'excludeGroup', groupId })),
    );
    const request = {
      ...available,
      recipeId: f.recipe.id,
      requestId: randomUUID(),
      future: 'inherit',
      companion: true,
      companionTargets,
    };
    const stale = await api('/deployment-flows', 'POST', {
      ...request,
      revision: initial.data.revision,
    });
    assert.deepEqual(stale.data, { error: stale.data.error, code: 'REVIEW_STALE', created: false });
    const started = await api('/deployment-flows', 'POST', {
      ...request,
      revision: reviewed.data.revision,
    });
    assert.equal(started.status, 202, started.data.error);
    for (let i = 0; i < 10; i++) await f.step();
    const completed = f.store.get('deploymentFlow', started.data.id);
    assert.equal(completed.status, 'completed', completed.error);
    const currentReview = await api(previewPath);
    const alreadyPresent = await api('/deployment-flows', 'POST', {
      ...request,
      revision: currentReview.data.revision,
      requestId: randomUUID(),
      companionTargets: { mode: 'available' },
    });
    assert.equal(alreadyPresent.status, 409);
    assert.equal(alreadyPresent.data.created, false);
    const companion = f.store.all('publication', f.tenant.id).find((p) => p.updatesOnly);
    const expectedRow = (type, groupId) => ({
      '@odata.type': '#microsoft.graph.mobileAppAssignment',
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.' + type, ...(groupId ? { groupId } : {}) },
      settings: {
        '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
        notifications: 'showAll',
        deliveryOptimizationPriority: 'notConfigured',
      },
    });
    const orderTargets = (rows) =>
      rows
        .map(({ id, ...row }) => row)
        .sort((a, b) => String(a.target.groupId).localeCompare(String(b.target.groupId)));
    const expected = orderTargets([
      ...(groupIds.length ? groupIds : [undefined]).map((id) => expectedRow(graphType, id)),
      ...excludeGroupIds.map((id) => expectedRow('exclusionGroupAssignmentTarget', id)),
    ]);
    const readTargets = (pub) =>
      orderTargets(f.graph.assignments.get(`${f.tenant.id}:${pub.appId}`));
    const written = f.graph.writes.find(
      (write) => write.id === companion.appId && write.body?.mobileAppAssignments,
    );
    assert.deepEqual(orderTargets(written.body.mobileAppAssignments), expected);
    const expectedReadBack = expected.map(({ settings, ...row }) => ({
      ...row,
      ...(row.target['@odata.type'].endsWith('exclusionGroupAssignmentTarget')
        ? exclusionSettings === 'missing'
          ? {}
          : { settings: null }
        : {
            settings: {
              ...settings,
              restartSettings: null,
              installTimeSettings: null,
              autoUpdateSettings: null,
              inUseSettings: null,
            },
          }),
      target: {
        ...row.target,
        deviceAndAppManagementAssignmentFilterType: 'none',
        deviceAndAppManagementAssignmentFilterId: row.target['@odata.type'].endsWith(
          'allDevicesAssignmentTarget',
        )
          ? null
          : zeroFilterId,
      },
    }));
    assert.deepEqual(readTargets(companion), expectedReadBack);
    const source = f.store.all('publication', f.tenant.id).find((p) => !p.updatesOnly);
    const changed = [
      {
        id: randomUUID(),
        intent: 'available',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: randomUUID() },
      },
    ];
    f.graph.assignments.set(`${f.tenant.id}:${source.appId}`, changed);
    const inheritance = f.worker.assignmentInheritance;
    assert.equal(
      await inheritance.queueCompanionRefresh(f.tenant, f.recipe.id, 'automatic'),
      undefined,
    );
    await assert.rejects(
      inheritance.refreshCompanion(f.tenant, {
        payload: {
          recipeId: f.recipe.id,
          publicationId: companion.id,
          companionRefresh: { sourceId: source.id },
        },
      }),
      { code: 'WRITE_POLICY_CANCELLED' },
    );
    assert.ok(
      !(await api('/attention')).data.items.some((row) => row.kind === 'companion-broad-targets'),
    );
    const policy = f.store.get('subscription', `${f.tenant.id}:${f.recipe.id}`);
    const sources = await inheritance.snapshots(f.tenant, f.recipe.id);
    const saved = await api(`/recipes/${f.recipe.id}/update-policy`, 'PUT', {
      mode: 'current',
      deploymentScope: 'all',
      sourcesRevision: sources.revision,
      expectedUpdatedAt: policy.updatedAt,
    });
    assert.equal(saved.status, 200, saved.data.error);
    assert.deepEqual(f.store.get('subscription', policy.id).updateCompanion, {
      sourcePublicationId: source.id,
      targets: companionTargets,
    });
    const audit = f.store.db
      .prepare("SELECT detail FROM audit WHERE action='updateCompanion.targetsChosen'")
      .all();
    assert.deepEqual(
      audit.map(({ detail }) => JSON.parse(detail).after),
      [companionTargets],
    );
    const companionKey = `${f.tenant.id}:${companion.appId}`;
    const oldRows = structuredClone(f.graph.assignments.get(companionKey));
    if (drift === 'exclusion') {
      oldRows.find((row) => row.target.groupId === excludeGroupIds[0]).target.groupId =
        randomUUID();
    } else if (drift === 'filter') {
      oldRows[0].target.deviceAndAppManagementAssignmentFilterType = 'include';
      oldRows[0].target.deviceAndAppManagementAssignmentFilterId = randomUUID();
    }
    if (drift) f.graph.assignments.set(companionKey, structuredClone(oldRows));
    if (variant === 'withoutRawDigest') {
      const { inheritedAssignmentDigest, ...rest } = f.store.get('publication', companion.id);
      assert.ok(inheritedAssignmentDigest && rest.inheritedAssignmentComparisonDigest);
      f.store.put('publication', rest);
    }
    f.vendor.version = '1.2.4';
    f.worker.queueDiscovery(f.tenant.id, f.recipe.id, {}, 'operator');
    for (let i = 0; i < 10; i++) await f.step();
    const successor = f.store.all('publication', f.tenant.id).find((p) => p.version === '1.2.4');
    assert.equal(successor?.inheritedFromAppId, companion.appId);
    assert.deepEqual(readTargets(successor), expectedReadBack);
    assert.deepEqual(f.graph.assignments.get(companionKey), drift ? oldRows : []);
    const jobs = f.store.all('job', f.tenant.id);
    assert.equal(jobs.filter((job) => job.status === 'failed').length, 0);
    assert.equal(
      jobs.filter((job) => job.kind === 'retire' && job.payload.publicationId === companion.id)
        .length,
      drift ? 0 : 1,
    );
    if (drift) {
      const handovers = jobs.filter(
        (job) => job.kind === 'handover' && job.payload.previousPublicationId === companion.id,
      );
      assert.deepEqual(
        handovers.map((job) => [job.payload.publicationId, job.status]),
        [[successor.id, 'succeeded']],
      );
    }
    const skipped = f.store.db
      .prepare("SELECT detail FROM audit WHERE action='updateCompanion.retirementSkipped'")
      .all();
    assert.deepEqual(
      skipped.map(({ detail }) => {
        const { previousPublicationId, reason } = JSON.parse(detail);
        return [previousPublicationId, reason];
      }),
      drift ? [[companion.id, 'previousAssignmentsChanged']] : [],
    );
  });
}

test('adding a missing companion validates groups and only accepts the reviewed choice', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = applicationFixture(t);
  fixtureAssignmentWrites(f, { fillAssignmentDefaults: true });
  await f.start({ ...available, future: 'inherit' });
  for (let i = 0; i < 6; i++) await f.step();
  const api = await operatorApi(f, t);
  const path = `/update-companion/${f.recipe.id}`;
  const groupId = randomUUID();
  const excludedId = randomUUID();
  const targets = { mode: 'groups', groupIds: [groupId], excludeGroupIds: [excludedId] };
  const calls = [];
  f.graph.validateGroups = async (tenant, ids) => {
    calls.push([tenant.id, [...ids]]);
    if (ids.includes(excludedId) && calls.length === 1)
      throw Object.assign(Error('Group not found'), { status: 400, code: 'VALIDATION_FAILED' });
  };
  const follow = await api(path);
  const stale = await api(path, 'POST', { revision: follow.data.revision, targets });
  assert.equal(stale.data.code, 'REVIEW_STALE');
  for (const candidate of [
    { mode: 'groups', groupIds: [] },
    { mode: 'groups', groupIds: ['invalid'] },
    { mode: 'groups', groupIds: Array.from({ length: 51 }, () => randomUUID()) },
    { mode: 'allUsers', groupIds: [groupId] },
    { mode: 'unknown' },
    { mode: 'groups', groupIds: [groupId], excludeGroupIds: [groupId.toUpperCase()] },
    { mode: 'allDevices', excludeGroupIds: Array.from({ length: 51 }, () => randomUUID()) },
    { mode: 'available', excludeGroupIds: [excludedId] },
    { mode: 'available', excludeGroupIds: [] },
  ]) {
    const invalid = await api(path, 'POST', { revision: follow.data.revision, targets: candidate });
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.data, {
      error: invalid.data.error,
      code: 'VALIDATION_FAILED',
      created: false,
    });
  }
  const invalidPreview = await api(path + `?targetMode=available&excludeGroupIds=${excludedId}`);
  assert.equal(invalidPreview.status, 400);
  const review = await api(
    path +
      `?targetMode=groups&groupIds=${groupId}&excludeGroupIds=${excludedId},${excludedId.toUpperCase()}`,
  );
  assert.equal(review.status, 200, review.data.error);
  assert.deepEqual(
    review.data.targets.sort((a, b) => a.target.localeCompare(b.target)),
    [
      { intent: 'required', target: 'excludeGroup', groupId: excludedId },
      { intent: 'required', target: 'group', groupId },
    ],
  );
  const body = { revision: review.data.revision, targets };
  const unknown = await api(path, 'POST', body);
  assert.deepEqual(unknown.data, {
    error: 'Group not found',
    code: 'VALIDATION_FAILED',
    created: false,
  });
  assert.deepEqual(calls, [[f.tenant.id, [groupId, excludedId]]]);
  const started = await api(path, 'POST', body);
  assert.equal(started.status, 202, started.data.error);
  const wrongReplay = await api(path, 'POST', { ...body, targets: { mode: 'allUsers' } });
  assert.equal(wrongReplay.data.code, 'REVIEW_STALE');
  const replay = await api(path, 'POST', body);
  assert.deepEqual(replay.data, started.data);
  for (let i = 0; i < 5; i++) await f.step();
  const completed = f.store.get('deploymentFlow', started.data.flowId);
  assert.equal(completed.status, 'completed', completed.error);
  const companion = f.store.all('publication', f.tenant.id).find((p) => p.updatesOnly);
  const key = `${f.tenant.id}:${companion.appId}`;
  const prior = [
    ...f.graph.assignments.get(key),
    {
      id: randomUUID(),
      intent: 'available',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: randomUUID() },
    },
  ];
  f.graph.assignments.set(key, prior);
  f.vendor.version = '1.2.4';
  f.worker.queueDiscovery(f.tenant.id, f.recipe.id, {}, 'operator');
  for (let i = 0; i < 10; i++) await f.step();
  const successor = f.store.all('publication', f.tenant.id).find((p) => p.version === '1.2.4');
  assert.equal(successor?.inheritedFromAppId, companion.appId);
  assert.deepEqual(
    f.graph.assignments
      .get(`${f.tenant.id}:${successor.appId}`)
      .map((row) => [row.intent, row.target.groupId])
      .sort(),
    [
      ['required', groupId],
      ['required', excludedId],
    ].sort(),
  );
  assert.deepEqual(f.graph.assignments.get(key), prior);
  assert.ok(f.store.all('job', f.tenant.id).every((job) => job.status !== 'failed'));
});

test('an independent Update-only line suppresses the companion offer and its attention item', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = applicationFixture(t);
  fixtureAssignmentWrites(f);
  const flow = await f.start({ ...available, future: 'inherit' });
  for (let i = 0; i < 6; i++) await f.step();
  assert.equal(f.store.get('deploymentFlow', flow.id).status, 'completed');
  const published = f.store.all('publication', f.tenant.id)[0];
  const api = await operatorApi(f, t);
  const path = `/update-companion/${f.recipe.id}`;
  assert.equal((await api(path)).data.applicable, true);
  const offered = async () =>
    ((await api('/attention')).data.items || []).some(
      (row) => row.kind === 'company-portal-not-updated',
    );
  assert.equal(await offered(), true);
  const app = f.graph.add(f.tenant.id);
  f.graph.assignments.set(`${f.tenant.id}:${app.id}`, [
    {
      id: randomUUID(),
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
    },
  ]);
  const update = f.store.put('publication', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: app.id,
    version: published.version,
    updatesOnly: true,
    createdAt: new Date().toISOString(),
  });
  const sub = f.store.get('subscription', `${f.tenant.id}:${f.recipe.id}`);
  f.store.put('subscription', {
    ...sub,
    inheritanceSources: { install: published.id, update: update.id },
  });
  const review = await api(path);
  assert.equal(review.status, 200, review.data.error);
  assert.equal(review.data.applicable, false);
  assert.equal(review.data.present, false);
  assert.equal(await offered(), false);
  // A deleted Update-only line no longer updates anything, so the offer returns, and confirming it
  // neither compares against the deleted line's version nor keeps it as the update source.
  f.store.put('publication', {
    ...update,
    version: '99.0.0',
    deletedAt: new Date().toISOString(),
  });
  const reopened = await api(path);
  assert.equal(reopened.data.applicable, true);
  assert.equal(reopened.data.blocker, undefined);
  assert.equal(await offered(), true);
  const started = await api(path, 'POST', { revision: reopened.data.revision });
  assert.equal(started.status, 202, started.data.error);
  for (let i = 0; i < 5; i++) await f.step();
  const result = f.store.get('deploymentFlow', started.data.flowId);
  assert.equal(result.status, 'completed', result.error);
  const saved = f.store.get('subscription', `${f.tenant.id}:${f.recipe.id}`);
  assert.notEqual(saved.inheritanceSources.update, update.id);
  assert.equal(saved.updateCompanion.sourcePublicationId, published.id);
});

test('adding a companion to an existing Available line requires review and replays idempotently', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
  const f = applicationFixture(t);
  fixtureAssignmentWrites(f);
  const flow = await f.start({ ...available, future: 'inherit' });
  assert.equal(flow.companion, false);
  for (let i = 0; i < 6; i++) await f.step();
  assert.equal(f.store.get('deploymentFlow', flow.id).status, 'completed');
  const published = f.store.all('publication', f.tenant.id)[0];
  const sub = f.store.get('subscription', `${f.tenant.id}:${f.recipe.id}`);
  assert.equal(f.calls.filter((call) => call === 'Publish').length, 1);
  const api = await operatorApi(f, t);
  const path = `/update-companion/${f.recipe.id}`;
  const original = await api(path);
  assert.equal(original.status, 200, original.data.error);
  assert.deepEqual(original.data.targets, [
    { target: 'allUsers', groupId: null, intent: 'required' },
  ]);
  assert.equal(original.data.applicable, true);
  assert.equal(original.data.present, false);
  assert.equal(typeof original.data.effect, 'string');
  const attention = await api('/attention');
  const item = (attention.data.items || attention.data).find(
    (row) => row.kind === 'company-portal-not-updated',
  );
  assert.equal(item?.action.label, 'Add update-only companion');
  assert.equal(item?.action.href, `#application/${f.recipe.id}?companion=review`);
  const groupId = randomUUID();
  const changeTargets = (id) =>
    f.graph.assignments.set(`${f.tenant.id}:${published.appId}`, [
      {
        id: randomUUID(),
        intent: 'available',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: id },
      },
    ]);
  changeTargets(groupId);
  const stale = await api(path, 'POST', { revision: original.data.revision });
  assert.deepEqual(stale.data, { error: stale.data.error, code: 'REVIEW_STALE', created: false });
  assert.deepEqual(f.store.get('subscription', sub.id), sub);
  const { data: review } = await api(path);
  const results = await Promise.all([
    api(path, 'POST', { revision: review.revision }),
    api(path, 'POST', { revision: review.revision }),
  ]);
  assert.equal(results[0].status, 202, results[0].data.error);
  assert.deepEqual(results[0].data, results[1].data);
  assert.equal(results[0].data.jobIds.length, 1);
  assert.equal((await api(path)).data.present, true);
  for (let i = 0; i < 5; i++) await f.step();
  const result = f.store.get('deploymentFlow', results[0].data.flowId);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual((await api(path, 'POST', { revision: review.revision })).data, results[0].data);
  const { targets: _targets, ...legacyCompanion } = f.store.get(
    'subscription',
    sub.id,
  ).updateCompanion;
  f.store.put('subscription', {
    ...f.store.get('subscription', sub.id),
    updateCompanion: legacyCompanion,
  });
  const companion = f.store.all('publication', f.tenant.id).find((p) => p.updatesOnly);
  assert.equal(
    f.graph.assignments.get(`${f.tenant.id}:${companion.appId}`)[0].target.groupId,
    groupId,
  );
  const edited = randomUUID();
  changeTargets(edited);
  const check = f.worker.queueDiscovery(f.tenant.id, f.recipe.id, {}, 'operator');
  await f.worker.run(check);
  const checked = f.store.get('job', check.id);
  assert.equal(checked.status, 'succeeded', checked.error);
  const refresh = f.store.get('job', checked.result.assignJobIds[0]);
  await f.worker.run(refresh);
  const done = f.store.get('job', refresh.id);
  assert.equal(done.status, 'succeeded', done.error);
  const rows = f.graph.assignments.get(`${f.tenant.id}:${companion.appId}`);
  assert.deepEqual(
    rows.map((row) => [row.intent, row.target.groupId]),
    [['required', edited]],
  );
  assert.equal(f.graph.assignments.get(`${f.tenant.id}:${published.appId}`)[0].intent, 'available');
  assert.equal(
    await f.worker.assignmentInheritance.queueCompanionRefresh(f.tenant, f.recipe.id, 'automatic'),
    undefined,
  );
  f.graph.assignments.set(`${f.tenant.id}:${published.appId}`, [
    {
      id: randomUUID(),
      intent: 'available',
      target: { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' },
    },
  ]);
  assert.equal(
    await f.worker.assignmentInheritance.queueCompanionRefresh(
      f.tenant,
      f.recipe.id,
      'automatic',
      () => false,
    ),
    undefined,
  );
  const broader = await f.worker.assignmentInheritance.queueCompanionRefresh(
    f.tenant,
    f.recipe.id,
    'automatic',
  );
  await f.worker.run(broader);
  const events = f.store.db
    .prepare(
      "SELECT detail FROM audit WHERE action='updateCompanion.targetsFollowed' ORDER BY rowid",
    )
    .all();
  const { before, after } = JSON.parse(events.at(-1).detail);
  assert.equal(before[0].target.groupId, edited);
  assert.match(after[0].target['@odata.type'], /allLicensedUsers/);
  const broadAttention = (await api('/attention')).data;
  assert.ok(
    (broadAttention.items || broadAttention).some(
      (row) => row.kind === 'companion-broad-targets' && row.severity === 'info',
    ),
  );
  assert.ok(
    !(await api('/attention')).data.items.some((row) => row.kind === 'companion-broad-targets'),
  );
  const currentPolicy = f.store.get('subscription', sub.id);
  const sources = await f.worker.assignmentInheritance.snapshots(f.tenant, f.recipe.id);
  const saved = await api(`/recipes/${f.recipe.id}/update-policy`, 'PUT', {
    mode: 'current',
    deploymentScope: 'all',
    sourcesRevision: sources.revision,
    expectedUpdatedAt: currentPolicy.updatedAt,
  });
  assert.equal(saved.status, 200, saved.data.error);
  assert.deepEqual(
    f.store.get('subscription', sub.id).updateCompanion,
    currentPolicy.updateCompanion,
  );
  const rereviewed = f.store.get('subscription', sub.id);
  assert.deepEqual(rereviewed.inheritanceSources, { update: companion.id });
  f.store.put('subscription', {
    ...rereviewed,
    inheritanceSources: { ...rereviewed.inheritanceSources, install: published.id },
  });
  assert.deepEqual(f.worker.purposes(f.tenant, f.recipe.id), [true]);
  f.store.put('subscription', rereviewed);
  const availableKey = `${f.tenant.id}:${published.appId}`;
  const availableRows = structuredClone(f.graph.assignments.get(availableKey));
  f.vendor.version = '1.2.4';
  for (let i = 0; i < 10; i++) await f.step();
  assert.deepEqual(f.graph.assignments.get(availableKey), availableRows);
  const successor = f.store.all('publication', f.tenant.id).find((p) => p.version === '1.2.4');
  assert.ok(successor?.assignmentsInheritedAt);
  assert.equal(successor.updatesOnly, true);
  assert.equal(
    f.store.all('publication', f.tenant.id).filter((p) => p.version === '1.2.4').length,
    1,
  );
  const successorKey = `${f.tenant.id}:${successor.appId}`;
  assert.equal(f.graph.assignments.get(successorKey)[0].intent, 'required');
  assert.equal(
    f.graph.assignments.get(successorKey)[0].target['@odata.type'],
    availableRows[0].target['@odata.type'],
  );

  // The companion mapping alone cannot hide a known unassigned destination.
  t.mock.timers.tick(31 * 60_000);
  f.graph.assignments.set(successorKey, []);
  f.store.put('inventory', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    startedAt: new Date().toISOString(),
    checkedAt: new Date().toISOString(),
    complete: true,
    apps: [
      { id: published.appId, assignmentKnown: true, assigned: true },
      { id: successor.appId, assignmentKnown: true, assigned: false },
    ],
  });
  assert.ok(
    (await api('/attention')).data.items.some((row) => row.kind === 'company-portal-not-updated'),
  );
});

for (const [condition, status] of [
  ['empty', null],
  ['forbidden', 403],
  ['temporarily unavailable', 503],
  ['throttled', 429],
  ['unreachable', 'GRAPH_NETWORK'],
])
  test(`a companion keeps its assignments when the Available source becomes ${condition}`, async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 27) });
    const f = applicationFixture(t);
    fixtureAssignmentWrites(f);
    const flow = await f.start({ ...available, future: 'inherit', companion: true });
    for (let i = 0; i < 10; i++) await f.step();
    assert.equal(f.store.get('deploymentFlow', flow.id).status, 'completed');
    const pubs = f.store.all('publication', f.tenant.id);
    const source = pubs.find((p) => !p.updatesOnly);
    const companion = pubs.find((p) => p.updatesOnly);
    const sourceKey = `${f.tenant.id}:${source.appId}`,
      companionKey = `${f.tenant.id}:${companion.appId}`;
    const sourceRows = structuredClone(f.graph.assignments.get(sourceKey));
    const companionRows = structuredClone(f.graph.assignments.get(companionKey));
    // The source changes after automation scheduled a refresh.
    f.graph.assignments.set(sourceKey, [
      {
        ...sourceRows[0],
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: randomUUID() },
      },
    ]);
    const job = await f.worker.assignmentInheritance.queueCompanionRefresh(
      f.tenant,
      f.recipe.id,
      'automatic',
    );
    assert.ok(job);
    const list = f.graph.list.bind(f.graph);
    const fault =
      typeof status === 'string'
        ? Object.assign(Error('Available app read failed'), { code: status })
        : Object.assign(Error('Available assignments are unavailable'), {
            status,
            code: 'GRAPH_HTTP_ERROR',
          });
    if (!status) f.graph.assignments.set(sourceKey, []);
    else
      f.graph.list = async (tenant, path, options) => {
        if (path.endsWith(`/${source.appId}/assignments`)) throw fault;
        return list(tenant, path, options);
      };
    const transient = !!status && status !== 403;
    if (transient)
      await assert.rejects(
        f.worker.assignmentInheritance.queueCompanionRefresh(f.tenant, f.recipe.id, 'automatic'),
        (error) => error === fault,
      );
    const writes = f.graph.writes.length;
    await f.worker.run(job);
    assert.equal(f.graph.writes.length, writes);
    assert.deepEqual(f.graph.assignments.get(companionKey), companionRows);
    const waiting = f.store.get('job', job.id);
    assert.equal(waiting.status, 'queued');
    const api = await operatorApi(f, t);
    const review = (await api('/attention')).data.items.find(
      (row) => row.kind === 'companion-source-review',
    );
    if (transient) {
      assert.equal(waiting.code, fault.code);
      assert.equal(waiting.waitReason, 'deliveryRetry');
      assert.equal(waiting.deliveryRetry.attempts, 1);
      assert.ok(Date.parse(waiting.notBefore) > Date.now());
      assert.equal(f.store.get('companionSourceReview', `${f.tenant.id}:${f.recipe.id}`), null);
      assert.equal(review, undefined);
    } else {
      assert.equal(waiting.code, 'COMPANION_SOURCE_REVIEW');
      assert.equal(review?.since, new Date().toISOString());
    }
    const publishes = f.calls.filter((call) => call === 'Publish').length;
    f.vendor.version = '1.2.4';
    f.worker.queueDiscovery(f.tenant.id, f.recipe.id, {}, 'operator');
    for (let i = 0; i < 4; i++) await f.step();
    assert.equal(f.calls.filter((call) => call === 'Publish').length, publishes);
    assert.equal(f.graph.writes.length, writes);
    f.graph.list = list;
    f.graph.assignments.set(sourceKey, sourceRows);
    await f.worker.assignmentInheritance.queueCompanionRefresh(f.tenant, f.recipe.id, 'automatic');
    assert.ok(
      !(await api('/attention')).data.items.some((row) => row.kind === 'companion-source-review'),
    );
  });

test('a companion waiting for an Available target review has a wait clock and a six-hour attention item', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 8) });
  const f = applicationFixture(t);
  fixtureAssignmentWrites(f);
  const flow = await f.start({ ...available, future: 'inherit', companion: true });
  for (let i = 0; i < 10; i++) await f.step();
  assert.equal(f.store.get('deploymentFlow', flow.id).status, 'completed');
  const source = f.store.all('publication', f.tenant.id).find((p) => !p.updatesOnly);
  const sourceKey = `${f.tenant.id}:${source.appId}`;
  const sourceRows = structuredClone(f.graph.assignments.get(sourceKey));
  const changedRows = [
    {
      ...sourceRows[0],
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: randomUUID() },
    },
  ];
  f.graph.assignments.set(sourceKey, structuredClone(changedRows));
  const job = await f.worker.assignmentInheritance.queueCompanionRefresh(
    f.tenant,
    f.recipe.id,
    'automatic',
  );
  f.graph.assignments.set(sourceKey, []);
  const started = Date.now();
  await f.worker.run(job);
  const waiting = () => f.store.get('job', job.id);
  assert.equal(waiting().code, 'COMPANION_SOURCE_REVIEW');
  assert.equal(waiting().lifecycleWaitStartedAt, started);
  t.mock.timers.tick(61 * 60_000);
  await f.worker.run(waiting());
  // The standard back-off: five minutes after the first hour.
  assert.equal(Date.parse(waiting().notBefore), Date.now() + 5 * 60_000);
  assert.equal(waiting().lifecycleWaitStartedAt, started);
  const api = await operatorApi(f, t);
  const alert = async () =>
    (await api('/attention')).data.items.find((row) => row.id === 'delivery-wait:' + job.id);
  assert.equal(await alert(), undefined);
  t.mock.timers.tick(5 * 60 * 60_000);
  await f.worker.run(waiting());
  const item = await alert();
  assert.equal(item?.since, new Date(started).toISOString());
  assert.equal(item.action.type, 'application');
  assert.equal(item.action.id, f.recipe.id);
  // The review resolves itself once the Available app has its targets again.
  f.graph.assignments.set(sourceKey, changedRows);
  t.mock.timers.tick(15 * 60_000);
  await f.worker.run(waiting());
  assert.equal(waiting().status, 'succeeded', waiting().error);
  assert.equal(await alert(), undefined);
});

test('All Users supports Required, Available and Uninstall without group IDs; filters and exclusions keep their Graph types', async () => {
  for (const intent of ['required', 'available', 'uninstall']) {
    const filter = { id: randomUUID(), mode: 'include' },
      value = directAssignmentSchema.parse({ target: 'allUsers', intent, filter });
    const body = assignmentBody(null, value);
    assert.equal(body.target['@odata.type'], '#microsoft.graph.allLicensedUsersAssignmentTarget');
    assert.equal(body.target.groupId, undefined);
    assert.equal(body.target.deviceAndAppManagementAssignmentFilterId, filter.id);
    const excluded = assignmentBody(randomUUID(), value, true);
    assert.equal(excluded.target['@odata.type'], '#microsoft.graph.exclusionGroupAssignmentTarget');
    assert.equal(excluded.target.deviceAndAppManagementAssignmentFilterId, undefined);
  }
  assert.throws(() =>
    directAssignmentSchema.parse({
      target: 'allUsers',
      groupIds: [randomUUID()],
      intent: 'required',
    }),
  );
  assert.throws(() => directAssignmentSchema.parse({ target: 'allDevices', intent: 'available' }));
  const f = fixture();
  try {
    const app = f.graph.add(f.tenant.id),
      pub = { tenantId: f.tenant.id, recipeId: f.recipe.id, appId: app.id };
    await f.worker.deployment.assign(
      f.tenant,
      pub,
      { target: 'allDevices', intent: 'required' },
      new Date(),
    );
    await f.worker.deployment.assign(
      f.tenant,
      pub,
      { target: 'allUsers', intent: 'available' },
      new Date(),
    );
    await f.worker.deployment.assign(
      f.tenant,
      pub,
      { target: 'allUsers', intent: 'available' },
      new Date(),
    );
    assert.equal(f.graph.assignments.get(f.tenant.id + ':' + app.id).length, 2);
  } finally {
    f.store.close();
  }
});
test('guided deployment runs all four stages, survives coordinator replacement, and never duplicates an upload on repeated ticks', async () => {
  const f = fixture();
  try {
    const plan = await f.start({ future: 'same' });
    await f.step();
    const restarted = new GuidedDeployment(f.store, f.worker);
    f.worker.guidedDeployment = restarted;
    await restarted.tick();
    for (let i = 0; i < 7; i++) await f.step();
    const done = f.store.get('deploymentFlow', plan.id);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(done.jobs.length, 4);
    assert.deepEqual(f.calls, ['Discover', 'Build', 'Publish']);
    assert.equal(
      f.graph.assignments.get(f.tenant.id + ':' + done.appId)[0].target['@odata.type'],
      '#microsoft.graph.allLicensedUsersAssignmentTarget',
    );
    const sub = f.store.get('subscription', `${f.tenant.id}:${f.recipe.id}`);
    assert.equal(sub.assignmentMode, 'direct');
    assert.equal(sub.directAssignment.target, 'allUsers');
    assert.equal(sub.directAssignment.intent, 'required');
    assert.equal(f.store.all('rollout').length, 0);
  } finally {
    f.store.close();
  }
});
test('guided deployment replaces other per-line sources only when explicitly requested', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  for (const future of ['inherit', 'inheritUpdate']) {
    const f = fixture();
    try {
      f.store.put('subscription', {
        id: f.tenant.id + ':' + f.recipe.id,
        tenantId: f.tenant.id,
        recipeId: f.recipe.id,
        assignmentMode: 'inherit',
        inheritanceSources: { install: randomUUID(), update: randomUUID() },
      });
      const plan = await f.start({
        purpose: 'available',
        assignment: { target: 'allUsers', intent: 'available' },
        future,
        replaceOtherLines: true,
        companion: false,
      });
      for (let i = 0; i < 7; i++) await f.step();
      const done = f.store.get('deploymentFlow', plan.id);
      assert.equal(done.status, 'completed', done.error);
      const sub = f.store.get('subscription', f.tenant.id + ':' + f.recipe.id);
      assert.equal(sub.assignmentMode, 'inherit');
      assert.equal(sub.inheritanceSources, null);
      assert.equal(sub.inheritFromPublicationId, done.publicationId);
      assert.equal(sub.inheritanceBehavior, future === 'inheritUpdate' ? 'updateOnly' : 'preserve');
      assert.equal(sub.inheritanceDirectoryId, f.tenant.directoryId);
      assert.ok(sub.inheritancePolicyId);
    } finally {
      f.store.close();
    }
  }
});

test('guided update-only upload stays unassigned and future uploads follow the reviewed deployment lines', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = fixture();
  t.after(() => f.store.close());
  f.store.put('subscription', {
    id: f.tenant.id + ':' + f.recipe.id,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: false,
    updatePurpose: 'install',
  });
  await assert.rejects(f.start({ purpose: 'uploadUpdate' }), /must not include assignments/);
  const plan = await f.start({ purpose: 'uploadUpdate', assignment: undefined, future: 'upload' });
  for (let i = 0; i < 4; i++) await f.step();
  const saved = f.store.get('deploymentFlow', plan.id);
  assert.equal(saved.status, 'completed', saved.error);
  assert.equal(f.store.get('publication', saved.publicationId).updatesOnly, true);
  assert.deepEqual(f.worker.purposes(f.tenant, f.recipe.id), [true]);
  assert.equal(
    f.store.all('job', f.tenant.id).some((job) => job.kind === 'assign'),
    false,
  );
  assert.deepEqual(f.graph.writes, []);
});

test('guided completion carries the saved assignment intent into the future policy', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = fixture();
  t.after(() => f.store.close());
  const plan = await f.start({ future: 'same' });
  const assignment = { ...plan.assignment, intent: 'available' };
  // Completion consumes durable plans independently of the submission schema.
  f.guided.complete({ ...plan, assignment }, { tenant: f.tenant });
  assert.deepEqual(
    f.store.get('subscription', f.tenant.id + ':' + f.recipe.id).directAssignment,
    assignment,
  );
});

test('confirmed upload preparation failures can resume while transport failures still require reconciliation', async () => {
  for (const safe of [true, false]) {
    const f = fixture();
    try {
      const plan = await f.start({ purpose: 'upload', assignment: undefined });
      await f.step();
      await f.step();
      const original = f.worker.runner;
      f.worker.runner = async (root, action, input) => {
        if (action === 'Publish') {
          if (safe)
            throw Object.assign(Error('Package integrity check failed'), {
              code: 'PUBLISH_PACKAGE_INTEGRITY',
              uploadAttempted: false,
            });
          throw Error('Connection lost after starting the upload');
        }
        return original(root, action, input);
      };
      await f.step();
      const stopped = f.store.get('deploymentFlow', plan.id),
        job = f.store.get('job', stopped.jobId);
      assert.equal(stopped.status, 'attention');
      assert.equal(job.uploadAttempted, !safe);
      if (safe) {
        f.worker.runner = original;
        f.guided.resume(f.tenant.id, plan.id);
        await f.step();
        assert.equal(f.store.get('deploymentFlow', plan.id).status, 'completed');
        assert.equal(f.calls.filter((x) => x === 'Publish').length, 1);
      } else {
        assert.throws(() => f.guided.resume(f.tenant.id, plan.id), /existing upload/);
      }
    } finally {
      f.store.close();
    }
  }
});

test('a guided upload retries a confirmed pre-write transport failure without operator action', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-27T12:00:00Z') });
  const f = fixture();
  t.after(() => f.store.close());
  const plan = await f.start({ purpose: 'upload', assignment: undefined });
  await f.step();
  await f.step();
  const original = f.worker.runner;
  let first = true;
  f.worker.runner = async (root, action, input) => {
    if (action === 'Publish' && first) {
      first = false;
      throw Object.assign(Error('Unable to connect to the remote server'), {
        uploadAttempted: false,
      });
    }
    return original(root, action, input);
  };
  await f.step();
  const active = f.store.get('deploymentFlow', plan.id);
  const queued = f.store.get('job', active.jobId);
  assert.equal(active.status, 'active');
  assert.equal(queued.status, 'queued');
  t.mock.timers.setTime(Date.parse(queued.notBefore));
  await f.step();
  assert.equal(f.store.get('deploymentFlow', plan.id).status, 'completed');
  assert.equal(f.calls.filter((step) => step === 'Publish').length, 1);
});

test('upload only stops after verified publication; repeat deployment reuses the matching artifact and Intune app', async () => {
  const f = fixture();
  try {
    const first = await f.start({ purpose: 'upload', assignment: undefined });
    for (let i = 0; i < 5; i++) await f.step();
    assert.equal(f.store.get('deploymentFlow', first.id).status, 'completed');
    assert.equal(f.graph.writes.length, 0);
    const build = f.store.all('build', f.tenant.id)[0];
    const preview = () => f.guided.preview(f.tenant.id, f.recipe.id);
    assert.equal((await preview()).packageAction, 'reuse');
    f.store.put('build', {
      ...build,
      installerFacts: { ...build.installerFacts, modules: ['powershell/Retired.ps1'] },
    });
    assert.equal((await preview()).packageAction, 'build');
    f.store.put('build', build);
    const second = await f.start({ purpose: 'upload', assignment: undefined });
    for (let i = 0; i < 5; i++) await f.step();
    assert.equal(f.store.get('deploymentFlow', second.id).status, 'completed');
    assert.equal(f.calls.filter((c) => c === 'Build').length, 1);
    assert.equal(f.calls.filter((c) => c === 'Publish').length, 1);
  } finally {
    f.store.close();
  }
});
test('settings changes stop work; cancellation prevents later stages and retry cannot bypass uncertain uploads', async () => {
  const f = fixture();
  try {
    const p = await f.start();
    f.store.put('tenant', { ...f.tenant, settings: { ...defaults, companyName: 'Changed' } });
    await f.guided.tick();
    assert.equal(f.store.get('deploymentFlow', p.id).status, 'attention');
    assert.equal(f.calls.length, 0);
    assert.throws(() => f.guided.resume(f.tenant.id, p.id), /changed/);
    f.guided.cancel(f.tenant.id, p.id);
    const next = await f.start();
    await f.guided.tick();
    f.guided.cancel(f.tenant.id, next.id);
    await f.step();
    assert.equal(f.calls.length, 0);
    const upload = await f.start();
    await f.step();
    await f.step();
    const job = f.store.get('job', f.store.get('deploymentFlow', upload.id).jobId);
    assert.equal(job.kind, 'publish');
    f.store.put('job', { ...job, status: 'interrupted', uploadAttempted: true });
    await f.guided.tick();
    assert.throws(() => f.guided.resume(f.tenant.id, upload.id), /existing upload/);
    assert.equal(f.calls.includes('Publish'), false);
  } finally {
    f.store.close();
  }
});
test('validation gates pause before upload and partial assignments resume without adding another app', async () => {
  const f = fixture();
  try {
    let blocked = true;
    f.worker.readiness = {
      assertPublish() {
        if (blocked) throw Error('Endpoint evidence required');
        return {};
      },
      claimOverride() {
        return this.assertPublish();
      },
    };
    const group = randomUUID(),
      p = await f.start({
        assignment: { target: 'groups', groupIds: [group], intent: 'required' },
      });
    await f.step();
    await f.step();
    assert.equal(f.store.get('deploymentFlow', p.id).status, 'attention');
    assert.equal(f.calls.includes('Publish'), false);
    blocked = false;
    f.guided.resume(f.tenant.id, p.id);
    f.graph.failGroup = group;
    await f.step();
    await f.step();
    assert.equal(f.store.get('deploymentFlow', p.id).step, 'assign');
    assert.equal(f.store.get('deploymentFlow', p.id).status, 'attention');
    f.graph.failGroup = null;
    f.guided.resume(f.tenant.id, p.id);
    await f.step();
    assert.equal(f.store.get('deploymentFlow', p.id).status, 'completed');
    assert.equal(f.calls.filter((c) => c === 'Publish').length, 1);
  } finally {
    f.store.close();
  }
});
test('start is idempotent and refuses cross-customer IDs, stale previews and mismatched intents', async () => {
  const f = fixture();
  try {
    const value = {
      recipeId: f.recipe.id,
      revision: (await f.guided.preview(f.tenant.id, f.recipe.id)).revision,
      requestId: randomUUID(),
      purpose: 'required',
      assignment: { target: 'allUsers', intent: 'required' },
    };
    const [a, b] = await Promise.all([
      f.guided.start(f.tenant.id, value, 'a'),
      f.guided.start(f.tenant.id, value, 'a'),
    ]);
    assert.equal(a.id, b.id);
    assert.equal(f.store.all('deploymentFlow').length, 1);
    await assert.rejects(() => f.guided.start('foreign', value, 'a'), /unavailable/);
    assert.equal(f.store.get('deploymentFlow', a.id).tenantId, f.tenant.id);
    await assert.rejects(
      () => f.guided.start(f.tenant.id, { ...value, purpose: 'available' }, 'a'),
      /intent/,
    );
    f.guided.cancel(f.tenant.id, a.id);
    await assert.rejects(() => f.start({ revision: 'a'.repeat(64) }), /Settings changed/);
  } finally {
    f.store.close();
  }
});
test('automatic updates use saved All Users targeting and stop if that policy is disabled before assignment', async () => {
  const f = fixture();
  try {
    const plan = await f.start({
      purpose: 'required',
      assignment: { target: 'allUsers', intent: 'required' },
      future: 'same',
    });
    for (let i = 0; i < 5; i++) await f.step();
    const done = f.store.get('deploymentFlow', plan.id),
      publish = f.worker.enqueue(
        'publish',
        f.tenant.id,
        {
          recipeId: f.recipe.id,
          buildId: done.buildId,
          updatesOnly: true,
          publicationKey: randomUUID(),
          automatic: true,
        },
        'automatic',
      );
    await f.worker.run(publish);
    assert.equal(f.store.get('job', publish.id).status, 'succeeded');
    const assignment = f.store.all('job').find((j) => j.kind === 'assign' && j.payload.automatic);
    assert.equal(assignment.payload.assignment.target, 'allUsers');
    assert.equal(assignment.payload.assignment.intent, 'required');
    const before = f.graph.writes.length,
      sub = f.store.get('subscription', `${f.tenant.id}:${f.recipe.id}`);
    f.store.put('subscription', { ...sub, enabled: false });
    await f.worker.run(assignment);
    assert.equal(f.store.get('job', assignment.id).status, 'cancelled');
    assert.equal(f.graph.writes.length, before);
    f.store.put('subscription', { ...sub, enabled: true });
    f.store.put('ringTemplate', {
      id: f.tenant.id,
      rings: [
        {
          name: 'Broad',
          target: 'allDevices',
          intent: 'required',
          groupIds: [],
          excludeGroupIds: [],
          delayHours: 0,
          requireApproval: false,
          deadlineDays: 0,
        },
      ],
    });
    const pub = f.store.all('publication', f.tenant.id).find((p) => p.automatic);
    f.store.put('publication', { ...pub, assignmentMode: 'rings' });
    f.worker.schedule();
    assert.equal(f.store.all('rollout').length, 0);
  } finally {
    f.store.close();
  }
});
test('guided deployment configures its own new publication instead of blocking on it', async (t) => {
  const f = applicationFixture(t),
    plan = await f.start(available);
  for (let i = 0; i < 5; i++) await f.step();
  const done = f.store.get('deploymentFlow', plan.id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(f.store.get('publication', done.publicationId).configurationStatus, 'completed');
  assert.equal(f.calls.filter((c) => c === 'Publish').length, 1);
});
test('publication configuration retry finishes a guided upload, so the deployment continues without another upload', async (t) => {
  const f = applicationFixture(t);
  f.failConfigurationOnce();
  const plan = await f.start(available);
  for (let i = 0; i < 3; i++) await f.step();
  const stopped = f.store.get('deploymentFlow', plan.id),
    job = f.store.get('job', stopped.jobId);
  assert.equal(stopped.status, 'attention');
  assert.equal(job.status, 'failed');
  assert.equal(
    f.store.get('publication', job.payload.publicationKey).configurationStatus,
    'failed',
  );
  const api = await operatorApi(f, t),
    retry = await api(
      `/publications/${job.payload.publicationKey}/configuration/retry`,
      'POST',
      {},
    );
  assert.equal(retry.status, 200, retry.data.error);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
  f.guided.resume(f.tenant.id, plan.id);
  for (let i = 0; i < 3; i++) await f.step();
  const done = f.store.get('deploymentFlow', plan.id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.appId, f.store.get('job', job.id).result.appId);
  assert.equal(f.calls.filter((c) => c === 'Publish').length, 1);
});
test('deleting an upload whose Intune app is already gone resolves its failed job, so the package can be deployed again', async (t) => {
  const f = applicationFixture(t);
  f.failConfigurationOnce();
  const first = await f.start(available);
  for (let i = 0; i < 3; i++) await f.step();
  const job = f.store.get('job', f.store.get('deploymentFlow', first.id).jobId),
    publication = f.store.get('publication', job.payload.publicationKey);
  // Earlier releases finished this configuration without resolving the guided upload; the app was then deleted outside the console.
  await f.worker.configurePublication(
    f.tenant,
    publication,
    f.store.get('build', publication.buildId),
  );
  f.guided.cancel(f.tenant.id, first.id);
  // The linked publication can be reused while its app exists.
  const linkable = await f.start(available);
  for (let i = 0; i < 3; i++) await f.step();
  const linkedFlow = f.store.get('deploymentFlow', linkable.id);
  assert.equal(linkedFlow.status, 'active', linkedFlow.error);
  assert.equal(f.calls.filter((call) => call === 'Publish').length, 1);
  f.guided.cancel(f.tenant.id, linkable.id);
  f.graph.appsByTenant.delete(f.tenant.id + ':' + publication.appId);
  const second = await f.start(available);
  for (let i = 0; i < 3; i++) await f.step();
  const deleted = new RegExp(
    `Intune app ${publication.appId}, which no longer exists in Intune.*Published to Intune, choose Delete from Intune for version ${publication.version.replaceAll('.', '\\.')}`,
  );
  assert.match(f.store.get('deploymentFlow', second.id).error, deleted);
  const api = await operatorApi(f, t),
    find = await api(`/jobs/${job.id}/find-upload`, 'POST', {});
  assert.ok(find.status >= 400);
  assert.match(find.data.error, deleted);
  const publish = await api(`/builds/${publication.buildId}/publish`, 'POST', {
    updatesOnly: false,
  });
  assert.ok(publish.status >= 400);
  assert.match(publish.data.error, deleted);
  const preview = await f.removal.preview(f.tenant, publication.appId);
  assert.equal(preview.missing, true);
  assert.deepEqual(preview.reasons, []);
  assert.deepEqual(preview.uploadJobIds, [job.id]);
  await f.removal.remove(
    f.tenant,
    publication.appId,
    { revision: preview.revision, confirmAppId: publication.appId },
    'operator',
  );
  assert.equal(f.store.get('job', job.id).status, 'cancelled');
  assert.ok(f.store.get('publication', publication.id).deletedAt);
  f.guided.resume(f.tenant.id, second.id);
  for (let i = 0; i < 3; i++) await f.step();
  const done = f.store.get('deploymentFlow', second.id);
  assert.equal(done.status, 'completed', done.error);
  assert.notEqual(done.appId, publication.appId);
  assert.equal(f.calls.filter((c) => c === 'Publish').length, 2);
});

test('guided review shows live targets and keeps the other line by default', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 25) });
  const f = fixture();
  t.after(() => f.store.close());
  const add = (updatesOnly, version, assigned) => {
    const app = f.graph.add(f.tenant.id);
    if (assigned) f.graph.assignments.set(f.tenant.id + ':' + app.id, [assigned]);
    return f.store.put('publication', {
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      appId: app.id,
      version,
      updatesOnly,
      createdAt: new Date().toISOString(),
    });
  };
  const groupId = randomUUID();
  const install = add(false, '1.1.0', {
    intent: 'required',
    target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId },
  });
  t.mock.timers.tick(1000);
  add(false, '1.1.1', null);
  const update = add(true, '1.1.0', {
    intent: 'required',
    target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' },
  });
  f.store.put('subscription', {
    id: f.tenant.id + ':' + f.recipe.id,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    assignmentMode: 'inherit',
    inheritanceSources: { install: install.id, update: update.id },
    inheritanceBehavior: 'preserve',
    retirePreviousAssignments: false,
    inheritanceTiming: 'shift',
  });
  const preview = await f.guided.preview(f.tenant.id, f.recipe.id, 'inherit', 'required');
  assert.deepEqual(preview.currentTargets, [{ target: 'group', groupId, intent: 'required' }]);
  assert.deepEqual(preview.coverage, {
    install: {
      currentSource: { publicationId: install.id, appId: install.appId, version: '1.1.0' },
      effect: 'replace-source',
    },
    update: {
      currentSource: { publicationId: update.id, appId: update.appId, version: '1.1.0' },
      effect: 'unchanged',
    },
  });
  assert.equal(
    (await f.guided.preview(f.tenant.id, f.recipe.id, 'inherit', 'required', true)).coverage.update
      .effect,
    'remove-source',
  );
  const plan = await f.start({ future: 'inherit' });
  for (let i = 0; i < 7; i++) await f.step();
  const done = f.store.get('deploymentFlow', plan.id);
  assert.equal(done.status, 'completed', done.error);
  const sub = f.store.get('subscription', f.tenant.id + ':' + f.recipe.id);
  assert.deepEqual(sub.inheritanceSources, { install: done.publicationId, update: update.id });
  assert.equal(sub.retirePreviousAssignments, false);
  assert.equal(sub.inheritanceTiming, 'shift');
});

test('item 9: a guided deployment proceeds past a package update that waits for it', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 9, 8) });
  const f = applicationFixture(t);
  fixtureAssignmentWrites(f);
  const flow = await f.start();
  t.mock.timers.tick(60_000);
  // A package update queued after the flow waits for the flow, as the package update guard defers it.
  const update = f.store.put('job', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'queued',
    origin: 'automatic',
    createdAt: new Date().toISOString(),
    payload: {
      recipeId: f.recipe.id,
      replacement: { appId: randomUUID(), publicationId: randomUUID() },
    },
    waitReason: 'deliveryDeferred',
    code: 'PACKAGE_REVISION_ROLLOUT_PENDING',
    details: { flowId: flow.id, status: 'active' },
    lifecycleWaitStartedAt: Date.now(),
  });
  const step = async () => {
    await f.guided.tick();
    const job = f.store
      .all('job', f.tenant.id)
      .find((j) => j.status === 'queued' && j.id !== update.id);
    if (job) await f.worker.run(job);
    await f.guided.tick();
  };
  for (let i = 0; i < 12; i++) await step();
  const finished = f.store.get('deploymentFlow', flow.id);
  assert.equal(finished.status, 'completed', finished.error);
  // The flow's own jobs share the flow's place in line, ahead of the waiting update.
  for (const id of finished.jobs)
    assert.deepEqual(f.store.get('job', id, f.tenant.id).payload.lifecycleOrder, {
      id: flow.id,
      createdAt: flow.createdAt,
    });
  assert.equal(f.store.get('job', update.id, f.tenant.id).status, 'queued');
});

// A requeued package update that keeps its earlier place in line than the guided deployment.
function earlierUpdate(f) {
  return f.store.put('job', {
    id: randomUUID(),
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'queued',
    origin: 'automatic',
    createdAt: new Date().toISOString(),
    payload: {
      recipeId: f.recipe.id,
      automatic: true,
      lifecycleOrder: { id: randomUUID(), createdAt: new Date(Date.now() - hour).toISOString() },
      replacement: { appId: randomUUID(), publicationId: randomUUID() },
    },
  });
}

test('a guided deployment waits behind earlier work with a clock and stops for review after 14 days', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 9, 8) });
  const f = applicationFixture(t);
  fixtureAssignmentWrites(f);
  const flow = await f.start();
  t.mock.timers.tick(60_000);
  const update = earlierUpdate(f);
  const begun = Date.now();
  await f.guided.tick();
  // The earlier update goes first: the deployment waits, with the update named as its reason.
  const waiting = f.store.get('deploymentFlow', flow.id);
  assert.equal(waiting.status, 'active');
  assert.equal(waiting.code, 'PACKAGE_REVISION_PENDING');
  assert.match(waiting.error, /package update/);
  assert.equal(waiting.lifecycleWait.startedAt, begun);
  assert.equal(Date.parse(waiting.waitNotBefore), begun + 60_000);
  // Nothing runs again before the back-off has passed.
  await f.guided.tick();
  assert.deepEqual(f.store.get('deploymentFlow', flow.id), waiting);
  // The back-off grows from 1 to 5 to 15 minutes; the clock is kept.
  t.mock.timers.tick(hour);
  await f.guided.tick();
  const later = f.store.get('deploymentFlow', flow.id);
  assert.equal(later.lifecycleWait.startedAt, begun);
  assert.equal(Date.parse(later.waitNotBefore), Date.now() + 5 * 60_000);
  t.mock.timers.tick(5 * hour);
  await f.guided.tick();
  assert.equal(
    Date.parse(f.store.get('deploymentFlow', flow.id).waitNotBefore),
    Date.now() + 15 * 60_000,
  );
  const item = new Attention(f.store)
    .forTenant(f.tenant.id)
    .find((row) => row.id === 'deployment-wait:' + flow.id);
  assert.ok(item, 'A wait of 6 hours reaches attention');
  assert.equal(item.since, new Date(begun).toISOString());
  // At the 14-day limit the deployment stops for review and changes nothing.
  t.mock.timers.tick(14 * 24 * hour - 6 * hour);
  await f.guided.tick();
  const stopped = f.store.get('deploymentFlow', flow.id);
  assert.equal(stopped.status, 'attention');
  assert.equal(stopped.code, 'LIFECYCLE_WAIT_ENDED');
  assert.match(stopped.error, /14 days.*Nothing was changed/);
  assert.equal(stopped.lifecycleWait, undefined);
  assert.deepEqual(stopped.jobs, waiting.jobs);
  assert.equal(f.store.get('job', update.id, f.tenant.id).status, 'queued');
  // The later deployment never holds the earlier update back.
  f.worker.packageRevisions.guard(
    f.tenant,
    { appId: update.payload.replacement.appId, recipeId: f.recipe.id },
    update.id,
  );
});

test('a waiting guided deployment continues by itself when the earlier work finishes', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 9, 8) });
  const f = applicationFixture(t);
  fixtureAssignmentWrites(f);
  const flow = await f.start();
  t.mock.timers.tick(60_000);
  const update = earlierUpdate(f);
  await f.guided.tick();
  const waiting = f.store.get('deploymentFlow', flow.id);
  assert.ok(waiting.lifecycleWait);
  f.store.put('job', {
    ...f.store.get('job', update.id, f.tenant.id),
    status: 'cancelled',
    finishedAt: new Date().toISOString(),
  });
  t.mock.timers.tick(60_000);
  await f.guided.tick();
  const resumed = f.store.get('deploymentFlow', flow.id);
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.lifecycleWait, undefined);
  assert.equal(resumed.error, undefined);
  assert.equal(resumed.code, undefined);
  assert.ok(resumed.jobs.length >= waiting.jobs.length);
});

test('pending WinGet keeps guided discovery active through recovery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 1) });
  const f = applicationFixture(t);
  f.store.put('recipe', { ...f.recipe, wingetId: 'Fixture.Editor' });
  const flow = await f.start();
  await f.guided.tick();
  const current = () => f.store.get('deploymentFlow', flow.id);
  assert.match(current().error || '', /Waiting for the WinGet list/);
  assert.equal(current().jobId, undefined);
  f.worker.recover();
  await f.guided.tick();
  assert.equal(current().status, 'active');
  f.worker.catalogue = null;
  await f.guided.tick();
  const job = f.store.get('job', current().jobId);
  assert.equal(job.kind, 'discover');
  assert.equal(current().error, undefined);
  f.worker.catalogue = f.catalogue;
  f.store.put('job', { ...job, status: 'running' });
  f.worker.recover();
  await f.worker.dispatch();
  await f.guided.tick();
  assert.equal(current().status, 'active');
  assert.equal(f.store.get('job', job.id).status, 'queued');
  f.worker.catalogue = null;
  await f.worker.dispatch();
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
});

test('a guided check whose profile changed ends at once instead of waiting for WinGet', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 1) });
  const f = applicationFixture(t);
  const recipe = f.store.put('recipe', { ...f.recipe, wingetId: undefined });
  const flow = await f.start();
  await f.guided.tick();
  const { jobId } = f.store.get('deploymentFlow', flow.id);
  f.store.put('recipe', { ...recipe, wingetId: 'Fixture.Editor' });
  await f.worker.dispatch();
  const job = f.store.get('job', jobId);
  assert.equal(job.status, 'failed');
  assert.match(job.error, /settings changed/);
});
