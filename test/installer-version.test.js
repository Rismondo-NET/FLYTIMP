import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tempDir } from './temp.js';
import { Store } from '../server/store.js';
import {
  InstallerVersionGate,
  reassessInstallerVersionVerdicts,
} from '../server/installer-version-gate.js';
import {
  evaluateInstallerVersion,
  installerVersionPolicyVersion,
  inspectInstallerVersion,
  installerVersionMessage,
  assertInstallerVersion,
} from '../server/installer-version.js';

const root = resolve('.');
const now = () => Date.parse('2026-10-23T12:00:00.000Z');

// These literal expectations protect the corroboration threshold and fail-open rules.
const cases = [
  [
    'a supplied zero is significant',
    '3.7.4',
    { ProductVersion: '3.7.0' },
    'Setup-3.7.0.exe',
    'mismatch',
  ],
  [
    'a trailing zero outside the overlap is harmless',
    '3.7.4',
    { ProductVersion: '3.7.4.0' },
    '',
    'ok',
  ],
  [
    'short stub does not corroborate a major version',
    '1.5.2',
    { ProductVersion: '1.0' },
    '',
    'unavailable',
  ],
  [
    'three-component stub does not agree',
    '1.5.2',
    { ProductVersion: '1.0.0' },
    'Setup-1.0.0.exe',
    'unavailable',
  ],
  [
    'other major stub does not establish a mismatch',
    '3.7.4',
    { ProductVersion: '2.0.0.0' },
    'Setup-2.0.0.0.exe',
    'unavailable',
  ],
  [
    'production replay',
    '1.142.0',
    { FileVersion: '1.141.2', ProductVersion: '1.141.2' },
    'VSCodeSetup-x64-1.141.2.exe',
    'mismatch',
  ],
  [
    'embedded and filename',
    '1.142.0',
    { ProductVersion: '1.141.2' },
    'Setup-1.141.2.exe',
    'mismatch',
  ],
  ['normalised match', 'v1.142.0', { FileVersion: '1.142.0.0 build 18' }, '', 'ok'],
  ['prefix match', '34.0.3.20260826', { ProductVersion: '34.0.3' }, '', 'ok'],
  ['trailing zero match', '1.2.0', { ProductVersion: '1.2' }, '', 'ok'],
  ['suffix match', '1.2.3-beta+abc', { ProductVersion: 'v1.2.3 (release)' }, '', 'ok'],
  [
    'stub version',
    '1.142.0',
    { FileVersion: '99.2.0', ProductVersion: '1.142.0' },
    'setup-99.2.0.exe',
    'ok',
  ],
  ['one disagreement', '1.142.0', { ProductVersion: '1.141.2' }, '', 'suspect'],
  [
    'different disagreements',
    '1.142.0',
    { FileVersion: '1.141.2', ProductVersion: '6.4.2' },
    '',
    'suspect',
  ],
  ['filename alone', '1.142.0', {}, 'setup-1.141.2.exe', 'suspect'],
  ['filename tokens not independent', '1.142.0', {}, 'setup-1.141.2-copy-1.141.2.exe', 'suspect'],
  ['filename match', '1.142.0', {}, 'setup-1.142.0.exe', 'ok'],
  ['two-component filename ignored', '1.142.0', {}, 'setup-1.141.exe', 'unavailable'],
  ['product name not evidence', '1.142.0', { ProductName: 'Product 1.141.2' }, '', 'unavailable'],
  [
    'placeholders ignored',
    '1.142.0',
    { FileVersion: '0.0.0.0', ProductVersion: '1.0.0.0' },
    '',
    'unavailable',
  ],
  [
    'placeholder cannot corroborate',
    '1.142.0',
    { FileVersion: '1.0.0.0', ProductVersion: '1.141.2' },
    '',
    'suspect',
  ],
  ['empty evidence', '1.142.0', {}, '', 'unavailable'],
  [
    'uninterpretable declared',
    'latest',
    { FileVersion: '1.141.2', ProductVersion: '1.141.2' },
    '',
    'unavailable',
  ],
  [
    'uninterpretable embedded',
    '1.142.0',
    { FileVersion: 'unknown', ProductVersion: '' },
    '',
    'unavailable',
  ],
  ['identity and filename', '2.3.4', { IdentityVersion: '2.3.3.0' }, 'app-2.3.3.msix', 'mismatch'],
  ['numeric comparison', '01.142.00', { FileVersion: '1.142.0.0' }, '', 'ok'],
  [
    'large numeric components',
    '2.999999999999999999999.4',
    { FileVersion: '2.999999999999999999998.4', ProductVersion: '2.999999999999999999998.4' },
    '',
    'suspect',
  ],
];
cases.push(
  ...[
    ['17.11.5', '17.11.35303.130', 'vs_community.exe'],
    ['124.0.6367.60', '1.3.185.17', 'setup.exe'],
    ['2024.1.3', '24.1.3', 'setup.exe'],
    ['2.4.1', '2.3.0.0', 'tool-setup.exe'],
    ['3.12.4', '3.12.4150.0', 'installer.exe'],
  ].map(([declared, embedded, fileName]) => [
    `one PE resource cannot block ${declared} versus ${embedded}`,
    declared,
    { FileVersion: embedded, ProductVersion: embedded },
    fileName,
    'suspect',
  ]),
  [
    'incoherent third observation',
    '1.142.0',
    { FileVersion: '1.141.2', ProductVersion: '1.140.1' },
    'Setup-1.141.2.exe',
    'suspect',
  ],
  [
    'compatible filename overrides stub metadata',
    '1.142.0',
    { FileVersion: '6.1.2', ProductVersion: '6.1.2' },
    'Setup-1.142.0.exe',
    'ok',
  ],
  [
    'malformed dotted declared',
    '1.2..3',
    { FileVersion: '1.141.2', ProductVersion: '1.141.2' },
    '',
    'unavailable',
  ],
);
for (const [name, declared, embedded, fileName, want] of cases)
  test(name, () => assert.equal(evaluateInstallerVersion(declared, embedded, fileName), want));

test('only recorded mismatch rejects publication with the operator recovery message', () => {
  const evidence = {
    declared: '1.142.0',
    embedded: { ProductVersion: '1.141.2' },
    fileName: 'Setup-1.141.2.exe',
    verdict: 'mismatch',
  };
  const message =
    'The source lists version 1.142.0, but its installer reports 1.141.2 (file name Setup-1.141.2.exe). FLYTIMP did not publish it. This clears when the source lists a matching installer.';
  assert.equal(installerVersionMessage(evidence), message);
  assert.throws(
    () => assertInstallerVersion({ installerVersionEvidence: evidence }),
    (error) =>
      error.code === 'INSTALLER_VERSION_MISMATCH' &&
      error.status === 409 &&
      error.message === message,
  );
  for (const verdict of ['ok', 'suspect', 'unavailable'])
    assert.doesNotThrow(() =>
      assertInstallerVersion({ installerVersionEvidence: { ...evidence, verdict } }),
    );
  assert.doesNotThrow(() => assertInstallerVersion({}));
});

test('missing staged media stays unavailable despite a conflicting filename', async () => {
  const evidence = await inspectInstallerVersion(
    root,
    {
      sourcePath: tempDir('installer-missing-'),
      release: { version: '1.142.0', type: 'exe', uri: 'https://example.test/Setup-1.141.2.exe' },
    },
    { now },
  );
  assert.deepEqual(evidence, {
    declared: '1.142.0',
    embedded: {},
    fileName: 'Setup-1.141.2.exe',
    verdict: 'unavailable',
    policyVersion: installerVersionPolicyVersion,
    checkedAt: '2026-10-23T12:00:00.000Z',
  });
});

test(
  'reads generated real EXE, MSI and MSIX evidence without running installer code',
  { skip: process.platform !== 'win32' },
  async () => {
    const scratch = tempDir('installer-version-');
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(root, 'test/installer-version-fixture.ps1'),
        '-Scratch',
        scratch,
      ],
      { windowsHide: true, timeout: 60000 },
    );
    const sourcePath = join(scratch, 'Source');
    const files = join(sourcePath, 'Files');
    mkdirSync(files, { recursive: true });
    const inspect = (type, uri, extra = {}) =>
      inspectInstallerVersion(
        root,
        { sourcePath, release: { version: '1.142.0', type, uri }, ...extra },
        { now },
      );
    for (const [type, field] of [
      ['exe', 'ProductVersion'],
      ['msi', 'ProductVersion'],
      ['msix', 'IdentityVersion'],
      ['appx', 'IdentityVersion'],
    ]) {
      copyFileSync(join(scratch, `fixture.${type}`), join(files, `Installer.${type}`));
      const result = await inspect(type, `https://example.test/setup-1.141.2.${type}`);
      assert.equal(
        result.embedded[field],
        type === 'exe' ? '1.141.2' : type === 'msi' ? '1.141.2' : '1.141.2.0',
      );
      assert.equal(result.verdict, 'mismatch');
      assert.equal(result.checkedAt, '2026-10-23T12:00:00.000Z');
    }
    assert.equal(
      (await inspect('exe', 'https://example.test/download?name=setup-1.142.0.exe')).fileName,
      'download',
    );
    assert.equal(
      (await inspect('exe', 'https://example.test/Setup%2D1.141.2.exe')).fileName,
      'Setup-1.141.2.exe',
    );
    assert.equal((await inspect('exe', 'https://example.test/unsafe%2F1.141.2.exe')).fileName, '');
    assert.equal((await inspect('exe', 'https://example.test/%ZZ.exe')).fileName, '');
    // An explicit archive/custom primary is used; unrelated payload executables are never selected.
    mkdirSync(join(files, 'Archive', 'bin'), { recursive: true });
    copyFileSync(join(scratch, 'fixture.exe'), join(files, 'Archive/bin/main.exe'));
    assert.equal(
      (
        await inspect('zip', 'https://example.test/setup.zip', {
          recipe: { archiveInstaller: 'bin/main.exe' },
        })
      ).verdict,
      'suspect',
    );
    assert.equal(
      (
        await inspect('exe', '', {
          recipe: { source: 'custom' },
          installerPrimaryPath: 'Archive/bin/main.exe',
        })
      ).verdict,
      'suspect',
    );
    assert.equal(
      (await inspect('exe', '', { recipe: { source: 'custom' } })).verdict,
      'unavailable',
    );
    assert.equal(
      (await inspect('exe', '', { installerPrimaryPath: '../fixture.exe' })).verdict,
      'unavailable',
    );
    assert.equal(
      (await inspect('exe', '', { installerPrimaryPath: 'Archive/../Installer.exe' })).verdict,
      'unavailable',
    );
    for (const type of ['exe', 'msi', 'msix']) {
      writeFileSync(join(files, `Installer.${type}`), 'not an installer');
      assert.equal(
        (await inspect(type, `https://example.test/setup-1.141.2.${type}`)).verdict,
        'unavailable',
      );
      writeFileSync(
        join(files, `Installer.${type}`),
        readFileSync(join(scratch, `fixture.${type}`)).subarray(0, 32),
      );
      assert.equal(
        (await inspect(type, `https://example.test/setup-1.141.2.${type}`)).verdict,
        'unavailable',
      );
    }
    copyFileSync(join(scratch, 'bad-xml.msix'), join(files, 'Installer.msix'));
    assert.equal(
      (await inspect('msix', 'https://example.test/setup-1.141.2.msix')).verdict,
      'unavailable',
    );
    copyFileSync(join(scratch, 'fixture.exe'), join(files, 'Installer.exe'));
    const missingHelperRoot = tempDir('installer-no-helper-');
    assert.equal(
      (
        await inspectInstallerVersion(
          missingHelperRoot,
          {
            sourcePath,
            release: {
              type: 'exe',
              version: '1.142.0',
              uri: 'https://example.test/setup-1.141.2.exe',
            },
          },
          { now },
        )
      ).verdict,
      'unavailable',
    );
    mkdirSync(join(missingHelperRoot, 'powershell'));
    for (const output of ['invalid json', '{"ProductVersion":42}', '[]']) {
      writeFileSync(
        join(missingHelperRoot, 'powershell/Read-InstallerVersion.ps1'),
        `param([string]$Path)\nWrite-Output '${output}'\n`,
      );
      assert.equal(
        (
          await inspectInstallerVersion(
            missingHelperRoot,
            {
              sourcePath,
              release: {
                type: 'exe',
                version: '1.142.0',
                uri: 'https://example.test/setup-1.141.2.exe',
              },
            },
            { now },
          )
        ).verdict,
        'unavailable',
      );
    }
  },
);

test('reassessment updates old evidence and reports linked publications only when the verdict changes', (t) => {
  const store = new Store(join(tempDir('installer-reassessment-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const evidence = {
    declared: '3.7.4',
    embedded: { ProductVersion: '3.7.0' },
    fileName: 'Setup-3.7.0.exe',
    verdict: 'ok',
  };
  const bad = store.put('build', { tenantId: 'customer', installerVersionEvidence: evidence });
  const good = store.put('build', {
    tenantId: 'customer',
    installerVersionEvidence: { ...evidence, embedded: { ProductVersion: '3.7.4.0' } },
  });
  const pub = store.put('publication', { tenantId: 'customer', buildId: bad.id, appId: 'bad-app' });
  store.put('publication', { tenantId: 'customer', buildId: good.id, appId: 'good-app' });
  assert.deepEqual(reassessInstallerVersionVerdicts(store), [
    {
      tenantId: 'customer',
      publicationId: pub.id,
      appId: pub.appId,
      buildId: bad.id,
      previousVerdict: 'ok',
      verdict: 'mismatch',
    },
  ]);
  assert.equal(store.get('build', bad.id).installerVersionEvidence.verdict, 'mismatch');
  assert.equal(
    store.get('build', good.id).installerVersionEvidence.policyVersion,
    installerVersionPolicyVersion,
  );
  assert.deepEqual(reassessInstallerVersionVerdicts(store), []);
});

test('the existing backfill pass records publication reassessment once', async (t) => {
  const store = new Store(join(tempDir('installer-reassessment-backfill-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const build = store.put('build', {
    tenantId: 'customer',
    installerVersionEvidence: {
      declared: '3.7.4',
      embedded: { ProductVersion: '3.7.0' },
      fileName: 'Setup-3.7.0.exe',
      verdict: 'ok',
    },
  });
  const publication = store.put('publication', {
    tenantId: 'customer',
    buildId: build.id,
    appId: 'app',
  });
  const gate = new InstallerVersionGate(store, root);
  await gate.backfill();
  await gate.backfill();
  assert.equal(store.get('build', build.id).installerVersionEvidence.verdict, 'mismatch');
  const events = store.events('customer').filter((e) => e.action === 'installerVersion.reassessed');
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.publicationId, publication.id);
});
