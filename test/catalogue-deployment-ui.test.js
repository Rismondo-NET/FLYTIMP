import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { recipePreflight } from '../public/recipe-validation.js';
import { Catalogue, normalizeWinget } from '../server/catalogue.js';
import { recipeSchema } from '../server/domain.js';
import { evergreenFixture, now } from './evergreen-renames-fixture.js';
import { DOMParser } from '@xmldom/xmldom';

const source = readFileSync(new URL('../public/msp-ui.js', import.meta.url), 'utf8');
const variant = (extra = {}) => ({
  source: 'winget',
  type: 'msi',
  installerType: 'wix',
  version: '2.4.0',
  architecture: 'arm64',
  sourceArchitecture: 'arm64',
  scope: 'machine',
  supported: true,
  compatible: true,
  reason: 'Source declares machine scope',
  code: null,
  uri: 'https://github.com/vendor/app/releases/download/2.4/app.msi',
  sha256: 'A'.repeat(64),
  locale: 'de-DE',
  installArgs: '/qn FEATURE=selected',
  productCode: '{SELECTED}',
  archiveInstaller: '',
  patch: false,
  metadata: { scope: 'machine', installerType: 'wix', locale: 'de-DE', Channel: 'Stable' },
  appsAndFeaturesEntries: [
    { DisplayName: 'Fixture', DisplayVersion: '2.4.0', ProductCode: '{SELECTED}' },
  ],
  recipeDefaults: { uninstallRegistryKey: 'SOFTWARE\\Selected', detectionFile: 'selected.exe' },
  ...extra,
});
const inspection = (variants = [variant()]) => ({
  entry: { provider: 'winget', id: 'Vendor.App', name: 'Fixture <App>', publisher: 'Vendor' },
  description: 'Fixture description',
  notes: 'Confirm the proposed signer before building.',
  provenance: 'https://example.test/manifest/<source>',
  architecture: 'arm64',
  availableArchitectures: variants.some((v) => v.supported && v.compatible) ? ['arm64'] : [],
  variants,
  draft: {
    name: 'Fixture',
    publisher: 'Vendor',
    source: 'winget',
    wingetId: 'Vendor.App',
    architecture: 'arm64',
    installContext: 'system',
    allowedHosts: ['downloads.example.test'],
    filters: { customFilter: 'keep' },
    requireSignature: true,
    signerPattern: 'CN=Vendor',
    installMode: 'automatic',
    installArgs: '',
    installArgsMode: 'source',
    uninstallFile: '',
    uninstallArgs: '/quiet',
    detectionPath: 'ProgramFiles',
    detectionFile: 'original.exe',
    detectionRegistryKey: '',
    uninstallRegistryKey: '',
    iconSource: 'installer',
    iconUrl: '',
    patch: false,
  },
});
function fixture({
  result = inspection(),
  role = 'operator',
  local = false,
  connected = true,
  msp = false,
  deploy,
} = {}) {
  const nodes = new Map(),
    calls = [],
    requests = [];
  const node = (id) => {
    if (!nodes.has(id))
      nodes.set(id, { value: '', disabled: false, isConnected: true, dataset: {} });
    return nodes.get(id);
  };
  const body = node('#modal-body');
  Object.defineProperty(body, 'innerHTML', {
    get() {
      return this.html || '';
    },
    set(html) {
      this.html = html;
      this.firstElementChild = { isConnected: true };
      const doc = new DOMParser({
        errorHandler: { warning() {}, error() {}, fatalError() {} },
      }).parseFromString(`<html><body>${html}</body></html>`, 'text/html');
      for (const el of Array.from(doc.getElementsByTagName('*'))) {
        const id = el.getAttribute('id');
        if (!id) continue;
        const n = node('#' + id);
        n.textContent = el.textContent;
        n.disabled = el.hasAttribute('disabled');
        n.tagName = el.tagName;
        n.dataset = Object.fromEntries(
          Array.from(el.attributes)
            .filter((a) => a.name.startsWith('data-'))
            .map((a) => [
              a.name.slice(5).replace(/-([a-z])/g, (_m, c) => c.toUpperCase()),
              a.value,
            ]),
        );
        n.addEventListener = (_event, fn) => {
          n.onclick = fn;
        };
      }
    },
  });
  node('#modal').open = true;
  const esc = (v) =>
    String(v ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;');
  const actions = () => [...nodes.values()].filter((n) => n.dataset.inspectTarget);
  const c = {
    tenantId: local ? 'local' : 'customer',
    currentUser: { role, tenantIds: msp ? ['*'] : ['customer'] },
    URL,
    state: {
      tenant: {
        name: 'Customer',
        directoryId: local ? '' : 'directory',
        connectionStatus: connected ? 'connected' : 'error',
      },
    },
    $: node,
    esc,
    modal(html) {
      body.innerHTML = html;
    },
    closeModal() {
      calls.push({ target: 'close' });
    },
    api: async (path) => {
      requests.push(path);
      return result;
    },
    button: (label, action) => `<button data-action="${action}">${label}</button>`,
    badge: (value) => `<span>${esc(value)}</span>`,
    empty: (heading, detail) => `${heading} ${detail}`,
    isMsp: () => msp,
    perform: (fn) => fn(),
    applicationForm: async (_id, draft, target) => {
      calls.push({ target, draft });
    },
    catalogueDeploymentPreflight: async (draft, variant) => recipePreflight(draft, variant),
    deployCatalogueRecipe: async (draft, options) => {
      calls.push({ target: 'deploy', draft, options });
      return deploy?.();
    },
    document: {
      querySelectorAll: (selector) =>
        selector.includes('inspect-target')
          ? actions()
          : [...nodes.values()].filter((n) => n.dataset.action),
      querySelector: (selector) => nodes.get(selector) || null,
    },
  };
  c.fixtureSession = c.currentUser;
  runInNewContext(source + '\ncurrentUser = fixtureSession;', c);
  return { c, node, body, calls, requests, actions };
}

test('inspection exposes named destinations and keeps selected installer fields in each handoff', async () => {
  const f = fixture({
    msp: true,
    result: inspection([
      variant({ productCode: '{OTHER}', installArgs: '/qn OTHER', locale: 'en-US' }),
      variant(),
    ]),
  });
  await f.c.inspectSource('winget:Vendor.App');
  f.node('#inspect-variant').value = '1';
  f.node('#inspect-variant').onchange();
  assert.deepEqual(
    f.actions().map((a) => a.textContent),
    ['Deploy to Intune', 'Customize application', 'Configure for shared library'],
  );
  assert.ok(
    f.actions().every((a) => a.dataset.action === undefined),
    'generic actions must not dispatch modal controls',
  );
  for (const action of f.actions()) {
    await action.onclick();
    const { draft, target } = f.calls.at(-1);
    assert.equal(target, action.dataset.inspectTarget);
    assert.equal(draft.source, 'winget');
    assert.equal(draft.wingetId, 'Vendor.App');
    assert.equal(draft.architecture, 'arm64');
    assert.equal(draft.installContext, 'system');
    assert.deepEqual(JSON.parse(JSON.stringify(draft.filters)), {
      customFilter: 'keep',
      scope: 'machine',
      installerType: 'wix',
      locale: 'de-DE',
    });
    assert.equal(draft.installArgs, '');
    assert.equal(draft.installArgsMode, 'source');
    assert.equal(
      draft.detectionRegistryKey,
      'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{SELECTED}',
    );
    assert.equal(draft.detectionFile, 'selected.exe');
    assert.equal(draft.uninstallMode, 'registry');
    assert.equal(draft.requireSignature, true);
    assert.equal(draft.signerPattern, 'CN=Vendor');
    assert.deepEqual(Array.from(draft.allowedHosts), [
      'downloads.example.test',
      'github.com',
      'release-assets.githubusercontent.com',
      'objects.githubusercontent.com',
    ]);
    // Keep the inspection open for the next destination in this isolated fixture.
  }
  assert.match(f.body.innerHTML, /https:\/\/example.test\/manifest\/&lt;source&gt;/);
  assert.match(f.body.innerHTML, /Beta/);
  assert.doesNotMatch(f.body.innerHTML, /Fixture <App>/);
});

test('Intune handoff carries the selected inspected version outside the recipe', async () => {
  const f = fixture({
    result: inspection([variant({ version: '2.4.0' }), variant({ version: '2.5.1' })]),
  });
  await f.c.inspectSource('winget:Vendor.App');
  f.node('#inspect-variant').value = '1';
  f.node('#inspect-variant').onchange();
  await f
    .actions()
    .find((a) => a.dataset.inspectTarget === 'deploy')
    .onclick();
  const { draft, options } = f.calls.at(-1);
  assert.equal(options.inspectedVersion, '2.5.1');
  assert.equal(options.variant.version, '2.5.1');
  assert.equal(Object.hasOwn(draft, 'inspectedVersion'), false);
  assert.equal(Object.hasOwn(draft, 'version'), false);
});

// The real answer of the server in the dialog.
let evergreenItems;
const { root, dataDir } = evergreenFixture();
const catalogue = new Catalogue(
  root,
  dataDir,
  async (_root, action) => {
    assert.equal(action, 'Variants', 'the dialog reads its source once');
    return { items: evergreenItems };
  },
  { now },
);
catalogue.entries.push(
  { provider: 'evergreen', id: 'Choice', name: 'Fixture', publisher: 'Vendor' },
  { provider: 'winget', id: 'Choice.App', name: 'Fixture', publisher: 'Vendor', version: '2.4.0' },
);
async function choose(
  provider,
  installers,
  { pick, quickAdd = null, preferred, context = 'system', ...options } = {},
) {
  const id = provider === 'winget' ? 'Choice.App' : 'Choice';
  catalogue.cache.clear();
  if (provider === 'winget')
    catalogue.cache.set('winget:' + id, {
      at: now(),
      details: { Publisher: 'Vendor' },
      variants: normalizeWinget({ PackageVersion: '2.4.0', Installers: installers }),
    });
  else evergreenItems = installers;
  const result = JSON.parse(
    JSON.stringify(await catalogue.variants(provider, id, 'auto', { context })),
  );
  const f = fixture({ result, ...options });
  await f.c.inspectSource(provider + ':' + id, 'auto', context, quickAdd, preferred);
  if (pick !== undefined) {
    f.node('#inspect-variant').value = String(pick);
    f.node('#inspect-variant').onchange();
  }
  return {
    ...f,
    chosen: f.node('#inspect-variant').value,
    warning: f.node('#inspect-blocking-warning').textContent,
    notes: f.node('#inspect-notes').textContent,
    async draft() {
      await f.node('#inspect-customize').onclick();
      const { draft } = f.calls.find((call) => call.target === 'customer');
      return JSON.parse(JSON.stringify(draft));
    },
  };
}
const wingetInstaller = (name, extra = {}) => ({
  Architecture: 'x64',
  Scope: 'machine',
  InstallerType: 'exe',
  InstallerUrl: `https://${name}.example.test/${name}`,
  InstallerSha256: 'A'.repeat(64),
  ...extra,
});
const evergreenInstaller = (type, extra = {}) => ({
  version: '2.4.0',
  type,
  architecture: 'x64',
  uri: `https://${type}.example.test/setup.${type}`,
  sha256: 'A'.repeat(64),
  metadata: { Type: type, Channel: 'Stable' },
  ...extra,
});
const unsigned = { evergreenName: 'Choice', requireSignature: false, signerPattern: '*' };
const withStarter = async (starter, run) => {
  catalogue.starters.push(starter);
  try {
    await run();
  } finally {
    catalogue.starters.splice(catalogue.starters.indexOf(starter), 1);
  }
};
const [exe, msi, msix] = ['exe', 'msi', 'msix'].map((type) => evergreenInstaller(type));

test('the dialog opens with the first compatible installer, or the preferred one, and never with another', async () => {
  assert.equal((await choose('evergreen', [exe, msi])).chosen, '0');
  assert.equal(
    (await choose('evergreen', [{ ...exe, architecture: 'mips' }, exe, msi])).chosen,
    '0',
  );
  assert.equal(
    (await choose('evergreen', [exe, msi], { preferred: { uri: msi.uri, profileName: 'Second' } }))
      .chosen,
    '1',
  );
});
test('a variant without a silent command is marked and one sentence says what can be done', () =>
  withStarter(unsigned, async () => {
    const lacks = 'This installer has no known silent command';
    const other = await choose('evergreen', [exe, msi]);
    assert.match(other.body.innerHTML, /<option value="0" >EXE[^<]*\(no known silent command\)</);
    assert.doesNotMatch(other.body.innerHTML, /<option value="1" >[^<]*silent command/);
    assert.equal(other.warning, lacks + '; you can choose another installer variant that has one.');
    assert.equal(other.node('#inspect-deploy').disabled, false);
    assert.equal((await choose('evergreen', [exe, msi], { pick: 1 })).warning, '');

    const enter = '; enter its silent install arguments ';
    const inEditor = lacks + enter + 'in Customize application before saving or building.';
    assert.equal((await choose('evergreen', [exe])).warning, inEditor);
    const patch = evergreenInstaller('msp');
    assert.equal(
      (await choose('evergreen', [exe, patch])).warning,
      inEditor,
      'a patch is no installer',
    );
    const quickAdd = { remaining: 1, skip() {}, complete() {} };
    assert.equal(
      (await choose('evergreen', [exe], { quickAdd })).warning,
      lacks + enter + 'in the application settings after you choose Add to workspace.',
    );
    for (const items of [[exe], [exe, msi]])
      assert.equal((await choose('evergreen', items, { role: 'viewer' })).warning, lacks + '.');
  }));
test('a variant that cannot be deployed is not offered as the way out', async () => {
  const user = { Scope: 'user' };
  const store = { ...user, InstallerType: 'msix', RequiresStoreLicense: true };
  const only = await choose('winget', [wingetInstaller('a', user), wingetInstaller('b', store)], {
    context: 'user',
  });
  assert.match(only.warning, /no known silent command; enter its silent install arguments/);
  const free = { ...store, RequiresStoreLicense: false };
  const other = await choose('winget', [wingetInstaller('a', user), wingetInstaller('b', free)], {
    context: 'user',
  });
  assert.match(other.warning, /you can choose another installer variant that has one/);
});
test('the recommended installer stays approved, because discovery can prefer it', async () => {
  const archive = {
    InstallerType: 'zip',
    NestedInstallerType: 'msi',
    NestedInstallerFiles: [{ RelativeFilePath: 'setup.msi' }],
  };
  const f = await choose('winget', [
    wingetInstaller('zip', archive),
    wingetInstaller('msi', { InstallerType: 'msi' }),
  ]);
  assert.equal(f.chosen, '0');
  const { allowedHosts } = await f.draft();
  for (const host of ['zip.example.test', 'msi.example.test'])
    assert.ok(allowedHosts.includes(host), host);
});
test('a silent command comes from the source, the catalogue or its variant rule', () =>
  withStarter(unsigned, async () => {
    const warning = async (...args) => (await choose(...args)).warning;
    const missing = /no known silent command/;
    const switches = { InstallerSwitches: { Silent: '/quiet' } };
    const archive = {
      InstallerType: 'zip',
      NestedInstallerType: 'exe',
      NestedInstallerFiles: [{ RelativeFilePath: 'setup.exe' }],
    };
    assert.match(await warning('winget', [wingetInstaller('a')]), missing);
    assert.equal(await warning('winget', [wingetInstaller('a', switches)]), '');
    assert.match(await warning('winget', [wingetInstaller('a', archive)]), missing);
    assert.equal(await warning('winget', [wingetInstaller('a', { ...archive, ...switches })]), '');
    const rule = { architecture: 'x64', filters: { Type: 'exe' }, recipe: { installArgs: '/S' } };
    try {
      for (const [override, expected] of [
        [{ recipe: { installArgs: '/S' } }, false],
        [{ recipe: { installScript: 'Start-Process setup.exe' } }, false],
        [{ recipeVariants: [rule] }, false],
        [{ recipeVariants: [{ ...rule, filters: { Type: 'msi' } }] }, true],
      ]) {
        catalogue.overrides['evergreen:Choice'] = override;
        assert.equal(missing.test(await warning('evergreen', [exe])), expected);
      }
    } finally {
      delete catalogue.overrides['evergreen:Choice'];
    }
  }));
test('a missing silent command changes nothing about what the actions do', async () => {
  const f = await choose('winget', [wingetInstaller('a')]);
  await f.node('#inspect-deploy').onclick();
  const { draft, options } = f.calls[0];
  assert.equal(draft.installArgsMode, 'source');
  assert.deepEqual(Object.keys(options).sort(), ['inspectedVersion', 'inspectionOpen', 'variant']);
  assert.equal((await f.draft()).installArgsMode, 'source');
  assert.deepEqual(
    f.calls.map((call) => call.target),
    ['deploy', 'close', 'customer'],
  );
});
test('defaults and cautions follow the installer that is chosen', () =>
  withStarter(unsigned, async () => {
    const signed = await choose('evergreen', [msix, exe]);
    assert.match(signed.notes, /Unverified publisher certificate proposal/);
    const { allowedHosts, requireSignature, signerPattern } = await signed.draft();
    assert.deepEqual(allowedHosts, ['msix.example.test']);
    assert.equal(requireSignature, true);
    assert.equal(signerPattern, 'CN="Vendor", O="Vendor"');

    const changed = await choose('evergreen', [msix, exe], { pick: 1 });
    assert.doesNotMatch(changed.notes, /certificate/);
    const draft = await changed.draft();
    // Discovery may still prefer the recommended installer, so its host stays approved.
    assert.deepEqual(draft.allowedHosts, ['msix.example.test', 'exe.example.test']);
    assert.equal(draft.requireSignature, false);
    assert.equal(draft.signerPattern, '*');
    assert.equal(recipeSchema.parse(draft).filters.Type, 'exe');

    // A patch starts from the catalogue icon. An installer brings its own.
    const patched = await choose('evergreen', [evergreenInstaller('msp'), exe], { pick: 1 });
    const own = await patched.draft();
    assert.equal(own.iconSource, 'installer');
    assert.equal(own.patch, undefined);
  }));
test('the detection key of another installer is not kept', async () => {
  const installers = [
    wingetInstaller('first', { InstallerType: 'msi', ProductCode: '{FIRST}' }),
    wingetInstaller('second', { InstallerType: 'nullsoft' }),
  ];
  assert.match(
    (await (await choose('winget', installers)).draft()).detectionRegistryKey,
    /\{FIRST\}$/,
  );
  const draft = await (await choose('winget', installers, { pick: 1 })).draft();
  assert.equal(draft.detectionRegistryKey, undefined);
  assert.equal(recipeSchema.parse(draft).filters.installerType, 'nullsoft');
});
test('the certificate caution is computed after the settings of the chosen variant', async () => {
  const signerPattern = 'CN="Reviewed", O="Reviewed"';
  const rule = (recipe) => ({
    recipeVariants: [{ architecture: 'x64', filters: { Type: 'exe' }, recipe }],
  });
  try {
    for (const [recipe, notes, warning] of [
      [{ signerPattern }, /Catalogue membership/, /silent command/],
      [{ requireSignature: false }, /Catalogue membership/, /silent command/],
      [
        { signerPattern: '' },
        /does not provide a publisher certificate/,
        /certificate identity in Customize/,
      ],
    ]) {
      catalogue.overrides['evergreen:Choice'] = rule(recipe);
      const f = await choose('evergreen', [exe]);
      assert.match(f.notes, notes);
      assert.match(f.warning, warning);
    }
  } finally {
    delete catalogue.overrides['evergreen:Choice'];
  }
});

test('source cautions follow the actions and a missing certificate identity stays visible', async () => {
  const result = inspection([
    variant({ scope: 'unknown', reason: 'Source does not declare installation scope' }),
  ]);
  result.draft.signerPattern = '';
  const f = fixture({ result });
  await f.c.inspectSource('winget:Vendor.App');
  assert.match(
    f.body.innerHTML,
    /<details class="source-cautions"><summary>Source details and cautions/,
  );
  assert.ok(
    f.body.innerHTML.indexOf('id="inspect-deploy"') <
      f.body.innerHTML.indexOf('class="source-cautions"'),
  );
  assert.equal(f.node('#inspect-blocking-warning').hidden, false);
  assert.match(
    f.node('#inspect-blocking-warning').textContent,
    /Customize application before saving or building/,
  );
  assert.equal(
    (
      f.node('#installer-detail').innerHTML.match(/Source does not declare installation scope/g) ||
      []
    ).length,
    1,
  );
  assert.match(f.body.innerHTML, /class="source-inspection-label">WinGet \/ Vendor.App/);
});

test('variant changes disable every destination and guarded handlers reject incompatible or unsupported installers', async () => {
  const f = fixture({
    msp: true,
    result: inspection([
      variant({ compatible: false, scope: 'user', reason: 'Source declares user scope' }),
      variant(),
      variant({ supported: false, type: 'msixbundle', reason: 'Bundle requires custom packaging' }),
    ]),
  });
  await f.c.inspectSource('winget:Vendor.App');
  assert.equal(f.node('#inspect-variant').value, '1');
  assert.equal(f.actions().length, 3);
  assert.ok(f.actions().every((a) => !a.disabled));
  for (const selected of ['0', '2', '-1']) {
    f.node('#inspect-variant').value = selected;
    f.node('#inspect-variant').onchange();
    assert.ok(f.actions().every((a) => a.disabled));
    for (const a of f.actions()) await assert.rejects(a.onclick(), /scope|packaging|compatible/);
    assert.equal(f.calls.length, 0);
  }
  f.node('#inspect-variant').value = '1';
  f.node('#inspect-variant').onchange();
  assert.ok(f.actions().every((a) => !a.disabled));
});

test('no compatible installer leaves destinations unavailable', async () => {
  for (const variants of [
    [],
    [variant({ compatible: false, reason: 'Source declares user scope' })],
  ]) {
    const f = fixture({ msp: true, result: inspection(variants) });
    await f.c.inspectSource('winget:Vendor.App');
    assert.ok(f.actions().length > 0);
    assert.ok(f.actions().every((a) => a.disabled));
    await assert.rejects(f.actions()[0].onclick(), /scope|compatible/);
    assert.equal(f.calls.length, 0);
  }
});

test('the catalogue labels bundles and exposes the reason when deployment is unavailable', async () => {
  const bundle = variant({
    type: 'msix',
    installerType: 'msix',
    uri: 'https://example.test/fixture.MSIXBUNDLE?download=1',
  });
  const supported = fixture({ result: inspection([bundle]) });
  await supported.c.inspectSource('winget:Vendor.App');
  assert.match(supported.body.innerHTML, /MSIX bundle/);
  assert.match(supported.node('#installer-detail').innerHTML, /MSIX bundle/);
  assert.equal(supported.node('#inspect-deploy').disabled, false);

  const reason = 'This variant requires a separate Store license';
  const blocked = fixture({ result: inspection([variant({ supported: false, reason })]) });
  await blocked.c.inspectSource('winget:Vendor.App');
  assert.equal(blocked.node('#inspect-deploy').disabled, true);
  assert.equal(blocked.node('#inspect-customize').disabled, true);
  assert.match(blocked.node('#inspect-blocking-warning').textContent, new RegExp(reason));
  await assert.rejects(blocked.node('#inspect-deploy').onclick(), new RegExp(reason));
  assert.equal(blocked.calls.length, 0);
});

test('the x86 notice follows the selected installer format', async () => {
  const app = inspection([
    variant({ architecture: 'x86' }),
    variant({ architecture: 'x86', type: 'msix', uri: 'https://example.test/app.msixbundle' }),
  ]);
  app.architecture = 'x86';
  app.availableArchitectures = ['x86'];
  const f = fixture({ result: app });
  await f.c.inspectSource('winget:Vendor.App', 'x86');
  assert.match(f.node('#inspect-architecture-note').textContent, /x86 and x64/);
  f.node('#inspect-variant').value = '1';
  f.node('#inspect-variant').onchange();
  assert.match(f.node('#inspect-architecture-note').textContent, /bundle.*x64.*32-bit Windows/i);
  f.node('#inspect-variant').value = '0';
  f.node('#inspect-variant').onchange();
  assert.match(f.node('#inspect-architecture-note').textContent, /x86 and x64/);
});

test('current-user guidance includes bundles and keeps dependencies standalone', () => {
  const contextUi = readFileSync(
    new URL('../public/installation-context-ui.js', import.meta.url),
    'utf8',
  );
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const docs = readFileSync(new URL('../docs/INSTALLATION-CONTEXT.md', import.meta.url), 'utf8');
  assert.doesNotMatch(contextUi, /standalone MSIX\/APPX source for Current user/);
  assert.match(contextUi, /MSIX\/APPX package or bundle/);
  assert.match(readme, /MSIX\/APPX packages and bundles/);
  assert.match(docs, /## MSIX and APPX packages and bundles/);
  assert.match(docs, /dependency packages must be standalone MSIX\/APPX files/);
});

test('connected writers can deploy while viewer, local and disconnected destinations remain gated', async () => {
  for (const options of [
    { role: 'viewer' },
    { local: true },
    { connected: false },
    { role: 'none' },
  ]) {
    const f = fixture(options);
    await f.c.inspectSource('winget:Vendor.App');
    const deploy = f.actions().find((a) => a.dataset.inspectTarget === 'deploy');
    assert.ok(deploy, 'inspection must expose a deployment action');
    assert.ok(deploy.disabled);
    await assert.rejects(deploy.onclick(), /connected customer|operator|access/);
    const customize = f.actions().find((a) => a.dataset.inspectTarget === 'customer');
    assert.equal(customize.disabled, ['viewer', 'none'].includes(options.role));
    if (!customize.disabled) {
      await customize.onclick();
      assert.equal(f.calls.at(-1).target, 'customer');
    }
  }
});

test('selected Evergreen patch retains filters, patch identity, user context and archive defaults', async () => {
  const result = inspection([
    variant({
      source: 'evergreen',
      type: 'msp',
      installerType: 'msp',
      patch: true,
      scope: 'user',
      metadata: {
        Channel: 'Stable',
        Language: 'de-DE',
        Platform: 'win32-arm64-user',
        Edition: 'Enterprise',
        Ring: 'Production',
      },
      archiveInstaller: 'selected.msp',
      productCode: '',
      recipeDefaults: {
        uninstallFile: 'remove.exe',
        uninstallRegistryKey: '',
        detectionFile: 'patched.exe',
      },
    }),
  ]);
  result.draft.source = 'evergreen';
  result.draft.evergreenName = 'Fixture';
  const f = fixture({ result });
  await f.c.inspectSource('evergreen:Fixture', 'arm64', 'user');
  const customize = f.actions().find((a) => a.dataset.inspectTarget === 'customer');
  assert.ok(customize, 'inspection must expose customization');
  await customize.onclick();
  const draft = f.calls.at(-1).draft;
  assert.equal(draft.patch, true);
  assert.equal(draft.iconSource, 'url');
  assert.equal(draft.archiveInstaller, 'selected.msp');
  assert.equal(draft.installContext, 'user');
  assert.equal(draft.uninstallMode, 'executable');
  assert.deepEqual(JSON.parse(JSON.stringify(draft.filters)), {
    customFilter: 'keep',
    Channel: 'Stable',
    Language: 'de-DE',
    Platform: 'win32-arm64-user',
    Edition: 'Enterprise',
    Ring: 'Production',
  });
  assert.match(f.requests[0], /architecture=arm64&context=user/);
});

test('stale customer scope and duplicate destination clicks cannot submit handoffs', async () => {
  let release;
  const f = fixture({
    deploy: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  });
  await f.c.inspectSource('winget:Vendor.App');
  const action = f.actions()[0];
  assert.ok(action, 'inspection must expose a destination');
  const pending = action.onclick();
  assert.ok(f.actions().every((a) => a.disabled));
  assert.equal(f.node('#inspect-variant').disabled, true);
  assert.match(action.textContent, /Preparing/);
  await action.onclick();
  assert.equal(f.calls.length, 1);
  release();
  await pending;
  f.c.state.tenant.directoryId = 'another-directory';
  await assert.rejects(action.onclick(), /customer.*changed|scope/i);
  assert.equal(f.calls.length, 1);
});

test('a current-user licensed bundle disables Deploy and explains why', async () => {
  const bundle = variant({
    type: 'msix',
    installerType: 'msix',
    uri: 'https://example.test/fixture.msixbundle',
    metadata: { RequiresStoreLicense: true },
  });
  const f = fixture({ result: inspection([bundle]) });
  await f.c.inspectSource('winget:Vendor.App', 'arm64', 'user');
  assert.equal(f.node('#inspect-deploy').disabled, true);
  assert.match(f.node('#inspect-blocking-warning').textContent, /separate Store license/);
  await assert.rejects(f.node('#inspect-deploy').onclick(), /separate Store license/);
  assert.equal(f.calls.length, 0);
});

test('the catalogue passes the selected bundle format and evidence to guided deployment', async () => {
  const bundle = variant({
    type: 'msix',
    installerType: 'msix',
    uri: 'https://example.test/fixture.msixbundle',
  });
  const f = fixture({ result: inspection([bundle]) });
  await f.c.inspectSource('winget:Vendor.App');
  await f.node('#inspect-deploy').onclick();
  assert.equal(f.calls[0].draft.filters.packageFormat, 'bundle');
  assert.equal(f.calls[0].options.variant, bundle);
});

test('an inconclusive catalogue URL leaves the saved package format unset', async () => {
  const entry = variant({
    type: 'msix',
    installerType: 'msix',
    uri: 'https://example.test/download',
  });
  const f = fixture({ result: inspection([entry]) });
  await f.c.inspectSource('winget:Vendor.App');
  await f.node('#inspect-deploy').onclick();
  assert.equal(f.calls[0].draft.filters.packageFormat, undefined);
});

test('format recovery preselects the inspected variant in a distinct profile draft', async () => {
  const bundle = variant({
    type: 'msix',
    installerType: 'msix',
    uri: 'https://example.test/opaque-download',
  });
  const f = fixture({
    result: inspection([
      variant({ type: 'msix', installerType: 'msix', uri: 'https://example.test/app.msix' }),
      bundle,
    ]),
  });
  await f.c.inspectSource('winget:Vendor.App', 'arm64', 'system', null, {
    uri: bundle.uri,
    packageFormat: 'bundle',
    profileName: 'New bundle profile',
  });
  assert.equal(f.node('#inspect-variant').value, '1');
  await f.node('#inspect-customize').onclick();
  const { draft } = f.calls.find((call) => call.target === 'customer');
  assert.equal(draft.profileName, 'New bundle profile');
  assert.equal(draft.filters.packageFormat, 'bundle');
});
