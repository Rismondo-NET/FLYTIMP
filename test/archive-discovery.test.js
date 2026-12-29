import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Catalogue, normalizeWinget } from '../server/catalogue.js';
import { tempDir } from './temp.js';

const id = 'Fixture.Archive';
const manifest = (extra = {}) => ({
  PackageIdentifier: id,
  PackageVersion: '1.2.3',
  InstallerType: 'zip',
  NestedInstallerType: 'msi',
  NestedInstallerFiles: [{ RelativeFilePath: 'bin/setup.msi' }],
  Scope: 'machine',
  Installers: [
    {
      Architecture: 'x64',
      InstallerUrl: 'https://example.test/app.zip',
      InstallerSha256: 'A'.repeat(64),
    },
  ],
  ...extra,
});
const recipe = { source: 'winget', wingetId: id, architecture: 'x64', filters: {} };
function fixture(data, runner) {
  const c = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('archive-discovery-'), () => Date.UTC(2026, 10, 1), id, 'Archive fixture'),
    runner,
  );
  c.yaml = async () => data;
  return c;
}

for (const [nested, path, args] of [
  ['msi', 'bin/setup.msi', ''],
  ['nullsoft', 'media/setup.exe', '/S'],
]) {
  test(`WinGet ZIP inherits ${nested}, prefills its path and discovers without manual edits`, async () => {
    const c = fixture(
      manifest({ NestedInstallerType: nested, NestedInstallerFiles: [{ RelativeFilePath: path }] }),
    );
    const result = await c.variants('winget', id);
    const v = result.variants[0];
    assert.equal(v.supported, true);
    assert.equal(v.installerType, nested);
    assert.equal(v.installArgs, args);
    assert.equal(result.draft.archiveInstaller, path);
    // A profile created from the draft carries the path its builds extract.
    const created = { ...recipe, archiveInstaller: result.draft.archiveInstaller };
    assert.equal((await c.discover(created)).archiveInstaller, path);
    await assert.rejects(c.discover(recipe), { code: 'NO_COMPATIBLE_VARIANT' });
  });
}

test('a declared archive never displaces the direct installer of an existing profile', async () => {
  const data = manifest({
    NestedInstallerType: undefined,
    NestedInstallerFiles: undefined,
    InstallerType: undefined,
  });
  data.Installers = [
    {
      Architecture: 'x64',
      InstallerType: 'zip',
      NestedInstallerType: 'wix',
      NestedInstallerFiles: [{ RelativeFilePath: 'bin/setup.msi' }],
      InstallerUrl: 'https://example.test/app.zip',
      InstallerSha256: 'A'.repeat(64),
    },
    {
      Architecture: 'x64',
      InstallerType: 'wix',
      InstallerUrl: 'https://example.test/app.msi',
      InstallerSha256: 'B'.repeat(64),
    },
  ];
  const c = fixture(data);
  const result = await c.variants('winget', id);
  assert.equal(result.variants.find((v) => v.type === 'zip').supported, true);
  assert.equal(result.draft.archiveInstaller, undefined, 'the draft prefers the direct MSI');
  const existing = { ...recipe, filters: { installerType: 'wix', scope: 'machine' } };
  const selected = await c.discover(existing);
  assert.equal(selected.type, 'msi');
  assert.equal(selected.uri, 'https://example.test/app.msi');
});

test('WinGet archive metadata overrides the root and rejects portable, ambiguous and unsafe contents', () => {
  const data = manifest();
  data.Installers[0].NestedInstallerType = 'nullsoft';
  data.Installers[0].NestedInstallerFiles = [{ RelativeFilePath: 'setup.exe' }];
  assert.equal(normalizeWinget(data)[0].installArgs, '/S');
  for (const [change, reason] of [
    [{ NestedInstallerType: 'portable' }, 'Portable archive: no installer to run'],
    [{ NestedInstallerFiles: undefined }, 'Archive does not name exactly one installer'],
    [
      { NestedInstallerFiles: [{ RelativeFilePath: 'a.msi' }, { RelativeFilePath: 'b.msi' }] },
      'Archive does not name exactly one installer',
    ],
    ...['../setup.msi', 'C:\\setup.msi', '/setup.msi', '\\setup.msi', 'setup.exe'].map((path) => [
      { NestedInstallerFiles: [{ RelativeFilePath: path }] },
      'Archive does not name exactly one installer',
    ]),
  ]) {
    const v = normalizeWinget(manifest(change))[0];
    assert.equal(v.supported, false);
    assert.equal(v.unsupportedReason, reason);
  }
});

test('Evergreen ZIP stays visible but disabled until a reviewed override supplies the installer', async () => {
  const release = {
    type: 'zip',
    version: '1.2.3',
    uri: 'https://example.test/app.zip',
    architecture: 'x64',
  };
  const c = fixture({}, async (_root, action) =>
    action === 'Variants' ? { items: [release] } : release,
  );
  const result = await c.variants('evergreen', '7zip');
  assert.equal(result.variants[0].supported, false);
  assert.equal(result.variants[0].reason, 'Archive contents are not described by this source');
  await assert.rejects(
    c.discover({ source: 'evergreen', evergreenName: '7zip', architecture: 'x64' }),
    { code: 'NO_COMPATIBLE_VARIANT' },
  );
  c.overrides['evergreen:7zip'] = { recipe: { archiveInstaller: 'setup.msi' } };
  c.cache.clear();
  const reviewed = await c.variants('evergreen', '7zip');
  assert.equal(reviewed.variants[0].supported, true);
  assert.equal(reviewed.draft.archiveInstaller, 'setup.msi');
  assert.equal(
    (await c.discover({ source: 'evergreen', evergreenName: '7zip', architecture: 'x64' }))
      .archiveInstaller,
    'setup.msi',
  );
});

test('existing profiles with a reviewed archiveInstaller retain discovery', async () => {
  const c = fixture(manifest({ NestedInstallerType: undefined, NestedInstallerFiles: undefined }));
  assert.equal((await c.discover({ ...recipe, archiveInstaller: 'old/setup.msi' })).type, 'zip');
  assert.equal(
    (
      await c.discover({
        ...recipe,
        filters: { installerType: 'zip' },
        archiveInstaller: 'old/setup.msi',
      })
    ).type,
    'zip',
  );
  c.runner = async () => ({ type: 'zip', version: '1.2.3', architecture: 'x64' });
  assert.equal(
    (
      await c.discover({
        source: 'evergreen',
        evergreenName: '7zip',
        archiveInstaller: 'old/setup.msi',
      })
    ).type,
    'zip',
  );
});
