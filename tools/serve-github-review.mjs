// Isolated UX fixture. Every network/packaging operation below is simulated.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { FakeDeploymentGraph } from '../test/fake-deployment-graph.js';
import { githubFixtureData } from '../test/github-releases-fixture.js';
import { fileHash } from '../server/reuse.js';
const dataDir = mkdtempSync(join(tmpdir(), 'delivery-review-')),
  graph = new FakeDeploymentGraph(),
  groupId = randomUUID();
const original = graph.request.bind(graph);
graph.request = async (tenant, path, ...args) =>
  path.includes('/assignmentFilters')
    ? { value: [] }
    : path.includes('/groups')
      ? { value: [{ id: groupId, displayName: 'Pilot users', securityEnabled: true }] }
      : original(tenant, path, ...args);
graph.credentials = () => ({});
const runner = async (root, kind, input) => {
  await new Promise((r) => setTimeout(r, 900));
  if (kind === 'Discover')
    return {
      version: '142.0.1',
      type: 'msi',
      architecture: 'x64',
      uri: 'https://example.com/setup.msi',
    };
  if (kind === 'Build') {
    mkdirSync(input.outputRoot, { recursive: true });
    const result = { updatesSupported: true, signature: 'Valid', packageBytes: 24000000 };
    for (const key of ['package', 'detection', 'requirement', 'icon']) {
      const file = join(input.outputRoot, key + '.fixture');
      writeFileSync(file, key);
      result[key + 'Path'] = file;
      result[key + 'Sha256'] = await fileHash(file);
    }
    return result;
  }
  if (kind === 'Publish') {
    const app = graph.add('lab', randomUUID(), input.build.recipe.name);
    Object.assign(app, {
      displayVersion: input.build.release.version,
      notes: 'FLYTIMP publication=' + input.publicationKey,
      committedContentVersion: '1',
      isAssigned: false,
    });
    return { appId: app.id };
  }
  if (kind === 'ValidateRecipe') return {};
  throw Error('Unexpected fixture operation: ' + kind);
};
const c = createApplication({
  githubOptions: { fetch: githubFixtureData().fetch },
  dataDir,
  password: 'Review fixture password 2026',
  graph,
  runner,
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
});
c.store.put('tenant', {
  ...c.store.get('tenant', 'local'),
  id: 'lab',
  name: 'Isolated customer lab',
  directoryId: randomUUID(),
  connectionStatus: 'connected',
});
for (const r of c.store.all('recipe', 'local'))
  c.store.put('recipe', { ...r, id: randomUUID(), tenantId: 'lab' });
c.catalogue.entries.push(
  ...c.store.all('recipe', 'lab').map((r) => ({
    provider: 'evergreen',
    id: r.evergreenName,
    name: r.name,
    publisher: r.publisher,
    configured: true,
    template: true,
  })),
);
for (let i = 0; i < 42; i++) {
  const r = c.store.all('recipe', 'lab')[i % 3],
    app = graph.add('lab', randomUUID(), r.name + (i > 2 ? ' · ' + (i + 1) : ''));
  Object.assign(app, {
    displayVersion: `${100 + i}.0.1`,
    isAssigned: i % 3 === 0,
    publishingState: i === 7 ? 'processing' : 'published',
    publisher: r.publisher,
  });
  if (i === 4) delete app.isAssigned;
  c.store.put('job', {
    tenantId: 'lab',
    kind: ['discover', 'build', 'publish', 'assign'][i % 4],
    status: i === 0 ? 'failed' : i === 1 ? 'interrupted' : 'succeeded',
    payload: { recipeId: r.id },
    error:
      i === 0
        ? 'The vendor download is temporarily unavailable.'
        : i === 1
          ? 'Service stopped during package creation.'
          : undefined,
    createdAt: new Date(Date.now() - i * 3600000).toISOString(),
    startedAt: new Date(Date.now() - i * 3600000 + 2000).toISOString(),
    finishedAt: new Date(Date.now() - i * 3600000 + 190000).toISOString(),
  });
}
c.catalogue.variants = async (provider, id) => {
  const r = c.store.all('recipe', 'lab').find((r) => r.evergreenName === id);
  if (!r) throw Error('No fixture variant for this app');
  return {
    entry: { name: r.name },
    draft: r,
    architecture: 'x64',
    availableArchitectures: ['x64'],
    description: 'Maintained installation recipe',
    variants: [
      {
        supported: true,
        type: 'msi',
        version: '142.0.1',
        architecture: 'x64',
        uri: 'https://example.com/setup.msi',
        metadata: { Type: 'msi' },
      },
    ],
  };
};
// No real evidence, configuration changes, or Intune calls occur in this fixture.
c.worker.catalogue = null;
c.worker.readiness = null;
c.worker.assignmentControls = null;
c.worker.intuneConfiguration = null;
// UI fixture uses publication and duplicate lookup only.
c.worker.inventory = /** @type {import('../server/inventory.js').Inventory} */ ({
  publication: async (t, b, u) =>
    c.store.all('publication', t.id).find((p) => p.buildId === b.id && p.updatesOnly === u),
  duplicates: async () => [],
});
let busy = false;
const timer = setInterval(async () => {
  if (busy) return;
  busy = true;
  try {
    await c.worker.guidedDeployment.tick();
    const job = c.store.all('job').find((j) => j.status === 'queued');
    if (job) await c.worker.run(job);
    await c.worker.guidedDeployment.tick();
  } finally {
    busy = false;
  }
}, 300);
const server = c.app.listen(0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Review fixture password 2026',
      pid: process.pid,
    }),
  ),
);
process.on('SIGINT', () => {
  clearInterval(timer);
  server.close(() => {
    c.store.close();
    process.exit(0);
  });
});
