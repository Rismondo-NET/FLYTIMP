import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';
const ps = (file, args = []) =>
  spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );

test(
  'Intune upload handles Austrian and other locales through token checks, chunk upload and expiry refresh',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = tempDir('factory-upload-culture-');
    const result = ps(resolve('test/upload-culture-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      dir,
    ]);
    assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
    assert.match(result.stdout, /UPLOAD_CULTURE_CHECKS_PASSED/);
  },
);

test(
  'MSI build suffixes match three-field releases without accepting different versions or missing equal installs',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = tempDir('factory-msi-version-');
    const setup = ps(resolve('test/msi-version-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      dir,
    ]);
    assert.equal(setup.status, 0, setup.stdout + '\n' + setup.stderr);
    assert.match(setup.stdout, /MSI_VERSION_CHECKS_PASSED/);
    const expected = [
      ['False', 1],
      ['True', 1],
      ['False', 0],
      ['False', 0],
      ['False', 0],
    ];
    expected.forEach(([required, detected], i) => {
      const detection = ps(join(dir, `detect-${i}.ps1`)),
        requirement = ps(join(dir, `require-${i}.ps1`));
      assert.equal(detection.status, detected, `detect case ${i}: ${detection.stderr}`);
      assert.equal(detection.stdout.trim(), detected === 0 ? 'Installed' : '');
      assert.equal(requirement.status, 0, requirement.stderr);
      assert.equal(requirement.stdout.trim(), required, `require case ${i}`);
    });
  },
);

test(
  'MSI wrappers use application version detection and an explicit uninstaller',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = tempDir('factory-msi-wrapper-');
    const setup = ps(resolve('test/msi-wrapper-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      dir,
    ]);
    assert.equal(setup.status, 0, setup.stdout + '\n' + setup.stderr);
    assert.match(setup.stdout, /MSI_WRAPPER_CHECKS_PASSED/);
    const detected = ps(join(dir, 'Detect.ps1')),
      required = ps(join(dir, 'Require.ps1'));
    assert.equal(detected.status, 0, detected.stderr);
    assert.equal(detected.stdout.trim(), 'Installed');
    assert.equal(detected.stderr, '');
    assert.equal(required.status, 0, required.stderr);
    assert.equal(required.stdout.trim(), 'False');
    assert.equal(required.stderr, '');
  },
);
test(
  'generated Intune scripts evaluate absent, older, same, newer, mixed and unreadable versions',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = tempDir('factory-detection-'),
      prepare = join(dir, 'prepare.ps1');
    writeFileSync(
      prepare,
      `. '${resolve('powershell/Factory.Core.ps1').replaceAll("'", "''")}'\n$cases=@(@(),@('1.1'),@('1.2'),@('1.2.0.0'),@('1.3'),@('1.1','1.3'),@('1.1','1.2'),@('unknown'),@('1.1','unknown'))\n$i=0;foreach($versions in $cases){$query='$versions = @('+(@($versions | ForEach-Object {Quote-PS $_}) -join ',')+')';$rules=New-FactoryVersionRules $query '1.2.0';$rules | ConvertTo-Json | Set-Content (Join-Path $PSScriptRoot ('case-'+$i+'.json')) -Encoding UTF8;$i++}\n$query=Get-FactoryVersionQuery @{detectionRegistryKey='SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ManualApp';detectionPath='C:\\Program Files\\ManualApp';detectionFile='app.exe'} @{UpgradeCode='{12345678-1234-1234-1234-123456789012}'}\nSet-Content (Join-Path $PSScriptRoot 'query.txt') $query\n`,
    );
    const setup = ps(prepare);
    assert.equal(setup.status, 0, setup.stderr || setup.stdout);
    const expected = [
      ['False', 1],
      ['True', 1],
      ['False', 0],
      ['False', 0],
      ['False', 0],
      ['False', 0],
      ['False', 0],
      ['False', 1],
      ['True', 1], // the unreadable sibling cannot mask a verified older install
    ];
    expected.forEach(([required, detected], i) => {
      const rules = JSON.parse(
        readFileSync(join(dir, `case-${i}.json`), 'utf8').replace(/^\uFEFF/, ''),
      );
      for (const [kind, stdout, code] of [
        ['requirement', required, 0],
        ['detection', detected === 0 ? 'Installed' : '', detected],
      ]) {
        const path = join(dir, `${kind}-${i}.ps1`);
        writeFileSync(path, '\uFEFF' + rules[kind]);
        const result = ps(path);
        assert.equal(result.status, code, `${kind} case ${i}: ${result.stderr}`);
        assert.equal(result.stdout.trim(), stdout, `${kind} case ${i}`);
        assert.equal(result.stderr, '');
      }
    });
    const query = readFileSync(join(dir, 'query.txt'), 'utf8');
    assert.match(query, /RelatedProducts/);
    assert.match(query, /Get-ItemProperty/);
    assert.match(query, /GetVersionInfo/);
    assert.doesNotMatch(query, /Win32_Product/);
    // Execute the generated registry probe with a simulated machine-wide manual install.
    const manual = join(dir, 'manual.ps1');
    writeFileSync(
      manual,
      `. '${resolve('powershell/Factory.Core.ps1').replaceAll("'", "''")}'
$q=Get-FactoryVersionQuery @{detectionRegistryKey='SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ManualApp'} $null
$r=New-FactoryVersionRules $q '2.0'
$mock=@'
function Test-Path { return $true }
function Get-ItemProperty { @{DisplayVersion='1.0'} }
'@
Set-Content (Join-Path $PSScriptRoot 'manual-rule.ps1') ($mock+[Environment]::NewLine+$r.requirement) -Encoding UTF8`,
    );
    assert.equal(ps(manual).status, 0);
    const manualResult = ps(join(dir, 'manual-rule.ps1'));
    assert.equal(manualResult.status, 0);
    assert.equal(manualResult.stdout.trim(), 'True');
  },
);
test(
  'PowerShell signing rejects invalid certificates, missing timestamps and tampered scripts',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = tempDir('factory-code-signing-');
    const result = ps(resolve('test/signing-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      dir,
    ]);
    assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
    assert.match(result.stdout, /SIGNING_CHECKS_PASSED/);
  },
);

test(
  'installer trust distinguishes publisher mismatches, enforces integrity and rejects incomplete EXE recipes before download',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = tempDir('factory-installer-trust-');
    const result = ps(resolve('test/installer-trust-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      dir,
    ]);
    assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
    assert.match(result.stdout, /INSTALLER_TRUST_CHECKS_PASSED/);
  },
);
