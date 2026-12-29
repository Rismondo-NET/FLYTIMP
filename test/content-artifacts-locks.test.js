import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contentArtifacts } from '../server/content-artifacts.js';
import { tempDir } from './temp.js';

test(
  'preview installer hashes are reused only while actual bytes are locked against writes',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    const dir = tempDir('content-installer-locks-');
    const setup = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/content-preview-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        dir,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    const { root, build } = JSON.parse(
      readFileSync(join(dir, 'preview.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    const scratch = join(dir, 'content-preview-locked-hash');
    mkdirSync(scratch);
    const helper = join(dir, 'hash-lock-probe.ps1');
    const probe = String.raw`
try{
    $retained=Join-Path $build.sourcePath ('Files/Installer.'+$job.release.type)
    $first=Get-FileHash -LiteralPath $retained
    $second=Get-FileHash -LiteralPath $retained.ToUpperInvariant() -Algorithm SHA256
    $sourceWriteBlocked=$false
    try{$writer=[IO.File]::Open($retained,[IO.FileMode]::Open,[IO.FileAccess]::Write,[IO.FileShare]::Read);$writer.Dispose()}catch [IO.IOException]{$sourceWriteBlocked=$true}
    $staged=Join-Path $scratch ('VerifiedInstaller/0.'+$job.release.type)
    [void][IO.Directory]::CreateDirectory((Split-Path $staged))
    [IO.File]::WriteAllText($staged,'Different copied bytes',[Text.UTF8Encoding]::new($false))
    $stagedHash=Get-FileHash -LiteralPath $staged
    $stagedWriteBlocked=$false
    try{$writer=[IO.File]::Open($staged,[IO.FileMode]::Open,[IO.FileAccess]::Write,[IO.FileShare]::Read);$writer.Dispose()}catch [IO.IOException]{$stagedWriteBlocked=$true}
    $mutable=Join-Path $scratch 'generated.ps1'
    [IO.File]::WriteAllText($mutable,'first')
    $before=Get-FileHash -LiteralPath $mutable
    [IO.File]::WriteAllText($mutable,'second')
    $after=Get-FileHash -LiteralPath $mutable
    $sourceFolder=Join-Path $scratch 'Build/Source'
    $targetOne=Join-Path $scratch 'target-one';$targetTwo=Join-Path $scratch 'target-two'
    foreach($folder in @($sourceFolder,$targetOne,$targetTwo)){[void][IO.Directory]::CreateDirectory($folder)}
    $name='Installer.'+$job.release.type
    [IO.File]::WriteAllText((Join-Path $targetOne $name),'first target')
    [IO.File]::WriteAllText((Join-Path $targetTwo $name),'second target')
    $junction=Join-Path $sourceFolder 'Files'
    [void](New-Item -ItemType Junction -Path $junction -Value $targetOne)
    $junctionFirst=Get-FileHash -LiteralPath (Join-Path $junction $name)
    [IO.Directory]::Delete($junction)
    [void](New-Item -ItemType Junction -Path $junction -Value $targetTwo)
    $junctionSecond=Get-FileHash -LiteralPath (Join-Path $junction $name)
    [IO.Directory]::Delete($junction)
    @{sourceWriteBlocked=$sourceWriteBlocked;stagedWriteBlocked=$stagedWriteBlocked;reused=[object]::ReferenceEquals($first,$second);sourceHash=$first.Hash;stagedHash=$stagedHash.Hash;otherAlgorithm=(Get-FileHash -LiteralPath $retained -Algorithm SHA512).Hash;mutableChanged=($before.Hash -ne $after.Hash);junctionChanged=($junctionFirst.Hash -ne $junctionSecond.Hash)} | ConvertTo-Json -Compress
    return
    $previewJob=`;
    const source = readFileSync(join(root, 'tools/content-artifacts.ps1'), 'utf8').replace(
      /\r\n/g,
      '\n',
    );
    assert.ok(source.includes('try{\n    $previewJob='));
    writeFileSync(helper, source.replace('try{\n    $previewJob=', probe));
    const result = await contentArtifacts(
      root,
      {
        mode: 'preview',
        build,
        recipe: build.recipe,
        release: build.release,
        settings: build.settings,
        dataDir: dir,
        scratch,
      },
      60000,
      {
        spawnProcess: (command, args, options) =>
          spawn(command, [...args.slice(0, -1), helper], options),
      },
    );
    assert.equal(
      result.sourceWriteBlocked,
      true,
      'retained bytes must stay immutable while a hash can be reused',
    );
    assert.equal(
      result.stagedWriteBlocked,
      true,
      'each copied installer must acquire its own read lock',
    );
    assert.equal(result.reused, true, 'repeated SHA256 requests must reuse the computed result');
    const installer = join(build.sourcePath, 'Files', 'Installer.' + build.release.type);
    const original = readFileSync(installer);
    assert.equal(
      result.sourceHash.toLowerCase(),
      createHash('sha256').update(original).digest('hex'),
    );
    assert.equal(
      result.stagedHash.toLowerCase(),
      createHash('sha256').update('Different copied bytes').digest('hex'),
    );
    assert.equal(
      result.otherAlgorithm.toLowerCase(),
      createHash('sha512').update(original).digest('hex'),
    );
    assert.equal(result.mutableChanged, true, 'generated scripts must be rehashed after changes');
    assert.equal(
      result.junctionChanged,
      true,
      'a replaced ancestor junction must never reuse the old file hash',
    );
    assert.equal(existsSync(scratch), false);
    writeFileSync(installer, original);
  },
);
