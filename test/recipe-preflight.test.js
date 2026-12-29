import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recipePreflight,
  assertRecipePreflight,
  bindRecipePreflight,
} from '../public/recipe-validation.js';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

test('icon preflight follows the selected source, stored upload, removal and pending replacement', (t) => {
  const fields = { source: 'custom', iconSource: 'url', iconUrl: '', filters: '{}' };
  const input = () => ({
    setCustomValidity(message) {
      this.validationMessage = message;
    },
  });
  const url = input(),
    source = input(),
    file = { ...input(), files: [] };
  const output = { replaceChildren() {}, append() {} };
  const form = {
    querySelector: (selector) =>
      ({
        '#recipe-preflight': output,
        '#icon-file': file,
        '[name="iconUrl"]': url,
        '[name="iconSource"]': source,
      })[selector],
    elements: { namedItem: () => null },
    addEventListener() {},
  };
  t.mock.method(globalThis, 'FormData', function () {
    return Object.entries(fields);
  });
  const originalDocument = globalThis.document;
  globalThis.document = { createElement: () => ({ append() {} }) };
  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
  });
  const update = bindRecipePreflight(form, { customSourceType: 'msi', iconBase64: 'stored-icon' });
  assert.equal(url.validationMessage, '');
  fields.removeIcon = 'on';
  update();
  assert.match(url.validationMessage, /HTTPS PNG URL or upload/);
  fields.iconUrl = 'http://example.test/icon.png';
  update();
  assert.match(url.validationMessage, /HTTPS/);
  fields.iconUrl = 'https://example.test/icon.png';
  update();
  assert.equal(url.validationMessage, '');
  fields.iconUrl = '';
  file.files = [{ size: 1048577 }];
  update();
  assert.match(file.validationMessage, /1 MB/);
  file.files = [{ size: 100 }];
  assert.deepEqual(update().issues, []);
  assert.equal(file.validationMessage, '');
  assert.equal(url.validationMessage, '');
  file.files = [];
  fields.iconSource = 'installer';
  assert.deepEqual(update().issues, []);
  const failed = bindRecipePreflight(form, {
    source: 'custom',
    customSourceType: 'msi',
    installerIconVerified: false,
  });
  assert.match(source.validationMessage, /No usable installer icon/);
  file.files = [{ size: 100 }];
  assert.deepEqual(failed().issues, []);
  file.files = [];
  bindRecipePreflight(form, { source: 'custom', customSourceType: 'script' });
  assert.match(source.validationMessage, /script has no installer icon/);
});

test('preflight checks actual installer type, whitespace, archives and custom lifecycle alternatives', () => {
  for (const recipe of [
    { source: 'manual', manualType: 'exe' },
    { source: 'evergreen', filters: { Type: 'exe' } },
    { source: 'winget', filters: { installerType: 'inno' } },
    { source: 'custom' },
  ]) {
    assert.equal(recipePreflight(recipe, { type: 'exe' }).issues.length, 3);
    assert.throws(
      () => assertRecipePreflight(recipe, { type: 'exe' }),
      (e) => e.status === 422 && e.code === 'RECIPE_INCOMPLETE',
    );
    assert.equal(
      recipePreflight(
        {
          ...recipe,
          installArgs: ' \t',
          uninstallFile: ' ',
          detectionPath: ' ',
          detectionFile: ' ',
        },
        { type: 'exe' },
      ).issues.length,
      3,
    );
  }
  assert.equal(recipePreflight({ source: 'evergreen', manualType: 'exe' }).type, null);
  assert.equal(recipePreflight({ archiveInstaller: 'old.exe' }, { type: 'msi' }).issues.length, 0);
  assert.equal(recipePreflight({}, { type: 'script' }).issues.length, 0);
  assert.equal(recipePreflight({}, { type: 'zip' }).issues[0].field, 'archiveInstaller');
  assert.equal(
    recipePreflight({ archiveInstaller: 'Setup.EXE' }, { type: 'zip' }).issues.length,
    3,
  );
  assert.equal(
    recipePreflight({ archiveInstaller: 'Setup.MSI' }, { type: 'zip' }).issues.length,
    0,
  );
  const scripted = {
    installScript: 'Install-Example',
    uninstallScript: 'Remove-Example',
    detectionMode: 'custom',
    detectionScript: 'Test-Example',
  };
  assert.equal(recipePreflight(scripted, { type: 'exe' }).ready, true);
  assert.equal(
    recipePreflight({ ...scripted, detectionScript: ' ' }, { type: 'exe' }).issues[0].field,
    'detectionScript',
  );
  assert.equal(
    recipePreflight(
      { installArgs: '/S', uninstallRegistryKey: 'key', detectionRegistryKey: 'key' },
      { type: 'exe' },
    ).ready,
    true,
  );
});

test('API rejects incomplete new and edited EXEs; legacy and changed-source builds stop before packaging', async () => {
  let installerType = 'exe';
  const actions = [];
  const fixture = createApplication({
    dataDir: tempDir('factory-preflight-'),
    password: 'Preflight test password 2026',
    runner: async (_root, action) => {
      actions.push(action);
      if (action === 'Discover')
        return {
          version: '1.0',
          type: installerType,
          architecture: 'x64',
          uri: 'https://example.com/setup.' + installerType,
        };
      if (action === 'Build') return { packageBytes: 1 };
      return { valid: true };
    },
  });
  const { app, store, worker } = fixture;
  worker.lastSyncAttempt = Date.now();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  try {
    const login = await api('/login', 'POST', { password: 'Preflight test password 2026' });
    cookie = login.headers.get('set-cookie').split(';')[0];
    csrf = login.data.csrf;
    const base = {
      ...store.all('recipe', 'local')[0],
      name: 'Preflight fixture',
      evergreenName: 'PreflightFixture',
      filters: { Type: 'exe' },
      installArgs: '',
      uninstallFile: '',
      uninstallArgs: '',
      detectionPath: '',
      detectionFile: '',
    };
    delete base.id;
    const before = store.all('recipe').length;
    assert.equal((await api('/tenants/local/recipes', 'POST', base)).status, 422);
    assert.equal(store.all('recipe').length, before);
    assert.equal(store.all('job').length, 0);
    assert.equal((await api('/library', 'POST', { recipe: base })).status, 422);
    const valid = {
      ...base,
      installArgs: '/S',
      uninstallFile: '%ProgramFiles%\\Fixture\\uninstall.exe',
      uninstallArgs: '/S',
      detectionPath: '%ProgramFiles%\\Fixture',
      detectionFile: 'app.exe',
    };
    const added = await api('/tenants/local/recipes', 'POST', valid);
    assert.equal(added.status, 201);
    const recipe = added.data;
    await worker.tick();
    assert.equal(
      (await api('/tenants/local/recipes/' + recipe.id, 'PUT', { ...recipe, installArgs: ' ' }))
        .status,
      422,
    );
    assert.equal(store.get('recipe', recipe.id).installArgs, '/S');
    // Simulate a pre-existing recipe imported before the new validation existed.
    const legacy = store.put('recipe', { ...recipe, installArgs: '' });
    assert.equal(
      (await api('/tenants/local/recipes/' + recipe.id + '/build', 'POST', {})).status,
      422,
    );
    assert.equal(store.all('job').filter((j) => j.kind === 'build').length, 0);
    const queued = store.put('job', {
      tenantId: 'local',
      kind: 'build',
      status: 'queued',
      payload: { recipeId: recipe.id, recipe: legacy, release: { type: 'exe' } },
    });
    await worker.run(queued);
    assert.equal(store.get('job', queued.id).status, 'failed');
    assert.equal(actions.includes('Build'), false);
    // An unknown provider can be saved, but actual discovery must guard auto-build.
    const unknown = store.put('recipe', { ...legacy, filters: {} });
    store.remove('release', 'local:' + recipe.id);
    worker.queueDiscovery('local', recipe.id, { buildAfterDiscovery: true }, 'operator');
    await worker.tick();
    assert.equal(actions.includes('Build'), false);
    assert.ok(
      store
        .all('job')
        .some((j) => j.kind === 'discover' && j.error?.startsWith('Recipe needs configuration:')),
    );
    // Editing cannot bypass validation by omitting Type when the saved discovery is EXE.
    assert.equal((await api('/tenants/local/recipes/' + recipe.id, 'PUT', unknown)).status, 422);
    // A current native MSI is exempt from EXE configuration requirements.
    installerType = 'msi';
    worker.queueDiscovery('local', recipe.id, { buildAfterDiscovery: true }, 'operator');
    await worker.tick();
    await worker.tick();
    assert.equal(actions.filter((a) => a === 'Build').length, 1);
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});
