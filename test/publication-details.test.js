import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createApplication } from '../server/index.js';
import {
  assignmentBody,
  directAssignmentSchema,
  ringSchema,
  recipeSchema,
  companyPortalSchema,
} from '../server/domain.js';
import {
  installerPolicySchema,
  restartGraceSchema,
  defaultReturnCodes,
} from '../server/assignment-controls.js';
import { buildKey } from '../server/reuse.js';
import { Catalogue, portalDefaults } from '../server/catalogue.js';
import { profileAppDetails } from '../server/inventory.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';

const day = 86400000,
  anchor = new Date('2026-09-25T08:00:00.000Z');
function fixture(t) {
  const graph = new FakeDeploymentGraph(),
    ctx = createApplication({
      dataDir: tempDir('factory-publication-details-'),
      password: 'Publication details fixture 2026',
      graph,
    });
  t.after(() => ctx.store.close());
  const tenant = ctx.store.put('tenant', {
    ...ctx.store.get('tenant', 'local'),
    directoryId: randomUUID(),
  });
  return {
    ...ctx,
    graph,
    tenant,
    inventory: ctx.worker.inventory,
    deployment: ctx.worker.deployment,
  };
}
const recipe = {
  name: 'Contoso Notes',
  publisher: 'Contoso',
  source: 'evergreen',
  evergreenName: 'ContosoNotes',
  architecture: 'x64',
  allowedHosts: ['download.contoso.example'],
  signerPattern: '*Contoso*',
  iconSource: 'installer',
};
assert.equal(
  recipeSchema.safeParse(recipe).success,
  true,
  'the fixture recipe is valid, so the rejections below test the new fields',
);

test(
  'Intune receives the profile’s Company Portal details, hardware minimums and run time through the real cmdlet contract',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('publication-details-');
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/publication-details-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        scratch,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /PUBLICATION_DETAILS_PASSED/);
  },
);

test('assignments without the new timing settings are written exactly as before', () => {
  const group = randomUUID(),
    policy = directAssignmentSchema.parse({
      target: 'groups',
      groupIds: [group],
      intent: 'required',
      deadlineDays: 2,
    });
  assert.deepEqual(assignmentBody(group, policy, false, anchor).settings, {
    '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
    notifications: 'showAll',
    installTimeSettings: {
      '@odata.type': '#microsoft.graph.mobileAppInstallTimeSettings',
      useLocalTime: false,
      startDateTime: anchor.toISOString(),
      deadlineDateTime: new Date(anchor.getTime() + 2 * day).toISOString(),
    },
  });
  assert.equal(
    assignmentBody(group, { ...policy, deadlineDays: 0 }, false, anchor).settings
      .installTimeSettings,
    undefined,
  );
  assert.equal(
    'availabilityDays' in policy || 'useLocalTime' in policy || 'restartGrace' in policy,
    false,
  );
});

test('availability delays the start, the deadline counts from availability, and the device time zone is kept', () => {
  const group = randomUUID(),
    required = directAssignmentSchema.parse({
      target: 'groups',
      groupIds: [group],
      intent: 'required',
      deadlineDays: 2,
      availabilityDays: 3,
      useLocalTime: true,
    });
  const time = assignmentBody(group, required, false, anchor).settings.installTimeSettings;
  assert.equal(time.startDateTime, new Date(anchor.getTime() + 3 * day).toISOString());
  assert.equal(time.deadlineDateTime, new Date(anchor.getTime() + 5 * day).toISOString());
  assert.equal(time.useLocalTime, true);
  // Retrying from the stored anchor writes the same times.
  assert.deepEqual(
    assignmentBody(group, required, false, new Date(anchor)),
    assignmentBody(group, required, false, anchor),
  );
  const available = assignmentBody(
    group,
    directAssignmentSchema.parse({
      target: 'groups',
      groupIds: [group],
      intent: 'available',
      availabilityDays: 1,
    }),
    false,
    anchor,
  ).settings.installTimeSettings;
  assert.equal(available.startDateTime, new Date(anchor.getTime() + day).toISOString());
  assert.equal('deadlineDateTime' in available, false);
  const asap = assignmentBody(
    group,
    directAssignmentSchema.parse({
      target: 'groups',
      groupIds: [group],
      intent: 'required',
      availabilityDays: 1,
    }),
    false,
    anchor,
  ).settings.installTimeSettings;
  assert.equal(
    'deadlineDateTime' in asap,
    false,
    'a zero deadline installs as soon as the app is available',
  );
  assert.equal(
    ringSchema.safeParse({
      name: 'Pilot',
      delayHours: 0,
      requireApproval: false,
      groupIds: [group],
      intent: 'available',
      deadlineDays: 0,
      availabilityDays: 2,
      useLocalTime: true,
    }).success,
    true,
  );
  assert.equal(
    directAssignmentSchema.safeParse({
      target: 'groups',
      groupIds: [group],
      intent: 'uninstall',
      availabilityDays: 1,
    }).success,
    false,
  );
  assert.equal(
    directAssignmentSchema.safeParse({
      target: 'groups',
      groupIds: [group],
      intent: 'required',
      availabilityDays: 91,
    }).success,
    false,
  );
});

test('restart grace settings are validated, written to included targets only, and retries match the live assignment', async (t) => {
  assert.deepEqual(restartGraceSchema.parse({}), {
    gracePeriodMinutes: 1440,
    countdownMinutes: 15,
    snoozeMinutes: 240,
  });
  for (const bad of [
    { gracePeriodMinutes: 20161 },
    { gracePeriodMinutes: 60, snoozeMinutes: 120 },
    { gracePeriodMinutes: 10, countdownMinutes: 15 },
    { countdownMinutes: 241 },
  ])
    assert.equal(restartGraceSchema.safeParse(bad).success, false, JSON.stringify(bad));
  const group = randomUUID(),
    policy = directAssignmentSchema.parse({
      target: 'groups',
      groupIds: [group],
      excludeGroupIds: [randomUUID()],
      intent: 'required',
      restartGrace: { gracePeriodMinutes: 480, countdownMinutes: 30, snoozeMinutes: null },
    });
  assert.deepEqual(assignmentBody(group, policy, false, anchor).settings.restartSettings, {
    '@odata.type': '#microsoft.graph.win32LobAppRestartSettings',
    gracePeriodInMinutes: 480,
    countdownDisplayBeforeRestartInMinutes: 30,
  });
  assert.equal(
    assignmentBody(policy.excludeGroupIds[0], policy, true, anchor).settings.restartSettings,
    undefined,
  );
  assert.equal(
    directAssignmentSchema.safeParse({
      target: 'groups',
      groupIds: [group],
      intent: 'uninstall',
      restartGrace: {},
    }).success,
    false,
  );
  const c = fixture(t),
    app = c.graph.add(c.tenant.id),
    pub = { tenantId: c.tenant.id, appId: app.id, recipeId: 'fixture', updatesOnly: false },
    at = anchor.toISOString();
  await c.deployment.assign(c.tenant, pub, policy, at);
  const writes = c.graph.writes.length;
  assert.equal(c.graph.writes.at(-1).body.settings.restartSettings.gracePeriodInMinutes, 480);
  await c.deployment.assign(c.tenant, pub, policy, at);
  assert.equal(c.graph.writes.length, writes, 'an identical retry must not write again');
  await assert.rejects(
    () =>
      c.deployment.assign(
        c.tenant,
        pub,
        {
          ...policy,
          restartGrace: { gracePeriodMinutes: 60, countdownMinutes: 15, snoozeMinutes: null },
        },
        at,
      ),
    /different assignment settings/,
  );
});

test('an existing assignment can gain or lose restart grace and use the device time zone', async (t) => {
  const c = fixture(t),
    app = c.graph.add(c.tenant.id),
    group = randomUUID();
  await c.deployment.assign(
    c.tenant,
    { tenantId: c.tenant.id, appId: app.id, recipeId: 'fixture', updatesOnly: false },
    directAssignmentSchema.parse({ target: 'groups', groupIds: [group], intent: 'required' }),
    anchor.toISOString(),
  );
  let detail = await c.inventory.detail(c.tenant, app.id);
  const id = detail.assignments[0].id;
  detail = await c.inventory.editAssignment(
    c.tenant,
    app.id,
    id,
    {
      revision: detail.assignmentRevision,
      restartGrace: { gracePeriodMinutes: 120, countdownMinutes: 10, snoozeMinutes: 60 },
      timing: 'custom',
      startDateTime: '2026-10-01T09:00:00.000Z',
      deadlineDateTime: '2026-10-02T09:00:00.000Z',
      useLocalTime: true,
    },
    'fixture-admin',
  );
  const saved = detail.assignments[0].settings;
  assert.equal(saved.restartSettings.restartNotificationSnoozeDurationInMinutes, 60);
  assert.equal(saved.installTimeSettings.useLocalTime, true);
  detail = await c.inventory.editAssignment(
    c.tenant,
    app.id,
    id,
    { revision: detail.assignmentRevision },
    'fixture-admin',
  );
  assert.equal(
    detail.assignments[0].settings.restartSettings.gracePeriodInMinutes,
    120,
    'omitted settings are kept',
  );
  detail = await c.inventory.editAssignment(
    c.tenant,
    app.id,
    id,
    { revision: detail.assignmentRevision, restartGrace: null },
    'fixture-admin',
  );
  assert.equal(detail.assignments[0].settings.restartSettings, null);
});

test('maximum run time is applied to new publications and the installer settings editor, and only when a profile sets it', async (t) => {
  assert.equal(installerPolicySchema.safeParse({ maxRunTimeMinutes: 0 }).success, false);
  assert.equal(installerPolicySchema.safeParse({ maxRunTimeMinutes: 1441 }).success, false);
  assert.equal(
    'maxRunTimeMinutes' in installerPolicySchema.parse({}),
    false,
    'older policies keep their shape and build key',
  );
  const c = fixture(t),
    app = c.graph.add(c.tenant.id);
  app.installExperience = {
    runAsAccount: 'system',
    deviceRestartBehavior: 'basedOnReturnCode',
    maxRunTimeInMinutes: 60,
  };
  const publication = {
      id: 'fixture-publication',
      tenantId: c.tenant.id,
      appId: app.id,
      recipeId: 'fixture',
      updatesOnly: false,
    },
    policy = installerPolicySchema.parse({ maxRunTimeMinutes: 180 });
  await c.assignmentControls.applyPublication(c.tenant, publication, {
    recipe: { installerPolicy: policy },
  });
  assert.equal(app.installExperience.maxRunTimeInMinutes, 180);
  assert.equal(app.installExperience.runAsAccount, 'system');
  const writes = c.graph.writes.length;
  await c.assignmentControls.applyPublication(c.tenant, publication, {
    recipe: { installerPolicy: policy },
  });
  assert.equal(c.graph.writes.length, writes);
  const before = await c.assignmentControls.detail(c.tenant, app.id);
  assert.equal(before.policy.maxRunTimeMinutes, 180);
  const saved = await c.assignmentControls.save(
    c.tenant,
    app.id,
    {
      revision: before.revision,
      policy: {
        restartBehavior: 'force',
        allowAvailableUninstall: false,
        returnCodes: defaultReturnCodes,
        maxRunTimeMinutes: 45,
      },
    },
    'fixture-admin',
  );
  assert.equal(saved.policy.maxRunTimeMinutes, 45);
  assert.equal(app.installExperience.deviceRestartBehavior, 'force');
  const current = await c.assignmentControls.detail(c.tenant, app.id);
  await c.assignmentControls.save(
    c.tenant,
    app.id,
    {
      revision: current.revision,
      policy: {
        restartBehavior: 'force',
        allowAvailableUninstall: false,
        returnCodes: defaultReturnCodes,
      },
    },
    'fixture-admin',
  );
  assert.equal(
    app.installExperience.maxRunTimeInMinutes,
    45,
    'a request without a run time keeps the current one',
  );
});

test('Company Portal details and hardware minimums never change the package build key', () => {
  const inputs = { runtime: {}, sources: [] },
    release = {
      version: '4.2.0',
      architecture: 'x64',
      type: 'msi',
      uri: 'https://download.contoso.example/notes.msi',
      sha256: 'A'.repeat(64),
    };
  const plain = buildKey('.', { recipe, settings: {}, release }, inputs);
  const detailed = buildKey(
    '.',
    {
      recipe: {
        ...recipe,
        companyPortal: {
          description: 'Take notes',
          informationUrl: 'https://contoso.example',
          featured: true,
        },
        requirements: { minimumMemoryMB: 4096 },
      },
      settings: {},
      release,
    },
    inputs,
  );
  assert.equal(detailed, plain);
  assert.notEqual(
    buildKey(
      '.',
      { recipe: { ...recipe, installerPolicy: { maxRunTimeMinutes: 120 } }, settings: {}, release },
      inputs,
    ),
    plain,
    'the run time belongs to the captured installer policy',
  );
  assert.equal(
    recipeSchema.safeParse({ ...recipe, companyPortal: { informationUrl: 'javascript:alert(1)' } })
      .success,
    false,
  );
  assert.equal(
    recipeSchema.safeParse({
      ...recipe,
      companyPortal: { privacyUrl: 'https://contoso.example/a b' },
    }).success,
    false,
  );
  assert.equal(
    recipeSchema.safeParse({ ...recipe, requirements: { minimumMemoryMB: -1 } }).success,
    false,
  );
  assert.equal(
    'companyPortal' in recipeSchema.parse(recipe),
    false,
    'profiles saved before this release parse unchanged',
  );
});

test('catalogue drafts prefill Company Portal details from WinGet and Evergreen metadata', async () => {
  const winget = portalDefaults(
    {},
    {
      Description: 'A long description.',
      ShortDescription: 'Short.',
      PackageUrl: 'https://contoso.example/notes',
      PublisherUrl: 'https://contoso.example',
      PrivacyUrl: 'https://contoso.example/privacy',
      Author: 'Contoso Ltd',
      Publisher: 'Contoso',
    },
    'winget',
  );
  assert.deepEqual(winget, {
    description: 'A long description.',
    informationUrl: 'https://contoso.example/notes',
    privacyUrl: 'https://contoso.example/privacy',
    developer: 'Contoso Ltd',
    owner: '',
    featured: false,
  });
  const unsafe = portalDefaults(
    {},
    {
      ShortDescription: ' Short. ',
      PackageUrl: 'javascript:alert(1)',
      PublisherUrl: 'https://contoso.example',
      PrivacyUrl: 'https://user:secret@contoso.example/privacy',
      Publisher: 'Contoso',
    },
    'winget',
  );
  assert.equal(unsafe.description, 'Short.');
  assert.equal(unsafe.informationUrl, '', 'an unusable package URL is not replaced by guessing');
  assert.equal(unsafe.privacyUrl, '');
  assert.equal(unsafe.developer, 'Contoso');
  assert.equal(companyPortalSchema.safeParse(unsafe).success, true);
  const evergreen = portalDefaults(
    { source: 'https://www.contoso.example/notes/', displayPublisher: 'Contoso' },
    {},
    'evergreen',
  );
  assert.equal(evergreen.informationUrl, 'https://www.contoso.example/notes/');
  assert.equal(evergreen.developer, 'Contoso');
  assert.equal(evergreen.description, '');
  const now = () => Date.parse('2026-10-12T12:00:00Z');
  const id = 'Devolutions.RemoteDesktopManager';
  const c = new Catalogue(
    resolve('.'),
    seedWinget(tempDir('portal-feed-'), now, id, 'Remote Desktop Manager'),
    undefined,
    { now },
  );
  c.cache.set('winget:' + id, {
    at: now(),
    details: {
      Publisher: 'Devolutions',
      ShortDescription: 'Remote connection manager.',
      PackageUrl: 'https://devolutions.net/remote-desktop-manager/',
    },
    variants: [
      {
        version: '2026.2.18.0',
        architecture: 'x64',
        supported: true,
        type: 'msi',
        uri: 'https://cdn.devolutions.net/rdm.msi',
        metadata: {},
      },
    ],
  });
  const { draft } = await c.variants('winget', id, 'x64');
  assert.equal(draft.companyPortal.description, 'Remote connection manager.');
  assert.equal(
    draft.companyPortal.informationUrl,
    'https://devolutions.net/remote-desktop-manager/',
  );
  assert.equal(recipeSchema.safeParse({ ...draft, signerPattern: '*Devolutions*' }).success, true);
});

test('profile details are written to every live Intune app of the profile, never feature update-only apps, and report per app', async (t) => {
  const c = fixture(t),
    install = c.graph.add(c.tenant.id, undefined, 'Contoso Notes 4.2.0'),
    update = c.graph.add(c.tenant.id, undefined, 'Contoso Notes 4.2.0 (Update)'),
    gone = randomUUID(),
    removed = c.graph.add(c.tenant.id);
  const saved = c.store.put('recipe', {
    ...recipeSchema.parse({
      ...recipe,
      companyPortal: {
        description: 'Take notes.',
        informationUrl: 'https://contoso.example/notes',
        developer: 'Contoso Ltd',
        owner: 'Workplace',
        featured: true,
      },
      requirements: { minimumMemoryMB: 4096 },
    }),
    tenantId: c.tenant.id,
  });
  for (const [id, appId, updatesOnly, extra] of [
    ['pub-install', install.id, false],
    ['pub-update', update.id, true],
    ['pub-gone', gone, false],
    ['pub-deleted', removed.id, false, { deletedAt: new Date().toISOString() }],
  ])
    c.store.put('publication', {
      id,
      tenantId: c.tenant.id,
      recipeId: saved.id,
      appId,
      updatesOnly,
      version: '4.2.0',
      ...extra,
    });
  const first = await c.inventory.applyProfileDetails(c.tenant, saved.id, 'fixture-admin'),
    status = Object.fromEntries(first.results.map((r) => [r.appId, r.status]));
  assert.deepEqual(status, { [install.id]: 'updated', [update.id]: 'updated', [gone]: 'failed' });
  assert.match(first.results.find((r) => r.appId === gone).error, /not found/i);
  assert.equal(install.description, 'Take notes.');
  assert.equal(install.informationUrl, 'https://contoso.example/notes');
  assert.equal(install.privacyInformationUrl, null);
  assert.equal(install.isFeatured, true);
  assert.equal(install.minimumMemoryInMB, 4096);
  assert.equal(install.minimumFreeDiskSpaceInMB, null);
  assert.equal(update.isFeatured, false);
  assert.equal(update.developer, 'Contoso Ltd');
  assert.equal(removed.description, undefined, 'deleted publications are left alone');
  const writes = c.graph.writes.length,
    second = await c.inventory.applyProfileDetails(c.tenant, saved.id, 'fixture-admin');
  assert.equal(c.graph.writes.length, writes);
  assert.equal(second.results.filter((r) => r.status === 'unchanged').length, 2);
  // An empty description keeps the app's current one instead of blanking it.
  c.store.put('recipe', {
    ...c.store.get('recipe', saved.id, c.tenant.id),
    companyPortal: companyPortalSchema.parse({}),
  });
  assert.equal(
    'description' in profileAppDetails(c.store.get('recipe', saved.id, c.tenant.id), false),
    false,
  );
  await c.inventory.applyProfileDetails(c.tenant, saved.id, 'fixture-admin');
  assert.equal(install.description, 'Take notes.');
  assert.equal(install.informationUrl, null);
  assert.equal(install.isFeatured, false);
  assert.ok(c.store.events(c.tenant.id).some((e) => e.action === 'profile.app-details.applied'));
  await assert.rejects(
    () => c.inventory.applyProfileDetails(c.tenant, 'missing', 'fixture-admin'),
    /not found/,
  );
});

test('the app properties editor includes Company Portal fields and keeps fields an older console omits', async (t) => {
  const c = fixture(t),
    app = c.graph.add(c.tenant.id);
  Object.assign(app, {
    description: 'Old',
    installCommandLine: 'install.cmd',
    uninstallCommandLine: 'uninstall.cmd',
    developer: 'Kept developer',
  });
  let detail = await c.inventory.detail(c.tenant, app.id);
  assert.equal(detail.app.developer, 'Kept developer');
  assert.equal(detail.app.isFeatured, false);
  const base = {
    displayName: app.displayName,
    publisher: app.publisher,
    description: 'New',
    installCommandLine: 'install.cmd',
    uninstallCommandLine: 'uninstall.cmd',
  };
  detail = await c.inventory.editMetadata(
    c.tenant,
    app.id,
    { revision: detail.metadataRevision, app: base },
    'fixture-admin',
  );
  assert.equal(app.developer, 'Kept developer');
  assert.equal(app.description, 'New');
  detail = await c.inventory.editMetadata(
    c.tenant,
    app.id,
    {
      revision: detail.metadataRevision,
      app: {
        ...base,
        informationUrl: 'https://contoso.example',
        owner: 'Workplace',
        isFeatured: true,
      },
    },
    'fixture-admin',
  );
  assert.equal(app.informationUrl, 'https://contoso.example');
  assert.equal(app.isFeatured, true);
  assert.equal(detail.app.owner, 'Workplace');
  await assert.rejects(() =>
    c.inventory.editMetadata(
      c.tenant,
      app.id,
      {
        revision: detail.metadataRevision,
        app: { ...base, informationUrl: 'ftp://contoso.example' },
      },
      'fixture-admin',
    ),
  );
  c.store.put('publication', {
    id: 'pub-update',
    tenantId: c.tenant.id,
    recipeId: 'fixture',
    appId: app.id,
    updatesOnly: true,
  });
  await assert.rejects(
    () =>
      c.inventory.editMetadata(
        c.tenant,
        app.id,
        { revision: detail.metadataRevision, app: { ...base, isFeatured: true } },
        'fixture-admin',
      ),
    /cannot be featured/,
  );
});
