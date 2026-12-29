import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { compareVersions } from '../server/domain.js';
import {
  Catalogue,
  historicalInstallArgumentsRelease,
  normalizeWinget,
} from '../server/catalogue.js';
import {
  bindInstallerFields,
  installerFields,
  readUpdateResilienceField,
} from '../public/installer-ui.js';
import {
  publisherTrustPattern,
  parsePublisherMismatch,
  validSignerPattern,
} from '../server/signer-trust.js';
import { generationFixture, powershell } from './installation-generation-fixture.js';
import { tempDir } from './temp.js';

for (const upgrade of ['uninstallPrevious', undefined])
  test(
    `the real build entry binds recovery for ${upgrade || 'an in-place successor'}`,
    {
      skip: process.platform !== 'win32',
    },
    async (t) => {
      const f = await generationFixture(t, { inertTemplate: true });
      const profileId = 'profile-build-fixture';
      const build = await f.build('Profile-bound EXE', {
        type: 'exe',
        recipe: {
          detectionMode: 'automatic',
          detectionScript: undefined,
          uninstallMode: 'automatic',
          upgradeBehaviorOverride: upgrade,
          requirementScript: "Write-Output 'False'",
        },
        payload: (recipe) => ({
          recipe: { ...recipe, id: profileId },
          markerId: '928f65ec-9011-5db8-b0af-b8537fafddbd',
        }),
      });
      assert.equal(build.process.status, 0, build.process.stdout + build.process.stderr);
      const files = await build.files();
      const requirement = files['Require-Installed.ps1'].toString();
      assert.match(requirement, /PreviousRemovalProfileId.*profile-build-fixture/);
      const entry = files['Invoke-AppDeployToolkit.ps1'].toString();
      const configuration = entry.match(
        /FactoryUpdateResilience = [^\r\n]*FromBase64String\('([^']+)'\)/,
      );
      assert.ok(configuration, 'The generated entry lost update recovery configuration');
      assert.equal(JSON.parse(Buffer.from(configuration[1], 'base64')).profileId, profileId);
    },
  );

test('stable releases sort after the same numeric base with a prerelease suffix', () => {
  assert.equal(compareVersions('1.0.0-rc.5', '1.0'), -1);
  assert.equal(compareVersions('v1.0.0-rc.10', '1.0.0-rc.5'), 1);
  assert.equal(compareVersions('1.2.3-20241101', '1.2.3-20241201'), -1);
  assert.equal(compareVersions('2.0-rc.1', '1.9'), 1);
});

test('WinGet MSI media uses only custom properties and exposes denied upgrades as readiness', () => {
  const [variant] = normalizeWinget({
    PackageVersion: '2.0',
    UpgradeBehavior: 'deny',
    InstallerSwitches: { Silent: '/passive', Custom: 'FEATURE=1' },
    Installers: [{ InstallerType: 'msi' }],
  });
  assert.equal(variant.installArgs, 'FEATURE=1');
  assert.match(variant.upgradeBlocker, /uninstall previous/i);
});

test('stored WinGet MSI rebuild retrieves custom switches for the exact stored installer', async () => {
  const recipe = { source: 'winget', wingetId: 'Fixture.Product', installArgsMode: 'source' };
  const uri = 'https://vendor.example/product-2.msi';
  const sha256 = 'a'.repeat(64);
  const release = {
    source: 'winget',
    version: '2.0',
    uri,
    sha256,
    type: 'msi',
    sourceArchitecture: 'x64',
    installArgs: '/passive OLD=1',
  };
  const manifest = {
    PackageIdentifier: recipe.wingetId,
    PackageVersion: '2.0',
    InstallerType: 'msi',
    InstallerSwitches: { SilentWithProgress: '/passive' },
    Installers: [
      { Architecture: 'x64', InstallerUrl: uri, InstallerSha256: 'b'.repeat(64) },
      {
        Architecture: 'x64',
        InstallerUrl: uri,
        InstallerSha256: sha256.toUpperCase(),
        InstallerSwitches: { Custom: 'FEATURE=2' },
      },
    ],
  };
  const workspace = tempDir('flytimp-legacy-msi-');
  {
    const catalogue = new Catalogue(resolve(), workspace, undefined, { now: () => 0 });
    const requests = [];
    catalogue.yaml = async (url) => {
      requests.push(url);
      return manifest;
    };
    const enriched = await catalogue.resolveStoredMsiInstallArguments(recipe, release);
    assert.deepEqual(requests, [
      'https://raw.githubusercontent.com/microsoft/winget-pkgs/master/manifests/f/Fixture/Product/2.0/Fixture.Product.installer.yaml',
    ]);
    assert.deepEqual(enriched, {
      ...release,
      installArgs: 'FEATURE=2',
      msiCustomInstallArgs: 'FEATURE=2',
    });
    assert.equal(await catalogue.resolveStoredMsiInstallArguments(recipe, enriched), enriched);
    assert.deepEqual(
      await catalogue.resolveStoredMsiInstallArguments(
        { ...recipe, installScript: 'Run setup' },
        release,
      ),
      enriched,
    );
    assert.equal(
      await catalogue.resolveStoredMsiInstallArguments(
        { ...recipe, installArgsMode: 'override' },
        release,
      ),
      release,
    );
    catalogue.cache.set('winget:Fixture.Product', { variants: normalizeWinget(manifest) });
    assert.deepEqual(await catalogue.resolveStoredMsiInstallArguments(recipe, release), enriched);
    assert.equal(requests.length, 2);
    await assert.rejects(
      catalogue.resolveStoredMsiInstallArguments(recipe, { ...release, sha256: 'c'.repeat(64) }),
      { code: 'STORED_MSI_MANIFEST_MISMATCH' },
    );
    assert.equal(requests.length, 3);

    const archive = { ...release, type: 'zip', archiveInstaller: 'pack/setup.msi' };
    manifest.InstallerType = 'zip';
    manifest.NestedInstallerType = 'msi';
    manifest.NestedInstallerFiles = [{ RelativeFilePath: 'pack/setup.msi' }];
    delete manifest.Installers[1].InstallerSwitches;
    const fromArchive = await catalogue.resolveStoredMsiInstallArguments(
      { ...recipe, archiveInstaller: archive.archiveInstaller },
      archive,
    );
    assert.equal(fromArchive.msiCustomInstallArgs, '');
    assert.equal(fromArchive.installArgs, '');
  }
});

test('duplicate signer attributes remain exact trust evidence', () => {
  const pattern = 'CN="One", CN="Two", O="Vendor"';
  assert.ok(validSignerPattern(pattern));
  const recipe = { requireSignature: true, signerPattern: 'CN=One, O=Vendor' };
  const message =
    "Installer publisher mismatch. Signature is Valid; actual signer: 'CN=Two, CN=One, O=Vendor, O=vendor'; actual issuer: 'CN=Issuer'; expected pattern: 'CN=One, O=Vendor'. Review the exact CN/O and issuer certificate identity.";
  const evidence = parsePublisherMismatch(message, recipe);
  assert.deepEqual(evidence.mismatches, ['CN']);
  assert.equal(publisherTrustPattern(evidence), pattern);
});

test('legacy migration only accepts agreeing publication evidence for the same saved revision', () => {
  const recipe = {
    id: 'recipe',
    tenantId: 'customer',
    updatedAt: '2026-11-27T12:00:00Z',
    installArgs: '/silent',
  };
  const release = { installArgs: '/silent' };
  const build = { recipeId: recipe.id, tenantId: recipe.tenantId, recipe, release };
  const pub = { recipeId: recipe.id, tenantId: recipe.tenantId, appId: 'app', build };
  assert.equal(historicalInstallArgumentsRelease(recipe, [pub]), release);
  assert.equal(
    historicalInstallArgumentsRelease({ ...recipe, updatedAt: '2026-11-27T13:00:00Z' }, [pub]),
    undefined,
  );
  assert.equal(
    historicalInstallArgumentsRelease(recipe, [{ ...pub, tenantId: 'other' }]),
    undefined,
  );
  assert.equal(
    historicalInstallArgumentsRelease(recipe, [
      { ...pub, build: { ...build, recipe: { ...recipe, architecture: 'arm64' } } },
    ]),
    undefined,
  );
  assert.equal(
    historicalInstallArgumentsRelease(recipe, [
      pub,
      { ...pub, build: { ...build, release: { installArgs: '/wrong' } } },
    ]),
    undefined,
  );
});

test('Follow the source clears legacy saved arguments as part of the profile save', () => {
  const html = installerFields({ installArgs: '/saved' });
  assert.match(html, /data-install-arguments-review.*Follow the source/);
  const nodes = {
    '[name="installArgsMode"]': { value: '', addEventListener() {} },
    '[data-install-arguments-review]': {},
    '[data-follow-install-source]': {
      addEventListener(_event, click) {
        this.click = click;
      },
    },
    '[data-uninstall-help]': {},
  };
  const form = {
    elements: {
      uninstallMode: { value: 'automatic', addEventListener() {} },
      installArgs: {},
      updateResilience: { checked: true },
    },
    querySelector: (selector) => nodes[selector] || null,
    querySelectorAll: () => [],
  };
  bindInstallerFields(form);
  nodes['[data-follow-install-source]'].click();
  assert.ok(form.elements.installArgs.disabled);
  assert.ok(nodes['[data-install-arguments-review]'].hidden);
  const data = { installArgs: '/saved', installArgsMode: nodes['[name="installArgsMode"]'].value };
  readUpdateResilienceField(form, data);
  assert.deepEqual(data, { installArgs: '', installArgsMode: 'source' });
});

test(
  'generated install functions run in strict mode without the PSADT runtime',
  { skip: process.platform !== 'win32' },
  () => {
    const result = powershell('test/package-strict-mode-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('package-strict-'),
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /STRICT_PACKAGE_INSTALL_PASSED/);
  },
);
