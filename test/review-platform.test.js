import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { tempDir } from './temp.js';
for (const scenario of ['acl', 'modules', 'private', 'recovery'])
  test('platform review guards: ' + scenario, { skip: process.platform !== 'win32' }, () => {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/review-platform-fixture.ps1'),
        '-Root',
        resolve('.'),
        '-Scratch',
        tempDir('review-platform-'),
        '-Case',
        scenario,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PLATFORM_GUARDS_PASSED/);
  });
