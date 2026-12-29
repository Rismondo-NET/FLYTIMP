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
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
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
    displayVersion: version,
    description: `${appName} for Windows`,
    installCommandLine: 'Deploy-Application.exe -DeploymentType Install',
    uninstallCommandLine: 'Deploy-Application.exe -DeploymentType Uninstall',
    installExperience: { runAsAccount: 'system' },
    rules: [],
  });
}
// Representative package rows exist only in this isolated visual fixture.
for (const [i, recipe] of c.store.all('recipe', 'lab').slice(0, 6).entries()) {
  const build = c.store.put('build', {
    id: `ux-build-${i}`,
    tenantId: 'lab',
    recipeId: recipe.id,
    recipe,
    release: { version: `${26 - i}.0.1`, type: 'msi', architecture: 'x64' },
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

// Isolated examples exercise failures, progress and older history without a worker.
const recipe = c.store.all('recipe', 'lab')[0];
for (const [
  i,
  kind,
  status,
  error,
  uploadAttempted,
] of /** @type {[number, string, string, string?, boolean?][]} */ ([
  [
    1,
    'build',
    'failed',
    'Publisher verification failed: the installer signature does not match the configured publisher.',
  ],
  [
    2,
    'publish',
    'interrupted',
    'Connection interrupted while waiting for Intune content confirmation.',
    true,
  ],
  [3, 'assign', 'succeeded'],
  [4, 'build', 'running'],
  [5, 'discover', 'queued'],
  [
    6,
    'publish',
    'failed',
    'Local files were removed. Build this application again before publishing.',
    false,
  ],
]))
  c.store.put('job', {
    id: 'review-job-' + i,
    tenantId: 'lab',
    kind,
    status,
    error,
    uploadAttempted,
    payload: {
      recipeId: recipe.id,
      buildId: 'ux-build-0',
      publicationId: 'ux-publication-0',
      assignment: {
        target: 'groups',
        groupIds: [],
        excludeGroupIds: [],
        intent: 'required',
        deadlineDays: 0,
      },
    },
    createdAt: new Date(Date.now() + i * 1000).toISOString(),
    ...(status !== 'queued' ? { startedAt: new Date().toISOString() } : {}),
    ...(['failed', 'succeeded'].includes(status) ? { finishedAt: new Date().toISOString() } : {}),
  });
for (let i = 0; i < 55; i++)
  c.store.put('job', {
    id: 'older-job-' + i,
    tenantId: 'lab',
    kind: 'discover',
    status: 'succeeded',
    payload: { recipeId: recipe.id },
    result: { version: '140.0.' + i },
    createdAt: new Date(Date.now() - (i + 24) * 3600000).toISOString(),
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
