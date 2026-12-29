import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { tempDir } from './temp.js';

test('optional file locks serialize protection, release after holder crash and ignore old global names', () => {
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/running-app-protective-lock-fixture.ps1'),
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('optional-lock-'),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /OPTIONAL_LOCK_CHECKS_PASSED/);
});

test('optional lock exclusivity and crash cleanup mutations fail at named assertions', () => {
  for (const [from, to, assertion] of [
    [
      "(Join-Path $Area '.optional.lock')",
      "(Join-Path $Area ([guid]::NewGuid().ToString('N')+'.lock'))",
      'OPTIONAL_FILE_LOCK_NOT_EXCLUSIVE',
    ],
    [
      '[IO.FileOptions]::DeleteOnClose',
      '[IO.FileOptions]::None',
      'OPTIONAL_LOCK_NOT_DELETE_ON_CLOSE',
    ],
    ['[IO.FileMode]::OpenOrCreate', '[IO.FileMode]::CreateNew', 'OPTIONAL_STALE_LOCK_BLOCKED'],
  ]) {
    const scratch = tempDir('optional-lock-mutant-');
    const helper = resolve(scratch, 'mutated.ps1');
    const source = readFileSync('powershell/RunningAppRollback.ps1', 'utf8');
    assert.ok(source.includes(from), 'optional lock mutation target exists');
    writeFileSync(helper, source.replaceAll(from, to));
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/running-app-protective-lock-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        resolve(scratch, 'area'),
        '-Helper',
        helper,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.ok((result.stdout + result.stderr).includes(assertion), result.stdout + result.stderr);
  }
});
