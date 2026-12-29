import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { powershell } from './installation-generation-fixture.js';
import { tempDir } from './temp.js';

for (const scenario of [
  'preclose reboot',
  'success without verifier',
  'success with an unavailable detector',
  'snapshot discarded before failed verification',
])
  test(
    `the generated package entry point handles ${scenario}`,
    { skip: process.platform !== 'win32' },
    () => {
      const scratch = tempDir('generated-recovery-');
      const result = powershell('test/generated-recovery-entry-fixture.ps1', [
        '-Workspace',
        resolve('.'),
        '-Scratch',
        scratch,
        '-Scenario',
        scenario,
      ]);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /GENERATED_RECOVERY_ENTRY_PASSED/);
    },
  );
