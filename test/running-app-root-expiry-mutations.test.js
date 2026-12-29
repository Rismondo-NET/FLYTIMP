import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';
import { selectMutations } from './mutation-selection.js';

const cases = [
  [
    'expire each learned root',
    'RunningAppDiscovery.ps1',
    '$rootAge.TotalDays -gt 180',
    '$false',
    'ROOT_LEGACY_REWRITE_REFRESHED_UNOBSERVED_ROOTS',
  ],
  [
    'persistence never refreshes unobserved roots',
    'RunningAppDiscovery.ps1',
    '$previous[0].lastObservedUtc}else{$now}',
    '$now}else{$now}',
    'ROOT_LEGACY_REWRITE_REFRESHED_UNOBSERVED_ROOTS',
  ],
  [
    'native evidence refreshes only its exact root',
    'InstallerLogging.ps1',
    '$names @($safe | ForEach-Object {$_.name}) @($safe | ForEach-Object {$_.root})',
    '$names @($safe | ForEach-Object {$_.name}) $roots',
    'ROOT_FORMER_LOCATION_DID_NOT_EXPIRE',
  ],
  [
    'detection refresh requires a surviving folder',
    'RunningAppDiscovery.ps1',
    '[IO.Directory]::Exists($_)',
    '$true',
    'ROOT_MISSING_DETECTION_FOLDER_REFRESHED',
  ],
];

test('root expiry safety mutations fail at the named age assertion', async (t) => {
  for (const [name, file, from, to, expected] of selectMutations(
    cases,
    'running-app-root-expiry-mutations.test',
  ))
    await t.test(name, () => {
      const scratch = tempDir('root-expiry-mutation-');
      const source = readFileSync('powershell/' + file, 'utf8');
      assert.ok(source.includes(from), name + ': mutation point missing');
      const helper = join(scratch, file);
      writeFileSync(
        helper,
        source.replace(from, () => to),
      );
      const result = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          resolve('test/running-app-root-expiry-fixture.ps1'),
          '-Workspace',
          resolve('.'),
          '-Scratch',
          scratch,
          '-Helper',
          helper,
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000 },
      );
      assert.equal(result.status, 1, name + ': survived');
      assert.ok(
        (result.stdout + result.stderr).includes(expected),
        name + ': ' + result.stdout + result.stderr,
      );
      t.diagnostic(name + ': KILLED — ' + expected);
    });
});
