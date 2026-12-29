import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generationFixture } from './installation-generation-fixture.js';

const explicitPolicy = { enabled: true, language: 'de', processes: [{ name: 'fixture' }] };
const patchXml =
  '<MsiPatch xmlns="http://www.microsoft.com/msi/patch_applicability.xsd" SchemaVersion="1.0.0.0" PatchGUID="{ABCDEF01-2345-6789-ABCD-EF0123456789}" MinMsiVersion="5"><TargetProduct MinMsiVersion="500"><TargetProductCode Validate="true">{CA711C9E-1FCA-4EF4-964A-989C9080E309}</TargetProductCode><TargetVersion Validate="true" ComparisonType="Equal" ComparisonFilter="MajorMinorUpdate">0.9</TargetVersion><UpdatedVersion>1.0</UpdatedVersion></TargetProduct><TargetProductCode>{CA711C9E-1FCA-4EF4-964A-989C9080E309}</TargetProductCode></MsiPatch>';

test(
  'enabled policies preserve shipped policy and discovery helpers when custom scripts and MSP bypass installer logging',
  { timeout: 180000 },
  async (t) => {
    const f = await generationFixture(t);
    for (const [name, options, status, extended] of [
      [
        'custom installScript',
        {
          recipe: {
            installScript: "Write-Output 'inert custom install'",
            runningApp: { ...explicitPolicy, discoverFromInstallLocation: true },
          },
        },
        'custom-script',
        true,
      ],
      [
        'script package explicit policy',
        {
          mode: 'script',
          recipe: {
            detectionMode: 'custom',
            detectionScript: "Write-Output 'fixture'",
            requirementScript: "Write-Output 'True'",
            runningApp: explicitPolicy,
          },
        },
        'custom-script',
        false,
      ],
      [
        'MSP explicit policy',
        {
          type: 'msp',
          payload: { testPatches: { 'setup.msp': patchXml } },
          recipe: { runningApp: explicitPolicy },
        },
        'psadt-verbose',
        false,
      ],
    ]) {
      await t.test(name, async () => {
        const built = await f.build('Fixture ' + name, {
          ...options,
          payload: { ...options.payload, markerId: '928f65ec-9011-5db8-b0af-b8537fafddbd' },
        });
        assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
        assert.equal(built.result.installerLogging.status, status);
        const source = join(built.outputRoot, 'Source');
        const generated = await readFile(join(source, 'Invoke-AppDeployToolkit.ps1'), 'utf8');
        assert.ok(
          !generated.includes('FactoryScripts\\InstallerLogging.ps1'),
          'fixture must exercise a path without InstallerLogging',
        );
        assert.equal(generated.includes('FactoryScripts\\RunningAppDiscovery.ps1'), extended);
        for (const helper of [
          'RunningAppPolicy.ps1',
          'RunningAppRollback.ps1',
          'RunningAppDiscovery.ps1',
        ]) {
          const file = join(source, 'SupportFiles', 'FactoryScripts', helper);
          let shipped;
          try {
            shipped = await readFile(file);
          } catch (error) {
            assert.fail('POLICY_PACKAGE_DEPENDENCY_MISSING_' + helper + ': ' + error.code);
          }
          assert.deepEqual(
            shipped,
            await readFile(join('powershell', helper)),
            'packaged helpers preserve fixed shipped bytes',
          );
        }
      });
    }
  },
);
