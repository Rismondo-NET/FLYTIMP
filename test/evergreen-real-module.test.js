import { runtimeSkip } from './runtime.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

// Runs the real Get-FactoryRelease and Get-FactoryVariants against the bundled Evergreen module on the
// host the bridge launches, with fixture apps in a temporary apps folder. Nothing is downloaded.
const moduleFolder = resolve('runtime/Modules/Evergreen/2608.2847.0');
const apps = {
  FixtureClean: `[PSCustomObject]@{ Version = '1.2.3'; URI = 'https://example.invalid/a.msi'; Type = 'msi'; Architecture = 'x64' }`,
  FixtureDate: `$d = ConvertTo-DateTime -DateTime 'not a date at all' -Pattern 'yyyy-MM-dd'
[PSCustomObject]@{ Version = '1.2.3'; Date = $d; URI = 'https://example.invalid/a.msi'; Type = 'msi'; Architecture = 'x64' }`,
  FixtureFetchPartial: `$record = New-Object System.Management.Automation.ErrorRecord ([System.Net.WebException]::new('fetch failed')), 'FixtureFetch', 'NotSpecified', $null
$PSCmdlet.WriteError($record)
[PSCustomObject]@{ Version = '1.2.3'; URI = 'https://example.invalid/a.msi'; Type = 'msi'; Architecture = 'x64' }`,
  FixtureFetchEmpty: `$record = New-Object System.Management.Automation.ErrorRecord ([System.Net.WebException]::new('fetch failed')), 'FixtureFetch', 'NotSpecified', $null
$PSCmdlet.WriteError($record)`,
  FixtureNothing: `$null = 1`,
  FixtureFiltered: `[PSCustomObject]@{ Version = '1.2.3'; URI = 'https://example.invalid/a.dmg'; Type = 'dmg'; Architecture = 'x64' }`,
};

test(
  'the real Evergreen module: conversion-helper errors are tolerated, other reported errors fail the read',
  { skip: process.platform !== 'win32' || runtimeSkip(moduleFolder) },
  () => {
    const root = tempDir('evergreen-real-');
    mkdirSync(join(root, 'Apps'));
    mkdirSync(join(root, 'Manifests'));
    for (const [name, body] of Object.entries(apps)) {
      writeFileSync(
        join(root, 'Apps', `Get-${name}.ps1`),
        `function Get-${name} {\n    [CmdletBinding(SupportsShouldProcess = $false)]\n    param ([Parameter(Mandatory = $false)][System.Management.Automation.PSObject] $res)\n    ${body}\n}\n`,
      );
      writeFileSync(join(root, 'Manifests', `${name}.json`), '{"Name":"Fixture","Get":{}}');
    }
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/evergreen-real-module-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Apps',
        root,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const r = JSON.parse(result.stdout.replace(/^﻿/, '').trim().split(/\r?\n/).pop());
    const emptyMessage =
      'Evergreen returned no compatible MSI/EXE. Review architecture, filters and application name.';
    // (a) clean, (b) real ConvertTo-DateTime error with output
    for (const name of ['FixtureClean', 'FixtureDate']) {
      assert.equal(r[name].release, 'https://example.invalid/a.msi', name);
      assert.equal(r[name].variants, 1, name);
    }
    // (c) fetch-style error with partial output, (d) with no output
    for (const name of ['FixtureFetchPartial', 'FixtureFetchEmpty']) {
      assert.deepEqual(
        r[name].release,
        { message: 'fetch failed', type: 'WebException', code: null, count: null },
        name,
      );
      assert.deepEqual(r[name].variants, { message: 'fetch failed', type: 'WebException' }, name);
    }
    // (e) nothing returned and no error, (f) every candidate filtered out
    assert.deepEqual(r.FixtureNothing.release, {
      message: emptyMessage,
      type: 'Exception',
      code: 'NO_COMPATIBLE_VARIANT',
      count: 0,
    });
    assert.equal(r.FixtureNothing.variants, 0);
    assert.deepEqual(r.FixtureFiltered.release, {
      message: emptyMessage,
      type: 'Exception',
      code: 'NO_COMPATIBLE_VARIANT',
      count: 1,
    });
    // (g) an unknown application still fails as before
    assert.equal(r.FixtureUnknown.release.type, 'FileNotFoundException');
    assert.equal(r.FixtureUnknown.variants.type, 'FileNotFoundException');
  },
);
