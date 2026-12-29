import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createApplication } from '../server/index.js';
import { assignmentBody, directAssignmentSchema } from '../server/domain.js';
import {
  installerPolicySchema,
  defaultReturnCodes,
  updaterSupport,
} from '../server/assignment-controls.js';
import { FakeDeploymentGraph } from './fake-deployment-graph.js';
import { tempDir } from './temp.js';

class ControlGraph extends FakeDeploymentGraph {
  constructor() {
    super();
    this.filters = new Map();
    this.afterRead = null;
  }
  addFilter(tenant, fields = {}) {
    const r = {
      id: randomUUID(),
      displayName: 'Windows fixture',
      platform: 'windows10AndLater',
      assignmentFilterManagementType: 'devices',
      ...fields,
    };
    this.filters.set(tenant + ':' + r.id, r);
    return r;
  }
  async request(tenant, path, method = 'GET', body, ...rest) {
    let result;
    const marker = '/deviceManagement/assignmentFilters';
    if (path.includes(marker)) {
      const id = path.split(marker)[1].split('?')[0].replace(/^\//, '');
      result = id
        ? this.filters.get(tenant.id + ':' + id)
        : {
            value: [...this.filters]
              .filter(([k]) => k.startsWith(tenant.id + ':'))
              .map(([, v]) => v),
          };
      if (!result) throw Object.assign(Error('Filter missing in customer'), { status: 404 });
    } else result = await super.request(tenant, path, method, body, ...rest);
    if (method === 'GET' && this.afterRead) await this.afterRead(tenant, path);
    return result;
  }
}
function fixture(t) {
  const graph = new ControlGraph(),
    ctx = createApplication({
      dataDir: tempDir('factory-assignment-controls-'),
      password: 'Assignment controls fixture 2026',
      graph,
    });
  t.after(() => ctx.store.close());
  const tenant = ctx.store.put('tenant', {
      ...ctx.store.get('tenant', 'local'),
      directoryId: randomUUID(),
    }),
    app = graph.add(tenant.id);
  return {
    ...ctx,
    graph,
    tenant,
    remote: app,
    deployment: ctx.worker.deployment,
    inventory: ctx.worker.inventory,
  };
}

test('assignment controls compose inclusion filters without filtering exclusions and keep retry invariant', () => {
  const id = randomUUID(),
    group = randomUUID(),
    p = directAssignmentSchema.parse({
      target: 'groups',
      groupIds: [group],
      intent: 'required',
      filter: { id, mode: 'exclude' },
      notifications: 'showReboot',
      deliveryOptimizationPriority: 'foreground',
    });
  const included = assignmentBody(group, p),
    excluded = assignmentBody(randomUUID(), p, true);
  assert.equal(included.target.deviceAndAppManagementAssignmentFilterId, id);
  assert.equal(included.target.deviceAndAppManagementAssignmentFilterType, 'exclude');
  assert.equal(included.settings.deliveryOptimizationPriority, 'foreground');
  assert.equal(excluded.target.deviceAndAppManagementAssignmentFilterId, undefined);
  assert.equal(
    installerPolicySchema.safeParse({
      returnCodes: [
        { returnCode: 0, type: 'success' },
        { returnCode: 1618, type: 'success' },
      ],
    }).success,
    false,
  );
  assert.equal(
    installerPolicySchema.safeParse({
      returnCodes: [...defaultReturnCodes, { returnCode: 0, type: 'success' }],
    }).success,
    false,
  );
  assert.equal(
    updaterSupport({ source: 'evergreen', evergreenName: 'MozillaFirefox' }).supported,
    true,
  );
  assert.equal(
    updaterSupport({ source: 'manual', evergreenName: 'MozillaFirefox' }).supported,
    false,
  );
});

test('filter listing and assignment creation validate Windows device filters in the current directory', async (t) => {
  const c = fixture(t),
    good = c.graph.addFilter(c.tenant.id),
    bad = c.graph.addFilter(c.tenant.id, { platform: 'ios' }),
    appFilter = c.graph.addFilter(c.tenant.id, { assignmentFilterManagementType: 'apps' }),
    foreign = c.graph.addFilter('other'),
    group = randomUUID(),
    pub = { tenantId: c.tenant.id, appId: c.remote.id, recipeId: 'fixture', updatesOnly: false };
  const list = await c.assignmentControls.filters(c.tenant);
  assert.equal(list.filters.find((x) => x.id === good.id).supported, true);
  assert.equal(list.filters.find((x) => x.id === bad.id).supported, false);
  assert.equal(list.filters.find((x) => x.id === appFilter.id).supported, false);
  assert.equal(
    list.filters.some((x) => x.id === foreign.id),
    false,
  );
  const policy = {
    target: 'groups',
    groupIds: [group],
    excludeGroupIds: [],
    intent: 'required',
    filter: { id: good.id, mode: 'include' },
    notifications: 'hideAll',
    deliveryOptimizationPriority: 'foreground',
  };
  for (const f of [bad, appFilter, foreign])
    await assert.rejects(() =>
      c.deployment.assign(
        c.tenant,
        pub,
        { ...policy, filter: { id: f.id, mode: 'include' } },
        new Date().toISOString(),
      ),
    );
  assert.equal(c.graph.writes.length, 0);
  await c.deployment.assign(c.tenant, pub, policy, new Date().toISOString());
  assert.equal(c.graph.writes.length, 1);
  assert.equal(c.graph.writes[0].body.target.deviceAndAppManagementAssignmentFilterId, good.id);
  assert.equal(c.graph.writes[0].body.settings.notifications, 'hideAll');
  const count = c.graph.writes.length;
  await assert.rejects(
    () => c.deployment.assign(c.tenant, pub, { ...policy, filter: null }, new Date().toISOString()),
    /different assignment filter/,
  );
  assert.equal(c.graph.writes.length, count);
  await assert.rejects(
    () =>
      c.deployment.assign(
        c.tenant,
        pub,
        { ...policy, notifications: 'showAll' },
        new Date().toISOString(),
      ),
    /different|changed|settings/i,
  );
  assert.equal(c.graph.writes.length, count);
});

test('editing assignment controls preserves unrelated settings, rejects stale revisions and removes filters explicitly', async (t) => {
  const c = fixture(t),
    oldFilter = c.graph.addFilter(c.tenant.id),
    nextFilter = c.graph.addFilter(c.tenant.id),
    group = randomUUID(),
    row = {
      id: 'assignment-fixture',
      intent: 'required',
      target: {
        '@odata.type': '#microsoft.graph.groupAssignmentTarget',
        groupId: group,
        deviceAndAppManagementAssignmentFilterId: oldFilter.id,
        deviceAndAppManagementAssignmentFilterType: 'include',
        vendorExtension: 'keep-target',
      },
      settings: {
        '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
        notifications: 'showAll',
        restartSettings: { restartGracePeriodInMinutes: 123 },
        installTimeSettings: { useLocalTime: true, startDateTime: '2026-09-01T01:00:00Z' },
        vendorExtension: 'keep-settings',
      },
    };
  c.graph.assignments.set(c.tenant.id + ':' + c.remote.id, [row]);
  const first = await c.inventory.detail(c.tenant, c.remote.id),
    saved = await c.inventory.editAssignment(
      c.tenant,
      c.remote.id,
      row.id,
      {
        revision: first.assignmentRevision,
        filter: { id: nextFilter.id, mode: 'exclude' },
        deliveryOptimizationPriority: 'foreground',
      },
      'fixture-admin',
    );
  const remote = saved.assignments[0];
  assert.equal(remote.target.vendorExtension, 'keep-target');
  assert.equal(remote.settings.vendorExtension, 'keep-settings');
  assert.equal(remote.settings.restartSettings.restartGracePeriodInMinutes, 123);
  assert.equal(remote.settings.installTimeSettings.useLocalTime, true);
  assert.equal(remote.target.deviceAndAppManagementAssignmentFilterId, nextFilter.id);
  await assert.rejects(
    () =>
      c.inventory.editAssignment(
        c.tenant,
        c.remote.id,
        row.id,
        { revision: first.assignmentRevision, filter: null },
        'fixture-admin',
      ),
    /changed/,
  );
  const cleared = await c.inventory.editAssignment(
    c.tenant,
    c.remote.id,
    row.id,
    { revision: saved.assignmentRevision, filter: null },
    'fixture-admin',
  );
  assert.equal(cleared.assignments[0].target.deviceAndAppManagementAssignmentFilterId, null);
  assert.equal(cleared.assignments[0].target.deviceAndAppManagementAssignmentFilterType, 'none');
});

test('directory change during live filter validation blocks the subsequent assignment mutation', async (t) => {
  const c = fixture(t),
    filter = c.graph.addFilter(c.tenant.id),
    pub = { tenantId: c.tenant.id, appId: c.remote.id, recipeId: 'fixture', updatesOnly: false };
  c.graph.afterRead = async (_tenant, path) => {
    if (path.includes('/assignmentFilters/'))
      c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
  };
  await assert.rejects(
    () =>
      c.deployment.assign(
        c.tenant,
        pub,
        {
          target: 'groups',
          groupIds: [randomUUID()],
          intent: 'required',
          filter: { id: filter.id, mode: 'include' },
        },
        new Date().toISOString(),
      ),
    /directory changed/i,
  );
  assert.equal(c.graph.writes.length, 0);
});

test('installer settings preserve foreign experience properties, reject stale edits and guard update-only portal uninstall', async (t) => {
  const c = fixture(t);
  Object.assign(c.remote, {
    installExperience: {
      runAsAccount: 'user',
      maxRunTimeInMinutes: 95,
      deviceRestartBehavior: 'basedOnReturnCode',
      vendorExtension: 'keep',
    },
    returnCodes: defaultReturnCodes,
    allowAvailableUninstall: false,
  });
  const before = await c.assignmentControls.detail(c.tenant, c.remote.id),
    policy = installerPolicySchema.parse({
      restartBehavior: 'suppress',
      allowAvailableUninstall: true,
      returnCodes: [...defaultReturnCodes, { returnCode: 42, type: 'success' }],
    }),
    saved = await c.assignmentControls.save(
      c.tenant,
      c.remote.id,
      { revision: before.revision, policy },
      'fixture-admin',
    );
  assert.equal(
    saved.policy.returnCodes.some((x) => x.returnCode === 42),
    true,
  );
  assert.equal(c.remote.installExperience.vendorExtension, 'keep');
  assert.equal(c.remote.installExperience.runAsAccount, 'user');
  assert.equal(c.remote.installExperience.maxRunTimeInMinutes, 95);
  await assert.rejects(
    () =>
      c.assignmentControls.save(
        c.tenant,
        c.remote.id,
        { revision: before.revision, policy },
        'fixture-admin',
      ),
    /changed/,
  );
  c.store.put('deploymentLink', {
    id: c.tenant.id + ':' + c.remote.id,
    tenantId: c.tenant.id,
    appId: c.remote.id,
    recipeId: 'fixture',
    updatesOnly: true,
  });
  const current = await c.assignmentControls.detail(c.tenant, c.remote.id);
  await assert.rejects(
    () =>
      c.assignmentControls.save(
        c.tenant,
        c.remote.id,
        { revision: current.revision, policy },
        'fixture-admin',
      ),
    /installation apps/,
  );
  await assert.rejects(
    () =>
      c.deployment.assign(
        c.tenant,
        { tenantId: c.tenant.id, appId: c.remote.id, recipeId: 'fixture', updatesOnly: true },
        { target: 'groups', groupIds: [randomUUID()], intent: 'available' },
        new Date().toISOString(),
      ),
    /Required/,
  );
});

test('publication applies and verifies captured installer policy, forces update-only portal uninstall off, and is idempotent', async (t) => {
  const c = fixture(t),
    policy = installerPolicySchema.parse({
      allowAvailableUninstall: true,
      restartBehavior: 'suppress',
      returnCodes: [...defaultReturnCodes, { returnCode: 42, type: 'success' }],
    }),
    publication = {
      id: 'fixture-publication',
      tenantId: c.tenant.id,
      appId: c.remote.id,
      recipeId: 'fixture',
      updatesOnly: true,
    },
    build = { recipe: { installerPolicy: policy } };
  c.remote.installExperience = { runAsAccount: 'system', maxRunTimeInMinutes: 90 };
  await c.assignmentControls.applyPublication(c.tenant, publication, build);
  assert.equal(c.remote.allowAvailableUninstall, false);
  assert.equal(c.remote.installExperience.maxRunTimeInMinutes, 90);
  assert.deepEqual(c.remote.returnCodes, policy.returnCodes);
  assert.equal(c.worker.deployment.locks.size, 0);
  const writes = c.graph.writes.length;
  await c.assignmentControls.applyPublication(c.tenant, publication, build);
  assert.equal(c.graph.writes.length, writes);
  c.graph.afterRead = async () => {
    c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
  };
  await assert.rejects(
    () =>
      c.assignmentControls.applyPublication(c.tenant, publication, {
        recipe: { installerPolicy: { ...policy, restartBehavior: 'allow' } },
      }),
    /directory changed/i,
  );
  assert.equal(c.graph.writes.length, writes);
  assert.equal(c.worker.deployment.locks.size, 0);
});

test('already matching publication settings still reject directory changes during reconciliation', async (t) => {
  const c = fixture(t),
    policy = installerPolicySchema.parse({}),
    publication = {
      id: 'matching-publication',
      tenantId: c.tenant.id,
      appId: c.remote.id,
      recipeId: 'fixture',
      updatesOnly: false,
    };
  Object.assign(c.remote, {
    installExperience: { deviceRestartBehavior: policy.restartBehavior },
    allowAvailableUninstall: policy.allowAvailableUninstall,
    returnCodes: policy.returnCodes,
  });
  c.graph.afterRead = async () => {
    c.store.put('tenant', { ...c.tenant, directoryId: randomUUID() });
  };
  await assert.rejects(
    () =>
      c.assignmentControls.applyPublication(c.tenant, publication, {
        recipe: { installerPolicy: policy },
      }),
    /directory changed/i,
  );
  assert.equal(c.graph.writes.length, 0);
  assert.equal(c.worker.deployment.locks.size, 0);
});

test('maintained Firefox updater policy is generated and executed only through a mocked registry command', () => {
  const dir = tempDir('factory-updater-controls-'),
    script = join(dir, 'fixture.ps1'),
    quote = (s) => "'" + s.replaceAll("'", "''") + "'";
  writeFileSync(
    script,
    `$ErrorActionPreference='Stop'
. ${quote(resolve('powershell/Factory.Core.ps1'))}
$script:calls=@()
function Invoke-FactoryUpdaterRegistry($Configuration,[switch]$Remove){
  foreach($action in $Configuration.actions){
    $script:calls+=@{key=('HKEY_LOCAL_MACHINE\\'+$action.key.Substring(5));name=$action.name;type=$action.kind;value=$action.value;remove=[bool]$Remove}
  }
}
$template=@'
## MARK: Invocation
function Install-Fixture {
## <Perform Post-Installation tasks here>
}
function Uninstall-Fixture {
## <Perform Post-Uninstallation tasks here>
}
'@
function Run-Fixture($Generated){
  $tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput($Generated,[ref]$tokens,[ref]$errors)
  if($errors){throw 'Invalid generated updater syntax'}
  $registryHelper='function Invoke-FactoryUpdaterRegistry {'
  if(-not $Generated.Contains($registryHelper)){throw 'Generated registry helper cannot be intercepted'}
  & ([scriptblock]::Create($Generated.Replace($registryHelper,'function UnusedFixtureRegistryHelper {')+[Environment]::NewLine+'Install-Fixture; Uninstall-Fixture'))
}
$recipe=[pscustomobject]@{source='evergreen';evergreenName='MozillaFirefox';updaterControl='disable'}
Run-Fixture (Set-FactoryUpdaterControl $template $recipe @{version='128.0'})
$recipe.updaterControl='enable';Run-Fixture (Set-FactoryUpdaterControl $template $recipe @{version='128.0'})
$recipe.updaterControl='preserve';if((Set-FactoryUpdaterControl $template $recipe @{version='128.0'}) -cne $template){throw 'Preserve changed script'}
$recipe.updaterControl='disable';$rejected=0;try{Set-FactoryUpdaterControl $template $recipe @{version='59.0'}}catch{$rejected++}
$recipe.evergreenName='Unknown';try{Set-FactoryUpdaterControl $template $recipe @{version='128.0'}}catch{$rejected++}
if($rejected -ne 2){throw 'Unsupported updater policy accepted'}
$script:calls | ConvertTo-Json -Compress
`,
  );
  const ps = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 },
  );
  assert.equal(ps.status, 0, ps.stderr);
  const calls = JSON.parse(ps.stdout);
  assert.equal(calls.length, 4);
  assert.deepEqual(
    calls.map((x) => [x.value, x.remove]),
    [
      [1, false],
      [1, true],
      [0, false],
      [0, true],
    ],
  );
  assert.ok(
    calls.every(
      (x) =>
        x.key === 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\Mozilla\\Firefox' &&
        x.name === 'DisableAppUpdate' &&
        x.type === 'DWord',
    ),
  );
});
