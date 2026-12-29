import test from 'node:test';
import assert from 'node:assert/strict';
import { effectiveRunningApp } from '../server/running-app-defaults.js';
import { runningAppSchema } from '../server/running-app.js';

const recipe = () => ({ name: 'Fixture', runningApp: runningAppSchema.parse({}) });
const settings = { deployMode: 'Silent' };
test('platform default discovers and prompts without any closure authorization', () => {
  const input = recipe(),
    before = structuredClone(input);
  const result = effectiveRunningApp(input, undefined, settings);
  assert.equal(result.recipe.runningApp.enabled, true, 'default enables discovery');
  assert.equal(result.recipe.runningApp.discoverFromInstallLocation, true);
  assert.equal(result.recipe.runningApp.update.behavior, 'prompt');
  assert.equal(result.recipe.runningApp.install.behavior, 'prompt');
  assert.equal(result.recipe.runningApp.update.noUserBehavior, 'skip');
  assert.equal(result.recipe.runningApp.update.timeoutAction, 'retry', 'default never closes');
  assert.equal(result.recipe.runningApp.update.deferTimes, 3);
  assert.equal(result.recipe.runningApp.deferIntervalHours, 24);
  assert.equal(result.recipe.runningApp.update.timeoutSeconds, 600);
  assert.equal(result.recipe.runningApp.silentDays, 0);
  assert.deepEqual(result.recipe.runningApp.uninstall, input.runningApp.uninstall);
  assert.equal(result.settings.deployMode, 'Auto', 'Silent becomes Auto for prompting');
  assert.deepEqual(input, before, 'recipe is pure');
  assert.deepEqual(settings, { deployMode: 'Silent' }, 'settings are pure');
  const again = effectiveRunningApp(result.recipe, undefined, result.settings);
  assert.deepEqual(again.recipe, result.recipe, 'recipe resolution is idempotent');
  assert.deepEqual(again.settings, result.settings, 'settings resolution is idempotent');
});
test('resolver preserves explicit policy, opt-out, Current user and off', () => {
  for (const [input, setting] of [
    [
      {
        ...recipe(),
        runningApp: runningAppSchema.parse({ enabled: true, processes: [{ name: 'fixture' }] }),
      },
      undefined,
    ],
    [{ ...recipe(), runningAppDefault: 'off' }, undefined],
    [{ ...recipe(), installContext: 'user' }, undefined],
    [recipe(), { mode: 'off' }],
  ]) {
    const result = effectiveRunningApp(input, setting, settings);
    assert.deepEqual(result.recipe, input, 'excluded policy remains unchanged');
    assert.deepEqual(result.settings, settings, 'excluded UI remains unchanged');
    assert.equal(result.applied, false);
  }
});
test('wait never prompts, prompt-close is explicit, tunables map to both actions', () => {
  const wait = effectiveRunningApp(recipe(), { mode: 'wait' }, settings);
  assert.equal(wait.recipe.runningApp.update.behavior, 'skip');
  assert.equal(wait.settings.deployMode, 'Silent');
  const close = effectiveRunningApp(
    recipe(),
    {
      mode: 'prompt-close',
      deferTimes: 5,
      deferIntervalHours: 48,
      timeoutSeconds: 300,
      silentDays: 2,
    },
    settings,
  );
  for (const action of ['install', 'update']) {
    assert.equal(close.recipe.runningApp[action].timeoutAction, 'close');
    assert.equal(close.recipe.runningApp[action].deferTimes, 5);
    assert.equal(close.recipe.runningApp[action].timeoutSeconds, 300);
    assert.equal(close.recipe.runningApp[action].noUserBehavior, 'skip');
  }
  assert.equal(close.recipe.runningApp.deferIntervalHours, 48);
  assert.equal(close.recipe.runningApp.silentDays, 2);
  assert.deepEqual(close.recipe.runningApp.uninstall, recipe().runningApp.uninstall);
});
test('explicit UI modes are preserved and NonInteractive preview warns', () => {
  for (const deployMode of ['NonInteractive', 'Interactive', 'Auto']) {
    const result = effectiveRunningApp(recipe(), undefined, { deployMode });
    assert.equal(result.settings.deployMode, deployMode, 'explicit UI preserved');
    if (deployMode === 'NonInteractive') assert.match(result.warnings.join(' '), /never prompts/);
  }
});

test('unused deferral intervals never alter effective policy', () => {
  for (const mode of ['off', 'wait', 'prompt', 'prompt-close']) {
    const first = effectiveRunningApp(
      recipe(),
      { mode, deferTimes: 0, deferIntervalHours: 12 },
      settings,
    );
    const second = effectiveRunningApp(
      recipe(),
      { mode, deferTimes: 0, deferIntervalHours: 72 },
      settings,
    );
    assert.deepEqual(first, second, mode);
    if (first.applied) assert.equal(first.recipe.runningApp.deferIntervalHours, undefined);
  }
});
