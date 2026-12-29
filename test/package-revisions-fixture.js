import { runningAppBuildPayload } from '../server/running-app-settings.js';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Deployment } from '../server/deployment.js';
import { PackageRevisions } from '../server/package-revisions.js';
import { defaults, discoveryKey } from '../server/domain.js';
import { buildKey, fileHash, updateMarkerId } from '../server/reuse.js';
import {
  FakeDeploymentGraph,
  fixtureUpdateRequirement,
  fixturePublicationScripts,
} from './fake-deployment-graph.js';
import { tempDir } from './temp.js';
export async function packageRevisionFixture({ now = () => Date.now(), memory = false } = {}) {
  const data = tempDir('factory-package-revisions-'),
    store = new Store(memory ? ':memory:' : join(data, 'db.sqlite'), { now, dataDir: data }),
    graph = new FakeDeploymentGraph(),
    calls = [];
  graph.credentials = () => ({});
  const original = graph.request.bind(graph);
  graph.request = async (t, path, method = 'GET', body, options = {}) => {
    if (method !== 'GET') {
      await options.beforeWrite?.();
      options.finalGuard?.();
      options.onDispatch?.();
    }
    return structuredClone(await original(t, path, method, body));
  };
  const tenant = store.put('tenant', {
    id: randomUUID(),
    directoryId: randomUUID(),
    name: 'Workflow review customer',
    connectionStatus: 'connected',
    settings: { ...defaults, companyName: 'Current branding' },
  });
  const recipe = store.put('recipe', {
    ...JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0],
    id: randomUUID(),
    tenantId: tenant.id,
  });
  const release = store.put('release', {
    id: tenant.id + ':' + recipe.id,
    tenantId: tenant.id,
    recipeId: recipe.id,
    version: '1.2.3',
    type: 'msi',
    architecture: 'x64',
    uri: 'https://example.com/setup.msi',
    checkedAt: new Date(now()).toISOString(),
    discoveryKey: discoveryKey(recipe),
  });
  const artifacts = async (path, markerId = updateMarkerId(recipe)) => {
    mkdirSync(path, { recursive: true });
    const value = {
      updateResilience: { version: 1, enabled: true, markerId: markerId, verification: true },
      updatesSupported: true,
      signature: 'Valid',
      toolkitVersion: '4.1.8',
      packageBytes: 1048576,
      installCommand: 'Invoke-AppDeployToolkit.exe -DeploymentType Install',
      uninstallCommand: 'Invoke-AppDeployToolkit.exe -DeploymentType Uninstall',
    };
    for (const key of ['package', 'detection', 'requirement', 'icon']) {
      const f = join(path, key + '.fixture');
      writeFileSync(
        f,
        key === 'requirement' && path === join(data, 'new') ? 'new-requirement' : key,
      );
      value[key + 'Path'] = f;
      value[key + 'Sha256'] = await fileHash(f);
    }
    return value;
  };
  const old = store.put('build', {
    id: randomUUID(),
    tenantId: tenant.id,
    recipeId: recipe.id,
    recipe,
    release,
    settings: { ...tenant.settings, companyName: 'Previous branding' },
    createdAt: '2026-01-01T00:00:00Z',
    ...(await artifacts(join(data, 'old'))),
  });
  const build = store.put('build', {
    id: randomUUID(),
    tenantId: tenant.id,
    recipeId: recipe.id,
    recipe,
    release,
    settings: tenant.settings,
    ...runningAppBuildPayload(store, tenant, { recipe, settings: tenant.settings }),
    buildKey: buildKey(
      resolve('.'),
      runningAppBuildPayload(store, tenant, { recipe, release, settings: tenant.settings }),
    ),
    createdAt: new Date(now()).toISOString(),
    ...(await artifacts(join(data, 'new'))),
  });
  const app = graph.add(tenant.id, randomUUID(), recipe.name);
  Object.assign(app, {
    committedContentVersion: '1',
    displayVersion: release.version,
    notes: 'Keep these notes',
    installCommandLine: 'old install',
    uninstallCommandLine: 'old uninstall',
    installExperience: { runAsAccount: 'system', maxRunTimeInMinutes: 73 },
    detectionRules: [{ scriptContent: 'old' }],
    requirementRules: [],
    largeIcon: { type: 'image/png', value: 'old' },
  });
  graph.assignments.set(tenant.id + ':' + app.id, [
    {
      id: randomUUID(),
      intent: 'required',
      target: { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' },
      settings: { notifications: 'showAll' },
    },
  ]);
  graph.relations.set(tenant.id + ':' + app.id, [
    { id: randomUUID(), targetId: randomUUID(), dependencyType: 'autoInstall' },
  ]);
  const publication = store.put('publication', {
    id: randomUUID(),
    tenantId: tenant.id,
    recipeId: recipe.id,
    buildId: old.id,
    version: release.version,
    updatesOnly: true,
    appId: app.id,
    configurationStatus: 'completed',
    createdAt: old.createdAt,
  });
  const runner = async (root, action, input) => {
    calls.push({ action, input });
    if (action === 'Discover') return release;
    if (action === 'Build') return artifacts(input.outputRoot, input.markerId);
    if (action === 'StageUpdate')
      return {
        contentVersion: '2',
        patch: {
          '@odata.type': '#microsoft.graph.win32LobApp',
          committedContentVersion: '2',
          installCommandLine: build.installCommand,
          uninstallCommandLine: build.uninstallCommand,
          detectionRules: fixturePublicationScripts(build).rules.detectionRules,
          ...((input.updatesOnly ?? publication.updatesOnly)
            ? { requirementRules: [fixtureUpdateRequirement(readFileSync(build.requirementPath))] }
            : {}),
          largeIcon: { type: 'image/png', value: 'new' },
        },
      };
    throw Error('Unexpected fixture operation: ' + action);
  };
  // The action-dispatch fixture implements Discover, Build, Publish and StageUpdate.
  const worker = new Worker(
    store,
    graph,
    resolve('.'),
    data,
    /** @type {typeof import('../server/bridge.js').bridge} */ (runner),
    { now },
  );
  worker.deployment = new Deployment(store, graph);
  // Minimal storage fixture for revision builds.
  worker.storage = /** @type {import('../server/storage.js').Storage} */ ({
    requireAvailable: () => {},
    beforeBuild: async () => {},
  });
  // Disabled publishing fixture; no endpoint readiness checks are exercised.
  worker.readiness = /** @type {import('../server/readiness.js').Readiness} */ ({
    assertPublish: () => ({ enabled: false }),
  });
  const service = new PackageRevisions(store, worker);
  worker.packageRevisions = service;
  const queue = async () => {
    const p = await service.preview(tenant, build.id, publication.id);
    return service.queue(
      tenant,
      build.id,
      { publicationId: publication.id, revision: p.revision, requestId: randomUUID() },
      'fixture',
      'operator',
    );
  };
  return {
    store,
    graph,
    worker,
    service,
    tenant,
    recipe,
    release,
    old,
    build,
    publication,
    app,
    calls,
    queue,
    data,
    runner,
  };
}
