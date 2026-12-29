// Isolated browser fixture. Synthetic customers, in-memory Graph, no background worker.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from '../test/fake-deployment-graph.js';
const dataDir = mkdtempSync(join(tmpdir(), 'flytimp-dependencies-ui-')),
  graph = new FakeDeploymentGraph();
const c = createApplication({ dataDir, graph, password: 'Dependencies browser fixture' });
c.store.put('platformSetup', { ...c.store.get('platformSetup', 'installation'), status: 'paused' });
const tenant = c.store.put('tenant', {
    ...c.store.get('tenant', 'local'),
    id: 'dependency-lab',
    name: 'Dependency test customer',
    directoryId: randomUUID(),
  }),
  recipe = c.store.put('recipe', {
    ...c.store.all('recipe', 'local')[0],
    id: 'dependency-app',
    tenantId: tenant.id,
    name: 'Application with prerequisites',
  });
const runtime = graph.add(tenant.id, undefined, 'Example runtime'),
  update = graph.add(tenant.id, undefined, 'Example runtime update only'),
  other = graph.add(tenant.id, undefined, 'Another prerequisite');
c.store.put('publication', {
  tenantId: tenant.id,
  recipeId: 'runtime',
  appId: update.id,
  updatesOnly: true,
});
await c.profileDependencies.save(
  tenant,
  recipe.id,
  await c.profileDependencies.prepare(tenant, recipe.id, {
    expectedDirectoryId: tenant.directoryId,
    revision: 0,
    enabled: true,
    dependencies: [{ appId: runtime.id, mode: 'autoInstall' }],
  }),
  'fixture',
);
const server = c.app.listen(0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Dependencies browser fixture',
      tenantId: tenant.id,
      recipeId: recipe.id,
      runtimeId: runtime.id,
      updateId: update.id,
      otherId: other.id,
    }),
  ),
);
process.on('SIGINT', () =>
  server.close(() => {
    c.store.close();
    process.exit(0);
  }),
);
