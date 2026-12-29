import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

test(
  'Windows extraction rejects unsafe ZIP entries before creating staging files',
  { skip: process.platform !== 'win32' },
  () => {
    const directory = tempDir('flytimp-archives-');
    const script = join(directory, 'check.ps1');
    writeFileSync(
      script,
      `param($Directory,$Extractor)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$cases=@(@{Name='valid';Entries=@('server/index.js','package.json')},@{Name='traversal';Entries=@('server/index.js','../escape.txt')},@{Name='duplicate';Entries=@('server/a.js','SERVER/A.js')},@{Name='symlink';Entries=@('server/link')},@{Name='private';Entries=@('data/private/key')},@{Name='device';Entries=@('server/CON.txt')})
foreach($case in $cases){
  $archive=Join-Path $Directory ($case.Name+'.zip')
  $zip=[IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create)
  try{foreach($name in $case.Entries){$entry=$zip.CreateEntry($name);if($case.Name -eq 'symlink'){$entry.ExternalAttributes=-1577123840};$writer=New-Object IO.StreamWriter($entry.Open());$writer.Write('fixture');$writer.Dispose()}}finally{$zip.Dispose()}
  $destination=Join-Path $Directory $case.Name
  $rejected=$false;try{& $Extractor -Archive $archive -Destination $destination}catch{$rejected=$true}
  if($case.Name -eq 'valid'){if($rejected){throw 'Valid archive rejected'}}elseif(-not $rejected -or (Test-Path -LiteralPath $destination)){throw ('Unsafe archive was extracted: '+$case.Name)}
}
`,
    );
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        script,
        directory,
        resolve('powershell/Expand-PlatformRelease.ps1'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(readFileSync(join(directory, 'valid/server/index.js'), 'utf8'), 'fixture');
    assert.equal(existsSync(join(directory, 'escape.txt')), false);
  },
);
