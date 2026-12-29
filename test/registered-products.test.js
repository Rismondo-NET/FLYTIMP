import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Catalogue, normalizeWinget } from '../server/catalogue.js';
import { buildKey } from '../server/reuse.js';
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
  'neutral peer evidence isolates broken entries and preserves strict bundle verification',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const scratch = tempDir('neutral-peers-');
    const setup = ps(resolve('test/neutral-peer-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    const cases = JSON.parse(
      readFileSync(join(scratch, 'peer-cases.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    assert.equal(cases.length, 51);
    for (const c of cases)
      await t.test(c.name, () => {
        for (const [kind, output, status] of [
          ['detection', c.detected ? 'Installed' : '', c.detected ? 0 : 1],
          ['requirement', 'False', 0],
        ]) {
          const file = join(scratch, `${c.name}-${kind}.ps1`);
          const result = ps(file);
          assert.equal(result.status, status, c.name + result.stdout + result.stderr);
          assert.equal(result.stdout.trim(), output, c.name + ' ' + kind);
          const explained = ps(file, ['-Explain']);
          assert.equal(explained.status, status, c.name + explained.stdout + explained.stderr);
          assert.match(explained.stdout, new RegExp(c.reason), c.name + ' ' + kind);
          assert.equal(result.stderr, '');
        }
      });
    for (const context of ['machine', 'user'])
      await t.test(`${context}-strict-mode-bundle-automatic-removal`, () => {
        const result = ps(join(scratch, `${context}-strict-bundle.ps1`));
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /STRICT_BUNDLE_PASSED/);
      });
  },
);

test(
  'neutral review regressions cover peers, paths, generic versions and strict automatic removal',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const scratch = tempDir('neutral-review-');
    const setup = ps(resolve('test/neutral-review-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    const cases = JSON.parse(
      readFileSync(join(scratch, 'review-cases.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    assert.equal(cases.length, 37);
    for (const c of cases)
      await t.test(c.name, () => {
        for (const [kind, output, status] of [
          ['detection', c.detected ? 'Installed' : '', c.detected ? 0 : 1],
          ['requirement', c.eligible ? 'True' : 'False', 0],
        ]) {
          const result = ps(join(scratch, `${c.name}-${kind}.ps1`));
          assert.equal(result.status, status, c.name + result.stdout + result.stderr);
          assert.equal(result.stdout.trim(), output, c.name + ' ' + kind);
          assert.equal(result.stderr, '');
          const explained = ps(join(scratch, `${c.name}-${kind}.ps1`), ['-Explain']);
          assert.equal(explained.status, status, c.name + explained.stderr);
          assert.match(explained.stdout, new RegExp(c.reason), c.name + ' ' + kind);
          assert.doesNotMatch(explained.stdout + explained.stderr, /Illegal characters in path/);
        }
      });
    await t.test('strict-mode-neutral-automatic-removal', () => {
      const result = ps(join(scratch, 'strict-uninstall.ps1'));
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /STRICT_NEUTRAL_PASSED/);
    });
  },
);

test(
  'registered CPUID identities use vendor versions and native payload architecture without accepting other products',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('registered-products-');
    const setup = ps(resolve('test/registered-products-fixture.ps1'), [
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
    const r = ps(
      join(scratch, 'native-bundle-existing-x86-profile-requirement.ps1'),
      [],
      join(process.env.SystemRoot, 'SysWOW64/WindowsPowerShell/v1.0/powershell.exe'),
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'True');
  },
);

const manifest = () => ({
  PackageIdentifier: 'CPUID.HWMonitor',
  PackageVersion: '1.68',
  ProductCode: 'CPUID HWMonitor_is1',
  Installers: [
    {
      Architecture: 'x86',
      InstallerType: 'inno',
      InstallerUrl: 'https://download.cpuid.com/hwmonitor/hwmonitor_1.68.exe',
      InstallerSha256: 'a'.repeat(64),
    },
  ],
});
test('reviewed HWMonitor setup offers native x64 while keeping source architecture and existing x86 profiles', async () => {
  const variants = normalizeWinget(manifest());
  assert.deepEqual(variants[0].applicationArchitectures, ['x64', 'x86']);
  assert.equal(variants[0].architecture, 'x86');
  const c = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('native-catalogue-'), now, 'CPUID.HWMonitor', 'CPUID HWMonitor'),
    undefined,
    {
      now,
      upstream: new UpstreamClient({ now }),
    },
  );
  c.cache.set('winget:CPUID.HWMonitor', {
    at: now(),
    variants,
    details: { Publisher: 'CPUID, Inc.' },
  });
  const result = await c.variants('winget', 'CPUID.HWMonitor');
  assert.equal(result.architecture, 'x64');
  assert.deepEqual(result.availableArchitectures, ['x64', 'x86']);
  for (const architecture of ['x64', 'x86']) {
    const release = await c.discover({
      source: 'winget',
      wingetId: 'CPUID.HWMonitor',
      architecture,
    });
    assert.equal(release.architecture, architecture);
    assert.equal(release.sourceArchitecture, 'x86');
    assert.deepEqual(release.applicationArchitectures, ['x64', 'x86']);
  }
  assert.equal((await c.variants('winget', 'CPUID.HWMonitor', 'arm64')).variants.length, 0);
});
test('multi-architecture corrections require exact package, product code, engine and vendor download', () => {
  for (const patch of [
    { PackageIdentifier: 'Other.Product' },
    { ProductCode: 'Other_is1' },
    { InstallerType: 'exe' },
    { Architecture: 'arm64' },
    { InstallerUrl: 'https://other.example/hwmonitor/hwmonitor_1.68.exe' },
    { InstallerUrl: 'https://download.cpuid.com/other.exe' },
    { InstallerUrl: 'https://download.cpuid.com/hwmonitor/hwmonitor_1.68.exe?changed=1' },
  ]) {
    const m = manifest();
    Object.assign(m, patch);
    Object.assign(m.Installers[0], patch);
    assert.equal(normalizeWinget(m)[0].applicationArchitectures, undefined, JSON.stringify(patch));
  }
});
test('build reuse includes installed architecture metadata', () => {
  const recipe = {
    name: 'Example',
    publisher: 'Example',
    evergreenName: 'Example',
    architecture: 'x86',
    allowedHosts: ['example.org'],
    iconSource: 'installer',
    signerPattern: '*',
    requireSignature: false,
  };
  const payload = {
    recipe,
    settings: {},
    release: { version: '1.0', architecture: 'x86', type: 'exe' },
  };
  assert.notEqual(
    buildKey(resolve('.'), payload),
    buildKey(resolve('.'), {
      ...payload,
      release: { ...payload.release, applicationArchitectures: ['x64', 'x86'] },
    }),
  );
});

test(
  'neutral registration matrix preserves native, version, scope, peer and explain protections',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('neutral-detection-');
    const setup = ps(resolve('test/neutral-detection-fixture.ps1'), [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    assert.match(setup.stdout, /NEUTRAL_MATRIX_PASSED 72/);
    const cases = JSON.parse(
      readFileSync(join(scratch, 'neutral-cases.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    assert.equal(cases.length, 39);
    for (const c of cases)
      for (const [kind, output, status] of [
        ['detection', c.detected ? 'Installed' : '', c.detected ? 0 : 1],
        ['requirement', c.eligible ? 'True' : 'False', 0],
      ]) {
        const file = join(scratch, `${c.name}-${kind}.ps1`);
        const result = ps(file);
        assert.equal(result.status, status, c.name + result.stdout + result.stderr);
        assert.equal(result.stdout.trim(), output, c.name + ' ' + kind);
        assert.equal(result.stderr, '');
        const explained = ps(file, ['-Explain']);
        assert.equal(explained.status, status, c.name + explained.stderr);
        assert.match(explained.stdout, new RegExp(c.explain), c.name + ' ' + kind);
        if (c.name.includes('incident-')) {
          const host32 = ps(
            file,
            [],
            join(process.env.SystemRoot, 'SysWOW64/WindowsPowerShell/v1.0/powershell.exe'),
          );
          assert.equal(host32.status, status, c.name + host32.stderr);
          assert.equal(host32.stdout.trim(), output, c.name + ' 32-bit host');
        }
      }
  },
);
