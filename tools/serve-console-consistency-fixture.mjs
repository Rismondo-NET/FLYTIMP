// Whole-console review: disposable data, fake Graph, no worker or notification delivery.
// Run with node tools/serve-console-consistency-fixture.mjs; accounts are printed on startup.
import { mkdtempSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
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

const dataDir = mkdtempSync(join(tmpdir(), 'factory-consistency-review-'));
const c = createApplication({
  dataDir,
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
  c.store.put('recipe', { ...r, id: randomUUID(), tenantId: 'lab' });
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
    id: randomUUID(),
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
    id: randomUUID(),
    tenantId: 'lab',
    recipeId: recipe.id,
    buildId: build.id,
    appId: `00000000-0000-4000-8000-00000000000${i + 1}`,
    version: build.release.version,
  });
  c.store.put('job', {
    id: randomUUID(),
    tenantId: 'lab',
    kind: 'build',
    status: 'succeeded',
    payload: { recipeId: recipe.id },
    createdAt: build.createdAt,
  });
}
const tenant = c.store.get('tenant', 'lab'),
  recipe = c.store.all('recipe', 'lab')[0],
  groupIds = (await c.worker.groupDirectory.refresh(tenant, { actor: 'fixture' })).groups.map(
    (g) => g.groupId,
  );
const rings = [
  {
    name: 'Pilot devices',
    target: 'groups',
    groupIds: groupIds.slice(0, 1),
    intent: 'required',
    deadlineDays: 0,
    delayHours: 0,
    requireApproval: false,
  },
  {
    name: 'Broad release',
    target: 'allDevices',
    groupIds: [],
    intent: 'required',
    deadlineDays: 0,
    delayHours: 24,
    requireApproval: true,
  },
];
c.store.put('ringTemplate', { id: 'lab', tenantId: 'lab', rings });
c.store.put('rollout', {
  id: randomUUID(),
  tenantId: 'lab',
  recipeId: recipe.id,
  publicationId: c.store.all('publication', 'lab').find((p) => p.recipeId === recipe.id).id,
  appId: '00000000-0000-4000-8000-000000000001',
  version: '26.0.1',
  status: 'paused',
  createdAt: new Date().toISOString(),
  rings: rings.map((ring, index) => ({
    ...ring,
    status: index === 0 ? 'assigned' : 'pending',
    ...(index === 0 ? { assignedAt: new Date().toISOString() } : {}),
  })),
});
graph.add('lab', reportingAppId, 'Reporting fixture application');
await c.deviceReporting.collect(tenant, reportingAppId, 'fixture');
c.store.put('tenant', {
  ...local,
  id: 'secondary-lab',
  name: 'Secondary customer · North Europe review workspace',
  directoryId: '22222222-2222-4222-8222-222222222222',
  connectionStatus: 'connected',
});
c.store.put('user', {
  id: 'viewer',
  name: 'Read-only reviewer',
  role: 'viewer',
  tenantIds: ['lab'],
  passwordHash: passwordHash('Review fixture password 2026'),
});
const server = c.app.listen(Number(process.env.FACTORY_UX_PORT) || 0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Review fixture password 2026',
      viewer: 'viewer',
      dataDir,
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
