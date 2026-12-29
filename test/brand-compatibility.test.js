import test from 'node:test';
import assert from 'node:assert/strict';
import { publicationMarker, matchesPublication } from '../server/brand.js';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('publication attribution accepts both generations without matching another upload', () => {
  const key = '88c00826-68c2-4dc0-9772-2f859bf7b020';
  assert.equal(publicationMarker(key), `FLYTIMP publication=${key}`);
  for (const brand of ['FLYTIMP', 'PackageFactoryConsole']) {
    assert.equal(matchesPublication(`${brand} publication=${key}`, key), true);
    assert.equal(matchesPublication(`${brand} publication=${key}-other`, key), false);
    assert.equal(matchesPublication(`${brand} publication=${key}`, 'other'), false);
  }
  assert.equal(matchesPublication(undefined, key), false);
  assert.equal(matchesPublication('FLYTIMP publication=undefined', undefined), false);
});

test(
  'installation identity preserves legacy roots and rejects collisions',
  { skip: process.platform !== 'win32' },
  () => {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        fileURLToPath(new URL('./platform-identity-fixture.ps1', import.meta.url)),
      ],
      { stdio: 'pipe', windowsHide: true },
    );
  },
);
