import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { tempDir } from './temp.js';
import { powershell } from './installation-generation-fixture.js';

test(
  'user registration is single-view and MSI evidence is tied to the executing user and context',
  { skip: process.platform !== 'win32' },
  () => {
    const result = powershell('test/installation-user-registration-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('user-registration-'),
    ]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /PRODUCTSEX_VERIFIED/);
    assert.match(result.stdout, /USER_REGISTRATION_PASSED/);
  },
);
