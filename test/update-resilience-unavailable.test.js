import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

for (const bits of [64, 32])
  test(
    `unavailable verification preserves success from a ${bits}-bit host`,
    { skip: process.platform !== 'win32' },
    () => {
      const result = spawnSync(
        bits === 32
          ? join(process.env.WINDIR, 'SysWOW64/WindowsPowerShell/v1.0/powershell.exe')
          : 'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          resolve('test/update-resilience-unavailable-fixture.ps1'),
          '-Workspace',
          resolve('.'),
          '-Scratch',
          tempDir('factory-verifier-unavailable-'),
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 60000 },
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /UNAVAILABLE_VERIFIER_CHECKS_PASSED/);
    },
  );
