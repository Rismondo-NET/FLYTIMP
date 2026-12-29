import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';
import { powershellEnv } from './powershell-env.js';

test('removal checks ownership, idle state and confirmation before deleting files', () => {
  const sandbox = tempDir('platform removal ');
  const deep = resolve(sandbox, 'deep', 'a'.repeat(140), 'b'.repeat(140));
  mkdirSync(deep, { recursive: true });
  writeFileSync(resolve(deep, 'test.txt'), 'fixture');
  const result = spawnSync(
    process.platform === 'win32' ? 'powershell.exe' : 'pwsh',
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      resolve('test/platform-removal.ps1'),
      sandbox,
    ],
    { encoding: 'utf8', timeout: 90000, windowsHide: true, env: powershellEnv() },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /Pause active rollouts/);
  assert.match(result.stdout, /Data may be incomplete/);
  assert.match(result.stdout, /REMOVAL_PASSED/);
});

test(
  'launcher reports the exit code after removal deleted it',
  {
    skip: process.platform !== 'win32',
  },
  () => {
    const source = readFileSync('powershell/Remove.cmd', 'utf8');
    assert.match(source, /cd \/d "%SystemRoot%"/i);
    const run = (code, remove) => {
      const folder = join(tempDir('removal launcher '), 'installed');
      const launcher = join(folder, 'Remove.cmd');
      mkdirSync(folder);
      writeFileSync(launcher, source);
      const removal = remove ? 'Remove-Item -LiteralPath $PSScriptRoot -Recurse -Force;' : '';
      writeFileSync(join(folder, 'Remove-Platform.ps1'), removal + 'exit ' + code);
      const result = spawnSync('cmd.exe', ['/d', '/c', `""${launcher}""`], {
        encoding: 'utf8',
        timeout: 60000,
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      assert.equal(existsSync(folder), !remove);
      return [result.status, result.stderr];
    };
    assert.deepEqual(run(0, true), [0, '']);
    assert.deepEqual(run(1, true), [1, '']);
    assert.deepEqual(run(0, false), [0, '']);
    assert.deepEqual(run(1, false), [1, '']);
    assert.deepEqual(run(-196608, false), [1, '']);
  },
);
