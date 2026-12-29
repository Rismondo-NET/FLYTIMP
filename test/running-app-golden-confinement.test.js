import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { generationFixture } from './installation-generation-fixture.js';
import {
  assertReviewedSystemDelta,
  assertRecoveryRemovalDelta,
  withoutRunningAppFailureRegions,
} from './system-golden-confinement.js';

windowsTest(
  'RA2 golden refresh rejects unrelated bytes and malformed reviewed regions',
  async (t) => {
    const f = await generationFixture(t),
      markerId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const b = await f.build('msi-default', {
      recipe: { updateResilience: 'off' },
      payload: { markerId },
    });
    assert.equal(b.process.status, 0, b.process.stdout + b.process.stderr);
    const current = (await b.files())['Invoke-AppDeployToolkit.ps1'];
    const old = await readFile(
      'test/golden/installation-context-system/msi-default/Invoke-AppDeployToolkit.ps1',
    );
    assertReviewedSystemDelta(current, old, 'msi-default', markerId, 'positive');
    const removed = withoutRunningAppFailureRegions(current, 'msi-default', markerId);
    assert.throws(
      () =>
        assertReviewedSystemDelta(removed, removed, 'msi-default', markerId, 'all regions removed'),
      /RA2_REQUIRED_REGIONS/,
    );
    t.diagnostic('omit entire RA2 envelope: KILLED — RA2_REQUIRED_REGIONS');
    const mutations = [
      [
        'unrelated byte',
        '$adtSession = @{',
        '$adtSession = @{ # unrelated',
        'SYSTEM_GOLDEN_UNRELATED_BYTES',
      ],
      [
        'extra load',
        'FactoryScripts\\InstallerLogging.ps1',
        'FactoryScripts\\UnreviewedLogging.ps1',
        'RA2_REQUIRED_REGIONS',
      ],
      [
        'normalizer body',
        '# Remove version tokens',
        '# Remove unrelated tokens',
        'RA2_NORMALIZER_BYTES',
      ],
      [
        'policy bytes',
        ' | ConvertFrom-Json\r\n    Invoke-FactoryLearnedConflictGate',
        ' | ConvertFrom-Json # extra\r\n    Invoke-FactoryLearnedConflictGate',
        'RA2_LOAD_AND_POLICY_SHAPE',
      ],
      [
        'MSI wrapper arguments',
        "Start-FactoryLoggedMsiProcess -AdditionalArgumentList 'ALLUSERS=1'",
        "Start-FactoryLoggedMsiProcess -AdditionalArgumentList 'UNREVIEWED=1'",
        'RA2_MSI_ARGUMENT_BYTES',
      ],
    ];
    for (const [name, from, to, expected] of mutations) {
      const script = current.toString('utf8');
      assert.ok(script.includes(from), name + ': source target missing');
      assert.throws(
        () =>
          assertReviewedSystemDelta(
            Buffer.from(script.replace(from, () => to)),
            old,
            'msi-default',
            markerId,
            name,
          ),
        new RegExp(expected),
      );
      t.diagnostic(name + ': KILLED — ' + expected);
    }
  },
);

windowsTest('EXE confinement requires the exact install and uninstall logging loads', async (t) => {
  const f = await generationFixture(t),
    markerId = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const b = await f.build('inno-exe', {
    type: 'exe',
    release: { installerType: 'inno' },
    recipe: { updateResilience: 'off' },
    payload: { markerId },
  });
  assert.equal(b.process.status, 0, b.process.stdout + b.process.stderr);
  const current = (await b.files())['Invoke-AppDeployToolkit.ps1'];
  const old = await readFile(
    'test/golden/installation-context-system/inno-exe/Invoke-AppDeployToolkit.ps1',
  );
  assertReviewedSystemDelta(current, old, 'inno-exe', markerId, 'EXE positive');
  const stripped = withoutRunningAppFailureRegions(current, 'inno-exe', markerId);
  assert.throws(
    () => assertReviewedSystemDelta(stripped, stripped, 'inno-exe', markerId, 'EXE omission'),
    /RA2_REQUIRED_REGIONS/,
  );
  t.diagnostic('omit EXE envelope: KILLED — RA2_REQUIRED_REGIONS');
  const target = "Start-FactoryLoggedProcess -Engine 'inno' -Action 'Uninstall'";
  assert.ok(current.includes(Buffer.from(target)));
  const mutated = Buffer.from(
    current.toString('utf8').replace(target, () => target.replace("'inno'", "'unknown'")),
  );
  assert.throws(
    () => assertReviewedSystemDelta(mutated, old, 'inno-exe', markerId, 'uninstall load drift'),
    /RA2_EXE_UNINSTALL_LOAD_SHAPE/,
  );
  t.diagnostic('change EXE uninstall envelope: KILLED — RA2_EXE_UNINSTALL_LOAD_SHAPE');
});

test('REM-1 golden refresh rejects reintroduced loads and unrelated byte drift', async () => {
  const current = await readFile(
    'test/golden/installation-context-system-pre-ra/msi-default/Invoke-AppDeployToolkit.ps1',
  );
  assertRecoveryRemovalDelta(current, current, 'unchanged');
  const load =
    ". (Join-Path $adtSession.DirSupportFiles 'FactoryScripts\\RunningAppRecovery.ps1')\r\n";
  assert.throws(
    () =>
      assertRecoveryRemovalDelta(
        Buffer.concat([current, Buffer.from(load)]),
        current,
        'reintroduced',
      ),
    /REM1_RECOVERY_REINTRODUCED/,
  );
  assert.throws(
    () =>
      assertRecoveryRemovalDelta(
        Buffer.concat([current, Buffer.from('# unrelated')]),
        current,
        'drift',
      ),
    /REM1_UNRELATED_BYTES/,
  );
  assert.throws(
    () =>
      assertRecoveryRemovalDelta(
        current,
        Buffer.concat([current, Buffer.from(load)]),
        'unpinned old',
      ),
    /REM1_UNREVIEWED_RECOVERY_REFERENCE/,
  );
});
