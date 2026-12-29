import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Attention } from '../server/attention.js';
import { UpdateHealth } from '../server/update-health.js';
import { DeviceReporting } from '../server/device-reporting.js';
import { liveFixFixture } from './update-health-fixes-safety-fixture.js';
import { NOW, ago, catalogueRecipe } from './update-stalls-fixture.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';
import { tempDir } from './temp.js';

const directory = '11111111-1111-4111-8111-111111111111';
/** An assigned x86 update that x64 devices skip, and a profile that now builds x64. */
function skippedUpdate(t) {
  const f = { store: new Store(join(tempDir('architecture-change-'), 'db'), { now: () => NOW }) };
  t.after(() => f.store.close());
  const tenant = f.store.put('tenant', {
    id: 'customer',
    directoryId: directory,
    connectionStatus: 'connected',
  });
  const recipe = f.store.put('recipe', {
    ...catalogueRecipe,
    id: 'profile',
    tenantId: tenant.id,
    architecture: 'x64',
  });
  const publish = (id, architecture, { intent = 'required', recipeId = recipe.id } = {}) => {
    f.store.put('build', {
      id,
      tenantId: tenant.id,
      recipeId,
      recipe: { ...recipe, id: recipeId, architecture },
      release: { version: '3.0', architecture },
    });
    f.store.put('deploymentTelemetry', {
      id: JSON.stringify([tenant.id, 'app-' + id]),
      appId: 'app-' + id,
      tenantId: tenant.id,
      directoryId: directory,
      startedAt: ago(0),
      collectedAt: ago(0),
      assignments: {
        complete: true,
        rows: [
          { intent, target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' } },
        ],
      },
    });
    return f.store.put('publication', {
      id,
      appId: 'app-' + id,
      buildId: id,
      tenantId: tenant.id,
      directoryId: directory,
      recipeId,
      version: '3.0',
      updatesOnly: true,
      configurationStatus: 'completed',
      createdAt: ago(100),
    });
  };
  const issue = (pub, reachDifference = [['architecture', 'x64', 'x86']]) =>
    f.store.put('updateHealthIssue', {
      id: 'reach-' + pub.id,
      tenantId: tenant.id,
      directoryId: directory,
      recipeId: pub.recipeId,
      publicationId: pub.id,
      appId: pub.appId,
      application: 'Example application',
      version: '3.0',
      class: 'reaches-no-device',
      status: 'open',
      deviceCount: 4,
      reportingDeviceCount: 4,
      sampleDevices: [],
      codes: [],
      firstSeenAt: ago(48),
      lastSeenAt: ago(0),
      evidenceAt: ago(0),
      profileRemedy: 'Review Architecture in the application profile.',
      reachDifference,
      classification: {
        class: 'reaches-no-device',
        title: 'Update reaches no device',
        explanation,
      },
    });
  const old = publish('old', 'x86');
  issue(old);
  const home = () =>
    new Attention(f.store, { now: () => NOW })
      .forTenant(tenant.id)
      .filter((item) => item.id.startsWith('update-health:reach-'));
  const health = () =>
    new UpdateHealth(f.store, {
      deviceReporting: new DeviceReporting(f.store, {}, { now: () => NOW }),
      now: () => NOW,
    }).issues(tenant, true);
  return Object.assign(f, { tenant, recipe, old, publish, issue, home, health });
}
const explanation =
  'Example application 3.0 targets x86. Devices that installed 2.0 used x64. Intune reports this update is not applicable on every reporting device.';
const remaining =
  'The profile now builds x64. This Intune app stays x86, and the x64 package needs its own Intune app. If there is none yet, deploy it to the same groups with the purpose Update existing installations. The x86 app can stay assigned.';

test('an update that reaches no device asks for a profile change only until the profile changed', (t) => {
  const f = skippedUpdate(t);
  f.store.put('recipe', { ...f.recipe, architecture: 'x86' });
  assert.equal(f.home()[0].action.type, 'edit-profile');
  assert.match(f.home()[0].detail, /Review Architecture in the application profile\.$/);
  assert.equal(f.health()[0].profileChanged, undefined);

  f.store.put('recipe', f.recipe);
  const [item] = f.home();
  assert.equal(item.detail, explanation + ' ' + remaining);
  assert.deepEqual(item.action, {
    type: 'application',
    id: 'profile',
    label: 'Open application',
  });
  assert.equal(f.health()[0].profileRemedy, remaining);
  assert.equal(f.health()[0].profileChanged, true);
});

test('the advice is the same whatever other apps exist, and never says that one is deployed', (t) => {
  const f = skippedUpdate(t);
  const same = (message) => {
    assert.equal(f.home()[0]?.detail, explanation + ' ' + remaining, message);
    assert.equal(f.health()[0].profileRemedy, remaining, message);
  };
  f.publish('first', 'x64', { intent: 'uninstall' });
  same('an app that is only uninstalled');
  f.publish('first', 'x64');
  f.publish('second', 'x64');
  same('two assigned x64 apps of the same version');
});

test('the advice is the same for every update policy and never asks to remove assignments', (t) => {
  const f = skippedUpdate(t);
  for (const policy of [
    { assignmentMode: 'inherit', inheritFromPublicationId: 'old' },
    { assignmentMode: 'inherit', inheritanceSources: { install: 'installation', update: 'old' } },
    { assignmentMode: 'inherit', updateCompanion: { sourcePublicationId: 'installation' } },
    { assignmentMode: 'inherit', autoPublish: false, inheritFromPublicationId: 'old' },
    { assignmentMode: 'none' },
  ]) {
    f.store.put('subscription', {
      id: f.tenant.id + ':profile',
      tenantId: f.tenant.id,
      recipeId: 'profile',
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      ...policy,
    });
    assert.equal(f.health()[0].profileRemedy, remaining, JSON.stringify(policy));
    assert.equal(f.home()[0].detail, explanation + ' ' + remaining);
  }
  assert.doesNotMatch(remaining, /remove/i);
});

test('an update that reaches no device for another reason keeps its own advice', (t) => {
  const f = skippedUpdate(t);
  const keeps = (message) => {
    assert.equal(f.home()[0].action.type, 'edit-profile', message);
    assert.equal(
      f.health()[0].profileRemedy,
      'Review Architecture in the application profile.',
      message,
    );
  };
  f.issue(f.old, [['installerType', 'exe', 'msi']]);
  keeps('another cause');
  f.issue(f.old, [
    ['architecture', 'x64', 'x86'],
    ['installerType', 'exe', 'msi'],
  ]);
  keeps('a second cause');
  f.issue(f.old, [['architecture', 'arm64', 'x86']]);
  keeps('the profile builds neither architecture');
  f.store.put('updateHealthIssue', { ...f.issue(f.old), publicationId: undefined });
  keeps('an issue without its publication');
  f.issue(f.old, [['architecture', 'x64', 'neutral']]);
  keeps('the manifest names another architecture than the packaged profile');
  for (const change of [{ deletedAt: ago(1) }, { directoryId: 'previous-directory' }]) {
    f.issue(f.store.put('publication', { ...f.old, ...change }));
    keeps(Object.keys(change)[0]);
  }
  f.store.put('publication', f.old);
  // An x64 profile whose installer turned out to be x86 was never changed.
  f.issue(f.old);
  f.publish('old', 'x64');
  keeps('the installer differs from its profile');
});

test('the advice adds no full read, for one issue or a hundred', (t) => {
  const f = skippedUpdate(t);
  const reads = (read) => {
    const counts = {},
      originals = {};
    for (const method of ['all', 'overviews']) {
      originals[method] = f.store[method];
      f.store[method] = function (kind, ...args) {
        counts[method + ' ' + kind] = (counts[method + ' ' + kind] || 0) + 1;
        return originals[method].call(this, kind, ...args);
      };
    }
    try {
      assert.ok(read().length);
    } finally {
      Object.assign(f.store, originals);
    }
    return counts;
  };
  const measure = () => [reads(f.home), reads(f.health)];
  measure(); // The first pass after opening the store reads more.
  const one = measure();
  f.issue(f.old, [['installerType', 'exe', 'msi']]);
  assert.deepEqual(measure(), one, 'as many as an issue with the recorded advice');
  f.issue(f.old);
  for (let index = 1; index < 100; index++) {
    const recipeId = 'profile-' + index;
    f.store.put('recipe', { ...f.recipe, id: recipeId, evergreenName: recipeId });
    f.issue(f.publish('old-' + index, 'x86', { recipeId }));
  }
  assert.equal(f.home().length, 100);
  assert.ok(f.health().every((issue) => issue.profileChanged));
  assert.deepEqual(measure(), one);
});

test('an automatic repair is refused when the profile builds another architecture', async (t) => {
  const f = await liveFixFixture(t);
  const refusal = () => {
    const { eligible, autoEligible, reason } = f.fixes.eligibility(f.tenant, f.issue);
    return [eligible, autoEligible, reason];
  };
  assert.deepEqual(refusal().slice(0, 2), [true, true], 'control: the same architecture');
  const old = f.store.get('build', f.old.id);
  const architecture = f.recipe.architecture === 'x64' ? 'x86' : 'x64';
  f.store.put('build', { ...old, recipe: { ...old.recipe, architecture } });
  assert.deepEqual(refusal(), [false, false, 'architecture-changed']);
  await f.fixes.tick();
  assert.deepEqual(f.store.all('updateHealthFix', f.tenant.id), []);
});

test('replacing the content of an app names the real reason for a refusal', async (t) => {
  const f = await packageRevisionFixture({ now: () => NOW });
  t.after(() => f.store.close());
  const service = f.service;
  const refusal = (publication) => {
    try {
      service.pair(f.tenant, f.build.id, publication.id);
    } catch (error) {
      assert.equal(error.status, 409);
      return error.message;
    }
  };
  const variant = (recipe, fields = {}) => {
    const build = f.store.put('build', { ...f.old, id: randomUUID(), recipe });
    return f.store.put('publication', {
      ...f.publication,
      id: randomUUID(),
      appId: randomUUID(),
      buildId: build.id,
      ...fields,
    });
  };
  assert.equal(refusal(f.publication), undefined, 'control: the same edition can be refreshed');
  const other = f.recipe.architecture === 'x64' ? 'x86' : 'x64';
  assert.equal(
    refusal(variant({ ...f.recipe, architecture: other })),
    `This Intune app is ${other} and the package is ${f.recipe.architecture}. The ${f.recipe.architecture} package needs its own Intune app, through Deploy to Intune.`,
  );
  assert.equal(
    refusal(variant({ ...f.recipe, architecture: undefined })),
    'The architecture of this Intune app is not recorded. The package needs its own Intune app, through Deploy to Intune.',
  );
  assert.equal(
    refusal(variant({ ...f.recipe, filters: { Channel: 'Another' } })),
    'This Intune app and the package have different source settings. The package needs its own Intune app, through Deploy to Intune.',
  );
  assert.equal(
    refusal(variant({ ...f.recipe, installContext: 'user' })),
    'This Intune app and the package have different installation contexts. The package needs its own Intune app, through Deploy to Intune.',
  );
  assert.equal(
    refusal(variant(f.recipe, { recipeId: 'another-profile' })),
    'This Intune app belongs to another application profile.',
  );
  assert.equal(
    refusal(variant(f.recipe, { deletedAt: ago(1) })),
    'This app was removed from Intune.',
  );
});
