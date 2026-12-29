import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { tempDir } from './temp.js';
import { fullMutationsEnabled } from './mutation-selection.js';

export function rollbackPremiseReason(p) {
  if (p.platform !== 'win32') return 'Rollback fixture requires Windows ACLs';
  if (
    !/^S-1-5-21-\d+-\d+-\d+-\d+$/.test(p.sid) ||
    Number(p.sid.split('-').at(-1)) < 1000 ||
    !p.interactive
  )
    return 'Rollback fixture requires an ordinary interactive local/domain account (S-1-5-21, RID >=1000); service identities are unsupported';
  if (!p.tempWritable) return 'Rollback fixture tempDir is not writable';
  return '';
}

// This prerequisite check must not invoke the implementation under test: a broken
// shipped guard must fail its fixture instead of deciding that fixture should skip.
export const rollbackPremiseScript = `param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$sid=$identity.User.Value
$groups=@($identity.Groups | ForEach-Object {$_.Value})
$interactive=([Diagnostics.Process]::GetCurrentProcess().SessionId -gt 0) -and ($groups -contains 'S-1-5-4' -or $groups -contains 'S-1-5-14')
if($sid -notmatch '^S-1-5-21-\\d+-\\d+-\\d+-\\d+$' -or [uint64]($sid.Split('-')[-1]) -lt 1000 -or -not $interactive){@{platform='win32';sid=$sid;interactive=$interactive;tempWritable=$false} | ConvertTo-Json -Compress;exit 0}
$writable=$false
try{[IO.File]::WriteAllText((Join-Path $Scratch 'write-probe'),'probe');$writable=[IO.File]::ReadAllText((Join-Path $Scratch 'write-probe')) -ceq 'probe'}catch [UnauthorizedAccessException]{}catch [IO.IOException]{}
@{platform='win32';sid=$sid;interactive=$interactive;tempWritable=$writable} | ConvertTo-Json -Compress
`;

// Only the distinct read-only stock-folder checks need these OS ACL assumptions.
// Hermetic storage, pin and restore fixtures never depend on their result.
export const rollbackStockPremiseScript = `param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
$trusted=@('S-1-5-18','S-1-5-32-544','S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
$unsafe=[long][Security.AccessControl.FileSystemRights]'WriteData,WriteExtendedAttributes,WriteAttributes,DeleteSubdirectoriesAndFiles,Delete,ChangePermissions,TakeOwnership'
$unsafe=$unsafe -bor 0x50000000
function Test-ProbeStockAncestorAcl([string]$Path){
    $current=$Path
    while($current){
        if([IO.Directory]::Exists($current)){
            try{$acl=[IO.Directory]::GetAccessControl($current)}catch [UnauthorizedAccessException]{return $false}
            if($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted){return $false}
            foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])){
                if($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in $trusted -or ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)){continue}
                if(([long]$rule.FileSystemRights -band $unsafe) -ne 0){return $false}
            }
        }
        $current=[IO.Path]::GetDirectoryName($current)
    }
    $true
}
$programs=if($env:ProgramW6432){$env:ProgramW6432}else{$env:ProgramFiles}
$stock=(Test-ProbeStockAncestorAcl $programs) -and (Test-ProbeStockAncestorAcl $env:SystemRoot) -and -not (Test-ProbeStockAncestorAcl $env:ProgramData)
@{stockAcl=[bool]$stock} | ConvertTo-Json -Compress
`;

export function parseRollbackPremiseResult(result) {
  assert.equal(result.error, undefined, 'Rollback premise probe failed: ' + result.error?.message);
  assert.equal(result.status, 0, 'Rollback premise probe failed: ' + result.stdout + result.stderr);
  const premises = JSON.parse(result.stdout.trim());
  assert.equal(premises.platform, 'win32', 'Rollback premise probe returned an invalid platform');
  assert.equal(typeof premises.sid, 'string', 'Rollback premise probe returned no account SID');
  assert.match(
    premises.sid,
    /^S-\d+(?:-\d+)+$/,
    'Rollback premise probe returned an invalid account SID',
  );
  for (const key of ['interactive', 'tempWritable'])
    assert.equal(
      typeof premises[key],
      'boolean',
      'Rollback premise probe returned an invalid ' + key,
    );
  return premises;
}

export function readRollbackPremises(scratch, workspace = resolve('.')) {
  const probe = join(scratch, 'probe.ps1');
  writeFileSync(probe, rollbackPremiseScript);
  return parseRollbackPremiseResult(
    spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        probe,
        '-Workspace',
        workspace,
        '-Scratch',
        scratch,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    ),
  );
}

export function readRollbackStockPremises(scratch, workspace = resolve('.')) {
  const probe = join(scratch, 'probe-stock.ps1');
  writeFileSync(probe, rollbackStockPremiseScript);
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-File', probe, '-Workspace', workspace, '-Scratch', scratch],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(
    result.error,
    undefined,
    'Rollback stock premise probe failed: ' + result.error?.message,
  );
  assert.equal(
    result.status,
    0,
    'Rollback stock premise probe failed: ' + result.stdout + result.stderr,
  );
  const premises = JSON.parse(result.stdout.trim());
  assert.equal(
    typeof premises.stockAcl,
    'boolean',
    'Rollback stock premise probe returned an invalid stockAcl',
  );
  return premises;
}

let cachedStock;
export function requireRollbackStockPremises(t, injected, full = fullMutationsEnabled()) {
  if (cachedStock === undefined && !injected) {
    cachedStock =
      process.platform === 'win32' &&
      readRollbackStockPremises(tempDir('rollback-stock-premise-')).stockAcl;
  }
  if ((injected || { stockAcl: cachedStock }).stockAcl) return true;
  const reason =
    'Rollback stock-folder checks require stock Windows/Program Files/ProgramData ACL premises; hermetic core fixtures still run';
  if (full) throw new Error('FULL mutation tier requires rollback premises: ' + reason);
  t.skip(reason);
  return false;
}

let cached;
export function requireRollbackPremises(t, injected, full = fullMutationsEnabled()) {
  function unavailable(reason) {
    if (full) throw new Error('FULL mutation tier requires rollback premises: ' + reason);
    t.skip(reason);
    return false;
  }
  if (injected) {
    const reason = rollbackPremiseReason(injected);
    if (reason) {
      return unavailable(reason);
    }
    return true;
  }
  if (cached === undefined) {
    if (process.platform !== 'win32')
      cached = rollbackPremiseReason({ platform: process.platform });
    else {
      let scratch;
      try {
        scratch = tempDir('rollback-premise-');
      } catch (error) {
        if (!['EACCES', 'EPERM', 'EROFS', 'ENOENT'].includes(error.code)) throw error;
        cached = 'Rollback fixture tempDir is not writable';
        return unavailable(cached);
      }
      try {
        cached = rollbackPremiseReason(readRollbackPremises(scratch));
      } catch (error) {
        if (!['EACCES', 'EPERM', 'EROFS', 'ENOENT'].includes(error.code)) throw error;
        cached = 'Rollback fixture tempDir is not writable';
        return unavailable(cached);
      }
    }
  }
  if (cached) {
    return unavailable(cached);
  }
  return true;
}
