import { tempDir } from './temp.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

test(
  'generated packages preserve Unicode quotes and hostile metadata as data under Windows PowerShell 5.1',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('factory-script-generation-');
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/script-generation-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        scratch,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
    );
    assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
    assert.match(result.stdout, /SCRIPT_GENERATION_CHECKS_PASSED/);
    assert.equal(existsSync(scratch), false);
  },
);
