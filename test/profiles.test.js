import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { createApplication } from '../server/index.js';
import { recipeSchema, defaults } from '../server/domain.js';
import {
  migrateProfiles,
  effectiveSettings,
  profileWarnings,
  targetsOverlap,
} from '../server/profiles.js';
import { buildKey, fileHash, recipeIdentity } from '../server/reuse.js';
import { FakeDeploymentGraph, fixturePublicationScripts } from './fake-deployment-graph.js';

import { profileFixture } from './profile-fixture.js';
import { tempDir } from './temp.js';

test('profile migration retains IDs and every dependent record, preserves legacy duplicates, and is repeatable across restart', () => {
  const file = join(tempDir('factory-profile-migration-'), 'db.sqlite');
  let store = new Store(file);
  const legacy = {
    id: 'old-id',
    tenantId: 'a',
    name: 'Chrome',
    source: 'evergreen',
    evergreenName: 'GoogleChrome',
    architecture: 'x64',
    filters: { Channel: 'Stable' },
    updatedAt: '2020-01-01',
  };
  const raw = (kind, value) =>
    store.db
      .prepare('INSERT INTO records(kind,id,tenant,body) VALUES(?,?,?,?)')
      .run(kind, value.id, value.tenantId, JSON.stringify(value));
  raw('recipe', legacy);
  raw('recipe', { ...legacy, id: 'legacy-duplicate' });
  raw('recipe', { ...legacy, id: 'other-customer', tenantId: 'b' });
  const kinds = [
    'build',
    'publication',
    'subscription',
    'deploymentLink',
    'enrollment',
    'rollout',
    'job',
  ];
  for (const kind of kinds)
    raw(kind, { id: kind, tenantId: 'a', recipeId: legacy.id, sentinel: { keep: true } });
  const before = Object.fromEntries(kinds.map((k) => [k, store.all(k)]));
  migrateProfiles(store);
  assert.equal(store.get('recipe', legacy.id).profileName, 'Default');
  assert.equal(store.get('recipe', legacy.id).updatedAt, legacy.updatedAt);
  assert.equal(store.get('recipe', 'legacy-duplicate').isDefaultProfile, false);
  const migrated = store.all('recipe');
  migrateProfiles(store);
  assert.deepEqual(store.all('recipe'), migrated);
  store.close();
  store = new Store(file);
  migrateProfiles(store);
  assert.deepEqual(store.all('recipe'), migrated);
  for (const kind of kinds) assert.deepEqual(store.all(kind), before[kind]);
  store.close();
});

test('two profiles edit independently, reuse only matching artifacts, publish independently, serialize per profile and survive restart', async () => {
  const now = () => Date.parse('2026-10-15T12:00:00Z');
  const f = await profileFixture(undefined, undefined, undefined, now),
    { store, api, worker } = f;
  const run = worker.runner;
  worker.runner = async (root, action, input) => {
    const result = await run(root, action, input);
    if (action === 'Build')
      Object.assign(result, {
        installerFacts: { type: input.release.type, modules: ['powershell/Detection.ps1'] },
        installerSha256: input.release.sha256,
        installerBytes: 512,
      });
    return result;
  };
  let standard, restricted;
  try {
    const tenant = store.put('tenant', {
      id: 'customer',
      name: 'Fixture',
      directoryId: randomUUID(),
      settings: defaults,
    });
    const seed = store.all('recipe', 'local')[0];
    standard = (await api('/tenants/customer/recipes', 'POST', seed)).data;
    assert.equal(
      (
        await api(`/tenants/customer/recipes/${standard.id}/profile`, 'PUT', {
          profileName: 'Chrome Standard',
        })
      ).status,
      200,
    );
    restricted = (
      await api(`/tenants/customer/recipes/${standard.id}/clone`, 'POST', {
        profileName: 'Chrome Restricted',
      })
    ).data;
    assert.notEqual(standard.id, restricted.id);
    assert.equal(standard.applicationId, restricted.applicationId);
    assert.equal(store.all('subscription', 'customer').length, 0);
    assert.equal(
      (
        await api(`/tenants/customer/recipes/${standard.id}/clone`, 'POST', {
          profileName: '  chrome RESTRICTED  ',
        })
      ).status,
      409,
    );
    assert.equal(
      (await api('/tenants/customer/recipes', 'POST', { ...seed, profileName: 'Default' })).data.id,
      standard.id,
    );
    assert.equal(
      (await api('/tenants/customer/recipes', 'POST', { ...restricted, name: 'Do not overwrite' }))
        .data.id,
      restricted.id,
    );
    assert.equal(
      (
        await api(`/tenants/customer/recipes/${restricted.id}/profile`, 'PUT', {
          profileName: 'chrome standard',
        })
      ).status,
      409,
    );
    for (const r of [standard, restricted]) {
      const request = await api(`/tenants/customer/recipes/${r.id}/build`, 'POST', {});
      await worker.run(store.get('job', request.data.id));
      const build = store
        .all('job', 'customer')
        .find((j) => j.kind === 'build' && j.payload.recipeId === r.id);
      await worker.run(build);
    }
    assert.equal(f.counts().buildCalls, 1);
    const firstBuild = store.all('build', 'customer').find((b) => b.recipeId === standard.id),
      clonedBuild = store.all('build', 'customer').find((b) => b.recipeId === restricted.id);
    assert.equal(firstBuild.packagePath, clonedBuild.packagePath);
    assert.notEqual(firstBuild.id, clonedBuild.id);
    const changed = await api(`/tenants/customer/recipes/${restricted.id}`, 'PUT', {
      ...restricted,
      postInstallScript: "Write-Output 'Restricted'",
      profileSettings: { logPath: 'C:\\Restricted\\Logs', deployMode: 'NonInteractive' },
    });
    assert.equal(changed.status, 200);
    assert.equal(store.get('recipe', standard.id).postInstallScript, '');
    assert.equal(effectiveSettings(tenant, changed.data).logPath, 'C:\\Restricted\\Logs');
    const request = await api(`/tenants/customer/recipes/${restricted.id}/build`, 'POST', {});
    await worker.run(store.get('job', request.data.id));
    assert.equal(f.counts().buildCalls, 2);
    assert.notEqual(
      buildKey(resolve('.'), {
        recipe: changed.data,
        release: firstBuild.release,
        settings: effectiveSettings(tenant, changed.data),
        installerFacts: firstBuild.installerFacts,
        installerSha256: firstBuild.installerSha256,
        installerBytes: firstBuild.installerBytes,
      }),
      firstBuild.buildKey,
    );
    // Identical bytes still require distinct remote app objects for distinct profiles.
    for (const build of [firstBuild, clonedBuild]) {
      const publish = await api(`/tenants/customer/builds/${build.id}/publish`, 'POST', {
        updatesOnly: true,
      });
      assert.equal(publish.status, 202);
      await worker.run(store.get('job', publish.data.id));
      assert.equal(store.get('job', publish.data.id).status, 'succeeded');
    }
    assert.equal(f.counts().publishCalls, 2);
    const pubs = store.all('publication', 'customer');
    assert.equal(new Set(pubs.map((p) => p.appId)).size, 2);
    assert.deepEqual([...f.graph.appsByTenant.values()].map((a) => a.displayName).sort(), [
      'Chrome Restricted 1.0 [x64] (Update)',
      'Chrome Standard 1.0 [x64] (Update)',
    ]);
    const repeat = await api(`/tenants/customer/builds/${firstBuild.id}/publish`, 'POST', {
      updatesOnly: true,
    });
    assert.equal(repeat.data.reused, true);
    assert.equal(repeat.data.recipeId, standard.id);
    const group = randomUUID(),
      rings = [
        {
          name: 'Pilot',
          target: 'groups',
          groupIds: [group],
          excludeGroupIds: [],
          intent: 'required',
          delayHours: 0,
          requireApproval: true,
          deadlineDays: 0,
        },
      ];
    const one = await api(`/tenants/customer/publications/${pubs[0].id}/rollouts`, 'POST', {
        rings,
      }),
      two = await api(`/tenants/customer/publications/${pubs[1].id}/rollouts`, 'POST', { rings });
    assert.equal(one.status, 201);
    assert.equal(two.status, 201);
    assert.ok(two.data.warnings.some((w) => w.profileId === pubs[0].recipeId));
    assert.equal(
      (await api(`/tenants/customer/publications/${pubs[0].id}/rollouts`, 'POST', { rings }))
        .status,
      400,
    );
    for (const p of [standard, restricted])
      assert.equal(
        (
          await api(`/tenants/customer/recipes/${p.id}/subscription`, 'PUT', {
            enabled: true,
            autoBuild: true,
            autoPublish: p.id === standard.id,
            assignmentMode: 'none',
          })
        ).status,
        200,
      );
    assert.equal(
      store.all('subscription', 'customer').find((s) => s.recipeId === restricted.id).autoPublish,
      false,
    );
    for (const r of store.all('rollout', 'customer'))
      store.put('rollout', {
        ...r,
        rings: r.rings.map((x) => ({ ...x, approvedAt: new Date(now()).toISOString() })),
      });
    await worker.rings();
    assert.equal(f.graph.assignments.size, 2);
    const warnings = await profileWarnings(store, tenant, restricted.id, [], f.graph);
    assert.ok(warnings.length);
  } finally {
    await f.close();
  }
  const again = await profileFixture(f.dataDir, undefined, undefined, now);
  try {
    const state = (await again.api('/tenants/customer/state')).data;
    assert.equal(state.recipe.length, 2);
    assert.equal(
      state.recipe.find((r) => r.id === restricted.id).postInstallScript,
      "Write-Output 'Restricted'",
    );
    assert.equal(state.recipe.find((r) => r.id === standard.id).profileName, 'Chrome Standard');
    assert.equal(state.publication.length, 2);
    assert.equal(state.rollout.length, 2);
  } finally {
    await again.close();
  }
});

test('profile APIs enforce customer, role, signing and worker profile boundaries', async () => {
  const f = await profileFixture(),
    { api, store, worker } = f;
  try {
    const recipe = store.all('recipe', 'local')[0],
      foreign = store.put('recipe', { ...recipe, id: randomUUID(), tenantId: 'foreign' }),
      copy = (
        await api(`/tenants/local/recipes/${recipe.id}/clone`, 'POST', {
          profileName: 'Restricted',
        })
      ).data;
    for (const [suffix, method, body] of [
      ['clone', 'POST', { profileName: 'Illegal' }],
      ['profile', 'PUT', { profileName: 'Illegal' }],
      ['targeting-preview', 'POST', { targets: [] }],
    ])
      assert.equal(
        (await api(`/tenants/local/recipes/${foreign.id}/${suffix}`, method, body)).status,
        404,
      );
    assert.equal(
      (
        await api(`/tenants/local/recipes/${copy.id}`, 'PUT', {
          ...copy,
          profileSettings: { codeSigning: { enabled: false } },
        })
      ).status,
      400,
    );
    assert.equal(
      (await api(`/tenants/local/recipes/${copy.id}`, 'PUT', { ...copy, profileName: 'bad\nname' }))
        .status,
      400,
    );
    const build = store.put('build', {
      tenantId: 'local',
      recipeId: recipe.id,
      recipe,
      release: { version: '1.0' },
    });
    const job = worker.enqueue(
      'publish',
      'local',
      {
        recipeId: copy.id,
        buildId: build.id,
        updatesOnly: false,
        publicationKey: randomUUID(),
      },
      'operator',
    );
    await worker.run(job);
    assert.match(store.get('job', job.id).error, /deployment profile/);
    assert.equal(f.counts().publishCalls, 0);
    const remote = f.graph.add('local');
    await worker.inventory.link(
      { id: 'local' },
      remote.id,
      { recipeId: recipe.id, updatesOnly: false },
      'admin',
    );
    await assert.rejects(
      () =>
        worker.inventory.link(
          { id: 'local' },
          remote.id,
          { recipeId: copy.id, updatesOnly: false },
          'admin',
        ),
      /already linked/,
    );
    await api('/users', 'POST', {
      username: 'profile-viewer',
      name: 'Viewer',
      role: 'viewer',
      tenantIds: ['local'],
      password: 'Profile viewer fixture 2026',
    });
    await f.login('profile-viewer', 'Profile viewer fixture 2026');
    for (const [suffix, method] of [
      ['clone', 'POST'],
      ['profile', 'PUT'],
      ['', 'PUT'],
    ])
      assert.equal(
        (
          await api(`/tenants/local/recipes/${recipe.id}${suffix ? '/' + suffix : ''}`, method, {
            profileName: 'Blocked',
          })
        ).status,
        403,
      );
    await f.login();
    await api('/users', 'POST', {
      username: 'profile-operator',
      name: 'Operator',
      role: 'operator',
      tenantIds: ['local'],
      password: 'Profile operator fixture 2026',
    });
    await f.login('profile-operator', 'Profile operator fixture 2026');
    assert.equal((await api('/tenants/foreign/state')).status, 404);
    const renamed = await api(`/tenants/local/recipes/${copy.id}/profile`, 'PUT', {
      profileName: 'Operator profile',
    });
    assert.equal(renamed.status, 200);
    assert.equal(
      store.events('local').find((e) => e.action === 'profile.renamed').actor,
      'profile-operator',
    );
  } finally {
    await f.close();
  }
});

test('overlap signals handle broad targets and exclusions conservatively without reading other customers', async () => {
  const group = randomUUID();
  assert.equal(
    targetsOverlap({ target: 'allDevices' }, { target: 'groups', groupIds: [group] }),
    true,
  );
  assert.equal(
    targetsOverlap(
      { target: 'groups', groupIds: [group], excludeGroupIds: [group] },
      { target: 'groups', groupIds: [group] },
    ),
    false,
  );
  const f = await profileFixture();
  try {
    const r = f.store.all('recipe', 'local')[0];
    f.store.put('recipe', { ...r, id: 'foreign-copy', tenantId: 'foreign' });
    f.store.put('rollout', {
      tenantId: 'foreign',
      recipeId: 'foreign-copy',
      status: 'active',
      rings: [{ target: 'allDevices' }],
    });
    assert.deepEqual(
      await profileWarnings(f.store, { id: 'local' }, r.id, [{ target: 'allDevices' }], f.graph),
      [],
    );
  } finally {
    await f.close();
  }
});

test('MSP re-enrollment updates the original profile and preserves the cloned configuration and automation', async () => {
  const f = await profileFixture(),
    { api, store } = f;
  try {
    const set = store.get('appSet', 'workstation-essentials'),
      input = {
        appSetId: set.id,
        tenantIds: ['local'],
        stage: 'configure',
        overwrite: true,
        overrideReason: 'Reapply shared baseline',
        automation: 'manual',
        operationKey: randomUUID(),
      };
    const commit = async () => {
      const plan = (await api('/campaigns/preview', 'POST', input)).data;
      return api('/campaigns', 'POST', {
        planId: plan.planId,
        revision: plan.revision,
        operationKey: randomUUID(),
        targetIds: plan.targets.filter((t) => !t.skip && !t.errors.length).map((t) => t.id),
      });
    };
    let result = await commit();
    assert.equal(result.status, 201);
    const target = result.data.targets[0],
      old = store.get('recipe', target.recipeId);
    await api(`/tenants/local/recipes/${old.id}/profile`, 'PUT', {
      profileName: 'Chrome Standard',
    });
    const copy = (
      await api(`/tenants/local/recipes/${old.id}/clone`, 'POST', {
        profileName: 'Chrome Restricted',
      })
    ).data;
    await api(`/tenants/local/recipes/${copy.id}`, 'PUT', {
      ...copy,
      postInstallScript: 'Write-Output restricted',
    });
    await api(`/tenants/local/recipes/${copy.id}/subscription`, 'PUT', {
      enabled: true,
      autoBuild: true,
      autoPublish: false,
    });
    const before = store.get('recipe', copy.id),
      sub = store.all('subscription', 'local').find((s) => s.recipeId === copy.id);
    result = await commit();
    assert.equal(result.status, 201);
    assert.equal(result.data.targets[0].recipeId, old.id);
    assert.equal(store.get('recipe', old.id).profileName, 'Chrome Standard');
    assert.deepEqual(store.get('recipe', copy.id), before);
    assert.deepEqual(store.get('subscription', sub.id), sub);
  } finally {
    await f.close();
  }
});

test('profile automation rings persist independently and the scheduler uses their separate groups', async () => {
  const f = await profileFixture(),
    { api, store, worker } = f;
  try {
    store.put('tenant', {
      id: 'rings-lab',
      name: 'Rings lab',
      directoryId: randomUUID(),
      settings: defaults,
    });
    const seed = store.all('recipe', 'local')[0],
      a = (await api('/tenants/rings-lab/recipes', 'POST', seed)).data,
      b = (
        await api(`/tenants/rings-lab/recipes/${a.id}/clone`, 'POST', { profileName: 'Restricted' })
      ).data;
    for (const r of [a, b]) {
      const rings = [
        {
          name: 'Own pilot',
          target: 'groups',
          groupIds: [randomUUID()],
          excludeGroupIds: [],
          intent: 'required',
          delayHours: 0,
          requireApproval: true,
          deadlineDays: 0,
        },
      ];
      assert.equal(
        (await api(`/tenants/rings-lab/recipes/${r.id}/rings`, 'PUT', { rings })).status,
        200,
      );
      assert.equal(
        (
          await api(`/tenants/rings-lab/recipes/${r.id}/subscription`, 'PUT', {
            enabled: true,
            autoBuild: true,
            autoPublish: true,
            assignmentMode: 'rings',
          })
        ).status,
        200,
      );
      store.put('publication', {
        tenantId: 'rings-lab',
        recipeId: r.id,
        automatic: true,
        assignmentMode: 'rings',
        appId: randomUUID(),
      });
    }
    worker.schedule();
    const rollouts = store.all('rollout', 'rings-lab');
    assert.equal(rollouts.length, 2);
    assert.notEqual(rollouts[0].rings[0].groupIds[0], rollouts[1].rings[0].groupIds[0]);
    assert.equal(rollouts[0].rings[0].requireApproval, true);
    assert.equal(
      (await api(`/tenants/rings-lab/recipes/${a.id}/rings`, 'PUT', { rings: null })).status,
      400,
    ); // No valid customer fallback.
  } finally {
    await f.close();
  }
});

test('source identity uses the selected provider and preserves case-sensitive manual URLs', () => {
  const r = {
    source: 'evergreen',
    evergreenName: 'GoogleChrome',
    architecture: 'x64',
    filters: { Channel: 'Stable' },
  };
  assert.equal(recipeIdentity(r), recipeIdentity({ ...r, wingetId: 'Stale.OtherSource' }));
  assert.notEqual(recipeIdentity(r), recipeIdentity({ ...r, filters: { Channel: 'Beta' } }));
  assert.notEqual(
    recipeIdentity({ ...r, source: 'manual', manualUrl: 'https://example.test/App.msi' }),
    recipeIdentity({ ...r, source: 'manual', manualUrl: 'https://example.test/app.msi' }),
  );
});

test('concurrent rollouts serialize after async group validation and uncertain uploads retain profile recovery identity', async () => {
  const f = await profileFixture(),
    { store, api, worker, graph } = f;
  try {
    store.put('tenant', {
      ...store.get('tenant', 'local'),
      directoryId: randomUUID(),
    });
    const r = store.all('recipe', 'local')[0],
      remote = graph.add('local');
    remote.committedContentVersion = '1';
    const pub = store.put('publication', {
      tenantId: 'local',
      recipeId: r.id,
      appId: remote.id,
      updatesOnly: false,
    });
    let entered = 0,
      release;
    const gate = new Promise((r) => (release = r));
    graph.validateGroups = async () => {
      if (++entered === 2) release();
      await gate;
    };
    const rings = [
      {
        name: 'Pilot',
        target: 'allDevices',
        groupIds: [],
        excludeGroupIds: [],
        intent: 'required',
        delayHours: 0,
        requireApproval: true,
        deadlineDays: 0,
      },
    ];
    const results = await Promise.all([
      api(`/tenants/local/publications/${pub.id}/rollouts`, 'POST', { rings }),
      api(`/tenants/local/publications/${pub.id}/rollouts`, 'POST', { rings }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 400]);
    assert.equal(store.all('rollout', 'local').length, 1);
    const copy = (
      await api(`/tenants/local/recipes/${r.id}/clone`, 'POST', { profileName: 'Recovery profile' })
    ).data;
    const build = store.put('build', {
        tenantId: 'local',
        recipeId: copy.id,
        recipe: copy,
        ...fixturePublicationScripts().hashes,
        release: { version: '1.0' },
      }),
      publicationKey = randomUUID();
    const unresolved = store.put('job', {
      tenantId: 'local',
      kind: 'publish',
      status: 'interrupted',
      payload: { recipeId: copy.id, buildId: build.id, publicationKey, updatesOnly: true },
    });
    remote.notes = 'PackageFactoryConsole publication=' + randomUUID();
    assert.equal(
      (await api(`/tenants/local/jobs/${unresolved.id}/reconcile`, 'POST', { appId: remote.id }))
        .status,
      400,
    );
    const recovered = graph.add('local');
    Object.assign(recovered, {
      ...fixturePublicationScripts({}, true).rules,
      committedContentVersion: '1',
      notes: 'PackageFactoryConsole publication=' + publicationKey,
    });
    const response = await api(`/tenants/local/jobs/${unresolved.id}/reconcile`, 'POST', {
      appId: recovered.id,
    });
    assert.equal(response.status, 200);
    assert.equal(response.data.recipeId, copy.id);
    assert.equal(store.get('publication', pub.id).recipeId, r.id);
  } finally {
    await f.close();
  }
});

test('FLYTIMP upload notes are found and reconciled through the existing recovery API', async () => {
  const f = await profileFixture(),
    { store, api, graph } = f;
  try {
    store.put('tenant', {
      ...store.get('tenant', 'local'),
      directoryId: randomUUID(),
    });
    const recipe = store.all('recipe', 'local')[0];
    const dir = tempDir('find-upload-');
    const detectionPath = join(dir, 'Detect.ps1');
    const detector = Buffer.from('\uFEFFWrite-Output "Detected"\r\n');
    writeFileSync(detectionPath, detector);
    const build = store.put('build', {
      tenantId: 'local',
      recipeId: recipe.id,
      recipe,
      packagePath: join(dir, 'app.intunewin'),
      detectionPath,
      ...fixturePublicationScripts({ detectionPath }).hashes,
      release: { version: '1.0' },
    });
    const publicationKey = randomUUID(),
      job = store.put('job', {
        tenantId: 'local',
        kind: 'publish',
        status: 'interrupted',
        payload: { recipeId: recipe.id, buildId: build.id, publicationKey, updatesOnly: false },
      });
    const remote = graph.add('local');
    Object.assign(remote, {
      ...fixturePublicationScripts(build).rules,
      committedContentVersion: '1',
      notes: 'FLYTIMP publication=' + publicationKey,
    });
    writeFileSync(
      join(dir, 'publication-' + publicationKey + '.json'),
      '\uFEFF' +
        JSON.stringify({ appId: remote.id, publicationKey, detectionTransport: 'file-bytes' }),
    );
    remote.detectionRules[0].scriptContent = detector.subarray(3).toString('base64');
    const path = `/tenants/local/jobs/${job.id}/find-upload`;
    const unverified = await api(path, 'POST', {});
    assert.match(unverified.data.error, /detection script/);
    assert.equal(store.get('publication', publicationKey), null);
    remote.detectionRules[0].scriptContent = detector.toString('base64');
    const response = await api(path, 'POST', {});
    assert.equal(response.status, 200);
    assert.equal(response.data.appId, remote.id);
    assert.equal(store.get('job', job.id).status, 'succeeded');
  } finally {
    await f.close();
  }
});
