import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, now } from './content-delivery-fixture.js';
import { desiredSnapshotFixture } from './desired-configuration-fixture.js';

test('views keep relationship reads bounded with thousands of publications and builds', (t) => {
  const f = fixture(t);
  f.recipe('r');
  f.recipe('r1');
  const target = f.pub('target', 'r', 1);
  const plain = f.pub('plain', 'r', 2);
  f.pub('head', 'r', 3);
  const dependent = f.pub('dependent', 'r1', 1, {
    dependencyConfiguration: {
      enabled: true,
      directoryId: f.tenant.directoryId,
      dependencies: [{ appId: target.appId }],
    },
  });
  // A relationship source need not have an assessment or belong to the viewed recipe.
  f.store.remove('contentAssessment', dependent.id);
  f.store.transaction(() => {
    for (let i = 0; i < 3000; i++) {
      const id = 'historical-' + i;
      f.store.put('publication', {
        id,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        recipeId: 'unassessed-' + i,
        appId: 'app-' + id,
        buildId: id,
      });
      f.store.put('build', { id, tenantId: f.tenant.id, recipeId: 'unassessed-' + i });
    }
  });
  f.inventory([
    { id: target.appId, assigned: false, assignmentKnown: true },
    { id: plain.appId, assigned: false, assignmentKnown: true },
  ]);
  const all = f.store.all.bind(f.store);
  f.store.all = (kind, tenant) => {
    assert.ok(!['publication', 'build'].includes(kind), 'unbounded ' + kind + ' read');
    return all(kind, tenant);
  };
  const prepare = f.store.db.prepare.bind(f.store.db);
  f.store.db.prepare = (sql) => {
    const statement = prepare(sql);
    if (
      /SELECT body FROM records(?: INDEXED BY \w+)? WHERE kind='(?:publication|build)'/.test(sql)
    ) {
      const read = statement.all.bind(statement);
      statement.all = (...args) => {
        const rows = read(...args);
        assert.ok(rows.length <= 3, 'unbounded publication/build body projection');
        return rows;
      };
    }
    return statement;
  };
  for (const recipeId of ['r', undefined]) {
    const view = f.model.view(f.tenant, recipeId);
    assert.equal(view.rows.length, 3);
    assert.equal(view.rows.find((r) => r.publicationId === target.id).delivering, true);
    assert.equal(view.rows.find((r) => r.publicationId === plain.id).delivering, false);
    assert.equal(view.counts.attention, 2);
  }
});

test('unrepresentable live relationship targets stay unknown and inactive sources do not count', async (t) => {
  const f = fixture(t);
  f.recipe('r');
  f.recipe('r1');
  const old = f.pub('old', 'r', 1);
  f.pub('head', 'r', 2);
  const source = f.pub('source', 'r1', 1);
  f.inventory([{ id: old.appId, assigned: false, assignmentKnown: true }]);
  const snapshot = await desiredSnapshotFixture(t, f, { now })(source.appId, [
    { '@odata.type': '#unknown.relationship' },
  ]);
  assert.equal(snapshot.live.unavailable.dependencies, undefined);
  assert.equal(snapshot.live.raw.dependencies[0]['@odata.type'], '#unknown.relationship');
  const delivering = () =>
    f.model.view(f.tenant, 'r').rows.find((row) => row.publicationId === old.id).delivering;
  assert.equal(delivering(), true);
  f.store.put('publication', { ...source, directoryId: 'other' });
  assert.equal(delivering(), false);
  f.store.put('publication', { ...source, deletedAt: '2026-10-10T12:00:00Z' });
  assert.equal(delivering(), false);
});

test('installer-family publication links resolve by key and missing targets remain unknown', (t) => {
  const f = fixture(t);
  f.recipe('r');
  f.recipe('r1');
  const old = f.pub('old', 'r', 1);
  const plain = f.pub('plain', 'r', 2);
  f.pub('head', 'r', 3);
  const source = f.pub('source', 'r1', 1, { installerFamilySupersedes: [old.id] });
  f.inventory([
    { id: old.appId, assigned: false, assignmentKnown: true },
    { id: plain.appId, assigned: false, assignmentKnown: true },
  ]);
  const rows = () =>
    Object.fromEntries(
      f.model.view(f.tenant, 'r').rows.map((row) => [row.publicationId, row.delivering]),
    );
  assert.deepEqual(rows(), { old: true, plain: false, head: true });
  f.store.put('publication', {
    ...source,
    installerFamilySupersedes: ['unresolved-publication-id'],
  });
  assert.deepEqual(rows(), { old: true, plain: true, head: true });
});
