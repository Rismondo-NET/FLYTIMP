// Isolated browser fixture. No scheduler, tenant credentials, installer execution or Graph writes.
import { readinessFixture } from '../test/readiness-fixture.js';
import { buildIdentity } from '../server/readiness.js';
const f = await readinessFixture();
await f.readiness.attach(
  f.build,
  {
    identityDigest: buildIdentity(f.build).digest,
    scenario: 'uninstall',
    result: 'failed',
    level: 'simulated',
    testedAt: new Date().toISOString(),
    environment: 'Isolated browser fixture; mocked process',
    notes: '<script>alert("untrusted log")</script> is displayed as text. No installer ran.',
  },
  'fixture',
);
f.store.put('tenant', {
  id: 'other',
  name: 'Other isolated customer',
  connectionStatus: 'offline',
  directoryId: null,
  authType: 'none',
  settings: f.build.settings,
});
const server = f.app.listen(0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Readiness fixture password 2026',
      dataDir: f.dataDir,
    }),
  ),
);
process.on('SIGINT', () =>
  server.close(() => {
    f.store.close();
    process.exit(0);
  }),
);
