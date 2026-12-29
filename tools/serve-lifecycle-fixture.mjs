// Isolated lifecycle UI fixture. All Graph writes and notification sends use memory.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { defaults, recipeSchema } from '../server/domain.js';
import {
  FakeTransitionGraph,
  seedVersionTransitions,
  transitionIds,
} from '../test/version-transitions-fixture.js';
import { IntuneConfigurationGraph } from '../test/intune-configuration-fixture.js';
import { notificationFixture } from '../test/notifications-fixture.js';
const graph = new IntuneConfigurationGraph(),
  notifications = notificationFixture(),
  request = graph.request.bind(graph);
graph.request = (tenant, path, ...args) =>
  path.includes('/sendMail')
    ? notifications.graph.request(tenant, path, ...args)
    : path.includes('/assignmentFilters')
      ? Promise.resolve(
          path.endsWith('/assignmentFilters')
            ? {
                value: [
                  {
                    id: '20000000-0000-4000-8000-000000000001',
                    displayName: 'Windows pilot devices',
                    platform: 'windows10AndLater',
                    assignmentFilterManagementType: 'devices',
                  },
                ],
              }
            : {
                id: '20000000-0000-4000-8000-000000000001',
                displayName: 'Windows pilot devices',
                platform: 'windows10AndLater',
                assignmentFilterManagementType: 'devices',
              },
        )
      : path.startsWith('/groups')
        ? Promise.resolve({ value: [] })
        : request(tenant, path, ...args);
graph.credentials = () => {
  throw Error('No credentials exist in this fixture');
};
const dataDir = mkdtempSync(join(tmpdir(), 'factory-lifecycle-review-'));
const c = createApplication({
  dataDir,
  graph,
  password: 'Lifecycle fixture password 2026',
  notificationOptions: notifications.options,
  storageOptions: { disk: () => ({ bavail: 100 * 1024 ** 3, bsize: 1 }) },
});
const seeded = seedVersionTransitions(c.store, 'lifecycle-lab'),
  template = c.store.all('recipe', 'local')[0];
c.store.put('tenant', { ...seeded.tenant, settings: defaults });
c.store.put('recipe', {
  ...recipeSchema.parse({ ...template, ...seeded.recipe, publisher: 'Fixture' }),
  id: seeded.recipe.id,
  tenantId: seeded.tenant.id,
});
c.store.put('ringTemplate', {
  id: seeded.tenant.id,
  tenantId: seeded.tenant.id,
  rings: seeded.rings,
});
graph.groups = async (tenant) =>
  c.store.all('group', tenant.id).map((g) => ({
    id: g.groupId,
    displayName: g.displayName,
    securityEnabled: g.securityEnabled,
    groupTypes: g.groupTypes || [],
  }));
graph.groupSnapshot = async (tenant) => ({ items: await graph.groups(tenant), pages: 1 });
const releaseMetadata = {
  architecture: 'x64',
  type: 'msi',
  source: 'fixture',
  uri: 'https://fixture.invalid/installer.msi',
  sha256: createHash('sha256')
    .update('Fixture installer; never download')
    .digest('hex')
    .toUpperCase(),
};
c.store.put('release', {
  ...releaseMetadata,
  id: seeded.tenant.id + ':' + seeded.recipe.id,
  tenantId: seeded.tenant.id,
  recipeId: seeded.recipe.id,
  version: '2.0',
  checkedAt: new Date().toISOString(),
});
const artifact = join(dataDir, 'artifacts', 'retained-fixture');
mkdirSync(artifact, { recursive: true });
writeFileSync(join(artifact, 'fixture.intunewin'), 'Fixture bytes, not an executable package');
c.store.put('build', {
  id: 'retained-fixture',
  tenantId: seeded.tenant.id,
  recipeId: seeded.recipe.id,
  recipe: c.store.get('recipe', seeded.recipe.id),
  release: { ...releaseMetadata, version: '0.5' },
  signature: 'NotApplicable',
  signer: 'Isolated fixture only',
  toolkitVersion: '4.1.8',
  packagePath: join(artifact, 'fixture.intunewin'),
  sourcePath: artifact,
  packageBytes: 40,
  packageSha256: createHash('sha256')
    .update('Fixture bytes, not an executable package')
    .digest('hex')
    .toUpperCase(),
  createdAt: '2025-01-01T00:00:00Z',
});
// Exercise the real upload service: verify declared sizes, byte hashes and immutable version metadata.
// These scripts are stored as custom-source files only; this fixture never runs the build worker or an entry point.
const customSource = c.customSources.save(
  seeded.tenant.id,
  { name: 'Harmless script package fixture', mode: 'script', sharingRights: 'tenant-only' },
  'fixture-seed',
);
const customFiles = {
  'install.ps1':
    "# UI fixture only; no system changes.\r\nWrite-Output 'Fixture install entry point'\r\n",
  'uninstall.ps1':
    "# UI fixture only; no system changes.\r\nWrite-Output 'Fixture uninstall entry point'\r\n",
};
const customUpload = await c.customSources.begin(
  seeded.tenant.id,
  customSource.id,
  {
    version: '1.0',
    entryPoints: { install: 'install.ps1', uninstall: 'uninstall.ps1' },
    files: Object.entries(customFiles).map(([path, text]) => ({
      path,
      size: Buffer.byteLength(text),
      sha256: createHash('sha256').update(text).digest('hex').toUpperCase(),
    })),
  },
  'fixture-seed',
);
for (let index = 0; index < customUpload.files.length; index++)
  await c.customSources.chunk(
    seeded.tenant.id,
    customUpload.id,
    index,
    0,
    Buffer.from(customFiles[customUpload.files[index].path]),
  );
const customVersion = await c.customSources.commit(
  seeded.tenant.id,
  customUpload.id,
  'fixture-seed',
);
const server = c.app.listen(0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Lifecycle fixture password 2026',
      pid: process.pid,
      sourceAppId: transitionIds.source,
      customSourceId: customSource.id,
      customSourceVersionId: customVersion.id,
    }),
  ),
);
// Only advance explicit lifecycle plans and mocked outbox work; never start discovery/builds.
const interval = setInterval(async () => {
  try {
    await c.transitions.tick();
    await c.retentionRecovery.schedule();
    await c.notifications.tick();
  } catch (error) {
    console.error(error.message);
  }
}, 500);
process.on('SIGINT', () => {
  clearInterval(interval);
  server.close(() => {
    c.store.close();
    process.exit(0);
  });
});
