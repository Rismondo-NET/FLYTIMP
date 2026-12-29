import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { describePolicy } from '../server/update-policy.js';
import { registerWorkspaceState } from '../server/workspace-state.js';
import { tempDir } from './temp.js';
import { runningAppSettings } from '../server/running-app-settings.js';

// Inline pre-SPEED-1 handler plus the reviewed platform-default setting/notice field.
// The established workspace fields retain their serialization order.
function legacyState(
  scoped,
  {
    store,
    jobSummary,
    stateSummary,
    platformUpdates,
    contentRefresh,
    contentRefreshRevisions,
    safeTenant,
    storage,
    groups,
    softwareDiscovery,
    statusAutomation,
    permissions,
    retentionRecovery,
  },
) {
  scoped.get('/state', (req, res) =>
    res.json(
      Object.fromEntries(
        [
          'recipe',
          'removedRecipe',
          'release',
          'build',
          'job',
          'publication',
          'rollout',
          'subscription',
          'group',
          'deploymentFlow',
        ]
          .map((k) => [
            k,
            k === 'job'
              ? store
                  .all(k, req.tenant.id)
                  .map(jobSummary)
                  .concat(req.user.role === 'admin' ? platformUpdates.jobs(req.tenant.id) : [])
              : stateSummary[k]
                ? store.all(k, req.tenant.id).map(stateSummary[k])
                : store.all(k, req.tenant.id),
          ])
          .concat([
            ['contentRefresh', contentRefresh.view(req.tenant)],
            ['contentRefreshOperations', contentRefreshRevisions.view(req.tenant)],
            ['tenant', safeTenant(req.tenant)],
            ['runningAppSettings', runningAppSettings(store, req.tenant)],
            ['inventory', store.get('inventory', req.tenant.id)],
            ['storageStatus', req.user.role === 'admin' ? storage.status() : null],
            ['groupSync', groups.status(req.tenant.id)],
            ['softwareDiscoverySync', softwareDiscovery.status(req.tenant.id)],
            ['audit', store.events(req.tenant.id)],
            ['ringTemplate', store.get('ringTemplate', req.tenant.id)?.rings || []],
            [
              'updatePolicies',
              Object.fromEntries(
                store.all('recipe', req.tenant.id).map((r) => [
                  r.id,
                  describePolicy(store.get('subscription', `${req.tenant.id}:${r.id}`), {
                    publications: store
                      .all('publication', req.tenant.id)
                      .filter((p) => p.recipeId === r.id),
                  }),
                ]),
              ),
            ],
            ['deviceStatus', statusAutomation.summaries(req.tenant.id)],
            ['permissions', req.tenant.directoryId ? permissions.view(req.tenant.id) : null],
            [
              'statusAutomation',
              req.tenant.directoryId ? statusAutomation.view(req.tenant.id) : null,
            ],
            [
              'retention',
              {
                defaults: retentionRecovery.defaults(),
                applications: Object.fromEntries(
                  store.all('profileRetention', req.tenant.id).map((p) => [
                    p.recipeId,
                    {
                      enabled: !!p.enabled,
                      keepVersions: p.keepVersions,
                      minAgeDays: p.minAgeDays,
                      intuneApps: !!p.intuneApps,
                      localArtifacts: p.localArtifacts !== false,
                    },
                  ]),
                ),
              },
            ],
          ]),
      ),
    ),
  );
}

function fixture(t) {
  const now = () => Date.parse('2026-10-08T12:00:00Z'),
    store = new Store(join(tempDir('workspace-state-speed-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', {
    id: 'customer',
    name: 'Fixture customer',
    directoryId: 'directory',
  });
  const value = (label) => ({ status: label, checkedAt: new Date(now()).toISOString() });
  const deps = {
    store,
    jobSummary: (j) => ({ id: j.id, status: j.status }),
    stateSummary: { build: (b) => ({ id: b.id, recipeId: b.recipeId }) },
    platformUpdates: { jobs: () => [{ id: 'platform', status: 'running' }] },
    contentRefresh: { view: () => value('refresh') },
    contentRefreshRevisions: { view: () => value('operations') },
    safeTenant: (tenant) => ({ id: tenant.id, name: tenant.name }),
    storage: { status: () => value('storage') },
    groups: { status: () => value('groups') },
    softwareDiscovery: { status: () => value('software') },
    statusAutomation: { summaries: () => [], view: () => value('automation') },
    permissions: { view: () => value('permissions') },
    retentionRecovery: { defaults: () => ({ enabled: false, keepVersions: 2 }) },
  };
  const run = (register, role = 'admin', query = {}) => {
    let handler, bytes;
    register(
      {
        get(path, fn) {
          assert.equal(path, '/state');
          handler = fn;
        },
      },
      deps,
    );
    handler(
      { tenant, user: { role }, query },
      {
        json(body) {
          bytes = JSON.stringify(body);
        },
      },
    );
    return bytes;
  };
  const seed = (start, count) => {
    for (let i = start; i < start + count; i++) {
      const id = 'recipe-' + i;
      store.put('recipe', {
        id,
        tenantId: tenant.id,
        name: 'Fixture ' + i,
        source: 'evergreen',
        evergreenName: id,
        architecture: 'x64',
      });
      if (i % 3)
        store.put('subscription', {
          id: tenant.id + ':' + id,
          tenantId: tenant.id,
          recipeId: id,
          enabled: true,
          autoBuild: true,
          autoPublish: true,
          assignmentMode: 'inherit',
          updatesOnly: i % 2 === 0,
        });
      for (let j = 0; j < 8; j++)
        store.put('publication', {
          id: id + '-publication-' + j,
          tenantId: tenant.id,
          recipeId: id,
          appId: 'app-' + i + '-' + j,
          version: String(j),
          updatesOnly: j % 2 === 0,
          deletedAt: j === 2 ? '2026-10-07T12:00:00Z' : undefined,
          createdAt: '2026-10-0' + (j + 1) + 'T12:00:00Z',
        });
    }
  };
  seed(0, 2);
  store.put('publication', {
    id: 'orphan',
    tenantId: tenant.id,
    recipeId: 'removed',
    appId: 'old',
  });
  store.put('publication', {
    id: 'foreign',
    tenantId: 'other',
    recipeId: 'recipe-0',
    appId: 'foreign',
  });
  for (const kind of [
    'job',
    'build',
    'removedRecipe',
    'release',
    'rollout',
    'group',
    'deploymentFlow',
  ])
    store.put(kind, { id: kind, tenantId: tenant.id, recipeId: 'recipe-0', status: 'failed' });
  store.put('profileRetention', {
    id: 'retention',
    tenantId: tenant.id,
    recipeId: 'recipe-0',
    enabled: true,
    keepVersions: 3,
    minAgeDays: 7,
  });
  store.put('ringTemplate', { id: tenant.id, rings: [{ name: 'Pilot' }] });
  store.put('inventory', { id: tenant.id, apps: [] });
  store.audit('fixture', tenant.id, 'fixture.created');
  return { store, tenant, run, seed };
}

function establishedStateFields(serialized) {
  const { lineStatuses, validationPolicyEnabled, ...previousFields } = JSON.parse(serialized);
  assert.ok(lineStatuses);
  assert.equal(validationPolicyEnabled, false);
  return JSON.stringify(previousFields);
}

test('workspace state adds line statuses while preserving the established fields and order', (t) => {
  const f = fixture(t);
  f.seed(2, 38);
  for (const role of ['admin', 'operator', 'viewer']) {
    assert.equal(
      establishedStateFields(f.run(registerWorkspaceState, role)),
      f.run(legacyState, role),
    );
    f.tenant.directoryId = '';
    assert.equal(
      establishedStateFields(f.run(registerWorkspaceState, role)),
      f.run(legacyState, role),
    );
    f.tenant.directoryId = 'directory';
  }
});

test('workspace publication reads stay constant as recipes grow and fresh writes appear next request', (t) => {
  const f = fixture(t),
    original = f.store.all.bind(f.store);
  let reads = 0;
  f.store.all = (kind, ...args) => {
    if (kind === 'publication') reads++;
    return original(kind, ...args);
  };
  const before = f.run(registerWorkspaceState);
  assert.equal(reads, 1);
  f.seed(2, 38);
  reads = 0;
  f.run(registerWorkspaceState);
  assert.equal(reads, 1);
  f.store.put('publication', {
    id: 'fresh',
    tenantId: f.tenant.id,
    recipeId: 'recipe-0',
    appId: 'fresh',
    version: '99',
    createdAt: '2026-10-08T12:00:00Z',
  });
  const after = f.run(registerWorkspaceState);
  assert.notEqual(after, before);
  assert.equal(establishedStateFields(after), f.run(legacyState));
  assert.ok(after.includes('fresh'));
});

test('workspace facts are opt-in and reuse the publication read without scanning report history', (t) => {
  const f = fixture(t);
  const publications = t.mock.method(f.store, 'all');
  const queries = t.mock.method(f.store.db, 'prepare');
  const { applicationFacts, lineStatuses, validationPolicyEnabled, ...ordinary } = JSON.parse(
    f.run(registerWorkspaceState, 'viewer', { applicationFacts: '1' }),
  );
  assert.equal(
    publications.mock.calls.filter(({ arguments: [kind] }) => kind === 'publication').length,
    1,
  );
  assert.equal(
    queries.mock.calls.some(({ arguments: [sql] }) => /\breport_history\b/i.test(sql)),
    false,
  );
  assert.equal(
    queries.mock.calls.filter(
      ({ arguments: [sql] }) =>
        sql.includes('AS assignmentCount') && sql.includes('JOIN report_index'),
    ).length,
    1,
  );
  assert.equal(validationPolicyEnabled, false);
  assert.equal(JSON.stringify(ordinary), f.run(legacyState, 'viewer'));
  assert.deepEqual(
    lineStatuses['recipe-0'].map(({ purpose, intuneVersion, assignedVersion, behindSince }) => ({
      purpose,
      intuneVersion,
      assignedVersion,
      behindSince,
    })),
    [
      { purpose: 'install', intuneVersion: '7', assignedVersion: null, behindSince: null },
      { purpose: 'update', intuneVersion: '6', assignedVersion: null, behindSince: null },
    ],
  );
  assert.deepEqual(applicationFacts['recipe-0'].intune, [
    { purpose: 'install', uploadedVersion: '7' },
    { purpose: 'update', uploadedVersion: '6' },
  ]);
});

test('workspace reference includes notice state and still rejects an unrelated serialized field change', (t) => {
  const f = fixture(t);
  const initial = f.run(registerWorkspaceState);
  assert.equal(JSON.parse(initial).runningAppSettings.notice, true);
  f.store.put('runningAppPolicy', {
    id: f.tenant.id,
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    revision: 1,
    noticeDismissedAt: '2026-10-08T12:00:00Z',
  });
  const dismissed = f.run(registerWorkspaceState);
  assert.equal(JSON.parse(dismissed).runningAppSettings.notice, false);
  assert.equal(establishedStateFields(dismissed), f.run(legacyState));
  const mutated = f.run((scoped, deps) =>
    registerWorkspaceState(scoped, {
      ...deps,
      safeTenant: (tenant) => ({ ...deps.safeTenant(tenant), name: 'Unrelated changed name' }),
    }),
  );
  assert.throws(
    () => assert.equal(establishedStateFields(mutated), f.run(legacyState)),
    assert.AssertionError,
  );
});
