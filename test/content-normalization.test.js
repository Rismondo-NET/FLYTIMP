import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { tempDir } from './temp.js';
import { fileHash } from '../server/reuse.js';
import { contentArtifacts } from '../server/content-artifacts.js';
import { compareContent } from '../server/content-refresh.js';

const encoded = (value) =>
  `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(value)).toString('base64')}')) | ConvertFrom-Json`;
async function generate(dir, name, script) {
  const source = join(dir, name);
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve('test/content-normalization-fixture.ps1'),
    ],
    {
      input: JSON.stringify({ root: resolve('.'), output: source, script }),
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60000,
    },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const detectionPath = join(source, 'Detect.ps1'),
    requirementPath = join(source, 'Require.ps1');
  const build = {
    recipe: { architecture: 'x64', installContext: 'system', detectionMode: 'custom' },
    settings: {},
    detectionPath,
    detectionSha256: await fileHash(detectionPath),
    requirementPath,
    requirementSha256: await fileHash(requirementPath),
    sourcePath: source,
    sourceManifest: await Promise.all(
      ['Detect.ps1', 'Require.ps1'].map(async (path) => ({
        path,
        sha256: await fileHash(join(source, path)),
      })),
    ),
    installCommand: 'install',
    uninstallCommand: 'remove',
  };
  const fingerprints = await contentArtifacts(resolve('.'), { mode: 'measure', build });
  const executed = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', detectionPath],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  return { fingerprints, executed };
}
test('custom detection retains meaningful property order in arbitrary embedded JSON', async (t) => {
  const dir = tempDir('r5-json-order-');
  const body =
    "if (@($decision.PSObject.Properties.Name)[0] -eq 'first') { Write-Output 'Installed'; exit 0 }; exit 1";
  const old = await generate(
    dir,
    'old',
    `$decision = ${encoded({ first: 1, second: 2 })}\n${body}`,
  );
  const fresh = await generate(
    dir,
    'fresh',
    `$decision = ${encoded({ second: 2, first: 1 })}\n${body}`,
  );
  assert.equal(old.executed.status, 0, old.executed.stderr);
  assert.equal(fresh.executed.status, 1, fresh.executed.stderr);
  assert.notEqual(old.fingerprints.detection, fresh.fingerprints.detection);
  assert.notEqual(old.fingerprints.payload, fresh.fingerprints.payload);
  const comparison = compareContent(old.fingerprints, fresh.fingerprints, true);
  assert.equal(comparison.state, 'behind');
  assert.ok(comparison.reasons.includes('detection'));
  t.diagnostic(
    JSON.stringify({
      oldExit: old.executed.status,
      freshExit: fresh.executed.status,
      comparison: comparison.state,
      reasons: comparison.reasons,
      differentDeviceBehaviour: true,
    }),
  );
});
test('custom detection retains annotation values accessed through PSObject.Properties', async (t) => {
  const dir = tempDir('r5-used-annotations-');
  const body =
    "if (@($FactoryRegisteredProducts)[0].PSObject.Properties['provenance'].Value -eq 'allowed') { Write-Output 'Installed'; exit 0 }; exit 1";
  const old = await generate(
    dir,
    'old',
    `$FactoryRegisteredProducts = ${encoded([{ binaryFileName: 'inert.exe', provenance: 'allowed' }])}\n${body}`,
  );
  const fresh = await generate(
    dir,
    'fresh',
    `$FactoryRegisteredProducts = ${encoded([{ binaryFileName: 'inert.exe', provenance: 'denied' }])}\n${body}`,
  );
  assert.equal(old.executed.status, 0, old.executed.stderr);
  assert.equal(fresh.executed.status, 1, fresh.executed.stderr);
  const comparison = compareContent(old.fingerprints, fresh.fingerprints, true);
  assert.notEqual(old.fingerprints.detection, fresh.fingerprints.detection);
  assert.equal(comparison.state, 'behind');
  assert.ok(comparison.reasons.includes('detection'));
  assert.ok(!comparison.reasons.includes('cosmetic'));
  t.diagnostic(
    JSON.stringify({
      oldExit: old.executed.status,
      freshExit: fresh.executed.status,
      comparison: comparison.state,
      reasons: comparison.reasons,
      lostReferencedField: 'provenance',
    }),
  );
});

test('reflection, serialization, splatting, formatting and whole-object consumers retain all metadata', async () => {
  const dir = tempDir('content-dynamic-metadata-');
  const bodies = [
    "$field='provenance'; Write-Output $FactoryRegisteredProducts[0].$field",
    '$FactoryRegisteredProducts | Get-Member',
    '$FactoryRegisteredProducts | Select-Object *',
    '$FactoryRegisteredProducts | ConvertTo-Json',
    '$args = @{ value = $FactoryRegisteredProducts }; Write-Output @args',
    "Write-Output ('{0}' -f $FactoryRegisteredProducts)",
    "Invoke-Expression '$FactoryRegisteredProducts[0].provenance'",
    '$FactoryRegisteredProducts | ForEach-Object { Write-Output $_ }',
    '$FactoryRegisteredProducts | ForEach-Object { Write-Output $_.PSObject }',
    '$FactoryRegisteredProducts | ForEach-Object { Write-Output $_.ToString() }',
  ];
  for (const [index, body] of bodies.entries()) {
    const measure = async (value) => {
      const source = join(dir, `${index}-${value}`);
      mkdirSync(source);
      const path = join(source, 'Detect.ps1');
      writeFileSync(
        path,
        `$FactoryRegisteredProducts = ${encoded([{ binaryFileName: 'inert.exe', provenance: value }])}\n${body}`,
      );
      return contentArtifacts(resolve('.'), {
        mode: 'measure',
        build: {
          recipe: { architecture: 'x64', installContext: 'system' },
          settings: {},
          detectionPath: path,
          detectionSha256: await fileHash(path),
        },
      });
    };
    const old = await measure('allowed'),
      fresh = await measure('denied');
    assert.ok(compareContent(old, fresh, false).reasons.includes('detection'), body);
  }
});

test('custom detection cannot impersonate a generator-owned JSON binding', async () => {
  const dir = tempDir('content-custom-owned-name-');
  const body = `if (($FactoryRegisteredProducts | ConvertTo-Csv -NoTypeInformation)[0] -eq '"first","second"') { Write-Output 'Installed'; exit 0 }; exit 1`;
  const old = await generate(
    dir,
    'old',
    `$FactoryRegisteredProducts = ${encoded({ first: 1, second: 2 })}\n${body}`,
  );
  const fresh = await generate(
    dir,
    'fresh',
    `$FactoryRegisteredProducts = ${encoded({ second: 2, first: 1 })}\n${body}`,
  );
  assert.equal(old.executed.status, 0, old.executed.stderr);
  assert.equal(fresh.executed.status, 1, fresh.executed.stderr);
  assert.ok(
    compareContent(old.fingerprints, fresh.fingerprints, true).reasons.includes('detection'),
  );
});
