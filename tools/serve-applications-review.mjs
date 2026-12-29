// Disposable Applications review server. Every Intune call is mocked; no scheduler runs.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from '../test/fake-deployment-graph.js';

const graph = new FakeDeploymentGraph(),
  request = graph.request.bind(graph);
const pilot = '11111111-1111-4111-8111-111111111111';
const groups = [
  { id: pilot, displayName: 'Pilot devices', securityEnabled: true },
  {
    id: '22222222-2222-4222-8222-222222222222',
    displayName: 'All Windows devices',
    securityEnabled: true,
  },
];
graph.credentials = (tenant) => ({ directoryId: tenant.directoryId });
graph.groupSnapshot = async () => ({ items: groups, pages: 1 });
graph.request = async (tenant, path, method = 'GET', body, options = {}) => {
  if (/deviceEnrollmentConfigurations|assignmentFilters/.test(path)) return { value: [] };
  if (method === 'DELETE' && /mobileApps\/[a-f0-9-]+$/.test(path)) {
    await options.beforeWrite?.();
    const id = path.split('/').at(-1);
    graph.appsByTenant.delete(tenant.id + ':' + id);
    graph.writes.push({ tenant: tenant.id, id, method });
    return {};
  }
  return request(tenant, path, method, body, options);
};
const c = createApplication({
  dataDir: mkdtempSync(join(tmpdir(), 'applications-review-')),
  password: 'Applications review fixture 2026',
  graph,
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
});
c.store.put('platformSetup', {
  id: 'installation',
  status: 'completed',
  tenantId: 'local',
  revision: 1,
  step: 7,
  completed: [],
  skipped: [],
});
const tenant = c.store.put('tenant', {
  ...c.store.get('tenant', 'local'),
  id: 'review',
  name: 'Northwind IT',
  directoryId: randomUUID(),
  connectionStatus: 'connected',
});
const seeds = c.store.all('recipe', 'local');
const iconPaths = JSON.parse(
  readFileSync(new URL('../catalog/icons.json', import.meta.url), 'utf8'),
);
const apps = /** @type {[string,string,string,string,boolean,boolean][]} */ ([
  ['7-Zip', 'Igor Pavlov', '26.03', '7-Zip', true, true],
  ['Adobe Acrobat Reader DC', 'Adobe', '26.002.21931', 'Adobe-AcrobatReader', true, false],
  ['Brave', 'Brave Software Inc.', '154.1.96.59', 'Brave', true, true],
  ['GitHub Copilot app', 'GitHub', '1.1.26', 'GitHub-Desktop2', true, true],
  ['Google Chrome', 'Google LLC', '140.0.7339.81', 'Google-Chrome', false, false],
  ['Microsoft Teams', 'Microsoft', '1.8.00.202', 'Microsoft-Teams', false, false],
  ['Mozilla Firefox', 'Mozilla', '142.0.1', 'Mozilla-Firefox', false, false],
  ['Visual Studio Code', 'Microsoft', '1.140.0', 'Microsoft-VisualStudioCode', true, true],
]);
for (const [i, [name, publisher, version, iconName, managed, assigned]] of apps.entries()) {
  const id = randomUUID(),
    app = graph.add(tenant.id, id, name);
  Object.assign(app, {
    publisher,
    displayVersion: version,
    isAssigned: assigned,
    committedContentVersion: '1',
    installCommandLine: 'Deploy-Application.exe -DeploymentType Install',
    uninstallCommandLine: 'Deploy-Application.exe -DeploymentType Uninstall',
    rules: [],
    lastModifiedDateTime: new Date().toISOString(),
  });
  if (name === 'Microsoft Teams') app.publishingState = 'processing';
  if (name === 'Mozilla Firefox') delete app.isAssigned;
  if (assigned)
    graph.assignments.set(tenant.id + ':' + id, [
      {
        id: randomUUID(),
        intent: 'required',
        target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: pilot },
        settings: {
          '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
          notifications: 'showAll',
        },
      },
    ]);
  if (!managed) continue;
  const iconPath = iconPaths.find((p) => p === 'companyportal/' + iconName + '.png');
  const recipe = c.store.put('recipe', {
    ...seeds[i % seeds.length],
    id: randomUUID(),
    source: 'manual',
    manualUrl: 'https://example.invalid/review/' + i + '.msi',
    tenantId: tenant.id,
    name,
    publisher,
    profileName: 'Default',
    isDefaultProfile: true,
    installContext: 'system',
    iconUrl: iconPath
      ? 'https://raw.githubusercontent.com/aaronparker/icons/main/' + iconPath
      : seeds[2].iconUrl,
  });
  const build = c.store.put('build', {
    id: randomUUID(),
    tenantId: tenant.id,
    recipeId: recipe.id,
    recipe,
    installationPlan: { context: 'system' },
    release: { version, type: 'msi', architecture: 'x64' },
    packageBytes: (30 + i * 20) * 1048576,
    signature: 'Valid',
    toolkitVersion: '4.1.8',
    createdAt: new Date(Date.now() - i * 3600000).toISOString(),
  });
  c.store.put('publication', {
    id: randomUUID(),
    tenantId: tenant.id,
    recipeId: recipe.id,
    buildId: build.id,
    appId: id,
    version,
    updatesOnly: name === 'GitHub Copilot app',
    configurationStatus: 'completed',
    createdAt: build.createdAt,
  });
  c.store.put('release', {
    id: tenant.id + ':' + recipe.id,
    tenantId: tenant.id,
    recipeId: recipe.id,
    version,
    type: 'msi',
    architecture: 'x64',
    checkedAt: build.createdAt,
  });
  c.store.put('subscription', {
    tenantId: tenant.id,
    recipeId: recipe.id,
    enabled: true,
    autoBuild: false,
    autoPublish: false,
    assignmentMode: 'none',
  });
}
const server = c.app.listen(Number(process.env.FACTORY_UX_PORT) || 0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url:
        'http://127.0.0.1:' + /** @type {import('node:net').AddressInfo} */ (server.address()).port,
      username: 'admin',
      password: 'Applications review fixture 2026',
      pid: process.pid,
    }),
  ),
);
process.on('SIGINT', () =>
  server.close(() => {
    c.store.close();
    process.exit(0);
  }),
);
