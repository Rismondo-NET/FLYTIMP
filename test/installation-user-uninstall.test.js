import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { tempDir } from './temp.js';
import { generationFixture, powershell } from './installation-generation-fixture.js';

test(
  'user removal rejects elevated HKCU commands, allows scoped MSI with logs and preserves unelevated behavior',
  { skip: process.platform !== 'win32' },
  () => {
    const result = powershell('test/installation-user-uninstall-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('user-uninstall-'),
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /USER_UNINSTALL_PASSED/);
  },
);

test(
  'the endpoint elevation helper matches the current native TokenElevation value',
  { skip: process.platform !== 'win32' },
  () => {
    const result = powershell('test/installation-elevation-fixture.ps1', [
      '-Workspace',
      resolve('.'),
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /TOKEN_ELEVATION_VERIFIED/);
  },
);

test(
  'user EXE and MSI-wrapper builds now allow automatic and registry uninstall',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    for (const type of ['exe', 'msi'])
      for (const uninstallMode of ['automatic', 'registry']) {
        const built = await f.build('User removal', {
          type,
          recipe: {
            installContext: 'user',
            uninstallMode,
            ...(uninstallMode === 'registry'
              ? {
                  uninstallRegistryKey:
                    'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Fixture',
                }
              : {}),
            detectionMode: 'custom',
            detectionScript: "Write-Output 'fixture'",
          },
          release: { scope: 'user', installerType: 'inno' },
          msi: { IsWrapper: true },
        });
        assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
        const script = (await built.files())['Invoke-AppDeployToolkit.ps1'].toString();
        assert.match(
          script,
          uninstallMode === 'automatic'
            ? /Get-FactoryAutomaticUninstall.*-Context user/
            : /Get-FactoryUserRegistryUninstall -Key/,
        );
      }
  },
);
