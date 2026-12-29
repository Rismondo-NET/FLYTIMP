// Disposable UI fixture. Never connects to a live Intune tenant.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from '../test/fake-deployment-graph.js';
const dataDir = mkdtempSync(join(tmpdir(), 'factory-ui-'));
const graph = new FakeDeploymentGraph();
const { app, store } = createApplication({
  dataDir,
  password: 'Lifecycle preview password 2026',
  graph,
});
const recipe = store.all('recipe', 'local')[0],
  id = randomUUID(),
  dir = join(dataDir, 'artifacts', id);
mkdirSync(dir);
writeFileSync(join(dir, 'demo.intunewin'), 'Disposable preview package');
store.put('build', {
  id,
  tenantId: 'local',
  recipeId: recipe.id,
  recipe,
  release: { version: '140.0', architecture: 'x64', type: 'msi' },
  signature: 'Valid',
  toolkitVersion: '4.1.8',
  packageBytes: 26000000,
  packagePath: join(dir, 'demo.intunewin'),
  createdAt: new Date().toISOString(),
});
const remote = graph.add('local', randomUUID(), recipe.name);
store.put('publication', {
  tenantId: 'local',
  recipeId: recipe.id,
  buildId: id,
  appId: remote.id,
  version: '140.0',
  updatesOnly: false,
});
app.listen(5178, '127.0.0.1', () =>
  console.log('Disposable lifecycle preview: http://127.0.0.1:5178'),
);
