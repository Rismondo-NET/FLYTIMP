import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

test(
  'Windows PowerShell runner retains actual child exit codes for absent, detected and failed actions',
  { skip: process.platform !== 'win32' },
  () => {
    const directory = tempDir('factory-runner-process-');
    try {
      const script = join(directory, 'check.ps1'),
        target = resolve('powershell/Invoke-VMValidation.ps1').replaceAll("'", "''");
      writeFileSync(
        script,
        `$ErrorActionPreference='Stop'
$root=$PSScriptRoot
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile('${target}',[ref]$tokens,[ref]$errors)
if($errors.Count){throw ($errors|Out-String)}
foreach($name in @('Execute','Test-GeneratedValidationResult')){$f=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true);Invoke-Expression $f.Extent.Text}
$exe="$env:SystemRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
$absent=Execute $exe @('-NoProfile','-NonInteractive','-Command','exit 1') 'absent'
if($absent.exitCode -ne 1 -or (Test-GeneratedValidationResult 'detect' $absent) -ne $false){throw 'Actual absence exit code was lost'}
$detected=Execute $exe @('-NoProfile','-NonInteractive','-Command',"Write-Output '1.2.3'; exit 0") 'detected'
if($detected.exitCode -ne 0 -or (Test-GeneratedValidationResult 'detect' $detected) -ne $true){throw 'Actual detection exit code was lost'}
$errorDetected=Execute $exe @('-NoProfile','-NonInteractive','-Command',"Write-Output 'Installed'; [Console]::Error.WriteLine('inventory failed'); exit 0") 'mixed'
$rejected=$false
try{$null=Test-GeneratedValidationResult 'detect' $errorDetected}catch{$rejected=$_.Exception.Message -like '*standard error*'}
if(-not $rejected){throw 'Mixed detection output must fail readiness'}
$failed=Execute $exe @('-NoProfile','-NonInteractive','-Command','exit 42') 'failed'
if($failed.exitCode -ne 42){throw 'Failure exit code was lost'}
`,
      );
      const result = spawnSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
        { encoding: 'utf8', windowsHide: true, timeout: 60000 },
      );
      assert.equal(result.status, 0, result.stderr + result.stdout);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
