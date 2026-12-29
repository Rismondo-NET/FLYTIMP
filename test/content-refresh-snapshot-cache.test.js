import test from 'node:test';
import assert from 'node:assert/strict';
import { Attention } from '../server/attention.js';
import { fixture, now } from './content-delivery-fixture.js';
import { desiredSnapshotFixture } from './desired-configuration-fixture.js';

for (const missing of [1, 4, 5])
  test(`FIX7 F1b unavailable relationships after ${missing} inspections use the bounded captured evidence`, async (t) => {
    const f = fixture(t);
    f.recipe('r');
    f.recipe('r1');
    const target = f.pub('target', 'r', 1);
    const unrelated = f.pub('unrelated', 'r', 2);
    f.pub('head', 'r', 3);
    const source = f.pub('source', 'r1', 1);
    f.inventory(
      f.store
        .all('publication')
        .map((p) => ({ id: p.appId, assignmentKnown: true, assigned: false })),
    );
    const capture = desiredSnapshotFixture(t, f, { now });
    await capture(
      source.appId,
      [
        {
          '@odata.type': '#microsoft.graph.mobileAppDependency',
          targetId: target.appId,
          dependencyType: 'autoInstall',
        },
      ],
      { time: now() - 10 },
    );
    for (let i = 0; i < missing; i++) {
      const snapshot = await capture(source.appId, [], { time: now() - 9 + i, unavailable: true });
      assert.equal(snapshot.live.unavailable.dependencies.status, 403);
    }
    const rows = f.model.view(f.tenant).rows;
    assert.equal(rows.find((r) => r.publicationId === target.id).delivering, true);
    assert.equal(
      rows.find((r) => r.publicationId === unrelated.id).delivering,
      missing === 5,
      'the sixth snapshot is outside the bound, so unknown targets keep all live publications',
    );
  });

test('FIX7 F1b a newer captured empty snapshot supersedes positive evidence even after a failed inspection', async (t) => {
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
  const capture = desiredSnapshotFixture(t, f, { now });
  await capture(source.appId, [{ targetId: target.appId }], { time: now() - 2 });
  await capture(source.appId, [], { time: now() - 1 });
  await capture(source.appId, [], { unavailable: true });
  assert.equal(
    f.model.view(f.tenant).rows.find((r) => r.publicationId === target.id).delivering,
    false,
  );
});

test('FIX7 F1b unknown targets from an inactive snapshot source do not propagate delivery', async (t) => {
  const f = fixture(t);
  f.recipe('r');
  const old = f.pub('old', 'r', 1);
  f.pub('head', 'r', 2);
  f.inventory(
    f.store
      .all('publication')
      .map((p) => ({ id: p.appId, assignmentKnown: true, assigned: false })),
  );
  await desiredSnapshotFixture(t, f, { now })(old.appId, [], { unavailable: true });
  assert.equal(
    f.model.view(f.tenant).rows.find((r) => r.publicationId === old.id).delivering,
    false,
  );
});

for (const timestamp of ['createdAt', 'collectedAt', 'updatedAt'])
  test(`F4 newest ${timestamp} snapshot wins, with insertion order breaking timestamp ties`, async (t) => {
    const f = fixture(t);
    f.recipe('r');
    f.recipe('r1');
    const target = f.pub('target', 'r', 1);
    f.pub('head', 'r', 2);
    const source = f.pub('source', 'r1', 1);
    f.inventory(
      f.store
        .all('publication')
        .map((p) => ({ id: p.appId, assigned: false, assignmentKnown: true })),
    );
    const capture = desiredSnapshotFixture(t, f, { now });
    const snapshot = async (time, relationships) => {
      const captured = await capture(source.appId, relationships, { time });
      // Exercise timestamp fallbacks on writer output from older retained formats.
      if (timestamp !== 'createdAt') delete captured.createdAt;
      if (timestamp === 'updatedAt') delete captured.live.collectedAt;
      const previousNow = f.store.now;
      f.store.now = () => time;
      try {
        return f.store.put('desiredSnapshot', captured);
      } finally {
        f.store.now = previousNow;
      }
    };
    await snapshot(now() - 1, [{ targetId: target.appId }]);
    await snapshot(now(), [{ targetId: target.appId }]);
    const newest = await snapshot(now(), []);
    assert.equal(
      f.model.view(f.tenant).rows.find((r) => r.publicationId === target.id).delivering,
      false,
    );
    f.store.remove('desiredSnapshot', newest.id);
    assert.equal(
      f.model.view(f.tenant).rows.find((r) => r.publicationId === target.id).delivering,
      true,
    );
  });

test('F4 inventory becomes usable during the TTL without retaining targets from an unknown source', async (t) => {
  const f = fixture(t);
  f.recipe('r');
  f.recipe('r1');
  const target = f.pub('target', 'r', 1);
  f.pub('head', 'r', 2);
  const source = f.pub('source', 'r1', 1);
  await desiredSnapshotFixture(t, f, { now })(source.appId, [{ targetId: target.appId }]);
  f.pub('source-head', 'r1', 2);
  let clock = now();
  f.model.now = () => clock;
  f.inventory(
    f.store
      .all('publication')
      .map((p) => ({ id: p.appId, assigned: false, assignmentKnown: true })),
    { checkedAt: new Date(clock + 300001).toISOString() },
  );
  const delivered = () =>
    f.model.view(f.tenant).rows.find((r) => r.publicationId === target.id).delivering;
  assert.equal(delivered(), true);
  clock++;
  assert.equal(delivered(), false, 'freshness invalidates the relationship cache before its TTL');
});

test('F4 Home reads at most one captured relationship payload per live app and reuses projections across clock ticks', async (t) => {
  const f = fixture(t);
  let clock = now();
  const readNow = () => clock;
  f.store.now = f.model.now = f.model.worker.now = readNow;
  const pubs = [];
  for (let r = 0; r < 13; r++) {
    f.recipe('r' + r);
    for (let v = 0; v < 7; v++) pubs.push(f.pub(`${r}-${v}`, 'r' + r, v));
  }
  f.inventory(pubs.map((p) => ({ id: p.appId, assignmentKnown: true, assigned: false })));
  const capture = desiredSnapshotFixture(t, f, { now, isolated: true });
  let snapshot;
  for (const pub of pubs)
    for (let i = 0; i < 30; i++)
      snapshot = await capture(pub.appId, i === 29 ? [] : [{ targetId: 'app-0-0' }], {
        time: clock - (30 - i) * 1000,
      });
  // Instrument the relationship array the writer actually emitted, rather than a private key.
  const rawKey = Object.entries(snapshot.live.raw).find(
    ([key, value]) =>
      Array.isArray(value) &&
      snapshot.live.unavailable[key] === undefined &&
      f.store
        .all('desiredSnapshot')
        .some((s) => s.live.raw[key]?.some?.((row) => row.targetId === 'app-0-0')),
  )[0];
  let snapshotsRead = 0;
  f.store.db.function('count_snapshot', (body) => {
    snapshotsRead++;
    return body;
  });
  const prepare = f.store.db.prepare.bind(f.store.db);
  f.store.db.prepare = (sql) =>
    prepare(
      sql.replace(
        `json_each(r.body,'$.live.raw.${rawKey}')`,
        `json_each(count_snapshot(r.body),'$.live.raw.${rawKey}')`,
      ),
    );
  const attention = new Attention(f.store, { contentRefresh: f.model, now: readNow });
  const home = () => attention.forTenant(f.tenant.id).find((r) => r.kind === 'contentRefresh');
  home();
  assert.equal(snapshotsRead, pubs.length, 'only one relationship payload per app is examined');
  assert.equal(
    f.model.view(f.tenant).counts.attention,
    13,
    'older retained relationships cannot override the newest empty snapshot',
  );
  clock++;
  home();
  assert.equal(snapshotsRead, pubs.length, 'moving clock still hits the cache');
  clock += 30000;
  home();
  assert.equal(snapshotsRead, pubs.length * 2, 'short injected-clock TTL expires');
  clock -= 60000;
  home();
  assert.equal(snapshotsRead, pubs.length * 3, 'clock rollback refreshes projections');
  await capture('app-1-6', [{ targetId: 'app-0-0' }], { time: now() + 1 });
  assert.equal(
    f.model.view(f.tenant).counts.attention,
    14,
    'same-clock store revisions invalidate immediately',
  );
  assert.equal(snapshotsRead, pubs.length * 4);
  f.store.put('inventory', {
    ...f.store.get('inventory', f.tenant.id),
    checkedAt: new Date(clock - 86400001).toISOString(),
  });
  assert.equal(
    f.model.view(f.tenant).rows.filter((r) => r.delivering).length,
    91,
    'freshness is checked outside the relationship cache',
  );
});
