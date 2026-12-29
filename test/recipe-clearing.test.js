import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { createApplication, unappliedRecipeSettings } from '../server/index.js';
import {
  clearableRecipeFields,
  clearedRecipeFields,
  discoveryKey,
  recipeEditBodySchema,
  recipeEditSaveSchema,
  recipeSaveSchema,
  recipeSchema,
} from '../server/domain.js';
import { buildKey } from '../server/reuse.js';
import {
  scriptTemplateRecipeFields,
  scriptTemplateTextMessage,
} from '../server/script-template-text.js';
import { clearableRecipeFields as editorClearable } from '../public/recipe-validation.js';
import { installerFields, readUpdateResilienceField } from '../public/installer-ui.js';
import { tempDir } from './temp.js';

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const PASSWORD = 'Recipe clearing test password 2026';
const UNINSTALL_KEY = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Fixture';
// One valid stored value for every clearable field.
const values = {
  githubRepository: 'example/project',
  githubChannel: 'stable',
  githubTagPattern: 'v*',
  githubAssetPattern: 'App-*.msi',
  githubInstallerType: 'msi',
  githubConnectionId: '4b6dd4cb-5f7c-47a2-8f62-0f4e2c9c0b1a',
  wingetId: 'Example.Fixture',
  iconBase64: PNG,
  detectionRegistryKey: UNINSTALL_KEY,
  uninstallRegistryKey: UNINSTALL_KEY + 'Remove',
  manualUrl: 'https://example.com/setup.exe',
  manualVersion: '1.2.3',
  manualSha256: 'a'.repeat(64),
  msixDependencies: [{ uri: 'https://example.com/dep.msix', sha256: 'b'.repeat(64) }],
  archiveInstaller: 'x64/setup.msi',
  installArgsMode: 'override',
  upgradeBehaviorOverride: 'uninstallPrevious',
  failedUpdateDays: 14,
};

async function fixture(t, runner) {
  let clock = Date.parse('2026-03-01T08:00:00.000Z');
  const now = () => clock,
    context = createApplication({
      dataDir: tempDir('factory-recipe-clearing-'),
      password: PASSWORD,
      now,
      runner: async (root, action, payload) =>
        runner ? runner(root, action, payload) : { valid: true },
    });
  const server = context.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  let cookie = '',
    csrf = '';
  const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`,
    api = async (path, method = 'GET', body) => {
      const response = await fetch(base + '/api' + path, {
        method,
        headers: { 'Content-Type': 'application/json', cookie, 'x-csrf-token': csrf },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: response.status, data: await response.json(), headers: response.headers };
    };
  t.after(async () => {
    await new Promise((r) => server.close(r));
    context.store.close();
  });
  const login = await api('/login', 'POST', { password: PASSWORD });
  cookie = login.headers.get('set-cookie').split(';')[0];
  csrf = login.data.csrf;
  const seed = context.store.all('recipe', 'local').find((r) => r.source === 'evergreen');
  return {
    ...context,
    api,
    seed,
    advance: () => (clock += 60000),
    // The editor sends the whole stored recipe; a stored value it renders empty is sent as null.
    editorBody: (stored, extra = {}) => {
      const { id, updatedAt, tenantId, isDefaultProfile, applicationId, ...rest } = stored;
      return { ...rest, ...extra };
    },
  };
}

test('every clearable field is cleared by null and kept when the request does not mention it', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(Object.keys(values).sort(), [...clearableRecipeFields].sort());
  for (const field of clearableRecipeFields) {
    const stored = f.store.put('recipe', {
      ...f.seed,
      id: randomUUID(),
      name: 'Clearing ' + field,
      evergreenName: 'Clearing' + field,
      profileName: 'Default',
      [field]: values[field],
    });
    assert.deepEqual(stored[field], values[field]);
    f.advance();
    // A request that does not mention the field is a partial update: the stored value stays.
    const { [field]: _omitted, ...without } = f.editorBody(stored);
    const kept = await f.api('/tenants/local/recipes/' + stored.id, 'PUT', without);
    assert.equal(kept.status, 200, field + ' ' + JSON.stringify(kept.data));
    assert.deepEqual(f.store.get('recipe', stored.id)[field], values[field], field);
    f.advance();
    const cleared = await f.api(
      '/tenants/local/recipes/' + stored.id,
      'PUT',
      f.editorBody(stored, { [field]: null }),
    );
    assert.equal(cleared.status, 200, field + ' ' + JSON.stringify(cleared.data));
    assert.equal(Object.hasOwn(cleared.data, field), false, field + ' in response');
    const after = f.store.get('recipe', stored.id);
    assert.equal(Object.hasOwn(after, field), false, field + ' still stored');
    // Only the cleared field changed among the clearable ones.
    for (const other of clearableRecipeFields.filter((k) => k !== field))
      assert.equal(Object.hasOwn(after, other), false, field + ' left ' + other);
  }
});

test('the installation editor preserves a numeric retry window and can clear it', () => {
  const form = { elements: { updateResilience: { checked: true } } };
  const data = { failedUpdateDays: '14' };
  assert.match(
    installerFields({ failedUpdateDays: 14 }),
    /name="failedUpdateDays" type="number" min="1" max="365" step="1" value="14"/,
  );
  readUpdateResilienceField(form, data);
  assert.equal(data.failedUpdateDays, 14);
  data.failedUpdateDays = '';
  readUpdateResilienceField(form, data);
  assert.equal(Object.hasOwn(data, 'failedUpdateDays'), false);
});

test('conformance: the editor clears every optional recipe field it renders, and the lists agree', () => {
  const fields = recipeSchema.innerType().shape,
    optional = Object.keys(fields).filter((k) => fields[k] instanceof z.ZodOptional),
    sources = [
      'public/app.js',
      'public/installer-ui.js',
      'public/github-releases-ui.js',
      'public/customization-ui.js',
      'public/assignment-controls-ui.js',
      'public/profile-ui.js',
      'public/installation-context-ui.js',
      'public/running-app-ui.js',
    ]
      .map((file) => readFileSync(resolve(file), 'utf8'))
      .join('\n'),
    rendered = new Set([...sources.matchAll(/name="([A-Za-z0-9]+)"/g)].map((m) => m[1]));
  rendered.add('iconBase64'); // the stored upload is shown through the "Remove uploaded icon" control
  assert.match(sources, /name="removeIcon"/);
  // The browser list is a copy of what the schema derives.
  assert.deepEqual([...editorClearable].sort(), [...clearableRecipeFields].sort());
  // Every clearable field is one the editor really renders, so the list holds no dead entries.
  for (const field of clearableRecipeFields) assert.ok(rendered.has(field), field);
  // Each rendered optional field is either cleared by null or always sent with a value by the editor.
  const alwaysSent = new Set([
    'installContext',
    'updateResilience',
    'profileName',
    'downloadPolicy',
    'uninstallMode',
    'installMode',
    'manualType',
    'signerIssuer',
    'installerPolicy',
    'installerArchitecture',
    'profileSettings',
    'companyPortal',
    'requirements',
    'updaterPolicyId',
    'updaterActions',
    'runningAppDefault',
  ]);
  for (const field of optional.filter((k) => rendered.has(k) || k === 'iconBase64'))
    assert.ok(
      clearableRecipeFields.includes(field) ||
        alwaysSent.has(field) ||
        fields[field].isNullable?.(),
      `${field} is optional and rendered by the editor: make it clearable or document why it is always sent`,
    );
  // The read schema is unchanged: it still refuses null.
  for (const field of clearableRecipeFields) {
    assert.equal(fields[field].safeParse(null).success, false, field);
    // Imports, the automation API and portable profiles keep a contract without null.
    assert.equal(recipeSaveSchema.innerType().shape[field].safeParse(null).success, false, field);
    assert.equal(
      recipeEditSaveSchema.innerType().shape[field].safeParse(null).success,
      true,
      field,
    );
  }
  // A save without null produces exactly what it produced before: no key appears for a field not given.
  const plain = recipeEditSaveSchema.parse(
    Object.fromEntries(
      Object.entries({
        name: 'N',
        publisher: 'P',
        evergreenName: 'N',
        architecture: 'x64',
        signerPattern: '*',
        requireSignature: false,
        allowedHosts: ['example.com'],
        iconSource: 'installer',
      }),
    ),
  );
  for (const field of clearableRecipeFields)
    assert.equal(Object.hasOwn(plain, field), false, field);
  assert.deepEqual(clearedRecipeFields({ wingetId: null, manualUrl: 'x', name: null }), [
    'wingetId',
  ]);
});

test('clearing changes the build key for every clearable field; discovery keys follow the source fields', () => {
  const root = resolve('.'),
    inputs = { runtime: {}, sources: [] },
    release = { version: '1.0', architecture: 'x64', type: 'exe' },
    seed = {
      name: 'Fixture',
      publisher: 'Fixture',
      evergreenName: 'Fixture',
      architecture: 'x64',
      signerPattern: '*',
      requireSignature: false,
      allowedHosts: ['example.com'],
      iconSource: 'installer',
    },
    key = (recipe) => buildKey(root, { recipe, settings: {}, release }, inputs);
  const changesDiscovery = [];
  for (const field of clearableRecipeFields) {
    assert.notEqual(key({ ...seed, [field]: values[field] }), key(seed), field);
    const github = { ...seed, source: 'github' };
    if (discoveryKey({ ...github, [field]: values[field] }) !== discoveryKey(github))
      changesDiscovery.push(field);
  }
  // Everything that selects the source changes the discovery key; credentials, icons and keys do not.
  assert.deepEqual(changesDiscovery.sort(), [
    'archiveInstaller',
    'githubAssetPattern',
    'githubChannel',
    'githubConnectionId',
    'githubInstallerType',
    'githubRepository',
    'githubTagPattern',
    'manualSha256',
    'manualUrl',
    'manualVersion',
    'wingetId',
  ]);
});

test('preflight and validation run on the recipe as it will be stored', async (t) => {
  const f = await fixture(t);
  const stored = f.store.put('recipe', {
    ...f.seed,
    id: randomUUID(),
    name: 'Stored preflight',
    evergreenName: 'StoredPreflight',
    filters: { Type: 'exe' },
    installArgs: '/S',
    uninstallFile: 'C:\\Program Files\\Fixture\\uninstall.exe',
    uninstallArgs: '/S',
    detectionPath: '',
    detectionFile: '',
    detectionRegistryKey: UNINSTALL_KEY,
  });
  f.advance();
  // A partial update that leaves the registry key out is judged with the stored key: it is accepted.
  const { detectionRegistryKey: _key, ...without } = f.editorBody(stored);
  assert.equal((await f.api('/tenants/local/recipes/' + stored.id, 'PUT', without)).status, 200);
  assert.equal(f.store.get('recipe', stored.id).detectionRegistryKey, UNINSTALL_KEY);
  // Clearing the key leaves no detection at all: refused, and nothing is stored.
  f.advance();
  const before = f.store.get('recipe', stored.id);
  const refused = await f.api(
    '/tenants/local/recipes/' + stored.id,
    'PUT',
    f.editorBody(stored, { detectionRegistryKey: null }),
  );
  assert.equal(refused.status, 422, JSON.stringify(refused.data));
  assert.match(JSON.stringify(refused.data), /detection folder and filename/);
  assert.deepEqual(f.store.get('recipe', stored.id), before);
  // Switching to file detection while clearing the key is accepted and the key is gone.
  const switched = await f.api(
    '/tenants/local/recipes/' + stored.id,
    'PUT',
    f.editorBody(stored, {
      detectionRegistryKey: null,
      detectionPath: '%ProgramFiles%\\Fixture',
      detectionFile: 'fixture.exe',
    }),
  );
  assert.equal(switched.status, 200, JSON.stringify(switched.data));
  const after = f.store.get('recipe', stored.id);
  assert.equal(Object.hasOwn(after, 'detectionRegistryKey'), false);
  assert.equal(after.detectionFile, 'fixture.exe');
  // A source that needs a field refuses to have it cleared.
  f.advance();
  const winget = f.store.put('recipe', {
    ...f.seed,
    id: randomUUID(),
    name: 'Needs winget id',
    evergreenName: '',
    source: 'winget',
    wingetId: 'Example.Fixture',
    downloadPolicy: 'approved-hosts',
  });
  const missing = await f.api(
    '/tenants/local/recipes/' + winget.id,
    'PUT',
    f.editorBody(winget, { wingetId: null }),
  );
  assert.equal(missing.status, 400);
  assert.match(JSON.stringify(missing.data), /WinGet package ID is required/);
  assert.equal(f.store.get('recipe', winget.id).wingetId, 'Example.Fixture');
});

test('removing an uploaded icon clears it through image storage and leaves shared images readable', async (t) => {
  const f = await fixture(t);
  const make = (name) =>
    f.store.put('recipe', {
      ...f.seed,
      id: randomUUID(),
      name,
      evergreenName: name.replaceAll(' ', ''),
      iconSource: 'installer',
      iconUrl: '',
      iconBase64: PNG,
    });
  const first = make('Icon one'),
    second = make('Icon two');
  const assets = () => f.store.db.prepare('SELECT COUNT(*) AS n FROM image_assets').get().n;
  const before = assets();
  assert.ok(before >= 1);
  f.advance();
  // The editor re-sends the stored upload on every save; the uploaded icon still wins.
  const kept = await f.api('/tenants/local/recipes/' + first.id, 'PUT', f.editorBody(first));
  assert.equal(kept.status, 200, JSON.stringify(kept.data));
  assert.equal(f.store.get('recipe', first.id).iconBase64, PNG);
  f.advance();
  const removed = await f.api(
    '/tenants/local/recipes/' + first.id,
    'PUT',
    f.editorBody(first, { iconBase64: null }),
  );
  assert.equal(removed.status, 200, JSON.stringify(removed.data));
  assert.equal(Object.hasOwn(f.store.get('recipe', first.id), 'iconBase64'), false);
  const row = f.store.db
    .prepare('SELECT body FROM records WHERE kind=? AND id=?')
    .get('recipe', first.id);
  assert.equal(String(row.body).includes('iconBase64'), false);
  assert.equal(String(row.body).includes('@flytimp-image-v1:'), false);
  // The other recipe's reference and the immutable asset are untouched.
  assert.equal(f.store.get('recipe', second.id).iconBase64, PNG);
  assert.equal(assets(), before);
  // With no upload left, the icon source and URL are what the recipe says.
  assert.equal(f.store.get('recipe', first.id).iconSource, 'installer');
  // Uploading again after a removal stores the new image.
  f.advance();
  const again = await f.api(
    '/tenants/local/recipes/' + first.id,
    'PUT',
    f.editorBody(first, { iconBase64: PNG }),
  );
  assert.equal(again.status, 200);
  assert.equal(f.store.get('recipe', first.id).iconBase64, PNG);
});

// Covers the defect: the old check compared the stored version with one read in the same request, so a save
// over a version the editor never loaded went through. This test fails on the unmodified route.
test('a save over a version the editor did not load is refused and stores nothing', async (t) => {
  const f = await fixture(t);
  const stored = f.store.put('recipe', {
    ...f.seed,
    id: randomUUID(),
    name: 'Conflict',
    evergreenName: 'Conflict',
  });
  const loaded = stored.updatedAt;
  const audits = () => f.store.db.prepare('SELECT COUNT(*) AS n FROM audit').get().n;
  f.advance();
  const first = await f.api(
    '/tenants/local/recipes/' + stored.id,
    'PUT',
    f.editorBody(stored, { publisher: 'Operator B', loadedUpdatedAt: loaded }),
  );
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.notEqual(first.data.updatedAt, loaded);
  const afterB = f.store.get('recipe', stored.id),
    auditsAfterB = audits(),
    jobsAfterB = f.store.all('job').length;
  f.advance();
  const second = await f.api(
    '/tenants/local/recipes/' + stored.id,
    'PUT',
    f.editorBody(stored, { publisher: 'Operator A', wingetId: null, loadedUpdatedAt: loaded }),
  );
  assert.equal(second.status, 409);
  assert.equal(second.data.code, 'RECIPE_CHANGED');
  assert.match(second.data.error, /Application changed while saving\. Reload it/);
  assert.deepEqual(f.store.get('recipe', stored.id), afterB);
  assert.equal(audits(), auditsAfterB);
  assert.equal(f.store.all('job').length, jobsAfterB);
  // The editor that reloads sends the new version and succeeds.
  const reloaded = await f.api(
    '/tenants/local/recipes/' + stored.id,
    'PUT',
    f.editorBody(stored, { publisher: 'Operator A', loadedUpdatedAt: afterB.updatedAt }),
  );
  assert.equal(reloaded.status, 200);
  // A client that sends no loaded version keeps today's behaviour, including the stored updatedAt field it read.
  f.advance();
  const legacy = await f.api('/tenants/local/recipes/' + stored.id, 'PUT', {
    ...f.editorBody(stored),
    updatedAt: loaded,
    publisher: 'Automation',
  });
  assert.equal(legacy.status, 200, JSON.stringify(legacy.data));
  assert.equal(f.store.get('recipe', stored.id).publisher, 'Automation');
});

// Regression guard only: the unmodified route also refuses this race (its re-check ran just before the write).
// It keeps the re-check inside the writing transaction from being lost.
test('regression guard: a change landing during validation is still refused by the re-check at the write', async (t) => {
  let intrude;
  const f = await fixture(t, async (_root, action) => {
    if (action === 'ValidateRecipe') intrude?.();
    return { valid: true };
  });
  const stored = f.store.put('recipe', {
    ...f.seed,
    id: randomUUID(),
    name: 'Race',
    evergreenName: 'Race',
  });
  f.advance();
  intrude = () => {
    f.advance();
    f.store.put('recipe', { ...f.store.get('recipe', stored.id), publisher: 'Concurrent' });
  };
  const result = await f.api(
    '/tenants/local/recipes/' + stored.id,
    'PUT',
    f.editorBody(stored, {
      publisher: 'Late writer',
      preInstallScript: 'Write-Host fixture',
      loadedUpdatedAt: stored.updatedAt,
    }),
  );
  assert.equal(result.status, 409, JSON.stringify(result.data));
  assert.equal(f.store.get('recipe', stored.id).publisher, 'Concurrent');
});

test('another customer cannot have a recipe cleared or version-checked through this customer', async (t) => {
  const f = await fixture(t);
  const foreign = f.store.put('recipe', {
    ...f.seed,
    id: randomUUID(),
    tenantId: 'other-customer',
    name: 'Foreign',
    evergreenName: 'Foreign',
    wingetId: 'Example.Foreign',
  });
  f.advance();
  for (const extra of [{ wingetId: null }, { wingetId: null, loadedUpdatedAt: 'stale' }]) {
    const result = await f.api(
      '/tenants/local/recipes/' + foreign.id,
      'PUT',
      f.editorBody(foreign, extra),
    );
    assert.equal(result.status, 404);
    assert.deepEqual(f.store.get('recipe', foreign.id), foreign);
  }
});

test('the editor sends nulls, the loaded version and the icon removal choice', () => {
  const app = readFileSync(resolve('public/app.js'), 'utf8');
  assert.match(
    app,
    /for \(const key of clearableRecipeFields\)\s+if \(!data\[key\]\) \{\s+if \(target === 'library'\) delete data\[key\];\s+else data\[key\] = null;/,
  );
  assert.match(app, /data\.loadedUpdatedAt = original\.updatedAt/);
  assert.match(
    app,
    /if \(base\.iconBase64 && !data\.removeIcon\) data\.iconBase64 = base\.iconBase64;/,
  );
  assert.match(app, /name="removeIcon" type="checkbox">Remove uploaded icon/);
  assert.match(
    app,
    /uploaded icon is in use and takes precedence over this setting and the PNG URL/,
  );
  assert.match(app, /error\.code === 'RECIPE_CHANGED'/);
  // The conflict region and the keep-the-input behaviour: the form is never closed or re-rendered on 409.
  const handler = app.slice(app.indexOf("error.code === 'RECIPE_CHANGED'"));
  assert.match(handler.slice(0, 200), /showRecipeConflict\(\);\s+return;/);
  assert.match(app, /Your entries are still in this form/);
  assert.match(readFileSync(resolve('public/workspace-ui.js'), 'utf8'), /'iconUrl', 'removeIcon'/);
});

const catalogue = JSON.parse(readFileSync(resolve('catalog/recipes.json'), 'utf8'));
const reservedValues = {
  name: 'App ##',
  publisher: 'Pub ##',
  installArgs: '/S ##x',
  uninstallFile: 'C:\\Program Files\\A\\u##.exe',
  uninstallArgs: '/x ##',
  uninstallRegistryKey: 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\a##',
  desktopShortcutMSIArgs: 'A=##',
  desktopShortcutEXEArgs: 'A=##',
  manualVersion: '1.##',
  archiveInstaller: 'x64/setup##.msi',
  msixDependencies: [{ path: 'dep##.msix', sha256: 'c'.repeat(64) }],
  updaterActions: [{ type: 'installArgument', value: '/x##' }],
};

test('every reserved-text field is refused with ## by both editor schemas and both editor routes', async (t) => {
  assert.deepEqual(Object.keys(reservedValues).sort(), [...scriptTemplateRecipeFields].sort());
  const f = await fixture(t);
  const stored = f.store.put('recipe', {
    ...f.seed,
    id: randomUUID(),
    name: 'Reserved text',
    evergreenName: 'ReservedText',
  });
  const base = f.editorBody(stored);
  for (const field of scriptTemplateRecipeFields) {
    const body = { ...base, [field]: reservedValues[field] };
    for (const schema of [recipeSaveSchema, recipeEditSaveSchema, recipeEditBodySchema]) {
      const result = schema.safeParse(body);
      assert.equal(result.success, false, field);
      if (field !== 'manualVersion')
        assert.ok(
          result.error.issues.some((i) => i.message === scriptTemplateTextMessage),
          field,
        );
    }
    f.advance();
    const put = await f.api('/tenants/local/recipes/' + stored.id, 'PUT', body);
    assert.equal(put.status, 400, 'PUT ' + field + ' ' + JSON.stringify(put.data).slice(0, 200));
    if (field !== 'manualVersion') assert.match(JSON.stringify(put.data), /Text cannot contain ##/);
    const post = await f.api('/tenants/local/recipes', 'POST', {
      ...body,
      ...(field === 'name' ? {} : { name: 'Posted ' + field }),
      evergreenName: 'Posted' + field,
    });
    assert.equal(post.status, 400, 'POST ' + field + ' ' + JSON.stringify(post.data).slice(0, 200));
    if (field !== 'manualVersion')
      assert.match(JSON.stringify(post.data), /Text cannot contain ##/);
  }
  assert.deepEqual(f.store.get('recipe', stored.id), stored);
});

test('the editor schemas are as strict as recipeSaveSchema for every value without null', () => {
  const bodies = [];
  for (const recipe of catalogue) {
    bodies.push(recipe);
    bodies.push({ ...recipe, source: 'github' });
    bodies.push({ ...recipe, patch: true, source: 'winget' });
    bodies.push({ ...recipe, requireSignature: true, signerPattern: '*' });
    bodies.push({ ...recipe, source: 'manual' });
    bodies.push({ ...recipe, allowedHosts: [] });
    bodies.push({ ...recipe, iconUrl: '', iconSource: 'url' });
    for (const [field, value] of Object.entries(reservedValues))
      bodies.push({ ...recipe, [field]: value });
    for (const field of clearableRecipeFields) bodies.push({ ...recipe, [field]: values[field] });
  }
  for (const body of bodies) {
    const strict = recipeSaveSchema.safeParse(body);
    const edit = recipeEditSaveSchema.safeParse(body);
    assert.equal(edit.success, strict.success, JSON.stringify(strict.error?.issues));
    if (strict.success) assert.deepEqual(edit.data, strict.data);
    else assert.deepEqual(edit.error.issues, strict.error.issues);
    // The body schema keeps every field-level rule; only the cross-field rules wait for the stored recipe.
    if (
      !strict.success &&
      strict.error.issues.some(
        (i) => i.code !== 'custom' || i.message === scriptTemplateTextMessage,
      )
    )
      assert.equal(
        recipeEditBodySchema.safeParse(body).success,
        false,
        JSON.stringify(body).slice(0, 80),
      );
  }
});

test('schema rules decide on the recipe as it will be stored', async (t) => {
  const f = await fixture(t);
  const github = {
    githubRepository: 'example/project',
    githubChannel: 'stable',
    githubTagPattern: 'v*',
    githubAssetPattern: 'App-*.msi',
    githubInstallerType: 'msi',
  };
  // (A) Reserved text stored before the rule is refused until it is removed, and the editor can fix it.
  const legacy = f.store.put('recipe', {
    ...f.seed,
    id: randomUUID(),
    name: 'Legacy reserved',
    evergreenName: 'LegacyReserved',
    archiveInstaller: 'setup##.exe',
  });
  f.advance();
  const { archiveInstaller: _a, ...omitted } = f.editorBody(legacy);
  const refused = await f.api('/tenants/local/recipes/' + legacy.id, 'PUT', omitted);
  assert.equal(refused.status, 400, JSON.stringify(refused.data).slice(0, 200));
  assert.match(JSON.stringify(refused.data), /Text cannot contain ##/);
  assert.equal(f.store.get('recipe', legacy.id).archiveInstaller, 'setup##.exe');
  assert.equal(
    (await f.api('/tenants/local/recipes/' + legacy.id, 'PUT', f.editorBody(legacy))).status,
    400,
  );
  const fixed = await f.api(
    '/tenants/local/recipes/' + legacy.id,
    'PUT',
    f.editorBody(legacy, { archiveInstaller: null }),
  );
  assert.equal(fixed.status, 200, JSON.stringify(fixed.data).slice(0, 200));
  assert.equal(Object.hasOwn(f.store.get('recipe', legacy.id), 'archiveInstaller'), false);
  // (B) A stored patch cannot be moved to a source that has no patches by leaving the flag out.
  const patch = f.store.put('recipe', {
    ...f.seed,
    id: randomUUID(),
    name: 'Stored patch',
    evergreenName: 'StoredPatch',
    patch: true,
  });
  f.advance();
  const toGithub = await f.api(
    '/tenants/local/recipes/' + patch.id,
    'PUT',
    f.editorBody(patch, { source: 'github', ...github, filters: {} }),
  );
  assert.equal(toGithub.status, 400, JSON.stringify(toGithub.data).slice(0, 200));
  assert.match(JSON.stringify(toGithub.data), /Update patches come from Evergreen/);
  assert.equal(f.store.get('recipe', patch.id).source, 'evergreen');
  // (C) A stored value satisfies a rule the request body alone would not.
  const tracked = f.store.put('recipe', {
    ...f.seed,
    id: randomUUID(),
    name: 'Stored github',
    evergreenName: 'StoredGithub',
    ...github,
  });
  f.advance();
  const { githubRepository: _r, ...withoutRepository } = f.editorBody(tracked, {
    source: 'github',
    filters: {},
  });
  const accepted = await f.api('/tenants/local/recipes/' + tracked.id, 'PUT', withoutRepository);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data).slice(0, 200));
  assert.equal(f.store.get('recipe', tracked.id).githubRepository, 'example/project');
});

test('saving a catalogue recipe unchanged through the editor route leaves its build key and fields alone', async (t) => {
  const f = await fixture(t);
  const root = resolve('.'),
    inputs = { runtime: {}, sources: [] },
    release = { version: '1.0', architecture: 'x64', type: 'exe' },
    key = (recipe) => buildKey(root, { recipe, settings: {}, release }, inputs);
  let saved = 0;
  for (const [index, recipe] of catalogue.entries()) {
    const stored = f.store.put('recipe', {
      ...recipeSaveSchema.parse(recipe),
      id: randomUUID(),
      tenantId: 'local',
      profileName: 'Fixture ' + index,
      isDefaultProfile: false,
    });
    f.advance();
    const result = await f.api(
      '/tenants/local/recipes/' + stored.id,
      'PUT',
      f.editorBody(stored, { loadedUpdatedAt: stored.updatedAt }),
    );
    // Every catalogue recipe saves unchanged; a refusal of any kind is a regression.
    assert.equal(result.status, 200, recipe.id + ' ' + JSON.stringify(result.data).slice(0, 200));
    saved++;
    const { updatedAt: _b, ...before } = stored,
      { updatedAt: _c, ...after } = f.store.get('recipe', stored.id);
    assert.deepEqual(after, before, recipe.id);
    assert.equal(key(f.store.get('recipe', stored.id)), key(stored), recipe.id);
  }
  assert.ok(catalogue.length > 0 && saved === catalogue.length, 'saved ' + saved);
});

test('profile reuse reports only unapplied setting names and preserves the original', async (t) => {
  const { api, seed, editorBody } = await fixture(t);
  const post = (body) => api('/tenants/local/recipes', 'POST', body);
  const body = editorBody(seed, { evergreenName: 'ReuseFixture', installArgs: '/quiet' });
  const first = await post(body);
  assert.equal(first.status, 201);
  const same = await post(body);
  assert.equal(same.status, 200);
  assert.equal(same.data.reused, true);
  assert.equal(same.data.unappliedSettings, undefined);
  const other = await post({
    ...body,
    installArgs: '/silent',
    preInstallScript: 'Write-Output "private"',
  });
  assert.equal(other.status, 200);
  assert.equal(other.data.id, first.data.id);
  assert.equal(other.data.installArgs, '/quiet');
  assert.deepEqual(other.data.unappliedSettings, ['installArgs', 'preInstallScript']);
});

for (const [action, path, body] of [
  ['recipe.created', '', null],
  ['recipe.updated', '', null],
  ['profile.renamed', '/profile', { profileName: 'New profile' }],
  ['profile.rings.configured', '/rings', { rings: null }],
  ['update.policy.saved', '/update-policy', { mode: 'check', expectedUpdatedAt: null }],
  ['updates.paused', '/update-policy/pause', { paused: true }],
  ['automation.configured', '/subscription', { enabled: false, autoBuild: false }],
])
  test('profile rollback on failed audit for ' + action, async (t) => {
    const { api, store, seed, editorBody } = await fixture(t);
    if (action === 'updates.paused') {
      const sub = store.put('subscription', {
        id: 'local:' + seed.id,
        tenantId: 'local',
        recipeId: seed.id,
        enabled: true,
        autoBuild: false,
      });
      body.expectedUpdatedAt = sub.updatedAt;
    }
    const snapshot = () =>
      ['recipe', 'release', 'job', 'subscription'].map((kind) => store.all(kind, 'local'));
    const before = snapshot();
    const audit = store.audit.bind(store);
    let attempted = false;
    t.mock.method(store, 'audit', (...args) => {
      if (args[2] === action) {
        attempted = true;
        throw Error('Audit unavailable');
      }
      return audit(...args);
    });
    const create = action === 'recipe.created';
    const response = await api(
      '/tenants/local/recipes' + (create ? '' : '/' + seed.id + path),
      create || action === 'updates.paused' ? 'POST' : 'PUT',
      body ?? editorBody(seed, { evergreenName: 'RollbackFixture' }),
    );
    assert.ok(attempted, JSON.stringify(response.data.error));
    assert.ok(response.status >= 400);
    assert.ok(
      JSON.stringify(snapshot()) === JSON.stringify(before),
      'store changed despite audit failure',
    );
  });

test('MSP overview includes a job with no payload', async (t) => {
  const { api, store } = await fixture(t);
  const job = store.put('job', { tenantId: 'local', kind: 'discover', status: 'queued' });
  const response = await api('/msp');
  assert.equal(response.status, 200);
  assert.equal(response.data.jobs.find((j) => j.id === job.id).application, 'Application');
});

test('unchanged catalogue drafts survive editor defaults and renamed originals', async (t) => {
  const { api, store } = await fixture(t);
  const custom = store.put('customSource', { tenantId: 'local', mode: 'installer' });
  const version = store.put('customSourceVersion', {
    tenantId: 'local',
    sourceId: custom.id,
    status: 'ready',
    primaryPath: 'fixture.msi',
    version: '1.0',
  });
  const post = (body) => api('/tenants/local/recipes', 'POST', body);
  for (const source of ['evergreen', 'winget', 'manual', 'github', 'custom']) {
    const types =
      source === 'github'
        ? ['msi', 'exe']
        : source === 'custom'
          ? ['msi']
          : ['msi', 'exe', 'msix', 'appx', 'zip', 'msp'];
    for (const type of types) {
      const key = source === 'winget' ? 'wingetId' : 'evergreenName';
      const identity =
        source === 'github'
          ? {
              githubRepository: 'example/project',
              githubChannel: 'stable',
              githubTagPattern: 'v*',
              githubAssetPattern: 'App-*.' + type,
              githubInstallerType: type,
            }
          : source === 'manual'
            ? {
                manualUrl: 'https://a.example/app.' + type,
                manualVersion: '1.0',
                manualSha256: 'a'.repeat(64),
                manualType: type,
              }
            : source === 'custom'
              ? { customSourceId: custom.id, customSourceVersionId: version.id }
              : { [key]: 'Fixture.' + type };
      const draft = {
        name: 'Fixture',
        publisher: 'Publisher',
        source,
        ...identity,
        architecture: 'x64',
        filters: { [source === 'winget' ? 'installerType' : 'Type']: type },
        ...(type === 'zip' ? { archiveInstaller: 'setup.msi' } : {}),
        ...(type === 'exe' ? { uninstallMode: 'automatic' } : {}),
        allowedHosts: ['a.example'],
        iconSource: 'installer',
        ...(type === 'msp' ? { iconSource: 'url', iconBase64: PNG } : {}),
        installArgs: '/S',
        installArgsMode: 'override',
        signerPattern: 'CN="P", O="P"',
        requireSignature: true,
      };
      const created = await post(draft);
      assert.equal(created.status, 201, JSON.stringify(created.data.error));
      const editor = {
        ...recipeEditSaveSchema.parse(draft),
        ...(draft[key] ? { [key]: draft[key].toLowerCase() } : {}),
        profileName: 'Default',
        installerArchitecture: null,
        installerPolicy: null,
        profileSettings: null,
        signerIssuer: '',
        downloadPolicy: 'source-verified',
        companyPortal: {},
        requirements: {},
        patch: false,
        installMode: 'automatic',
        uninstallMode: 'automatic',
        manualType: draft.manualType || 'msi',
        installContext: 'system',
      };
      const assertReuse = async (body, fields = undefined) => {
        const result = await post(body);
        assert.equal(result.status, 200, JSON.stringify(result.data.error));
        assert.equal(result.data.id, created.data.id);
        assert.deepEqual(result.data.unappliedSettings, fields);
      };
      await assertReuse(editor);
      assert.equal(
        (
          await api('/tenants/local/recipes/' + created.data.id + '/profile', 'PUT', {
            profileName: 'Renamed',
          })
        ).status,
        200,
      );
      await assertReuse(editor);
      await assertReuse({ ...editor, installArgs: '/new' }, ['installArgs']);
    }
  }
});

test('each recipe setting reports only its own name when changed', () => {
  const draft = {
    name: 'Fixture',
    publisher: 'Vendor',
    architecture: 'x64',
    evergreenName: 'Fixture',
    allowedHosts: ['a.example'],
    signerPattern: 'CN="P", O="P"',
  };
  const shape = recipeSchema.innerType().shape;
  const changes = {
    ...values,
    vendorFeed: {
      url: 'https://feed.example/list',
      releases: '*',
      version: 'version',
      download: 'url',
      installerType: 'msi',
      downloadHosts: ['files.example'],
    },
    source: 'winget',
    name: 'Other',
    publisher: 'Other',
    architecture: 'arm64',
    evergreenName: 'Other',
    filters: { channel: 'Preview' },
    allowedHosts: ['b.example'],
    signerPattern: 'CN="Q", O="Q"',
    signerIssuer: 'Other',
    requireSignature: false,
    installContext: 'user',
    updateResilience: 'off',
    runningApp: { language: 'en' },
    runningAppDefault: 'off',
    customSourceId: randomUUID(),
    customSourceVersionId: randomUUID(),
    installerPolicy: { restartBehavior: 'force' },
    companyPortal: { owner: 'Other' },
    requirements: { minimumProcessors: 2 },
    updaterControl: 'disable',
    updaterPolicyId: 'policy',
    updaterActions: [{ type: 'installArgument', value: '/silent' }],
    profileSettings: { deployMode: 'Interactive' },
    profileName: 'Other',
    suppressDesktopShortcut: true,
    desktopShortcutMSIArgs: 'x',
    desktopShortcutEXEArgs: 'x',
    desktopShortcutTargets: ['C:\\Apps\\fixture.exe'],
    detectionMode: 'custom',
    installerArchitecture: 'arm64',
    downloadPolicy: 'approved-hosts',
    iconUrl: 'https://a.example/icon.png',
    iconSource: 'installer',
    installArgs: '/S',
    uninstallArgs: '/S',
    uninstallFile: 'remove.exe',
    uninstallMode: 'installer',
    installMode: 'custom',
    detectionPath: 'ProgramFiles',
    detectionFile: 'App.exe',
    manualType: 'exe',
    patch: true,
  };
  for (const [key, field] of Object.entries(shape)) {
    const value = field.parse(key.endsWith('Script') ? 'Write-Output 1' : changes[key]);
    assert.notEqual(value, undefined, key);
    const parsed = recipeEditBodySchema.parse({ ...draft, [key]: value });
    assert.deepEqual(unappliedRecipeSettings(draft, parsed, parsed), [key], key);
  }
});

test('editor marks enabled update resilience without changing API omissions or stored data', async (t) => {
  const { api, store, seed, editorBody } = await fixture(t);
  const body = editorBody(seed, { evergreenName: 'ResilienceChoice' });
  delete body.updateResilience;
  const post = async (data) => (await api('/tenants/local/recipes', 'POST', data)).data;
  const created = await post({ ...body, updateResilience: 'off' });
  assert.equal((await post(body)).unappliedSettings, undefined);
  assert.deepEqual((await post({ ...body, recordUpdateFailures: true })).unappliedSettings, [
    'updateResilience',
  ]);
  const fresh = await post({ ...body, recordUpdateFailures: true, profileName: 'Other' });
  assert.ok(fresh.id);
  for (const key of ['recordUpdateFailures', 'updateResilience'])
    assert.equal(Object.hasOwn(store.get('recipe', fresh.id), key), false);
  assert.equal(store.get('recipe', created.id).updateResilience, 'off');
});

test('missing EXE modes differ only when needed by packaging', () => {
  const base = {
    name: 'Fixture',
    publisher: 'Vendor',
    architecture: 'x64',
    evergreenName: 'Fixture',
    allowedHosts: ['a.example'],
    signerPattern: 'CN="P", O="P"',
  };
  for (const [extra, expected] of [
    [{ filters: { Type: 'exe' } }, ['installMode', 'uninstallMode']],
    [{ filters: { Type: 'exe' }, installArgs: '/S' }, ['uninstallMode']],
    [
      { filters: { Type: 'exe' }, uninstallScript: 'remove', detectionRegistryKey: UNINSTALL_KEY },
      ['installMode'],
    ],
    [
      {
        filters: { Type: 'exe' },
        installScript: 'install',
        uninstallScript: 'remove',
        detectionRegistryKey: UNINSTALL_KEY,
      },
      [],
    ],
    [{ filters: { Type: 'msi' } }, []],
    [{ filters: { Type: 'zip' }, archiveInstaller: 'setup.exe' }, ['installMode', 'uninstallMode']],
  ]) {
    const existing = { ...base, ...extra },
      draft = { ...existing, installMode: 'automatic', uninstallMode: 'automatic' };
    assert.deepEqual(unappliedRecipeSettings(existing, draft, draft).sort(), expected);
  }
});
test('legacy field errors and CRLF do not change unrelated sections', () => {
  const old = {
    name: 'Fixture',
    publisher: 'Vendor',
    architecture: 'x64',
    evergreenName: 'Fixture',
    allowedHosts: ['a.example'],
    signerPattern: 'CN="P", O="P"',
    manualVersion: 'bad',
    preInstallScript: 'one\r\ntwo',
    companyPortal: { description: 'one\r\ntwo' },
  };
  const draft = recipeEditBodySchema.parse({
    ...old,
    manualVersion: '1.0',
    preInstallScript: 'one\ntwo',
    companyPortal: { description: 'one\ntwo' },
    requirements: {},
  });
  assert.deepEqual(unappliedRecipeSettings(old, draft, draft), ['manualVersion']);
});
