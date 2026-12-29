import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { generationFixture } from './installation-generation-fixture.js';
import {
  assertReviewedSystemDelta,
  assertRecoveryRemovalDelta,
  scopeGoldenFailureSignatures,
  priorRemovalRequirement,
  withoutArchitectureHelpers,
  withoutReviewedDeviceReleaseRegions,
} from './system-golden-confinement.js';

const cases = [
  ['msi-default', {}],
  ['msi-explicit', { recipe: { installArgs: 'ALLUSERS=2 MSIINSTALLPERUSER=""' } }],
  [
    'msi-wrapper',
    {
      msi: { IsWrapper: true },
      recipe: {
        detectionMode: 'custom',
        detectionScript: "Write-Output 'fixture'",
        requirementScript: "Write-Output 'True'",
        uninstallScript: "Write-Output 'wrapper removal'",
      },
    },
  ],
  ['inno-exe', { type: 'exe', release: { installerType: 'inno' } }],
  [
    'exe-shortcuts',
    {
      type: 'exe',
      release: { installerType: 'inno' },
      recipe: {
        suppressDesktopShortcut: true,
        desktopShortcutEXEArgs: '/MERGETASKS="!desktopicon"',
      },
    },
  ],
  ['msi-updater', { recipe: { updaterControl: 'disable', updaterPolicyId: 'zoom' } }],
  ['custom-install', { recipe: { installScript: "Write-Output 'custom install'" } }],
];
const markerId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
// Exact 0.45.2 reference bytes, committed so merge-ref/shallow checkouts can verify confinement.
const goldenBase = 'test/golden/installation-context-system-pre-ra';
test('SYSTEM reference refresh confines architecture helpers and named RA2 regions', async () => {
  let checked = 0;
  for (const reference of await readdir(goldenBase, { recursive: true, withFileTypes: true })) {
    if (!reference.isFile()) continue;
    const path = relative(goldenBase, join(reference.parentPath, reference.name)).replaceAll(
      '\\',
      '/',
    );
    const caseName = path.split('/')[0];
    const file = `test/golden/installation-context-system/${path}`;
    const old = await readFile(join(reference.parentPath, reference.name));
    const current = await readFile(file);
    const assertReference = (bytes) =>
      assertReviewedSystemDelta(
        withoutReviewedDeviceReleaseRegions(bytes, old, file),
        old,
        caseName === 'msi-public-transform' ? 'Public transform' : caseName,
        caseName === 'msi-public-transform' ? '' : markerId,
        file,
        { storedReference: true },
      );
    assertReference(current);
    const tampered = Buffer.from(current);
    const index = tampered.subarray(0, 96).findIndex((byte) => byte >= 65 && byte <= 90);
    assert.ok(index >= 0, file + ': expected an ASCII header outside reviewed regions');
    tampered[index] ^= 1;
    assert.throws(
      () => assertReference(tampered),
      /SYSTEM_GOLDEN_UNRELATED_BYTES/,
      file + ': one unrelated changed byte must be rejected',
    );
    checked++;
  }
  assert.equal(checked, 40, 'all frozen reference files are checked');
  const original = Buffer.from(
    "function Test-FactoryArchitectureMatch {\r\n    'old'\r\n}\r\n$target = '1.0'\r\n",
  );
  assert.deepEqual(
    withoutArchitectureHelpers(original),
    withoutArchitectureHelpers(Buffer.from(original.toString().replace("'old'", "'new'"))),
  );
  assert.notDeepEqual(
    withoutArchitectureHelpers(original),
    withoutArchitectureHelpers(Buffer.from(original.toString().replace("'1.0'", "'2.0'"))),
  );
  const bundle = Buffer.from(
    "function Get-FactoryBundleVersions {\r\n    if($Explain){'bundle'}\r\n}\r\n$target = '1.0'\r\n",
  );
  assert.deepEqual(
    withoutArchitectureHelpers(bundle),
    withoutArchitectureHelpers(
      Buffer.from(
        bundle.toString().replace('if($Explain)', 'if((Test-Path variable:Explain) -and $Explain)'),
      ),
    ),
  );
  assert.notDeepEqual(
    withoutArchitectureHelpers(bundle),
    withoutArchitectureHelpers(Buffer.from(bundle.toString().replace("'1.0'", "'2.0'"))),
  );
});
function withoutResilience(bytes, file) {
  let script = bytes.toString('utf8');
  if (file === 'Invoke-AppDeployToolkit.ps1') {
    const block =
      /\r\n\. \(Join-Path \$adtSession.DirSupportFiles 'FactoryScripts\\UpdateResilience\.ps1'\)\r\n\$script:FactoryUpdateResilience = [^\r\n]+\r\nAdd-ADTModuleCallback -Hookpoint PreClose -Callback \(Get-Command Complete-FactoryUpdateResilience\)\r\n/g;
    assert.equal([...script.matchAll(block)].length, 1);
    script = script.replace(block, '');
  } else {
    const block =
      /\$factoryFailedUpdate = \$false\n[\s\S]+?if \(\$Explain -and \$factoryFailedUpdate\) \{ Write-Host 'A failed update marker exists for this application' \}\n/g;
    assert.equal([...script.matchAll(block)].length, 1);
    script = script.replace(block, '').replace(' -or $factoryFailedUpdate', '');
  }
  return Buffer.from(script, 'utf8');
}
test(
  'system goldens preserve opt-out bytes and cover only the resilience load and requirement additions',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    for (const [name, options] of cases) {
      const built = await f.build(name, {
        ...options,
        recipe: { ...options.recipe, updateResilience: 'off' },
        payload: { markerId },
      });
      assert.equal(
        built.process.status,
        0,
        name + ': ' + built.process.stdout + built.process.stderr,
      );
      const engine = options.recipe?.installScript ? null : options.release?.installerType || 'msi';
      const checkGolden = async (bytes, folder, file) => {
        const path = join(folder, file);
        if (process.env.FACTORY_WRITE_SYSTEM_GOLDENS === '1') {
          const previous = await readFile(path);
          const scoped =
            file === 'Invoke-AppDeployToolkit.ps1' && engine
              ? scopeGoldenFailureSignatures(previous, engine)
              : previous;
          assertRecoveryRemovalDelta(
            withoutReviewedDeviceReleaseRegions(bytes, scoped, path),
            scoped,
            path,
          );
          await writeFile(path, bytes);
        }
        assert.deepEqual(bytes, await readFile(path), path);
      };
      const files = await built.files(),
        folder = join('test/golden/installation-context-system', name);
      for (const [file, bytes] of Object.entries(files)) {
        assert.ok(
          !bytes.includes(Buffer.from(f.dataDir)),
          file + ' must not contain the scratch path',
        );
        for (const id of [
          built.payload.recipe.customSourceId,
          built.payload.recipe.customSourceVersionId,
        ])
          assert.ok(!bytes.includes(Buffer.from(id)), file + ' must not contain generated IDs');
        await checkGolden(bytes, folder, file);
      }
      const enabled = await f.build(name, { ...options, payload: { markerId } });
      assert.equal(enabled.process.status, 0, enabled.process.stdout + enabled.process.stderr);
      for (const [file, bytes] of Object.entries(await enabled.files())) {
        assert.ok(
          !bytes.includes(Buffer.from(f.dataDir)),
          file + ' must not contain scratch paths',
        );
        for (const id of [
          enabled.payload.recipe.customSourceId,
          enabled.payload.recipe.customSourceVersionId,
        ])
          assert.ok(!bytes.includes(Buffer.from(id)), file + ' must not contain generated IDs');
        // Detection/config and custom requirements reuse their unchanged original references.
        if (bytes.equals(files[file])) continue;
        assert.ok(['Invoke-AppDeployToolkit.ps1', 'Require-Installed.ps1'].includes(file));
        assert.deepEqual(
          withoutResilience(bytes, file),
          files[file],
          name + ': unrelated byte drift',
        );
        await checkGolden(
          file === 'Require-Installed.ps1' ? priorRemovalRequirement(bytes, '1.0.0.0') : bytes,
          join(folder, 'resilience'),
          file,
        );
      }
    }
  },
);
