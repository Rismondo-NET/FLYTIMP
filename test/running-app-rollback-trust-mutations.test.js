import test from 'node:test';
import { requireRollbackPremises } from './running-app-rollback-premises.js';
import { selectMutations } from './mutation-selection.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { rollbackTempDir } from './running-app-rollback-temp.js';

const callback =
  'function Get-FactoryRollbackTrustCallback {[Func[Security.AccessControl.DirectorySecurity,bool]]{param($Acl) Test-FactoryRollbackDirectoryAcl $Acl}}';
const pinCheck =
  'function Test-FactoryRollbackPins($Pins){foreach($acl in $Pins.Security()){if(-not (Test-FactoryRollbackDirectoryAcl $acl)){return $false}};$true}';
const cases = [
  [
    'drop the native pin trust callback',
    'full',
    '[Factory.RollbackIo]::Pin($Target,$Create,(Get-FactoryRollbackTrustCallback),$security,$boundary)',
    '[Factory.RollbackIo]::Pin($Target,$Create,$null,$security,$boundary)',
    'TRUST_CALLBACK_DROPPED',
  ],
  [
    'drop cached-pin validation',
    'cached',
    "if(-not (Test-FactoryRollbackPins $pins)){$pins.Dispose();throw 'root-changed'}",
    "if($false){$pins.Dispose();throw 'root-changed'}",
    'TRUST_CACHED_PIN_CHECK_DROPPED',
  ],
  [
    'make the trust delegate always allow',
    'full',
    callback,
    'function Get-FactoryRollbackTrustCallback {[Func[Security.AccessControl.DirectorySecurity,bool]]{param($Acl) $true}}',
    'TRUST_CALLBACK_ACL_NOT_CHECKED',
  ],
  [
    'make the trust factory return true',
    'full',
    callback,
    'function Get-FactoryRollbackTrustCallback {$true}',
    'TRUST_CALLBACK_NOT_DELEGATE',
  ],
  [
    'make pin validation always allow',
    'cached',
    pinCheck,
    'function Test-FactoryRollbackPins($Pins){$true}',
    'TRUST_CACHED_PIN_RESULT_IGNORED',
  ],
  [
    'make native pin creation return true',
    'full',
    /\nfunction New-FactoryRollbackPins\([\s\S]*?\n}\nfunction Get-FactoryRollbackCachedPins/,
    '\nfunction New-FactoryRollbackPins([string]$Target,[bool]$Create,[switch]$Protect){$true}\nfunction Get-FactoryRollbackCachedPins',
    'TRUST_PIN_HANDLE_NOT_RETURNED',
  ],
  [
    'make the cached helper return true',
    'cached',
    /\nfunction Get-FactoryRollbackCachedPins\([\s\S]*?\n}\nfunction Protect-FactoryRollbackExistingParent/,
    '\nfunction Get-FactoryRollbackCachedPins([string]$Target,[bool]$Create,$Cache){$true}\nfunction Protect-FactoryRollbackExistingParent',
    'TRUST_CACHED_PIN_CHECK_DROPPED',
  ],
  [
    'make directory ACL validation always allow',
    'negative',
    /\nfunction Test-FactoryRollbackDirectoryAcl\([\s\S]*?\n}\nfunction Test-FactoryRollbackPins/,
    '\nfunction Test-FactoryRollbackDirectoryAcl($Acl){$true}\nfunction Test-FactoryRollbackPins',
    'TRUST_NEGATIVE_ANCESTOR-WRITE_ACCEPTED',
  ],
  [
    'retain partial trust from an invalid SID list',
    'seam',
    "}catch{[void](Write-ADTLogEntry -Message 'FACTORY_ROLLBACK_TEST_OWNER_SEAM_REJECTED' -Severity 2)}",
    "}catch{$trusted+=$accepted;[void](Write-ADTLogEntry -Message 'FACTORY_ROLLBACK_TEST_OWNER_SEAM_REJECTED' -Severity 2)}",
    'TRUST_SEAM_BAD_SID_ACCEPTED',
  ],
  [
    'allow a reserved account-domain group SID',
    'seam',
    " -or [uint64]($sid.Value.Split('-')[-1]) -lt 1000",
    '',
    'TRUST_SEAM_BAD_SID_ACCEPTED',
  ],
  [
    'allow an environment variable to enable trust',
    'seam',
    "$seam=Get-Variable -Scope Script -Name 'FactoryRollbackTestTrustedOwnerSids' -ErrorAction SilentlyContinue",
    "$seam=Get-Variable -Scope Script -Name 'FactoryRollbackTestTrustedOwnerSids' -ErrorAction SilentlyContinue\n    if(-not $seam -and $env:FactoryRollbackTestTrustedOwnerSids){$seam=@{Value=@($env:FactoryRollbackTestTrustedOwnerSids)}}",
    'TRUST_SEAM_EXTERNAL_INPUT_ACCEPTED',
  ],
];
test('real trust and pin mutations die at the specific delegation or refusal assertion', async (t) => {
  const source = readFileSync('powershell/RunningAppRollback.ps1', 'utf8');
  for (const [name, scenario, from, to, expected] of selectMutations(
    cases,
    'running-app-rollback-trust-mutations.test',
  ))
    await t.test(name, (t) => {
      if (!requireRollbackPremises(t)) return;
      if (typeof from === 'string') assert.ok(source.includes(from), name + ': missing target');
      else assert.ok(from.test(source), name + ': missing target');
      const scratch = rollbackTempDir('rollback-trust-mutation-');
      const helper = join(scratch, 'RunningAppRollback.ps1');
      writeFileSync(
        helper,
        source.replace(from, () => to),
      );
      const r = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          resolve('test/running-app-rollback-fixture.ps1'),
          '-Workspace',
          resolve('.'),
          '-Scratch',
          scratch,
          '-Helper',
          helper,
          '-Case',
          'trust-' + scenario,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 45000 },
      );
      assert.equal(r.status, 1, name + ': survived');
      assert.ok(
        (r.stdout + r.stderr).includes(expected),
        name + ': expected ' + expected + '\n' + r.stdout + r.stderr,
      );
      t.diagnostic(name + ': KILLED — ' + expected);
    });
});
