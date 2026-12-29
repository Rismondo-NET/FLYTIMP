import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { runningAppSchema, runningAppPreview, runningAppProfiles } from '../server/running-app.js';
import { createApplication } from '../server/index.js';
import { defaults } from '../server/domain.js';
import { buildKey } from '../server/reuse.js';
import { tempDir } from './temp.js';

test('running app policies preserve default-off behavior and validate process identity and deferral bounds', () => {
  assert.equal(runningAppSchema.parse({}).enabled, false);
  assert.equal(runningAppPreview().message, 'Existing PSADT behavior is unchanged.');
  for (const name of ['*', '../cmd.exe', 'C:\\Windows\\cmd.exe', '$(evil)', 'foo bar'])
    assert.equal(runningAppSchema.safeParse({ processes: [{ name }] }).success, false);
  assert.equal(
    runningAppSchema.parse({ processes: [{ name: 'WINWORD.exe' }] }).processes[0].name,
    'WINWORD',
  );
  assert.equal(
    runningAppSchema.safeParse({ processes: [{ name: 'word' }, { name: 'WORD.exe' }] }).success,
    false,
  );
  assert.equal(runningAppSchema.safeParse({ enabled: true }).success, false);
  assert.equal(runningAppSchema.safeParse({ update: { blockRelaunch: true } }).success, false);
  for (const update of [
    { deferTimes: -1 },
    { timeoutSeconds: 0 },
    { deferDeadline: 'tomorrow' },
    { timeoutAction: 'success' },
  ])
    assert.equal(runningAppSchema.safeParse({ update }).success, false);
  assert.match(runningAppPreview({ update: { behavior: 'close' } }).actions[1].warning, /unsaved/);
});

test('policy preview reports next-evaluation waiting separately from installer concurrency', () => {
  const preview = runningAppPreview({ enabled: true, discoverFromInstallLocation: true });
  assert.equal(preview.retryExitCode, 1602);
  assert.match(preview.message, /return 1602/);
  assert.match(preview.message, /user cancelled/);
  assert.match(preview.message, /next evaluation, about a day later/);
  assert.match(preview.message, /1618.*concurrent installation/);
});

windowsTest(
  'installed PSADT policy generation and endpoint decisions execute in isolated PowerShell fixtures',
  () => {
    const output = tempDir('factory-running-app-');
    writeFileSync(
      join(output, 'recipe.json'),
      JSON.stringify({
        name: 'Fixture',
        architecture: 'x64',
        preInstallScript: "Write-Output 'pre'",
        postInstallScript: "Write-Output 'post'",
        runningApp: runningAppSchema.parse({
          enabled: true,
          processes: [{ name: 'fixture', description: 'Fixture application' }],
          update: {
            behavior: 'prompt',
            message: "Company support says: save your work. ' Quotes stay text.",
          },
          uninstall: { behavior: 'close' },
        }),
      }),
    );
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
    env.PSModulePath = join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'Modules',
    );
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/running-app-fixture.ps1'),
        '-Root',
        resolve('.'),
        '-Output',
        output,
      ],
      { env, windowsHide: true, encoding: 'utf8', timeout: 45000 },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const evidence = JSON.parse(result.stdout.trim());
    assert.equal(evidence.valid, true);
    assert.equal(evidence.scenarios, 15);
  },
);

test('running app UI escapes process descriptions and messages and round-trips structured action policies', () => {
  const context = vm.createContext({
    esc: (value) =>
      String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;'),
  });
  vm.runInContext(
    consoleFormatSource + readFileSync(resolve('public/running-app-ui.js'), 'utf8'),
    context,
  );
  const p = runningAppSchema.parse({
    enabled: true,
    processes: [{ name: 'word', description: '<img src=x onerror=evil()>' }],
    update: { behavior: 'prompt', message: '</textarea><script>evil()</script>' },
  });
  const html = context.recipeRunningAppFields({ runningApp: p });
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;img/);
  assert.match(html, /return 1602/);
  assert.match(html, /user cancelled/);
  assert.match(html, /1618.*concurrent installation/);
  const fields = {
    runningAppEnabled: { checked: true },
    runningAppProcesses: { value: 'word.exe | Word\nexcel' },
    runningAppLanguage: { value: 'de' },
  };
  for (const a of ['install', 'update', 'uninstall'])
    for (const [k, v] of Object.entries(p[a]))
      fields[`runningApp_${a}_${k}`] = { value: String(v), checked: v === true };
  const result = context.readRecipeRunningAppFields({
    elements: { namedItem: (name) => fields[name] },
  });
  const parsed = runningAppSchema.parse(JSON.parse(JSON.stringify(result.runningApp)));
  assert.equal(parsed.language, 'de');
  assert.equal(parsed.update.behavior, 'prompt');
  assert.equal(parsed.processes.length, 2);
});

test('recipe API persists scoped running-app policy, blocks viewers and fingerprints policy changes', async () => {
  const password = 'Running app API fixture 2026',
    ctx = createApplication({
      dataDir: tempDir('factory-running-api-'),
      now: () => Date.parse('2026-10-15T12:00:00Z'),
      password,
      runner: async () => ({ valid: true, checked: [] }),
    });
  const server = ctx.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(base + path, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, data: await res.json(), headers: res.headers };
  };
  const login = async (username, pw) => {
    const r = await api('/login', 'POST', { username, password: pw });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  try {
    assert.equal((await api('/running-app-profiles')).status, 401);
    await login('admin', password);
    const recipe = ctx.store.all('recipe', 'local')[0],
      policy = runningAppSchema.parse({
        enabled: true,
        processes: [{ name: 'word.exe' }],
        language: 'de',
        update: { behavior: 'prompt', timeoutAction: 'retry' },
      });
    const profiles = await api('/running-app-profiles');
    assert.equal(profiles.status, 200);
    assert.deepEqual(profiles.data, runningAppProfiles);
    const payload = {
      recipe,
      settings: defaults,
      release: {
        version: '1.0',
        architecture: 'x64',
        type: 'msi',
        uri: 'https://example.com/fixture.msi',
      },
    };
    assert.notEqual(
      buildKey(resolve('.'), payload),
      buildKey(resolve('.'), { ...payload, recipe: { ...recipe, runningApp: policy } }),
    );
    const saved = await api('/tenants/local/recipes/' + recipe.id, 'PUT', {
      ...recipe,
      runningApp: policy,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.deepEqual(ctx.store.get('recipe', recipe.id, 'local').runningApp, policy);
    const state = await api('/tenants/local/state');
    assert.deepEqual(state.data.recipe.find((x) => x.id === recipe.id).runningApp, policy);
    assert.equal(
      (
        await api('/tenants/local/recipes/' + recipe.id, 'PUT', {
          ...recipe,
          runningApp: { ...policy, processes: [{ name: '*' }] },
        })
      ).status,
      400,
    );
    ctx.store.put('tenant', {
      id: 'other-running-app-tenant',
      name: 'Other fixture',
      settings: defaults,
    });
    assert.equal(
      (
        await api('/tenants/other-running-app-tenant/recipes/' + recipe.id, 'PUT', {
          ...recipe,
          runningApp: policy,
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await api('/users', 'POST', {
          username: 'running-viewer',
          name: 'Running viewer',
          password: 'Running viewer fixture 2026',
          role: 'viewer',
          tenantIds: ['local'],
        })
      ).status,
      200,
    );
    await login('running-viewer', 'Running viewer fixture 2026');
    assert.equal(
      (await api('/tenants/local/recipes/' + recipe.id, 'PUT', { ...recipe, runningApp: policy }))
        .status,
      403,
    );
    assert.equal((await api('/tenants/other-running-app-tenant/state')).status, 404);
  } finally {
    await new Promise((r) => server.close(r));
    ctx.store.close();
  }
});
