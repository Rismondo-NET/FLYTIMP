import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { browserDeclarations, consoleFormatSource } from './browser-source.js';
const source = readFileSync(
  new URL('../public/installation-context-ui.js', import.meta.url),
  'utf8',
);
const esc = (v) =>
  String(v ?? '')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;');
function setup(extra = {}) {
  const c = {
    modalCheckpoint: () => () => true,
    esc,
    document: { querySelectorAll: () => [] },
    currentUser: { role: 'admin' },
    state: { recipe: [{ id: 'r', source: 'evergreen' }] },
    ...extra,
  };
  runInNewContext(source, c);
  return c;
}
test('all context codes have one structured recovery at most; message text never selects one', () => {
  const c = setup();
  const codes = runInNewContext('Object.keys(installationContextErrors)', c);
  assert.equal(codes.length, 16);
  for (const code of codes) {
    const html = c.installationContextRecovery(
      { code, error: 'unrelated text' },
      { recipeId: 'r', appId: 'app' },
    );
    assert.match(html, /<h3>/);
    assert.ok((html.match(/<button/g) || []).length <= 1);
  }
  assert.equal(
    c.installationContextRecovery({ error: 'MSI_SCOPE_MISMATCH' }, { recipeId: 'r' }),
    '',
  );
  c.currentUser.role = 'viewer';
  assert.doesNotMatch(
    c.installationContextRecovery({ code: 'MSI_SCOPE_MISMATCH' }, { recipeId: 'r' }),
    /<button/,
  );
});
test('api keeps status, validated code and structured fields without changing the message', async () => {
  const app = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8'),
    apiSource = browserDeclarations(app, ['api']);
  const c = {
    csrf: '',
    trackRequest: () => () => {},
    fetch: async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        error: 'Same message',
        code: 'INSTALL_CONTEXT_MISMATCH',
        details: { expectedContext: 'user', liveContext: 'system' },
        deniedDestinations: [{ tenantId: 't' }],
      }),
    }),
  };
  runInNewContext(consoleFormatSource + apiSource + ';globalThis.call=api;', c);
  await assert.rejects(
    c.call('/test'),
    (e) =>
      e.message === 'Same message' &&
      e.status === 409 &&
      e.code === 'INSTALL_CONTEXT_MISMATCH' &&
      e.details.liveContext === 'system' &&
      e.details.deniedDestinations.length === 1,
  );
  c.fetch = async () => ({
    ok: false,
    status: 400,
    json: async () => ({ error: 'bad', code: '<invalid>' }),
  });
  await assert.rejects(c.call('/test'), (e) => e.code === undefined && e.status === 400);
});

test('compatible family recovery reviews this profile, confirms its token and ignores another customer', async () => {
  const calls = [],
    nodes = {
      '#family-confirm': {},
      '#family-cancel': {},
      '#modal': { close: () => calls.push('close') },
    };
  let html = '';
  const c = setup({
    tenantId: 'customer',
    state: { recipe: [{ id: 'r', source: 'winget', installContext: 'system' }] },
    $: (key) => nodes[key],
    perform: (fn) => fn(),
    installationContextLabel: () => 'All users (SYSTEM)',
    modal: (value) => {
      html = value;
    },
    refresh: async () => calls.push('refresh'),
    scoped: async (url, method, body) => {
      calls.push({ url, method, body });
      return {
        reviewToken: 'review-token',
        before: { installerType: 'msi', detection: '<custom>' },
        after: { installerType: 'nullsoft', installArgs: '/S', uninstall: 'automatic' },
        deviceEffect: 'Uninstall the superseded app before installing the new family.',
      };
    },
  });
  const recovery = c.installationContextRecovery(
    {
      code: 'NO_COMPATIBLE_VARIANT',
      details: { alternatives: [{ key: 'variant-key', type: 'exe', scope: 'machine' }] },
    },
    { recipeId: 'r' },
  );
  assert.match(recovery, /Switch this profile to EXE \(machine\)/);
  await c.reviewInstallerFamily('r', 'variant-key');
  assert.match(html, /Current.*New/);
  assert.match(html, /&lt;custom>/);
  assert.match(html, /Uninstall the superseded app/);
  await nodes['#family-confirm'].onclick();
  assert.equal(calls[1].url, '/recipes/r/installer-family/confirm');
  assert.equal(calls[1].body.reviewToken, 'review-token');
  assert.equal(calls[1].body.variantKey, 'variant-key');
  html = '';
  c.scoped = async () => {
    c.tenantId = 'other';
    return {};
  };
  await c.reviewInstallerFamily('r', 'variant-key', 'customer');
  assert.equal(html, '');
});
test('context recovery displays expected and live context safely', () => {
  const c = setup();
  const html = c.installationContextRecovery(
    { code: 'INSTALL_CONTEXT_MISMATCH', details: { expected: 'user', live: '<unknown>' } },
    { appId: 'a' },
  );
  assert.match(html, /Expected context/);
  assert.match(html, /&lt;unknown>/);
  assert.match(html, /Reread app/);
});
test('policy is admin-only; capability text is customer-scoped and keeps each server reason', async () => {
  const c = setup({
    api: () => {
      throw Error('Non-admin must not read policy');
    },
  });
  assert.match(c.installationContextSettings(), /Manage policy/);
  for (const role of ['operator', 'viewer']) {
    c.currentUser.role = role;
    assert.equal(c.installationContextSettings(), '');
    await c.installationContextPolicyForm();
  }
  for (const reason of [
    'Platform off',
    'Customer not enabled',
    'Directory changed',
    'Local packaging off',
  ])
    assert.match(
      c.installationContextCapabilityMarkup({ enabled: false, reason }),
      new RegExp('Disabled.*' + reason),
    );
  assert.match(
    c.installationContextCapabilityMarkup({
      enabled: true,
      reason: 'Customer and directory enabled',
    }),
    /Enabled/,
  );
});
test('policy flags removed customers and changed directories inline with one Remove action each', () => {
  const c = setup(),
    html = c.installationContextPolicyRows(
      {
        enabledCustomers: [
          { tenantId: 'removed', directoryId: 'old-a' },
          { tenantId: 'changed', directoryId: 'old-b' },
          { tenantId: 'ok', directoryId: 'current' },
        ],
      },
      [
        { id: 'changed', name: 'Changed customer', directoryId: 'new' },
        { id: 'ok', name: 'Connected', directoryId: 'current' },
      ],
    );
  assert.match(html, /Customer removed/);
  assert.match(html, /Directory changed/);
  assert.equal((html.match(/>Remove</g) || []).length, 3);
  assert.match(html, /context-id/);
});
test('stale grants do not block saves, and structured policy conflicts offer only reload', async () => {
  const grants = [{ tenantId: 'removed', directoryId: 'old-directory' }],
    policy = {
      id: 'platform',
      schemaVersion: 1,
      revision: 4,
      enabledCustomers: grants,
      userInstallationsEnabled: true,
      localPackagingEnabled: false,
    };
  const save = { disabled: false },
    reload = {},
    cancel = {},
    error = {},
    picker = {},
    rows = {},
    form = {
      isConnected: true,
      elements: { platform: { checked: true }, local: { checked: true } },
      querySelector: () => save,
      querySelectorAll: () => [],
    };
  const nodes = {
    '#context-policy-form': form,
    '#context-policy-error': error,
    '#context-policy-reload': reload,
    '#context-policy-cancel': cancel,
    '#context-policy-customer': picker,
    '#context-policy-rows': rows,
  };
  let put, markup, options;
  const c = setup({
    tenantId: 't',
    structuredClone,
    closeModal() {},
    $: (s) => nodes[s],
    modal: (html, o) => {
      markup = html;
      options = o;
    },
    api: async (path, method, data) => {
      if (method === 'PUT') {
        put = data;
        throw Object.assign(Error('unrelated message'), { code: 'INSTALL_CONTEXT_POLICY_CHANGED' });
      }
      return path === '/tenants' ? [] : { policy };
    },
  });
  await c.installationContextPolicyForm();
  assert.equal(options.wide, true);
  assert.match(markup, /Enable local/);
  await form.onsubmit({ preventDefault() {} });
  assert.equal(put.enabledCustomers[0].tenantId, 'removed');
  assert.equal(put.localPackagingEnabled, true);
  assert.equal(error.textContent, 'Policy changed. Reload.');
  assert.equal(reload.hidden, false);
  assert.equal(save.hidden, true);
});
test('the saved installation-wide policy is confirmed for the installation', async () => {
  const shown = [],
    form = {
      isConnected: true,
      elements: { platform: { checked: true }, local: { checked: false } },
      querySelector: () => ({}),
      querySelectorAll: () => [],
    };
  const policy = { revision: 1, enabledCustomers: [] };
  const c = setup({
    tenantId: 't',
    structuredClone,
    closeModal() {},
    modal() {},
    toast: (...message) => shown.push(message),
    $: (selector) =>
      selector === '#context-policy-form' ? form : { isConnected: true, open: true },
    api: async (path) => (path === '/tenants' ? [] : { policy }),
  });
  await c.installationContextPolicyForm();
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(shown, [['Installation-context policy saved.', false, true]]);
});
test('new profiles choose context, disabled customers see the reason, and history locks the field', () => {
  const c = setup();
  let html = c.installationContextFields({}, { capability: { enabled: true } });
  assert.match(html, /All users \(SYSTEM\)/);
  assert.match(html, /<select name="installContext"/);
  assert.doesNotMatch(html, /readonly/);
  html = c.installationContextFields(
    { installContext: 'user' },
    { capability: { enabled: false, reason: 'Directory changed' } },
  );
  assert.match(html, /value="user" selected disabled/);
  assert.match(html, /Directory changed/);
  for (const kind of ['build', 'publication', 'deploymentLink']) {
    assert.equal(c.installationContextLocked('r', { [kind]: [{ recipeId: 'r' }] }), true);
    assert.equal(c.installationContextLocked('other', { [kind]: [{ recipeId: 'r' }] }), false);
  }
  assert.equal(
    c.installationContextLocked('r', { inventory: { apps: [{ recipeId: 'r' }] } }),
    true,
  );
  html = c.installationContextFields({}, { id: 'r', locked: true });
  assert.match(html, /All users \(SYSTEM\).*readonly/);
  assert.match(html, /Clone as new profile/);
  assert.doesNotMatch(html, /<select/);
});
test('user option restrictions are reversible, explain each option, and block unsupported source types', () => {
  const nodes = new Map(),
    notes = [];
  const make = (name) => {
    const node = {
      name,
      value: '',
      checked: false,
      disabled: false,
      options: [],
      nextElementSibling: null,
      matches: () => true,
      closest: () => node,
      after(note) {
        this.nextElementSibling = note;
        notes.push(note);
      },
      setCustomValidity(v) {
        this.validation = v;
      },
    };
    nodes.set(name, node);
    return node;
  };
  for (const n of [
    'installContext',
    'source',
    'evergreenName',
    'wingetId',
    'manualType',
    'runningAppEnabled',
    'desktopShortcutTargets',
    'desktopShortcutMSIArgs',
    'desktopShortcutEXEArgs',
    'suppressDesktopShortcut',
    'updaterControl',
    'updater-policy',
  ])
    make(n);
  nodes.get('source').value = 'manual';
  nodes.get('manualType').value = 'msix';
  nodes.get('manualType').options = ['msi', 'exe', 'msp', 'msix', 'appx'].map((value) => ({
    value,
    disabled: false,
  }));
  nodes.get('installContext').value = 'user';
  const reason = {},
    listeners = {},
    form = {
      elements: Object.assign({ namedItem: (n) => nodes.get(n) }, Object.fromEntries(nodes)),
      addEventListener: (event, fn) => (listeners[event] = fn),
    };
  const c = setup({
    AbortController,
    $: (s) => (s === '#context-source-reason' ? reason : null),
    document: { createElement: () => ({ classList: { contains: () => true } }) },
    updaterCatalogue: { match: () => ({ disable: [{ type: 'registry' }] }), policies: [] },
  });
  c.bindRecipeInstallationContext(form, {});
  for (const n of [
    'runningAppEnabled',
    'desktopShortcutTargets',
    'suppressDesktopShortcut',
    'updaterControl',
  ])
    assert.equal(nodes.get(n).disabled, true, n);
  assert.equal(reason.hidden, true);
  assert.equal(nodes.get('installContext').validation, '');
  assert.equal(nodes.get('manualType').options.find((o) => o.value === 'msix').disabled, false);
  assert.equal(nodes.get('manualType').options.find((o) => o.value === 'appx').disabled, false);
  assert.equal(nodes.get('manualType').options.find((o) => o.value === 'msp').disabled, true);
  nodes.get('manualType').value = 'msp';
  listeners.change();
  assert.equal(reason.hidden, false);
  assert.match(nodes.get('installContext').validation, /MSIX\/APPX package or bundle/);
  assert.match(notes.map((n) => n.textContent).join(' '), /registry/);
  nodes.get('installContext').value = 'system';
  listeners.change();
  for (const n of [
    'runningAppEnabled',
    'desktopShortcutTargets',
    'suppressDesktopShortcut',
    'updaterControl',
  ])
    assert.equal(nodes.get(n).disabled, false, n);
  assert.equal(reason.hidden, true);
  nodes.get('installContext').value = 'user';
  nodes.get('manualType').value = 'msi';
  nodes.get('desktopShortcutMSIArgs').value = 'DESKTOP=0';
  listeners.input();
  assert.equal(nodes.get('suppressDesktopShortcut').disabled, false);
  assert.equal(reason.hidden, true);
});
test('historical SYSTEM serialization omits optional context and leaves system options untouched', () => {
  const c = setup(),
    fields = { installContext: { value: 'system' }, suppressDesktopShortcut: { disabled: true } },
    form = { elements: { namedItem: (n) => fields[n] } },
    data = {
      installContext: 'system',
      runningApp: { enabled: true },
      desktopShortcutTargets: ['app.exe'],
      suppressDesktopShortcut: true,
    };
  c.readRecipeInstallationContext(form, data, {});
  assert.equal('installContext' in data, false);
  assert.equal(data.runningApp.enabled, true);
  assert.equal(data.desktopShortcutTargets.length, 1);
  fields.installContext.value = 'user';
  c.readRecipeInstallationContext(form, data, {});
  assert.equal(data.installContext, 'user');
  assert.equal(data.runningApp.enabled, false);
  assert.equal(data.desktopShortcutTargets.length, 0);
  assert.equal(data.suppressDesktopShortcut, false);
});
test('catalogue context toggle requests scoped variants and carries context into the only compatible draft', async () => {
  const nodes = new Map(),
    node = (s) => {
      if (!nodes.has(s)) nodes.set(s, { open: true, firstElementChild: { isConnected: true } });
      return nodes.get(s);
    };
  let requested, draft;
  const action = {
    dataset: { inspectTarget: 'customer' },
  };
  const variants = [
    {
      type: 'exe',
      version: '1',
      scope: 'machine',
      compatible: false,
      supported: true,
      reason: 'Machine incompatible',
      uri: 'https://example.com/system.exe',
    },
    {
      type: 'exe',
      version: '1',
      scope: 'user',
      compatible: true,
      supported: true,
      reason: 'Source declares user scope',
      uri: 'https://example.com/user.exe',
    },
    {
      type: 'exe',
      scope: 'unknown',
      compatible: false,
      supported: true,
      reason: 'Source does not declare installation scope',
      uri: 'https://example.com/unknown.exe',
    },
  ];
  const c = setup({
    tenantId: 't',
    URL,
    $: node,
    modal() {},
    api: async (p) => {
      requested = p;
      return {
        entry: { name: 'App' },
        draft: { allowedHosts: [] },
        variants,
        architecture: 'x64',
        availableArchitectures: ['x64'],
      };
    },
    isMsp: () => false,
    button: () => '',
    badge: () => '',
    empty: () => '',
    perform: (fn) => fn(),
    closeModal() {},
    applicationForm: async (_id, r) => (draft = r),
    document: { querySelectorAll: () => [action], querySelector: () => action },
    state: { tenant: { name: 'Customer' } },
  });
  runInNewContext(
    readFileSync(new URL('../public/msp-ui.js', import.meta.url), 'utf8') +
      '\ncurrentUser = { role: "admin" };',
    c,
  );
  await c.inspectSource('evergreen:App', 'x64', 'user');
  assert.match(requested, /context=user/);
  assert.equal(node('#inspect-variant').value, '1');
  assert.equal(action.disabled, false);
  assert.match(node('#modal-body').innerHTML, /Source does not declare installation scope/);
  await action.onclick();
  assert.equal(draft.installContext, 'user');
  await node('#inspect-context').onchange({ target: { value: 'system' } });
  assert.match(requested, /context=system/);
});
test('build plans show provenance, authored/effective/resolved MSI values and collapsed raw evidence', () => {
  const c = setup(),
    html = c.installationPlanMarkup({
      installationPlanHash: 'a'.repeat(64),
      installationPlan: {
        context: 'user',
        registrationScope: 'currentUser',
        variant: { scope: 'user' },
        evidence: [
          { kind: 'sourceDeclaration', scope: 'user', origin: 'winget:Vendor.App' },
          {
            kind: 'msiInspection',
            authored: { ALLUSERS: { value: '2', provenance: 'recorded' } },
            effectiveArguments: 'ALLUSERS=2 MSIINSTALLPERUSER=1',
            resolved: { MSIINSTALLPERUSER: { value: '1', provenance: 'command-line' } },
            scope: 'user',
          },
          { kind: 'custom-hooks-unverified', hooks: ['postInstall'] },
          { kind: 'engine-switches-unverified', engine: 'inno' },
        ],
      },
    });
  for (const text of [
    'Current user',
    'currentUser',
    'winget:Vendor.App',
    'MSI inspection',
    'Authored',
    'Effective arguments',
    'Resolved',
    'command-line',
    'custom-hooks-unverified',
    'engine-switches-unverified',
    'a'.repeat(64),
  ])
    assert.ok(html.includes(text), text);
  assert.match(html, /<details><summary>4 raw evidence records/);
  assert.match(c.installationPlanMarkup({}), /Historical build/);
});
test('MSI scan filters mismatch and unresolved rows, with one profile action per row and a clear empty state', () => {
  const c = setup(),
    rows = [
      {
        recipeId: 'm',
        name: 'Mismatch profile',
        status: 'machine',
        installContext: 'user',
        mismatch: true,
        reason: 'Contradiction',
        authored: { ALLUSERS: { value: '1', provenance: 'recorded' } },
        effectiveArguments: { source: 'recorded' },
      },
      { recipeId: 'u', name: 'Unresolved profile', status: 'unresolved', reason: 'No inspection' },
      { recipeId: 'ok', name: 'Resolved profile', status: 'user', mismatch: false },
    ];
  const html = c.msiScanRows(rows);
  assert.equal((html.match(/<button[^>]*data-msi-profile/g) || []).length, 2);
  assert.match(html, /<a [^>]*data-msi-profile="ok"/);
  assert.doesNotMatch(html, /<a [^>]*data-msi-profile="[mu]"/);
  assert.equal((html.match(/<details><summary>Evidence<\/summary>/g) || []).length, 3);
  assert.doesNotMatch(html, /<details[^>]*open/);
  assert.match(html, /<span class="status-chip warning">Yes<\/span>/);
  assert.equal((html.match(/status-chip neutral/g) || []).length, 2);
  assert.match(html, /<td class="context-scan-reason">Contradiction<\/td>/);
  assert.equal((c.msiScanRows(rows).match(/data-msi-profile/g) || []).length, 3);
  assert.doesNotMatch(c.msiScanRows(rows, 'mismatch'), /Unresolved profile/);
  assert.match(c.msiScanRows(rows, 'unresolved'), /No inspection/);
  assert.doesNotMatch(c.msiScanRows(rows, 'unresolved'), /Mismatch profile/);
  assert.match(c.msiScanRows([]), /scan found nothing to fix/);
  assert.match(c.msiScanRows(rows, 'mismatch'), /recorded/);
});
test('inventory presents verified and unverified context, excludes other-context reuse actions, and explains blocked adoption', () => {
  const c = setup();
  assert.match(
    c.inventoryContextMarkup({ installContext: 'user', contextVerified: true }),
    /Current user/,
  );
  assert.doesNotMatch(
    c.inventoryContextMarkup({ installContext: 'user', contextVerified: true }),
    /unverified/,
  );
  assert.match(
    c.inventoryContextMarkup({ installContext: 'unknown', contextVerified: false }),
    /Unknown.*unverified/,
  );
  const html = c.otherContextMatchesMarkup([{ name: 'Other profile', installContext: 'system' }]);
  assert.match(html, /Same product, other installation context \(1\)/);
  assert.doesNotMatch(html, /<button|<a /);
  assert.match(
    c.inventoryContextBlockMarkup({
      recipeId: 'r',
      origin: 'Linked existing app',
      installContext: 'unknown',
    }),
    /Updates are blocked/,
  );
});

test('static plan evidence is labelled and escaped, with property details collapsed', () => {
  const c = setup(),
    html = c.installationPlanMarkup({
      installationPlan: {
        context: 'system',
        evidence: [
          { kind: 'peManifest', level: 'none', uiAccess: true, source: 'none' },
          {
            kind: 'msiStaticChecks',
            perUser: {
              eligible: 'blocked',
              blockers: [{ rule: 'service', count: 1, sample: ['<sample>"'] }],
            },
            properties: [{ name: '<NAME>', kind: 'unrecognized', evidence: ['<table>"'] }],
            scanTruncated: true,
          },
        ],
      },
    });
  assert.equal((html.match(/>static<\/span>/g) || []).length, 2);
  for (const text of [
    'PE manifest',
    'MSI static checks',
    'Inspected without running',
    'heuristics can still elevate',
    'blocked',
    'service (1)',
    'Property scan incomplete',
    'MSI properties (1)',
  ])
    assert.ok(html.includes(text), text);
  for (const text of ['<sample>', '<NAME>', '<table>']) assert.ok(!html.includes(text), text);
  assert.match(html, /&lt;sample>&quot;/);
  assert.match(html, /&lt;NAME>/);
  assert.match(html, /&lt;table>&quot;/);
  assert.doesNotMatch(html, /<details[^>]*open|<button/);
});

test('static scan badges escape hover details and retain the existing action density', () => {
  const c = setup(),
    base = {
      recipeId: 'r',
      name: 'Fixture',
      profileName: 'Default',
      status: 'machine',
      mismatch: false,
      installContext: 'system',
      reason: 'Resolved',
    },
    html = c.msiScanRows([
      {
        ...base,
        static: {
          perUser: 'blocked',
          blockers: [{ rule: '<rule>', count: 2, sample: ['<sample>"'] }],
          unrecognizedProperties: ['<PROPERTY>"'],
        },
      },
      {
        ...base,
        recipeId: 'exe',
        status: 'not-evaluated',
        peManifest: { level: 'requireAdministrator', source: 'manifest' },
      },
      { ...base, recipeId: 'old' },
    ]);
  assert.match(html, /<th>Static check<\/th>/);
  assert.match(html, /static · Inspected without running/);
  assert.match(html, /class="status-chip warning" title="[^"]*">blocked/);
  assert.match(html, /Admin required/);
  assert.match(html, /Not recorded/);
  assert.match(html, /&lt;rule> \(2\)/);
  assert.match(html, /&lt;sample>&quot;/);
  assert.match(html, /&lt;PROPERTY>&quot;/);
  assert.doesNotMatch(html, /<rule>|<sample>|<PROPERTY>/);
  assert.equal((html.match(/<button/g) || []).length, 1);
  assert.equal((html.match(/<details><summary>Evidence/g) || []).length, 3);
});

test('static refusal recovery explains the conflict and a usable installer choice', () => {
  const c = setup();
  for (const [code, message] of [
    [
      'USER_CONTEXT_EXE_REQUIRES_ADMIN',
      /manifest.*local administrators.*standard user cannot elevate/,
    ],
    ['USER_CONTEXT_MSI_NOT_PER_USER', /Static MSI checks.*standard user cannot complete/],
  ]) {
    const html = c.installationContextRecovery({ code, error: '<vendor>"' }, { recipeId: 'r' });
    assert.match(html, message);
    assert.match(html, /All users \(SYSTEM\).*different/);
    assert.equal((html.match(/<button/g) || []).length, 1);
    assert.doesNotMatch(html, /<vendor>/);
  }
});
test('Reread uses a full single-app GET and refreshes the observation without substituting a collection read', async () => {
  const app = {
      id: 'app',
      recipeId: 'r',
      origin: 'Linked existing app',
      installContext: 'unknown',
      contextVerified: false,
    },
    requests = [];
  const c = setup({
    tenantId: 't',
    state: { inventory: { apps: [app] } },
    api: async (path) => {
      requests.push(path);
      return { installContext: 'user', binding: { inventoryOnly: false } };
    },
    render() {},
    toast() {},
  });
  await c.rereadInstallationContext('app');
  assert.deepEqual(requests, ['/tenants/t/deployments/app']);
  assert.equal(app.installContext, 'user');
  assert.equal(app.contextVerified, true);
  assert.equal(c.contextUpdatesBlocked(app), false);
});
test('publication errors route by code and render expected/live details with one recovery', () => {
  let html, opts;
  const c = setup({
    tenantId: 't',
    customerLeft: (about) => about === 'left',
    $: () => null,
    modal: (value, o) => {
      html = value;
      opts = o;
    },
  });
  assert.equal(
    c.showInstallationContextFailure(
      Object.assign(Error('Unchanged message'), {
        code: 'INSTALL_CONTEXT_MISMATCH',
        details: { expectedContext: 'user', liveContext: 'system' },
      }),
      { appId: 'a' },
    ),
    true,
  );
  assert.match(html, /Expected context/);
  assert.match(html, /Live context/);
  assert.match(html, /Unchanged message/);
  assert.equal(opts.wide, true);
  assert.equal((html.match(/<button/g) || []).length, 1);
  assert.equal(c.showInstallationContextFailure(Error('INSTALL_CONTEXT_MISMATCH')), false);
  // No dialog about a customer who was left.
  html = '';
  const late = Object.assign(Error('Late'), { code: 'INSTALL_CONTEXT_MISMATCH', about: 'left' });
  assert.equal(c.showInstallationContextFailure(late), false);
  assert.equal(html, '');
});

test('format decision opens the existing creation and removal flows without family review', async () => {
  const nodes = {
    '#package-format-create': {
      dataset: { format: 'bundle', uri: 'https://example.com/app.msixbundle' },
    },
    '#package-format-remove': {},
  };
  const calls = [];
  const c = setup({
    tenantId: 'customer',
    state: {
      recipe: [
        {
          id: 'r',
          name: 'Application',
          source: 'winget',
          wingetId: 'Sample.App',
          architecture: 'x64',
        },
      ],
    },
    $: (key) => nodes[key],
    perform: (fn) => fn(),
    inspectSource: (...args) => calls.push(['inspect', ...args]),
    managementRemovalForm: (...args) => calls.push(['remove', ...args]),
  });
  const issue = {
    code: 'PACKAGE_FORMAT_CHANGED',
    details: { replacementFormat: 'bundle', replacementUri: 'https://example.com/app.msixbundle' },
  };
  const markup = c.installationContextRecovery(issue, { recipeId: 'r' });
  assert.match(markup, /Create profile from this variant/);
  assert.match(markup, /Remove this profile/);
  assert.doesNotMatch(markup, /data-family-key/);
  c.bindInstallationContextRecovery({ recipeId: 'r' });
  await nodes['#package-format-create'].onclick();
  await nodes['#package-format-remove'].onclick();
  assert.equal(calls[0][1], 'winget:Sample.App');
  assert.equal(calls[0][5].packageFormat, 'bundle');
  assert.deepEqual(calls[1], ['remove', 'application', 'r']);
});

test('format recovery explains the decision and opens candidates without a known package format', async () => {
  for (const [type, format] of [
    ['msi', ''],
    ['msix', 'unknown'],
  ]) {
    const uri = 'https://example.com/download/' + type;
    const node = { dataset: { type, format, uri } };
    const calls = [];
    const c = setup({
      tenantId: 'customer',
      state: {
        recipe: [
          {
            id: 'r',
            name: 'Application',
            source: 'winget',
            wingetId: 'Sample.App',
            architecture: 'x64',
          },
        ],
      },
      $: (key) => (key === '#package-format-create' ? node : null),
      perform: (fn) => fn(),
      inspectSource: (...args) => calls.push(args),
    });
    const markup = c.installationContextRecovery(
      {
        code: 'PACKAGE_FORMAT_CHANGED',
        message: 'Create a new application profile from <this installer>.',
        details: { replacementType: type, replacementFormat: format, replacementUri: uri },
      },
      { recipeId: 'r' },
    );
    assert.match(markup, /Create a new application profile from &lt;this installer/);
    assert.match(markup, /Create profile from this variant/);
    assert.match(markup, new RegExp(`data-type="${type}"`));
    c.bindInstallationContextRecovery({ recipeId: 'r' });
    await node.onclick();
    assert.equal(calls[0][4].uri, uri);
    assert.equal(calls[0][4].type, type);
    assert.equal(calls[0][4].packageFormat, undefined);
  }
});
