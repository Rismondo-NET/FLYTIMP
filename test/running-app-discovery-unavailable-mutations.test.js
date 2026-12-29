import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './temp.js';
import { selectMutations } from './mutation-selection.js';
import { runUnavailableFixture } from './running-app-discovery-unavailable-run.js';

// Mutations run only temporary copies. Never alter packaged or signed sources.
const cases = [
  [
    'report unavailable discovery as no conflict',
    'policy',
    'unavailable=([bool]$Policy.discoverFromInstallLocation -and -not $conflict -and -not $discovery.complete)',
    'unavailable=$false',
    'UNAVAILABLE_TREATED_AS_NO_CONFLICT',
  ],
  [
    'report a failed discovery as complete',
    'discovery',
    'else{$empty}',
    'else{$empty.complete=$true;$empty}',
    'UNAVAILABLE_TREATED_AS_NO_CONFLICT',
  ],
  [
    'report a truncated snapshot as complete',
    'discovery',
    '$snapshotComplete=$candidates.Count -le 4096',
    '$snapshotComplete=$true',
    'UNAVAILABLE_TRUNCATED_PROCEEDED',
  ],
  [
    'write no-conflict for an unchecked proceed rule',
    'policy',
    "Write-FactoryRunningAppOutcome 'proceed' 'policy';return}\n    if(-not $conflicts.conflict)",
    "Write-FactoryRunningAppOutcome 'proceed' 'no-conflict';return}\n    if(-not $conflicts.conflict)",
    'UNINSTALL_PROCEED_RULE_CHANGED',
  ],
  [
    'ignore installation evidence',
    'policy',
    'if(Get-FactoryRunningInstalledEvidence $Policy){',
    'if($false){',
    'UNAVAILABLE_INSTALLED_PROCEEDED_registration',
  ],
  [
    'drop registration evidence',
    'discovery',
    'try{if(@(Get-FactoryRunningRegistrations $Policy ([Diagnostics.Stopwatch]::StartNew())).Count){return $true}}',
    'try{}',
    'UNAVAILABLE_INSTALLED_PROCEEDED_registration',
  ],
  [
    'drop record evidence',
    'discovery',
    'if($record -and @($record.roots).Count){return $true}',
    '',
    'UNAVAILABLE_INSTALLED_PROCEEDED_record',
  ],
  [
    'count a missing detection folder',
    'discovery',
    '[IO.Directory]::Exists([string]$_)',
    '$true',
    'UNAVAILABLE_MISSING_DETECTION_FOLDER_COUNTED',
  ],
  [
    'proceed before the limit',
    'policy',
    '((Get-FactoryRunningNow)-$first).TotalHours -lt 24',
    '((Get-FactoryRunningNow)-$first).TotalHours -lt 0',
    'UNAVAILABLE_LIMIT_EARLY',
  ],
  [
    'never reach the limit',
    'policy',
    '((Get-FactoryRunningNow)-$first).TotalHours -lt 24',
    '((Get-FactoryRunningNow)-$first).TotalHours -lt 99999',
    'UNAVAILABLE_LIMIT_NOT_REACHED',
  ],
  [
    'trust an abandoned unavailability origin',
    'discovery',
    '((Get-FactoryRunningNow)-$date).TotalDays -le 7',
    '((Get-FactoryRunningNow)-$date).TotalDays -le 180',
    // The 20-day step of reproduction A is the first to rely on the seven-day rule.
    'REPRO_A_STALE_LIMIT_REUSED_20_DAYS',
  ],
  [
    'keep the origin after a run ending with a complete snapshot',
    'policy',
    "if($script:FactoryRunningSnapshot -eq 'complete' -and $script:FactoryRunningMarker){Clear-FactoryRunningUnavailableSince $script:FactoryRunningMarker}",
    '',
    // The deferral run is the first run that relies on the end-of-run clear alone.
    'DEFERRAL_DID_NOT_END_EPISODE',
  ],
  [
    'bound an observed-conflict wait by the limit',
    'policy',
    "if($conflicts.unavailable){$script:FactoryRunningDiscovery=$observed.discovery;$script:FactoryRunningSignal=$observed.signal;Stop-FactoryRunningUnavailable $Policy $Action -KeepEpisode -Reason 'conflict-recheck-unavailable';return}",
    'if($conflicts.unavailable){Invoke-FactoryRunningUnavailable $Policy $rule $Action $processes;return}',
    // The limit path reports discovery-unavailable, which the reason assertion rejects first.
    'PREDIALOG_OBSERVED_CONFLICT_PROCEEDED_prompt_0',
  ],
  [
    'stamp the episode on an observed-conflict wait',
    'policy',
    'if(-not $KeepEpisode -and -not (Get-FactoryRunningUnavailableSince',
    'if(-not (Get-FactoryRunningUnavailableSince',
    'PREDIALOG_OBSERVED_CONFLICT_STAMPED_prompt_0',
  ],
  [
    'report the observed-conflict wait as nothing checked',
    'policy',
    "-KeepEpisode -Reason 'conflict-recheck-unavailable'",
    "-KeepEpisode -Reason 'discovery-unavailable'",
    'PREDIALOG_OBSERVED_CONFLICT_PROCEEDED_prompt_0',
  ],
  [
    'drop the observed record across the re-snapshot',
    'policy',
    '$script:FactoryRunningDiscovery=$observed.discovery;$script:FactoryRunningSignal=$observed.signal;',
    '',
    'PREDIALOG_OBSERVED_CONFLICT_PROCEEDED_prompt_0_OBSERVATION_LOST',
  ],
  [
    'restore the mid-run clear',
    'policy',
    '    # An incomplete discovery without a positive match checked nothing',
    '    if($discovery.complete -and $Policy.discovery){Clear-FactoryRunningUnavailableSince $Policy.discovery.markerId}\n    # An incomplete discovery without a positive match checked nothing',
    'MIDRUN_CLEAR_POSTDIALOG_close_STAMP_23',
  ],
  [
    'keep the origin after proceeding at the limit',
    'policy',
    "$reason='discovery-unavailable-limit-reached'\n        Clear-FactoryRunningUnavailableSince $Policy.discovery.markerId\n",
    "$reason='discovery-unavailable-limit-reached'\n",
    'UNAVAILABLE_LIMIT_EPISODE_NOT_ENDED',
  ],
  [
    'keep the origin after a successful deployment',
    'discovery',
    '\n    Clear-FactoryRunningUnavailableSince $MarkerId\n}',
    '\n}',
    'UNAVAILABLE_STAMP_NOT_CLEARED_BY_SUCCESS',
  ],
  [
    'accept an empty or selfless snapshot',
    'discovery',
    'Get-FactoryRunningCandidates -RequireSelf',
    'Get-FactoryRunningCandidates',
    'EMPTY_SNAPSHOT_TREATED_COMPLETE',
  ],
  [
    'clear conflicts after an unavailable post-dialog recheck',
    'policy',
    "if($script:FactoryRunningSnapshot -in @('partial','unavailable')){Invoke-FactoryRunningUnavailable $Policy $rule $Action $processes;return}",
    '',
    'POSTDIALOG_UNAVAILABLE_PROCEEDED',
  ],
  [
    'show the welcome after an unavailable re-snapshot',
    'policy',
    "if($conflicts.unavailable){$script:FactoryRunningDiscovery=$observed.discovery;$script:FactoryRunningSignal=$observed.signal;Stop-FactoryRunningUnavailable $Policy $Action -KeepEpisode -Reason 'conflict-recheck-unavailable';return}",
    '',
    // The daily pre-dialog sequence is the first to hit the re-snapshot path.
    'PREDIALOG_OBSERVED_CONFLICT_PROCEEDED_prompt_0',
  ],
  [
    'drop the immediate second snapshot',
    'discovery',
    'if($Watch.ElapsedMilliseconds -gt 3000){throw}',
    'throw',
    'SNAPSHOT_RETRY_MISSING',
  ],
  [
    'drop the snapshot outcome field',
    'policy',
    "$record.snapshot=if($script:FactoryRunningSnapshot){$script:FactoryRunningSnapshot}else{'not-evaluated'}",
    '',
    'UNAVAILABLE_SNAPSHOT_FIELD_WRONG',
  ],
];
const sources = {
  policy: readFileSync('powershell/RunningAppPolicy.ps1', 'utf8'),
  discovery: readFileSync('powershell/RunningAppDiscovery.ps1', 'utf8'),
};

test(
  'unavailable-discovery safety mutations fail at their specific assertion',
  { timeout: 600000 },
  async (t) => {
    for (const entry of selectMutations(cases, 'running-app-discovery-unavailable-mutations')) {
      const [name, kind, from, to, expected] = entry;
      await t.test(name, () => {
        assert.ok(sources[kind].includes(from), `Mutation target missing: ${from}`);
        const directory = tempDir('running-unavailable-mutation-');
        const file = join(
          directory,
          kind === 'policy' ? 'RunningAppPolicy.ps1' : 'RunningAppDiscovery.ps1',
        );
        writeFileSync(file, sources[kind].replaceAll(from, to));
        const result = runUnavailableFixture(directory, [
          kind === 'policy' ? '-PolicyHelper' : '-DiscoveryHelper',
          file,
          '-SkipSlow',
        ]);
        assert.equal(result.error, undefined, name + ': ' + result.error?.message);
        const output = result.stderr + result.stdout;
        assert.equal(result.status, 1, name + ' survived or did not fail normally: ' + output);
        assert.ok(
          !/ParserError|Unexpected token|MissingEndCurlyBrace/.test(output),
          name + ' has invalid syntax',
        );
        assert.ok(
          output.includes(expected),
          name + ' failed for an unrelated reason; expected ' + expected + ': ' + output,
        );
        t.diagnostic(name + ': ' + expected);
      });
    }
  },
);
