import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Catalogue, normalizeWinget } from '../server/catalogue.js';
import { recipePreflight } from '../public/recipe-validation.js';
import { tempDir } from './temp.js';
test('MSIX manifest, publisher identity, icon, architecture and generated deployment commands', () => {
  const dir = tempDir('msix-test-');
  try {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/msix-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        dir,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /MSIX_CHECKS_PASSED/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('MSIX is supported generically in Evergreen and WinGet while bundles remain explicit', async () => {
  const dir = tempDir('msix-catalogue-');
  try {
    const c = new Catalogue(resolve('.'), dir, async () => ({
      items: [
        {
          version: '1.2.3.4',
          type: 'msix',
          architecture: 'x64',
          uri: 'https://example.org/application.msix',
          metadata: {},
        },
      ],
    }));
    const result = await c.variants('evergreen', 'MicrosoftTeams');
    assert.equal(result.variants[0].supported, true);
    assert.equal(result.draft.requireSignature, true);
    assert.equal(recipePreflight(result.draft, result.variants[0]).ready, true);
    for (const type of ['msix', 'appx', 'msixbundle']) {
      const [v] = normalizeWinget({
        PackageVersion: '1.0',
        InstallerType: type,
        Installers: [
          {
            Architecture: 'x64',
            InstallerUrl: 'https://example.org/package.' + type,
            InstallerSha256: 'a'.repeat(64),
          },
        ],
      });
      assert.equal(v.supported, type !== 'msixbundle');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('explicit retry bypasses cached WinGet installer metadata for every application', async () => {
  const dir = seedWinget(
    tempDir('fresh-catalogue-'),
    () => Date.parse('2026-10-15T12:00:00Z'),
    'Fixture.App',
    'Fixture App',
    '1.0',
  );
  try {
    const c = new Catalogue(resolve('.'), dir),
      recipe = { source: 'winget', wingetId: 'Fixture.App', architecture: 'x64', filters: {} };
    c.now = () => Date.parse('2026-10-15T12:00:00Z');
    let upstreamVersion = '1.0';
    c.readVariants = async () => ({
      at: c.now(),
      details: {},
      variants: [
        {
          version: upstreamVersion,
          uri: 'https://example.test/installer.msi',
          type: 'msi',
          architecture: 'x64',
          supported: true,
        },
      ],
    });
    assert.equal((await c.discover(recipe)).version, '1.0');
    upstreamVersion = '2.0';
    assert.equal((await c.discover(recipe)).version, '1.0');
    assert.equal((await c.discover(recipe, { fresh: true })).version, '2.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
