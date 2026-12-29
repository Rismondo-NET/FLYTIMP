import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Catalogue, normalizeWinget } from '../server/catalogue.js';
import { tempDir } from './temp.js';
import { UpstreamClient } from '../server/upstream.js';
const now = () => Date.parse('2026-10-15T12:00:00Z');
const ps = (file, args = [], host = 'powershell.exe') =>
  spawnSync(host, ['-NoProfile', '-NonInteractive', '-File', file, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60000,
  });
test(
  'shared detection handles changing keys, registry views, binary versions, product identity and architecture',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('factory-general-detection-');
    const setup = ps(resolve('test/detection-profiles-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    const cases = JSON.parse(
      readFileSync(join(scratch, 'cases.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    for (const c of cases)
      for (const [kind, output, status] of [
        ['requirement', c.eligible ? 'True' : 'False', 0],
        ['detection', c.detected ? 'Installed' : '', c.detected ? 0 : 1],
      ]) {
        const r = ps(join(scratch, `${c.name}-${kind}.ps1`));
        assert.equal(r.status, status, c.name + r.stderr);
        assert.equal(r.stdout.trim(), output, c.name);
        assert.equal(r.stderr, '');
      }
    for (const c of cases.filter((c) => c.eligible || c.name.startsWith('bundle-'))) {
      for (const [kind, output, status] of [
        ['requirement', c.eligible ? 'True' : 'False', 0],
        ['detection', c.detected ? 'Installed' : '', c.detected ? 0 : 1],
      ]) {
        const r = ps(
          join(scratch, `${c.name}-${kind}.ps1`),
          [],
          join(process.env.SystemRoot, 'SysWOW64/WindowsPowerShell/v1.0/powershell.exe'),
        );
        assert.equal(r.status, status, c.name + r.stderr);
        assert.equal(r.stdout.trim(), output, c.name);
      }
    }
    const explained = ps(join(scratch, 'wrong-architecture-requirement.ps1'), ['-Explain']);
    assert.match(explained.stdout, /Skipping .*architecture x86 differs from x64/);
  },
);
test('catalogue keeps manifest registration identities and does not invent per-product paths', async () => {
  const [variant] = normalizeWinget({
    PackageVersion: '3.0',
    Publisher: 'Example',
    AppsAndFeaturesEntries: [
      { DisplayName: 'Unfamiliar Editor', Publisher: 'Example Ltd', UpgradeCode: 'upgrade' },
    ],
    Installers: [
      {
        Architecture: 'x64',
        InstallerType: 'exe',
        InstallerUrl: 'https://example.org/a.exe',
        InstallerSha256: 'a'.repeat(64),
      },
    ],
  });
  assert.deepEqual(variant.appsAndFeaturesEntries, [
    { DisplayName: 'Unfamiliar Editor', Publisher: 'Example Ltd', UpgradeCode: 'upgrade' },
  ]);
  const c = new Catalogue(resolve('.'), tempDir('factory-general-catalogue-'), undefined, {
    now,
    upstream: new UpstreamClient({ now }),
  });
  c.entries.push({ provider: 'winget', id: 'Unknown.Editor', name: 'Unfamiliar Editor' });
  c.cache.set('winget:Unknown.Editor', {
    at: now(),
    details: { Publisher: 'Example' },
    variants: [variant],
  });
  const { draft } = await c.variants('winget', 'Unknown.Editor', 'x64');
  assert.equal(draft.detectionFile, '');
  assert.equal(draft.detectionPath, '');
  const generator = readFileSync('powershell/Detection.ps1', 'utf8');
  assert.doesNotMatch(
    generator,
    /Jabra|Brave|Thunderbird|draw\.io|detection-profiles|wingetId|evergreenName/,
  );
  assert.deepEqual(JSON.parse(readFileSync('catalog/detection-profiles.json', 'utf8')), []);
});
