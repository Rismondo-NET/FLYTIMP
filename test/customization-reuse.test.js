import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createApplication } from '../server/index.js';
import { defaults } from '../server/domain.js';
import { buildKey, fileHash, scopedBuildKeyVersion } from '../server/reuse.js';
import { Inventory } from '../server/inventory.js';
import { bridge } from '../server/bridge.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';

test('scoped builds reuse verified bytes across customers only when their package inputs match', async () => {
  let builds = 0;
  const runner = async (_root, action, input) => {
    assert.equal(action, 'Build');
    builds++;
    mkdirSync(input.outputRoot, { recursive: true });
    const result = {
      packageBytes: 3,
      installerSha256: input.release.sha256,
      installerBytes: 3,
      installerFacts: { type: input.release.type, modules: ['powershell/Architecture.ps1'] },
      updateResilience: { version: 1, enabled: true, markerId: input.markerId, verification: true },
    };
    for (const [pathKey, hashKey, filename] of [
      ['packagePath', 'packageSha256', 'app.intunewin'],
      ['iconPath', 'iconSha256', 'Icon.png'],
      ['detectionPath', 'detectionSha256', 'Detect.ps1'],
      ['requirementPath', 'requirementSha256', 'Require.ps1'],
    ]) {
      const path = join(input.outputRoot, filename);
      writeFileSync(path, 'fixture ' + builds + filename);
      result[pathKey] = path;
      result[hashKey] = await fileHash(path);
    }
    return result;
  };
  const { store, worker } = createApplication({
    dataDir: tempDir('factory-reuse-'),
    now: () => Date.parse('2026-10-15T12:00:00Z'),
    password: 'Package reuse fixture 2026',
    runner,
  });
  try {
    const recipe = store.all('recipe', 'local')[0],
      payload = {
        recipeId: recipe.id,
        recipe,
        settings: defaults,
        release: {
          version: '1.0',
          architecture: 'x64',
          type: 'msi',
          uri: 'https://example.com/app.msi',
          sha256: 'A'.repeat(64),
        },
      };
    const first = worker.enqueue('build', 'local', payload, 'operator');
    assert.equal(worker.enqueue('build', 'local', payload, 'operator').id, first.id);
    await worker.run(first);
    assert.equal(builds, 1);
    assert.equal(store.get('build', first.id).buildKeyVersion, scopedBuildKeyVersion);
    const repeated = worker.enqueue('build', 'local', payload, 'operator');
    await worker.run(repeated);
    assert.equal(builds, 1);
    assert.equal(store.all('build', 'local').length, 1);
    assert.equal(store.get('job', repeated.id).result.reused, true);
    store.put('tenant', { id: 'b', settings: defaults });
    const copy = store.put('recipe', { ...recipe, id: 'b-copy', tenantId: 'b' });
    const other = worker.enqueue(
      'build',
      'b',
      { ...payload, recipeId: copy.id, recipe: copy },
      'operator',
    );
    await worker.run(other);
    assert.equal(builds, 1);
    assert.equal(store.get('build', other.id, 'b').recipeId, copy.id);
    assert.equal(store.get('job', other.id).result.reused, true);
    assert.equal(store.get('job', other.id).result.reusedFromBuildId, first.id);
    assert.equal(
      store.get('build', other.id, 'b').updateResilience.markerId,
      store.get('build', first.id, 'local').updateResilience.markerId,
    );
    assert.equal(store.get('build', first.id, 'b'), null);
    const differentBranding = { ...defaults, companyName: 'Different customer' };
    store.put('tenant', { id: 'b', settings: differentBranding });
    const branded = worker.enqueue(
      'build',
      'b',
      { ...payload, recipeId: copy.id, recipe: copy, settings: differentBranding },
      'operator',
    );
    await worker.run(branded);
    assert.equal(builds, 2);
    assert.equal(store.get('job', branded.id).result.reused, undefined);
    assert.notEqual(
      store.get('build', branded.id, 'b').buildKey,
      store.get('build', first.id).buildKey,
    );
    const changed = {
      ...payload,
      recipe: { ...recipe, postInstallScript: "Write-Output 'Configured'" },
    };
    assert.notEqual(buildKey(resolve('.'), payload), buildKey(resolve('.'), changed));
    const registrationChanged = {
      ...payload,
      release: {
        ...payload.release,
        appsAndFeaturesEntries: [
          { DisplayName: 'Verified product identity', Publisher: 'Verified publisher' },
        ],
      },
    };
    assert.notEqual(
      buildKey(resolve('.'), payload),
      buildKey(resolve('.'), registrationChanged),
      'Changed source registration metadata must regenerate detection scripts',
    );
    await worker.run(worker.enqueue('build', 'local', changed, 'operator'));
    assert.equal(builds, 3);
    await worker.run(
      worker.enqueue(
        'build',
        'local',
        {
          ...payload,
          settings: { ...defaults, logPath: 'C:\\Different\\Logs' },
        },
        'operator',
      ),
    );
    assert.equal(builds, 4);
    writeFileSync(store.get('build', first.id).packagePath, 'damaged');
    const repaired = worker.enqueue('build', 'local', payload, 'operator');
    await worker.run(repaired);
    assert.equal(builds, 5);
    const repairedBuild = store.get('build', repaired.id);
    store.put('build', {
      ...repairedBuild,
      installerFacts: { ...repairedBuild.installerFacts, modules: ['powershell/Retired.ps1'] },
    });
    const replacement = worker.enqueue('build', 'local', payload, 'operator');
    await worker.run(replacement);
    assert.equal(
      builds,
      6,
      'a retired module in stored facts should fall through to a fresh build',
    );
    const replacementBuild = store.get('build', replacement.id);
    store.put('build', { ...replacementBuild, buildKeyVersion: scopedBuildKeyVersion - 1 });
    await worker.run(worker.enqueue('build', 'local', payload, 'operator'));
    assert.equal(
      builds,
      7,
      'a legacy key never authorizes reuse even when its artifacts are intact',
    );
  } finally {
    store.close();
  }
});

test('live inventory includes external apps; edits preserve filters/settings, reject stale edits and active rings', async () => {
  const graph = new FakeDeploymentGraph(),
    { store, worker } = createApplication({
      dataDir: tempDir('factory-inventory-'),
      password: 'Inventory fixture 2026',
      graph,
    }),
    tenant = { id: 'local' },
    inventory = worker.inventory;
  const app = graph.add('local'),
    external = graph.add('local'),
    foreign = graph.add('foreign'),
    group = randomUUID(),
    filter = randomUUID();
  Object.assign(app, {
    description: 'Original',
    installCommandLine: 'install.exe /S',
    uninstallCommandLine: 'uninstall.exe /S',
    isAssigned: true,
    committedContentVersion: '1',
  });
  graph.assignments.set('local:' + app.id, [
    {
      id: 'group_1_0',
      intent: 'required',
      target: {
        '@odata.type': '#microsoft.graph.groupAssignmentTarget',
        groupId: group,
        deviceAndAppManagementAssignmentFilterId: filter,
        deviceAndAppManagementAssignmentFilterType: 'include',
      },
      settings: {
        '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
        notifications: 'showAll',
        deliveryOptimizationPriority: 'foreground',
        restartSettings: { restartGracePeriodInMinutes: 45 },
      },
    },
  ]);
  try {
    assert.equal((await inventory.sync(tenant)).apps.length, 2);
    const initial = await inventory.detail(tenant, app.id),
      edited = await inventory.editAssignment(
        tenant,
        app.id,
        'group_1_0',
        { revision: initial.assignmentRevision, intent: 'available', notifications: 'hideAll' },
        'admin',
      );
    assert.equal(edited.assignments[0].target.deviceAndAppManagementAssignmentFilterId, filter);
    assert.equal(edited.assignments[0].settings.restartSettings.restartGracePeriodInMinutes, 45);
    assert.equal(edited.assignments[0].settings.deliveryOptimizationPriority, 'foreground');
    for (const timing of [
      {},
      { startDateTime: '2026-10-02T00:00:00.000Z' },
      { startDateTime: '2026-10-02T00:00:00.000Z', deadlineDateTime: '2026-10-01T00:00:00.000Z' },
    ])
      await assert.rejects(
        () =>
          inventory.editAssignment(
            tenant,
            app.id,
            'group_1_0',
            { revision: edited.assignmentRevision, timing: 'custom', ...timing },
            'admin',
          ),
        /Deadline must follow/,
      );
    await assert.rejects(
      () =>
        inventory.editAssignment(
          tenant,
          app.id,
          'group_1_0',
          { revision: initial.assignmentRevision, intent: 'required' },
          'admin',
        ),
      /changed/,
    );
    const meta = await inventory.editMetadata(
      tenant,
      app.id,
      { revision: initial.metadataRevision, app: { ...initial.app, description: 'Changed' } },
      'admin',
    );
    assert.equal(meta.app.description, 'Changed');
    await assert.rejects(
      () =>
        inventory.editMetadata(
          tenant,
          app.id,
          { revision: initial.metadataRevision, app: initial.app },
          'admin',
        ),
      /changed/,
    );
    await assert.rejects(() => inventory.detail(tenant, foreign.id), /tenant/);
    const recipe = store.all('recipe', 'local')[0];
    await inventory.link(tenant, external.id, { recipeId: recipe.id, updatesOnly: false }, 'admin');
    assert.equal(
      (await inventory.sync(tenant)).apps.find((a) => a.id === external.id).origin,
      'Linked existing app',
    );
    const rollout = store.put('rollout', { tenantId: 'local', appId: app.id, status: 'active' });
    await assert.rejects(
      () =>
        inventory.editAssignment(
          tenant,
          app.id,
          'group_1_0',
          { revision: edited.assignmentRevision },
          'admin',
          true,
        ),
      /future rings/,
    );
    store.put('rollout', { ...rollout, status: 'completed' });
    await inventory.editAssignment(
      tenant,
      app.id,
      'group_1_0',
      { revision: edited.assignmentRevision },
      'admin',
      true,
    );
    assert.equal((await inventory.detail(tenant, app.id)).assignments.length, 0);
  } finally {
    store.close();
  }
});

test('recipe additions are idempotent; external deployment jobs retain their kind and tenant access is enforced', async () => {
  const graph = new FakeDeploymentGraph(),
    { app, store, worker } = createApplication({
      dataDir: tempDir('factory-v06-api-'),
      password: 'Feature API fixture 2026',
      graph,
    });
  store.put('tenant', { ...store.get('tenant', 'local'), directoryId: randomUUID() });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body) => {
    const r = await fetch(base + path, {
      method,
      headers: { cookie, 'x-csrf-token': csrf, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  try {
    const login = await api('/login', 'POST', { password: 'Feature API fixture 2026' });
    cookie = login.headers.get('set-cookie').split(';')[0];
    csrf = login.data.csrf;
    const original = store.all('recipe', 'local')[0],
      count = store.all('recipe', 'local').length;
    const a = await api('/tenants/local/recipes', 'POST', { ...original, name: 'Duplicate name' });
    assert.equal(a.status, 200);
    assert.equal(a.data.id, original.id);
    assert.equal(a.data.reused, true);
    assert.equal(store.all('recipe', 'local').length, count);
    assert.equal(store.get('recipe', original.id).name, original.name);
    const remote = graph.add('local'),
      foreign = graph.add('foreign');
    assert.equal((await api('/tenants/local/deployments')).data.apps.length, 1);
    assert.equal((await api('/tenants/local/deployments/' + foreign.id)).status, 404);
    const request = await api('/tenants/local/deployments/' + remote.id + '/assignments', 'POST', {
      target: 'groups',
      groupIds: [randomUUID()],
      excludeGroupIds: [],
      intent: 'required',
      deadlineDays: 0,
    });
    assert.equal(request.status, 202);
    await worker.run(store.get('job', request.data.id));
    assert.equal(store.get('job', request.data.id).status, 'succeeded');
    await api('/users', 'POST', {
      username: 'inventory-viewer',
      name: 'Inventory viewer',
      password: 'Viewer fixture password 2026',
      role: 'viewer',
      tenantIds: ['local'],
    });
    const viewer = await api('/login', 'POST', {
      username: 'inventory-viewer',
      password: 'Viewer fixture password 2026',
    });
    cookie = viewer.headers.get('set-cookie').split(';')[0];
    csrf = viewer.data.csrf;
    assert.equal((await api('/tenants/local/deployments')).status, 200);
    for (const [suffix, method] of [
      ['', 'PUT'],
      ['/assignments', 'POST'],
      ['/assignments/any', 'DELETE'],
      ['/link', 'POST'],
      ['/dependencies', 'PUT'],
    ])
      assert.equal(
        (await api('/tenants/local/deployments/' + remote.id + suffix, method, {})).status,
        403,
      );
  } finally {
    await new Promise((r) => server.close(r));
    store.close();
  }
});

test('PowerShell custom scripts are parsed without execution and invalid hooks fail before building', async () => {
  const marker = join(tempDir('factory-script-'), 'should-not-exist.txt');
  const recipe = {
    preInstallScript: `Set-Content -LiteralPath '${marker.replaceAll("'", "''")}' -Value 'executed'`,
    postInstallScript: 'if (',
  };
  await assert.rejects(
    () => bridge(resolve('.'), 'ValidateRecipe', { recipe }),
    /postInstallScript.*line/,
  );
  recipe.postInstallScript = "Write-Output 'Post install'";
  const result = await bridge(resolve('.'), 'ValidateRecipe', { recipe });
  assert.equal(result.valid, true);
  assert.throws(() => readFileSync(marker), /ENOENT/);
});

test('publication reuse verifies Intune and ambiguous duplicate versions stop before upload; separate publication is explicit', async () => {
  const graph = new FakeDeploymentGraph();
  let uploads = 0;
  const runner = async () => {
    uploads++;
    const app = graph.add('local');
    app.committedContentVersion = '1';
    return { appId: app.id };
  };
  const { store, worker } = createApplication({
    dataDir: tempDir('factory-pub-reuse-'),
    password: 'Publish reuse fixture 2026',
    graph,
    runner,
  });
  try {
    store.put('tenant', { ...store.get('tenant', 'local'), directoryId: randomUUID() });
    const recipe = store.all('recipe', 'local')[0],
      remote = graph.add('local', randomUUID(), recipe.name + ' 1.0 [x64]');
    Object.assign(remote, { publisher: recipe.publisher, committedContentVersion: '1' });
    const packagePath = join(tempDir('factory-pub-media-'), 'fixture.intunewin');
    writeFileSync(packagePath, 'fixture');
    const first = store.put('build', {
        packagePath,
        id: 'build-one',
        tenantId: 'local',
        recipeId: recipe.id,
        recipe,
        release: { version: '1.0' },
        buildKey: 'same',
      }),
      second = store.put('build', { ...first, id: 'build-two' });
    store.put('publication', {
      id: 'publication-one',
      tenantId: 'local',
      recipeId: recipe.id,
      buildId: first.id,
      buildKey: 'same',
      appId: remote.id,
      updatesOnly: false,
    });
    const repeat = worker.enqueue(
      'publish',
      'local',
      {
        recipeId: recipe.id,
        buildId: second.id,
        updatesOnly: false,
        publicationKey: randomUUID(),
      },
      'operator',
    );
    await worker.run(repeat);
    assert.equal(uploads, 0);
    assert.equal(store.get('job', repeat.id).result.reused, true);
    assert.equal(store.all('publication').length, 1);
    const changed = store.put('build', { ...first, id: 'build-changed', buildKey: 'changed' }),
      blocked = worker.enqueue(
        'publish',
        'local',
        {
          recipeId: recipe.id,
          buildId: changed.id,
          updatesOnly: false,
          publicationKey: randomUUID(),
        },
        'operator',
      );
    await worker.run(blocked);
    assert.equal(uploads, 0);
    assert.equal(store.get('job', blocked.id).uploadAttempted, false);
    assert.match(store.get('job', blocked.id).error, /already exists/);
    const separate = worker.enqueue(
      'publish',
      'local',
      {
        ...blocked.payload,
        allowDuplicate: true,
        publicationKey: randomUUID(),
      },
      'operator',
    );
    await worker.run(separate);
    assert.equal(uploads, 1);
    assert.equal(store.get('job', separate.id).status, 'succeeded');
    assert.equal(store.all('publication').length, 2);
  } finally {
    store.close();
  }
});

test('custom hooks run in phase order with version context; detection and update requirement keep their separate contracts', () => {
  const dir = tempDir('factory-hook-order-'),
    script = join(dir, 'fixture.ps1');
  writeFileSync(
    script,
    `. '${resolve('powershell/Factory.Core.ps1').replaceAll("'", "''")}'
$source=Join-Path $PSScriptRoot 'Source';New-Item -ItemType Directory -Path $source | Out-Null
$recipe=[pscustomobject]@{name='Fixture';architecture='x64';detectionMode='custom';preInstallScript='Write-Output (''pre:''+$FactoryTargetVersion)';postInstallScript='Write-Output (''post:''+$FactoryArchitecture)';installScript='Write-Output ''install''';detectionScript='param(); if ($FactoryTargetVersion -eq ''1.2'') { Write-Output ''Installed''; exit 0 }; exit 1';requirementScript='Write-Output ''True''; exit 0'}
$release=@{version='1.2'}
$template=@'
## <Perform Pre-Installation tasks here>
## <Perform Installation tasks here>
## <Perform Post-Installation tasks here>
'@
$generated=Set-FactoryCustomization $template $recipe $release $source
$adtSession=@{DirSupportFiles=(Join-Path $source 'SupportFiles')}
& ([scriptblock]::Create($generated))
$rules=New-FactoryDetectionRules $recipe $release $null
if(-not $rules.updatesSupported){throw 'Custom requirement missing'}
Set-Content (Join-Path $PSScriptRoot 'detect.ps1') $rules.detection -Encoding UTF8
Set-Content (Join-Path $PSScriptRoot 'require.ps1') $rules.requirement -Encoding UTF8
$recipe.requirementScript='';$disabled=New-FactoryDetectionRules $recipe $release $null
if($disabled.updatesSupported){throw 'Unknown installed version must not qualify for updates'}
`,
  );
  const ps = (file) =>
    spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
  const generated = ps(script);
  assert.equal(generated.status, 0, generated.stderr);
  assert.deepEqual(generated.stdout.trim().split(/\r?\n/), ['pre:1.2', 'install', 'post:x64']);
  const detect = ps(join(dir, 'detect.ps1')),
    requirement = ps(join(dir, 'require.ps1'));
  assert.equal(detect.status, 0, detect.stderr);
  assert.equal(detect.stdout.trim(), 'Installed');
  assert.equal(requirement.status, 0, requirement.stderr);
  assert.equal(requirement.stdout.trim(), 'True');
});
