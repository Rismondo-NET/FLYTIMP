// UX review fixture: isolated data, mocked Intune, no worker scheduler.
// Run with node tools/serve-ux-fixture.mjs; credentials are printed on startup.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from '../test/fake-deployment-graph.js';
import {
  FakeSoftwareDiscoveryGraph,
  softwareDiscoveryCatalogue,
} from '../test/software-discovery-fixture.js';
import { deviceReportingFixture, reportingAppId } from '../test/device-reporting-fixture.js';
const graph = new FakeDeploymentGraph(),
  software = new FakeSoftwareDiscoveryGraph(),
  report = deviceReportingFixture();
const request = graph.request.bind(graph);
graph.request = (tenant, path, ...args) =>
  path.includes('/detectedApps')
    ? software.request(tenant, path, ...args)
    : path.includes('/reports/exportJobs') ||
        path.endsWith('/' + reportingAppId) ||
        path.endsWith('/' + reportingAppId + '/assignments')
      ? report.graph.request(tenant, path, ...args)
      : request(tenant, path, ...args);
graph.credentials = (t) => ({ directoryId: t.directoryId });

const c = createApplication({
  dataDir: mkdtempSync(join(tmpdir(), 'factory-review-')),
  password: 'Review fixture password 2026',
  graph,
  deviceReportingOptions: report.options,
  storageOptions: { disk: () => ({ bavail: 19 * 1024 ** 3, bsize: 1 }) },
});
c.catalogue.entries.push(...softwareDiscoveryCatalogue.entries);
const local = c.store.get('tenant', 'local');
c.store.put('tenant', {
  ...local,
  id: 'lab',
  name: 'Isolated customer lab',
  directoryId: '11111111-1111-4111-8111-111111111111',
  connectionStatus: 'connected',
});
for (const r of c.store.all('recipe', 'local'))
  c.store.put('recipe', { ...r, id: 'lab-' + r.id, tenantId: 'lab' });
for (const [
  index,
  appName,
  publisher,
  version,
] of /** @type {[number, string, string, string][]} */ ([
  [1, 'Google Chrome', 'Google LLC', '140.0.7339.81'],
  [2, 'Mozilla Firefox', 'Mozilla', '142.0.1'],
  [3, 'Visual Studio Code', 'Microsoft Corporation', '1.104.0'],
])) {
  Object.assign(graph.add('lab', `00000000-0000-4000-8000-00000000000${index}`, appName), {
    publisher,
    isAssigned: index === 1,
    displayVersion: version,
    description: `${appName} for Windows`,
    installCommandLine: 'Deploy-Application.exe -DeploymentType Install',
    uninstallCommandLine: 'Deploy-Application.exe -DeploymentType Uninstall',
    installExperience: { runAsAccount: 'system' },
    rules: [],
  });
}
// Representative package rows exist only in this isolated visual fixture.
for (const [i, recipe] of Array.from(
  { length: 31 },
  (_, i) => c.store.all('recipe', 'lab')[i % 3],
).entries()) {
  const build = c.store.put('build', {
    id: `ux-build-${i}`,
    tenantId: 'lab',
    recipeId: recipe.id,
    recipe,
    release: { version: `${i % 2 ? 10 : 9}.${i}.1`, type: 'msi', architecture: 'x64' },
    packageBytes: (18 + i * 23) * 1048576,
    toolkitVersion: '4.1.8',
    signature: i === 2 ? 'NotSigned' : 'Valid',
    createdAt: new Date(Date.now() - i * 3600000).toISOString(),
  });
  c.store.put('publication', {
    id: `ux-publication-${i}`,
    tenantId: 'lab',
    recipeId: recipe.id,
    buildId: build.id,
    appId: `00000000-0000-4000-8000-00000000000${i + 1}`,
    version: build.release.version,
    updatesOnly: i % 2 === 0,
    createdAt: build.createdAt,
    configurationStatus: i === 5 ? 'failed' : 'completed',
    configurationError: i === 5 ? 'Scope tags need attention' : undefined,
    deletedAt: i === 30 ? build.createdAt : undefined,
  });
  c.store.put('job', {
    id: `ux-job-${i}`,
    tenantId: 'lab',
    kind: 'build',
    status: 'succeeded',
    payload: { recipeId: recipe.id },
    createdAt: build.createdAt,
  });
}
for (let i = 0; i < 14; i++) {
  const seed = c.store.all('recipe', 'lab')[i % 3];
  c.store.put('recipe', {
    ...seed,
    id: 'library-profile-' + i,
    name: seed.name + ' ' + (i + 1),
    isDefaultProfile: false,
    profileName: 'Profile ' + i,
  });
}
for (const [i, r] of c.store.all('recipe', 'lab').entries()) {
  c.store.put('release', {
    id: 'lab:' + r.id,
    tenantId: 'lab',
    recipeId: r.id,
    version: '10.' + i + '.1',
    type: 'msi',
    architecture: 'x64',
    checkedAt: new Date(Date.now() - i * 3600000).toISOString(),
  });
  c.store.put('subscription', {
    tenantId: 'lab',
    recipeId: r.id,
    enabled: i % 2 === 0,
    autoBuild: i % 3 === 0,
    autoPublish: false,
    assignmentMode: 'none',
  });
}
for (let i = 0; i < 70; i++)
  c.catalogue.entries.push({
    provider: 'winget',
    id: 'Sample.App' + i,
    name: 'Sample application ' + i,
    publisher: i % 2 ? 'Example software company' : 'Independent publisher',
    version: '10.' + i,
    configured: false,
    template: false,
  });
const server = c.app.listen(Number(process.env.FACTORY_UX_PORT) || 0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Review fixture password 2026',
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
