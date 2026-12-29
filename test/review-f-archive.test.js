import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';
test('F6 failed download or hash verification preserves the working runtime file; a verified download replaces it', () => {
  const dir = tempDir('review-f-archive-'),
    script = join(dir, 'fixture.ps1');
  writeFileSync(
    script,
    `param($Root,$Scratch)
$ErrorActionPreference='Stop';foreach($module in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management')){Import-Module (Join-Path $PSHOME ('Modules/'+$module)) -Force};. (Join-Path $Root 'powershell/RuntimeIntegrity.ps1')
$path=Join-Path $Scratch 'IntuneWinAppUtil.exe';$good=Join-Path $Scratch 'expected';[IO.File]::WriteAllText($good,'new-reviewed');$hash=(Get-FileHash $good).Hash
foreach($mode in @('network','hash','success')){
 [IO.File]::WriteAllText($path,'working-copy')
 function Invoke-WebRequest {param($Uri,$OutFile,[switch]$UseBasicParsing) if([IO.File]::ReadAllText($path) -ne 'working-copy'){throw 'Working copy removed before download'};if($mode -eq 'network'){throw 'network unavailable'};[IO.File]::WriteAllText($OutFile,$(if($mode -eq 'hash'){'unverified'}else{'new-reviewed'}))}
 $failed=$false;try{Get-FactoryPinnedArchive $path 'https://fixture.invalid/tool' $hash}catch{$failed=$true;$failure=$_}
 if($failed -ne ($mode -ne 'success')){throw ('Wrong download outcome: '+$mode+' '+$failure)}
 if([IO.File]::ReadAllText($path) -ne $(if($mode -eq 'success'){'new-reviewed'}else{'working-copy'})){throw 'Working file lost'}
 if(@(Get-ChildItem $Scratch -Filter '*.download-*').Count){throw 'Download temporary file leaked'}
}`,
  );
  const r = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-File', script, resolve('.'), dir],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
