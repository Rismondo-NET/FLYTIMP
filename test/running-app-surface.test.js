import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { runningAppSchema, runningAppPreview } from '../server/running-app.js';

const risk =
  'Installing while the application is running can make the installer fail and roll back; some installers then remove the existing installation.';
test('optional discovery and cadence validate bounds without changing old serialized policies', () => {
  const old = runningAppSchema.parse({});
  for (const field of ['discoverFromInstallLocation', 'deferIntervalHours', 'silentDays'])
    assert.ok(!Object.hasOwn(old, field));
  assert.equal(
    runningAppSchema.safeParse({ enabled: true, discoverFromInstallLocation: true }).success,
    true,
  );
  for (const patch of [
    { deferIntervalHours: 0 },
    { deferIntervalHours: 169 },
    { silentDays: -1 },
    { silentDays: 101 },
    { silentDays: 1.5 },
  ])
    assert.equal(runningAppSchema.safeParse(patch).success, false);
  const parsed = runningAppSchema.parse({
    enabled: true,
    discoverFromInstallLocation: true,
    deferIntervalHours: 24,
    silentDays: 7,
  });
  assert.equal(parsed.deferIntervalHours, 24);
  const preview = runningAppPreview(
    { ...parsed, update: { behavior: 'prompt', noUserBehavior: 'proceed' } },
    'Silent',
  );
  assert.match(preview.warnings.join(' '), /Silent never prompts/);
  assert.ok(preview.actions[0].warning.includes(risk));
  assert.ok(preview.actions[1].warning.includes(risk));
  assert.ok(
    !runningAppPreview({ ...parsed, update: { behavior: 'prompt' } }, 'Auto')
      .warnings.join(' ')
      .includes('Silent never prompts'),
  );
});

test('preview warns that NonInteractive cannot show configured install and update prompts', () => {
  const policy = { enabled: true, processes: [{ name: 'fixture' }] };
  for (const action of ['install', 'update']) {
    const preview = runningAppPreview(
      { ...policy, [action]: { behavior: 'prompt' } },
      'NonInteractive',
    );
    assert.deepEqual(
      preview.warnings,
      [
        'NonInteractive never prompts. Select Auto install UI mode to allow prompts when a user is available.',
      ],
      `NonInteractive ${action} preview must warn that prompts cannot be shown`,
    );
  }
  assert.deepEqual(runningAppPreview(policy, 'NonInteractive').warnings, []);
  assert.deepEqual(
    runningAppPreview(
      { ...policy, enabled: false, install: { behavior: 'prompt' } },
      'NonInteractive',
    ).warnings,
    [],
  );
  for (const mode of ['Auto', 'Interactive'])
    assert.deepEqual(
      runningAppPreview({ ...policy, install: { behavior: 'prompt' } }, mode).warnings,
      [],
    );
});

test('editor warns that NonInteractive cannot show configured install and update prompts', () => {
  const context = vm.createContext({ esc: (value) => String(value ?? '') });
  vm.runInContext(consoleFormatSource + readFileSync('public/running-app-ui.js', 'utf8'), context);
  for (const action of ['install', 'update']) {
    const html = context.recipeRunningAppFields({
      runningApp: {
        enabled: true,
        processes: [{ name: 'fixture' }],
        [action]: { behavior: 'prompt' },
      },
      profileSettings: { deployMode: 'NonInteractive' },
    });
    assert.ok(
      html.includes(
        '<p class="warning" id="running-app-warnings" role="status">NonInteractive never prompts. Select Auto install UI mode to allow prompts when a user is available.</p>',
      ),
      `NonInteractive ${action} editor must warn that prompts cannot be shown`,
    );
  }
});

test('editor preserves optional absence, round-trips explicit zero and false, and preset chooses daily prompts and Auto', () => {
  const context = vm.createContext({
    esc: (value) =>
      String(value ?? '')
        .replaceAll('<', '&lt;')
        .replaceAll('"', '&quot;'),
  });
  vm.runInContext(consoleFormatSource + readFileSync('public/running-app-ui.js', 'utf8'), context);
  const p = runningAppSchema.parse({ enabled: true, processes: [{ name: 'fixture' }] });
  const fields = {
    runningAppEnabled: { checked: true },
    runningAppProcesses: { value: 'fixture' },
    runningAppLanguage: { value: 'auto' },
    runningAppDiscover: { checked: false, dataset: { present: 'false' } },
    runningAppDeferInterval: { value: '' },
    runningAppSilentDays: { value: '' },
    'profile-deployMode': { value: 'Silent' },
  };
  for (const action of ['install', 'update', 'uninstall'])
    for (const [key, value] of Object.entries(p[action]))
      fields[`runningApp_${action}_${key}`] = { value: String(value), checked: value === true };
  const form = { elements: { namedItem: (name) => fields[name] } };
  const read = () =>
    JSON.parse(JSON.stringify(context.readRecipeRunningAppFields(form).runningApp));
  assert.deepEqual(runningAppSchema.parse(read()), p);
  fields.runningAppDiscover.dataset.present = 'true';
  fields.runningAppSilentDays.value = '0';
  fields.runningAppDeferInterval.value = '24';
  assert.equal(read().discoverFromInstallLocation, false);
  assert.equal(read().silentDays, 0);
  assert.equal(read().deferIntervalHours, 24);
  fields.runningAppDiscover.checked = true;
  context.useRunningAppRetryPreset(form);
  assert.equal(read().deferIntervalHours, 24);
  assert.equal(fields['profile-deployMode'].value, 'Auto');
  const html = context.recipeRunningAppFields({
    runningApp: {
      ...p,
      discoverFromInstallLocation: true,
      update: { behavior: 'prompt', noUserBehavior: 'proceed' },
    },
    profileSettings: { deployMode: 'Silent' },
  });
  assert.ok(html.includes(risk));
  assert.match(html, /Silent never prompts/);
  assert.match(html, /runningAppDiscover/);
});
