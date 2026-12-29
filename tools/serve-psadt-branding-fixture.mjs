import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desiredFixture } from '../test/desired-configuration-fixture.js';
import { createApplication } from '../server/index.js';
import { defaults } from '../server/domain.js';
const f = desiredFixture();
f.store.put('tenant', {
  id: 'beta',
  name: 'Other customer',
  settings: { ...defaults, companyName: 'Other customer' },
});
const c = createApplication({
  store: f.store,
  graph: f.graph,
  dataDir: mkdtempSync(join(tmpdir(), 'factory-branding-ui-')),
  password: 'Branding fixture password 2026',
  runner: async () => {
    throw Error('Installers disabled in branding UI fixture');
  },
  catalogue: {
    entries: [],
    sources: { winget: { updatedAt: new Date().toISOString() } },
    status: () => ({ counts: {} }),
  },
});
const server = c.app.listen(0, '127.0.0.21', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.21:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Branding fixture password 2026',
      pid: process.pid,
      simulated: true,
    }),
  ),
);
process.on('SIGINT', () =>
  server.close(() => {
    c.store.close();
    process.exit(0);
  }),
);
