import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generationFixture, powershell } from './installation-generation-fixture.js';
import { tempDir } from './temp.js';

const forbidden =
  /Register-ScheduledTask|schtasks|Schedule\.Service|Restart-Service|(?:Stop-Service|Start-Service)[^\r\n]*(?:IntuneManagementExtension|Management Extension)|SOFTWARE[\\/]+FLYTIMP[\\/]+RunningAppRecovery|FLYTIMP-RunningAppReevaluate|Request-FactoryRunningRecovery|Invoke-FactoryRunningRecoveryAction/i;

test('generated installer families and support files have no scheduler, IME restart or recovery state', async (t) => {
  // generationFixture pins one clock in the store and every service on the build path.
  const f = await generationFixture(t);
  const msixDir = tempDir('no-scheduler-msix-');
  const msix = powershell('test/user-msix-package-fixture.ps1', ['-Output', msixDir]);
  assert.equal(msix.status, 0, msix.stdout + msix.stderr);
  const patchXml =
    '<MsiPatch xmlns="http://www.microsoft.com/msi/patch_applicability.xsd" SchemaVersion="1.0.0.0" PatchGUID="{ABCDEF01-2345-6789-ABCD-EF0123456789}" MinMsiVersion="5"><TargetProduct MinMsiVersion="500"><TargetProductCode Validate="true">{CA711C9E-1FCA-4EF4-964A-989C9080E309}</TargetProductCode><TargetVersion Validate="true" ComparisonType="Equal" ComparisonFilter="MajorMinorUpdate">0.9</TargetVersion><UpdatedVersion>1.0</UpdatedVersion></TargetProduct><TargetProductCode>{CA711C9E-1FCA-4EF4-964A-989C9080E309}</TargetProductCode></MsiPatch>';
  const customDetection = {
    detectionMode: 'custom',
    detectionScript: "Write-Output 'fixture'",
    requirementScript: "Write-Output 'True'",
  };
  const unknownExe = Buffer.alloc(512);
  unknownExe.write('MZ');
  unknownExe.writeUInt32LE(128, 60);
  unknownExe.writeUInt32LE(0x4550, 128);
  unknownExe.writeUInt16LE(0x8664, 132);
  const cases = [
    ['msi', {}],
    [
      'msi-wrapper',
      {
        msi: { IsWrapper: true },
        recipe: { ...customDetection, uninstallScript: "Write-Output 'inert removal'" },
      },
    ],
    ['msp', { type: 'msp', payload: { testPatches: { 'setup.msp': patchXml } } }],
    [
      'msix',
      {
        type: 'msix',
        installerBytes: await readFile(join(msixDir, 'main.msix')),
        recipe: { requireSignature: true, signerPattern: 'CN=Fixture Vendor, O=Fixture Vendor' },
        release: { version: '1.0.0.0' },
      },
    ],
    ...['inno', 'burn', 'nullsoft', 'unknown'].map((engine) => [
      engine,
      {
        type: 'exe',
        release: { installerType: engine },
        ...(engine === 'unknown' ? { installerBytes: unknownExe } : {}),
      },
    ]),
    ['custom-install', { recipe: { installScript: "Write-Output 'inert install'" } }],
    ['script', { mode: 'script', recipe: customDetection }],
  ];
  for (const [family, options] of cases) {
    const built = await f.build('Fixture ' + family, {
      ...options,
      recipe: {
        ...options.recipe,
        runningApp: {
          enabled: true,
          processes: [{ name: 'fixture' }],
          discoverFromInstallLocation: true,
          language: 'de',
          update: { behavior: 'skip' },
        },
      },
      payload: { ...options.payload, markerId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301' },
    });
    assert.equal(
      built.process.status,
      0,
      family + ': ' + built.process.stdout + built.process.stderr,
    );
    if (options.type === 'exe')
      assert.equal(built.result.installerLogging.engine, family, 'actual installer family');
    assert.equal(built.payload.recipe.runningApp.update.behavior, 'skip');
    assert.deepEqual(built.payload.recipe.runningApp.processes, [
      { name: 'fixture', description: '' },
    ]);
    const source = join(built.outputRoot, 'Source');
    const support = join(source, 'SupportFiles');
    const files = await built.files();
    for (const entry of await readdir(support, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      files[path] = await readFile(path);
      assert.doesNotMatch(path, /RunningAppRecovery\.ps1/i, family + ': removed support file');
    }
    for (const [file, bytes] of Object.entries(files))
      assert.doesNotMatch(bytes.toString('utf8'), forbidden, `NO_SCHEDULER: ${family}/${file}`);
    t.diagnostic(
      family + ': deployment, detection, requirement, config and all support files scanned',
    );
  }
});
