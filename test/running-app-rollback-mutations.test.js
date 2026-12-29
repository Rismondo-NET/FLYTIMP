import test from 'node:test';
import './powershell.js';
import { requireRollbackPremises } from './running-app-rollback-premises.js';
import { selectMutations } from './mutation-selection.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { rollbackTempDir as tempDir } from './running-app-rollback-temp.js';

const cases = [
  [
    'overwrite surviving files',
    'rollback',
    [
      ['if($state -ne 1){$missing.Add($entry)}', 'if($true){$missing.Add($entry)}'],
      [
        'if([IO.File]::Exists($target)){continue}',
        'if([IO.File]::Exists($target)){[IO.File]::Delete($target)}',
      ],
    ],
    'ROLLBACK_EXISTING_OVERWRITTEN',
  ],
  [
    'ignore snapshot hashes',
    'rollback',
    [
      ["throw 'hash-mismatch'", '$null'],
      ['throw new IOException("hash-mismatch");', '{}'],
    ],
    'ROLLBACK_HASH_CHECK_SKIPPED',
  ],
  [
    'snapshot per-user installs',
    'rollback',
    [["$policy.context -ne 'system'", "$policy.context -eq 'never'"]],
    'ROLLBACK_PER_USER_SNAPSHOTTED',
  ],
  [
    'snapshot MSI',
    'rollback',
    [
      [
        "$enginePolicy[0].rollbackClass -cne 'non-transactional-exe'",
        "$enginePolicy[0].rollbackClass -cnotin @('non-transactional-exe','transactional-msi')",
      ],
    ],
    'ROLLBACK_MSI_SNAPSHOTTED',
  ],
  [
    'ignore byte cap',
    'rollback',
    [['if($total -gt $Limits.Bytes)', 'if($false)']],
    'ROLLBACK_CAP_OFF_BEHAVIOR_CHANGED',
  ],
  [
    'ignore file count cap',
    'rollback',
    [['if($files.Count -ge $Limits.Files)', 'if($false)']],
    'ROLLBACK_FILE_CAP_IGNORED',
  ],
  [
    'ignore depth cap',
    'rollback',
    [['if($directory.depth+1 -gt $Limits.Depth)', 'if($false)']],
    'ROLLBACK_DEPTH_CAP_IGNORED',
  ],
  [
    'ignore single-file cap',
    'rollback',
    [['if($entry.Length -gt $Limits.FileBytes)', 'if($false)']],
    'ROLLBACK_SINGLE_FILE_CAP_IGNORED',
  ],
  [
    'ignore disk reserve',
    'rollback',
    [['if((Get-FactoryRollbackFreeSpace $area) -lt (2*$required+$limits.Reserve))', 'if($false)']],
    'ROLLBACK_FREE_SPACE_IGNORED',
  ],
  [
    'retain successful snapshot',
    'rollback',
    [
      [
        'if($Succeeded -or ($Context.restoreVerified=(Restore-FactoryRollbackSnapshot $Context $ExitCode)))',
        'if(-not $Succeeded -and (Restore-FactoryRollbackSnapshot $Context $ExitCode))',
      ],
    ],
    'ROLLBACK_SUCCESS_NOT_CLEANED',
  ],
  [
    'mask failed installer exit',
    'logging',
    [
      [
        'Complete-FactoryNativeInstallerFailure $failure $nativeLog $Engine $Action',
        'Close-ADTSession -ExitCode 0',
      ],
    ],
    'ROLLBACK_NATIVE_EXIT_CHANGED',
  ],
  [
    'overwrite existing registration',
    'rollback',
    [
      ['if(-not $key){$gone+=@($registration)}', 'if($true){$gone+=@($registration)}'],
      [
        '$key=$base.OpenSubKey($path,$false);if($key){continue}',
        '$key=$base.OpenSubKey($path,$false);if($key){$key.Dispose();$key=$null}',
      ],
      [
        'if(disposition!=1){handle.Dispose();return null;}',
        'if(disposition<0){handle.Dispose();return null;}',
      ],
    ],
    'ROLLBACK_EXISTING_REGISTRATION_OVERWRITTEN',
  ],
  [
    'ignore time budgets',
    'rollback',
    [['if((Get-FactoryRollbackElapsed $Watch) -gt $Seconds)', 'if($false)']],
    'ROLLBACK_RESTORE_LEFT_PARTIAL_TARGET',
  ],
  [
    'ignore optional area lock',
    'rollback',
    [
      [
        "(Join-Path $Area '.optional.lock')",
        "(Join-Path $Area ([guid]::NewGuid().ToString('N')+'.lock'))",
      ],
    ],
    'OPTIONAL_FILE_LOCK_NOT_EXCLUSIVE',
  ],
  [
    'lock never gates installer',
    'logging',
    [
      [
        '        $preFacts=Get-FactoryRollbackPreFacts\n    }\n    $sourceParameters=',
        '        if(-not $rollback){Close-ADTSession -ExitCode 1602}\n        $preFacts=Get-FactoryRollbackPreFacts\n    }\n    $sourceParameters=',
      ],
    ],
    'OPTIONAL_INSTALLER_GATED',
  ],
  [
    'restore into an unguarded root',
    'rollback',
    [
      [
        'function Test-FactoryRollbackRoot([string]$Path,$Guard=$null){',
        'function Test-FactoryRollbackRoot([string]$Path,$Guard=$null){return $true;',
      ],
    ],
    'ROLLBACK_WRITABLE_ROOT_ACCEPTED',
  ],
  [
    'lose reparse skip evidence',
    'rollback',
    [['{$skipped++;continue}', '{continue}']],
    'ROLLBACK_FOLLOWED_REPARSE',
  ],
  [
    'follow cleanup root junction',
    'rollback',
    [
      [
        'if(([IO.File]::GetAttributes($full) -band [IO.FileAttributes]::ReparsePoint) -ne 0){[IO.Directory]::Delete($full,$false);return}',
        '',
      ],
    ],
    'ROLLBACK_CLEANUP_FOLLOWED_REPARSE',
  ],
  [
    'reuse expired crash snapshot',
    'rollback',
    [['.TotalHours -le $limits.AgeHours', '.TotalHours -le 1000']],
    'ROLLBACK_OLD_LEFTOVER_REUSED',
  ],
  [
    'miss quarter-file damage',
    'rollback',
    [['$missing.Count*4 -ge $manifest.files.Count', '$missing.Count*4 -gt $manifest.files.Count']],
    'ROLLBACK_QUARTER_THRESHOLD_MISSED',
  ],
  [
    'claim restored update succeeded',
    'rollback',
    [['updated=$false', 'updated=$true']],
    'ROLLBACK_FAILURE_MASKED',
  ],
];

test('B3 mutations fail at the named containment assertion', { timeout: 480000 }, async (t) => {
  for (const [name, kind, changes, assertion] of selectMutations(
    cases,
    'running-app-rollback-mutations.test',
  ))
    await t.test(name, (t) => {
      const optionalLockCase = ['ignore optional area lock', 'lock never gates installer'].includes(
        name,
      );
      if (!optionalLockCase && !requireRollbackPremises(t)) return;
      const scratch = tempDir('rollback-mutation-');
      const file = kind === 'logging' ? 'InstallerLogging.ps1' : 'RunningAppRollback.ps1';
      let source = readFileSync('powershell/' + file, 'utf8');
      for (const [from, to] of changes) {
        assert.ok(source.includes(from), name + ': missing mutation target');
        source = source.replaceAll(from, to);
      }
      const helper = join(scratch, 'mutated.ps1');
      writeFileSync(helper, source);
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          resolve(
            optionalLockCase
              ? 'test/running-app-protective-lock-fixture.ps1'
              : 'test/running-app-rollback-fixture.ps1',
          ),
          '-Workspace',
          resolve('.'),
          '-Scratch',
          scratch,
          kind === 'logging' ? '-Logger' : '-Helper',
          helper,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 45000 },
      );
      assert.equal(result.error, undefined, name + ': timeout/crash');
      assert.equal(result.status, 1, name + ' survived: ' + result.stdout + result.stderr);
      assert.ok(
        (result.stdout + result.stderr).includes(assertion),
        name + ': expected ' + assertion + '\n' + result.stdout + result.stderr,
      );
      t.diagnostic(name + ': KILLED — ' + assertion);
    });
});
