import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, at, now } from './content-delivery-fixture.js';
import { desiredSnapshotFixture } from './desired-configuration-fixture.js';
import { Attention } from '../server/attention.js';

for (const alternatePlan of [false, true])
  test(`FIX7 F3 tied legacy and current-directory heads agree${alternatePlan ? ' using tenant_records' : ''}`, (t) => {
    const f = fixture(t);
    f.recipe('r');
    f.recipe('r1');
    const targets = [f.pub('target-a', 'r', 1), f.pub('target-b', 'r', 2)];
    f.pub('head', 'r', 3);
    f.pub('source-a', 'r1', 1, {
      createdAt: at,
      dependencyConfiguration: { enabled: true, dependencies: [{ appId: targets[0].appId }] },
    });

    f.pub('source-b', 'r1', 2, {
      createdAt: at,
      directoryId: undefined,
      handover: { supersedes: targets[1].appId },
    });
    f.store.put('contentAssessment', {
      ...f.store.get('contentAssessment', 'source-b'),
      directoryId: f.tenant.directoryId,
    });
    f.inventory(
      f.store
        .all('publication')
        .map((p) => ({ id: p.appId, assignmentKnown: true, assigned: false })),
    );
    if (alternatePlan) {
      const prepare = f.store.db.prepare.bind(f.store.db);
      f.store.db.prepare = (sql) => {
        if (sql.startsWith("SELECT body FROM records WHERE kind='publication'")) {
          sql = sql.replace('FROM records', 'FROM records INDEXED BY tenant_records');
          const plan = prepare('EXPLAIN QUERY PLAN ' + sql).all(f.tenant.id, 'r1');
          assert.ok(plan.some((row) => row.detail.includes('USING INDEX tenant_records')));
        }
        return prepare(sql);
      };
    }
    const view = f.model.view(f.tenant);
    assert.deepEqual(
      Object.fromEntries(
        view.rows.filter((r) => r.recipeId === 'r1').map((r) => [r.publicationId, r.delivering]),
      ),
      { 'source-a': false, 'source-b': true },
    );
    assert.deepEqual(
      Object.fromEntries(
        view.rows.filter((r) => r.recipeId === 'r').map((r) => [r.publicationId, r.delivering]),
      ),
      { 'target-a': false, 'target-b': true, head: true },
    );
  });

test('F2 parent-direction snapshots use the referencing parent assignment state', async (t) => {
  const f = fixture(t);
  f.recipe('r');
  f.recipe('r1');
  const runtime = f.pub('runtime', 'r', 1);
  f.pub('runtime-head', 'r', 2);
  const parent = f.pub('parent', 'r1', 1);
  f.pub('parent-head', 'r1', 2);
  const capture = desiredSnapshotFixture(t, f, { now });
  await capture(runtime.appId, [{ targetType: 'parent', targetId: parent.appId }]);
  const delivered = () =>
    f.model.view(f.tenant, 'r').rows.find((r) => r.publicationId === runtime.id).delivering;
  for (const assigned of [false, true]) {
    f.inventory(
      f.store.all('publication').map((p) => ({
        id: p.appId,
        assignmentKnown: true,
        assigned: assigned && p.id === parent.id,
      })),
    );
    assert.equal(delivered(), assigned);
  }
  f.inventory(
    f.store
      .all('publication')
      .map((p) => ({ id: p.appId, assignmentKnown: true, assigned: false })),
  );
  await capture(runtime.appId, [{ targetType: 'parent', targetId: 'uncaptured-parent' }]);
  assert.equal(delivered(), true, 'uncaptured parent assignment state is unknown');
});

test('F2 supersedePrevious v1..v5 handovers deliver only the head and its immediate predecessor', (t) => {
  const f = fixture(t);
  f.recipe('r');
  const pubs = Array.from({ length: 5 }, (_, i) =>
    f.pub('v' + (i + 1), 'r', i + 1, i ? { handover: { supersedes: 'app-v' + i } } : {}),
  );
  f.store.put('subscription', {
    id: 'customer:r',
    tenantId: f.tenant.id,
    recipeId: 'r',
    supersedePrevious: true,
  });
  f.inventory(pubs.map((p, i) => ({ id: p.appId, assignmentKnown: true, assigned: i === 4 })));
  const view = () => f.model.view(f.tenant);
  assert.deepEqual(Object.fromEntries(view().rows.map((r) => [r.publicationId, r.delivering])), {
    v1: false,
    v2: false,
    v3: false,
    v4: true,
    v5: true,
  });
  assert.equal(view().counts.attention, 2);
  f.store.remove('inventory', f.tenant.id);
  assert.ok(
    view().rows.every((r) => r.delivering),
    'unknown inventory conservatively keeps every version',
  );
});

for (const source of ['publication', 'handover', 'installer-family', 'transition', 'snapshot'])
  test(`F2 ${source} targets need an independently delivering source, including cross-profile reads`, async (t) => {
    const f = fixture(t);
    f.recipe('r');
    f.recipe('r1');
    const target = f.pub('runtime', 'r', 1);
    f.pub('runtime-head', 'r', 2);
    const dependent = f.pub('dependent', 'r1', 1);
    f.pub('dependent-head', 'r1', 2, { handover: { supersedes: dependent.appId } });
    const dependencies = [{ appId: target.appId, mode: 'autoInstall' }];
    const link = {
      targetId: target.appId,
      '@odata.type': '#microsoft.graph.mobileAppDependency',
      dependencyType: 'autoInstall',
    };
    if (source === 'publication')
      f.store.put('publication', {
        ...dependent,
        dependencyConfiguration: { enabled: true, dependencies },
      });
    if (source === 'handover')
      f.store.put('publication', { ...dependent, handover: { supersedes: target.appId } });
    if (source === 'installer-family')
      f.store.put('publication', { ...dependent, installerFamilySupersedes: [target.id] });
    if (source === 'transition')
      f.store.put('versionTransition', {
        id: 'transition',
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        sourceAppId: dependent.appId,
        configurationSnapshot: { sourceRelationships: [link] },
        steps: [{ kind: 'relationships', appId: dependent.appId, before: [link], desired: [link] }],
      });
    if (source === 'snapshot') await desiredSnapshotFixture(t, f, { now })(dependent.appId, [link]);
    const inventory = (assigned) =>
      f.inventory(
        f.store.all('publication').map((p) => ({
          id: p.appId,
          assignmentKnown: true,
          assigned: assigned && p.id === dependent.id,
        })),
      );
    const delivered = () =>
      f.model.view(f.tenant, 'r').rows.find((r) => r.publicationId === target.id).delivering;
    inventory(false);
    assert.equal(
      f.model.view(f.tenant, 'r1').rows.find((r) => r.publicationId === dependent.id).delivering,
      true,
      'dependent is itself a supersedence target',
    );
    assert.equal(delivered(), false, 'a target cannot propagate delivery to its dependencies');
    inventory(true);
    assert.equal(delivered(), true, 'an assigned source keeps its immediate target delivering');
    inventory(false);
    f.store.put('subscription', {
      id: 'customer:r1',
      tenantId: f.tenant.id,
      recipeId: 'r1',
      inheritanceSources: { install: dependent.id },
    });
    assert.equal(delivered(), true, 'a reviewed inheritance source independently delivers');
    f.inventory([], { complete: false });
    assert.equal(delivered(), true, 'unknown source assignment state stays delivering');
  });

test('FIX7 F1 an inspected portal dependency keeps an older unassigned runtime in Home and refresh scope', async (t) => {
  const f = fixture(t);
  f.recipe('r');
  f.recipe('r1');
  const runtime = f.pub('runtime-v1', 'r', 1);
  const unrelated = f.pub('runtime-v2', 'r', 2);
  f.pub('runtime-v3', 'r', 3);
  const dependent = f.pub('dependent-head', 'r1', 1);
  f.inventory(
    f.store
      .all('publication')
      .map((p) => ({ id: p.appId, assignmentKnown: true, assigned: false })),
  );
  const capture = desiredSnapshotFixture(t, f, { now });
  const snapshot = await capture(dependent.appId, [
    {
      '@odata.type': '#microsoft.graph.mobileAppDependency',
      targetId: runtime.appId,
      dependencyType: 'autoInstall',
    },
  ]);
  // Read the actual stored writer output: a reader using a private raw key loses this target.
  const stored = f.store.get('desiredSnapshot', snapshot.id, f.tenant.id);
  assert.ok(
    Object.values(stored.live.raw).some(
      (value) => Array.isArray(value) && value.some((row) => row.targetId === runtime.appId),
    ),
  );
  assert.equal(
    f.model.view(f.tenant, 'r').rows.find((r) => r.publicationId === runtime.id).delivering,
    true,
  );
  assert.equal(
    f.model.view(f.tenant, 'r').rows.find((r) => r.publicationId === unrelated.id).delivering,
    false,
    'captured evidence identifies the runtime target rather than leaving every target unknown',
  );
  assert.equal(f.model.view(f.tenant).counts.attention, 3);
  const home = new Attention(f.store, { contentRefresh: f.model, now })
    .forTenant(f.tenant.id)
    .find((row) => row.kind === 'contentRefresh');
  assert.match(home.detail, /3 publications/);
});

test('FIX7 F1 snapshot outgoing targets ignore rows belonging to another source app', async (t) => {
  const f = fixture(t);
  f.recipe('r');
  f.recipe('r1');
  const target = f.pub('target', 'r', 1);
  f.pub('head', 'r', 2);
  const source = f.pub('source', 'r1', 1);
  f.inventory(
    f.store
      .all('publication')
      .map((p) => ({ id: p.appId, assignmentKnown: true, assigned: false })),
  );
  await desiredSnapshotFixture(t, f, { now })(source.appId, [
    {
      '@odata.type': '#microsoft.graph.mobileAppDependency',
      sourceId: 'unrelated-source',
      targetId: target.appId,
      dependencyType: 'autoInstall',
    },
  ]);
  assert.equal(
    f.model.view(f.tenant).rows.find((r) => r.publicationId === target.id).delivering,
    false,
  );
});
