import test from 'node:test';
import assert from 'node:assert/strict';
import { Attention } from '../server/attention.js';
import { fixture, now, at } from './content-delivery-fixture.js';
import { desiredSnapshotFixture } from './desired-configuration-fixture.js';

test('M5 a deleted installer-family predecessor keeps only its known target in scope', (t) => {
  const f = fixture(t);
  f.recipe('r');
  f.recipe('r1');
  const deleted = f.pub('deleted', 'r', 1, { deletedAt: at });
  const target = f.pub('target', 'r', 2, { appId: deleted.appId });
  const plain = f.pub('plain', 'r', 3);
  f.pub('head', 'r', 4);
  f.pub('dependent', 'r1', 1, { installerFamilySupersedes: [deleted.id] });
  f.inventory(
    f.store.all('publication').map((p) => ({
      id: p.appId,
      assignmentKnown: true,
      assigned: false,
    })),
  );
  const view = f.model.view(f.tenant);
  assert.equal(view.rows.find((r) => r.publicationId === target.id).delivering, true);
  assert.equal(view.rows.find((r) => r.publicationId === plain.id).delivering, false);
  assert.equal(view.counts.attention, 3);
});

test('M10 production-sized Home and Content reads project only live relationship targets', async (t) => {
  const f = fixture(t),
    apps = [];
  let clock = now();
  const readNow = () => clock;
  f.store.now = f.model.now = f.model.worker.now = readNow;
  for (let r = 0; r < 13; r++) {
    f.recipe('r' + r);
    for (let v = 0; v < 7; v++) {
      const pub = f.pub(`${r}-${v}`, 'r' + r, v);
      apps.push({ id: pub.appId, assignmentKnown: true, assigned: false });
    }
  }
  f.inventory(apps);
  const relationship = {
    '@odata.type': '#microsoft.graph.mobileAppDependency',
    targetId: 'app-0-0',
    dependencyType: 'autoInstall',
  };
  const capture = desiredSnapshotFixture(t, f, { now, isolated: true });
  let liveSnapshotId;
  for (let i = 0; i < 1300; i++) {
    const appId = i === 0 ? 'app-1-6' : 'retired-' + i;
    const base = { id: 'history-' + i, tenantId: f.tenant.id, directoryId: f.tenant.directoryId };
    if (i)
      f.store.put('publication', {
        id: 'retired-publication',
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        recipeId: 'r1',
        appId,
      });
    const snapshot = await capture(appId, [relationship]);
    if (i) f.store.remove('publication', 'retired-publication');
    else liveSnapshotId = snapshot.id;
    f.store.put('versionTransition', {
      ...base,
      sourceAppId: appId,
      configurationSnapshot: { sourceRelationships: [relationship] },
      steps: [{ kind: 'relationships', appId, before: [], desired: [relationship] }],
    });
    f.store.put('profileDependencies', {
      ...base,
      enabled: true,
      recipeId: i === 0 ? 'r1' : 'retired-' + i,
      dependencies: [{ appId: 'app-0-0', mode: 'autoInstall' }],
    });
  }
  const all = f.store.all.bind(f.store);
  let transitionReads = 0;
  f.store.all = (kind, tenant) => {
    // Home has a separate existing transition-attention pass. Content must not add a scan.
    if (kind === 'versionTransition') transitionReads++;
    assert.ok(
      !['desiredSnapshot', 'profileDependencies'].includes(kind),
      'relationship views must not hydrate ' + kind,
    );
    return all(kind, tenant);
  };
  const prepare = f.store.db.prepare.bind(f.store.db),
    reads = [];
  f.store.db.prepare = (sql) => {
    const statement = prepare(sql);
    if (/kind='(?:desiredSnapshot|versionTransition|profileDependencies)'/.test(sql)) {
      const query = statement.all.bind(statement);
      statement.all = (...args) => {
        const result = query(...args);
        if (sql.includes("kind='desiredSnapshot'")) {
          const plan = prepare('EXPLAIN QUERY PLAN ' + sql).all(...args);
          assert.ok(
            plan.some((row) => /SEARCH s USING INDEX content_snapshot_latest/.test(row.detail)),
            'snapshot reads must search the newest-per-app index',
          );
        }
        assert.ok(
          result.every((row) => !('body' in row)),
          'raw retained bodies were returned',
        );
        assert.ok(result.length <= 3, 'retired sources must be excluded by the query');
        reads.push({ sql, rows: result.length });
        return result;
      };
    }
    return statement;
  };
  const attention = new Attention(f.store, { contentRefresh: f.model, now: readNow });
  assert.equal(
    attention.forTenant(f.tenant.id).find((item) => item.kind === 'contentRefresh').detail,
    '14 publications across 13 applications have older detection or update eligibility logic.',
  );
  assert.equal(transitionReads, 1);
  const firstReads = reads.length;
  assert.ok(firstReads >= 3);
  assert.equal(f.model.view(f.tenant).counts.attention, 14);
  assert.equal(transitionReads, 1);
  assert.equal(reads.length, firstReads, 'same-pass reads must reuse relationship projections');
  clock++;
  assert.equal(f.model.view(f.tenant).counts.attention, 14);
  assert.equal(reads.length, firstReads, 'a clock tick stays within the short projection TTL');
  // Store revisions invalidate the cache without requiring an elapsed wall-clock interval.
  for (const kind of ['desiredSnapshot', 'versionTransition', 'profileDependencies'])
    f.store.remove(kind, kind === 'desiredSnapshot' ? liveSnapshotId : 'history-0');
  assert.equal(f.model.view(f.tenant).counts.attention, 13);
  assert.equal(reads.length, firstReads * 2);
});
