import test from 'node:test';
import {
  requireRollbackPremises,
  requireRollbackStockPremises,
} from './running-app-rollback-premises.js';
import { selectMutations } from './mutation-selection.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';
import { rollbackTempDir } from './running-app-rollback-temp.js';

const cases = [
  [
    'use writable stock storage ancestors',
    'security-stock',
    [
      [
        'function Get-FactoryRollbackArea {',
        "function Get-FactoryRollbackArea {return (Join-Path $env:ProgramData 'FLYTIMP\\Rollback');",
      ],
    ],
    'ROLLBACK_STOCK_STORAGE_ANCESTORS_BLOCKED',
  ],
  [
    'bypass real ancestor security',
    'security-stock',
    [
      [
        'function Test-FactoryRollbackRootSecurity([string]$Path){',
        'function Test-FactoryRollbackRootSecurity([string]$Path){return $true;',
      ],
    ],
    'ROLLBACK_WRITABLE_ANCESTOR_ACCEPTED',
  ],
  [
    'accept an untrusted area owner',
    'security',
    [['-or $Security.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted', '']],
    'ROLLBACK_UNTRUSTED_OWNER_ACCEPTED',
  ],
  [
    'bypass the real pin check',
    'security',
    [
      [
        'function Test-FactoryRollbackPins($Pins){',
        'function Test-FactoryRollbackPins($Pins){return $true;',
      ],
    ],
    'ROLLBACK_UNSAFE_PIN_CHECK_BYPASSED',
  ],
  [
    'bypass the real trust callback',
    'security',
    [['param($Acl) Test-FactoryRollbackDirectoryAcl $Acl', 'param($Acl) $true']],
    'ROLLBACK_TRUST_CALLBACK_BYPASSED',
  ],
  [
    'accept Users-writable storage',
    'security',
    [
      [
        "if($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted)",
        'if($false)',
      ],
    ],
    'ROLLBACK_USERS_WRITABLE_AREA_ACCEPTED',
  ],
  [
    'unsafe precreation reclamation follows redirect',
    'security',
    [
      [
        'if(-not (Test-FactoryRunningSafePath $Path)){return $false}',
        'if(-not (Test-FactoryRunningSafePath $Path)){foreach($file in [IO.Directory]::GetFiles($Path)){[IO.File]::Delete($file)};return $false}',
      ],
    ],
    'ROLLBACK_UNSAFE_PRECREATION_RECLAIMED',
  ],
  [
    'restore into a different registered version',
    'leftover',
    [['if($Context.verifyRegistration -and $failed)', 'if($false)']],
    'ROLLBACK_STALE_VERSION_FILES_INJECTED',
  ],
  [
    'reject guarded nested roots',
    'nested',
    [
      [
        '$outer=@();foreach',
        "if($roots.Count -gt 1){throw 'overlapping-roots'};$outer=@();foreach",
      ],
    ],
    'ROLLBACK_NESTED_ROOTS_DISABLED_PROTECTION',
  ],
  [
    'deny application writers during copy',
    'writer',
    [['directory?3u:7u', 'directory?3u:1u']],
    'ROLLBACK_WRITABLE_FILE_NOT_COPIED',
  ],
  [
    'abort all copies on an unreadable non-executable',
    'writer',
    [
      [
        "if($_.Exception.Message -eq 'time-budget' -or $entry.path -match '(?i)\\.exe$' -or $knownExecutables -icontains [IO.Path]::GetFileName($entry.path))",
        'if($true)',
      ],
    ],
    'ROLLBACK_WRITER_DISABLED_SNAPSHOT',
  ],
  [
    'rebuild the root guard for every file',
    'capacity',
    [
      [
        'foreach($entry in $inventory.files){',
        'foreach($entry in $inventory.files){$null=New-FactoryRunningRootGuard;',
      ],
    ],
    'ROLLBACK_GUARD_REBUILT_PER_FILE',
  ],
  [
    'ignore a missing known main executable',
    'writer',
    [["throw 'required-executable-missing'", '']],
    'ROLLBACK_MISSING_MAIN_ACCEPTED',
  ],
  [
    'turn a healthy in-use failure into an error',
    'damage-none',
    [
      [
        'if(-not $Damage -or $Damage.damaged -or -not $Damage.complete -or $repairIncomplete)',
        'if($true)',
      ],
    ],
    'DAMAGE_EXIT_none',
    'logging',
  ],
  [
    'turn a verified repair into an error',
    'damage-repaired',
    [
      [
        'if(-not $Damage -or $Damage.damaged -or -not $Damage.complete -or $repairIncomplete)',
        'if($true)',
      ],
    ],
    'DAMAGE_EXIT_repaired',
    'logging',
  ],
  [
    'hide damage after skipped snapshot',
    'damage-skipped',
    [
      [
        'if(-not $Damage -or $Damage.damaged -or -not $Damage.complete -or $repairIncomplete)',
        'if($false)',
      ],
    ],
    'DAMAGE_EXIT_skipped',
    'logging',
  ],
  [
    'hide damage after failed restore',
    'damage-failed',
    [
      [
        'if(-not $Damage -or $Damage.damaged -or -not $Damage.complete -or $repairIncomplete)',
        'if($false)',
      ],
    ],
    'DAMAGE_EXIT_failed',
    'logging',
  ],
  [
    'lose snapshot-independent damage assessment',
    'damage-without-snapshot',
    [
      [
        'function Test-FactoryRollbackDamage($Facts){',
        'function Test-FactoryRollbackDamage($Facts){return @{damaged=$false;complete=$true};',
      ],
    ],
    'DAMAGE_EXIT_without-snapshot',
  ],
  [
    'wait when damage facts are unavailable',
    'damage-unknown',
    [[' -or -not $Damage.complete', '']],
    'DAMAGE_EXIT_unknown',
    'logging',
  ],
  [
    'ignore file-count deletion damage',
    'damage-count-only',
    [
      [
        'if($Facts.count -gt 0 -and $after.complete -and $after.count*4 -le $Facts.count*3)',
        'if($false)',
      ],
    ],
    'DAMAGE_EXIT_count-only',
  ],
  [
    'ignore vanished registration damage',
    'damage-registration-only',
    [['$result.missingRegistration++;$result.damaged=$true', '$result.missingRegistration++']],
    'DAMAGE_EXIT_registration-only',
  ],
  [
    'ignore missing executable damage',
    'damage-executable-only',
    [['$result.missingExecutables++;$result.damaged=$true', '$result.missingExecutables++']],
    'DAMAGE_EXIT_executable-only',
  ],
  [
    'do not learn unrepaired conflicts',
    'damage-skipped',
    [['Save-FactoryInstallerConflict $policy $match', '$null']],
    'DAMAGE_LEARNING_skipped',
    'logging',
  ],
  [
    'hide native damage from the failed marker',
    'damage-skipped',
    [
      ['if($code -in @(1618,1602,', 'if($code -in @(5,1618,1602,'],
      ['if(-not $damagedNative)', 'if($true)'],
    ],
    'DAMAGE_MARKER_skipped',
    'update',
  ],
  [
    'ignore the engine native exit class',
    'cause-inno',
    [['if($rule.exitCodes -notcontains $ExitCode)', 'if($false)']],
    'CAUSE_INNO_WRONG_EXIT_MATCHED',
    'logging',
  ],
  [
    'accept a successful retry as the fatal cause',
    'cause-inno',
    [['if($Rule.terminal){', 'if($false){']],
    'CAUSE_INNO_SUCCESSFUL_RETRY_MATCHED',
    'logging',
  ],
  [
    'accept MSI reboot scheduling as fatal in-use',
    'cause-msi',
    [
      [
        'function Test-FactoryInstallerFailureContext([string]$Body,$Rule){',
        'function Test-FactoryInstallerFailureContext([string]$Body,$Rule){return $true;',
      ],
    ],
    'CAUSE_MSI_REBOOT_SCHEDULE_MATCHED',
    'logging',
  ],
  [
    'classify Burn cache failures without guarded evidence',
    'cause-burn',
    [['if($matchedRule.requireGuardedExecutable)', 'if($false)']],
    'CAUSE_BURN_CACHE_CLASSIFIED',
    'logging',
  ],
  [
    'learn an earlier resolved Inno delete',
    'cause-inno',
    [
      ['if(-not $matchedRule.terminal -and $item)', 'if($item)'],
      [
        '$executables=@($terminalExecutable | Where-Object {$_})',
        '$executables+=@($terminalExecutable | Where-Object {$_})',
      ],
    ],
    'CAUSE_INNO_LEARNED_NONCAUSAL_DELETE',
    'logging',
  ],
  [
    'hide damage through a custom retry mapping',
    'damage-skipped-retry',
    [['if(-not $damagedNative)', 'if($true)']],
    'DAMAGE_MARKER_skipped-retry',
    'update',
  ],
  [
    'ignore a known incomplete partial restore',
    'damage-partial',
    [[' -or $repairIncomplete', '']],
    'DAMAGE_EXIT_partial',
    'logging',
  ],
  [
    'hide the partial-restore damage fact',
    'damage-partial',
    [
      [
        'if($repairIncomplete -or ($Damage -and $Damage.damaged))',
        'if($Damage -and $Damage.damaged)',
      ],
    ],
    'DAMAGE_OUTCOME_partial',
    'logging',
  ],
];

test(
  'review round 1 mutations fail at their specific expected assertion',
  { timeout: 180000 },
  async (t) => {
    for (const [name, kind, replacements, assertion, sourceKind = 'rollback'] of selectMutations(
      cases,
      'running-app-review-round1-mutations.test',
    ))
      await t.test(name, (t) => {
        if (!kind.startsWith('cause-') && !requireRollbackPremises(t)) return;
        if (kind === 'security-stock' && !requireRollbackStockPremises(t)) return;
        const scratch = (
          kind.startsWith('security') || kind.startsWith('cause-') ? tempDir : rollbackTempDir
        )('review1-mutation-');
        const file =
          sourceKind === 'logging'
            ? 'InstallerLogging.ps1'
            : sourceKind === 'update'
              ? 'UpdateResilience.ps1'
              : 'RunningAppRollback.ps1';
        let source = readFileSync('powershell/' + file, 'utf8');
        for (const [from, to] of replacements) {
          assert.ok(source.includes(from), name + ': missing source target');
          source = source.replaceAll(from, () => to);
        }
        const helper = join(scratch, 'mutated.ps1');
        writeFileSync(helper, source);
        const fixture = kind.startsWith('security')
          ? 'running-app-rollback-security-fixture.ps1'
          : kind.startsWith('cause-')
            ? 'installer-failure-causality-fixture.ps1'
            : 'running-app-rollback-fixture.ps1';
        const args = [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          resolve('test/' + fixture),
          '-Workspace',
          resolve('.'),
          '-Scratch',
          scratch,
          sourceKind === 'update'
            ? '-UpdateHelper'
            : sourceKind === 'logging' && !kind.startsWith('cause-')
              ? '-Logger'
              : '-Helper',
          helper,
        ];
        if (kind.startsWith('cause-')) args.push('-Engine', kind.slice(6));
        else if (kind.startsWith('security'))
          args.push('-Case', kind === 'security-stock' ? 'stock' : 'core');
        else args.push('-Case', 'review-' + kind);
        const r = spawnSync('powershell.exe', args, {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 45000,
        });
        assert.equal(r.error, undefined, name + ': timeout/crash');
        assert.equal(r.status, 1, name + ': survived');
        assert.ok(
          (r.stdout + r.stderr).includes(assertion),
          name + ': expected ' + assertion + '\n' + r.stdout + r.stderr,
        );
        t.diagnostic(name + ': KILLED — ' + assertion);
      });
  },
);
