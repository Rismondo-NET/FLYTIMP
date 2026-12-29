// Isolated UI fixture: temporary files, memory-only Intune, no background worker.
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, readdirSync, lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { RetentionRecoveryGraph } from '../test/retention-recovery-fixture.js';
import { defaults } from '../server/domain.js';
const dataDir = mkdtempSync(join(tmpdir(), 'flytimp-retention-review-')),
  graph = new RetentionRecoveryGraph();
const c = createApplication({
  dataDir,
  graph,
  password: 'Retention fixture password 2026',
  maintenanceOptions: { legacyTemp: null },
  storageOptions: { disk: () => ({ bavail: 31 * 1024 ** 3, bsize: 1 }) },
});
c.store.put('platformSetup', { ...c.store.get('platformSetup', 'installation'), status: 'paused' });
const tenant = c.store.put('tenant', {
    id: 'retention-lab',
    name: 'Retention review lab',
    directoryId: '11111111-1111-4111-8111-111111111111',
    settings: defaults,
    connectionStatus: 'connected',
  }),
  template = c.store.all('recipe', 'local')[0];
c.storage.save(
  { ...c.storage.policy(), enabled: true, maxAgeDays: 7, failedDays: 1, minFreeGiB: 16 },
  'fixture',
);
function age(path) {
  if (lstatSync(path).isDirectory()) for (const n of readdirSync(path)) age(join(path, n));
  utimesSync(path, new Date('2020-01-01'), new Date('2020-01-01'));
}
for (const [id, name, own] of [
  ['brave', 'Brave', true],
  ['nextcloud', 'Nextcloud Desktop', true],
  ['firefox', 'Mozilla Firefox', false],
]) {
  const recipe = c.store.put('recipe', {
    ...template,
    id,
    tenantId: tenant.id,
    applicationId: id,
    evergreenName: id,
    name,
    isDefaultProfile: true,
    profileName: 'Default',
  });
  for (const [index, version] of ['1.0', '2.0', '3.0'].entries()) {
    const buildId = id + '-' + index,
      path = join(dataDir, 'artifacts', buildId);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'app.intunewin'), Buffer.alloc(4096));
    age(path);
    const createdAt = `2020-0${index + 1}-01T00:00:00Z`,
      b = c.store.put('build', {
        id: buildId,
        tenantId: tenant.id,
        recipeId: id,
        recipe,
        release: { version, architecture: 'x64', type: 'msi' },
        packagePath: join(path, 'app.intunewin'),
        createdAt,
      });
    const app = graph.add(tenant.id);
    Object.assign(app, {
      displayName: name,
      displayVersion: version,
      publishingState: 'published',
      committedContentVersion: '1',
    });
    c.store.put('publication', {
      tenantId: tenant.id,
      recipeId: id,
      buildId: b.id,
      appId: app.id,
      version,
      createdAt,
    });
  }
  if (own)
    c.retentionRecovery.savePolicy(
      tenant,
      id,
      {
        enabled: true,
        keepVersions: 2,
        minAgeDays: 7,
        localArtifacts: true,
        intuneApps: false,
        protectedVersions: [],
        revision: 0,
      },
      'fixture',
    );
}
for (const [index, name] of [
  'before-1',
  'before-2',
  'before-3',
  'before-4',
  'legacy-backup',
].entries()) {
  const path = join(dataDir, 'backups', name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'factory.sqlite'), 'non-database fixture');
  if (index < 4)
    writeFileSync(
      join(path, 'maintenance-receipt.json'),
      JSON.stringify({
        schema: 1,
        kind: 'backup',
        root: process.cwd(),
        path,
        version: '0.31.5',
        completedAt: `2020-0${index + 1}-01T00:00:00Z`,
        verified: true,
      }),
    );
  age(path);
}
const server = c.app.listen(0, '127.0.0.1', () =>
  console.log(
    JSON.stringify({
      url: `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
      username: 'admin',
      password: 'Retention fixture password 2026',
      tenantId: tenant.id,
      dataDir,
    }),
  ),
);
process.on('SIGINT', () =>
  server.close(() => {
    c.store.close();
    process.exit(0);
  }),
);
