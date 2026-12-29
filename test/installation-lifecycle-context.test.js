import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Deployment } from '../server/deployment.js';
import { ProfileDependencies } from '../server/profile-dependencies.js';
import { VersionTransitions } from '../server/version-transitions.js';
import { AssignmentInheritance } from '../server/assignment-inheritance.js';
import { IntuneConfiguration, assertProvisioningContext } from '../server/intune-configuration.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { readPolicy, savePolicy } from '../server/installation-context.js';
import { IntuneConfigurationGraph } from './intune-configuration-fixture.js';
import { seedVersionTransitions, transitionIds as ids } from './version-transitions-fixture.js';
import { desiredFixture } from './desired-configuration-fixture.js';
function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const graph = new IntuneConfigurationGraph(),
    seed = seedVersionTransitions(store),
    worker = { storage: { locked: false }, deployment: new Deployment(store, graph) };
  return {
    store,
    graph,
    ...seed,
    worker,
    transitions: new VersionTransitions(store, graph, worker),
    configuration: new IntuneConfiguration(store, graph),
  };
}

for (const context of ['system', 'user'])
  test(`${context} dependencies require the same live context; preserved relationships stay intact`, async (t) => {
    const f = fixture(t),
      app = f.graph.apps.get(ids.target),
      dep = f.graph.apps.get(ids.dependency);
    app.installExperience.runAsAccount = context;
    f.store.put('publication', { ...f.target, installContext: context });
    dep.installExperience.runAsAccount = context === 'system' ? 'user' : 'system';
    const service = new ProfileDependencies(f.store, f.worker.deployment),
      input = {
        expectedDirectoryId: f.tenant.directoryId,
        revision: 0,
        enabled: true,
        dependencies: [{ appId: dep.id, mode: 'autoInstall' }],
      };
    await assert.rejects(
      service.prepare(f.tenant, f.recipe.id, input, { ...f.recipe, installContext: context }),
      { code: 'INSTALL_CONTEXT_UNSUPPORTED_RELATIONSHIP' },
    );
    const before = await f.worker.deployment.dependencies(f.tenant, app.id);
    await assert.rejects(
      f.worker.deployment.setDependencies(
        f.tenant,
        app.id,
        { revision: before.revision, dependencies: input.dependencies },
        'admin',
      ),
      { code: 'INSTALL_CONTEXT_UNSUPPORTED_RELATIONSHIP' },
    );
    assert.equal(f.graph.writes.length, 0);
    dep.installExperience.runAsAccount = context;
    assert.ok(
      await service.prepare(f.tenant, f.recipe.id, input, { ...f.recipe, installContext: context }),
    );
    const external = {
      '@odata.type': '#microsoft.graph.mobileAppSupersedence',
      targetId: ids.parent,
      supersedenceType: 'replace',
    };
    f.graph.relations.set(app.id, [external]);
    const preview = await f.worker.deployment.dependencies(f.tenant, app.id);
    await f.worker.deployment.setDependencies(
      f.tenant,
      app.id,
      { revision: preview.revision, dependencies: input.dependencies },
      'admin',
    );
    assert.ok(
      f.graph.relations
        .get(app.id)
        .some((r) => r.targetId === ids.parent && r.supersedenceType === 'replace'),
    );
  });

test('version transition and supersedence reject opposite contexts before any write', async (t) => {
  const f = fixture(t);
  f.graph.apps.get(ids.target).installExperience.runAsAccount = 'user';
  f.store.put('publication', { ...f.target, installContext: 'user' });
  await assert.rejects(f.transitions.preview(f.tenant, f.input), {
    code: 'INSTALL_CONTEXT_MISMATCH',
  });
  await assert.rejects(
    new AssignmentInheritance(f.store, { ...f.worker, graph: f.graph }).supersede(
      f.tenant,
      f.source,
      f.target,
    ),
    { code: 'INSTALL_CONTEXT_MISMATCH' },
  );
  assert.equal(f.graph.writes.length, 0);
});

test('a transition rechecks live context at transport time and preserves assignments', async (t) => {
  const f = fixture(t),
    plan = await f.transitions.preview(f.tenant, f.input);
  f.transitions.control(f.tenant, plan.id, 'start', 'admin');
  const request = f.graph.request.bind(f.graph);
  f.graph.request = async (t, p, m = 'GET', b, o) => {
    if (m !== 'GET') f.graph.apps.get(ids.target).installExperience.runAsAccount = 'user';
    return request(t, p, m, b, o);
  };
  await f.transitions.advance(f.tenant, plan.id);
  assert.equal(f.graph.writes.length, 0);
  assert.match(f.store.get('versionTransition', plan.id).error, /context/);
});

test('same-context user supersedence succeeds and preserves successor relationships', async (t) => {
  const f = fixture(t);
  for (const pub of [f.source, f.target]) {
    f.graph.apps.get(pub.appId).installExperience.runAsAccount = 'user';
    f.store.put('publication', { ...pub, installContext: 'user' });
  }
  const preserved = {
    '@odata.type': '#microsoft.graph.mobileAppDependency',
    targetId: ids.parent,
    dependencyType: 'detect',
  };
  f.graph.relations.set(ids.target, [preserved]);
  await new AssignmentInheritance(f.store, { ...f.worker, graph: f.graph }).supersede(
    f.tenant,
    f.source,
    f.target,
  );
  assert.ok(f.graph.relations.get(ids.target).some((r) => r.targetId === ids.source));
  assert.ok(f.graph.relations.get(ids.target).some((r) => r.targetId === ids.parent));
});

test('same-context user version transitions remain available', async (t) => {
  const f = fixture(t);
  for (const app of f.graph.apps.values()) app.installExperience.runAsAccount = 'user';
  for (const pub of [f.source, f.target])
    f.store.put('publication', { ...pub, installContext: 'user' });
  const plan = await f.transitions.preview(f.tenant, {
    ...f.input,
    rings: [{ ...f.rings[0], groupIds: [ids.pilot, ids.broad] }],
  });
  f.transitions.control(f.tenant, plan.id, 'start', 'admin');
  await f.transitions.advance(f.tenant, plan.id);
  assert.equal(f.store.get('versionTransition', plan.id).status, 'completed');
});

test('provisioning rejects user ESP configuration, preview and a saved operation at write time', async (t) => {
  const f = fixture(t);
  savePolicy(
    f.store,
    {
      ...readPolicy(f.store).policy,
      userInstallationsEnabled: true,
      enabledCustomers: [{ tenantId: f.tenant.id, directoryId: f.tenant.directoryId }],
    },
    'admin',
  );
  const recipe = f.store.put('recipe', {
    ...f.recipe,
    id: 'user-profile',
    profileName: 'User',
    isDefaultProfile: false,
    installContext: 'user',
  });
  await assert.rejects(
    f.configuration.save(f.tenant, recipe.id, { espProfileIds: ['esp-a'] }, 'admin'),
    { code: 'INSTALL_CONTEXT_UNSUPPORTED_PROVISIONING' },
  );
  f.graph.apps.get(ids.target).installExperience.runAsAccount = 'user';
  f.store.put('publication', { ...f.target, installContext: 'user' });
  f.store.put('intuneConfiguration', {
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    purpose: 'install',
    espProfileIds: ['esp-b'],
    scopeTagIds: [],
    categoryIds: [],
  });
  await assert.rejects(f.configuration.previewTransition(f.tenant, null, ids.target), {
    code: 'INSTALL_CONTEXT_UNSUPPORTED_PROVISIONING',
  });
  f.graph.apps.get(ids.target).installExperience.runAsAccount = 'system';
  f.store.put('publication', f.target);
  const snapshot = await f.configuration.previewTransition(f.tenant, null, ids.target),
    request = f.graph.request.bind(f.graph);
  f.graph.request = async (t, p, m = 'GET', b, o) => {
    if (m === 'PATCH') {
      f.graph.apps.get(ids.target).installExperience.runAsAccount = 'user';
      f.store.put('publication', { ...f.target, installContext: 'user' });
    }
    return request(t, p, m, b, o);
  };
  await assert.rejects(f.configuration.applyTransition(f.tenant, snapshot), {
    code: 'INSTALL_CONTEXT_UNSUPPORTED_PROVISIONING',
  });
  assert.equal(f.graph.configurationWrites.length, 0);
  assert.throws(() => assertProvisioningContext('user', 'devicePreparation'), {
    code: 'INSTALL_CONTEXT_UNSUPPORTED_PROVISIONING',
  });
  assert.doesNotThrow(() => assertProvisioningContext('system', 'devicePreparation'));
  assert.throws(
    () => assertProvisioningContext('user', 'unrecognized provisioning list'),
    /not documented as supported/,
  );
});

test('reporting exposes observed context while the installation gate is off', async (t) => {
  const f = desiredFixture();
  t.after(() => f.store.close());
  f.app.installExperience.runAsAccount = 'user';
  const reporting = new DeviceReporting(f.store, f.graph);
  reporting.exportDevices = reporting.exportUsers = async () => ({
    rows: [],
    pages: 1,
    complete: true,
    error: null,
  });
  await reporting.collectNow(f.tenant, f.appId, 'operator');
  assert.equal(reporting.dashboard(f.tenant.id).apps[0].installContext, 'user');
  assert.equal(reporting.detail(f.tenant.id, f.appId).installContext, 'user');
});
