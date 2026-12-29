// Local review fixture: isolated data, mocked Intune, no worker scheduler.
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
graph.add('lab', reportingAppId, 'Reporting test app');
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
await c.deviceReporting.collect(c.store.get('tenant', 'lab'), reportingAppId, 'fixture');
const server = c.app.listen(0, '127.0.0.15', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.15:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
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
