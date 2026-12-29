// Disposable console fixture with synthetic data, fake Graph and no running worker.
import express from 'express';
import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaults, discoveryKey } from '../server/domain.js';
import { createApplication } from '../server/index.js';
import { fileHash } from '../server/reuse.js';
import { FakeDeploymentGraph } from '../test/fake-deployment-graph.js';

const scratch = mkdtempDisposableSync(join(tmpdir(), 'flytimp-companion-dialog-'));
const password = 'Companion dialog fixture 2026';
const timestamp = '2026-11-27T12:00:00.000Z';
const now = () => Date.parse(timestamp);
const graph = new FakeDeploymentGraph();
const { app: consoleApp, store } = createApplication({
  dataDir: scratch.path,
  now,
  password,
  graph,
  runner: async () => {
    throw Error('Packaging is disabled in this fixture.');
  },
  upstreamOptions: {
    fetch: async () => {
      throw Error('Upstream requests are disabled in this fixture.');
    },
  },
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
  platformUpdateOptions: { supported: false },
});
store.put('platformSetup', { ...store.get('platformSetup', 'installation'), status: 'paused' });
const tenant = store.put('tenant', {
  id: 'companion-dialog-fixture',
  name: 'Example customer',
  directoryId: randomUUID(),
  connectionStatus: 'connected',
  settings: defaults,
});
store.put('installationContextPolicy', {
  id: 'platform',
  schemaVersion: 1,
  revision: 1,
  userInstallationsEnabled: true,
  localPackagingEnabled: true,
  enabledCustomers: [{ tenantId: tenant.id, directoryId: tenant.directoryId }],
});

const groups = [
  'Company Portal pilot',
  'Engineering users',
  'Field support',
  'Head office',
  'Loaner devices',
  'Pilot devices',
  'Remote staff',
  'Shared workstations',
  'Training lab',
].map((displayName) => ({ id: randomUUID(), displayName }));
graph.groupSnapshot = async () => ({ items: groups, pages: 1 });
for (const group of groups)
  store.put('group', {
    ...group,
    id: `${tenant.id}:${group.id}`,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    groupId: group.id,
  });
store.put('groupSync', {
  id: tenant.id,
  tenantId: tenant.id,
  directoryId: tenant.directoryId,
  syncedAt: timestamp,
  complete: true,
  count: groups.length,
  pages: 1,
});

const recipe = store.put('recipe', {
  ...store.all('recipe', 'local')[0],
  id: randomUUID(),
  tenantId: tenant.id,
  name: 'Example application',
  publisher: 'Example software',
  installContext: 'user',
});
const release = store.put('release', {
  id: `${tenant.id}:${recipe.id}`,
  tenantId: tenant.id,
  recipeId: recipe.id,
  version: '1.2.3',
  type: 'msi',
  architecture: 'x64',
  scope: 'user',
  uri: 'https://example.test/installer.msi',
  discoveryKey: discoveryKey(recipe),
});
const artifacts = {};
for (const name of ['package', 'detection', 'requirement', 'icon']) {
  const path = join(scratch.path, `${name}.fixture`);
  writeFileSync(path, name);
  artifacts[`${name}Path`] = path;
  artifacts[`${name}Sha256`] = await fileHash(path);
}
const build = store.put('build', {
  id: randomUUID(),
  tenantId: tenant.id,
  recipeId: recipe.id,
  recipe,
  release,
  settings: defaults,
  createdAt: timestamp,
  packageBytes: 7,
  ...artifacts,
});
const app = graph.add(tenant.id, randomUUID(), recipe.name);
Object.assign(app, {
  displayVersion: release.version,
  isAssigned: true,
  committedContentVersion: '1',
  installExperience: { runAsAccount: 'user' },
});
graph.assignments.set(
  `${tenant.id}:${app.id}`,
  [
    {
      intent: 'available',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: groups[0].id },
    },
    {
      intent: 'available',
      target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: groups[1].id },
    },
    {
      intent: 'available',
      target: {
        '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget',
        groupId: groups.at(-1).id,
      },
    },
  ].map((row) => ({ ...row, id: randomUUID() })),
);
const publication = store.put('publication', {
  id: randomUUID(),
  tenantId: tenant.id,
  recipeId: recipe.id,
  buildId: build.id,
  appId: app.id,
  directoryId: tenant.directoryId,
  version: release.version,
  createdAt: timestamp,
  installContext: 'user',
  updatesOnly: false,
});
store.put('subscription', {
  id: `${tenant.id}:${recipe.id}`,
  tenantId: tenant.id,
  recipeId: recipe.id,
  enabled: true,
  autoBuild: true,
  autoPublish: true,
  assignmentMode: 'inherit',
  inheritanceDirectoryId: tenant.directoryId,
  inheritancePolicyId: randomUUID(),
  inheritanceSources: { install: publication.id },
  retirePreviousAssignments: true,
});

const fixture = express();
fixture.get('/', (_request, response) =>
  response
    .type('html')
    .send(
      readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(
        '<script src="/app.js"',
        '<script src="/companion-dialog-fixture.js" defer></script><script src="/app.js"',
      ),
    ),
);
fixture.get('/companion-dialog-fixture.js', (_request, response) =>
  response.type('js').send(`localStorage.setItem('factory-tenant', ${JSON.stringify(tenant.id)});`),
);
fixture.use(consoleApp);

const port = Number(process.env.COMPANION_DIALOG_FIXTURE_PORT || 4326);
const server = fixture.listen(port, '127.0.0.1', () => {
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  console.log(`http://127.0.0.1:${address.port}/#application/${recipe.id}`);
  console.log(`Sign in as admin with password "${password}".`);
  console.log('On Example application, choose Add update-only companion.');
  console.log(`Fixture PID ${process.pid}`);
});
function close() {
  store.close();
  scratch.remove();
}
server.once('close', close);
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
