import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { VersionTransitions } from '../server/version-transitions.js';
import { UpdatePolicies } from '../server/update-policy.js';
import { Attention } from '../server/attention.js';
import { Graph } from '../server/graph.js';
import { Worker } from '../server/worker.js';
import { IntuneConfiguration } from '../server/intune-configuration.js';
import { IntuneConfigurationGraph } from './intune-configuration-fixture.js';
import {
  FakeTransitionGraph,
  seedVersionTransitions,
  transitionIds as ids,
  transitionDependency,
  transitionAssignment,
} from './version-transitions-fixture.js';
import { tempDir } from './temp.js';
import { createApplication } from '../server/index.js';
import { captureUpdatePolicy } from '../server/write-gate.js';
const pinned = new WeakSet();
function fixture(t) {
  if (!pinned.has(t)) {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-08T12:00:00Z') });
    pinned.add(t);
  }
  const clock = {
    get now() {
      return Date.now();
    },
    set now(ms) {
      t.mock.timers.setTime(ms);
    },
  };
  const store = new Store(':memory:', {
    dataDir: tempDir('factory-transition-'),
    now: () => clock.now,
  });
  t.after(() => store.close());
  const graph = new FakeTransitionGraph(),
    seed = seedVersionTransitions(store),
    worker = { deployment: { locks: new Set() } },
    service = new VersionTransitions(store, graph, worker, { now: () => clock.now });
  return { store, graph, ...seed, worker, clock, service };
}

test('transition eligibility uses comparable versions and the original publication directory on both sides', async (t) => {
  const f = fixture(t);
  const candidates = () =>
    f.service.candidates(f.tenant, { sourcePublicationId: f.source.id }).publications;
  f.store.put('publication', { ...f.target, version: '1.0.0' });
  assert.deepEqual(candidates(), []);
  await assert.rejects(f.service.preview(f.tenant, f.input), /different target version/);
  f.store.put('publication', f.target);
  for (const pub of [f.source, f.target]) {
    f.store.put('publication', { ...pub, directoryId: 'former-directory' });
    await assert.rejects(f.service.preview(f.tenant, f.input), /publication changed/);
    f.store.put('publication', pub);
  }
  const rebound = f.store.put('tenant', {
    ...f.tenant,
    directoryChangedAt: new Date(f.clock.now).toISOString(),
  });
  assert.deepEqual(f.service.candidates(rebound, {}).publications, []);
  await assert.rejects(f.service.preview(rebound, f.input), /source publication changed/);
  assert.deepEqual(f.graph.writes, []);
});

test('Installation transition carries original uninstall targets at final hand-over', async (t) => {
  const f = fixture(t);
  const uninstall = transitionAssignment(ids.pilot, 'uninstall');
  uninstall.target = { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' };
  const exclusion = transitionAssignment(ids.exclude, 'uninstall', true);
  f.graph.assignments.get(ids.source).push(uninstall, exclusion);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  const pilot = await f.service.advance(f.tenant, plan.id);
  assert.equal(pilot.rings[0].status, 'assigned', pilot.error);
  const uninstallTargets = () =>
    f.graph.assignments.get(ids.target).filter((row) => row.intent === 'uninstall');
  assert.deepEqual(
    uninstallTargets().map((row) => row.target),
    [exclusion.target],
  );
  assert.ok(f.graph.assignments.get(ids.source).some((row) => row.id === uninstall.id));
  f.clock.now += 25 * 3600000;
  f.service.control(f.tenant, plan.id, 'approve', 'reviewer', 1);
  const done = await f.service.advance(f.tenant, plan.id);
  assert.equal(done.status, 'completed', done.error);
  assert.deepEqual(
    uninstallTargets().map(({ target, settings }) => ({ target, settings })),
    [exclusion, uninstall].map(({ target, settings }) => ({ target, settings })),
  );
  assert.deepEqual(f.graph.assignments.get(ids.source), []);
});

test('uninstall targeting cannot qualify a pilot or an update-only transition', async (t) => {
  const f = fixture(t);
  f.graph.assignments.set(ids.source, [transitionAssignment(ids.pilot, 'uninstall')]);
  await assert.rejects(f.service.preview(f.tenant, f.input), /empty pilot/i);
  for (const pub of [f.source, f.target]) f.store.put('publication', { ...pub, updatesOnly: true });
  await assert.rejects(f.service.preview(f.tenant, f.input), /non-Required/);
  assert.deepEqual(f.graph.writes, []);
});

test('installation transition copies reviewed requirements before targeting and reconciles a lost response', async (t) => {
  const f = fixture(t);
  const registry = {
    '@odata.type': '#microsoft.graph.win32LobAppRegistryRequirement',
    keyPath: 'HKEY_LOCAL_MACHINE\\Software\\Fixture',
    detectionType: 'exists',
  };
  const script = {
    '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptRequirement',
    scriptContent: 'Zml4dHVyZQ==',
    runAsAccount: 'system',
    detectionType: 'boolean',
    operator: 'equal',
    detectionValue: 'true',
  };
  const source = f.graph.apps.get(ids.source),
    target = f.graph.apps.get(ids.target);
  source.requirementRules = [registry, script];
  target.requirementRules = [registry];
  target.detectionRules = [{ displayName: 'Current version' }];
  const plan = await f.service.preview(f.tenant, f.input);
  assert.equal(plan.steps[0].kind, 'requirements');
  assert.equal(JSON.stringify(plan).includes(script.scriptContent), false);
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  f.graph.failAfterWrite = 1;
  const waiting = await f.service.advance(f.tenant, plan.id);
  assert.equal(f.graph.writes.length, 1);
  assert.deepEqual(f.graph.writes[0].body.requirementRules, [registry, script]);
  f.clock.now = Date.parse(waiting.writeNotBefore);
  const restarted = new VersionTransitions(f.store, f.graph, f.worker, { now: () => f.clock.now });
  const result = await restarted.advance(f.tenant, plan.id);
  assert.equal(result.rings[0].status, 'assigned', result.error);
  assert.equal(f.graph.writes.filter((w) => w.body?.requirementRules).length, 1);
  assert.deepEqual(f.graph.apps.get(ids.target).detectionRules, target.detectionRules);
  f.graph.apps.get(ids.target).requirementRules = [registry];
  f.clock.now += 25 * 3600000;
  restarted.control(f.tenant, plan.id, 'approve', 'reviewer', 1);
  const held = await restarted.advance(f.tenant, plan.id);
  assert.match(held.error, /requirements/i);
  assert.ok(f.graph.assignments.get(ids.source).some((row) => row.target.groupId === ids.broad));
});

test('a requirement added while checking final assignment scope blocks the transition POST', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const original = f.graph.request.bind(f.graph);
  let dispatching = false;
  f.graph.request = async (tenant, path, method = 'GET', body, options = {}) => {
    if (method === 'POST' && path.endsWith('/assignments')) {
      const afterGuard = options.afterAssignmentGuard;
      options = {
        ...options,
        afterAssignmentGuard: async () => {
          dispatching = true;
          try {
            await afterGuard();
          } finally {
            dispatching = false;
          }
        },
      };
    }
    const result = await original(tenant, path, method, body, options);
    if (dispatching && method === 'GET' && path.endsWith('/assignments'))
      f.graph.apps.get(ids.source).requirementRules = [
        {
          '@odata.type': '#microsoft.graph.win32LobAppFileSystemRequirement',
          path: 'C:/Fixture',
          fileOrFolderName: 'service.exe',
          detectionType: 'exists',
        },
      ];
    return result;
  };
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  const stopped = await f.service.advance(f.tenant, plan.id);
  assert.match(stopped.error, /requirements changed/i);
  assert.deepEqual(f.graph.assignments.get(ids.target), []);
});

test('an unreadable source requirement stops preview before any write', async (t) => {
  const f = fixture(t);
  const source = f.graph.apps.get(ids.source);
  delete source.requirementRules;
  await assert.rejects(f.service.preview(f.tenant, f.input), /full installation requirement/i);
  source.requirementRules = [
    {
      '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptRequirement',
      scriptContent: '***',
    },
  ];
  await assert.rejects(f.service.preview(f.tenant, f.input), /could not be read in full/i);
  assert.deepEqual(f.graph.writes, []);
});

test('a source requirement edited after preview blocks the first transition write', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.graph.apps.get(ids.source).requirementRules = [
    {
      '@odata.type': '#microsoft.graph.win32LobAppFileSystemRequirement',
      path: 'C:/Fixture',
      fileOrFolderName: 'service.exe',
      detectionType: 'exists',
    },
  ];
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  assert.match((await f.service.advance(f.tenant, plan.id)).error, /requirements changed/i);
  assert.deepEqual(f.graph.writes, []);
});

test('the second automatic delivery policy is rejected in both save directions', async (t) => {
  const f = fixture(t);
  const recipeId = f.source.recipeId;
  const policy = { recipeId, purpose: 'install', enabled: true, rings: f.input.rings };
  const updates = new UpdatePolicies(f.store, { worker: { queueDiscovery() {} } });
  const expected = { status: 409 };
  f.service.savePolicy(f.tenant, policy, 'operator');
  for (const mode of ['rings', 'current'])
    await assert.rejects(
      updates.save(f.tenant, recipeId, { mode, expectedUpdatedAt: null }, 'operator'),
      expected,
    );
  f.service.savePolicy(f.tenant, { ...policy, enabled: false }, 'operator');
  const ring = { ...f.input.rings[0], intent: 'required' };
  const excluded = ids.parent;
  f.store.put('ringTemplate', { id: f.tenant.id, tenantId: f.tenant.id, rings: [ring] });
  const saved = f.service.savePolicy(
    f.tenant,
    {
      ...policy,
      rings: [{ ...ring, excludeGroupIds: [excluded] }],
      enabled: false,
    },
    'operator',
  );
  assert.deepEqual(saved.rings[0].excludeGroupIds, [excluded]);
  await updates.save(f.tenant, recipeId, { mode: 'rings', expectedUpdatedAt: null }, 'operator');
  assert.throws(() => f.service.savePolicy(f.tenant, policy, 'operator'), expected);
  assert.equal(f.graph.writes.length, 0);
});

for (const refusal of ['pause', 'off', 'directory', 'installer', 'newer holder'])
  test(`automatic transition writes nothing after ${refusal}`, async (t) => {
    const f = fixture(t);
    const policy = f.service.savePolicy(
      f.tenant,
      {
        recipeId: f.source.recipeId,
        purpose: 'install',
        enabled: true,
        rings: f.input.rings,
      },
      'operator',
    );
    const plan = await f.service.preview(f.tenant, f.input, 'transition-scheduler', {
      writePolicy: captureUpdatePolicy(policy, 'transitionPolicy'),
    });
    f.service.control(f.tenant, plan.id, 'start', 'operator');
    if (refusal === 'pause') f.store.put('transitionPolicy', { ...policy, paused: true });
    if (refusal === 'off') f.store.put('transitionPolicy', { ...policy, enabled: false });
    if (refusal === 'directory') f.store.put('tenant', { ...f.tenant, directoryId: 'reconnected' });
    if (refusal === 'newer holder')
      f.store.put('publication', {
        ...f.target,
        id: 'newer-holder',
        appId: 'newer-holder-app',
        version: '3.0.0',
        assignmentsInheritedAt: new Date(f.clock.now).toISOString(),
      });
    if (refusal === 'installer') {
      const build = f.store.put('build', {
        tenantId: f.tenant.id,
        recipeId: f.source.recipeId,
        installerVersionEvidence: { verdict: 'mismatch' },
      });
      f.store.put('publication', { ...f.target, buildId: build.id });
    }
    const outcome = await f.service.advance(f.store.get('tenant', f.tenant.id), plan.id);
    assert.equal(
      outcome.code,
      {
        pause: 'WRITE_POLICY_PAUSED',
        off: 'WRITE_POLICY_CANCELLED',
        directory: 'WRITE_DIRECTORY_REVIEW',
        installer: 'INSTALLER_VERSION_MISMATCH',
        'newer holder': 'WRITE_VERSION_OBSOLETE',
      }[refusal],
    );
    assert.equal(f.graph.writes.length, 0);
    if (refusal === 'pause') {
      const attention = new Attention(f.store, { now: () => f.clock.now });
      const item = () =>
        attention.forTenant(f.tenant.id).find((row) => row.id === `transition-delivery:${plan.id}`);
      assert.ok(item());
      f.store.put('transitionPolicy', policy);
      assert.equal(item(), undefined);
      f.clock.now += 60_000;
      await f.service.advance(f.tenant, plan.id);
      const writes = f.graph.writes.length;
      assert.ok(writes);
      await f.service.advance(f.tenant, plan.id);
      assert.equal(f.graph.writes.length, writes);
    }
  });

test('a manually reviewed rollback may move assignments to an older version', async (t) => {
  const f = fixture(t);
  f.store.put('publication', {
    ...f.source,
    version: '3.0',
    assignmentsInheritedAt: new Date(f.clock.now).toISOString(),
  });
  f.graph.apps.get(f.source.appId).displayVersion = '3.0';
  const plan = await f.service.preview(f.tenant, f.input, 'operator');
  assert.equal(plan.targetVersion, '2.0');
  f.service.control(f.tenant, plan.id, 'start', 'operator');
  await f.service.advance(f.tenant, plan.id);
  assert.ok(f.graph.writes.length > 0);
});

test('a reviewed rollback can copy a lost newer inclusion that still blocks automatic writes', async (t) => {
  const f = fixture(t);
  const graph = new Graph('', null, { now: () => f.clock.now });
  graph.accessToken = async () => 'fixture-token';
  graph.validateGroups = async () => {};
  const worker = new Worker(f.store, graph, '', '', undefined, { now: () => f.clock.now });
  worker.deployment = f.worker.deployment;
  f.service.graph = graph;
  f.service.worker = worker;
  f.graph.assignments.set(ids.source, []);
  const assignmentPath = (appId) => `/deviceAppManagement/mobileApps/${appId}/assignments`;
  let lost = false;
  let readable = true;
  t.mock.method(globalThis, 'fetch', async (url, { method, body, headers }) => {
    if (method === 'GET' && url.pathname.endsWith(assignmentPath(ids.target)) && !readable)
      return Response.json({ error: { message: 'List unavailable' } }, { status: 403 });
    const result = await f.graph.request(f.tenant, url.href, method, body && JSON.parse(body), {
      headers,
    });
    if (method === 'POST' && url.pathname.endsWith(assignmentPath(ids.target)) && !lost) {
      lost = true;
      readable = false;
      return Response.json({ error: { message: 'Response lost' } }, { status: 502 });
    }
    return Response.json(result);
  });
  const rollout = f.store.put('rollout', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    appId: ids.target,
    version: f.target.version,
    publicationId: f.target.id,
    writePolicy: null,
    status: 'active',
    createdAt: new Date(f.clock.now).toISOString(),
    rings: [{ ...f.rings[0], status: 'pending' }],
  });
  await worker.rings();
  const pending = f.store.get('rollout', rollout.id);
  assert.ok(pending.rings[0].assignmentPending?.includes);
  assert.equal(f.graph.assignments.get(ids.target).length, 1);
  const cancelled = f.store.put('rollout', { ...pending, status: 'cancelled' });
  readable = true;
  await assert.rejects(
    graph.request(f.tenant, assignmentPath(ids.source), 'POST', transitionAssignment(ids.broad), {
      beforeWrite: () => {},
    }),
    { code: 'WRITE_VERSION_OBSOLETE' },
  );
  assert.equal(f.graph.assignments.get(ids.source).length, 0);
  // Start the reviewed path from the same unresolved dispatch as the automatic write.
  f.store.put('rollout', cancelled);

  const plan = await f.service.preview(f.tenant, {
    ...f.input,
    sourcePublicationId: f.target.id,
    targetPublicationId: f.source.id,
  });
  assert.equal(plan.writePolicy, null);
  f.service.control(f.tenant, plan.id, 'start', 'operator');
  const result = await f.service.advance(f.tenant, plan.id);
  assert.equal(
    result.steps.find((step) => step.kind === 'assignment-add')?.status,
    'completed',
    result.code || result.error,
  );
  assert.equal(f.graph.assignments.get(ids.source)[0]?.target.groupId, ids.pilot);
  assert.ok(f.store.get('rollout', rollout.id).rings[0].assignmentPending);
  assert.equal(f.graph.assignments.get(ids.source).length, 1);
});

test('transition compares assignments without null drift while preserving copied write bodies', async (t) => {
  const f = fixture(t),
    plan = await f.service.preview(f.tenant, f.input),
    request = f.graph.request.bind(f.graph),
    bodies = new Map(
      plan.steps
        .filter((s) => s.kind === 'assignment-add')
        .map((s) => [s.body.target.groupId, JSON.stringify(s.body)]),
    );
  f.graph.request = async (tenant, path, method = 'GET', body, ...rest) => {
    const result = await request(tenant, path, method, body, ...rest);
    if (method === 'POST' && path.endsWith('/assignments')) {
      assert.equal(JSON.stringify(body), bodies.get(body.target.groupId));
      for (const row of f.graph.assignments.get(ids.target)) {
        row.settings.inUseSettings = null;
        row.target.graphExtension = null;
      }
    }
    return result;
  };
  const result = await finish(f, plan);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(f.graph.assignments.get(ids.source), []);
});
async function finish(f, plan) {
  let p = f.service.control(
    f.tenant,
    plan.id,
    plan.status === 'planned' ? 'start' : 'resume',
    'admin',
  );
  p = await f.service.advance(f.tenant, p.id);
  if (p.status !== 'active') return p;
  f.clock.now += 25 * 3600000;
  f.service.control(f.tenant, p.id, 'approve', 'admin', 1);
  return f.service.advance(f.tenant, p.id);
}

test('metadata writes carry the Win32 type and reject an ETag change after the target read', async (t) => {
  const f = fixture(t),
    plan = await f.service.preview(f.tenant, f.input),
    step = plan.steps.find((s) => s.kind === 'metadata');
  assert.ok(step);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  const request = f.graph.request.bind(f.graph);
  let patch;
  f.graph.request = async (tenant, path, method, body, options) => {
    if (method === 'PATCH') {
      patch = { body, options };
      f.graph.apps.get(step.appId)['@odata.etag'] = 'changed';
    }
    return request(tenant, path, method, body, options);
  };
  await assert.rejects(
    f.service.step(f.tenant, f.store.get('versionTransition', plan.id), step),
    (e) => e.status === 412,
  );
  assert.equal(patch.body['@odata.type'], '#microsoft.graph.win32LobApp');
  assert.equal(patch.options.headers['If-Match'], 'W/"1"');
  assert.equal(f.graph.apps.get(step.appId).description, 'Target');
});

test('stages exact assignment settings, filters and incoming dependencies; retains publications and unrelated relationships', async (t) => {
  const f = fixture(t),
    { service, tenant, graph } = f;
  graph.relations.get(ids.target).push({
    '@odata.type': '#microsoft.graph.mobileAppSupersedence',
    targetId: ids.dependency,
    supersedenceType: 'update',
  });
  const source = structuredClone(graph.assignments.get(ids.source));
  const p = await service.preview(tenant, f.input, 'admin');
  assert.equal(graph.writes.length, 0);
  service.control(tenant, p.id, 'start', 'admin');
  let result = await service.advance(tenant, p.id);
  assert.equal(result.status, 'active');
  assert.equal(result.rings[0].status, 'assigned');
  assert.equal(result.rings[1].status, 'pending');
  assert.equal(
    graph.assignments.get(ids.target).filter((a) => a.target.groupId === ids.broad).length,
    0,
  );
  assert.equal(graph.relations.get(ids.parent)[0].targetId, ids.source);
  assert.deepEqual(
    graph.assignments.get(ids.target).find((a) => a.target.groupId === ids.pilot).settings,
    source.find((a) => a.target.groupId === ids.pilot).settings,
  );
  assert.equal(
    graph.assignments.get(ids.target).find((a) => a.target.groupId === ids.pilot).target
      .deviceAndAppManagementAssignmentFilterType,
    'include',
  );
  service.control(tenant, p.id, 'approve', 'admin', 1);
  result = await service.advance(tenant, p.id);
  assert.equal(result.status, 'active');
  f.clock.now += 25 * 3600000;
  result = await service.advance(tenant, p.id);
  assert.equal(result.status, 'completed');
  assert.deepEqual(graph.assignments.get(ids.source), []);
  assert.equal(
    graph.assignments.get(ids.target).find((a) => a.target.groupId === ids.broad).intent,
    'available',
  );
  assert.equal(graph.relations.get(ids.parent)[0].targetId, ids.target);
  assert.equal(graph.relations.get(ids.secondParent)[0].targetId, ids.target);
  assert.equal(graph.relations.get(ids.secondParent)[0].dependencyType, 'detect');
  assert.ok(graph.relations.get(ids.target).some((r) => r.supersedenceType === 'update'));
  assert.equal(f.store.all('publication', tenant.id).length, 2);
  assert.ok(f.store.events(tenant.id).some((e) => e.action === 'transition.completed'));
});

test('every accepted external write can lose its response and reconcile after process restart without duplicates', async (t) => {
  const baseline = fixture(t),
    preview = await baseline.service.preview(baseline.tenant, baseline.input);
  const done = await finish(baseline, preview);
  assert.equal(done.status, 'completed');
  const count = baseline.graph.writes.length;
  assert.equal(count, 10);
  for (let failure = 1; failure <= count; failure++) {
    const f = fixture(t),
      p = await f.service.preview(f.tenant, f.input);
    f.graph.failAfterWrite = failure;
    f.service.control(f.tenant, p.id, 'start', 'admin');
    let result = await f.service.advance(f.tenant, p.id);
    if (result.rings[0].status === 'assigned') {
      f.service.control(f.tenant, p.id, 'approve', 'admin', 1);
      f.clock.now += 25 * 3600000;
      result = await f.service.advance(f.tenant, p.id);
    }
    assert.equal(result.status, 'active', `failure ${failure}`);
    assert.ok(Date.parse(result.writeNotBefore) > f.clock.now, `failure ${failure}`);
    f.graph.failAfterWrite = 0;
    f.service = new VersionTransitions(f.store, f.graph, f.worker, { now: () => f.clock.now });
    f.clock.now = Date.parse(result.writeNotBefore);
    for (let turn = 0; turn < 4; turn++) {
      result = await f.service.advance(f.tenant, p.id);
      if (result.rings[0].status === 'assigned' && !result.rings[1].approvedAt)
        f.service.control(f.tenant, p.id, 'approve', 'admin', 1);
      f.clock.now += 25 * 3600000;
      if (result.status === 'completed') break;
    }
    assert.equal(result.status, 'completed', `resume ${failure}: ${result.error}`);
    assert.equal(f.graph.writes.length, count, `duplicate write ${failure}`);
    assert.deepEqual(f.graph.assignments.get(ids.source), []);
    assert.equal(f.graph.assignments.get(ids.target).length, 3);
  }
});

test('rejects cycles, ongoing rollouts, ownership mismatch, disconnected tenant and incomplete target content without writes', async (t) => {
  const f = fixture(t);
  f.graph.relations.set(ids.dependency, [transitionDependency(ids.target)]);
  await assert.rejects(() => f.service.preview(f.tenant, f.input), /cycle/);
  f.graph.relations.set(ids.dependency, []);
  f.store.put('rollout', { tenantId: f.tenant.id, recipeId: f.recipe.id, status: 'paused' });
  await assert.rejects(() => f.service.preview(f.tenant, f.input), /existing profile rollout/);
  for (const r of f.store.all('rollout')) f.store.remove('rollout', r.id);
  f.store.put('publication', { ...f.target, updatesOnly: true });
  await assert.rejects(() => f.service.preview(f.tenant, f.input), /purpose/);
  f.store.put('publication', f.target);
  await assert.rejects(
    () => f.service.preview({ ...f.tenant, directoryId: '' }, f.input),
    /Reconnect/,
  );
  f.graph.apps.get(ids.target).committedContentVersion = '';
  await assert.rejects(() => f.service.preview(f.tenant, f.input), /committed/);
  assert.equal(f.graph.writes.length, 0);
});

test('external source deletion and relationship drift stop the transition and preserve the edits', async (t) => {
  const f = fixture(t),
    p = await f.service.preview(f.tenant, f.input);
  f.graph.assignments.set(
    ids.source,
    f.graph.assignments.get(ids.source).filter((a) => a.target.groupId !== ids.pilot),
  );
  f.service.control(f.tenant, p.id, 'start', 'admin');
  let result = await f.service.advance(f.tenant, p.id);
  assert.equal(result.status, 'cancelled');
  assert.match(result.error, /source assignment is missing/i);
  assert.ok(!f.graph.assignments.get(ids.target).some((a) => a.target.groupId === ids.pilot));
  const g = fixture(t),
    q = await g.service.preview(g.tenant, g.input);
  g.graph.relations.get(ids.target).push(transitionDependency(ids.parent));
  g.service.control(g.tenant, q.id, 'start', 'admin');
  result = await g.service.advance(g.tenant, q.id);
  assert.equal(result.status, 'cancelled');
  assert.match(result.error, /dependencies changed/);
  assert.ok(g.graph.relations.get(ids.target).some((r) => r.targetId === ids.parent));
});

test('pause and directory edits during awaited reads stop subsequent writes', async (t) => {
  for (const action of ['pause', 'directory']) {
    const f = fixture(t),
      p = await f.service.preview(f.tenant, f.input);
    f.service.control(f.tenant, p.id, 'start', 'admin');
    let intercepted = false;
    const request = f.graph.request.bind(f.graph);
    f.graph.request = async (...args) => {
      const result = await request(...args);
      if (!intercepted && args[1].endsWith('/assignments')) {
        intercepted = true;
        if (action === 'pause') f.service.control(f.tenant, p.id, 'pause', 'admin');
        else f.store.put('tenant', { ...f.tenant, directoryId: 'changed-directory' });
      }
      return result;
    };
    const result = await f.service.advance(f.tenant, p.id);
    assert.equal(result.status, action === 'pause' ? 'paused' : 'cancelled');
    if (action === 'directory') {
      assert.equal(result.code, 'WRITE_DIRECTORY_REVIEW');
      assert.ok(result.reviewRequiredAt);
    }
    assert.ok(!f.graph.writes.some((w) => w.tail === 'assignments'));
  }
});

test('rejects pilot bypass, unsupported All Users staging and new policy exclusions', async (t) => {
  const f = fixture(t);
  f.graph.assignments.set(ids.target, [transitionAssignment(ids.broad)]);
  await assert.rejects(() => f.service.preview(f.tenant, f.input), /outside the pilot/);
  f.graph.assignments.set(ids.target, []);
  f.graph.assignments.get(ids.source).push({
    id: 'users',
    intent: 'required',
    target: { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' },
  });
  await assert.rejects(() => f.service.preview(f.tenant, f.input), /All Users/);
  f.graph.assignments.get(ids.source).pop();
  const input = structuredClone(f.input);
  input.rings[0].excludeGroupIds = [ids.dependency];
  await assert.rejects(() => f.service.preview(f.tenant, input), /exclusions must already exist/);
});

test('All Devices source reaches only pilot before final ring and removes its temporary target groups', async (t) => {
  const f = fixture(t),
    a = transitionAssignment(ids.pilot);
  a.target = { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' };
  f.graph.assignments.set(ids.source, [a]);
  const p = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, p.id, 'start', 'admin');
  await f.service.advance(f.tenant, p.id);
  assert.equal(
    f.graph.assignments.get(ids.source)[0].target['@odata.type'],
    '#microsoft.graph.allDevicesAssignmentTarget',
  );
  assert.deepEqual(
    f.graph.assignments.get(ids.target).map((a) => a.target.groupId),
    [ids.pilot],
  );
  f.clock.now += 25 * 3600000;
  f.service.control(f.tenant, p.id, 'approve', 'admin', 1);
  assert.equal((await f.service.advance(f.tenant, p.id)).status, 'completed');
  assert.deepEqual(f.graph.assignments.get(ids.source), []);
  assert.equal(f.graph.assignments.get(ids.target).length, 1);
  assert.equal(
    f.graph.assignments.get(ids.target)[0].target['@odata.type'],
    '#microsoft.graph.allDevicesAssignmentTarget',
  );
});

test('All Devices cannot establish a pilot solely inside its own exclusion', async (t) => {
  const f = fixture(t);
  const broad = transitionAssignment(ids.pilot);
  broad.target = { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' };
  const exclusion = transitionAssignment(ids.pilot, 'required', true);
  exclusion.target = {
    '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
    groupId: ids.pilot,
  };
  f.graph.assignments.set(ids.source, [broad, exclusion]);
  await assert.rejects(f.service.preview(f.tenant, f.input), /empty pilot/i);
  const input = structuredClone(f.input);
  input.rings[0].groupIds.push(ids.dependency);
  const partial = await f.service.preview(f.tenant, input);
  assert.deepEqual(
    partial.steps
      .filter((s) => s.temporary && s.kind === 'assignment-add')
      .map((s) => s.body.target.groupId),
    [ids.dependency],
  );
  f.service.control(f.tenant, partial.id, 'cancel', 'reviewer');
  exclusion.intent = 'uninstall';
  const allowed = await f.service.preview(f.tenant, f.input);
  assert.ok(allowed.steps.some((s) => s.temporary && s.body?.target.groupId === ids.pilot));
  assert.deepEqual(f.graph.writes, []);
});

test('adding a source exclusion after the pilot stops the broad inclusion', async (t) => {
  const f = fixture(t);
  const broad = transitionAssignment(ids.pilot);
  broad.target = { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' };
  f.graph.assignments.set(ids.source, [broad]);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  assert.equal((await f.service.advance(f.tenant, plan.id)).rings[0].status, 'assigned');
  const exclusion = transitionAssignment(ids.exclude, 'required', true);
  f.graph.assignments.get(ids.source).push(exclusion);
  f.clock.now += 25 * 3600000;
  f.service.control(f.tenant, plan.id, 'approve', 'admin', 1);

  const result = await f.service.advance(f.tenant, plan.id);
  assert.deepEqual(
    f.graph.assignments.get(ids.target).map((a) => a.target.groupId),
    [ids.pilot],
  );
  assert.deepEqual(f.graph.assignments.get(ids.source), [broad, exclusion]);
  assert.equal(result.status, 'cancelled');
  assert.match(result.error, /source assignment.*review.*new transition/i);
});

test('an exhausted Graph read retries from the recorded transition step after restart', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  const request = f.graph.request.bind(f.graph);
  let failures = 1;
  f.graph.request = (...args) => {
    if (
      args[1].endsWith(`/${ids.target}/assignments`) &&
      (!args[2] || args[2] === 'GET') &&
      failures-- > 0
    )
      throw Object.assign(Error('Graph 503: read budget exhausted'), { status: 503 });
    return request(...args);
  };

  const waiting = await f.service.advance(f.tenant, plan.id);
  assert.equal(waiting.status, 'active', waiting.error);
  assert.ok(Date.parse(waiting.writeNotBefore) > f.clock.now);
  const writes = f.graph.writes.length;
  f.service = new VersionTransitions(f.store, f.graph, f.worker, { now: () => f.clock.now });
  await f.service.tick();
  assert.equal(f.graph.writes.length, writes);
  f.clock.now = Date.parse(waiting.writeNotBefore);
  await f.service.tick();
  const retried = f.store.get('versionTransition', plan.id);
  assert.equal(retried.rings[0].status, 'assigned');
  assert.equal(f.graph.writes.filter((write) => write.method === 'PATCH').length, 1);
});

test('the first tick after upgrade resumes a transition blocked by a later queued upload', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  const pilot = await f.service.advance(f.tenant, plan.id);
  f.clock.now += 25 * 3600000;
  f.service.control(f.tenant, plan.id, 'approve', 'admin', 1);
  f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'queued',
    payload: { recipeId: f.recipe.id },
    createdAt: new Date(f.clock.now).toISOString(),
  });
  assert.equal(pilot.rings[0].status, 'assigned');
  f.store.put('versionTransition', {
    ...f.store.get('versionTransition', plan.id),
    status: 'failed',
    failedAt: new Date(f.clock.now).toISOString(),
    error: 'Wait for the existing profile assignment or publication job to finish.',
  });

  await f.service.tick();
  assert.equal(f.store.get('versionTransition', plan.id).status, 'completed');
});

test('repeated transient Graph reads eventually release the profile with source targeting intact', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  const source = structuredClone(f.graph.assignments.get(ids.source));
  f.graph.request = async () => {
    throw Object.assign(Error('Graph 503: read budget exhausted'), { status: 503 });
  };

  let result = await f.service.advance(f.tenant, plan.id);
  assert.equal(result.status, 'active');
  for (let retries = 0; retries < 8 && result.status === 'active'; retries++) {
    assert.ok(Date.parse(result.writeNotBefore) > f.clock.now);
    f.clock.now = Date.parse(result.writeNotBefore);
    result = await f.service.advance(f.tenant, plan.id);
  }
  assert.equal(result.status, 'cancelled');
  assert.match(result.error, /retries were exhausted/i);
  assert.deepEqual(f.graph.assignments.get(ids.source), source);
  assert.doesNotThrow(() => f.service.assertAvailable(f.tenant.id, ids.source, f.recipe.id));
});

test('a terminal transition closes its own partial configuration operation', async (t) => {
  const f = fixture(t);
  const graph = new IntuneConfigurationGraph();
  const integration = new IntuneConfiguration(f.store, graph, { now: () => f.clock.now });
  const transitions = new VersionTransitions(f.store, graph, f.worker, { integration });
  const plan = await transitions.preview(f.tenant, f.input);
  transitions.control(f.tenant, plan.id, 'start', 'admin');
  const request = graph.request.bind(graph);
  graph.request = async (tenant, path, method, body, options) => {
    if (method === 'POST' && path.endsWith('/categories/$ref'))
      throw Object.assign(Error('Graph 403: category write denied'), { status: 403 });
    return request(tenant, path, method, body, options);
  };

  const result = await transitions.advance(f.tenant, plan.id);
  assert.equal(result.status, 'cancelled');
  assert.match(result.error, /category write denied/);
  assert.equal(graph.assignments.get(ids.source).length, 3);
  assert.deepEqual(integration.activeReferences(f.tenant.id), []);
});

for (const responseLost of [false, true])
  test(`stale reads after an ${responseLost ? 'uncertain' : 'accepted'} assignment POST back off and reconcile without another POST`, async (t) => {
    const f = fixture(t);
    const plan = await f.service.preview(f.tenant, f.input);
    f.service.control(f.tenant, plan.id, 'start', 'admin');
    const request = f.graph.request.bind(f.graph);
    let staleReads = 0;
    let writeIntercepted = false;
    f.graph.request = async (tenant, path, method = 'GET', body, options) => {
      const result = await request(tenant, path, method, body, options);
      if (!path.endsWith(`/${ids.target}/assignments`)) return result;
      if (method === 'POST' && !writeIntercepted) {
        writeIntercepted = true;
        staleReads = 2;
        if (responseLost) throw Object.assign(Error('Connection reset'), { code: 'ECONNRESET' });
      }
      if (method === 'GET' && staleReads > 0) {
        staleReads--;
        return { value: [] };
      }
      return result;
    };

    const waiting = await f.service.advance(f.tenant, plan.id);
    assert.equal(waiting.status, 'active', waiting.error);
    f.clock.now = Date.parse(waiting.writeNotBefore);
    const stillWaiting = await f.service.advance(f.tenant, plan.id);
    assert.ok(Date.parse(stillWaiting.writeNotBefore) > f.clock.now);
    assert.equal(f.graph.writes.filter((w) => w.tail === 'assignments').length, 1);
    f.clock.now = Date.parse(stillWaiting.writeNotBefore);
    const result = await f.service.advance(f.tenant, plan.id);
    assert.equal(result.rings[0].status, 'assigned', result.error);
    assert.equal(f.graph.writes.filter((w) => w.body?.target?.groupId === ids.exclude).length, 1);
  });

test('an uncertain assignment actually absent after settlement can be sent again', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  const request = f.graph.request.bind(f.graph);
  let dispatches = 0;
  f.graph.request = async (tenant, path, method, body, options) => {
    if (method === 'POST' && body.target?.groupId === ids.exclude && ++dispatches === 1) {
      await options.beforeWrite();
      options.onDispatch();
      throw Object.assign(Error('Connection reset'), { code: 'ECONNRESET' });
    }
    return request(tenant, path, method, body, options);
  };

  let result = await f.service.advance(f.tenant, plan.id);
  f.clock.now = Date.parse(result.writeNotBefore);
  result = await f.service.advance(f.tenant, plan.id);
  assert.equal(dispatches, 1);
  assert.equal(result.status, 'active');
  f.clock.now += 30 * 60_000;
  result = await f.service.advance(f.tenant, plan.id);
  assert.equal(dispatches, 1, 'the first settled absence needs independent confirmation');
  f.clock.now = Date.parse(result.writeNotBefore);
  result = await f.service.advance(f.tenant, plan.id);
  assert.equal(dispatches, 2);
  assert.equal(result.rings[0].status, 'assigned');
  assert.equal(
    f.graph.assignments.get(ids.target).filter((row) => row.target.groupId === ids.exclude).length,
    1,
  );
});

test('a late source exclusion prevents inclusion after the Graph assignment guard', async (t) => {
  const f = fixture(t);
  const graph = new Graph('', null, { now: () => f.clock.now });
  graph.accessToken = async () => 'fixture-token';
  graph.validateGroups = async () => {};
  t.mock.method(globalThis, 'fetch', async (url, { method, body, headers }) =>
    Response.json(
      await f.graph.request(f.tenant, url.href, method, body && JSON.parse(body), { headers }),
    ),
  );
  f.service.graph = graph;
  f.graph.assignments.set(ids.source, [
    transitionAssignment(ids.pilot),
    transitionAssignment(ids.broad),
  ]);
  const plan = await f.service.preview(f.tenant, f.input);
  graph.assignmentWriteGuard = async () => {
    await Promise.resolve();
    f.graph.assignments.get(ids.source).push(transitionAssignment(ids.exclude, 'required', true));
  };
  f.service.control(f.tenant, plan.id, 'start', 'admin');

  const result = await f.service.advance(f.tenant, plan.id);
  assert.equal(f.graph.writes.filter((write) => write.tail === 'assignments').length, 0);
  assert.equal(result.code, 'TRANSITION_SOURCE_SCOPE_CHANGED');
});

for (const responseLost of [false, true])
  test(`source drift during a destination POST stops for review ${responseLost ? 'after response loss' : 'after acknowledgement'}`, async (t) => {
    const f = fixture(t);
    const plan = await f.service.preview(f.tenant, f.input);
    f.graph.afterWrite = ({ method, id, body }) => {
      if (method === 'POST' && id === ids.target && body.target?.groupId === ids.pilot) {
        f.graph.assignments
          .get(ids.source)
          .push(transitionAssignment(ids.dependency, 'required', true));
        if (responseLost) throw Object.assign(Error('Connection reset'), { code: 'ECONNRESET' });
      }
    };
    f.service.control(f.tenant, plan.id, 'start', 'admin');

    const result = await f.service.advance(f.tenant, plan.id);
    assert.ok(f.graph.assignments.get(ids.target).some((row) => row.target.groupId === ids.pilot));
    assert.ok(
      f.graph.assignments.get(ids.target).some((row) => row.target.groupId === ids.exclude),
    );
    assert.ok(f.graph.assignments.get(ids.source).some((row) => row.target.groupId === ids.pilot));
    assert.equal(result.status, 'cancelled');
    assert.equal(result.reviewSeverity, 'critical');
    assert.match(result.error, new RegExp(ids.source));
    assert.ok(!f.graph.writes.some((write) => write.method === 'DELETE'));
  });

test('a negative assignment read inside settlement cannot justify repeating a lost accepted POST', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const request = f.graph.request.bind(f.graph);
  let dispatches = 0;
  let hidden = true;
  f.graph.request = async (tenant, path, method = 'GET', body, options) => {
    const result = await request(tenant, path, method, body, options);
    if (!path.endsWith(`/${ids.target}/assignments`)) return result;
    if (method === 'POST' && body.target?.groupId === ids.exclude && ++dispatches === 1)
      throw Object.assign(Error('Connection reset'), { code: 'ECONNRESET' });
    if (method === 'GET' && hidden && dispatches) return { value: [] };
    return result;
  };
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  let result = await f.service.advance(f.tenant, plan.id);
  f.clock.now = Date.parse(result.writeNotBefore);
  result = await f.service.advance(f.tenant, plan.id);
  f.clock.now += 30 * 60_000;
  result = await f.service.advance(f.tenant, plan.id);
  assert.equal(dispatches, 1);
  hidden = false;
  f.clock.now = Date.parse(result.writeNotBefore);
  result = await f.service.advance(f.tenant, plan.id);
  assert.equal(result.rings[0].status, 'assigned');
});

test('a missing verified pilot stops promotion and preserves the source assignment', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const request = f.graph.request.bind(f.graph);
  let reads = 0;
  let wrotePilot = false;
  f.graph.afterWrite = ({ method, id, body }) => {
    if (method === 'POST' && id === ids.target && body.target?.groupId === ids.pilot)
      wrotePilot = true;
  };
  f.graph.request = async (tenant, path, method = 'GET', body, options) => {
    const result = await request(tenant, path, method, body, options);
    if (
      method === 'GET' &&
      wrotePilot &&
      path.endsWith(`/${ids.target}/assignments`) &&
      ++reads === 2
    )
      return { value: result.value.filter((row) => row.target.groupId !== ids.pilot) };
    return result;
  };
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  const result = await f.service.advance(f.tenant, plan.id);
  assert.equal(result.status, 'cancelled', result.error);
  assert.equal(result.reviewSeverity, 'critical');
  assert.ok(f.graph.assignments.get(ids.source).some((row) => row.target.groupId === ids.pilot));
});

for (const outcome of ['stale category read', 'busy configuration cleanup'])
  test(`transition recovers from ${outcome}`, async (t) => {
    const f = fixture(t);
    const graph = new IntuneConfigurationGraph();
    const now = () => f.clock.now;
    const integration = new IntuneConfiguration(f.store, graph, { now, monotonicNow: now });
    const transitions = new VersionTransitions(f.store, graph, f.worker, { integration });
    const plan = await transitions.preview(f.tenant, f.input);
    const request = graph.request.bind(graph);
    let sent = false;
    let hidden = false;
    graph.request = async (tenant, path, method = 'GET', body, options) => {
      if (
        method === 'POST' &&
        path.endsWith('/categories/$ref') &&
        outcome === 'busy configuration cleanup'
      )
        throw Object.assign(Error('Graph 403: category write denied'), { status: 403 });
      const result = await request(tenant, path, method, body, options);
      if (method === 'POST' && path.endsWith('/categories/$ref')) sent = true;
      if (method === 'GET' && sent && !hidden && path.endsWith(`/${ids.target}/categories`)) {
        hidden = true;
        return { value: [] };
      }
      return result;
    };
    const lock = f.tenant.id + ':configuration';
    if (outcome === 'busy configuration cleanup') {
      const apply = integration.applyTransition.bind(integration);
      integration.applyTransition = async (...args) => {
        try {
          return await apply(...args);
        } catch (error) {
          integration.locks.add(lock);
          throw error;
        }
      };
    }
    transitions.control(f.tenant, plan.id, 'start', 'admin');
    let result = await transitions.advance(f.tenant, plan.id);
    if (outcome === 'stale category read') {
      assert.equal(result.status, 'active', result.error);
      if (result.rings[0].status !== 'assigned') {
        f.clock.now = Date.parse(result.writeNotBefore);
        result = await transitions.advance(f.tenant, plan.id);
      }
      assert.equal(result.rings[0].status, 'assigned');
      assert.equal(graph.configurationWrites.filter((write) => write.method === 'POST').length, 1);
    } else {
      assert.equal(result.status, 'cancelled');
      assert.equal(integration.activeReferences(f.tenant.id).length, 1);
      integration.locks.delete(lock);
      f.clock.now += 60_000;
      await transitions.tick();
    }
    assert.deepEqual(integration.activeReferences(f.tenant.id), []);
  });

test('fresh review accepts the exact pilot copy recorded by the prior transition of the same pair', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  assert.equal((await f.service.advance(f.tenant, plan.id)).rings[0].status, 'assigned');
  f.graph.assignments.get(ids.source).push(transitionAssignment(ids.dependency, 'required', true));
  f.clock.now += 25 * 3600000;
  f.service.control(f.tenant, plan.id, 'approve', 'admin', 1);
  assert.equal((await f.service.advance(f.tenant, plan.id)).status, 'cancelled');

  const review = await f.service.preview(f.tenant, f.input);
  assert.equal((await finish(f, review)).status, 'completed');
  assert.equal(
    f.graph.assignments.get(ids.target).filter((row) => row.target.groupId === ids.pilot).length,
    1,
  );
});

test('a permanent legacy failure becomes a review item and releases the profile', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.store.put('versionTransition', {
    ...plan,
    status: 'failed',
    startedAt: plan.createdAt,
    failedAt: plan.createdAt,
    error:
      'The copied target assignment is missing or edited. Restore it before removing source targeting.',
  });

  await f.service.tick();
  const result = f.store.get('versionTransition', plan.id);
  assert.equal(result.status, 'cancelled');
  assert.ok(result.reviewRequiredAt);
  const attention = new Attention(f.store, { now: () => f.clock.now });
  assert.ok(
    attention.forTenant(f.tenant.id).some((item) => item.id === `transition-delivery:${plan.id}`),
  );
  assert.match(result.error, /review a new transition/i);
  assert.ok(f.store.events(f.tenant.id).some((event) => event.action === 'transition.failed'));
  assert.equal(f.graph.writes.length, 0);
  assert.doesNotThrow(() => f.service.assertAvailable(f.tenant.id, ids.source, f.recipe.id));
});

const assignmentsPath = (id) => `/deviceAppManagement/mobileApps/${id}/assignments`;

test('source retirement moves each reviewed row and releases the profile automatically', async (t) => {
  const f = fixture(t);
  const rows = structuredClone(f.graph.assignments.get(ids.source));
  storeInventory(f, [{ id: ids.source, assigned: true }]);
  f.service.savePolicy(
    f.tenant,
    {
      recipeId: f.recipe.id,
      purpose: 'install',
      enabled: true,
      rings: f.rings.map((ring) => ({ ...ring, requireApproval: false })),
    },
    'admin',
  );
  await f.service.tick();
  const [plan] = f.store.all('versionTransition', f.tenant.id);
  assert.equal(plan.status, 'active');
  await f.service.tick();
  const pilot = f.service.get(f.tenant, plan.id);
  assert.equal(pilot.rings[0].status, 'assigned', pilot.error);
  assert.deepEqual(f.graph.assignments.get(ids.source), rows.slice(1));
  f.clock.now += 25 * 3600000;
  await f.service.tick();
  const result = f.service.get(f.tenant, plan.id);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(f.graph.assignments.get(ids.source), []);
  const assignmentBody = ({ id, ...body }) => body;
  assert.deepEqual(
    f.graph.assignments.get(ids.target).map(assignmentBody),
    [rows[2], rows[0], rows[1]].map(assignmentBody),
  );
  assert.deepEqual(
    f.graph.writes
      .filter((write) => write.method === 'DELETE' && write.id === ids.source)
      .map((write) => write.tail),
    rows.map((row) => `assignments/${row.id}`),
  );
  assert.doesNotThrow(() => f.service.assertAvailable(f.tenant.id, ids.source, f.recipe.id));
  assert.ok(!plan.warnings.some((warning) => /Source assignments stay in place/.test(warning)));
});

for (const drift of [
  'destination settings',
  'source filter',
  'destination exclusions',
  'source exclusions',
])
  test(`source retirement final guard blocks changed ${drift}`, async (t) => {
    const f = fixture(t);
    const plan = await f.service.preview(f.tenant, f.input);
    const [pilot] = f.graph.assignments.get(ids.source);
    const request = f.graph.request.bind(f.graph);
    let guardingDelete = false;
    f.graph.request = async (tenant, path, method, body, options) => {
      if (method === 'DELETE' && path === `${assignmentsPath(ids.source)}/${pilot.id}`) {
        guardingDelete = true;
        if (drift.endsWith('exclusions')) {
          const appId = drift.startsWith('source') ? ids.source : ids.target;
          f.graph.assignments
            .get(appId)
            .push(transitionAssignment(ids.dependency, 'required', true));
        }
        if (drift === 'destination settings')
          f.graph.assignments
            .get(ids.target)
            .find(
              (row) => row.target.groupId === ids.pilot,
            ).settings.installTimeSettings.deadlineDateTime = '2027-01-02T10:00:00Z';
      }
      if (guardingDelete && drift === 'source filter' && path === assignmentsPath(ids.source))
        pilot.target.deviceAndAppManagementAssignmentFilterType = 'exclude';
      return request(tenant, path, method, body, options);
    };
    f.service.control(f.tenant, plan.id, 'start', 'admin');
    const result = await f.service.advance(f.tenant, plan.id);
    assert.ok(guardingDelete);
    assert.equal(result.status, 'cancelled');
    assert.ok(result.reviewRequiredAt);
    assert.match(result.error, new RegExp(drift.startsWith('source') ? ids.source : ids.target));
    assert.ok(f.graph.assignments.get(ids.source).some((row) => row.id === pilot.id));
    assert.ok(!f.graph.writes.some((write) => write.method === 'DELETE'));
  });

test('source retirement records critical review when destination coverage is lost during DELETE', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.graph.afterWrite = ({ id, method }) => {
    if (id === ids.source && method === 'DELETE')
      f.graph.assignments.set(
        ids.target,
        f.graph.assignments.get(ids.target).filter((row) => row.target.groupId !== ids.pilot),
      );
  };
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  const result = await f.service.advance(f.tenant, plan.id);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.reviewSeverity, 'critical');
  assert.ok(result.reviewRequiredAt);
  assert.match(result.error, new RegExp(ids.target));
  assert.match(result.error, new RegExp(ids.pilot));
  assert.match(result.error, /verify the intended coverage.*restore it if missing/i);
  assert.ok(!f.graph.assignments.get(ids.source).some((row) => row.target.groupId === ids.pilot));
  const last = f.graph.writes.at(-1);
  assert.equal(last.id, ids.source);
  assert.equal(last.method, 'DELETE');
  assert.ok(!f.graph.writes.some((write) => write.id === ids.source && write.method === 'POST'));
});

test('source retirement reconciles a lost DELETE response without repeating it', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const [pilot] = f.graph.assignments.get(ids.source);
  const deletes = () =>
    f.graph.writes.filter(
      (write) =>
        write.method === 'DELETE' &&
        write.id === ids.source &&
        write.tail === `assignments/${pilot.id}`,
    );
  f.graph.afterWrite = ({ id, tail, method }) => {
    if (id === ids.source && method === 'DELETE' && tail === `assignments/${pilot.id}`)
      throw Object.assign(Error('Lost DELETE response'), { code: 'ECONNRESET' });
  };
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  const pending = await f.service.advance(f.tenant, plan.id);
  assert.equal(deletes().length, 1);
  assert.equal(pending.rings[0].status, 'pending');
  assert.ok(Date.parse(pending.writeNotBefore) > f.clock.now);
  f.service = new VersionTransitions(f.store, f.graph, f.worker, { now: () => f.clock.now });
  f.clock.now += 3600000;
  const result = await f.service.advance(f.tenant, plan.id);
  assert.equal(result.rings[0].status, 'assigned', result.error);
  assert.equal(deletes().length, 1);
  assert.ok(!f.graph.assignments.get(ids.source).some((row) => row.id === pilot.id));
});

for (const removedDuringGuard of [false, true])
  test(`uncertain source DELETE requires two post-settle reads and ${removedDuringGuard ? 'skips replay for an absent ID' : 'replays the exact ID'}`, async (t) => {
    const f = fixture(t);
    const plan = await f.service.preview(f.tenant, f.input);
    const [pilot] = f.graph.assignments.get(ids.source);
    const pathToDelete = `${assignmentsPath(ids.source)}/${pilot.id}`;
    const request = f.graph.request.bind(f.graph);
    let attempts = 0;
    f.graph.request = async (tenant, path, method, body, options) => {
      if (method === 'DELETE' && path === pathToDelete && ++attempts === 1) {
        await options.beforeWrite();
        await options.afterAssignmentGuard();
        options.onDispatch();
        throw Object.assign(Error('Lost DELETE response before the row was removed'), {
          code: 'ECONNRESET',
        });
      }
      if (removedDuringGuard && attempts === 2 && path === assignmentsPath(ids.source))
        f.graph.assignments.set(
          ids.source,
          f.graph.assignments.get(ids.source).filter((row) => row.id !== pilot.id),
        );
      return request(tenant, path, method, body, options);
    };
    const started = f.clock.now;
    f.service.control(f.tenant, plan.id, 'start', 'admin');
    let result = await f.service.advance(f.tenant, plan.id);
    assert.equal(result.rings[0].status, 'pending');
    assert.equal(attempts, 1);
    f.clock.now = started + 20 * 60_000;
    result = await f.service.advance(f.tenant, plan.id);
    assert.equal(result.rings[0].status, 'pending');
    assert.equal(attempts, 1);
    f.clock.now = started + 31 * 60_000;
    result = await f.service.advance(f.tenant, plan.id);
    assert.equal(result.rings[0].status, 'pending');
    assert.equal(attempts, 1);
    f.clock.now = Date.parse(result.writeNotBefore);
    result = await f.service.advance(f.tenant, plan.id);
    assert.equal(result.rings[0].status, 'assigned', result.error);
    assert.equal(attempts, 2);
    assert.deepEqual(
      f.graph.writes.filter((write) => write.method === 'DELETE'),
      removedDuringGuard
        ? []
        : [{ id: ids.source, tail: `assignments/${pilot.id}`, method: 'DELETE', body: undefined }],
    );
    assert.ok(!f.graph.assignments.get(ids.source).some((row) => row.id === pilot.id));
  });

test('a legacy running step never deletes a row from its destination preview', async (t) => {
  const f = fixture(t);
  const pilot = f.graph.assignments.get(ids.source).find((row) => row.target.groupId === ids.pilot);
  const existing = { ...structuredClone(pilot), id: 'existing-destination-pilot' };
  f.graph.assignments.set(ids.target, [existing]);
  const plan = await f.service.preview(f.tenant, f.input);
  const step = plan.steps.find(
    (row) => row.kind === 'assignment-add' && row.body.target.groupId === ids.pilot,
  );
  f.store.put('versionTransition', {
    ...plan,
    status: 'active',
    startedAt: plan.createdAt,
    steps: [{ ...step, status: 'running' }],
  });
  f.graph.assignments.get(ids.source).push(transitionAssignment(ids.dependency, 'required', true));

  await f.service.advance(f.tenant, plan.id);
  assert.deepEqual(f.graph.assignments.get(ids.target), [existing]);
  assert.ok(!f.graph.writes.some((write) => write.method === 'DELETE'));
});

test('a temporary pilot observed after a lost response is kept through Broad', async (t) => {
  const f = fixture(t);
  const broad = transitionAssignment(ids.pilot);
  broad.target = { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' };
  f.graph.assignments.set(ids.source, [broad]);
  const plan = await f.service.preview(f.tenant, f.input);
  let lost = false;
  f.graph.afterWrite = ({ id, method, body }) => {
    if (id === ids.target && method === 'POST' && body.target?.groupId === ids.pilot && !lost) {
      lost = true;
      throw Object.assign(Error('Connection reset'), { code: 'ECONNRESET' });
    }
  };
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  const waiting = await f.service.advance(f.tenant, plan.id);
  f.clock.now = Date.parse(waiting.writeNotBefore);
  assert.equal((await f.service.advance(f.tenant, plan.id)).rings[0].status, 'assigned');
  f.service.control(f.tenant, plan.id, 'approve', 'reviewer', 1);
  f.clock.now += 25 * 3600000;
  assert.equal((await f.service.advance(f.tenant, plan.id)).status, 'completed');
  assert.ok(f.graph.assignments.get(ids.target).some((row) => row.target.groupId === ids.pilot));
  assert.ok(!f.graph.writes.some((write) => write.method === 'DELETE' && write.id === ids.target));
});

test('assignment settings drift stops a metadata PATCH at the final guard', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const request = f.graph.request.bind(f.graph);
  f.graph.request = (tenant, path, method, body, options) => {
    if (method === 'PATCH')
      f.graph.assignments.get(ids.source)[0].settings.installTimeSettings.deadlineDateTime =
        '2027-01-15T10:00:00Z';
    return request(tenant, path, method, body, options);
  };
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  const result = await f.service.advance(f.tenant, plan.id);
  assert.equal(result.code, 'TRANSITION_SOURCE_SCOPE_CHANGED');
  assert.deepEqual(f.graph.writes, []);
});

test('an uncertain POST never deletes an identical row created by another writer', async (t) => {
  const f = fixture(t);
  f.graph.assignments.set(ids.source, [
    transitionAssignment(ids.pilot),
    transitionAssignment(ids.broad),
  ]);
  const plan = await f.service.preview(f.tenant, f.input);
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (tenant, path, method, body, options) => {
    if (method === 'POST' && path.endsWith(assignmentsPath(ids.target))) {
      await options.beforeWrite();
      await options.afterAssignmentGuard?.();
      options.onDispatch();
      f.graph.assignments.get(ids.target).push({ ...structuredClone(body), id: 'other-writer' });
      f.graph.assignments.get(ids.source).push(transitionAssignment(ids.exclude, 'required', true));
      throw Object.assign(Error('Connection reset'), { code: 'ECONNRESET' });
    }
    return request(tenant, path, method, body, options);
  };
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  await f.service.advance(f.tenant, plan.id);
  assert.deepEqual(
    f.graph.assignments.get(ids.target).map((row) => row.id),
    ['other-writer'],
  );
  assert.ok(!f.graph.writes.some((write) => write.method === 'DELETE'));
});

for (const drift of [
  'pilot coverage gap',
  'edited source filter',
  'extra destination exclusion',
  'missing receipt with matching bodies',
])
  test(`legacy source retirement stops for ${drift} without a destructive write or restore`, async (t) => {
    const f = fixture(t);
    const source = f.graph.assignments.get(ids.source);
    const pilot = source.find((row) => row.target.groupId === ids.pilot);
    const exclusion = source.find((row) => row.target.groupId === ids.exclude);
    const review = await f.service.preview(f.tenant, f.input);
    const copies = [pilot, exclusion].map((row) => ({
      ...structuredClone(row),
      id: `target-${row.id}`,
    }));
    f.graph.assignments.set(ids.target, structuredClone(copies));
    const step = {
      id: 'legacy-delete',
      kind: 'assignment-remove',
      status: 'running',
      phase: 0,
      appId: ids.source,
      assignmentId: pilot.id,
      body: pilot,
      targetBody: pilot,
    };
    f.store.put('versionTransition', {
      ...review,
      status: 'active',
      startedAt: review.createdAt,
      steps: [step],
      assignmentSnapshots: { ...review.assignmentSnapshots, target: copies },
    });
    if (drift === 'pilot coverage gap') {
      f.graph.assignments.set(
        ids.source,
        source.filter((row) => row.id !== pilot.id),
      );
      f.graph.assignments.set(
        ids.target,
        copies.filter((row) => row.target.groupId !== ids.pilot),
      );
    } else if (drift === 'extra destination exclusion') {
      f.graph.assignments
        .get(ids.target)
        .push(transitionAssignment(ids.dependency, 'required', true));
    } else if (drift === 'edited source filter') {
      const request = f.graph.request.bind(f.graph);
      let destinationReads = 0;
      f.graph.request = async (tenant, path, method, body, options) => {
        const result = await request(tenant, path, method, body, options);
        if (
          (!method || method === 'GET') &&
          path.endsWith(assignmentsPath(ids.target)) &&
          ++destinationReads === 2
        )
          pilot.target.deviceAndAppManagementAssignmentFilterType = 'exclude';
        return result;
      };
    }

    const result = await f.service.advance(f.tenant, review.id);
    assert.equal(result.status, 'cancelled');
    assert.ok(result.reviewRequiredAt);
    assert.ok(!f.graph.writes.some((write) => write.tail?.startsWith('assignments')));
    assert.match(result.error, /review/i);
  });

for (const drift of ['destination exclusion', 'source exclusion'])
  test(`post-write loss of a ${drift} records critical review and sends no other assignment write`, async (t) => {
    const f = fixture(t);
    const plan = await f.service.preview(f.tenant, f.input);
    const affectedApp = drift === 'source exclusion' ? ids.source : ids.target;
    f.graph.afterWrite = ({ id, method, body }) => {
      if (id !== ids.target || method !== 'POST') return;
      if (body.target?.groupId !== (drift === 'source exclusion' ? ids.exclude : ids.pilot)) return;
      f.graph.assignments.set(
        affectedApp,
        f.graph.assignments.get(affectedApp).filter((row) => row.target.groupId !== ids.exclude),
      );
    };
    f.service.control(f.tenant, plan.id, 'start', 'reviewer');

    const result = await f.service.advance(f.tenant, plan.id);
    assert.equal(result.reviewSeverity, 'critical');
    assert.match(result.error, new RegExp(ids.exclude));
    assert.match(result.error, new RegExp(affectedApp));
    assert.equal(
      f.graph.writes.filter((write) => write.tail?.startsWith('assignments')).length,
      drift === 'source exclusion' ? 1 : 2,
    );
  });

test('a duplicate becoming visible during the final source read prevents a repeat POST', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const step = plan.steps.find((row) => row.kind === 'assignment-add');
  const at = new Date(f.clock.now - 35 * 60_000).toISOString();
  f.store.put('versionTransition', {
    ...plan,
    startedAt: plan.createdAt,
    status: 'active',
    steps: [
      {
        ...step,
        status: 'running',
        writeDispatch: { at, unconfirmedReadAt: f.clock.now - 60_000, destinationIds: [] },
      },
    ],
  });
  const request = f.graph.request.bind(f.graph);
  let dispatching = false;
  let revealed = false;
  f.graph.request = async (tenant, path, method, body, options) => {
    if (method === 'POST' && path.endsWith(assignmentsPath(ids.target))) dispatching = true;
    const result = await request(tenant, path, method, body, options);
    if (
      (!method || method === 'GET') &&
      path.endsWith(assignmentsPath(ids.source)) &&
      dispatching &&
      !revealed
    ) {
      revealed = true;
      f.graph.assignments
        .get(ids.target)
        .push({ ...structuredClone(step.body), id: 'already-accepted' });
    }
    return result;
  };

  await f.service.advance(f.tenant, plan.id);
  assert.deepEqual(
    f.graph.assignments.get(ids.target).map((row) => row.id),
    ['already-accepted'],
  );
  assert.equal(f.graph.writes.filter((write) => write.tail === 'assignments').length, 0);
});

test('a directory change releases the profile and creates one review record across daily ticks', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  f.store.put('tenant', { ...f.tenant, directoryId: ids.dependency });
  for (let day = 0; day < 8; day++) {
    await f.service.tick();
    f.clock.now += 24 * 3600000;
  }
  assert.equal(f.store.get('versionTransition', plan.id).status, 'cancelled');
  assert.equal(
    f.store.events(f.tenant.id).filter((event) => event.action === 'transition.failed').length,
    1,
  );
  assert.doesNotThrow(() => f.service.assertAvailable(f.tenant.id, ids.source, f.recipe.id));
  assert.equal(f.graph.writes.length, 0);
});

test('fresh review accepts a recorded exact copy in the middle ring', async (t) => {
  const f = fixture(t);
  f.graph.assignments.get(ids.source).push(transitionAssignment(ids.dependency));
  const rings = [
    f.rings[0],
    { ...f.rings[0], name: 'Middle', groupIds: [ids.dependency] },
    f.rings[1],
  ];
  const input = { ...f.input, rings };
  const plan = await f.service.preview(f.tenant, input);
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  await f.service.advance(f.tenant, plan.id);
  const current = await f.service.advance(f.tenant, plan.id);
  assert.equal(current.rings[1].status, 'assigned');
  f.service.control(f.tenant, plan.id, 'cancel', 'reviewer');
  assert.equal((await f.service.preview(f.tenant, input)).status, 'planned');
});

test('operator cancellation retries a busy partial configuration cleanup', async (t) => {
  const f = fixture(t);
  const graph = new IntuneConfigurationGraph();
  const now = () => f.clock.now;
  const integration = new IntuneConfiguration(f.store, graph, { now, monotonicNow: now });
  const service = new VersionTransitions(f.store, graph, f.worker, { integration });
  const plan = await service.preview(f.tenant, f.input);
  const snapshot = plan.steps.find((step) => step.kind === 'integration').snapshot;
  f.store.put('intuneConfigurationOperation', { ...snapshot, status: 'partial' });
  integration.locks.add(f.tenant.id + ':configuration');
  service.control(f.tenant, plan.id, 'cancel', 'reviewer');
  await service.tick();
  integration.locks.clear();
  f.clock.now += 60_000;
  await service.tick();
  assert.equal(f.store.get('intuneConfigurationOperation', snapshot.id).status, 'cancelled');
});

test('a lost category POST with a stale read does not send a second category reference', async (t) => {
  const f = fixture(t);
  const graph = new IntuneConfigurationGraph();
  const now = () => f.clock.now;
  const integration = new IntuneConfiguration(f.store, graph, { now, monotonicNow: now });
  const plan = await integration.previewTransition(f.tenant, ids.source, ids.target);
  const request = graph.request.bind(graph);
  let lost = false;
  let hidden = false;
  graph.request = async (tenant, path, method, body, options) => {
    const response = await request(tenant, path, method, body, options);
    if (method === 'POST' && path.endsWith('/categories/$ref') && !lost) {
      lost = true;
      throw Object.assign(Error('Connection reset'), { code: 'ECONNRESET' });
    }
    if (
      lost &&
      !hidden &&
      (!method || method === 'GET') &&
      path.endsWith(`/${ids.target}/categories`)
    ) {
      hidden = true;
      return { value: [] };
    }
    return response;
  };
  await assert.rejects(() => integration.applyTransition(f.tenant, plan), /Connection reset/);
  await integration.applyTransition(f.tenant, plan).catch((error) => {
    if (error.code !== 'DELIVERY_DEFERRED') throw error;
  });
  assert.equal(graph.configurationWrites.filter((write) => write.method === 'POST').length, 1);
});

test('automation remains disabled until explicitly enabled and serializes per profile/purpose', async (t) => {
  const f = fixture(t);
  storeInventory(f, [{ id: ids.source, assigned: true }]);
  await f.service.automatic();
  assert.equal(f.store.all('versionTransition').length, 0);
  f.service.savePolicy(
    f.tenant,
    { recipeId: f.recipe.id, purpose: 'install', enabled: false, rings: f.rings },
    'admin',
  );
  await f.service.automatic();
  assert.equal(f.store.all('versionTransition').length, 0);
  f.service.savePolicy(
    f.tenant,
    { recipeId: f.recipe.id, purpose: 'install', enabled: true, rings: f.rings },
    'admin',
  );
  await f.service.automatic();
  assert.equal(f.store.all('versionTransition').length, 1);
  assert.equal(f.store.all('versionTransition')[0].status, 'active');
  await f.service.automatic();
  assert.equal(f.store.all('versionTransition').length, 1);
  assert.throws(() => f.service.assertAvailable(f.tenant.id, ids.parent), /transition protects/);
  assert.doesNotThrow(() => f.service.assertAvailable('other', ids.parent));
});

function storeInventory(f, apps, checkedAt = new Date(f.clock.now).toISOString()) {
  f.store.put('inventory', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    complete: true,
    startedAt: checkedAt,
    checkedAt,
    apps: apps.map((app) => ({ assignmentKnown: true, ...app })),
  });
}

test('automatic transitions skip a confirmed unassigned upload and start from the assignment holder', async (t) => {
  const f = fixture(t);
  const newest = f.store.put('publication', {
    ...f.target,
    id: 'third-publication',
    appId: ids.dependency,
    version: '3.0',
    createdAt: '2026-03-01T00:00:00Z',
  });
  // The spare graph app serves as the third version in this fixture.
  f.graph.relations.set(ids.source, []);
  f.graph.apps.get(newest.appId).displayVersion = newest.version;
  storeInventory(f, [
    { id: ids.source, assigned: true },
    { id: ids.target, assignmentKnown: false },
  ]);
  f.service.savePolicy(
    f.tenant,
    { recipeId: f.recipe.id, purpose: 'install', enabled: true, rings: f.rings },
    'operator',
  );
  await f.service.automatic();
  assert.deepEqual(f.store.all('versionTransition'), []);
  assert.equal(f.store.all('transitionPolicy')[0].lastAttemptAt, undefined);

  f.store.put('deploymentTelemetry', {
    id: JSON.stringify([f.tenant.id, ids.target]),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: ids.target,
    collectedAt: new Date(f.clock.now).toISOString(),
    assignments: { complete: true, rows: [] },
  });
  await f.service.automatic();
  const [plan] = f.store.all('versionTransition');
  assert.equal(plan?.sourceAppId, ids.source);
  assert.equal(plan?.targetAppId, newest.appId);
  assert.equal(plan.status, 'active');
  f.service.control(f.tenant, plan.id, 'cancel', 'operator');
  f.clock.now += 300001;
  await f.service.automatic();
  assert.equal(f.store.all('versionTransition').length, 1);
});

test('a manually planned transition clears the automatic policy error during cooldown', async (t) => {
  const f = fixture(t);
  const policy = f.service.savePolicy(
    f.tenant,
    { recipeId: f.recipe.id, purpose: 'install', enabled: true, rings: f.rings },
    'operator',
  );
  storeInventory(f, [{ id: ids.source, assigned: true }]);
  const preview = f.service.preview.bind(f.service);
  f.service.preview = async () => {
    throw Error('Planning temporarily failed');
  };
  await f.service.automatic();
  const attention = new Attention(f.store);
  const alert = () =>
    attention.forTenant(f.tenant.id).find((row) => row.id === 'transition-policy:' + policy.id);
  assert.ok(alert());
  const lastAttemptAt = f.store.get('transitionPolicy', policy.id, f.tenant.id).lastAttemptAt;
  const manuallyPlanned = await preview(f.tenant, f.input, 'operator');
  await f.service.automatic();
  const saved = f.store.get('transitionPolicy', policy.id, f.tenant.id);
  assert.equal(saved.lastAttemptAt, lastAttemptAt);
  assert.equal(saved.error, undefined);
  assert.equal(alert(), undefined);
  assert.equal(f.store.get('versionTransition', manuallyPlanned.id, f.tenant.id).status, 'planned');
  assert.equal(f.graph.writes.length, 0);
});

test('automation leaves retry state alone when assignment evidence is empty or stale', async (t) => {
  const f = fixture(t);
  f.service.savePolicy(
    f.tenant,
    { recipeId: f.recipe.id, purpose: 'install', enabled: true, rings: f.rings },
    'operator',
  );
  f.graph.assignments.set(ids.source, []);
  storeInventory(
    f,
    [{ id: ids.source, assigned: true }],
    new Date(f.clock.now - 25 * 3600000).toISOString(),
  );
  await f.service.automatic();
  storeInventory(f, [{ id: ids.source, assigned: false }]);
  await f.service.automatic();
  assert.deepEqual(f.store.all('versionTransition'), []);
  const [policy] = f.store.all('transitionPolicy');
  assert.equal(policy.lastAttemptAt, undefined);
  assert.equal(policy.error, undefined);
  assert.equal(
    f.store.events(f.tenant.id).some((e) => e.action === 'transition.planning.failed'),
    false,
  );
});

test('clearing a stale planning error respects a policy disabled while another preview was running', async (t) => {
  const f = fixture(t);
  const policy = { recipeId: f.recipe.id, enabled: true, rings: f.rings };
  f.service.savePolicy(f.tenant, { ...policy, purpose: 'install' }, 'operator');
  const update = f.service.savePolicy(f.tenant, { ...policy, purpose: 'update' }, 'operator');
  f.store.put('transitionPolicy', { ...update, error: 'Previous planning error' });
  storeInventory(f, [{ id: ids.source, assigned: true }]);
  f.service.preview = async () => {
    f.service.savePolicy(f.tenant, { ...policy, purpose: 'update', enabled: false }, 'operator');
    throw Error('Planning temporarily failed');
  };
  await f.service.automatic();
  const saved = f.store.get('transitionPolicy', update.id, f.tenant.id);
  assert.equal(saved.enabled, false);
  assert.equal(saved.error, undefined);
  assert.equal(f.graph.writes.length, 0);
});

test('complete inventory skips a missing source even when an earlier device report found assignments', async (t) => {
  const f = fixture(t);
  const newest = f.store.put('publication', {
    ...f.target,
    id: 'third-publication',
    appId: ids.dependency,
    version: '3.0',
    createdAt: '2026-03-01T00:00:00Z',
  });
  f.graph.relations.set(ids.source, []);
  f.graph.apps.get(newest.appId).displayVersion = newest.version;
  f.graph.apps.delete(ids.target);
  f.store.put('deploymentTelemetry', {
    id: JSON.stringify([f.tenant.id, ids.target]),
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: ids.target,
    collectedAt: new Date(f.clock.now - 60000).toISOString(),
    assignments: { complete: true, rows: [transitionAssignment(ids.pilot)] },
  });
  storeInventory(f, [
    { id: ids.source, assigned: true },
    { id: newest.appId, assigned: false },
  ]);
  f.service.savePolicy(
    f.tenant,
    { recipeId: f.recipe.id, purpose: 'install', enabled: true, rings: f.rings },
    'operator',
  );
  await f.service.automatic();
  const [plan] = f.store.all('versionTransition', f.tenant.id);
  assert.equal(plan?.sourceAppId, ids.source);
  assert.equal(plan?.targetAppId, newest.appId);
  assert.equal(f.store.all('transitionPolicy')[0].error, undefined);
});

test('inventory near a known assignment change does not authorize automatic planning', async (t) => {
  const f = fixture(t);
  storeInventory(f, [{ id: ids.source, assigned: true }]);
  f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'assign',
    status: 'succeeded',
    payload: { recipeId: f.recipe.id },
    finishedAt: new Date(f.clock.now - 15 * 60000).toISOString(),
  });
  f.service.savePolicy(
    f.tenant,
    { recipeId: f.recipe.id, purpose: 'install', enabled: true, rings: f.rings },
    'operator',
  );
  await f.service.automatic();
  assert.equal(f.store.all('versionTransition').length, 0);
  f.clock.now += 15 * 60000;
  storeInventory(f, [{ id: ids.source, assigned: true }]);
  await f.service.automatic();
  assert.equal(f.store.all('versionTransition')[0]?.sourceAppId, ids.source);
});

test('queued and in-flight profile uploads block preview and make start and advance wait, without affecting other profiles', async (t) => {
  for (const status of ['queued', 'running']) {
    const f = fixture(t),
      job = f.store.put('job', {
        tenantId: f.tenant.id,
        kind: 'publish',
        status,
        payload: { recipeId: f.recipe.id },
      });
    await assert.rejects(() => f.service.preview(f.tenant, f.input), /publication job/);
    assert.equal(f.graph.writes.length, 0);
    f.store.put('job', { ...job, payload: { recipeId: 'another-profile' } });
    const p = await f.service.preview(f.tenant, f.input);
    f.store.put('job', job);
    // Start and advance wait behind the upload with a clock; only creating a transition is refused.
    const started = f.service.control(f.tenant, p.id, 'start', 'admin');
    assert.equal(started.status, 'active');
    assert.equal(started.lifecycleWait?.details.blockingJobId, job.id);
    f.clock.now = Date.parse(started.writeNotBefore);
    const result = await f.service.advance(f.tenant, p.id);
    assert.equal(result.status, 'active', result.error);
    assert.match(result.error, /publication job/);
    assert.equal(result.lifecycleWait?.details.blockingJobId, job.id);
    assert.equal(f.graph.writes.length, 0);
  }
  const f = fixture(t),
    original = f.graph.request.bind(f.graph);
  let queued = false;
  f.graph.request = async (...args) => {
    const result = await original(...args);
    if (!queued) {
      queued = true;
      f.store.put('job', {
        tenantId: f.tenant.id,
        kind: 'publish',
        status: 'running',
        payload: { recipeId: f.recipe.id },
      });
    }
    return result;
  };
  await assert.rejects(() => f.service.preview(f.tenant, f.input), /publication job/);
  assert.equal(f.store.all('versionTransition').length, 0);
  assert.equal(f.graph.writes.length, 0);
});

test('transition checks the destination installer before planning, starting, assignment and source retirement', async (t) => {
  const setVerdict = (f, publication, verdict) => {
    const buildId = publication.id + '-build';
    f.store.put('build', {
      id: buildId,
      tenantId: f.tenant.id,
      installerVersionEvidence: { verdict },
    });
    f.store.put('publication', { ...publication, buildId });
  };
  for (const point of ['preview', 'start', 'assignment-add', 'assignment-remove']) {
    const f = fixture(t),
      code = { code: 'INSTALLER_VERSION_MISMATCH' };
    setVerdict(f, f.source, 'mismatch');
    if (point === 'preview') {
      setVerdict(f, f.target, 'mismatch');
      await assert.rejects(f.service.preview(f.tenant, f.input), code);
      assert.equal(f.store.all('versionTransition').length, 0);
    } else {
      const plan = await f.service.preview(f.tenant, f.input);
      if (point === 'start') {
        setVerdict(f, f.target, 'mismatch');
        assert.throws(() => f.service.control(f.tenant, plan.id, 'start', 'operator'), code);
      } else {
        const request = f.graph.request.bind(f.graph);
        let reached = false;
        f.graph.request = (tenant, path, method = 'GET', body, options) => {
          if (
            (point === 'assignment-add' && method === 'POST' && path.endsWith('/assignments')) ||
            (point === 'assignment-remove' &&
              method === 'DELETE' &&
              path.startsWith(assignmentsPath(ids.source) + '/'))
          ) {
            reached = true;
            setVerdict(f, f.target, 'mismatch');
          }
          return request(tenant, path, method, body, options);
        };
        f.service.control(f.tenant, plan.id, 'start', 'operator');
        const result = await f.service.advance(f.tenant, plan.id);
        assert.ok(reached, `The ${point} transport hook must run`);
        assert.match(result.error, /installer reports/);
        assert.equal(f.graph.writes.filter((w) => w.method === 'DELETE').length, 0);
        if (point === 'assignment-add')
          assert.equal(f.graph.writes.filter((w) => w.tail === 'assignments').length, 0);
      }
    }
    assert.equal(f.graph.assignments.get(ids.source).length, 3);
  }
});

test('a planned transition expires after 24 hours and the same app can be reviewed again', async (t) => {
  const f = fixture(t),
    plan = await f.service.preview(f.tenant, f.input);
  f.store.put('versionTransition', { ...plan, expiresAt: undefined });
  f.clock.now += 24 * 60 * 60 * 1000;
  assert.throws(() => f.service.control(f.tenant, plan.id, 'start', 'operator'), /expired/i);
  await f.service.tick();
  assert.equal(f.store.get('versionTransition', plan.id).status, 'cancelled');
  assert.ok(f.store.get('versionTransition', plan.id).expiredAt);
  assert.equal(f.service.activeReferences(f.tenant.id).length, 0);
  const events = f.store
    .events(f.tenant.id)
    .filter((event) => event.action === 'transition.expired');
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.transitionId, plan.id);
  assert.equal(events[0].detail.expiredAt, new Date(f.clock.now).toISOString());
  assert.notEqual((await f.service.preview(f.tenant, f.input)).id, plan.id);
  assert.equal(f.graph.writes.length, 0);
});

test('transition copies source metadata while preserving populated destination values against empty source values', async (t) => {
  const f = fixture(t);
  Object.assign(f.graph.apps.get(ids.source), {
    description: '',
    developer: null,
    owner: 'Source owner',
    informationUrl: '   ',
  });
  Object.assign(f.graph.apps.get(ids.target), {
    description: 'Current description',
    developer: 'Current developer',
    informationUrl: 'https://example.test',
  });
  const plan = await f.service.preview(f.tenant, f.input);
  const result = await finish(f, plan);
  assert.equal(result.status, 'completed', result.error);
  const updated = f.graph.apps.get(ids.target);
  assert.equal(updated.description, 'Current description');
  assert.equal(updated.developer, 'Current developer');
  assert.equal(updated.informationUrl, 'https://example.test');
  assert.equal(updated.owner, 'Source owner');
});

test('a clean destination can complete the transition from a mismatched source', async (t) => {
  const f = fixture(t);
  const build = f.store.put('build', {
    tenantId: f.tenant.id,
    installerVersionEvidence: { verdict: 'mismatch' },
  });
  f.store.put('publication', { ...f.source, buildId: build.id });
  const plan = await f.service.preview(f.tenant, f.input);
  const result = await finish(f, plan);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(f.graph.assignments.get(ids.source), []);
  assert.equal(f.graph.assignments.get(ids.target).length, 3);
});

for (const waitReason of [undefined, 'deliveryDeferred'])
  test(`a later queued upload ${waitReason ? 'deferred by delivery' : 'awaiting dispatch'} lets the active transition finish`, async (t) => {
    const f = fixture(t);
    const plan = await f.service.preview(f.tenant, f.input);
    f.service.control(f.tenant, plan.id, 'start', 'admin');
    assert.equal((await f.service.advance(f.tenant, plan.id)).rings[0].status, 'assigned');
    f.clock.now += 25 * 3600000;
    const job = f.store.put('job', {
      tenantId: f.tenant.id,
      kind: 'publish',
      status: 'queued',
      payload: { recipeId: f.recipe.id },
      waitReason,
      ...(waitReason
        ? { details: { transitionId: plan.id } }
        : { createdAt: new Date(f.clock.now).toISOString() }),
    });
    f.service.control(f.tenant, plan.id, 'approve', 'admin', 1);

    const result = await f.service.advance(f.tenant, plan.id);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(f.store.get('job', job.id).status, 'queued');
    assert.doesNotThrow(() => f.service.assertAvailable(f.tenant.id, ids.source, f.recipe.id));
  });

test('an older upload with a tied timestamp makes a starting transition wait with a clock', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.store.put('job', {
    id: '00000000-0000-4000-8000-000000000000',
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'queued',
    createdAt: plan.createdAt,
    payload: { recipeId: f.recipe.id },
  });
  // The first start waits exactly as a resume does.
  const started = f.service.control(f.tenant, plan.id, 'start', 'admin');
  assert.equal(started.status, 'active');
  assert.equal(started.code, 'DELIVERY_DEFERRED');
  assert.equal(started.lifecycleWait.details.blockingJobId, '00000000-0000-4000-8000-000000000000');
  assert.equal(started.lifecycleWait.startedAt, Date.now());
  assert.equal(f.graph.writes.length, 0);
});

test('a started transition defers behind an older upload with a tied timestamp', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  f.store.put('job', {
    id: '00000000-0000-4000-8000-000000000000',
    tenantId: f.tenant.id,
    kind: 'publish',
    status: 'queued',
    createdAt: plan.createdAt,
    payload: { recipeId: f.recipe.id },
  });
  const waiting = await f.service.advance(f.tenant, plan.id);
  assert.equal(waiting.status, 'active');
  assert.match(waiting.error, /earlier profile assignment or publication/);
  assert.equal(f.graph.writes.length, 0);
});

// Round 4 acceptance
test('R4.1 destination is sampled after the final source read for retirement', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const path = (app) => `/deviceAppManagement/mobileApps/${app}/assignments`;
  const pilot = f.graph.assignments.get(ids.source)[0];
  const request = f.graph.request.bind(f.graph);
  let preparingDelete = false;
  let insideDelete = false;
  let editedDuringRead = false;
  f.graph.request = async (tenant, url, method, body, options) => {
    if (method === 'DELETE' && url === `${path(ids.source)}/${pilot.id}`) {
      preparingDelete = true;
      insideDelete = true;
      try {
        return await request(tenant, url, method, body, options);
      } finally {
        insideDelete = false;
      }
    }
    const response = await request(tenant, url, method, body, options);
    if ((!method || method === 'GET') && insideDelete && url === path(ids.source)) {
      editedDuringRead = true;
      f.graph.assignments.set(
        ids.target,
        f.graph.assignments.get(ids.target).filter((row) => row.target.groupId !== ids.pilot),
      );
    }
    return response;
  };
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  await f.service.advance(f.tenant, plan.id);
  assert.ok(preparingDelete);
  assert.ok(editedDuringRead);
  assert.ok(f.graph.assignments.get(ids.source).some((row) => row.id === pilot.id));
});

test('R4.6 concurrent dependency edits survive a transition replacement', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (tenant, path, method, body, options) => {
    if (method === 'POST' && path.endsWith(`/${ids.target}/updateRelationships`))
      f.graph.relations.get(ids.target).push(transitionDependency(ids.secondParent, 'detect'));
    return request(tenant, path, method, body, options);
  };
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  await f.service.advance(f.tenant, plan.id);
  assert.ok(f.graph.relations.get(ids.target).some((row) => row.targetId === ids.secondParent));
});

test('R4.6 relationship validation checks for edits made during the transport context read', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const request = f.graph.request.bind(f.graph);
  let dispatching = false;
  let injected = false;
  f.graph.request = async (tenant, path, method, body, options) => {
    if (method === 'POST' && path.endsWith(`/${ids.target}/updateRelationships`)) {
      dispatching = true;
      try {
        return await request(tenant, path, method, body, options);
      } finally {
        dispatching = false;
      }
    }
    const result = await request(tenant, path, method, body, options);
    if (dispatching && path.endsWith(`/${ids.dependency}`)) {
      injected = true;
      f.graph.relations.get(ids.target).push(transitionDependency(ids.secondParent, 'detect'));
    }
    return result;
  };
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  const result = await f.service.advance(f.tenant, plan.id);
  const added = f.graph.relations.get(ids.target).some((row) => row.targetId === ids.secondParent);
  const sent = f.graph.writes.some(
    (write) => write.id === ids.target && write.tail === 'updateRelationships',
  );
  assert.ok(injected);
  assert.ok(added);
  assert.ok(!sent);
  assert.ok(result.reviewRequiredAt);
});

for (const timing of ['after retirement', 'after acknowledgement'])
  test(`R4.7 missing transition coverage ${timing} produces critical review`, async (t) => {
    const f = fixture(t);
    const plan = await f.service.preview(f.tenant, f.input);
    const removePilot = () =>
      f.graph.assignments.set(
        ids.target,
        f.graph.assignments.get(ids.target).filter((row) => row.target.groupId !== ids.pilot),
      );
    if (timing === 'after acknowledgement')
      f.graph.afterWrite = ({ id, method, body }) => {
        if (id === ids.target && method === 'POST' && body.target?.groupId === ids.pilot)
          removePilot();
      };
    f.service.control(f.tenant, plan.id, 'start', 'reviewer');
    let result = await f.service.advance(f.tenant, plan.id);
    if (timing === 'after retirement') {
      assert.equal(result.rings[0].status, 'assigned', result.error);
      removePilot();
      f.service.control(f.tenant, plan.id, 'approve', 'reviewer', 1);
      f.clock.now += 25 * 3600000;
      result = await f.service.advance(f.tenant, plan.id);
    } else {
      for (let turn = 0; result.status === 'active' && turn < 12; turn++) {
        f.clock.now += 3600000;
        result = await f.service.advance(f.tenant, plan.id);
      }
    }
    assert.equal(result.reviewSeverity, 'critical', result.error);
    assert.ok(result.reviewRequiredAt);
    assert.match(result.error, new RegExp(ids.target));
    assert.match(result.error, new RegExp(ids.pilot));
    const attention = new Attention(f.store, { now: () => f.clock.now });
    const item = attention
      .forTenant(f.tenant.id)
      .find((entry) => entry.id === `transition-delivery:${plan.id}`);
    assert.equal(item?.severity, 'critical');
  });

test('R4.9 rebind after operator cancellation closes only the old configuration journal', async (t) => {
  const { IntuneConfiguration: Configuration } = await import('../server/intune-configuration.js');
  const { IntuneConfigurationGraph: ConfigurationGraph } =
    await import('./intune-configuration-fixture.js');
  const f = fixture(t);
  const graph = new ConfigurationGraph();
  const now = () => f.clock.now;
  const integration = new Configuration(f.store, graph, { now, monotonicNow: now });
  const service = new VersionTransitions(f.store, graph, f.worker, { integration, now });
  const plan = await service.preview(f.tenant, f.input);
  const snapshot = plan.steps.find((step) => step.kind === 'integration').snapshot;
  service.control(f.tenant, plan.id, 'start', 'reviewer');
  f.store.put('intuneConfigurationOperation', { ...snapshot, status: 'partial' });
  f.store.put('intuneConfigurationOperation', { ...snapshot, id: 'unrelated', status: 'partial' });
  const lock = f.tenant.id + ':configuration';
  integration.locks.add(lock);
  service.control(f.tenant, plan.id, 'cancel', 'reviewer');
  f.store.put('tenant', { ...f.tenant, directoryId: ids.dependency });
  await service.tick();
  integration.locks.delete(lock);
  f.clock.now += 60_000;
  await service.tick();
  assert.equal(f.store.get('intuneConfigurationOperation', 'unrelated').status, 'partial');
  assert.equal(graph.configurationWrites.length, 0);
  assert.equal(f.store.get('intuneConfigurationOperation', snapshot.id).status, 'cancelled');
});

for (const legacyFailure of [false, true])
  test(`R4.10 unrelated plan cannot hide ${legacyFailure ? 'a migrated legacy review' : 'an ordinary delivery warning'}`, async (t) => {
    const f = fixture(t);
    const at = new Date(f.clock.now).toISOString();
    const record = {
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      recipeId: f.recipe.id,
      sourceAppId: ids.source,
      targetAppId: ids.target,
      purpose: 'install',
      createdAt: at,
      status: legacyFailure ? 'failed' : 'cancelled',
      error: 'Review missing coverage.',
      code: legacyFailure ? undefined : 'WRITE_TRANSITION_REVIEW',
      rings: [],
      steps: [],
    };
    const legacy = f.store.put('versionTransition', record);
    if (legacyFailure) await f.service.tick();
    const migrated = f.store.get('versionTransition', legacy.id).status === 'cancelled';
    const attention = new Attention(f.store, { now: () => f.clock.now });
    const visible = () =>
      attention
        .forTenant(f.tenant.id)
        .some(
          (item) => item.id === `${migrated ? 'transition-delivery' : 'transition'}:${legacy.id}`,
        );
    assert.ok(visible());
    f.clock.now += 60_000;
    f.store.put('versionTransition', {
      ...record,
      status: 'active',
      targetAppId: ids.dependency,
      createdAt: new Date(f.clock.now).toISOString(),
      error: undefined,
      code: undefined,
      reviewRequiredAt: undefined,
    });
    assert.ok(visible());
    if (legacyFailure && migrated) {
      const replacement = f.store.put('versionTransition', {
        ...record,
        status: 'active',
        createdAt: new Date(f.clock.now).toISOString(),
        error: undefined,
      });
      assert.ok(visible());
      f.store.put('versionTransition', { ...replacement, status: 'completed' });
      assert.ok(!visible());
    }
  });

// Round 5 acceptance
test('R5.1 a lost-response pilot observed before removal is not copied again', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const pilot = f.graph.assignments.get(ids.source).find((row) => row.target.groupId === ids.pilot);
  let lost = false;
  f.graph.afterWrite = ({ id, method, body }) => {
    if (id === ids.target && method === 'POST' && body.target?.groupId === ids.pilot && !lost) {
      lost = true;
      throw Object.assign(Error('Lost pilot response'), { code: 'ECONNRESET' });
    }
  };
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  const first = await f.service.advance(f.tenant, plan.id);
  assert.ok(lost);
  const observed = f.graph.assignments
    .get(ids.target)
    .find((row) => row.target.groupId === ids.pilot);
  assert.ok(observed);
  if (first.status === 'active')
    assert.equal(
      first.steps.find(
        (step) => step.kind === 'assignment-add' && step.sourceAssignmentId === pilot.id,
      ).writeDispatch.observedAssignmentId,
      observed.id,
    );
  f.graph.assignments.set(
    ids.target,
    f.graph.assignments.get(ids.target).filter((row) => row.target.groupId !== ids.pilot),
  );
  for (let turn = 0; turn < 4; turn++) {
    f.clock.now += 3600000;
    await f.service.advance(f.tenant, plan.id);
  }
  const result = f.store.get('versionTransition', plan.id);
  t.diagnostic(`first=${first.status}, final=${result.status}, severity=${result.reviewSeverity}`);
  assert.equal(
    f.graph.writes.filter((write) => write.body?.target?.groupId === ids.pilot).length,
    1,
  );
  assert.ok(f.graph.assignments.get(ids.source).some((row) => row.id === pilot.id));
  assert.ok(result.error);
  if (result.status !== 'failed') {
    assert.equal(result.reviewSeverity, 'critical');
    assert.match(result.error, new RegExp(ids.pilot));
  }
});

for (const [kind, accepted] of [
  ['tags', true],
  ['esp', true],
  ['esp', false],
])
  test(`R5.2 automatic transition settles uncertain ${kind} PATCHes before replay${accepted ? '' : ' and rebuilds ESP membership'}`, async (t) => {
    const f = fixture(t);
    const { IntuneConfiguration: Configuration } =
      await import('../server/intune-configuration.js');
    const { IntuneConfigurationGraph: ConfigurationGraph } =
      await import('./intune-configuration-fixture.js');
    const graph = new ConfigurationGraph();
    const now = () => f.clock.now;
    const integration = new Configuration(f.store, graph, { now, monotonicNow: now });
    await integration.save(
      f.tenant,
      f.recipe.id,
      { scopeTagIds: ['7'], categoryIds: [], espProfileIds: [] },
      'reviewer',
    );
    const service = new VersionTransitions(f.store, graph, f.worker, { integration, now });
    const plan = await service.preview(f.tenant, f.input);
    const profileId = 'esp-a';
    const endpoint = '/' + (kind === 'tags' ? ids.target : profileId);
    const before = structuredClone(
      kind === 'tags' ? graph.apps.get(ids.target) : graph.profiles.get(profileId),
    );
    const request = graph.request.bind(graph);
    let patches = 0;
    let hide = true;
    graph.request = async (tenant, path, method, body, options) => {
      if (
        path.endsWith(endpoint) &&
        method === 'PATCH' &&
        (kind === 'esp' || body.roleScopeTagIds)
      ) {
        patches++;
        if (patches === 1) {
          if (accepted) await request(tenant, path, method, body, options);
          else {
            await options.beforeWrite?.();
            await options.afterAssignmentGuard?.();
            options.onDispatch?.();
          }
          if (kind === 'esp')
            graph.profiles.get(profileId).selectedMobileAppIds.push('external-new');
          throw Object.assign(Error('Lost configuration response'), { code: 'ECONNRESET' });
        }
      }
      const result = await request(tenant, path, method, body, options);
      if (hide && patches === 1 && (!method || method === 'GET') && path.endsWith(endpoint))
        return structuredClone(before);
      return result;
    };
    service.control(f.tenant, plan.id, 'start', 'reviewer');
    if (kind === 'esp') {
      assert.equal((await service.advance(f.tenant, plan.id)).rings[0].status, 'assigned');
      f.clock.now += 25 * 3600000;
      service.control(f.tenant, plan.id, 'approve', 'reviewer', 1);
    }
    const first = await service.advance(f.tenant, plan.id);
    assert.equal(patches, 1);
    f.clock.now += 2 * 60000;
    await service.advance(f.tenant, plan.id);
    t.diagnostic(`first=${first.status}, PATCH attempts=${patches}`);
    assert.equal(patches, 1);
    hide = false;
    f.clock.now += 31 * 60000;
    await service.advance(f.tenant, plan.id);
    assert.equal(patches, 1);
    if (!accepted && first.status !== 'failed') {
      f.clock.now += 2 * 60000;
      assert.equal((await service.advance(f.tenant, plan.id)).status, 'completed');
      assert.equal(patches, 2);
    }
    if (kind === 'esp')
      assert.ok(graph.profiles.get(profileId).selectedMobileAppIds.includes('external-new'));
  });

test('R5.3 assignment guard samples exclusions after reading the validated dependencies', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  const request = f.graph.request.bind(f.graph);
  let inTransport = false;
  let injected = false;
  f.graph.request = async (tenant, path, method, body, options) => {
    if (method === 'POST' && path.endsWith(`/${ids.target}/updateRelationships`)) {
      inTransport = true;
      try {
        return await request(tenant, path, method, body, options);
      } finally {
        inTransport = false;
      }
    }
    const result = await request(tenant, path, method, body, options);
    if (inTransport && path.endsWith(`/${ids.target}/relationships`)) {
      injected = true;
      f.graph.assignments
        .get(ids.source)
        .push(transitionAssignment(ids.dependency, 'required', true));
    }
    return result;
  };
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  const result = await f.service.advance(f.tenant, plan.id);
  assert.ok(injected, 'The transport relationship read must reach the injected edit');
  assert.equal(result.code, 'TRANSITION_SOURCE_SCOPE_CHANGED');
  assert.ok(!f.graph.writes.some((write) => write.tail === 'updateRelationships'));
});

test('R5.4 transition copy and retirement recognize an explicit Graph none filter', async (t) => {
  const f = fixture(t);
  const pilot = f.graph.assignments.get(ids.source).find((row) => row.target.groupId === ids.pilot);
  delete pilot.target.deviceAndAppManagementAssignmentFilterId;
  delete pilot.target.deviceAndAppManagementAssignmentFilterType;
  const plan = await f.service.preview(f.tenant, f.input);
  let normalized = false;
  f.graph.afterWrite = ({ id, method, body }) => {
    if (id === ids.target && method === 'POST' && body.target?.groupId === ids.pilot) {
      const live = f.graph.assignments
        .get(ids.target)
        .find((row) => row.target.groupId === ids.pilot);
      live.target.deviceAndAppManagementAssignmentFilterType = 'none';
      normalized = true;
    }
  };
  const result = await finish(f, plan);
  assert.ok(normalized);
  assert.equal(result.status, 'completed', result.error);
  assert.deepEqual(f.graph.assignments.get(ids.source), []);
});

test('R5.5 cancelling a transition during pilot settlement retains critical review', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  let acknowledged = false;
  f.graph.afterWrite = ({ id, method, body }) => {
    if (id === ids.target && method === 'POST' && body.target?.groupId === ids.pilot) {
      acknowledged = true;
      f.graph.assignments.set(
        ids.target,
        f.graph.assignments.get(ids.target).filter((row) => row.target.groupId !== ids.pilot),
      );
    }
  };
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  await f.service.advance(f.tenant, plan.id);
  assert.ok(acknowledged);
  f.service.control(f.tenant, plan.id, 'cancel', 'reviewer');
  const result = f.store.get('versionTransition', plan.id);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.reviewSeverity, 'critical');
  assert.match(result.error, new RegExp(ids.pilot));
  assert.match(result.error, new RegExp(ids.target));
});

test('R5.5 operator cancellation names an acknowledged configuration write awaiting confirmation', async (t) => {
  const f = fixture(t);
  const { IntuneConfiguration: Configuration } = await import('../server/intune-configuration.js');
  const { IntuneConfigurationGraph: ConfigurationGraph } =
    await import('./intune-configuration-fixture.js');
  const graph = new ConfigurationGraph();
  const now = () => f.clock.now;
  const integration = new Configuration(f.store, graph, { now, monotonicNow: now });
  await integration.save(
    f.tenant,
    f.recipe.id,
    { scopeTagIds: ['7'], categoryIds: [], espProfileIds: [] },
    'reviewer',
  );
  const service = new VersionTransitions(f.store, graph, f.worker, { integration, now });
  const plan = await service.preview(f.tenant, f.input);
  const request = graph.request.bind(graph);
  let patched = false;
  let cancelled = false;
  graph.request = async (tenant, path, method, body, options) => {
    const result = await request(tenant, path, method, body, options);
    if (!path.endsWith(`/${ids.target}`)) return result;
    if (method === 'PATCH' && body.roleScopeTagIds) patched = true;
    if ((!method || method === 'GET') && patched && !cancelled) {
      cancelled = true;
      service.control(f.tenant, plan.id, 'cancel', 'reviewer');
      return { ...result, roleScopeTagIds: [] };
    }
    return result;
  };
  service.control(f.tenant, plan.id, 'start', 'reviewer');
  const result = await service.advance(f.tenant, plan.id);
  assert.ok(cancelled);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.reviewSeverity, 'critical');
  assert.match(result.error, /scope tags/i);
  assert.match(result.error, new RegExp(ids.target));
});

for (const valid of [true, false])
  test(`R5.6 legacy retirement ${valid ? 'uses its verified copy' : 'without a copy link stops before any copy'}`, async (t) => {
    const f = fixture(t);
    const plan = await f.service.preview(f.tenant, f.input);
    const source = plan.assignmentSnapshots.source.find((row) => row.target.groupId === ids.pilot);
    plan.steps = plan.steps.map((step) =>
      step.kind === 'assignment-remove'
        ? { ...step, copyStepId: undefined, targetBody: step.body }
        : step,
    );
    if (!valid)
      plan.steps = plan.steps.filter(
        (step) => !(step.kind === 'assignment-add' && step.sourceAssignmentId === source.id),
      );
    f.store.put('versionTransition', plan);
    const result = await finish(f, plan);
    if (valid) {
      assert.equal(result.status, 'completed', result.error);
      assert.deepEqual(f.graph.assignments.get(ids.source), []);
    } else {
      assert.equal(result.status, 'cancelled');
      assert.ok(result.reviewRequiredAt);
      assert.deepEqual(f.graph.writes, []);
    }
  });

test('R5.7 changed destination content appears in attention', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'reviewer');
  f.graph.apps.get(ids.target).committedContentVersion = '999';
  const result = await f.service.advance(f.tenant, plan.id);
  assert.ok(['failed', 'cancelled'].includes(result.status));
  const attention = new Attention(f.store, { now: () => f.clock.now });
  assert.ok(
    attention
      .forTenant(f.tenant.id)
      .some((item) => item.id.endsWith(plan.id) && /target content changed/i.test(item.detail)),
  );
});

for (const drift of ['conflicting Broad row', 'source exclusion for the assigned Pilot'])
  test(`R5 legacy coverage gap: ${drift} merits critical review`, async (t) => {
    const f = fixture(t);
    const plan = await f.service.preview(f.tenant, f.input);
    f.service.control(f.tenant, plan.id, 'start', 'reviewer');
    assert.equal((await f.service.advance(f.tenant, plan.id)).rings[0].status, 'assigned');
    if (drift === 'conflicting Broad row') {
      const broad = transitionAssignment(ids.broad, 'available');
      broad.settings.notifications = 'showAll';
      f.graph.assignments.set(
        ids.target,
        f.graph.assignments
          .get(ids.target)
          .filter((row) => row.target.groupId !== ids.pilot)
          .concat(broad),
      );
    } else {
      f.graph.assignments.get(ids.source).push(transitionAssignment(ids.pilot, 'required', true));
    }
    f.clock.now += 25 * 3600000;
    f.service.control(f.tenant, plan.id, 'approve', 'reviewer', 1);
    const result = await f.service.advance(f.tenant, plan.id);
    assert.equal(result.reviewSeverity, 'critical', result.error);
  });

test('item 10: a paused transition resumes behind an older assignment that waits for it', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  f.service.control(f.tenant, plan.id, 'pause', 'admin');
  // An assignment queued before the transition was reviewed waits while the transition is paused.
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'assign',
    status: 'queued',
    createdAt: new Date(Date.parse(plan.createdAt) - 60_000).toISOString(),
    payload: { recipeId: f.recipe.id },
    waitReason: 'deliveryDeferred',
    code: 'VERSION_TRANSITION_PENDING',
    details: { transitionId: plan.id, status: 'paused', operatorOwned: true },
  });
  // Resume is the operator's decision: the transition waits for the older work with a clock.
  const resumed = f.service.control(f.tenant, plan.id, 'resume', 'admin');
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.code, 'DELIVERY_DEFERRED');
  assert.match(resumed.error, /earlier profile assignment or publication/);
  assert.equal(resumed.lifecycleWait.startedAt, Date.now());
  assert.equal(resumed.lifecycleWait.details.blockingJobId, job.id);
  assert.equal(Date.parse(resumed.writeNotBefore), Date.now() + 60_000);
  // The older assignment finishes; the transition then proceeds without a second decision.
  f.store.put('job', { ...f.store.get('job', job.id), status: 'succeeded', waitReason: undefined });
  f.clock.now += 60_000;
  const advanced = await f.service.advance(f.tenant, plan.id);
  assert.equal(advanced.rings[0].status, 'assigned', advanced.error);
  assert.equal(advanced.lifecycleWait, undefined);
});

test('item 10: a started transition waits for a rollout with an older campaign place in line', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  const campaign = f.store.put('campaign', { status: 'active', appSetName: 'Fixture set' });
  const target = f.store.put('campaignTarget', {
    tenantId: f.tenant.id,
    campaignId: campaign.id,
    recipeId: f.recipe.id,
    status: 'running',
    createdAt: new Date(Date.parse(plan.createdAt) - 3_600_000).toISOString(),
  });
  const rollout = f.store.put('rollout', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    appId: ids.target,
    campaignTargetId: target.id,
    status: 'active',
    createdAt: new Date().toISOString(),
    rings: [{ status: 'pending' }],
  });
  const started = Date.now();
  const waiting = await f.service.advance(f.tenant, plan.id);
  assert.equal(waiting.status, 'active', waiting.error);
  assert.equal(waiting.code, 'DELIVERY_DEFERRED');
  assert.match(waiting.error, /rollout/);
  assert.equal(waiting.lifecycleWait.details.rolloutId, rollout.id);
  assert.equal(f.graph.writes.length, 0);
  // The standard back-off keeps the first wait's clock.
  f.clock.now += 61 * 60_000;
  const later = await f.service.advance(f.tenant, plan.id);
  assert.equal(later.lifecycleWait.startedAt, started);
  assert.equal(Date.parse(later.writeNotBefore), Date.now() + 5 * 60_000);
  const alerts = () =>
    new Attention(f.store, { now: () => f.clock.now })
      .forTenant(f.tenant.id)
      .filter((item) => item.id === 'transition-wait:' + plan.id);
  assert.equal(alerts().length, 0);
  f.clock.now += 5 * 3_600_000;
  assert.equal(alerts().length, 1);
  assert.match(alerts()[0].detail, /rollout/);
  // A rollout's rings can legitimately run longer than 14 days: the transition keeps waiting
  // with its clock instead of stopping, and the rollout itself is its exit.
  f.clock.now = started + 14 * 24 * 3_600_000;
  const still = await f.service.advance(f.tenant, plan.id);
  assert.equal(still.status, 'active', still.error);
  assert.equal(still.reviewRequiredAt, undefined);
  assert.equal(still.lifecycleWait.details.rolloutId, rollout.id);
  assert.equal(still.lifecycleWait.startedAt, started);
  assert.equal(alerts().length, 1);
  assert.equal(f.graph.writes.length, 0);
  // Once the rollout finished, the transition proceeds by itself.
  f.store.put('rollout', {
    ...f.store.get('rollout', rollout.id, f.tenant.id),
    status: 'completed',
  });
  f.clock.now = Date.parse(still.writeNotBefore);
  const proceeded = await f.service.advance(f.tenant, plan.id);
  assert.equal(proceeded.rings[0].status, 'assigned', proceeded.error);
  assert.equal(proceeded.lifecycleWait, undefined);
});

test('item 10: a transition waiting 14 days for other platform-run work still stops for review', async (t) => {
  const f = fixture(t);
  const plan = await f.service.preview(f.tenant, f.input);
  f.service.control(f.tenant, plan.id, 'start', 'admin');
  f.service.control(f.tenant, plan.id, 'pause', 'admin');
  // An assignment queued before the transition was reviewed; the platform runs it.
  const job = f.store.put('job', {
    tenantId: f.tenant.id,
    kind: 'assign',
    status: 'queued',
    createdAt: new Date(Date.parse(plan.createdAt) - 60_000).toISOString(),
    payload: { recipeId: f.recipe.id },
  });
  const started = Date.now();
  const resumed = f.service.control(f.tenant, plan.id, 'resume', 'admin');
  assert.equal(resumed.lifecycleWait?.details.blockingJobId, job.id);
  f.clock.now = started + 14 * 24 * 3_600_000;
  const stopped = await f.service.advance(f.tenant, plan.id);
  assert.equal(stopped.status, 'cancelled', JSON.stringify(stopped.lifecycleWait));
  assert.equal(stopped.code, 'LIFECYCLE_WAIT_ENDED');
  assert.match(stopped.error, /14 days/);
  assert.ok(stopped.reviewRequiredAt);
  assert.equal(f.graph.writes.length, 0);
});

// Both sides of a transition and a rollout use the real guard wiring and compare the same places
// in line, so exactly one proceeds and the other waits with a clock.
function wiredTransitionAndRollout(t, { writing }) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-09T08:00:00Z') });
  const dataDir = tempDir('transition-rollout-order-');
  const now = () => Date.now();
  const c = createApplication({
    dataDir,
    store: new Store(':memory:', { dataDir, now }),
    graph: new IntuneConfigurationGraph(),
    now,
    password: 'Transition rollout order fixture password',
  });
  t.after(() => c.store.close());
  const f = seedVersionTransitions(c.store);
  // Campaign library integrity has its own tests; this fixture's target has no library.
  c.worker.mspManagement.jobGuard = () => {};
  const campaign = c.store.put('campaign', { status: 'active', appSetName: 'Fixture set' });
  // The campaign target was configured an hour before the transition was reviewed.
  const target = c.store.put('campaignTarget', {
    tenantId: f.tenant.id,
    campaignId: campaign.id,
    recipeId: f.recipe.id,
    status: 'running',
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
  });
  return { c, f, target, writing };
}
async function startTransitionBehindRollout({ c, f, target, writing }) {
  const plan = await c.transitions.preview(f.tenant, f.input);
  c.transitions.control(f.tenant, plan.id, 'start', 'admin');
  if (writing) {
    const started = c.store.get('versionTransition', plan.id, f.tenant.id);
    c.store.put('versionTransition', {
      ...started,
      steps: started.steps.map((step, index) => (index ? step : { ...step, status: 'completed' })),
    });
  }
  const rollout = c.store.put('rollout', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    publicationId: f.target.id,
    appId: ids.target,
    campaignTargetId: target.id,
    status: 'active',
    createdAt: new Date().toISOString(),
    rings: [
      {
        name: 'Pilot',
        status: 'pending',
        target: 'allDevices',
        intent: 'required',
        groupIds: [],
        delayHours: 0,
      },
    ],
  });
  return { plan, rollout };
}

test('item 10: a transition and an older campaign rollout never wait for each other: the rollout proceeds', async (t) => {
  const w = wiredTransitionAndRollout(t, { writing: false });
  const { plan, rollout } = await startTransitionBehindRollout(w);
  const { c, f } = w;
  // The transition's side: the rollout is earlier in line, so the transition waits with a clock.
  const waiting = await c.transitions.advance(f.tenant, plan.id);
  assert.equal(waiting.status, 'active', waiting.error);
  assert.equal(waiting.lifecycleWait?.details.rolloutId, rollout.id);
  // The rollout's side: the same comparison lets the ring dispatch go ahead.
  assert.doesNotThrow(() =>
    c.worker.deployment.assertLifecycleAvailable(
      f.tenant.id,
      rollout.appId,
      rollout.recipeId,
      undefined,
      { rollout },
    ),
  );
  const dispatched = [];
  c.worker.graph.ensureAssignment = async (tenant, appId) => {
    dispatched.push(appId);
    throw Object.assign(Error('Fixture stopped the ring at its first assignment write'), {
      status: 503,
    });
  };
  await c.worker.rings();
  assert.deepEqual(
    dispatched.slice(0, 1),
    [rollout.appId],
    'the ring reached its assignment write',
  );
  const after = c.store.get('rollout', rollout.id, f.tenant.id);
  assert.notEqual(after.lifecycleWait?.details?.transitionId, plan.id, JSON.stringify(after));
  // Without a place in line, the guard still protects the transition, as before.
  assert.throws(
    () =>
      c.worker.deployment.assertLifecycleAvailable(f.tenant.id, rollout.appId, rollout.recipeId),
    (error) => error.code === 'VERSION_TRANSITION_PENDING',
  );
});

test('item 10: a transition that has started writing goes first: the older rollout waits with a clock', async (t) => {
  const w = wiredTransitionAndRollout(t, { writing: true });
  const { plan, rollout } = await startTransitionBehindRollout(w);
  const { c, f } = w;
  // The rollout's side: a writing transition always goes first.
  await c.worker.rings();
  const waiting = c.store.get('rollout', rollout.id, f.tenant.id);
  assert.equal(waiting.lifecycleWait?.details?.transitionId, plan.id, JSON.stringify(waiting));
  assert.equal(waiting.lifecycleWait.startedAt, Date.now());
  assert.equal(waiting.rings[0].status, 'pending');
  // The transition's side: the rollout waiting for it never holds it back.
  const advanced = await c.transitions.advance(f.tenant, plan.id);
  assert.notEqual(advanced.status, 'cancelled', advanced.error);
  assert.notEqual(advanced.lifecycleWait?.details?.rolloutId, rollout.id);
});

// A rollout as a publish job creates it: it keeps the job's place in line.
function jobRollout({ c, f }, order) {
  return c.store.put('rollout', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    publicationId: f.target.id,
    appId: ids.target,
    status: 'active',
    createdAt: new Date().toISOString(),
    ...(order ? { lifecycleOrder: order } : {}),
    rings: [
      {
        name: 'Pilot',
        status: 'pending',
        target: 'allDevices',
        intent: 'required',
        groupIds: [],
        delayHours: 0,
      },
    ],
  });
}
async function startedTransition({ c, f }, { writing = false } = {}) {
  const plan = await c.transitions.preview(f.tenant, f.input);
  c.transitions.control(f.tenant, plan.id, 'start', 'admin');
  if (writing) {
    const started = c.store.get('versionTransition', plan.id, f.tenant.id);
    c.store.put('versionTransition', {
      ...started,
      steps: started.steps.map((step, index) => (index ? step : { ...step, status: 'completed' })),
    });
  }
  return c.store.get('versionTransition', plan.id, f.tenant.id);
}
const ringGuard = ({ c }, rollout) =>
  c.worker.deployment.assertLifecycleAvailable(
    rollout.tenantId,
    rollout.appId,
    rollout.recipeId,
    undefined,
    { rollout },
  );

test('item 10: a rollout created by an older job goes first; the transition waits, then proceeds', async (t) => {
  const w = wiredTransitionAndRollout(t, { writing: false });
  const { c, f } = w;
  const plan = await startedTransition(w);
  t.mock.timers.tick(60_000);
  // The publish job was queued an hour before the transition was reviewed.
  const job = {
    id: randomUUID(),
    createdAt: new Date(Date.parse(plan.createdAt) - 3_600_000).toISOString(),
  };
  const rollout = jobRollout(w, job);
  // The transition's side: it waits for the earlier rollout with a clock instead of failing.
  const waiting = await c.transitions.advance(f.tenant, plan.id);
  assert.equal(waiting.status, 'active', waiting.error);
  assert.equal(waiting.lifecycleWait?.details.rolloutId, rollout.id);
  // The rollout's side: its ring dispatch goes ahead.
  assert.doesNotThrow(() => ringGuard(w, rollout));
  // Once the rollout finished, the transition proceeds by itself.
  c.store.put('rollout', {
    ...c.store.get('rollout', rollout.id, f.tenant.id),
    status: 'completed',
  });
  t.mock.timers.setTime(
    Date.parse(c.store.get('versionTransition', plan.id, f.tenant.id).writeNotBefore),
  );
  const proceeded = await c.transitions.advance(f.tenant, plan.id);
  assert.equal(proceeded.status, 'active', proceeded.error);
  assert.equal(proceeded.rings[0].status, 'assigned', proceeded.error);
  assert.equal(proceeded.lifecycleWait, undefined);
});

test('item 10: a younger rollout waits for the transition, which is never stopped by it', async (t) => {
  const w = wiredTransitionAndRollout(t, { writing: false });
  const { c, f } = w;
  const plan = await startedTransition(w);
  t.mock.timers.tick(60_000);
  const rollout = jobRollout(w);
  // The rollout's side: its ring dispatch waits for the earlier transition with a clock.
  assert.throws(() => ringGuard(w, rollout), { code: 'VERSION_TRANSITION_PENDING' });
  await c.worker.rings();
  const waiting = c.store.get('rollout', rollout.id, f.tenant.id);
  assert.equal(waiting.lifecycleWait?.details?.transitionId, plan.id, JSON.stringify(waiting));
  assert.equal(waiting.rings[0].status, 'pending');
  // The transition's side: the later rollout neither cancels it nor makes it wait.
  const advanced = await c.transitions.advance(f.tenant, plan.id);
  assert.equal(advanced.status, 'active', advanced.error);
  assert.equal(advanced.rings[0].status, 'assigned', advanced.error);
  assert.equal(advanced.lifecycleWait, undefined);
});

test('item 10: a writing transition is never cancelled by a rollout whose wait names another blocker', async (t) => {
  const w = wiredTransitionAndRollout(t, { writing: true });
  const { c, f } = w;
  const plan = await startedTransition(w, { writing: true });
  // An older rollout whose recorded wait was rewritten to another blocker.
  const order = {
    id: randomUUID(),
    createdAt: new Date(Date.parse(plan.createdAt) - 3_600_000).toISOString(),
  };
  const rollout = c.store.put('rollout', {
    ...jobRollout(w, order),
    lifecycleWait: {
      key: 'other',
      startedAt: Date.now(),
      code: 'DELIVERY_DEFERRED',
      details: { blockingJobId: randomUUID() },
    },
  });
  // The rollout's side: a writing transition goes first.
  assert.throws(() => ringGuard(w, rollout), { code: 'VERSION_TRANSITION_PENDING' });
  // The transition's side: it continues and is not cancelled.
  const advanced = await c.transitions.advance(f.tenant, plan.id);
  assert.notEqual(advanced.status, 'cancelled', advanced.error);
  assert.notEqual(advanced.lifecycleWait?.details?.rolloutId, rollout.id);
});

test('item 10: a transition behind a rollout that waits for a person stops counting as platform work', async (t) => {
  const w = wiredTransitionAndRollout(t, { writing: false });
  const { c, f } = w;
  const plan = await startedTransition(w);
  t.mock.timers.tick(60_000);
  // An older rollout, from a job queued before the transition: the transition waits for it.
  const rollout = jobRollout(w, {
    id: randomUUID(),
    createdAt: new Date(Date.parse(plan.createdAt) - 3_600_000).toISOString(),
  });
  const waiting = await c.transitions.advance(f.tenant, plan.id);
  assert.equal(waiting.status, 'active', waiting.error);
  assert.equal(waiting.lifecycleWait?.details.rolloutId, rollout.id);
  // Then a desired configuration plan that has written a step stops as partial: only an operator
  // can resume or cancel it, and a plan that has written goes first, so ring dispatch records the
  // rollout's wait for it.
  const partial = c.store.put('desiredPlan', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    appId: ids.target,
    recipeId: f.recipe.id,
    status: 'partial',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    // Its Intune write was dispatched: only a remote step that wrote counts as written.
    steps: [
      {
        id: 'one',
        key: 'app.restartBehavior',
        action: 'restore-desired',
        status: 'completed',
        dispatchedAt: new Date().toISOString(),
      },
    ],
  });
  await c.worker.rings();
  assert.equal(
    c.store.get('rollout', rollout.id, f.tenant.id).lifecycleWait?.details?.planId,
    partial.id,
  );
  // (a) After 6 hours the item says a person is needed, at high severity.
  t.mock.timers.setTime(waiting.lifecycleWait.startedAt + 6 * 3_600_000 + 60_000);
  const item = new Attention(c.store, { now: () => Date.now() })
    .forTenant(f.tenant.id)
    .find((row) => row.id === 'transition-wait:' + plan.id);
  assert.equal(item?.severity, 'critical', JSON.stringify(item));
  assert.equal(item.title, 'Version transition is waiting for a person');
  assert.doesNotMatch(item.detail, /continues automatically/);
  // (b) After 14 days it is not cancelled: it keeps waiting for the person.
  t.mock.timers.setTime(waiting.lifecycleWait.startedAt + 14 * 86_400_000 + 60_000);
  const later = await c.transitions.advance(f.tenant, plan.id);
  assert.equal(later.status, 'active', later.error);
  assert.notEqual(later.code, 'LIFECYCLE_WAIT_ENDED');
  // (c) A guided deployment behind the same rollout stops for attention at once.
  const guided = c.worker.guidedDeployment;
  t.mock.method(guided, 'advance', async () =>
    c.worker.assignmentInheritance.available(f.tenant, f.recipe.id, []),
  );
  const flow = c.store.put('deploymentFlow', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    status: 'active',
  });
  await guided.tick();
  const stopped = c.store.get('deploymentFlow', flow.id);
  assert.equal(stopped.status, 'attention', JSON.stringify(stopped));
  assert.equal(stopped.lifecycleWait, undefined);
});

test('round 6 finding 2: a guided deployment behind a transition that waits for a platform-run rollout waits too', async (t) => {
  const w = wiredTransitionAndRollout(t, { writing: false });
  const { c, f } = w;
  const plan = await startedTransition(w);
  t.mock.timers.tick(60_000);
  // An earlier, platform-run rollout: the transition records its wait through advance().
  const rollout = jobRollout(w, {
    id: randomUUID(),
    createdAt: new Date(Date.parse(plan.createdAt) - 3_600_000).toISOString(),
  });
  const waiting = await c.transitions.advance(f.tenant, plan.id);
  assert.equal(waiting.status, 'active', waiting.error);
  assert.equal(waiting.lifecycleWait?.details.rolloutId, rollout.id);
  // A guided deployment meets the waiting transition in the deployment guard.
  const guided = c.worker.guidedDeployment;
  t.mock.method(guided, 'advance', async () =>
    c.worker.deployment.assertLifecycleAvailable(f.tenant.id, ids.target, f.recipe.id),
  );
  const flow = c.store.put('deploymentFlow', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    status: 'active',
  });
  await guided.tick();
  const behind = c.store.get('deploymentFlow', flow.id);
  assert.equal(behind.status, 'active', JSON.stringify(behind));
  assert.equal(behind.lifecycleWait?.details?.transitionId, plan.id, JSON.stringify(behind));
  assert.ok(behind.lifecycleWait.systemStartedAt, 'the wait counts as platform work');
});

test('round 6 finding 4: a rollout has one place in line, against transitions and package updates alike', async (t) => {
  const w = wiredTransitionAndRollout(t, { writing: false });
  const { c, f } = w;
  const plan = await startedTransition(w);
  t.mock.timers.tick(60_000);
  // A guided deployment reviewed two hours before the transition; its rollout is created now and
  // keeps the deployment's place in line.
  const flowOrder = {
    id: randomUUID(),
    createdAt: new Date(Date.parse(plan.createdAt) - 7_200_000).toISOString(),
  };
  const rollout = jobRollout(w, flowOrder);
  // Every reader of the rollout's place in line gets the same one.
  assert.deepEqual(c.worker.packageRevisions.rolloutOrder(rollout), flowOrder);
  assert.deepEqual(c.transitions.rolloutOrder(rollout), flowOrder);
  // Against the transition: the rollout is earlier, so the transition waits for it.
  const waiting = await c.transitions.advance(f.tenant, plan.id);
  assert.equal(waiting.lifecycleWait?.details.rolloutId, rollout.id, waiting.error);
  // Against a package update queued an hour before the transition (after the deployment): the
  // rollout is earlier there too, so the package update waits for it.
  const update = {
    id: randomUUID(),
    createdAt: new Date(Date.parse(plan.createdAt) - 3_600_000).toISOString(),
  };
  assert.throws(
    () => c.worker.packageRevisions.guard(f.tenant, f.target, undefined, { requester: update }),
    (error) =>
      error.code === 'PACKAGE_REVISION_ROLLOUT_PENDING' && error.details?.rolloutId === rollout.id,
  );
});

test('round 6 finding 5: the first start of a reviewed transition waits for an earlier rollout like a resume', async (t) => {
  const w = wiredTransitionAndRollout(t, { writing: false });
  const { c, f } = w;
  // A rollout whose place in line (its creating job's) is an hour earlier.
  const rollout = jobRollout(w, {
    id: randomUUID(),
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
  });
  // Creating a transition while the profile rollout is active is still refused.
  await assert.rejects(() => c.transitions.preview(f.tenant, f.input), /existing profile rollout/);
  // A transition reviewed while the rollout was briefly finished, which then became active again.
  c.store.put('rollout', {
    ...c.store.get('rollout', rollout.id, f.tenant.id),
    status: 'completed',
  });
  const plan = await c.transitions.preview(f.tenant, f.input);
  c.store.put('rollout', { ...c.store.get('rollout', rollout.id, f.tenant.id), status: 'active' });
  // The first start waits with a clock, exactly as a resume does.
  const started = c.transitions.control(f.tenant, plan.id, 'start', 'admin');
  assert.equal(started.status, 'active');
  assert.ok(started.startedAt);
  assert.equal(started.lifecycleWait?.details.rolloutId, rollout.id);
  assert.equal(started.lifecycleWait.startedAt, Date.now());
  assert.equal(Date.parse(started.writeNotBefore), Date.now() + 60_000);
  // A resume after a pause waits the same way.
  c.transitions.control(f.tenant, plan.id, 'pause', 'admin');
  const resumed = c.transitions.control(f.tenant, plan.id, 'resume', 'admin');
  assert.equal(resumed.lifecycleWait?.details.rolloutId, rollout.id);
});
