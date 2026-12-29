import test from 'node:test';
import { requireRollbackPremises } from './running-app-rollback-premises.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve, parse, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { tempDir as ordinaryTempDir } from './temp.js';
import { rollbackTempDir as tempDir } from './running-app-rollback-temp.js';
import { existsSync } from 'node:fs';

test('byte-copy containment restores deletion damage without changing a failed exit', (t) => {
  if (!requireRollbackPremises(t)) return;
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      resolve('test/running-app-rollback-fixture.ps1'),
      '-Workspace',
      resolve('.'),
      '-Scratch',
      tempDir('rollback-'),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 90000 },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ROLLBACK_CHECKS_PASSED/);
});

const x86 = 'C:/Windows/SysWOW64/WindowsPowerShell/v1.0/powershell.exe';
if (existsSync(x86))
  test('byte-copy containment preserves the same contract in the 32-bit endpoint host', (t) => {
    if (!requireRollbackPremises(t)) return;
    const result = spawnSync(
      x86,
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/running-app-rollback-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        tempDir('rollback-x86-'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 90000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /ROLLBACK_CHECKS_PASSED/);
  });

const secondVolume = process.env.FACTORY_ROLLBACK_CROSS_VOLUME_DIR;
test(
  'byte-copy containment across an explicitly configured second volume',
  {
    skip:
      !secondVolume &&
      'Set FACTORY_ROLLBACK_CROSS_VOLUME_DIR to a writable folder on another volume; no second volume assumed',
  },
  (t) => {
    if (!requireRollbackPremises(t)) return;
    const folder = resolve(secondVolume);
    assert.notEqual(
      parse(folder).root.toLowerCase(),
      parse(tmpdir()).root.toLowerCase(),
      'Configured cross-volume folder must be on a different volume from TEMP',
    );
    const withinRepo = relative(resolve('.'), folder);
    assert.ok(
      withinRepo.startsWith('..') || parse(withinRepo).root,
      'Cross-volume folder must be outside the repository',
    );
    const originalTemp = process.env.TEMP;
    let crossArea;
    try {
      process.env.TEMP = folder;
      crossArea = ordinaryTempDir('rollback-volume-');
    } finally {
      if (originalTemp === undefined) delete process.env.TEMP;
      else process.env.TEMP = originalTemp;
    }
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/running-app-rollback-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        tempDir('rollback-cross-'),
        '-CrossArea',
        crossArea,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 90000 },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /ROLLBACK_CHECKS_PASSED/);
  },
);
