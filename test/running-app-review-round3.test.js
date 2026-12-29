import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';
import { generationFixture } from './installation-generation-fixture.js';
import { effectiveRunningApp } from '../server/running-app-defaults.js';
import { defaults } from '../server/domain.js';

const changes = [
  [
    'never collapse precise learned roots',
    'Discovery',
    '@($safe | Select-Object -First 32)',
    "@($safe | Where-Object {$candidateRoot=$_;-not @($safe | Where-Object {$candidateRoot.StartsWith($_+'\\',[StringComparison]::OrdinalIgnoreCase)}).Count} | Select-Object -First 32)",
    'REVIEW_LEARNED_ROOT_OVERWRITTEN',
  ],
  [
    'retain learned roots after success',
    'Discovery',
    '$roots=@(Merge-FactoryRunningRoots (@($roots)+@($record.roots)))',
    '$roots=@(Merge-FactoryRunningRoots $roots)',
    'REVIEW_COMPLETION_LEARNED_ROOT_OVERWRITTEN',
  ],
  [
    'service must not gate',
    'Discovery',
    'if(Test-FactoryRunningServiceImage $candidate $serviceImages){$serviceIds[[int]$candidate.ProcessId]=$true;continue}',
    '',
    'REVIEW_SERVICE_BLOCKED_DEFAULT_GATE',
  ],
  [
    'same image user still gates',
    'Discovery',
    '$Images.ContainsKey([int]$Candidate.ProcessId) -and',
    '$Images.Values -icontains [string]$Candidate.ExecutablePath -or',
    'REVIEW_SAME_IMAGE_USER_IGNORED',
  ],
  [
    'explicit service still gates',
    'Policy',
    '$running=@(Get-ADTRunningProcesses -ProcessObjects @(ConvertTo-FactoryProcessDefinition $Processes))',
    '$running=@()',
    'REVIEW_EXPLICIT_SERVICE_IGNORED',
  ],
  ['retain learned roots', 'Discovery', '+@($record.roots)', '', 'REVIEW_LEARNED_ROOT_OVERWRITTEN'],
  [
    'off bypasses learned gate',
    'Logging',
    '$policy.learnedGateEnabled -eq $false -or ',
    '',
    'REVIEW_OFF_LEARNED_GATE_BLOCKED',
  ],
  [
    'after deferrals only',
    'Policy',
    '$params.CloseProcessesCountdown=[uint32]$rule.timeoutSeconds',
    '$params.ForceCloseProcessesCountdown=[uint32]$rule.timeoutSeconds',
    'REVIEW_PLATFORM_CLOSE_BEFORE_DEFERRALS',
  ],
  [
    'platform ownership still checked',
    'Policy',
    '-or $Policy.closeAfterDeferrals',
    '',
    'REVIEW_PLATFORM_CLOSED_FOREIGN_INSTANCE',
  ],
];
test('running application guide retains LF-only bytes', () => {
  assert.equal(readFileSync('docs/RUNNING-APP-EXPERIENCE.md').includes(Buffer.from('\r\n')), false);
});
windowsTest(
  'generated MSI and EXE failure policies derive their learned gate from effective policy',
  async (t) => {
    const fixture = await generationFixture(t);
    for (const type of ['msi', 'exe'])
      for (const mode of ['off', 'prompt']) {
        const effective = effectiveRunningApp({}, { mode }, defaults);
        const built = await fixture.build('policy-gate-' + type + '-' + mode, {
          type,
          recipe: { runningApp: { ...effective.recipe.runningApp, language: 'de' } },
          payload: {
            settings: effective.settings,
            markerId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
          },
        });
        assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
        const script = (await built.files())['Invoke-AppDeployToolkit.ps1'].toString('utf8');
        const encoded = script.match(
          /\$script:FactoryInstallerFailurePolicy = .*FromBase64String\('([A-Za-z0-9+/=]+)'\)/,
        );
        assert.ok(encoded, 'real generated policy is embedded');
        assert.equal(
          JSON.parse(Buffer.from(encoded[1], 'base64').toString()).learnedGateEnabled,
          mode !== 'off',
        );
      }
  },
);
function run(mutation) {
  const output = tempDir('running-review-round3-');
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    resolve('test/running-app-review-round3-fixture.ps1'),
    '-Root',
    resolve('.'),
    '-Output',
    output,
  ];
  if (mutation) {
    const [, helper, from, to] = mutation;
    const name = helper === 'Logging' ? 'InstallerLogging' : 'RunningApp' + helper;
    const source = readFileSync(`powershell/${name}.ps1`, 'utf8');
    assert.ok(source.includes(from), `mutation target: ${from}`);
    const path = join(output, name + '.ps1');
    writeFileSync(path, source.replaceAll(from, to));
    args.push('-' + helper + 'Helper', path);
  }
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  env.PSModulePath = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
  return spawnSync('powershell.exe', args, {
    env,
    windowsHide: true,
    encoding: 'utf8',
    timeout: 60000,
  });
}
windowsTest(
  'review rulings: service instances, retained roots, off escape and after-deferral ownership',
  () => {
    const result = run();
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout.trim()).valid, true);
  },
);
for (const mutation of changes)
  windowsTest(`review ruling mutation: ${mutation[0]}`, () => {
    const result = run(mutation);
    assert.notEqual(result.status, 0, 'mutation survived');
    assert.match(result.stderr + result.stdout, new RegExp(mutation[4]));
  });
