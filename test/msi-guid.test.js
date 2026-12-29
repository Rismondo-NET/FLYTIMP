// The MSI's ProductCode and UpgradeCode are placed into generated script text, so the generator accepts
// only the registry GUID form. These cases need Windows PowerShell and Windows Installer, not the packaging runtime.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

test(
  'the generator refuses MSI product and upgrade codes that are not GUIDs',
  { skip: process.platform !== 'win32' },
  () => {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/msi-guid-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        tempDir('msi-guid-'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 90000, maxBuffer: 4 * 1024 * 1024 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const byName = Object.fromEntries(
      JSON.parse(result.stdout.replace(/^﻿/, '')).map((r) => [r.name, r]),
    );
    for (const accepted of ['valid', 'no upgrade code', 'empty upgrade code'])
      assert.equal(byName[accepted].code, null, accepted);
    for (const refused of [
      'marker in upgrade code',
      'marker in product code',
      'no braces',
      'trailing newline',
      'short',
      'msi crafted',
    ])
      assert.equal(byName[refused].code, 'MSI_PROPERTY_INVALID', refused);
    // A valid MSI reads exactly as before: values are returned unchanged.
    assert.equal(byName['msi good'].code, null);
    assert.equal(byName['msi good'].productCode, '{12345678-1234-1234-1234-123456789012}');
    assert.equal(byName['msi good'].upgradeCode, '{ABCDEF01-abcd-EF01-2345-6789abcdef01}');
  },
);
