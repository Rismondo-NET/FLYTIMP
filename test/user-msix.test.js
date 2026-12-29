import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Catalogue, normalizeWinget } from '../server/catalogue.js';
import { compatibility } from '../server/installation-context.js';
import { assertRecipePreflight } from '../public/recipe-validation.js';
import { recipeSchema } from '../server/domain.js';
import { tempDir } from './temp.js';
import { powershell } from './installation-generation-fixture.js';
import { generationFixture } from './installation-generation-fixture.js';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';

test(
  'a complete current-user MSIX package uses PSADT user mode and includes its pinned standalone dependency',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const dir = tempDir('user-msix-package-');
    const packageResult = powershell('test/user-msix-package-fixture.ps1', ['-Output', dir]);
    assert.equal(packageResult.status, 0, packageResult.stdout + packageResult.stderr);
    const dependency = await readFile(join(dir, 'dependency.msix'));
    const f = await generationFixture(t);
    const result = await f.build('User MSIX package', {
      type: 'msix',
      installerBytes: await readFile(join(dir, 'main.msix')),
      files: { 'deps/framework.msix': dependency },
      recipe: {
        installContext: 'user',
        requireSignature: true,
        signerPattern: 'CN=Fixture Vendor, O=Fixture Vendor',
        msixDependencies: [
          {
            path: 'deps/framework.msix',
            sha256: createHash('sha256').update(dependency).digest('hex'),
          },
        ],
      },
    });
    assert.equal(result.process.status, 0, result.process.stdout + result.process.stderr);
    const files = await result.files();
    const deployment = files['Invoke-AppDeployToolkit.ps1'].toString('utf8');
    assert.match(deployment, /RequireAdmin = \$false/);
    assert.match(deployment, /Assert-FactoryUserIdentity/);
    assert.match(deployment, /Add-AppxPackage -Path/);
    assert.match(deployment, /-DependencyPath/);
    assert.doesNotMatch(deployment, /ProvisionedPackage|-AllUsers/);
    for (const name of ['Detect.ps1', 'Require-Installed.ps1']) {
      assert.match(files[name].toString('utf8'), /Get-AppxPackage -Name/);
      assert.doesNotMatch(files[name].toString('utf8'), /ProvisionedPackage|-AllUsers/);
    }
    assert.equal(result.config.Toolkit.RegPath, 'HKCU:\\SOFTWARE');
  },
);

test(
  'current-user MSIX generation uses registration, scoped detection/removal, dependencies and identity guards',
  { skip: process.platform !== 'win32' },
  () => {
    const result = powershell('test/user-msix-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('user-msix-'),
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /USER_MSIX_CHECKS_PASSED/);
  },
);

test('MSIX and APPX scope declarations do not restrict either installation context and user catalogue discovery works', async () => {
  for (const type of ['msix', 'appx']) {
    for (const scope of ['unknown', 'machine', 'user']) {
      for (const context of ['system', 'user']) {
        const result = compatibility({ type, scope }, context);
        assert.equal(result.compatible, true);
        assert.match(result.reason, /by format; source scope does not apply/);
      }
    }
    const c = new Catalogue(
      resolve('.'),
      seedWinget(
        tempDir('user-msix-catalogue-'),
        () => Date.UTC(2026, 10, 1),
        'Fixture.Msix',
        'Fixture',
      ),
      async (_r, action) =>
        action === 'Variants'
          ? {
              items: [
                {
                  type,
                  version: '1.2.3',
                  architecture: 'x64',
                  uri: 'https://example.test/app.' + type,
                },
              ],
            }
          : { type, version: '1.2.3', architecture: 'x64' },
    );
    const result = await c.variants('evergreen', 'MicrosoftTeams', 'x64', { context: 'user' });
    assert.equal(result.variants[0].compatible, true);
    assert.equal(result.draft.installContext, 'user');
    assert.equal(
      (
        await c.discover({
          source: 'evergreen',
          evergreenName: 'MicrosoftTeams',
          architecture: 'x64',
          installContext: 'user',
        })
      ).type,
      type,
    );
    c.yaml = async () => ({
      PackageIdentifier: 'Fixture.Msix',
      PackageVersion: '1.2.3',
      Installers: [
        {
          InstallerType: type,
          Scope: 'machine',
          Architecture: 'x64',
          InstallerUrl: 'https://example.test/app.' + type,
          InstallerSha256: 'A'.repeat(64),
        },
      ],
    });
    const winget = await c.variants('winget', 'Fixture.Msix', 'x64', { context: 'user' });
    assert.equal(winget.variants[0].compatible, true);
    assert.equal(
      (
        await c.discover({
          ...winget.draft,
          installContext: 'user',
          filters: { installerType: type, scope: 'machine' },
        })
      ).type,
      type,
    );
    assert.equal(
      normalizeWinget({
        Installers: [
          {
            InstallerType: type,
            Scope: 'user',
            InstallerUrl: 'https://example.test/app.' + type,
            InstallerSha256: 'A'.repeat(64),
          },
        ],
      })[0].supported,
      true,
    );
  }
});

test('user MSIX preflight reports unsigned, Store-license and bundle-only dependencies by code', () => {
  for (const type of ['msix', 'appx']) {
    const recipe = { installContext: 'user', requireSignature: true };
    assert.doesNotThrow(() => assertRecipePreflight(recipe, { type }));
    for (const release of [
      { type, signature: 'NotSigned' },
      { type, requiresStoreLicense: true },
      { type, bundleOnlyDependencies: true },
    ])
      assert.throws(() => assertRecipePreflight(recipe, release), {
        code: 'USER_CONTEXT_UNSUPPORTED_OPTION',
      });
    assert.throws(() => assertRecipePreflight({ ...recipe, requireSignature: false }, { type }), {
      code: 'USER_CONTEXT_UNSUPPORTED_OPTION',
    });
    assert.doesNotThrow(() =>
      assertRecipePreflight({ installContext: 'system' }, { type, requiresStoreLicense: true }),
    );
  }
});

test('dependency declarations reject traversal and unpinned packages without changing absent recipe fields', () => {
  const base = {
    name: 'MSIX fixture',
    publisher: 'Fixture',
    architecture: 'x64',
    allowedHosts: ['example.test'],
    signerPattern: 'CN=Fixture',
    evergreenName: 'Fixture',
    iconSource: 'installer',
  };
  assert.equal(Object.hasOwn(recipeSchema.parse(base), 'msixDependencies'), false);
  for (const dependency of [
    { path: '../framework.appx', sha256: 'A'.repeat(64) },
    { uri: 'http://example.test/framework.appx', sha256: 'A'.repeat(64) },
    { path: 'framework.appx', sha256: '' },
    { path: 'framework.appxbundle', sha256: 'A'.repeat(64) },
  ])
    assert.equal(
      recipeSchema.safeParse({ ...base, msixDependencies: [dependency] }).success,
      false,
    );
  assert.equal(
    recipeSchema.safeParse({
      ...base,
      msixDependencies: [{ path: 'deps/framework.appx', sha256: 'A'.repeat(64) }],
    }).success,
    true,
  );
});
