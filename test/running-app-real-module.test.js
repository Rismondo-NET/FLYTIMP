import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';
import { writeFileSync } from 'node:fs';

function nativeEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  env.PSModulePath = join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32/WindowsPowerShell/v1.0/Modules',
  );
  return env;
}

test('real discovery definitions bind to pinned PSADT 4.1.8 without a session or UI', () => {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve('test/running-app-real-module-fixture.ps1'),
      '-Root',
      resolve('.'),
      '-Output',
      tempDir('running-real-module-'),
    ],
    { env: nativeEnvironment(), windowsHide: true, encoding: 'utf8', timeout: 45000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const evidence = JSON.parse(result.stdout.trim());
  assert.equal(evidence.moduleVersion, '4.1.8');
  assert.match(evidence.powershell, /^5\.1\./);
  assert.equal(evidence.discoveryCount, 1);
  assert.equal(evidence.rawDiscoveryType, 'System.Management.Automation.PSObject');
  assert.equal(evidence.secondCheck, true);
  assert.equal(evidence.explicitJson, true);
  assert.equal(evidence.explicitWrapped, true);
  assert.equal(evidence.nativeRunningCount, 1);
  assert.deepEqual(evidence.bindings, [
    'Get-ADTRunningProcesses:PSADT.ProcessManagement.ProcessDefinition[]',
    'Block-ADTAppExecution:PSADT.ProcessManagement.ProcessDefinition[]',
    'Show-ADTInstallationWelcome:PSADT.ProcessManagement.ProcessDefinition[]',
  ]);
});

test('all factory process-definition boundaries use the helper, including new call sites', () => {
  const extra = tempDir('running-boundary-');
  const bypasses = [
    'Get-ADTRunningProcesses -ProcessObjects $raw',
    'Block-ADTAppExecution -ProcessName $raw',
    '$newParams=@{CloseProcesses=$raw}; Show-ADTInstallationWelcome @newParams',
    "'Get-ADTRunningProcesses -ProcessObjects $raw'",
    'Get-ADTRunningProcesses $raw',
    'Get-ADTRunningProcesses -ErrorAction Stop $raw',
    'PSAppDeployToolkit\\Get-ADTRunningProcesses -ProcessObjects $raw',
    'Get-ADTRunningProcesses -ProcessObjects @(ConvertTo-FactoryProcessDefinition $safe; $raw)',
    '$p=@{CloseProcesses=@(ConvertTo-FactoryProcessDefinition $safe)}; $p.CloseProcesses=$raw; Show-ADTInstallationWelcome @p',
    "$p=@{CloseProcesses=@(ConvertTo-FactoryProcessDefinition $safe)}; $p['CloseProcesses']=$raw; Show-ADTInstallationWelcome @p",
    '$p=@{CloseProcesses=@(ConvertTo-FactoryProcessDefinition $safe)}; $p=$raw; Show-ADTInstallationWelcome @p',
    "'Open-ADTSession -AppProcessesToClose $raw'",
    '$p=if($condition){$raw}else{@{CloseProcesses=@(ConvertTo-FactoryProcessDefinition $safe)}}; Show-ADTInstallationWelcome @p',
  ];
  bypasses.forEach((source, index) => writeFileSync(join(extra, `bypass-${index}.ps1`), source));
  const current = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve('test/running-app-boundary-conformance-fixture.ps1'),
      '-Root',
      resolve('.'),
      '-RejectedSources',
      extra,
    ],
    { env: nativeEnvironment(), windowsHide: true, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(current.status, 0, current.stderr || current.stdout);
  const evidence = JSON.parse(current.stdout.trim());
  assert.equal(evidence.moduleVersion, '4.1.8');
  assert.ok(evidence.checked >= 5);
  assert.equal(evidence.rejected, bypasses.length);
});

test('factory ADT argument shapes bind to native parameter metadata without executing command bodies', () => {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve('test/running-app-binding-sweep-fixture.ps1'),
      '-Root',
      resolve('.'),
    ],
    { env: nativeEnvironment(), windowsHide: true, encoding: 'utf8', timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const evidence = JSON.parse(result.stdout.trim());
  assert.equal(evidence.moduleVersion, '4.1.8');
  assert.equal(evidence.bindings.length, 29);
  assert.equal(evidence.sessionConversions, 15);
  assert.equal(evidence.nativeFilename, 'fixturename');
});
