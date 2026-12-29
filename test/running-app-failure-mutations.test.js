import { windowsTest as test } from './powershell.js';
import { selectMutations } from './mutation-selection.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

const cases = [
  [
    'MSI defaults disabled',
    'logging',
    "$PSDefaultParameterValues['Start-ADTMsiProcess:ErrorAction']='Stop'",
    "$PSDefaultParameterValues['Start-ADTMsiProcess:ErrorAction']='Stop';$PSDefaultParameterValues['Disabled']=$true",
    'MSI_LOG_CONTRACT_CHANGED',
  ],
  [
    'policy uses installer-busy code',
    'policy',
    'Close-ADTSession -ExitCode 1602',
    'Close-ADTSession -ExitCode 1618',
    'WAIT_EXIT_NOT_1602',
  ],
  [
    'policy outcome says retry',
    'policy',
    "Write-FactoryRunningAppOutcome 'waiting'",
    "Write-FactoryRunningAppOutcome 'retry'",
    'WAIT_OUTCOME_NOT_WAITING',
  ],
  [
    'concurrent installer called policy wait',
    'policy',
    "'concurrent-installation'",
    "'remaining-conflict'",
    'INSTALLER_1618_REASON_WRONG',
  ],
  [
    'wait counted as failure',
    'update',
    '$waitingExit=$code -in @(1618,1602,',
    '$waitingExit=$code -in @(1618,',
    'WAIT_CREATED_A_LEGACY_MARKER',
  ],
  [
    'installer failure treated as wait',
    'update',
    '$waitingExit=$code -in @(1618,1602,',
    '$waitingExit=$code -in @(5,1618,1602,',
    'REAL_FAILURE_NOT_RECORDED',
  ],
  [
    'skip signature recognition',
    'logging',
    'if(-not $matched -or',
    'if($true -or',
    'INNO_SIGNATURE_MISSED',
  ],
  [
    'cross engine recognition',
    'logging',
    '$_.engine -ceq $Engine',
    '$true',
    'WRONG_ENGINE_MATCHED',
    ['if($rule.exitCodes -notcontains $ExitCode)', 'if($false)'],
  ],
  [
    'NSIS borrowed Inno recognition',
    'logging',
    'if(-not $Path -or -not $Signatures -or $null -eq $ExitCode){return}',
    "if(-not $Path -or -not $Signatures -or $null -eq $ExitCode){return};if($Engine -eq 'nullsoft'){$Engine='inno';$ExitCode=5}",
    'NSIS_GUESSED_FAILURE',
  ],
  [
    'ignore log size limit',
    'logging',
    '$stream.Length -gt 4MB',
    '$stream.Length -gt 64MB',
    'LOG_SIZE_BOUND_IGNORED',
    ['$text.Length+$count -gt 4MB', '$text.Length+$count -gt 64MB'],
  ],
  [
    'wrong in-use exit',
    'logging',
    'Close-ADTSession -ExitCode 1602',
    'Close-ADTSession -ExitCode 1618',
    'IN_USE_EXIT_NOT_1602',
  ],
  [
    'do not persist learned root',
    'logging',
    'function Save-FactoryInstallerConflict($Policy,$Match){',
    'function Save-FactoryInstallerConflict($Policy,$Match){return',
    'GUARDED_EVIDENCE_NOT_DURABLE',
  ],
  [
    'leak executable paths',
    'logging',
    '@($match.executables | ForEach-Object {$_.name})',
    '@($match.executables | ForEach-Object {$_.root})',
    'IN_USE_OUTCOME_MISSING',
  ],
  [
    'skip learned conflict gate',
    'logging',
    'function Invoke-FactoryLearnedConflictGate {',
    'function Invoke-FactoryLearnedConflictGate {return',
    'LEARNED_CONFLICT_REACHED_INSTALLER',
  ],
  [
    'mask native error',
    'logging',
    'Close-ADTSession -ExitCode $code',
    'Close-ADTSession -ExitCode 60001',
    'NATIVE_EXIT_MASKED',
  ],
  [
    'reclassify concurrent installer',
    'logging',
    '$code -ne 1618',
    '$code -ne 0',
    'CONCURRENT_EXIT_RECLASSIFIED',
    ['if($rule.exitCodes -notcontains $ExitCode)', 'if($false)'],
  ],
  [
    'reclassify uninstall',
    'logging',
    "$Action -eq 'Install' -and $code -ne 1618",
    '$code -ne 1618',
    'UNINSTALL_RECLASSIFIED',
  ],
];
const files = {
  policy: 'RunningAppPolicy.ps1',
  update: 'UpdateResilience.ps1',
  logging: 'InstallerLogging.ps1',
};
const fixtures = {
  policy: 'running-app-wait-fixture.ps1',
  update: 'running-app-wait-fixture.ps1',
  logging: 'installer-failure-fixture.ps1',
};
test(
  'selected RA-2 failure mutations die at their specific expected assertion',
  { timeout: 180000 },
  async (t) => {
    for (const [name, kind, from, to, expected, extra] of selectMutations(
      cases,
      'running-app-failure-mutations.test',
    ))
      await t.test(name, () => {
        const scratch = tempDir('ra2-mutation-');
        let source = readFileSync('powershell/' + files[kind], 'utf8');
        assert.ok(source.includes(from), 'Mutation target absent: ' + name);
        source = source.replaceAll(from, () => to);
        if (extra) {
          assert.ok(source.includes(extra[0]));
          source = source.replaceAll(extra[0], () => extra[1]);
        }
        const helper = join(scratch, 'mutated.ps1');
        writeFileSync(helper, source);
        const args = [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          resolve('test/' + fixtures[kind]),
          '-Workspace',
          resolve('.'),
          '-Scratch',
          scratch,
          '-Helper',
          helper,
        ];
        if (kind === 'update') args.push('-Kind', 'update');
        const result = spawnSync('powershell.exe', args, {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 60000,
        });
        assert.equal(result.error, undefined, name + ': timeout/crash');
        assert.equal(result.status, 1, name + ' survived: ' + result.stdout + result.stderr);
        assert.ok(
          (result.stdout + result.stderr).includes(expected),
          name + ': expected ' + expected + '\n' + result.stdout + result.stderr,
        );
        t.diagnostic(name + ': KILLED — ' + expected);
      });
  },
);
