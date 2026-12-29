import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generationFixture, powershell } from './installation-generation-fixture.js';

function successful(b) {
  assert.equal(b.process.status, 0, b.process.stdout + b.process.stderr);
  assert.ok(b.result);
}
function rejected(b, code, option) {
  assert.notEqual(b.process.status, 0);
  assert.equal(b.failure?.code, code, b.process.stdout + b.process.stderr);
  if (option) assert.match(b.failure.error, option);
}
function userConfig(b) {
  const { Toolkit: t, MSI: m } = b.config;
  for (const key of ['LogPath', 'LogPathNoAdminRights'])
    assert.equal(t[key], '$envLocalAppData\\FLYTIMP\\Logs');
  for (const key of ['LogPath', 'LogPathNoAdminRights'])
    assert.equal(m[key], '$envLocalAppData\\FLYTIMP\\Logs\\MSI');
  assert.equal(t.CachePath, '$envLocalAppData\\FLYTIMP\\Cache');
  for (const key of ['TempPath', 'TempPathNoAdminRights']) assert.equal(t[key], '$envTemp');
  for (const key of ['RegPath', 'RegPathNoAdminRights']) assert.equal(t[key], 'HKCU:\\SOFTWARE');
  assert.equal(t.CompanyName, b.payload.settings.companyName);
  assert.equal(t.LogMaxHistory, b.payload.settings.logMaxHistory);
  assert.equal(t.LogMaxSize, b.payload.settings.logMaxSize);
  assert.equal(t.CompressLogs, b.payload.settings.compressLogs);
  assert.ok(b.config.Assets.Logo);
}
function guard(b) {
  const p = powershell('test/installation-user-guard-fixture.ps1', [
    '-ScriptPath',
    join(b.outputRoot, 'Source/Invoke-AppDeployToolkit.ps1'),
  ]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /USER_IDENTITY_GUARD_PASSED/);
}

test(
  'user MSI and Inno EXE use user paths, non-admin execution and an identity guard in all phases',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    for (const type of ['msi', 'exe']) {
      const b = await f.build('User ' + type, {
        type,
        recipe: { installContext: 'user' },
        release: { scope: 'user', ...(type === 'exe' ? { installerType: 'inno' } : {}) },
        msi: { ALLUSERS: '2', MSIINSTALLPERUSER: '' },
      });
      successful(b);
      userConfig(b);
      guard(b);
      const script = (await b.files())['Invoke-AppDeployToolkit.ps1'].toString();
      assert.match(script, /^    RequireAdmin = \$false\r?$/m);
      assert.doesNotMatch(script, /ALLUSERS=1|\$factoryProduct in/);
      assert.equal(b.result.toolkitVersion, '4.1.8');
      assert.equal(b.result.runtime.toolkitVersion, '4.1.8');
      assert.equal(b.result.installationPlan.context, 'user');
      assert.equal(b.result.installationPlan.registrationScope, 'currentUser');
      assert.equal(b.result.installationPlan.evidence[0].scope, 'user');
    }
  },
);

test(
  'template placeholders and copied module version are checked for both contexts',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t),
      scriptPath = join(f.runtime, 'PSADT/Invoke-AppDeployToolkit.ps1'),
      modulePath = join(f.runtime, 'PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psd1'),
      original = await readFile(scriptPath, 'utf8'),
      manifest = await readFile(modulePath, 'utf8');
    for (const context of ['system', 'user'])
      for (const change of ['missing', 'duplicate', 'version']) {
        const script =
          change === 'missing'
            ? original.replace(/^    RequireAdmin = \$true\r?\n/m, '')
            : change === 'duplicate'
              ? original.replace(
                  '    RequireAdmin = $true',
                  '    RequireAdmin = $true\r\n    RequireAdmin = $true',
                )
              : original;
        await writeFile(scriptPath, script);
        await writeFile(
          modulePath,
          change === 'version'
            ? manifest.replace("ModuleVersion = '4.1.8'", "ModuleVersion = '4.1.9'")
            : manifest,
        );
        rejected(
          await f.build(context + ' ' + change, { recipe: { installContext: context } }),
          'PSADT_TEMPLATE_INCOMPATIBLE',
        );
      }
  },
);

test(
  'user preflight names every unsupported option before packaging',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t),
      cases = [
        [
          { recipe: { updaterControl: 'disable', updaterPolicyId: 'google-chrome' } },
          /updaterControl registry/,
        ],
        [
          { recipe: { updaterControl: 'enable', updaterPolicyId: 'google-chrome' } },
          /updaterControl registry/,
        ],
        [
          {
            recipe: {
              suppressDesktopShortcut: true,
              desktopShortcutTargets: ['%LocalAppData%\\Fixture\\app.exe'],
            },
          },
          /desktop-shortcut suppression/,
        ],
        [
          { recipe: { desktopShortcutTargets: ['%LocalAppData%\\Fixture\\app.exe'] } },
          /desktopShortcutTargets/,
        ],
        [
          { recipe: { runningApp: { enabled: true, processes: [{ name: 'fixture.exe' }] } } },
          /runningApp/,
        ],
        ...['msp', 'script'].map((type) => [
          { release: { type } },
          new RegExp('package type ' + type),
        ]),
        [
          { payload: { customSource: { transforms: ['settings.mst'] } } },
          /custom-source transforms/,
        ],
        [{ payload: { customSource: { patches: ['update.msp'] } } }, /custom-source patches/],
      ];
    for (const [options, reason] of cases)
      rejected(
        await f.build('Unsupported option', {
          ...options,
          recipe: { installContext: 'user', ...options.recipe },
        }),
        'USER_CONTEXT_UNSUPPORTED_OPTION',
        reason,
      );
    const combined = await f.build('Combined options', {
      recipe: {
        installContext: 'user',
        desktopShortcutTargets: ['%LocalAppData%\\Fixture\\app.exe'],
        updaterControl: 'disable',
        updaterPolicyId: 'google-chrome',
      },
      payload: { customSource: { transforms: ['setup.mst'], patches: ['update.msp'] } },
    });
    rejected(combined, 'USER_CONTEXT_UNSUPPORTED_OPTION');
    for (const option of [
      'desktopShortcutTargets',
      'updaterControl registry',
      'custom-source transforms',
      'custom-source patches',
    ])
      assert.ok(combined.failure.error.includes(option));
  },
);

test(
  'user installer-only policies and all custom hooks are allowed and recorded as unverified',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t),
      hooks = Object.fromEntries(
        [
          'preInstall',
          'postInstall',
          'preUninstall',
          'postUninstall',
          'preRepair',
          'postRepair',
          'install',
          'uninstall',
          'repair',
        ].map((name) => [name + 'Script', "Write-Output 'unverified hook'"]),
      );
    const policies = await f.build('Installer policies', {
      recipe: {
        installContext: 'user',
        suppressDesktopShortcut: true,
        desktopShortcutMSIArgs: 'NO_DESKTOP_SHORTCUT=1',
        updaterControl: 'disable',
        updaterActions: [
          { type: 'installArgument', value: 'NO_UPDATES=1', installerTypes: ['msi'] },
        ],
      },
    });
    successful(policies);
    assert.equal(policies.result.msiArguments, 'NO_DESKTOP_SHORTCUT=1 NO_UPDATES=1');
    guard(policies);
    const custom = await f.build('User hooks', { recipe: { installContext: 'user', ...hooks } });
    successful(custom);
    guard(custom);
    assert.deepEqual(
      custom.result.installationPlan.evidence
        .find((e) => e.kind === 'custom-hooks-unverified')
        .hooks.sort(),
      Object.keys(hooks)
        .map((k) => k.replace(/Script$/, ''))
        .sort(),
    );
  },
);

test(
  'user EXEs require declared user scope and reject Inno ALLUSERS without guessing other engines',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    for (const scope of ['unknown', 'machine'])
      rejected(
        await f.build('Wrong EXE scope', {
          type: 'exe',
          recipe: { installContext: 'user' },
          release: { scope },
        }),
        'INSTALL_CONTEXT_CONTRADICTION',
        /user scope/,
      );
    for (const recipe of [
      { installArgs: '/VERYSILENT /ALLUSERS' },
      { installArgs: '/VERYSILENT "/allusers"' },
      { uninstallArgs: '/ALLUSERS' },
    ])
      rejected(
        await f.build('Inno machine flag', {
          type: 'exe',
          recipe: { installContext: 'user', ...recipe },
          release: { scope: 'user', installerType: 'inno' },
        }),
        'INSTALL_CONTEXT_CONTRADICTION',
        /ALLUSERS/,
      );
    const other = await f.build('Other engine', {
      type: 'exe',
      recipe: { installContext: 'user' },
      release: { scope: 'user', installerType: 'nullsoft' },
    });
    successful(other);
    assert.ok(
      other.result.installationPlan.evidence.some(
        (e) => e.kind === 'engine-switches-unverified' && e.engine === 'nullsoft',
      ),
    );
  },
);
