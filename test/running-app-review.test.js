import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';
import { readFileSync } from 'node:fs';

for (const name of [
  'user-folder-allowlist',
  'user-folder-parents',
  'record-filter',
  'cache-repeat-broad',
  'cache-duplicate-registration',
  'cache-repeat-legitimate',
  'cache-repeat-reparse',
  'guard-cache',
  'guards',
  'folder-trees',
  'learning',
  'namespace',
  'sibling',
  'identity-inputs',
  'busy-store',
])
  windowsTest(`review regression: ${name}`, (t) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
    env.PSModulePath = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/running-app-review-roots-fixture.ps1'),
        '-Root',
        resolve('.'),
        '-Output',
        tempDir('running-review-'),
        '-Case',
        name,
      ],
      { env, windowsHide: true, encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const outcome = JSON.parse(result.stdout.trim());
    assert.equal(outcome.valid, true);
    if (name === 'guard-cache') t.diagnostic(JSON.stringify(outcome.guardCounters));
  });

test('operators are warned about the pinned same-company sibling identity relation', () => {
  const guide = readFileSync('docs/RUNNING-APP-EXPERIENCE.md', 'utf8');
  assert.ok(guide.includes('same-company sibling product'), 'REVIEW_SIBLING_LIMIT_NOT_DOCUMENTED');
  assert.ok(
    guide.includes('disable discovery for that profile'),
    'REVIEW_SIBLING_MITIGATION_NOT_DOCUMENTED',
  );
});

for (const name of [
  'welcome-exact',
  'explicit-paths',
  'skip-conflict',
  'resnapshot',
  'cim-missing-name',
  'owner-sid',
  'environment-user',
  'quoted-name',
  'window-write',
  'busy-count',
  'busy-age',
  'busy-error',
  'busy-reset',
])
  windowsTest(`review flow: ${name}`, () => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
    env.PSModulePath = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/running-app-review-flow-fixture.ps1'),
        '-Root',
        resolve('.'),
        '-Output',
        tempDir('running-review-flow-'),
        '-Case',
        name,
      ],
      { env, windowsHide: true, encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout.trim()).valid, true);
  });
