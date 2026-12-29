import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { recipeSchema, defaults } from '../server/domain.js';
import { buildKey } from '../server/reuse.js';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

test('desktop suppression defaults off, validates exact targets and invalidates package reuse', () => {
  const recipe = recipeSchema.parse(JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[1]);
  assert.equal(recipe.suppressDesktopShortcut, false);
  for (const target of [
    'C:\\Apps\\*\\app.exe',
    'C:\\Apps\\..\\app.exe',
    '\\\\server\\share\\app.exe',
    'C:\\Apps\\app.exe:stream',
  ])
    assert.equal(
      recipeSchema.safeParse({ ...recipe, desktopShortcutTargets: [target] }).success,
      false,
      target,
    );
  assert.equal(
    recipeSchema.parse({ ...recipe, desktopShortcutTargets: ['%ProgramFiles%\\App\\app.exe'] })
      .desktopShortcutTargets.length,
    1,
  );
  const payload = {
    recipe,
    settings: defaults,
    release: {
      version: '1.0',
      architecture: 'x64',
      type: 'msi',
      uri: 'https://example.com/app.msi',
    },
  };
  const old = buildKey(resolve('.'), payload);
  assert.notEqual(
    buildKey(resolve('.'), { ...payload, recipe: { ...recipe, suppressDesktopShortcut: true } }),
    old,
  );
  const root = tempDir('shortcut-profile-reuse-');
  mkdirSync(join(root, 'catalog'));
  writeFileSync(join(root, 'catalog', 'desktop-shortcuts.json'), '[]');
  const before = buildKey(root, payload);
  writeFileSync(join(root, 'catalog', 'desktop-shortcuts.json'), '[{"changed":true}]');
  assert.notEqual(buildKey(root, payload), before);
});

test('recipe API persists the optional policy and catalogue profiles require authentication', async () => {
  const { app, store } = createApplication({
      dataDir: tempDir('shortcut-api-'),
      password: 'Shortcut test password 2026',
    }),
    server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = 'http://127.0.0.1:' + server.address().port;
  try {
    assert.equal((await fetch(base + '/api/desktop-shortcut-profiles')).status, 401);
    const login = await fetch(base + '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'Shortcut test password 2026' }),
      }),
      session = await login.json();
    const headers = {
      'Content-Type': 'application/json',
      cookie: login.headers.get('set-cookie').split(';')[0],
      'x-csrf-token': session.csrf,
    };
    const profiles = await (
      await fetch(base + '/api/desktop-shortcut-profiles', { headers })
    ).json();
    assert.ok(profiles.some((p) => p.ids.includes('evergreen:MozillaFirefox')));
    assert.equal(
      profiles.find((p) => p.ids.includes('evergreen:NextcloudDesktop'))?.msi.key,
      'NO_DESKTOP_SHORTCUT',
    );
    const recipe = store.all('recipe', 'local')[0],
      value = {
        ...recipe,
        suppressDesktopShortcut: true,
        desktopShortcutMSIArgs: 'NODESKTOP=1',
        desktopShortcutTargets: ['C:\\Apps\\app.exe'],
      };
    const saved = await fetch(base + '/api/tenants/local/recipes/' + recipe.id, {
      method: 'PUT',
      headers,
      body: JSON.stringify(value),
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).suppressDesktopShortcut, true);
    assert.equal(store.get('recipe', recipe.id).desktopShortcutMSIArgs, 'NODESKTOP=1');
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});

test(
  'PowerShell merges vendor switches and removes only matching created/changed desktop links',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('shortcut-fixture-');
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/desktop-shortcuts-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        scratch,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
    assert.match(result.stdout, /DESKTOP_SHORTCUT_CHECKS_PASSED/);
  },
);
