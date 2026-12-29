import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';
import {
  runningAppSettings,
  saveRunningAppSettings,
  dismissRunningAppNotice,
  runningAppBuildPayload,
  runningAppBuildPolicySource,
} from '../server/running-app-settings.js';
import { Attention } from '../server/attention.js';
import { runningAppCodeDefaults, runningAppSettingSchema } from '../server/running-app-defaults.js';
import { exportProfile, parsePortable } from '../server/portable-profiles.js';
import { readFileSync } from 'node:fs';
const now = () => Date.parse('2026-10-15T12:00:00Z');
const tenant = { id: 'customer', directoryId: '' };
function fixture(t) {
  const store = new Store(join(tempDir('running-app-settings-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  store.put('tenant', tenant);
  return store;
}
const input = (revision = 0, mode = 'prompt') => ({
  revision,
  expectedDirectoryId: '',
  setting: { ...runningAppCodeDefaults, mode },
});
test('customer setting defaults without writing and notice dismissal is durable without granting closure', (t) => {
  const store = fixture(t);
  assert.equal(runningAppSettings(store, tenant).setting.mode, 'prompt', 'default is safe prompt');
  assert.equal(runningAppSettings(store, tenant).notice, false);
  store.put('build', { id: 'new', tenantId: tenant.id, runningAppPolicySource: 'none' });
  assert.equal(runningAppSettings(store, tenant).notice, false);
  store.put('build', { id: 'earlier', tenantId: tenant.id });
  assert.equal(runningAppSettings(store, tenant).notice, true);
  assert.equal(store.all('runningAppPolicy').length, 0, 'reads never migrate');
  assert.equal(dismissRunningAppNotice(store, tenant, 'admin').notice, false);
  assert.equal(runningAppSettings(store, tenant).setting.mode, 'prompt');
  assert.equal(store.get('runningAppPolicy', tenant.id).setting, undefined);
  const saved = saveRunningAppSettings(store, tenant, input(1, 'wait'), 'admin');
  assert.equal(saved.notice, false, 'saving acknowledges notice');
  assert.throws(
    () => saveRunningAppSettings(store, tenant, input(1), 'admin'),
    /changed/,
    'revision conflict',
  );
});
test('closure requires explicit confirmation on every write and records who and when', (t) => {
  const store = fixture(t);
  assert.throws(
    () => saveRunningAppSettings(store, tenant, input(0, 'prompt-close'), 'admin'),
    /Confirm/,
    'unconfirmed close refused',
  );
  assert.equal(store.all('runningAppPolicy').length, 0);
  const saved = saveRunningAppSettings(
    store,
    tenant,
    { ...input(0, 'prompt-close'), confirmClose: true },
    'admin',
  );
  assert.equal(saved.closeChosenBy, 'admin');
  assert.equal(saved.closeChosenAt, new Date(now()).toISOString());
  assert.equal(saved.setting.mode, 'prompt-close');
  const audit = store.events(tenant.id).find((e) => e.action === 'runningApp.settings.changed');
  assert.equal(audit.detail.before.setting.mode, 'prompt');
  assert.equal(audit.detail.after.setting.mode, 'prompt-close');
  assert.equal(audit.detail.confirmedClose, true);
  assert.throws(
    () => saveRunningAppSettings(store, tenant, input(1, 'prompt-close'), 'admin'),
    /Confirm/,
  );
  assert.throws(
    () =>
      saveRunningAppSettings(
        store,
        tenant,
        { ...input(1), expectedDirectoryId: 'changed' },
        'admin',
      ),
    /directory changed/,
  );
  store.put('tenant', { ...tenant, directoryId: 'new-directory' });
  assert.equal(
    runningAppSettings(store, { id: tenant.id }).setting.mode,
    'prompt',
    'directory changes revoke closure',
  );
});
test('all tunable bounds are strict and customer policy cannot be imported as a portable default', () => {
  for (const [key, low, high] of [
    ['deferTimes', 0, 100],
    ['deferIntervalHours', 1, 168],
    ['timeoutSeconds', 30, 3300],
    ['silentDays', 0, 100],
    ['alertAfterDays', 1, 100],
  ]) {
    for (const value of [low, high])
      assert.equal(
        runningAppSettingSchema.safeParse({ ...runningAppCodeDefaults, [key]: value }).success,
        true,
      );
    for (const value of [low - 1, high + 1, 1.5, '3'])
      assert.equal(
        runningAppSettingSchema.safeParse({ ...runningAppCodeDefaults, [key]: value }).success,
        false,
        key + ' bound',
      );
  }
  const raw = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0];
  const portable = exportProfile({ ...raw, runningAppDefault: 'off' });
  assert.equal(parsePortable(portable).spec.recipe.runningAppDefault, 'off', 'opt-out is portable');
  assert.throws(() => parsePortable({ ...portable, runningAppPolicy: input(0, 'prompt-close') }));
  assert.throws(() =>
    parsePortable({
      ...portable,
      spec: {
        ...portable.spec,
        recipe: { ...portable.spec.recipe, runningAppSetting: input(0, 'prompt-close') },
      },
    }),
  );
});

test('review 6: invalid saved policy reads safely, alerts once, builds safely and repairs in the console', (t) => {
  const store = fixture(t);
  for (const bad of [
    { setting: null },
    { setting: false },
    { setting: [] },
    { setting: {} },
    { setting: { ...runningAppCodeDefaults, mode: 'future-mode' } },
    { setting: { ...runningAppCodeDefaults, deferTimes: 101 } },
    { setting: { ...runningAppCodeDefaults, future: true } },
    { setting: { ...runningAppCodeDefaults, mode: 'prompt-close' } },
    {
      setting: { ...runningAppCodeDefaults, mode: 'prompt-close' },
      closeChosenBy: 'admin',
      closeChosenAt: 'invalid',
    },
    {
      setting: { ...runningAppCodeDefaults, mode: 'prompt-close' },
      closeChosenBy: '',
      closeChosenAt: new Date(now()).toISOString(),
    },
    { setting: runningAppCodeDefaults, revision: 'future' },
  ]) {
    store.put('runningAppPolicy', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: '',
      revision: 4,
      ...bad,
    });
    let view;
    assert.doesNotThrow(() => {
      view = runningAppSettings(store, tenant);
    }, 'invalid setting read recovers without throwing');
    assert.equal(view.setting.mode, 'prompt', 'invalid policy cannot authorize closing');
    assert.match(view.problem, /running-application/i, 'precise recovery problem is visible');
    const attention = new Attention(store, { now })
      .forTenant(tenant.id)
      .filter((i) => i.id === 'running-app-setting');
    assert.equal(attention.length, 1, 'one setting recovery attention item');
    assert.equal(attention[0].action.page, 'settings/package-defaults');
    const resolved = runningAppBuildPayload(store, tenant, {
      recipe: {},
      settings: { deployMode: 'Silent' },
    });
    assert.equal(
      resolved.recipe.runningApp.update.timeoutAction,
      'retry',
      'corrupt policy resolves a non-closing build',
    );
    assert.equal(resolved.settings.deployMode, 'Auto');
    const fixed = saveRunningAppSettings(store, tenant, input(view.revision, 'wait'), 'admin');
    assert.equal(fixed.setting.mode, 'wait', 'administrator can repair invalid policy');
    assert.equal(fixed.problem, null);
    assert.equal(
      new Attention(store, { now })
        .forTenant(tenant.id)
        .filter((i) => i.id === 'running-app-setting').length,
      0,
      'repair clears attention immediately',
    );
  }
});

test('review provenance: retained explicit ancestry remains transferable and bounds fail closed', (t) => {
  const store = fixture(t);
  store.put('job', {
    id: 'origin',
    tenantId: tenant.id,
    payload: { recipe: { runningApp: { enabled: true } } },
  });
  let prior = store.put('build', { id: 'origin', tenantId: tenant.id });
  for (let i = 0; i < 3; i++)
    prior = store.put('build', { id: 'move-' + i, transferredFromBuildId: prior.id });
  assert.equal(
    runningAppBuildPolicySource(store, prior),
    'recipe',
    'retained explicit ancestry proves authority',
  );
  for (let i = 3; i < 66; i++)
    prior = store.put('build', { id: 'move-' + i, transferredFromBuildId: prior.id });
  assert.equal(
    runningAppBuildPolicySource(store, prior),
    'unknown',
    'overlong authority ancestry fails closed',
  );
});
