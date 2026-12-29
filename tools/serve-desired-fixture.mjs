// Isolated UI fixture. Graph reads and writes are handled in memory; no worker installers run.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desiredFixture } from '../test/desired-configuration-fixture.js';
import { createApplication } from '../server/index.js';
const fixture = desiredFixture();
fixture.app.installExperience.deviceRestartBehavior = 'force';
const context = createApplication({
  store: fixture.store,
  graph: fixture.graph,
  dataDir: mkdtempSync(join(process.cwd(), '.desired-ui-')),
  password: 'Desired fixture password 2026',
  runner: async () => {
    throw Error('Installers are disabled in this fixture');
  },
});
const server = context.app.listen(0, '127.0.0.2', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.2:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Desired fixture password 2026',
      appId: fixture.appId,
      pid: process.pid,
      simulated: true,
    }),
  ),
);
const timer = setInterval(
  () => context.desiredConfiguration.tick().catch((e) => console.error(e.message)),
  100,
).unref();
process.on('SIGINT', () => {
  clearInterval(timer);
  server.close(() => {
    context.store.close();
    process.exit(0);
  });
});
