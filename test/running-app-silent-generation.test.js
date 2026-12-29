import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generationFixture } from './installation-generation-fixture.js';

// Frozen 0.45.2 UI functions plus the original no-op UI hook. Keep all other current
// generation functions and endpoint helpers identical, isolating the UI change.
const markerId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
function compareSilent(current, previous) {
  for (const name of [
    'Invoke-AppDeployToolkit.ps1',
    'config.psd1',
    'Detect.ps1',
    'Require-Installed.ps1',
  ])
    assert.deepEqual(current[name], previous[name], 'SILENT_GENERATOR_BYTES_' + name);
}
test(
  'real Silent MSI and EXE package bytes match the pre-B6 UI functions',
  { timeout: 180000 },
  async (t) => {
    const f = await generationFixture(t);
    const legacy = join(f.dataDir, 'legacy-ui.ps1');
    await writeFile(legacy, await readFile('test/running-app-pre-b6-ui.ps1'));
    let baseline;
    for (const type of ['msi', 'exe']) {
      const options = {
        type,
        payload: { markerId },
        recipe: {
          runningApp: { enabled: true, language: 'de', discoverFromInstallLocation: true },
        },
      };
      const current = await f.build('Silent bytes ' + type, options);
      assert.equal(current.process.status, 0, current.process.stdout + current.process.stderr);
      assert.equal(current.payload.settings.deployMode, 'Silent');
      const oldUi = await f.build('Silent bytes ' + type, {
        ...options,
        payload: { markerId, testUiHelper: legacy },
      });
      assert.equal(oldUi.process.status, 0, oldUi.process.stdout + oldUi.process.stderr);
      assert.match(oldUi.process.stdout, /FIXTURE_UI_HELPER_LOADED/);
      compareSilent(await current.files(), await oldUi.files());
      if (type === 'msi') baseline = await current.files();
    }
    const branding = await readFile('powershell/Branding.ps1', 'utf8');
    const target =
      "$Settings.deployMode -eq 'Auto' -and -not (Test-FactoryRequestedBalloon $Recipe)";
    assert.ok(branding.includes(target));
    const mutant = join(f.dataDir, 'mutated-ui.ps1');
    await writeFile(
      mutant,
      branding.replace(
        target,
        () => "$Settings.deployMode -eq 'Silent' -and -not (Test-FactoryRequestedBalloon $Recipe)",
      ),
    );
    const changed = await f.build('Silent bytes msi', {
      recipe: { runningApp: { enabled: true, language: 'de', discoverFromInstallLocation: true } },
      payload: { markerId, testUiHelper: mutant },
    });
    assert.equal(changed.process.status, 0, changed.process.stdout + changed.process.stderr);
    const awaitedFiles = await changed.files();
    assert.throws(
      () => compareSilent(awaitedFiles, baseline),
      /SILENT_GENERATOR_BYTES_config\.psd1/,
    );
    t.diagnostic('Silent balloon mutation: KILLED — SILENT_GENERATOR_BYTES_config.psd1');
    const uiStart = "'UI = @{ '";
    assert.ok(branding.includes(uiStart));
    await writeFile(mutant, branding.replace(uiStart, "'UI = @{  '"));
    const oneByte = await f.build('Silent bytes msi', {
      recipe: { runningApp: { enabled: true, language: 'de', discoverFromInstallLocation: true } },
      payload: { markerId, testUiHelper: mutant },
    });
    assert.equal(oneByte.process.status, 0, oneByte.process.stdout + oneByte.process.stderr);
    const oneByteFiles = await oneByte.files();
    const before = baseline['config.psd1'],
      after = oneByteFiles['config.psd1'];
    assert.equal(after.length, before.length + 1);
    const extra = after.findIndex((byte, index) => byte !== before[index]);
    assert.equal(after[extra], 32, 'the UI function added exactly one space');
    assert.deepEqual(Buffer.concat([after.subarray(0, extra), after.subarray(extra + 1)]), before);
    assert.throws(
      () => compareSilent(oneByteFiles, baseline),
      /SILENT_GENERATOR_BYTES_config\.psd1/,
    );
    t.diagnostic('One-byte generated UI mutation: KILLED — SILENT_GENERATOR_BYTES_config.psd1');
  },
);
