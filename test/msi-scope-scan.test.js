import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { defaults, recipeSchema } from '../server/domain.js';
import { msiScopeScan, savePolicy } from '../server/installation-context.js';
import { reconstructMsiArguments, msiPropertyAssignments } from '../server/msi-arguments.js';
import { profileFixture } from './profile-fixture.js';

const hash = 'A'.repeat(64),
  release = {
    version: '1.0',
    type: 'msi',
    architecture: 'x64',
    sha256: hash,
    uri: 'https://example.test/app.msi',
  };
const inspected = { InspectedProperties: ['ALLUSERS', 'MSIINSTALLPERUSER'] };
const sharedCases = JSON.parse(
  readFileSync(new URL('./msi-scope-cases.json', import.meta.url), 'utf8'),
);
function fixture(t, changes = {}, msi = { ...inspected, ALLUSERS: '2', MSIINSTALLPERUSER: '1' }) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'scan', directoryId: randomUUID(), settings: defaults });
  savePolicy(
    store,
    {
      id: 'platform',
      schemaVersion: 1,
      revision: 0,
      userInstallationsEnabled: true,
      enabledCustomers: [{ tenantId: tenant.id, directoryId: tenant.directoryId }],
      localPackagingEnabled: false,
    },
    'admin',
  );
  const recipe = store.put('recipe', {
    ...recipeSchema.parse({
      name: 'Scope fixture',
      publisher: 'Fixture',
      source: 'manual',
      manualType: 'msi',
      manualUrl: release.uri,
      manualVersion: release.version,
      manualSha256: hash,
      architecture: 'x64',
      allowedHosts: ['example.test'],
      requireSignature: false,
      signerPattern: '*',
      iconSource: 'installer',
      ...changes,
    }),
    id: 'recipe',
    tenantId: tenant.id,
  });
  const current = store.put('release', {
    ...release,
    id: `${tenant.id}:${recipe.id}`,
    tenantId: tenant.id,
    recipeId: recipe.id,
  });
  const build = store.put('build', {
    id: 'build',
    tenantId: tenant.id,
    recipeId: recipe.id,
    recipe,
    release,
    msi,
    createdAt: '2026-01-01T00:00:00Z',
  });
  return {
    store,
    tenant,
    recipe,
    release: current,
    build,
    scan: () => msiScopeScan(store, tenant.id)[0],
  };
}
test('Node MSI scan consumes the same scope cases as the PowerShell resolver', (t) => {
  for (const c of sharedCases) {
    const versionId = randomUUID(),
      changes = {
        ...(c.customScript ? { installScript: 'Write-Output "custom"' } : {}),
        ...(c.transforms
          ? { source: 'custom', customSourceId: randomUUID(), customSourceVersionId: versionId }
          : {}),
      },
      f = fixture(t, changes, c.msi);
    if (c.transforms)
      f.store.put('customSourceVersion', {
        id: versionId,
        tenantId: f.tenant.id,
        transforms: ['setup.mst'],
      });
    f.store.put('build', { ...f.build, msiArguments: c.arguments });
    const row = f.scan();
    assert.equal(row.status, c.status, c.name);
    if (c.reason) assert.equal(row.reason, c.reason, c.name);
  }
});

test('ImageGlass-shaped ALLUSERS=2 keeps the authored per-user setting and reports a system mismatch', (t) => {
  const f = fixture(t, { installArgs: 'ALLUSERS=2' }),
    before = f.store.revision,
    row = f.scan();
  assert.equal(row.status, 'user');
  assert.equal(row.mismatch, true);
  assert.equal(row.installContext, 'system');
  assert.equal(row.buildId, f.build.id);
  assert.deepEqual(row.authored.MSIINSTALLPERUSER, { value: '1', provenance: 'recorded' });
  assert.deepEqual(row.resolved.ALLUSERS, { value: '2', provenance: 'command-line' });
  assert.deepEqual(row.effectiveArguments, { value: 'ALLUSERS=2', source: 'reconstructed' });
  assert.equal(f.store.revision, before);
  assert.equal(f.store.all('job').length, 0);
});

for (const [args, status] of [
  ['ALLUSERS=2 MSIINSTALLPERUSER=""', 'machine'],
  ['', 'machine'],
  ['ALLUSERS=""', 'user'],
  ['ALLUSERS=3', 'unresolved'],
  ['ALLUSERS=2 MSIINSTALLPERUSER=3', 'unresolved'],
])
  test(`MSI scan resolves ${args || 'the default'} as ${status}`, (t) => {
    const f = fixture(t, { installArgs: args }),
      row = f.scan();
    assert.equal(row.status, status);
    assert.equal(row.mismatch, status === 'user');
    if (!args) assert.equal(row.effectiveArguments.value, 'ALLUSERS=1');
    if (args.includes('MSIINSTALLPERUSER=""'))
      assert.equal(row.resolved.MSIINSTALLPERUSER.value, '');
    if (status === 'unresolved') assert.equal(row.reason, 'requires validation');
  });

test('uncollected historical MSI properties are needed only when command-line arguments do not resolve scope', (t) => {
  const f = fixture(t, {}, {}),
    row = f.scan();
  assert.equal(row.status, 'machine');
  assert.equal(row.authored.ALLUSERS.provenance, 'not-collected');
  assert.equal(row.effectiveArguments.value, 'ALLUSERS=1');
  assert.deepEqual(row.resolved.ALLUSERS, { value: '1', provenance: 'command-line' });
  f.store.put('recipe', { ...f.recipe, installArgs: 'ALLUSERS=2' });
  assert.equal(f.scan().status, 'unresolved');
  assert.equal(f.scan().reason, 'not collected');
  f.store.put('build', { ...f.build, msi: { ALLUSERS: '2' } });
  f.store.put('recipe', { ...f.recipe, installArgs: 'ALLUSERS=2' });
  assert.equal(f.scan().reason, 'not collected');
  f.store.put('recipe', { ...f.recipe, installArgs: 'ALLUSERS=1' });
  assert.equal(
    f.scan().status,
    'machine',
    'an unneeded historical per-user property does not block resolution',
  );
});

test('a current payload without a build resolves from arguments and reports missing inspection only when needed', (t) => {
  const f = fixture(t);
  f.store.remove('build', f.build.id);
  const before = f.store.revision,
    row = f.scan();
  assert.equal(row.status, 'machine');
  assert.equal(row.buildId, null);
  assert.equal(row.authored.ALLUSERS.provenance, 'no-inspection');
  assert.deepEqual(row.resolved.ALLUSERS, { value: '1', provenance: 'command-line' });
  assert.equal(f.store.revision, before);
  f.store.put('recipe', { ...f.recipe, installArgs: 'ALLUSERS=2' });
  assert.equal(f.scan().status, 'unresolved');
  assert.equal(f.scan().reason, 'no inspection for the current payload');
  for (const [installArgs, status] of [
    ['ALLUSERS=2 MSIINSTALLPERUSER=""', 'machine'],
    ['ALLUSERS=2 MSIINSTALLPERUSER=1', 'user'],
    ['ALLUSERS=""', 'user'],
  ]) {
    f.store.put('recipe', { ...f.recipe, installArgs });
    assert.equal(f.scan().status, status);
    assert.equal(f.scan().mismatch, status === 'user');
  }
  f.store.put('recipe', { ...f.recipe, installScript: 'Write-Output "custom installer"' });
  assert.equal(f.scan().reason, 'requires validation');
  f.store.put('recipe', { ...f.recipe, installArgs: 'ALLUSERS=2 TRANSFORMS=settings.mst' });
  assert.equal(f.scan().reason, 'requires validation');
});

test('a missing source hash explains why required inspection cannot be matched', (t) => {
  const f = fixture(t, { installArgs: 'ALLUSERS=2' });
  for (const sha256 of [undefined, null, '']) {
    f.store.put('release', { ...f.release, sha256 });
    const row = f.scan();
    assert.equal(row.status, 'unresolved');
    assert.equal(row.buildId, null);
    assert.equal(row.reason, 'source provides no payload hash; inspection cannot be matched');
  }
  f.store.put('recipe', { ...f.recipe, installArgs: '' });
  assert.equal(
    f.scan().status,
    'machine',
    'the default command line needs no inspection even without a payload hash',
  );
});

test('inspected absent properties are known and resolve with both default and recorded arguments', (t) => {
  const f = fixture(t, {}, inspected);
  let row = f.scan();
  assert.equal(row.status, 'machine');
  assert.deepEqual(row.authored.ALLUSERS, { value: null, provenance: 'confirmed-absent' });
  f.store.put('build', { ...f.build, msiArguments: '' });
  row = f.scan();
  assert.equal(row.status, 'user');
  assert.equal(row.effectiveArguments.source, 'recorded');
  assert.equal(row.resolved.ALLUSERS.provenance, 'confirmed-absent');
  f.store.put('build', { ...f.build, msiArguments: 'ALLUSERS=2' });
  assert.equal(f.scan().status, 'machine');
});

test('scan uses the newest build for the current version, hash and archive installer only', (t) => {
  const f = fixture(t, { installArgs: 'ALLUSERS=2' });
  f.store.put('build', {
    ...f.build,
    id: 'newest',
    createdAt: '2026-02-01T00:00:00Z',
    msi: { ...inspected, ALLUSERS: '2', MSIINSTALLPERUSER: '' },
  });
  assert.equal(f.scan().status, 'machine');
  assert.equal(f.scan().buildId, 'newest');
  f.store.put('build', {
    ...f.build,
    id: 'wrong-newer',
    createdAt: '2026-03-01T00:00:00Z',
    release: { ...release, sha256: 'B'.repeat(64) },
  });
  assert.equal(f.scan().buildId, 'newest');
  for (const change of [{ version: '2.0' }, { sha256: 'C'.repeat(64) }]) {
    f.store.put('release', { ...f.release, ...change });
    const row = f.scan();
    assert.equal(row.status, 'unresolved');
    assert.equal(row.reason, 'no inspection for the current payload');
    assert.equal(row.buildId, null);
  }
  f.store.put('release', { ...f.release, sha256: hash.toLowerCase() });
  assert.equal(f.scan().buildId, 'newest');
  f.store.put('recipe', { ...f.recipe, archiveInstaller: 'inner/setup.msi' });
  assert.equal(f.scan().reason, 'no inspection for the current payload');
});

test('recorded arguments are used only while all MSI argument inputs are unchanged', (t) => {
  const f = fixture(t, { installArgs: 'ALLUSERS=2' });
  f.store.put('build', { ...f.build, msiArguments: 'ALLUSERS=2 MSIINSTALLPERUSER=""' });
  assert.equal(f.scan().status, 'machine');
  assert.equal(f.scan().effectiveArguments.source, 'recorded');
  f.store.put('recipe', { ...f.recipe, name: 'Renamed only' });
  assert.equal(f.scan().effectiveArguments.source, 'recorded');
  for (const change of [
    { installArgs: 'ALLUSERS=1' },
    { suppressDesktopShortcut: true, desktopShortcutMSIArgs: 'MSIINSTALLPERUSER=""' },
    {
      updaterControl: 'disable',
      updaterActions: [
        { type: 'installArgument', value: 'MSIINSTALLPERUSER=""', installerTypes: ['msi'] },
      ],
    },
  ]) {
    f.store.put('recipe', { ...f.recipe, ...change });
    const row = f.scan();
    assert.equal(row.effectiveArguments.source, 'reconstructed');
    assert.equal(
      row.effectiveArguments.value,
      reconstructMsiArguments({ ...f.recipe, ...change }, release),
    );
  }
});

test('transforms require validation unless the command line explicitly sets ALLUSERS=1', (t) => {
  const f = fixture(t, { installArgs: 'ALLUSERS=2 TRANSFORMS="settings.mst"' });
  assert.equal(f.scan().reason, 'requires validation');
  f.store.put('recipe', { ...f.recipe, installArgs: 'TRANSFORMS=settings.mst' });
  assert.equal(f.scan().status, 'machine', 'the generator adds ALLUSERS=1 to the command line');
  const custom = f.store.put('recipe', {
    ...f.recipe,
    source: 'custom',
    customSourceVersionId: 'version',
    installArgs: 'ALLUSERS=2',
  });
  f.store.put('customSourceVersion', {
    id: 'version',
    tenantId: f.tenant.id,
    transforms: ['media/settings.mst'],
  });
  f.store.put('build', { ...f.build, recipe: custom });
  assert.equal(f.scan().reason, 'requires validation');
  f.store.put('recipe', { ...custom, installArgs: 'ALLUSERS=1' });
  assert.equal(f.scan().status, 'machine');
});

test('EXE is not evaluated, patch and MSIX are skipped, and MSI inside an archive needs matching authored evidence', (t) => {
  const f = fixture(t, { installArgs: 'ALLUSERS=2' });
  f.store.put('release', { ...f.release, type: 'exe' });
  assert.equal(f.scan().status, 'not-evaluated');
  for (const type of ['msp', 'msix', 'appx']) {
    f.store.put('release', { ...f.release, type });
    assert.deepEqual(msiScopeScan(f.store, f.tenant.id), []);
  }
  f.store.put('release', { ...f.release, type: 'zip' });
  const recipe = f.store.put('recipe', { ...f.recipe, archiveInstaller: 'media/setup.msi' });
  assert.equal(f.scan().reason, 'no inspection for the current payload');
  f.store.put('build', { ...f.build, recipe, release: { ...release, type: 'zip' } });
  assert.equal(f.scan().status, 'user');
});

test('a user-context recipe can be scanned with the platform switch off and its machine mismatch remains report-only', async (t) => {
  const f = fixture(t, { installContext: 'user', installArgs: 'ALLUSERS=1' });
  savePolicy(
    f.store,
    {
      id: 'platform',
      schemaVersion: 1,
      revision: 1,
      userInstallationsEnabled: false,
      enabledCustomers: [],
      localPackagingEnabled: false,
    },
    'admin',
  );
  assert.equal(f.scan().status, 'machine');
  assert.equal(f.scan().mismatch, true);
  const system = fixture(t, { installArgs: 'ALLUSERS=2' }),
    worker = new Worker(system.store, {}, '.', '.');
  assert.equal(system.scan().mismatch, true);
  assert.equal(
    worker.enqueue(
      'build',
      system.tenant.id,
      { recipeId: system.recipe.id, recipe: system.recipe, release, settings: defaults },
      'operator',
      { runtime: {}, sources: [] },
    ).status,
    'queued',
  );
});

test('MSI assignment parsing preserves empty values, repeated overrides and quoted unrelated values', () => {
  assert.deepEqual(
    msiPropertyAssignments('ALLUSERS=1 ALLUSERS=2 MSIINSTALLPERUSER="" OTHER="x ALLUSERS=3"'),
    { ALLUSERS: '2', MSIINSTALLPERUSER: '', OTHER: 'x ALLUSERS=3' },
  );
  assert.throws(() => msiPropertyAssignments('ALLUSERS="2'), /Unterminated/);
});

test('MSI parsing preserves distinct public and private property names', () => {
  assert.deepEqual(
    msiPropertyAssignments(
      'ALLUSERS=1 allusers="" AllUsers=2 MSIINSTALLPERUSER=1 msiinstallperuser="" TRANSFORMS=public.mst transforms=private.mst',
    ),
    {
      ALLUSERS: '1',
      allusers: '',
      AllUsers: '2',
      MSIINSTALLPERUSER: '1',
      msiinstallperuser: '',
      TRANSFORMS: 'public.mst',
      transforms: 'private.mst',
    },
  );
  assert.equal(
    reconstructMsiArguments({ installContext: 'user', installArgs: 'allusers=""' }, release, {
      ALLUSERS: '2',
    }),
    'allusers="" ALLUSERS=2 MSIINSTALLPERUSER=1',
  );
});

test('SYSTEM MSI defaults use exact parsed assignments outside quoted property values', (t) => {
  for (const installArgs of [
    'NOTE="run ALLUSERS=2"',
    'NOTE="run AllUsers=2"',
    'NOTE="say ""ALLUSERS=2"" now"',
    'allusers=""',
  ]) {
    const expected = 'ALLUSERS=1 ' + installArgs;
    assert.equal(reconstructMsiArguments({ installArgs }, release), expected);
    const f = fixture(t, { installArgs });
    assert.equal(f.scan().status, 'machine');
    assert.equal(f.scan().effectiveArguments.value, expected);
    assert.equal(f.scan().resolved.ALLUSERS.provenance, 'command-line');
  }
  for (const installArgs of [
    'ALLUSERS=""',
    'ALLUSERS=2 MSIINSTALLPERUSER=""',
    'ALLUSERS=1 NOTE="run ALLUSERS=2"',
  ])
    assert.equal(reconstructMsiArguments({ installArgs }, release), installArgs);
});

test('scan attaches static MSI evidence only to the matching payload and argument inputs', (t) => {
  const f = fixture(t),
    before = f.store.revision;
  assert.equal(f.scan().static, undefined);
  assert.equal(f.scan().peManifest, undefined);
  assert.equal(f.store.revision, before);
  const evidence = [
    {
      kind: 'msiStaticChecks',
      perUser: {
        eligible: 'blocked',
        blockers: [{ rule: 'service', count: 2, sample: ['First', 'Second'] }],
      },
      properties: [
        { name: 'UNUSED', kind: 'unrecognized', private: false, evidence: [] },
        { name: 'ADDLOCAL', kind: 'engine', private: false, evidence: [] },
      ],
      scanTruncated: false,
    },
  ];
  f.store.put('build', { ...f.build, installationPlan: { evidence } });
  assert.deepEqual(f.scan().static, {
    perUser: 'blocked',
    blockers: evidence[0].perUser.blockers,
    unrecognizedProperties: ['UNUSED'],
  });
  f.store.put('build', {
    ...f.build,
    installationPlan: { evidence: [{ ...evidence[0], scanTruncated: true }] },
  });
  assert.deepEqual(f.scan().static.unrecognizedProperties, []);
  for (const perUser of ['plausible', 'unknown']) {
    f.store.put('build', {
      ...f.build,
      installationPlan: {
        evidence: [{ kind: 'msiStaticChecks', perUser: { eligible: perUser, blockers: [] } }],
      },
    });
    assert.deepEqual(f.scan().static, { perUser, blockers: [], unrecognizedProperties: [] });
  }
  f.store.put('recipe', { ...f.recipe, installArgs: 'UNUSED=2' });
  assert.equal(f.scan().static, undefined);
  f.store.put('recipe', f.recipe);
  f.store.put('release', { ...f.release, sha256: 'B'.repeat(64) });
  assert.equal(f.scan().static, undefined);
});

test('scan attaches EXE manifests to matching EXEs and archive entries without evaluating scope', (t) => {
  const f = fixture(t),
    peManifest = { level: 'requireAdministrator', uiAccess: false, source: 'manifest' };
  f.store.put('release', { ...f.release, type: 'exe' });
  f.store.put('build', { ...f.build, release: { ...release, type: 'exe' } });
  assert.equal(f.scan().buildId, null);
  assert.equal(f.scan().peManifest, undefined);
  const recorded = {
    ...f.build,
    release: { ...release, type: 'exe' },
    installationPlan: { evidence: [{ kind: 'peManifest', ...peManifest }] },
  };
  f.store.put('build', recorded);
  assert.deepEqual(f.scan().peManifest, peManifest);
  assert.equal(f.scan().status, 'not-evaluated');
  assert.equal(f.scan().buildId, f.build.id);
  f.store.put('release', { ...f.release, type: 'zip' });
  const recipe = f.store.put('recipe', { ...f.recipe, archiveInstaller: 'inner/setup.exe' });
  f.store.put('build', { ...recorded, recipe, release: { ...release, type: 'zip' } });
  assert.deepEqual(f.scan().peManifest, peManifest);
  f.store.put('recipe', { ...recipe, archiveInstaller: 'other/setup.exe' });
  assert.equal(f.scan().peManifest, undefined);
  f.store.put('recipe', recipe);
  f.store.put('release', { ...f.release, type: 'zip', sha256: 'B'.repeat(64) });
  assert.equal(f.scan().peManifest, undefined);
});

test('scan reuses in-memory transform scope only with matching recorded arguments', (t) => {
  const f = fixture(t, { installArgs: 'ALLUSERS=2 TRANSFORMS=user.mst' }),
    args = f.recipe.installArgs,
    resolved = {
      ALLUSERS: { value: '2', provenance: 'command-line' },
      MSIINSTALLPERUSER: { value: '1', provenance: 'transform-applied' },
    };
  f.store.put('build', {
    ...f.build,
    msiArguments: args,
    installationPlan: {
      evidence: [{ kind: 'msiInspection', effectiveArguments: args, resolved, scope: 'user' }],
    },
  });
  assert.equal(f.scan().status, 'user');
  assert.equal(f.scan().resolved.MSIINSTALLPERUSER.provenance, 'transform-applied');
  assert.equal(f.scan().mismatch, true);
  f.store.put('recipe', { ...f.recipe, installArgs: 'ALLUSERS=2 TRANSFORMS=other.mst' });
  assert.equal(f.scan().status, 'unresolved');
  f.store.put('recipe', f.recipe);
  f.store.put('build', {
    ...f.build,
    msiArguments: args,
    installationPlan: {
      evidence: [
        {
          kind: 'msiInspection',
          effectiveArguments: 'Different arguments',
          resolved,
          scope: 'user',
        },
      ],
    },
  });
  assert.equal(f.scan().status, 'unresolved');
});

test('MSI scan API is read-only for operators and scoped against other customers and viewers', async (t) => {
  const f = await profileFixture();
  t.after(f.close);
  const recipe = f.store.all('recipe', 'local')[0];
  f.store.put('release', {
    ...release,
    id: `local:${recipe.id}`,
    tenantId: 'local',
    recipeId: recipe.id,
  });
  f.store.put('build', { tenantId: 'local', recipeId: recipe.id, recipe, release, msi: inspected });
  f.store.put('tenant', { id: 'other', name: 'Other' });
  for (const role of ['operator', 'viewer'])
    assert.equal(
      (
        await f.api('/users', 'POST', {
          username: `scan-${role}`,
          name: role,
          role,
          tenantIds: ['local'],
          password: 'MSI scope fixture password 2026',
        })
      ).status,
      200,
    );
  await f.login('scan-operator', 'MSI scope fixture password 2026');
  const before = f.store.revision,
    events = f.store.events('local');
  const report = await f.api('/tenants/local/installation-context/msi-scan');
  assert.equal(report.status, 200);
  assert.equal(report.data.find((r) => r.recipeId === recipe.id).status, 'machine');
  assert.equal(f.store.revision, before);
  assert.deepEqual(f.store.events('local'), events);
  assert.equal(f.store.all('job').length, 0);
  assert.equal((await f.api('/tenants/other/installation-context/msi-scan')).status, 404);
  await f.login('scan-viewer', 'MSI scope fixture password 2026');
  assert.equal((await f.api('/tenants/local/installation-context/msi-scan')).status, 403);
  assert.equal((await f.api('/tenants/other/installation-context/msi-scan')).status, 404);
});
