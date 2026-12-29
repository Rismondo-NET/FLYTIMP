// Isolated setup and platform-update UI fixture. No real GitHub, install or Intune writes.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from '../test/fake-deployment-graph.js';
const dataDir = mkdtempSync(join(tmpdir(), 'flytimp-platform-ui-'));
const graph = new FakeDeploymentGraph();
graph.accessToken = async (tenant) =>
  'e30.' +
  Buffer.from(
    JSON.stringify({
      roles: ['DeviceManagementApps.ReadWrite.All', 'Group.Read.All'],
      tid: tenant.directoryId,
      appid: tenant.clientId,
    }),
  ).toString('base64url') +
  '.fixture';
const app = createApplication({
  dataDir,
  password: 'FLYTIMP fixture password 2026',
  graph,
  setupOptions: {
    checks: () => [
      { name: 'Fixture toolkit', ready: true },
      { name: 'Fixture storage', ready: true },
    ],
  },
  platformUpdateOptions: {
    supported: true,
    fetcher: async () => ({ ok: false, status: 404 }),
    launch: async () => {
      throw Error('Fixture refuses installation');
    },
  },
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
});
const server = app.app.listen(0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'FLYTIMP fixture password 2026',
    }),
  ),
);
process.on('SIGINT', () =>
  server.close(() => {
    app.store.close();
    process.exit();
  }),
);
