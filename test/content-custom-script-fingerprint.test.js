import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';
import { contentArtifacts } from '../server/content-artifacts.js';
import { compareContent } from '../server/content-refresh.js';
import { fileHash } from '../server/reuse.js';

const root = resolve('.');
const encoded = (value) =>
  `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(value)).toString('base64')}')) | ConvertFrom-Json`;
// A user's own script may reuse a generator variable name and observe property order.
const customScript = (value) =>
  `$FactoryRegisteredProducts = ${encoded(value)}\nif (($FactoryRegisteredProducts | ConvertTo-Csv -NoTypeInformation)[0] -eq '"first","second"') { Write-Output 'Allowed'; exit 0 }; exit 1`;
const ps = (path, args = []) =>
  spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 60000, cwd: root },
  );

test(
  'a changed custom installation script is never reported current because of embedded JSON ordering',
  { skip: process.platform !== 'win32' },
  async () => {
    const scratch = tempDir('custom-script-fingerprint-');
    const before = customScript({ first: 1, second: 2 });
    const after = customScript({ second: 2, first: 1 });
    const fixture = readFileSync(join(root, 'test/content-preview-fixture.ps1'), 'utf8');
    assert.ok(fixture.includes('$build=New-FactoryBuild'));
    const fixturePath = join(scratch, 'generate.ps1');
    writeFileSync(
      fixturePath,
      fixture.replace(
        '$build=New-FactoryBuild',
        `$recipe.installScript=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(before).toString('base64')}'))\n$build=New-FactoryBuild`,
      ),
    );
    const generated = ps(fixturePath, ['-Workspace', root, '-Scratch', scratch]);
    assert.equal(generated.status, 0, generated.stdout + generated.stderr);
    const { root: packageRoot, build } = JSON.parse(
      readFileSync(join(scratch, 'preview.json'), 'utf8').replace(/^﻿/, ''),
    );
    assert.equal(build.recipe.detectionMode, 'automatic');
    const oldFingerprint = await contentArtifacts(packageRoot, { mode: 'measure', build });
    const installPath = join(build.sourcePath, 'SupportFiles/FactoryScripts/install.ps1');
    assert.equal(ps(installPath).status, 0);
    // The reordered literal changes what the script does: it now exits 1.
    writeFileSync(installPath, after);
    assert.equal(ps(installPath).status, 1);
    const changed = structuredClone(build);
    const entry = changed.sourceManifest.find(
      (row) => row.path.replaceAll('\\', '/') === 'SupportFiles/FactoryScripts/install.ps1',
    );
    assert.ok(entry);
    entry.sha256 = await fileHash(installPath);
    const newFingerprint = await contentArtifacts(packageRoot, { mode: 'measure', build: changed });
    assert.notEqual(oldFingerprint.payload, newFingerprint.payload);
    const comparison = compareContent(oldFingerprint, newFingerprint, false);
    assert.equal(comparison.state, 'behind');
    assert.deepEqual(comparison.reasons, ['payload']);
  },
);
