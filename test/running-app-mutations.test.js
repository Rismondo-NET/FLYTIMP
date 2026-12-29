import { windowsTest as test } from './powershell.js';
import { selectMutations } from './mutation-selection.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';

// Mutations run only temporary copies. Never alter packaged or signed sources.
const policy = readFileSync('powershell/RunningAppPolicy.ps1', 'utf8');
const discovery = readFileSync('powershell/RunningAppDiscovery.ps1', 'utf8');
const change = (source, from, to) => {
  assert.ok(source.includes(from), `Mutation target missing: ${from}`);
  return source.replaceAll(from, to);
};
const legacyCases = [
  [
    'drop other-session path',
    'discovery',
    'foreach($candidate in $candidates){',
    'foreach($candidate in $candidates){if($candidate.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId){continue}',
  ],
  [
    'drop guard roots',
    'discovery',
    'function ConvertTo-FactoryRunningRoot([string]$Path,$Guard=$null){',
    'function ConvertTo-FactoryRunningRoot([string]$Path,$Guard=$null){return $Path',
  ],
  [
    'run installer on conflict',
    'policy',
    "if($behavior -eq 'skip'){",
    "if($behavior -eq 'skip'){return;",
  ],
  [
    'drop explicit-list union',
    'policy',
    '$running=@(Get-ADTRunningProcesses -ProcessObjects @(ConvertTo-FactoryProcessDefinition $Processes))',
    '$running=@()',
  ],
  [
    'treat discovery error as conflict',
    'discovery',
    'else{$empty}',
    "else{@{names=@('unknown');roots=@();signal='identity';candidates=@()}}",
  ],
  [
    'include installer process',
    'discovery',
    "'^(?i:unins|uninstall|setup|installer|updater)(?:[\\d_.-]|\\.exe|$)'",
    "'(?!)'",
  ],
  [
    'change 1602 to success',
    'policy',
    'Close-ADTSession -ExitCode 1602',
    'Close-ADTSession -ExitCode 0',
  ],
  [
    'drop post-return recheck',
    'policy',
    'if((Get-FactoryRunningConflicts $Policy $processes).conflict)',
    'if($false)',
  ],
  [
    'ignore defer interval',
    'discovery',
    '($now-$last).TotalHours -lt $Policy.deferIntervalHours',
    '($now-$last).TotalHours -lt 0',
  ],
  ['ignore silent window', 'discovery', 'if($Policy.silentDays -gt 0)', 'if($false)'],
  [
    'trust stale durable record',
    'discovery',
    '$age.TotalDays -gt 180',
    '$age.TotalDays -gt 999999',
  ],
  [
    'identity ignores company',
    'discovery',
    '$related -and $company -and $company.Trim() -ieq ([string]$Info.CompanyName).Trim()',
    '$related',
  ],
  [
    'registration-dependent discovery only',
    'discovery',
    'function Test-FactoryRunningIdentity($Policy,[string]$Path,$Info){',
    'function Test-FactoryRunningIdentity($Policy,[string]$Path,$Info){return $false',
  ],
  [
    'pass all names regardless of ownership',
    'policy',
    '-not (Test-FactoryRunningUserCanClose $conflicts $freshUsers[0])',
    '$false',
  ],
  [
    'skip immediate re-snapshot',
    'policy',
    '$conflicts=Get-FactoryRunningConflicts $Policy $processes;$processes=$conflicts.processes\n        $welcomeProcesses=',
    '$processes=$conflicts.processes\n        $welcomeProcesses=',
  ],
  [
    'query native explicit list when empty',
    'policy',
    '$running=@();if(@($Processes).Count){$running=@(Get-ADTRunningProcesses -ProcessObjects @(ConvertTo-FactoryProcessDefinition $Processes))}',
    '$running=@(Get-ADTRunningProcesses -ProcessObjects @(ConvertTo-FactoryProcessDefinition $Processes))',
  ],
  [
    'trust truncated ownership snapshot',
    'discovery',
    '$snapshotComplete=$candidates.Count -le 4096',
    '$snapshotComplete=$true',
  ],
  [
    'ignore native RunningProcess shape',
    'policy',
    'if($_.Process.ProcessName){$_.Process.ProcessName}else',
    '',
  ],
  [
    'discard inactive explicit names before recheck',
    'policy',
    'if((Get-FactoryRunningConflicts $Policy $processes).conflict)',
    'if((Get-FactoryRunningConflicts $Policy $welcomeProcesses).conflict)',
  ],
];

const legacyMessages = {
  'drop other-session path': 'Identity without registration or record was missed',
  'drop guard roots': 'Unsafe root accepted',
  'run installer on conflict': 'Discovered skip conflict reached installer',
  'drop explicit-list union': 'Explicit-only process starting during welcome escaped recheck',
  'treat discovery error as conflict': 'Discovery errors became conflicts',
  'include installer process': 'Installer became a conflict',
  'change 1602 to success': 'FIXTURE_EXIT_0',
  'drop post-return recheck': 'Explicit-only process starting during welcome escaped recheck',
  'ignore defer interval': 'Interval ignored after last deferral',
  'ignore silent window': 'Silent window did not start durably',
  'trust stale durable record': 'Stale durable record trusted',
  'identity ignores company': 'Product name without company matched',
  'registration-dependent discovery only': 'Identity without registration or record was missed',
  'pass all names regardless of ownership': 'Shared name outside user session reached welcome',
  'skip immediate re-snapshot': 'Re-snapshot failed to catch newly shared name',
  'query native explicit list when empty':
    'ParameterArgumentValidationError,Get-ADTRunningProcesses',
  'trust truncated ownership snapshot': 'Truncated snapshot authorized closure',
  'ignore native RunningProcess shape': 'Explicit-list union lost',
  'discard inactive explicit names before recheck':
    'Explicit-only process starting during welcome escaped recheck',
};
const rootCases = new Set([
  'drop other-session path',
  'drop guard roots',
  'include installer process',
  'trust stale durable record',
  'identity ignores company',
  'registration-dependent discovery only',
]);
const cases = legacyCases.map(([name, kind, from, to]) => ({
  name,
  kind,
  from,
  to,
  fixture: rootCases.has(name) ? 'legacy-root' : 'legacy-flow',
  expected: legacyMessages[name],
}));
for (const [name, fixture, caseName, expected] of [
  ['run installer on conflict', 'flow', 'skip-conflict', 'REVIEW_SKIP_CONFLICT_INSTALLED'],
  ['identity ignores company', 'roots', 'sibling', 'REVIEW_SIBLING_COMPANY_WIDENED'],
  [
    'pass all names regardless of ownership',
    'flow',
    'owner-sid',
    'REVIEW_DIFFERENT_SID_SAME_SESSION_AUTHORIZED',
  ],
  ['skip immediate re-snapshot', 'flow', 'resnapshot', 'REVIEW_RESNAPSHOT_NEW_INSTANCE_AUTHORIZED'],
])
  Object.assign(
    cases.find((c) => c.name === name),
    { fixture, caseName, expected },
  );
const extra = (name, kind, from, to, fixture, caseName, expected) =>
  cases.push({ name, kind, from, to, fixture, caseName, expected });
extra(
  'accept broad shared roots',
  'discovery',
  'if(Test-FactoryRunningBroadRoot $path $Guard){$Guard.decisions[$path]=$false;return}',
  'if($false){return}',
  'roots',
  'guards',
  'REVIEW_ROOT_SHARED_FOLDER_ACCEPTED',
);
extra(
  'accept redirected user folder subtree',
  'discovery',
  '$env:OneDriveConsumer,$env:OneDriveCommercial)+$userFolders',
  '$env:OneDriveConsumer,$env:OneDriveCommercial)',
  'roots',
  'folder-trees',
  'REVIEW_REDIRECTED_USER_FOLDER_SUBTREE_ACCEPTED',
);
extra(
  'accept another profile OneDrive subtree',
  'discovery',
  "if($relative -match '^OneDrive(?: - [^\\\\]+)?(?:\\\\|$)'){return $true}",
  '',
  'roots',
  'folder-trees',
  'REVIEW_PROFILE_ONEDRIVE_SUBTREE_ACCEPTED',
);
extra(
  'learn unregistered portable root',
  'discovery',
  '$trusted=@($env:ProgramFiles,' + '$' + '{env:ProgramFiles(x86)},$env:ProgramW6432)+@($live)',
  '$trusted=@($directory)',
  'roots',
  'learning',
  'REVIEW_PORTABLE_ROOT_LEARNED',
);
extra(
  'write records into health namespace',
  'discovery',
  "function Get-FactoryRunningRegistryRoot {'SOFTWARE\\FLYTIMP\\RunningApp'}",
  "function Get-FactoryRunningRegistryRoot {'SOFTWARE\\FLYTIMP\\UpdateHealth'}",
  'roots',
  'namespace',
  'REVIEW_HEALTH_MALFORMED_MARKER_CREATED',
);
extra(
  'discard explicit path rejected by discovery',
  'policy',
  '-not $discovery.excludedIds.ContainsKey([int]$_.ProcessId)',
  '$discovery.eligibleIds.ContainsKey([int]$_.ProcessId)',
  'flow',
  'explicit-paths',
  'REVIEW_EXPLICIT_INELIGIBLE_PATH_DROPPED',
);
extra(
  'ignore different SID in same session',
  'discovery',
  'if(-not $sid -or $sid -cne [string]$User.SID)',
  'if(-not $sid)',
  'flow',
  'owner-sid',
  'REVIEW_DIFFERENT_SID_SAME_SESSION_AUTHORIZED',
);
extra(
  'drop quoted name normalization',
  'discovery',
  ".Trim().Trim('\"')",
  '.Trim()',
  'flow',
  'quoted-name',
  'REVIEW_QUOTED_EXE_NAME_NOT_USER_CLOSEABLE',
);
extra(
  'drop exe suffix normalization',
  'discovery',
  " -replace '(?i)\\.exe$',''",
  '',
  'flow',
  'quoted-name',
  'REVIEW_QUOTED_EXE_NAME_NOT_USER_CLOSEABLE',
);
extra(
  'ignore stored interactive account',
  'policy',
  '$storedSid -cne [string]$freshUsers[0].SID',
  '$false',
  'flow',
  'environment-user',
  'REVIEW_STORED_INTERACTIVE_USER_CHANGED',
);
extra(
  'ignore stored interactive session',
  'policy',
  '[string]$storedUser.SessionId -cne [string]$freshUsers[0].SessionId',
  '$false',
  'flow',
  'environment-user',
  'REVIEW_STORED_INTERACTIVE_SESSION_CHANGED',
);
extra(
  'drop reverse whole phrase relation',
  'discovery',
  " -or $name -match ('(?:^|\\s)'+[regex]::Escape($binary)+'(?:$|\\s)')",
  '',
  'roots',
  'sibling',
  'REVIEW_TWO_WAY_SIBLING_RELATION_CHANGED',
);
for (const kind of ['future', 'invalid'])
  extra(
    'do not repair ' + kind + ' native history',
    'discovery',
    'Set-ADTDeferHistory -DeferRunInterval ([TimeSpan]::FromHours($Policy.deferIntervalHours)) -DeferRunIntervalLastTime $now.ToLocalTime()',
    '[void]$now',
    'native',
    kind,
    kind === 'future'
      ? 'REVIEW_NATIVE_FUTURE_HISTORY_NOT_REPAIRED'
      : 'REVIEW_NATIVE_INVALID_HISTORY_NOT_REPAIRED',
  );
extra(
  'assume window persistence succeeded',
  'discovery',
  'Set-FactoryRunningWindow $Policy.discovery.markerId $Action $now\n            $first=Get-FactoryRunningWindow $Policy.discovery.markerId $Action',
  'Set-FactoryRunningWindow $Policy.discovery.markerId $Action $now\n            $first=$now',
  'flow',
  'window-write',
  'REVIEW_UNWRITABLE_WINDOW_SUPPRESSED',
);
extra(
  'ignore busy count bound',
  'discovery',
  '$previous.count -ge 3',
  '$previous.count -ge 999',
  'roots',
  'busy-store',
  'REVIEW_BUSY_COUNT_UNBOUNDED',
);
extra(
  'ignore busy age bound',
  'discovery',
  '($now-[DateTime]$previous.firstUtc).TotalHours -ge 24',
  '($now-[DateTime]$previous.firstUtc).TotalHours -ge 999',
  'flow',
  'busy-age',
  'REVIEW_BUSY_AGE_UNBOUNDED',
);
extra(
  'treat busy exception as busy',
  'discovery',
  "catch{Write-FactoryRunningWarning 'busy-state-unknown'}",
  "catch{$busy=$true;Write-FactoryRunningWarning 'busy-state-unknown'}",
  'flow',
  'busy-error',
  'REVIEW_BUSY_ERROR_SUPPRESSED',
);
extra(
  'do not persist busy episode',
  'discovery',
  'Set-FactoryRunningBusy $Policy.discovery.markerId $Action $next',
  '[void]$next',
  'roots',
  'busy-store',
  'REVIEW_BUSY_STATE_NOT_DURABLE',
);
extra(
  'do not reset busy episode',
  'discovery',
  '}else{Set-FactoryRunningBusy $Policy.discovery.markerId $Action $null}',
  '}else{}',
  'flow',
  'busy-reset',
  'REVIEW_BUSY_CONSECUTIVE_COUNT_NOT_RESET',
);
extra(
  'omit server NonInteractive warning',
  'server',
  "['Silent', 'NonInteractive'].includes(deployMode)",
  "deployMode === 'Silent'",
  'warning',
  '',
  'REVIEW_SERVER_NONINTERACTIVE_WARNING_MISSING',
);
extra(
  'omit editor NonInteractive warning',
  'ui',
  "['Silent', 'NonInteractive'].includes(deployMode)",
  "deployMode === 'Silent'",
  'warning',
  '',
  'REVIEW_UI_NONINTERACTIVE_WARNING_MISSING',
);
extra(
  'drop MSI facts from the shared identity helper',
  'policy',
  'Get-FactoryDetectionIdentities $Recipe $Msi $Release',
  'Get-FactoryDetectionIdentities $Recipe $null $Release',
  'roots',
  'identity-inputs',
  'REVIEW_EXPLICIT_IDENTITIES_LOST',
);

extra(
  'protect arbitrary loaded-user environment values',
  'discovery',
  "if($relative -eq 'Environment' -and $name -notin @('TEMP','TMP','OneDrive','OneDriveCommercial','OneDriveConsumer')){continue}",
  '',
  'roots',
  'user-folder-allowlist',
  'VERIFY_ARBITRARY_USER_ENVIRONMENT_PROTECTED',
);
extra(
  'drop fixed environment folder protection',
  'discovery',
  "if($relative -eq 'Environment' -and $name -notin @('TEMP','TMP','OneDrive','OneDriveCommercial','OneDriveConsumer')){continue}",
  "if($relative -eq 'Environment'){continue}",
  'roots',
  'user-folder-allowlist',
  'VERIFY_FIXED_USER_FOLDER_PROTECTION_LOST',
);
extra(
  'drop redirected shell folder protection',
  'discovery',
  "@('Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders','Environment')",
  "@('Environment')",
  'roots',
  'user-folder-allowlist',
  'VERIFY_SHELL_FOLDER_PROTECTION_LOST',
);
extra(
  'discard whole record for a rejected root',
  'discovery',
  "Write-FactoryRunningWarning 'record-root-ignored';continue",
  'return',
  'roots',
  'record-filter',
  'VERIFY_REJECTED_ROOT_DROPPED_WHOLE_RECORD',
);
extra(
  'rebuild protected lists for every root',
  'discovery',
  'if($guard){$guard}else{New-FactoryRunningRootGuard}',
  'New-FactoryRunningRootGuard',
  'roots',
  'guard-cache',
  'VERIFY_GUARD_LISTS_REBUILT',
);
extra(
  'ignore folder decision cache',
  'discovery',
  'if($Guard.decisions.ContainsKey($path))',
  'if($false)',
  'roots',
  'guard-cache',
  'VERIFY_FOLDER_DECISIONS_NOT_CACHED',
);
extra(
  'pass full tracking list to welcome',
  'policy',
  'CloseProcesses=@(ConvertTo-FactoryProcessDefinition $(if($Policy.discoverFromInstallLocation){$welcomeProcesses}else{$processes}))',
  'CloseProcesses=@(ConvertTo-FactoryProcessDefinition $processes)',
  'flow',
  'welcome-exact',
  'VERIFY_WELCOME_NAMES_NOT_EXACT',
);
extra(
  'drop ownership-checked welcome name filter',
  'policy',
  '$welcomeProcesses=@($processes | Where-Object {$conflicts.names -icontains $_.Name})',
  '$welcomeProcesses=@($processes)',
  'flow',
  'welcome-exact',
  'VERIFY_WELCOME_NAMES_NOT_EXACT',
);

extra(
  'poison repeated broad-folder rejection as acceptance',
  'discovery',
  'if(Test-FactoryRunningBroadRoot $path $Guard){$Guard.decisions[$path]=$false;return}',
  'if(Test-FactoryRunningBroadRoot $path $Guard){$Guard.decisions[$path]=$true;return}',
  'roots',
  'cache-repeat-broad',
  'VERIFY_CACHE_BROAD_REPEAT_ACCEPTED',
);
extra(
  'poison duplicate broad registrations through the cache',
  'discovery',
  'if(Test-FactoryRunningBroadRoot $path $Guard){$Guard.decisions[$path]=$false;return}',
  'if(Test-FactoryRunningBroadRoot $path $Guard){$Guard.decisions[$path]=$true;return}',
  'roots',
  'cache-duplicate-registration',
  'VERIFY_DUPLICATE_BROAD_REGISTRATION_TRUSTED',
);
extra(
  'poison legitimate-folder acceptance as rejection',
  'discovery',
  '$Guard.decisions[$path]=$true',
  '$Guard.decisions[$path]=$false',
  'roots',
  'cache-repeat-legitimate',
  'VERIFY_CACHE_LEGITIMATE_REPEAT_REJECTED',
);
extra(
  'poison reparse-folder rejection as acceptance',
  'discovery',
  'if(-not (Test-FactoryRunningSafePath $path)){$Guard.decisions[$path]=$false;return}',
  'if(-not (Test-FactoryRunningSafePath $path)){$Guard.decisions[$path]=$true;return}',
  'roots',
  'cache-repeat-reparse',
  'VERIFY_CACHE_REPARSE_REPEAT_ACCEPTED',
);
extra(
  'skip a name missing from the ownership snapshot',
  'discovery',
  'if(-not $instances.Count){return $false}',
  'if(-not $instances.Count){continue}',
  'flow',
  'cim-missing-name',
  'VERIFY_CIM_MISSING_NAME_AUTHORIZED',
);

test(
  'selected running-app mutations fail at their specific expected assertion',
  { timeout: 240000 },
  async (t) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
    env.PSModulePath = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
    for (const c of selectMutations(cases, 'running-app-mutations.test'))
      await t.test(c.name, () => {
        const directory = tempDir('running-mutation-');
        const source =
          c.kind === 'policy'
            ? policy
            : c.kind === 'discovery'
              ? discovery
              : readFileSync(
                  c.kind === 'server' ? 'server/running-app.js' : 'public/running-app-ui.js',
                  'utf8',
                );
        const file = join(
          directory,
          c.kind === 'server' || c.kind === 'ui' ? 'mutated.js' : 'mutated.ps1',
        );
        writeFileSync(file, change(source, c.from, c.to));
        let result;
        if (c.fixture === 'warning')
          result = spawnSync(
            process.execPath,
            [resolve('test/running-app-warning-fixture.js'), c.kind, file],
            { env, windowsHide: true, encoding: 'utf8', timeout: 60000 },
          );
        else {
          const fixtures = {
            'legacy-root': 'running-app-discovery-fixture.ps1',
            'legacy-flow': 'running-app-flow-fixture.ps1',
            roots: 'running-app-review-roots-fixture.ps1',
            flow: 'running-app-review-flow-fixture.ps1',
            native: 'running-app-native-interval-fixture.ps1',
          };
          const args = [
            '-NoProfile',
            '-NonInteractive',
            '-File',
            resolve('test/' + fixtures[c.fixture]),
            '-Root',
            resolve('.'),
            '-Output',
            directory,
          ];
          if (c.fixture === 'native')
            args.push('-DiscoveryHelper', file, '-HistoryCase', c.caseName);
          else {
            args.push(
              c.kind === 'policy'
                ? '-PolicyHelper'
                : c.fixture === 'legacy-flow'
                  ? '-DiscoveryHelper'
                  : '-Helper',
              file,
            );
            if (c.fixture === 'legacy-flow') args.push('-Cadence');
            if (c.caseName) args.push('-Case', c.caseName);
          }
          result = spawnSync('powershell.exe', args, {
            env,
            windowsHide: true,
            encoding: 'utf8',
            timeout: 60000,
          });
        }
        assert.equal(result.error, undefined, c.name + ': ' + result.error?.message);
        assert.equal(
          result.status,
          1,
          c.name + ' survived or did not fail normally: ' + (result.stderr || result.stdout),
        );
        const output = result.stderr + result.stdout;
        assert.ok(
          !/ParserError|Unexpected token|MissingEndCurlyBrace/.test(output),
          c.name + ' has invalid syntax',
        );
        assert.ok(
          output.includes(c.expected),
          c.name + ' failed for an unrelated reason; expected ' + c.expected + ': ' + output,
        );
        t.diagnostic(c.name + ': ' + c.expected);
      });
  },
);
