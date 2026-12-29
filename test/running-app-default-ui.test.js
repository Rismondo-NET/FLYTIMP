import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { runningAppCodeDefaults } from '../server/running-app-defaults.js';
import { runningAppSchema } from '../server/running-app.js';
const esc = (v) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
function fixture() {
  const view = {
    setting: { ...runningAppCodeDefaults },
    revision: 0,
    directoryId: '',
    notice: true,
  };
  const elements = {
    'ra-mode': { value: 'prompt-close' },
    'ra-confirm': { checked: false, focus() {} },
  };
  for (const key of Object.keys(runningAppCodeDefaults).filter((k) => k !== 'mode'))
    elements['ra-' + key] = { value: String(runningAppCodeDefaults[key]) };
  const confirmation = { hidden: true },
    error = {},
    submit = { disabled: false },
    section = { outerHTML: '', contains: () => false };
  const requests = [];
  const form = {
    isConnected: true,
    elements: { namedItem: (n) => elements[n] },
    querySelector: (s) =>
      s === '[data-ra-confirm]'
        ? confirmation
        : s === '[data-ra-error]'
          ? error
          : s === '[data-ra-help]'
            ? {}
            : submit,
  };
  const c = vm.createContext({
    state: { tenant: { directoryId: '' }, runningAppSettings: view },
    document: { activeElement: null },
    currentUser: { role: 'admin' },
    tenantId: 'customer',
    esc,
    date: (x) => x,
    render() {},
    toast() {},
    $: (s) =>
      s === '#running-app-settings-form' ? form : s === '#running-app-settings' ? section : null,
    FormData: class {
      get(n) {
        return elements[n]?.value;
      }
    },
    api: async (path, method, body) => {
      requests.push({ path, method, body });
      return { ...view, notice: false };
    },
  });
  vm.runInContext(consoleFormatSource + readFileSync('public/running-app-ui.js', 'utf8'), c);
  return { c, view, form, elements, confirmation, requests, section };
}
test('the unavailable running-application fallback keeps the section on Package defaults', () => {
  const f = fixture();
  const html = f.c.runningAppSettingsMarkup(null);
  assert.match(html, /^<section[^>]*id="running-app-settings"/);
  assert.match(html, /role="status">Running-application settings are unavailable/);
});

test('saving running-application defaults preserves unsaved edits in the neighboring PSADT form', async () => {
  const f = fixture(),
    company = { value: 'Saved company name' };
  let finishSave;
  f.c.render = () => {
    company.value = 'Saved company name';
  };
  f.c.api = () =>
    new Promise((resolve) => {
      finishSave = resolve;
    });
  f.elements['ra-mode'].value = 'wait';
  f.c.bindRunningAppSettings();
  const saving = f.form.onsubmit({ preventDefault() {} });
  company.value = 'Unsaved company name';
  finishSave({ ...f.view, revision: 1, setting: { ...f.view.setting, mode: 'wait' } });
  await saving;
  assert.equal(company.value, 'Unsaved company name');
  assert.equal(f.c.state.runningAppSettings.revision, 1);
  assert.match(f.section.outerHTML, /value="wait" selected/);
});
test('setting markup is escaped and offers four modes with plain closure risk', () => {
  const f = fixture();
  f.view.closeChosenBy = '<img src=x onerror=bad()>';
  f.view.closeChosenAt = '2026-10-15';
  const html = f.c.runningAppSettingsMarkup(f.view);
  for (const mode of ['off', 'wait', 'prompt', 'prompt-close'])
    assert.ok(html.includes(`value="${mode}"`));
  assert.match(html, /Unsaved work can be lost/);
  assert.match(html, /data-ra-confirm hidden/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img/);
  assert.match(html, /class="field-grid"/);
  assert.match(html, /only after deferrals are used and the final countdown/);
  assert.match(html, /only for instances the interactive user can close in that session/);
  assert.match(html, /rare prompt race/);
  assert.match(html, /zero deferrals it has no effect on content/);
  assert.match(html, /never asks the toolkit to close applications/);
  assert.doesNotMatch(html, /Applications are never closed|never close<|legacy behavior/);
  assert.doesNotMatch(html, /<dialog/);
  const summary = f.c.recipeRunningAppFields({ runningAppDefault: 'off' });
  assert.match(summary, /name="runningAppDefaultOff" checked/);
  assert.match(summary, /id="running-app-effective"/);
});
test('prompt-close UI requires a second explicit confirmation before any write', async () => {
  const f = fixture();
  f.c.bindRunningAppSettings();
  const event = { preventDefault() {} };
  await f.form.onsubmit(event);
  assert.equal(f.requests.length, 0, 'first save cannot authorize closing');
  assert.equal(f.confirmation.hidden, false, 'risk confirmation step is visible');
  await f.form.onsubmit(event);
  assert.equal(f.requests.length, 0, 'unchecked risk cannot authorize closing');
  f.elements['ra-confirm'].checked = true;
  await f.form.onsubmit(event);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].body.confirmClose, true, 'confirmed request is explicit');
  assert.equal(f.requests[0].body.setting.mode, 'prompt-close');
  f.elements['ra-mode'].onchange();
  assert.equal(f.elements['ra-confirm'].checked, false, 'choice change clears confirmation');
});
test('effective preview escapes server text and Home notice follows acknowledgement', () => {
  const f = fixture();
  const result = {
    recipe: { runningApp: {} },
    applied: false,
    reason: '<script>bad()</script>',
    warnings: ['<img>'],
    settings: { deployMode: 'Auto' },
  };
  assert.doesNotMatch(f.c.runningAppEffectiveMarkup(result), /<script>|<img>/);
  assert.match(f.c.runningAppNoticeMarkup(), /Updates now wait/);
  for (const consequence of [
    'Published content',
    'same version',
    'validation becomes stale',
    'Detection fixes',
    'effective fix workflow (auto-apply by default)',
    'other interactive sessions can keep updates waiting',
    'After acknowledgement',
    'rare race',
    'manual approval remains available',
    'After this upgrade, automatic detection fixes rebuild with the current generator and carry the new default policy',
    'The hold applies only when the platform default is the sole content difference',
  ])
    assert.ok(
      f.c.runningAppNoticeMarkup().includes(consequence),
      `Home notice explains upgrade consequence: ${consequence}`,
    );
  f.view.notice = false;
  assert.equal(f.c.runningAppNoticeMarkup(), '', 'acknowledgement removes notice');
});

test('wait preview omits irrelevant prompt cadence', () => {
  const f = fixture();
  const p = runningAppSchema.parse({
    enabled: true,
    discoverFromInstallLocation: true,
    install: { behavior: 'skip' },
    update: { behavior: 'skip' },
  });
  const html = f.c.runningAppEffectiveMarkup({
    recipe: { runningApp: p },
    settings: { deployMode: 'Silent' },
    reason: 'Wait',
    warnings: [],
  });
  assert.match(html, /No prompt cadence applies/);
  assert.doesNotMatch(html, /deferrals|undefined/);
});
test('repeated running-application link binding closes the issue drawer once and opens package defaults', () => {
  const handlers = [];
  let closed = 0;
  const link = { addEventListener: (_name, fn) => handlers.push(fn) };
  const c = vm.createContext({
    document: {
      querySelectorAll: () => [link],
    },
    $: (s) => (s === '#modal' ? { open: true } : null),
    page: 'update-health',
    updateHealthTab: 'issues',
    tenantId: 'customer',
    closeModal() {
      closed++;
    },
    location: { hash: '#update-health' },
  });
  vm.runInContext(consoleFormatSource + readFileSync('public/running-app-ui.js', 'utf8'), c);
  c.bindRunningAppNotice();
  c.bindRunningAppNotice();
  for (const handler of handlers) handler({ preventDefault() {} });
  assert.equal(closed, 1, 'waiting issue drawer closes before opening setting');
  assert.equal(c.location.hash, '#settings/package-defaults');
});

test('review 9: changing install UI sends one effective preview request', async () => {
  const handlers = [],
    requests = [],
    preview = {},
    target = { isConnected: true };
  const deployMode = {
    value: 'Silent',
    addEventListener: (_event, handler) => handlers.push(handler),
  };
  const form = {
    elements: { namedItem: (name) => (name === 'profile-deployMode' ? deployMode : null) },
    querySelectorAll: () => [],
    querySelector: () => target,
  };
  const c = vm.createContext({
    tenantId: 'customer',
    esc,
    $: (s) => (s === '#application-form' ? form : s === '#running-app-preview' ? preview : null),
    scoped: async (...args) => {
      requests.push(args);
      return { recipe: {}, settings: {}, reason: 'Preview', warnings: [] };
    },
  });
  vm.runInContext(consoleFormatSource + readFileSync('public/running-app-ui.js', 'utf8'), c);
  c.readRecipeRunningAppFields = () => ({ runningApp: runningAppSchema.parse({}) });
  c.bindRunningAppCatalogue = () => {};
  c.bindRecipeRunningApp();
  await Promise.resolve();
  requests.length = 0;
  for (const handler of handlers) handler();
  await Promise.resolve();
  assert.equal(requests.length, 1, 'one install-mode change sends one preview POST');
});

test('review 9: closure choice shows the escaped display name with id fallback', () => {
  const f = fixture();
  Object.assign(f.view, {
    closeChosenBy: 'person-id',
    closeChosenName: 'Administrator <name>',
    closeChosenAt: '2026-10-15',
  });
  assert.match(
    f.c.runningAppSettingsMarkup(),
    /Closing chosen by Administrator &lt;name&gt;/,
    'display name shown',
  );
  delete f.view.closeChosenName;
  assert.match(f.c.runningAppSettingsMarkup(), /Closing chosen by person-id/);
});
test('waiting outcome filter follows waiting evidence rather than the retained Intune state', () => {
  const c = vm.createContext({});
  vm.runInContext(readFileSync('public/device-reporting-ui.js', 'utf8'), c);
  const row = { state: 'failed', waiting: true, result: 'waiting' };
  assert.equal(
    c.reportDeviceMatches(row, { q: '', state: 'waiting', freshness: '' }),
    true,
    'waiting filter finds deferred device',
  );
  assert.equal(
    c.reportDeviceMatches(row, { q: '', state: 'failed', freshness: '' }),
    false,
    'ordinary failure filter excludes waiting',
  );
});
