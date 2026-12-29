import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, cp } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext, runInContext } from 'node:vm';
import { recipeSchema, defaults } from '../server/domain.js';
import { updaterPolicies, updaterSupport } from '../server/assignment-controls.js';
import { buildKey } from '../server/reuse.js';
import { matchUpdaterPolicy } from '../public/recipe-validation.js';
import {
  customSourcesFixture,
  customManifest,
  fillCustomUpload,
  customHash,
} from './custom-sources-fixture.js';
import { tempDir } from './temp.js';

const ps = (file, args = []) =>
  spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024 },
  );
const starters = JSON.parse(
  readFileSync(new URL('../catalog/recipes.json', import.meta.url), 'utf8'),
);
const firefox = starters.find((r) => r.evergreenName === 'MozillaFirefox');
const reject = (input, pattern) => {
  const r = recipeSchema.safeParse(input);
  assert.equal(
    r.success,
    false,
    'accepted ' +
      JSON.stringify(input.updaterActions || input.updaterPolicyId || input.updaterControl),
  );
  assert.match(r.error.issues.map((i) => i.message).join(' | '), pattern);
};

test('every maintained updater policy is complete, cites the vendor and matches known application IDs once', () => {
  const evergreen = new Set(
    JSON.parse(
      readFileSync(new URL('../catalog/evergreen.json', import.meta.url), 'utf8'),
    ).items.map((x) => x.id),
  );
  // Independently maintained spellings from the public manifest directories under
  // https://github.com/microsoft/winget-pkgs/tree/master/manifests/<initial>/<publisher>/<package>
  const winget = new Set([
    'Adobe.Acrobat.Pro',
    'Adobe.Acrobat.Reader.32-bit',
    'Adobe.Acrobat.Reader.64-bit',
    'Google.Chrome',
    'Google.Chrome.EXE',
    'Microsoft.VisualStudioCode',
    'Mozilla.Firefox',
    'Mozilla.Firefox.ESR',
    'Mozilla.Thunderbird',
    'Mozilla.Thunderbird.ESR',
    'Notepad++.Notepad++',
    'Zoom.Zoom',
  ]);
  assert.ok(updaterPolicies.length >= 7);
  assert.equal(new Set(updaterPolicies.map((p) => p.id)).size, updaterPolicies.length);
  const seen = new Map();
  for (const p of updaterPolicies) {
    assert.match(p.reference, /^https:\/\//);
    assert.ok(p.disable.length, p.id + ' has no disable setting');
    for (const id of p.match.evergreen) {
      assert.ok(evergreen.has(id), `${p.id}: Evergreen ${id} is not in the catalogue`);
      assert.ok(!seen.has('e:' + id), id + ' matches twice');
      seen.set('e:' + id, p.id);
    }
    for (const id of p.match.winget) {
      assert.ok(winget.has(id), `${p.id}: WinGet ${id} is not a reviewed manifest ID`);
      assert.ok(!seen.has('w:' + id), id + ' matches twice');
      seen.set('w:' + id, p.id);
    }
    for (const prefix of p.match.wingetPrefixes)
      assert.ok(prefix.endsWith('.'), prefix + ' must end at an ID segment');
    // An installer argument names the installer it belongs to, so a build for another installer stops.
    for (const a of [...p.disable, ...p.enable])
      if (a.type === 'installArgument')
        assert.ok(a.installerTypes?.length, p.id + ' argument without installer type');
    for (const a of [...p.disable, ...p.enable])
      if (a.type === 'registry') assert.match(a.key, /^HKLM\\SOFTWARE\\(WOW6432Node\\)?Policies\\/);
  }
  // Microsoft documents Edge's update policies for domain-joined devices only, so Edge is left out.
  assert.equal(
    matchUpdaterPolicy({ source: 'winget', wingetId: 'Microsoft.Edge' }, updaterPolicies),
    null,
  );
});

test('policies are found from the Evergreen name, WinGet ID or prefix, or chosen explicitly', () => {
  const id = (r) => matchUpdaterPolicy(r, updaterPolicies)?.id || null;
  assert.equal(id({ source: 'evergreen', evergreenName: 'GoogleChrome' }), 'google-chrome');
  assert.equal(id({ source: 'evergreen', evergreenName: 'googlechrome' }), null);
  assert.equal(id({ source: 'winget', wingetId: 'Mozilla.Firefox.ESR' }), 'mozilla-firefox');
  assert.equal(id({ source: 'winget', wingetId: 'Mozilla.Firefox.de' }), 'mozilla-firefox');
  assert.equal(
    id({ source: 'winget', wingetId: 'Mozilla.Thunderbird.ESR.fr' }),
    'mozilla-thunderbird',
  );
  assert.equal(id({ source: 'winget', wingetId: 'Adobe.Acrobat.Reader.64-bit' }), 'adobe-acrobat');
  assert.equal(id({ source: 'winget', wingetId: 'Zoom.Zoom.EXE' }), null);
  // The source type decides which identifier counts; a leftover ID from another source does not.
  assert.equal(
    id({ source: 'manual', evergreenName: 'MozillaFirefox', wingetId: 'Mozilla.Firefox' }),
    null,
  );
  assert.equal(id({ source: 'custom', updaterPolicyId: 'zoom' }), 'zoom');
  assert.equal(
    id({ source: 'evergreen', evergreenName: 'MozillaFirefox', updaterPolicyId: 'google-chrome' }),
    'google-chrome',
  );
  assert.equal(id({ source: 'custom', updaterPolicyId: 'missing' }), null);
  assert.deepEqual(
    updaterSupport({ source: 'evergreen', evergreenName: 'NotepadPlusPlus' }).modes,
    ['disable'],
  );
  assert.deepEqual(
    updaterSupport({ source: 'evergreen', evergreenName: 'MicrosoftVisualStudioCode' }).modes,
    ['disable', 'enable'],
  );
  const custom = updaterSupport({
    source: 'evergreen',
    evergreenName: 'MozillaFirefox',
    updaterActions: [{ type: 'installArgument', value: '/noupdate' }],
  });
  assert.equal(custom.source, 'profile');
  assert.deepEqual(custom.modes, ['disable']);
});

test('profiles accept maintained or custom updater settings and refuse ones the build cannot apply', () => {
  const custom = [
    {
      type: 'registry',
      key: 'HKLM\\SOFTWARE\\Policies\\Fixture Vendor\\Viewer',
      name: 'AutoUpdate',
      kind: 'DWord',
      value: 0,
    },
    {
      type: 'registry',
      key: 'HKLM\\SOFTWARE\\WOW6432Node\\Policies\\Fixture Vendor\\Viewer',
      name: 'Channel',
      kind: 'String',
      value: 'managed "stable"',
    },
    { type: 'installArgument', value: 'UPDATES=0', installerTypes: ['msi'] },
  ];
  const unmatched = { ...firefox, evergreenName: 'FixtureViewer' },
    parsed = recipeSchema.parse({
      ...unmatched,
      updaterControl: 'disable',
      updaterActions: custom,
    });
  assert.deepEqual(parsed.updaterActions, custom);
  assert.equal(
    recipeSchema.parse({ ...unmatched, updaterPolicyId: 'zoom', updaterControl: 'disable' })
      .updaterPolicyId,
    'zoom',
  );
  reject(
    { ...firefox, updaterPolicyId: 'unknown-vendor' },
    /maintained updater policy from the catalogue/,
  );
  reject({ ...firefox, updaterPolicyId: 'zoom', updaterActions: custom }, /not both/);
  reject({ ...unmatched, updaterControl: 'disable' }, /No maintained updater policy matches/);
  reject(
    { ...firefox, updaterPolicyId: 'notepad-plus-plus', updaterControl: 'enable' },
    /cannot turn built-in updates on/,
  );
  reject(
    { ...firefox, updaterControl: 'enable', updaterActions: custom },
    /only turn built-in updates off/,
  );
  for (const [action, pattern] of [
    [
      {
        type: 'registry',
        key: 'HKLM\\SOFTWARE\\Fixture\\Viewer',
        name: 'AutoUpdate',
        kind: 'DWord',
        value: 0,
      },
      /policy key under/,
    ],
    [
      {
        type: 'registry',
        key: 'HKCU\\SOFTWARE\\Policies\\Fixture',
        name: 'AutoUpdate',
        kind: 'DWord',
        value: 0,
      },
      /policy key under/,
    ],
    [
      {
        type: 'registry',
        key: 'HKLM\\SOFTWARE\\Policies\\Fixture\\',
        name: 'AutoUpdate',
        kind: 'DWord',
        value: 0,
      },
      /policy key under/,
    ],
    [
      {
        type: 'registry',
        key: 'HKLM\\SOFTWARE\\Policies\\Fix$ture',
        name: 'AutoUpdate',
        kind: 'DWord',
        value: 0,
      },
      /policy key under/,
    ],
    [
      {
        type: 'registry',
        key: 'HKLM\\SOFTWARE\\Policies\\Fixture',
        name: 'Auto\\Update',
        kind: 'DWord',
        value: 0,
      },
      /plain value name/,
    ],
    [
      {
        type: 'registry',
        key: 'HKLM\\SOFTWARE\\Policies\\Fixture',
        name: 'AutoUpdate',
        kind: 'DWord',
        value: '0',
      },
      /DWord needs a number/,
    ],
    [
      {
        type: 'registry',
        key: 'HKLM\\SOFTWARE\\Policies\\Fixture',
        name: 'AutoUpdate',
        kind: 'String',
        value: 0,
      },
      /String needs text/,
    ],
    [
      {
        type: 'registry',
        key: 'HKLM\\SOFTWARE\\Policies\\Fixture',
        name: 'AutoUpdate',
        kind: 'String',
        value: '$(Remove-Item)',
      },
      /single-line value/,
    ],
    [{ type: 'installArgument', value: '/S\r\nRemove-Item' }, /single-line argument/],
    [{ type: 'installArgument', value: '/S', installerTypes: ['msix'] }, /Invalid enum/i],
    [{ type: 'script', value: 'anything' }, /discriminator/i],
  ])
    reject({ ...unmatched, updaterControl: 'disable', updaterActions: [action] }, pattern);
});

test('clearing updater settings removes them from a saved profile without changing build keys', () => {
  const release = {
    version: '130.0',
    architecture: 'x64',
    type: 'msi',
    uri: 'https://download.example.test/fixture.msi',
    sha256: 'AA',
  };
  const key = (recipe) =>
    buildKey(resolve('.'), { recipe, settings: defaults, release }, { runtime: {}, sources: [] });
  const plain = recipeSchema.parse(firefox),
    cleared = recipeSchema.parse({ ...firefox, updaterPolicyId: null, updaterActions: null }),
    empty = recipeSchema.parse({ ...firefox, updaterActions: [] });
  assert.equal(key(plain), key(cleared));
  assert.equal(key(plain), key(empty));
  assert.notEqual(key(plain), key({ ...firefox, updaterPolicyId: 'mozilla-firefox' }));
  // A profile update merges the stored profile with the parsed input, as the recipe route does.
  const stored = {
    ...plain,
    updaterPolicyId: 'google-chrome',
    updaterActions: [{ type: 'installArgument', value: '/noupdate' }],
  };
  const saved = JSON.parse(JSON.stringify({ ...stored, ...cleared }));
  assert.equal('updaterPolicyId' in saved, false);
  assert.equal('updaterActions' in saved, false);
  const kept = JSON.parse(JSON.stringify({ ...stored, ...plain }));
  assert.equal(kept.updaterPolicyId, 'google-chrome');
});

test('updater plans set only the documented values and stop when an installer cannot take them', () => {
  const dir = tempDir('factory-updater-plans-'),
    casesPath = join(dir, 'cases.json'),
    script = join(dir, 'plans.ps1'),
    quote = (s) => "'" + s.replaceAll("'", "''") + "'";
  const evergreen = (evergreenName, updaterControl = 'disable', extra = {}) => ({
    source: 'evergreen',
    evergreenName,
    updaterControl,
    ...extra,
  });
  const custom = [
    {
      type: 'registry',
      key: 'HKLM\\SOFTWARE\\Policies\\Fixture Vendor\\Viewer',
      name: 'Channel',
      kind: 'String',
      value: 'managed "stable"',
    },
    { type: 'installArgument', value: 'UPDATES=0', installerTypes: ['msi'] },
  ];
  const cases = [
    ['chrome', evergreen('GoogleChrome'), '130.0.6723.70', 'msi', ''],
    [
      'chrome-on',
      { source: 'winget', wingetId: 'Google.Chrome.EXE', updaterControl: 'enable' },
      '130.0.6723.70',
      'exe',
      '',
    ],
    [
      'vscode',
      { source: 'winget', wingetId: 'Microsoft.VisualStudioCode', updaterControl: 'disable' },
      '1.95.3',
      'exe',
      '/VERYSILENT',
    ],
    ['vscode-old', evergreen('MicrosoftVisualStudioCode'), '1.68.1', 'exe', ''],
    ['acrobat-patch', evergreen('AdobeAcrobatDC'), '26.002.21931', 'msp', ''],
    ['notepad', evergreen('NotepadPlusPlus'), '8.7.1', 'exe', '/S'],
    ['notepad-msi', evergreen('NotepadPlusPlus'), '8.7.1', 'msi', ''],
    ['notepad-on', evergreen('NotepadPlusPlus', 'enable'), '8.7.1', 'exe', '/S'],
    [
      'zoom',
      { source: 'winget', wingetId: 'Zoom.Zoom', updaterControl: 'disable' },
      '6.2.5',
      'msi',
      '/norestart',
    ],
    ['zoom-conflict', evergreen('Zoom'), '6.2.5', 'msi', 'ZCONFIG="nogoogle=1"'],
    ['zoom-exe', evergreen('Zoom'), '6.2.5', 'exe', ''],
    [
      'firefox-locale',
      { source: 'winget', wingetId: 'Mozilla.Firefox.de', updaterControl: 'disable' },
      '131.0',
      'exe',
      '/S',
    ],
    [
      'explicit',
      { source: 'custom', updaterPolicyId: 'mozilla-thunderbird', updaterControl: 'disable' },
      '128.3.1',
      'msi',
      '',
    ],
    [
      'custom',
      evergreen('MozillaFirefox', 'disable', { updaterActions: custom }),
      '131.0',
      'msi',
      'ALLUSERS=1',
    ],
    [
      'custom-on',
      evergreen('MozillaFirefox', 'enable', { updaterActions: custom }),
      '131.0',
      'msi',
      '',
    ],
    [
      'custom-exe',
      { source: 'manual', updaterControl: 'disable', updaterActions: custom },
      '1.0',
      'exe',
      '/S',
    ],
    ['preserve', evergreen('GoogleChrome', 'preserve'), '130.0', 'msi', '/qn'],
    [
      'unknown',
      { source: 'evergreen', evergreenName: 'FixtureViewer', updaterControl: 'disable' },
      '1.0',
      'msi',
      '',
    ],
  ].map(([name, recipe, version, installerType, installArgs]) => ({
    name,
    recipe,
    release: { version },
    installerType,
    installArgs,
  }));
  writeFileSync(casesPath, JSON.stringify(cases));
  writeFileSync(
    script,
    `$ErrorActionPreference='Stop'
. ${quote(resolve('powershell/Factory.Core.ps1'))}
function Invoke-FactoryUpdaterRegistry {param($Configuration,[switch]$Remove) if(-not $Remove){foreach($action in $Configuration.actions){$script:calls+=[pscustomobject]@{key=('HKEY_LOCAL_MACHINE\\'+$action.key.Substring(5));name=$action.name;type=$action.kind;value=$action.value}}}}
$marker=@'
## MARK: Invocation
## <Perform Post-Installation tasks here>
# Fixture excludes uninstall invocation
## <Perform Post-Uninstallation tasks here>
'@
$out=foreach($case in (Get-Content -LiteralPath ${quote(casesPath)} -Raw | ConvertFrom-Json)){
  $script:calls=@()
  try{
    $plan=Get-FactoryUpdaterPlan $case.recipe $case.release ([string]$case.installerType)
    $arguments=Add-FactoryUpdaterArguments ([string]$case.installArgs) $plan
    $generated=Set-FactoryUpdaterControl $marker $case.recipe $case.release $plan
    $tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput($generated,[ref]$tokens,[ref]$errors);if($errors){throw 'Invalid generated updater syntax'}
    $generatedInstall=$generated.Split([string[]]@('# Fixture excludes uninstall invocation'),[StringSplitOptions]::None)[0].Replace('function Invoke-FactoryUpdaterRegistry {','function FixtureUpdaterRegistry {')
    & ([scriptblock]::Create($generatedInstall))
    [pscustomobject]@{name=$case.name;ok=$true;policy=$(if($plan){$plan.id}else{$null});arguments=$arguments;unchanged=($generated -ceq $marker);calls=@($script:calls)}
  }catch{[pscustomobject]@{name=$case.name;ok=$false;error=$_.Exception.Message}}
}
ConvertTo-Json -InputObject @($out) -Depth 6 -Compress
`,
  );
  const run = ps(script);
  assert.equal(run.status, 0, run.stderr);
  const r = Object.fromEntries(JSON.parse(run.stdout).map((x) => [x.name, x])),
    failed = (name, pattern) => {
      assert.equal(r[name].ok, false, name + ' was accepted');
      assert.match(r[name].error, pattern);
    };
  const chrome = 'Update{8A69D345-D564-463C-AFF1-A69D9E530F96}';
  assert.deepEqual(r.chrome.calls, [
    {
      key: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Google\\Update',
      name: chrome,
      type: 'DWord',
      value: 0,
    },
  ]);
  assert.equal(r.chrome.arguments, '');
  assert.deepEqual(
    r['chrome-on'].calls.map((c) => c.value),
    [1],
  );
  assert.deepEqual(r.vscode.calls, [
    {
      key: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Microsoft\\VSCode',
      name: 'UpdateMode',
      type: 'String',
      value: 'none',
    },
  ]);
  assert.equal(r.vscode.arguments, '/VERYSILENT');
  failed('vscode-old', /needs version 1\.69 or newer/);
  // Patch packages carry the lock too, in both registry views and for Acrobat and Reader alike.
  assert.equal(r['acrobat-patch'].policy, 'adobe-acrobat');
  assert.deepEqual(
    r['acrobat-patch'].calls.map((c) => c.key),
    [
      'Acrobat Reader',
      'WOW6432Node\\Policies\\Adobe\\Acrobat Reader',
      'Adobe Acrobat',
      'WOW6432Node\\Policies\\Adobe\\Adobe Acrobat',
    ].map(
      (k, i) =>
        'HKEY_LOCAL_MACHINE\\SOFTWARE\\' +
        (i % 2 ? k : 'Policies\\Adobe\\' + k) +
        '\\DC\\FeatureLockDown',
    ),
  );
  assert.ok(r['acrobat-patch'].calls.every((c) => c.name === 'bUpdater' && c.value === 0));
  assert.equal(r.notepad.arguments, '/S /noUpdater');
  assert.deepEqual(r.notepad.calls, []);
  assert.equal(r.notepad.unchanged, true);
  failed('notepad-msi', /given to the EXE installer, and this package installs from MSI/);
  failed('notepad-on', /no setting that turns built-in updates on/);
  assert.equal(r.zoom.arguments, '/norestart zConfig="AU2_EnableAutoUpdate=0"');
  failed('zoom-conflict', /already set zConfig/);
  failed('zoom-exe', /given to the MSI installer/);
  assert.equal(r['firefox-locale'].policy, 'mozilla-firefox');
  assert.deepEqual(
    r['firefox-locale'].calls.map((c) => c.value),
    [1],
  );
  assert.deepEqual(
    r.explicit.calls.map((c) => c.key),
    ['HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Mozilla\\Thunderbird'],
  );
  // A profile's own settings replace the Firefox policy its source would have matched.
  assert.equal(r.custom.policy, 'profile');
  assert.equal(r.custom.arguments, 'ALLUSERS=1 UPDATES=0');
  assert.deepEqual(r.custom.calls, [
    {
      key: 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Fixture Vendor\\Viewer',
      name: 'Channel',
      type: 'String',
      value: 'managed "stable"',
    },
  ]);
  failed('custom-on', /only turn built-in updates off/);
  failed('custom-exe', /custom updater setting is given to the MSI installer/);
  assert.equal(r.preserve.policy, null);
  assert.equal(r.preserve.arguments, '/qn');
  assert.equal(r.preserve.unchanged, true);
  failed('unknown', /No maintained updater policy matches/);
});

windowsTest(
  'a complete build gives the updater argument to the MSI and writes custom policy values after installation',
  async (t) => {
    const f = customSourcesFixture();
    t.after(f.close);
    const runtime = join(f.dataDir, 'runtime');
    await mkdir(runtime, { recursive: true });
    await cp(resolve('runtime/PSADT'), join(runtime, 'PSADT'), { recursive: true });
    const tool = Buffer.from('Fixture only; execution replaced');
    await writeFile(join(runtime, 'IntuneWinAppUtil.exe'), tool);
    await writeFile(
      join(runtime, 'runtime-lock.json'),
      JSON.stringify({ intuneWinSha256: customHash(tool) }),
    );
    const s = f.sources.save('lab', { name: 'Updater fixture', mode: 'installer' }, 'tester'),
      files = { 'media/setup.msi': 'Fixture MSI' },
      u = await f.sources.begin(
        'lab',
        s.id,
        customManifest(files, { primaryPath: 'media/setup.msi' }),
        'tester',
      ),
      v = await fillCustomUpload(f.sources, u, files);
    const build = async (name, updater) => {
      const recipe = recipeSchema.parse({
          ...starters[0],
          name: 'Updater ' + name,
          architecture: 'x64',
          source: 'custom',
          customSourceId: s.id,
          customSourceVersionId: v.id,
          requireSignature: false,
          detectionMode: 'custom',
          detectionScript: "Write-Output 'fixture detected'",
          iconSource: 'url',
          iconBase64:
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
          installArgs: '',
          ...updater,
        }),
        release = f.sources.discover('lab', recipe),
        customSource = await f.sources.resolveBuild('lab', recipe, release),
        outputRoot = join(f.dataDir, 'build-' + name),
        payloadPath = join(f.dataDir, name + '.json');
      await writeFile(
        payloadPath,
        JSON.stringify({
          recipe,
          release,
          customSource,
          settings: defaults,
          outputRoot,
          runtimeRoot: runtime,
        }),
      );
      const run = ps(resolve('test/custom-sources-build-fixture.ps1'), [
        '-PayloadPath',
        payloadPath,
      ]);
      if (run.status !== 0) return { error: run.stdout + run.stderr };
      return {
        result: JSON.parse(run.stdout.match(/CUSTOM_BUILD_RESULT:(.*)/)[1]),
        script: await readFile(join(outputRoot, 'Source', 'Invoke-AppDeployToolkit.ps1'), 'utf8'),
      };
    };
    const zoom = await build('zoom', { updaterPolicyId: 'zoom', updaterControl: 'disable' });
    assert.equal(zoom.error, undefined, zoom.error);
    assert.match(
      zoom.script,
      /Start-ADTMsiProcess -Action Install [^\r\n]*zConfig="AU2_EnableAutoUpdate=0"/,
    );
    assert.doesNotMatch(zoom.script, /Set-ADTRegistryKey/);
    assert.deepEqual(zoom.result.updaterControl, {
      mode: 'disable',
      policy: 'zoom',
      name: 'Zoom Workplace',
      registryValues: 0,
      installArguments: ['zConfig="AU2_EnableAutoUpdate=0"'],
    });
    const custom = await build('custom', {
      updaterControl: 'disable',
      updaterActions: [
        {
          type: 'registry',
          key: 'HKLM\\SOFTWARE\\Policies\\Fixture Vendor\\Viewer',
          name: 'AutoUpdate',
          kind: 'DWord',
          value: 0,
        },
      ],
    });
    assert.equal(custom.error, undefined, custom.error);
    const lines = custom.script.split(/\r?\n/),
      set = lines.findIndex((l) => l.includes('Invoke-FactoryUpdaterRegistry ([')),
      install = lines.findIndex((l) => /^\s+Start-ADTMsiProcess -Action Install /.test(l));
    const encoded = lines[set].match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)[1];
    assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')).actions, [
      {
        type: 'registry',
        key: 'HKLM\\SOFTWARE\\Policies\\Fixture Vendor\\Viewer',
        name: 'AutoUpdate',
        kind: 'DWord',
        value: 0,
      },
    ]);
    assert.ok(set > install && install > 0, 'policy value is written after installation');
    assert.equal(custom.result.updaterControl.policy, 'profile');
    const wrong = await build('wrong', {
      updaterPolicyId: 'notepad-plus-plus',
      updaterControl: 'disable',
    });
    assert.match(
      wrong.error || '',
      /given to the EXE installer, and this package installs from MSI/,
    );
    const none = await build('none', {});
    assert.equal(none.error, undefined, none.error);
    assert.equal(none.result.updaterControl, undefined);
  },
);

const uiSource = readFileSync(
  new URL('../public/assignment-controls-ui.js', import.meta.url),
  'utf8',
);
function uiContext() {
  const c = {
    tenantId: 'lab',
    state: { tenant: { directoryId: 'directory' } },
    esc: (v) =>
      String(v ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
    policies: updaterPolicies,
    matcher: matchUpdaterPolicy,
  };
  runInNewContext(uiSource, c);
  runInContext('updaterCatalogue={policies,match:matcher}', c);
  return c;
}
const uiForm = (elements) => ({
  elements: Object.fromEntries(
    Object.entries(elements).map(([k, v]) => [k, typeof v === 'object' ? v : { value: String(v) }]),
  ),
});

test('the application form shows the matched policy and reads custom updater lines', () => {
  const c = uiContext();
  const firefoxHtml = c.recipeInstallerFields({
    source: 'evergreen',
    evergreenName: 'MozillaFirefox',
    updaterControl: 'disable',
  });
  assert.match(firefoxHtml, /Matched from the source: Mozilla Firefox/);
  assert.match(firefoxHtml, /<option value="disable" selected>/);
  assert.match(firefoxHtml, /<option value="enable" >Enable built-in updates/);
  assert.match(
    firefoxHtml,
    /href="https:\/\/firefox-admin-docs\.mozilla\.org\/[^"]+" target="_blank" rel="noopener noreferrer"/,
  );
  assert.match(firefoxHtml, /Needs version 60\.0 or newer/);
  const notepad = c.recipeInstallerFields({
    source: 'evergreen',
    evergreenName: 'NotepadPlusPlus',
  });
  assert.doesNotMatch(notepad, /value="enable"/);
  assert.match(notepad, /value="disable"/);
  const manual = c.recipeInstallerFields({ source: 'manual' });
  assert.match(manual, /None matched from the source/);
  assert.match(manual, /name="updaterControl" disabled/);
  assert.match(manual, /vendor’s own updater behavior is kept/);
  const chosen = c.recipeInstallerFields({
    source: 'custom',
    updaterPolicyId: 'zoom',
    updaterControl: 'disable',
  });
  assert.match(chosen, /<option value="zoom" selected>Zoom Workplace/);
  assert.match(chosen, /AU2_EnableAutoUpdate/);
  const lines =
    'registry | HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Fixture | Channel | string | a|b\nargument | /noupdate | exe\n\nregistry | HKLM\\SOFTWARE\\Policies\\Fixture | AutoUpdate | DWORD | 0';
  const actions = c.parseUpdaterActions(lines);
  assert.deepEqual(JSON.parse(JSON.stringify(actions)), [
    {
      type: 'registry',
      key: 'HKLM\\SOFTWARE\\Policies\\Fixture',
      name: 'Channel',
      kind: 'String',
      value: 'a|b',
    },
    { type: 'installArgument', value: '/noupdate', installerTypes: ['exe'] },
    {
      type: 'registry',
      key: 'HKLM\\SOFTWARE\\Policies\\Fixture',
      name: 'AutoUpdate',
      kind: 'DWord',
      value: 0,
    },
  ]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(c.parseUpdaterActions(c.updaterLines(actions)))),
    JSON.parse(JSON.stringify(actions)),
  );
  const customHtml = c.recipeInstallerFields({
    source: 'manual',
    updaterControl: 'disable',
    updaterActions: actions,
  });
  assert.match(customHtml, /<option value="@custom" selected>/);
  assert.match(
    customHtml,
    /<textarea name="updater-actions"[^>]*>registry \| HKLM\\SOFTWARE\\Policies\\Fixture \| Channel/,
  );
  for (const bad of [
    'registry | HKLM\\SOFTWARE\\Policies\\Fixture | AutoUpdate | QWord | 0',
    'registry | HKLM\\SOFTWARE\\Policies\\Fixture | AutoUpdate | DWord | off',
    'argument |',
    'script | anything',
  ])
    assert.throws(() => c.parseUpdaterActions(bad), /Custom updater setting 1: use/);
  const read = (elements) => {
    const data = { 'updater-policy': 'x', 'updater-actions': 'y' };
    c.readUpdaterFields(uiForm(elements), data);
    return JSON.parse(JSON.stringify(data));
  };
  assert.deepEqual(read({ 'updater-policy': '', updaterControl: 'disable' }), {
    updaterControl: 'disable',
    updaterPolicyId: null,
    updaterActions: null,
  });
  assert.deepEqual(read({ 'updater-policy': 'zoom', updaterControl: 'disable' }), {
    updaterControl: 'disable',
    updaterPolicyId: 'zoom',
    updaterActions: null,
  });
  assert.deepEqual(
    read({ 'updater-policy': '', updaterControl: { value: 'disable', disabled: true } }),
    { updaterControl: 'preserve', updaterPolicyId: null, updaterActions: null },
  );
  assert.deepEqual(
    read({
      'updater-policy': '@custom',
      updaterControl: 'disable',
      'updater-actions': 'argument | /noupdate',
    }).updaterActions,
    [{ type: 'installArgument', value: '/noupdate' }],
  );
  assert.throws(
    () => read({ 'updater-policy': '@custom', updaterControl: 'disable', 'updater-actions': ' ' }),
    /Enter the custom updater settings/,
  );
  // The review step names what the package will do.
  assert.equal(
    c.updaterSummary(
      uiForm({
        source: 'winget',
        wingetId: 'Google.Chrome',
        'updater-policy': '',
        updaterControl: 'disable',
      }),
    ),
    'Disabled with the Google Chrome policy',
  );
  assert.equal(
    c.updaterSummary(
      uiForm({
        source: 'custom',
        'updater-policy': 'mozilla-thunderbird',
        updaterControl: 'enable',
      }),
    ),
    'Enabled with the Mozilla Thunderbird policy',
  );
  assert.equal(
    c.updaterSummary(
      uiForm({ source: 'manual', 'updater-policy': '@custom', updaterControl: 'disable' }),
    ),
    'Disabled with custom settings',
  );
  assert.equal(
    c.updaterSummary(
      uiForm({
        source: 'manual',
        'updater-policy': '',
        updaterControl: { value: 'preserve', disabled: true },
      }),
    ),
    'Vendor behavior kept',
  );
});

test('a finished build names the updater setting it applied', () => {
  const c = {};
  runInNewContext(
    readFileSync(new URL('../public/installation-context-ui.js', import.meta.url), 'utf8') +
      '\n' +
      readFileSync(new URL('../public/job-ui.js', import.meta.url), 'utf8'),
    c,
  );
  assert.equal(
    c.jobOutcome({
      kind: 'build',
      status: 'succeeded',
      result: {
        updaterControl: { mode: 'disable', policy: 'google-chrome', name: 'Google Chrome' },
      },
    }),
    'Package ready. Built-in updates disabled with the Google Chrome policy.',
  );
  assert.equal(
    c.jobOutcome({
      kind: 'build',
      status: 'succeeded',
      result: { updaterControl: { mode: 'disable', policy: 'profile', name: 'custom' } },
    }),
    'Package ready. Built-in updates disabled with custom settings.',
  );
});
