import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Catalogue, normalizeWinget } from '../server/catalogue.js';
import { sourceScope } from '../server/installation-context.js';
import { tempDir } from './temp.js';

const hash = 'A'.repeat(64),
  id = 'MicrosoftVisualStudioCode';
const candidate = (Platform, version = '1.2.3') => ({
  version,
  uri: `https://example.test/${Platform}.exe`,
  type: 'exe',
  architecture: 'x64',
  sourceArchitecture: 'x64',
  sha256: hash,
  metadata: { Platform, Channel: 'Stable' },
});
const recipe = {
  source: 'evergreen',
  evergreenName: id,
  architecture: 'x64',
  filters: { Channel: 'Stable' },
};
const now = () => Date.parse('2026-10-12T12:00:00Z');
function fixture(candidates) {
  return new Catalogue(
    resolve('.'),
    seedWinget(tempDir('evergreen-scope-'), now, 'Microsoft.VisualStudioCode', 'Code'),
    async (_root, action, { recipe: r }) => {
      if (action === 'Variants') return { items: candidates };
      assert.equal(action, 'Discover');
      const filtered = candidates.filter((c) =>
        Object.entries(r.filters || {}).every(([key, value]) => c.metadata[key] === value),
      );
      return { ...filtered[0], candidates: filtered };
    },
    { now },
  );
}

test('the Evergreen adapter maps only the verified VS Code system platforms and explicit user suffixes', () => {
  for (const [Platform, expected] of [
    ['win32-x64', 'machine'],
    ['win32-arm64', 'machine'],
    ['win32-x64-user', 'user'],
    ['win32-arm64-user', 'user'],
    ['win32', 'unknown'],
    ['win32-x64-archive', 'unknown'],
    ['other', 'unknown'],
  ])
    assert.equal(
      sourceScope({ source: 'evergreen', evergreenName: id, metadata: { Platform } }),
      expected,
    );
  for (const evergreenName of ['Unmapped', 'VisualStudioCode', 'toString', '__proto__'])
    assert.equal(
      sourceScope({
        source: 'evergreen',
        evergreenName,
        scope: 'machine',
        metadata: { Platform: 'win32-x64-user', Scope: 'machine' },
      }),
      'unknown',
    );
});

test('VS Code discovery keeps the starter platform and skips an earlier user candidate for system recipes', async () => {
  const user = candidate('win32-x64-user', '2.0'),
    machine = candidate('win32-x64', '1.0'),
    c = fixture([user, machine]);
  const starter = JSON.parse(
    readFileSync(new URL('../catalog/recipes.json', import.meta.url), 'utf8'),
  ).find((r) => r.evergreenName === id);
  assert.equal(starter.filters.Platform, 'win32-x64');
  assert.equal((await c.discover(starter)).uri, machine.uri);
  assert.equal((await c.discover(recipe)).uri, machine.uri);
  assert.equal((await c.discover({ ...recipe, installContext: 'user' })).uri, user.uri);
  for (const context of ['system', 'user', 'system']) {
    const result = await c.variants('evergreen', id, 'x64', { context });
    assert.equal(
      result.variants.find((v) => v.compatible).scope,
      context === 'user' ? 'user' : 'machine',
    );
  }
  assert.ok(c.cache.get('evergreen:' + id).variants.every((v) => !Object.hasOwn(v, 'compatible')));
});

test('unmapped Evergreen apps retain their first candidate and undeclared user scope is rejected', async () => {
  const first = candidate('win32-x64-user', '2.0'),
    c = fixture([first, candidate('win32-x64', '1.0')]);
  assert.equal((await c.discover({ ...recipe, evergreenName: 'Unmapped' })).uri, first.uri);
  await assert.rejects(
    c.discover({ ...recipe, evergreenName: 'Unmapped', installContext: 'user' }),
    (error) =>
      error.code === 'NO_COMPATIBLE_VARIANT' && /Source does not declare/.test(error.message),
  );
  await assert.rejects(
    fixture([first]).discover(recipe),
    (error) => error.code === 'NO_COMPATIBLE_VARIANT' && /scope user/.test(error.message),
  );
});

test('the VS Code scope adapter prevents a user release from taking a machine mirror with the same hash', async () => {
  const original = candidate('win32-x64-user'),
    c = fixture([original]);
  c.overrides['evergreen:' + id] = { pinnedDownloadSource: 'Microsoft.VisualStudioCode' };
  c.cache.set('winget:Microsoft.VisualStudioCode', {
    at: now(),
    details: {},
    variants: normalizeWinget({
      PackageVersion: original.version,
      InstallerType: 'exe',
      Scope: 'machine',
      Installers: [
        {
          Architecture: 'x64',
          InstallerUrl: 'https://example.test/mirror.exe',
          InstallerSha256: hash,
        },
      ],
    }),
  });
  const result = await c.discover({ ...recipe, installContext: 'user' });
  assert.equal(result.uri, original.uri);
  assert.equal(result.originalUri, undefined);
  assert.equal(
    (await c.pinnedDownload(id, { ...original, source: 'evergreen', evergreenName: id })).uri,
    original.uri,
  );
});

test(
  'Get-FactoryRelease preserves filtering, rank and descending version while returning every candidate',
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
        resolve('test/evergreen-scope-fixture.ps1'),
        '-Workspace',
        resolve('.'),
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const { all, filtered, emptyError, scenarios, msix, neutral } = JSON.parse(
      result.stdout.replace(/^\uFEFF/, ''),
    );
    for (const target of ['x64', 'x86']) {
      assert.equal(neutral[target].architecture, target);
      assert.equal(neutral[target].sourceArchitecture, 'neutral');
    }
    assert.equal(neutral.arm64, 'NO_COMPATIBLE_VARIANT');
    // A Type=msix filter must not undo an earlier architecture or filter rejection.
    for (const name of ['typeFirst', 'releaseFirst'])
      assert.deepEqual(
        msix[name].candidates.map((c) => [c.uri, c.sourceArchitecture]),
        [['https://example.test/production-windows-x64/App-x64.msix', 'x64']],
        name,
      );
    assert.deepEqual(
      msix.arm64.candidates.map((c) => c.sourceArchitecture),
      ['arm64'],
    );
    assert.deepEqual(
      all.candidates.map((c) => [c.type, c.version]),
      [
        ['msi', '8.0'],
        ['msi', '7.0'],
        ['exe', '9.0'],
        ['exe', '8.0'],
      ],
    );
    const { candidates, ...first } = all;
    assert.deepEqual(first, candidates[0]);
    assert.equal(candidates[2].sha256, hash);
    assert.equal(candidates[3].sha256, 'B'.repeat(64));
    assert.ok(candidates.every((c) => c.sourceArchitecture === 'x64'));
    assert.equal(filtered.candidates.length, 3);
    assert.ok(filtered.candidates.every((c) => c.metadata.Platform === 'win32-x64'));
    assert.match(emptyError, /Evergreen returned no compatible MSI\/EXE/);
    // Only errors raised by a ConvertTo-* helper are tolerated.
    assert.deepEqual(scenarios.warn, { uri: 'https://example.test/warn.exe' });
    // A tolerated error with no output is an empty source: typed, count 0.
    assert.deepEqual(scenarios['warn-empty'], {
      message: emptyError,
      type: 'Exception',
      code: 'NO_COMPATIBLE_VARIANT',
      count: 0,
    });
    // A fetch-style error fails even when partial output was returned, keeping its original exception.
    const fetchFailure = {
      message: 'fetch failed',
      type: 'WebException',
      code: null,
      count: null,
    };
    assert.deepEqual(scenarios['fetch-partial'], fetchFailure);
    assert.deepEqual(scenarios['fetch-empty'], fetchFailure);
    // With a tolerated and a non-tolerated error, the non-tolerated one is reported.
    assert.deepEqual(scenarios.mixed, fetchFailure);
    assert.deepEqual(scenarios.throw, {
      message: 'terminating evergreen failure',
      type: 'RuntimeException',
      code: null,
      count: null,
    });
    // Nothing usable survives: typed, with the pre-filter candidate count and unchanged wording.
    for (const [mode, count] of [
      ['rejected', 2],
      ['none', 0],
    ])
      assert.deepEqual(scenarios[mode], {
        message: emptyError,
        type: 'Exception',
        code: 'NO_COMPATIBLE_VARIANT',
        count,
      });
    // The variants read applies the same rule.
    assert.deepEqual(scenarios['variants-warn'], { count: 1 });
    assert.deepEqual(scenarios['variants-warn-empty'], { count: 0 });
    assert.deepEqual(scenarios['variants-none'], { count: 0 });
    for (const mode of ['fetch-partial', 'fetch-empty', 'mixed'])
      assert.deepEqual(scenarios['variants-' + mode], {
        message: 'fetch failed',
        type: 'WebException',
      });
    assert.deepEqual(scenarios['variants-throw'], {
      message: 'terminating evergreen failure',
      type: 'RuntimeException',
    });
  },
);
