import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, utimesSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Deployment } from '../server/deployment.js';
import { AssignmentInheritance, inheritedAssignments } from '../server/assignment-inheritance.js';
import { revisionHash } from '../server/package-revisions.js';
import { CleanupHistory, cleanupHistoryLimits } from '../server/cleanup-history.js';
import { Storage } from '../server/storage.js';
import { Removal } from '../server/removal.js';
import { RetentionRecovery } from '../server/retention-recovery.js';
import { RetentionRecoveryGraph, seedRetentionRecovery } from './retention-recovery-fixture.js';
import { profileRemovalPreview, removeProfile } from '../server/management-removal.js';
import { createApplication } from '../server/index.js';
import { passwordHash } from '../server/security.js';
import { recordKinds, volatileRecordKinds } from '../server/record-kinds.js';
import { tempDir } from './temp.js';

const day = 86400000,
  fixed = Date.parse('2026-10-02T12:00:00Z');
async function fixture(t, options = {}) {
  let ms = fixed;
  const now = () => ms,
    dataDir = tempDir('cleanup-history-'),
    store = new Store(join(dataDir, 'factory.sqlite'), { now }),
    graph = new RetentionRecoveryGraph(),
    worker = { busy: false, deployment: { locks: new Set() } },
    storage = new Storage(store, worker, dataDir, {
      now,
      disk: () => ({ bavail: 500 * 1024 ** 3, bsize: 1 }),
    }),
    removal = new Removal(store, graph, worker, storage),
    r = new RetentionRecovery(store, graph, worker, storage, removal, { now }),
    logs = [],
    history = new CleanupHistory(store, {
      ...options,
      now,
      logger: { error: (s) => logs.push(s) },
    });
  await history.ready;
  t.after(() => store.close());
  const seed = seedRetentionRecovery({ store, dataDir, graph }, 'customer');
  for (const p of seed.pubs)
    Object.assign(graph.appsByTenant.get('customer:' + p.appId), {
      publishingState: 'published',
      committedContentVersion: '1',
    });
  return {
    store,
    graph,
    storage,
    removal,
    worker,
    r,
    history,
    dataDir,
    ...seed,
    now,
    logs,
    advance: (n = 1) => (ms += n),
  };
}
const entry = (extra = {}) => ({
  tenantId: 'customer',
  kind: 'local-files',
  outcome: 'deleted',
  buildId: 'b',
  applicationName: 'App',
  bytes: 17,
  actor: 'operator',
  automatic: false,
  ...extra,
});

test('the journal is immutable, size bounded, age bounded and survives a reopened database', async (t) => {
  const c = await fixture(t, { days: 2, itemsPerCustomer: 3 });
  assert.ok(recordKinds.has('cleanupHistory'));
  assert.ok(
    volatileRecordKinds.has('cleanupHistory'),
    'runtime journal is excluded from release configuration hashes, not backups',
  );
  for (let i = 0; i < 5; i++) {
    c.history.record(entry({ buildId: 'b' + i }));
    c.advance();
  }
  assert.equal(c.store.all('cleanupHistory', 'customer').length, 3);
  c.history.record(entry({ buildId: 'b4', bytes: 999, applicationName: 'Changed name' }));
  assert.equal(c.history.list(c.tenant).entries.find((r) => r.buildId === 'b4').bytes, 17);
  c.history.record(entry({ tenantId: 'other', buildId: 'other' }));
  const copy = join(c.dataDir, 'backup.sqlite');
  c.store.db.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`);
  const backup = new Store(copy, { now: c.now });
  assert.equal(backup.all('cleanupHistory', 'customer').length, 3);
  backup.close();
  c.advance(3 * day);
  assert.equal(
    c.history.list(c.tenant).entries.length,
    0,
    'expired rows are invisible even before maintenance',
  );
  c.history.prune();
  assert.equal(c.store.all('cleanupHistory').length, 0);
});

test('indexed keyset pages, filters and period totals never load legacy record kinds', async (t) => {
  const c = await fixture(t);
  for (let i = 0; i < 6; i++)
    c.history.record(
      entry({
        buildId: 'b' + i,
        recipeId: i % 2 ? 'app-2' : c.recipe.id,
        outcome: i === 5 ? 'failed' : 'deleted',
      }),
    );
  c.history.record(
    entry({ tenantId: 'other', buildId: 'secret', applicationName: 'Other customer' }),
  );
  const all = c.store.all;
  c.store.all = () => {
    throw Error('History requests must not scan record kinds');
  };
  const seen = new Set();
  let cursor;
  do {
    const data = c.history.list(c.tenant, { limit: '2', ...(cursor ? { cursor } : {}) });
    assert.equal(data.summary.total, 6);
    assert.equal(data.summary.bytes, 5 * 17);
    for (const row of data.entries) {
      assert.ok(!seen.has(row.id));
      seen.add(row.id);
      assert.equal(row.tenantId, 'customer');
    }
    cursor = data.nextCursor;
  } while (cursor);
  assert.equal(seen.size, 6, 'same-timestamp entries have no duplicates or gaps');
  assert.equal(c.history.list(c.tenant, { outcome: 'failed' }).summary.total, 1);
  assert.equal(c.history.list(c.tenant, { application: 'app-2' }).summary.total, 3);
  assert.equal(c.history.list(c.tenant, { kind: 'intune-app' }).summary.total, 0);
  assert.equal(
    c.history.list(c.tenant, { from: '2026-10-01T00:00:00Z', to: '2026-10-01T23:59:59Z' }).summary
      .total,
    0,
  );
  assert.throws(() => c.history.list(c.tenant, { cursor: 'junk' }), /cursor/);
  assert.throws(() => c.history.list(c.tenant, { limit: '101' }));
  assert.throws(
    () => c.history.list(c.tenant, { from: '2026-10-03T00:00:00Z', to: '2026-10-02T00:00:00Z' }),
    /start time/,
  );
  const plan = c.store.db
    .prepare(
      "EXPLAIN QUERY PLAN SELECT body FROM records WHERE kind='cleanupHistory' AND tenant=? AND json_extract(body,'$.at')>=? ORDER BY json_extract(body,'$.at') DESC,id DESC LIMIT 50",
    )
    .all('customer', '2026');
  assert.match(JSON.stringify(plan), /cleanup_history_time/);
  assert.doesNotMatch(JSON.stringify(plan), /TEMP B-TREE/);
  c.store.all = all;
});

test('non-deletions coalesce by normalized reason and rule across callers, with bounded counters', async (t) => {
  const c = await fixture(t);
  const attempt = entry({
    outcome: 'skipped',
    reason: '  Ｐｉｎｎｅｄ\n version  ',
    rule: '  Keep\tfiles ',
    sourceId: 'run-one',
  });
  c.history.record(attempt);
  const original = c.history.list(c.tenant).entries[0];
  c.advance(3600000);
  c.history.record({
    ...attempt,
    reason: 'Pinned version',
    rule: 'Keep files',
    sourceId: 'another-job',
    actor: 'scheduler',
    automatic: true,
  });
  let data = c.history.list(c.tenant);
  assert.equal(data.summary.total, 1);
  assert.equal(data.summary.occurrences, 2);
  assert.equal(data.entries[0].id, original.id);
  assert.equal(data.entries[0].firstSeenAt, original.at);
  assert.equal(data.entries[0].at, new Date(c.now()).toISOString());
  assert.equal(data.entries[0].actor, 'scheduler', 'metadata describes the last occurrence');
  c.history.record({ ...attempt, reason: 'In use' });
  c.history.record({ ...attempt, rule: 'Keep current version' });
  c.history.record({ ...attempt, outcome: 'failed', reason: 'Connection lost' });
  c.advance();
  c.history.record({ ...attempt, outcome: 'failed', reason: 'Connection lost', sourceId: 'retry' });
  c.history.record({ ...attempt, outcome: 'failed', reason: 'Access denied' });
  data = c.history.list(c.tenant);
  assert.equal(data.summary.total, 5);
  assert.equal(data.summary.occurrences, 7);
  assert.equal(data.summary.failed, 2);
  const failure = data.entries.find((r) => r.reason === 'Connection lost');
  c.store.put('cleanupHistory', { ...failure, occurrences: cleanupHistoryLimits.occurrences });
  c.history.record({ ...attempt, outcome: 'failed', reason: 'Connection lost' });
  assert.equal(
    c.history.list(c.tenant).entries.find((r) => r.reason === 'Connection lost').occurrences,
    cleanupHistoryLimits.occurrences,
  );
  c.history.record(entry({ buildId: 'deleted-once' }));
  c.advance();
  c.history.record(entry({ buildId: 'deleted-once' }));
  assert.equal(c.history.list(c.tenant, { outcome: 'deleted' }).summary.occurrences, 1);
  c.history.record({ ...attempt, reason: 'Error ＡＰＩ＿ＫＥＹ＝ＳＥＣＲＥＴ' });
  assert.doesNotMatch(JSON.stringify(c.history.list(c.tenant)), /ＳＥＣＲＥＴ|SECRET/);
});

test('100 protected packages across 48 hourly automatic cleans keep 100 skipped rows and all deleted history', async (t) => {
  const c = await fixture(t, { itemsPerCustomer: 400 });
  for (const build of c.builds) {
    c.store.remove('build', build.id);
    await fs.rm(join(build.packagePath, '..'), { recursive: true, force: true });
  }
  for (let i = 0; i < 300; i++) c.history.record(entry({ buildId: 'deleted-' + i }));
  const deletionIds = new Set(c.store.all('cleanupHistory').map((r) => r.id));
  for (let i = 0; i < 100; i++) {
    const dir = join(c.storage.root, 'protected-' + i);
    await fs.mkdir(dir);
    const packagePath = join(dir, 'app.intunewin');
    await fs.writeFile(packagePath, 'fixture');
    utimesSync(packagePath, new Date(c.now()), new Date(c.now()));
    utimesSync(dir, new Date(c.now()), new Date(c.now()));
    c.store.put('build', {
      ...c.builds[0],
      id: 'protected-' + i,
      packagePath,
      release: { version: String(i), architecture: 'x64' },
      pinned: true,
    });
  }
  c.storage.save({ ...c.storage.policy(), enabled: true, keepVersions: 1, maxAgeDays: 1 }, 'admin');
  let firstSeenAt;
  for (let run = 0; run < 48; run++) {
    c.advance(3600000);
    firstSeenAt ||= new Date(c.now()).toISOString();
    const result = await c.storage.automatic();
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.removed, []);
    assert.equal(c.store.all('cleanupHistory').length, 400);
  }
  const data = c.history.list(c.tenant, { outcome: 'skipped', limit: 100 });
  assert.equal(data.summary.total, 100);
  assert.equal(data.summary.occurrences, 4800);
  assert.ok(
    data.entries.every(
      (r) =>
        r.occurrences === 48 &&
        r.firstSeenAt === firstSeenAt &&
        r.at === new Date(c.now()).toISOString(),
    ),
  );
  assert.deepEqual(
    new Set(
      c.store
        .all('cleanupHistory')
        .filter((r) => r.outcome === 'deleted')
        .map((r) => r.id),
    ),
    deletionIds,
  );
  c.storage.disk = () => ({ bavail: 0, bsize: 1 });
  c.advance();
  await assert.rejects(c.storage.beforeBuild(), /Not enough disk space/);
  assert.ok(
    c.history
      .list(c.tenant, { outcome: 'skipped', limit: 100 })
      .entries.every((r) => r.occurrences === 49),
  );
});

test('indexed pruning limits non-deletions to 25 percent and evicts them before older deletions', async (t) => {
  const c = await fixture(t, { itemsPerCustomer: 8 });
  for (let i = 0; i < 6; i++) {
    c.history.record(entry({ buildId: 'deleted-' + i }));
    c.advance();
  }
  c.history.record(entry({ buildId: 'protected-a', outcome: 'skipped', reason: 'Pinned' }));
  c.advance();
  c.history.record(entry({ buildId: 'protected-b', outcome: 'failed', reason: 'Denied' }));
  c.advance();
  c.history.record(entry({ buildId: 'protected-a', outcome: 'skipped', reason: 'Pinned' }));
  c.advance();
  c.history.record(entry({ buildId: 'protected-c', outcome: 'skipped', reason: 'Pinned' }));
  let data = c.history.list(c.tenant);
  assert.equal(data.summary.total, 8);
  assert.equal(data.summary.deleted, 6);
  assert.equal(data.nonDeletedItemLimit, 2);
  assert.deepEqual(
    new Set(data.entries.filter((r) => r.outcome !== 'deleted').map((r) => r.buildId)),
    new Set(['protected-a', 'protected-c']),
  );
  c.history.record(entry({ tenantId: 'other', buildId: 'other', outcome: 'skipped' }));
  for (let i = 6; i < 8; i++) {
    c.advance();
    c.history.record(entry({ buildId: 'deleted-' + i }));
    assert.equal(c.history.list(c.tenant).summary.deleted, i + 1);
  }
  assert.equal(c.history.list(c.tenant).summary.skipped, 0);
  assert.equal(c.history.list({ id: 'other' }).summary.total, 1);
  c.advance();
  c.history.record(entry({ buildId: 'deleted-8' }));
  data = c.history.list(c.tenant);
  assert.equal(data.summary.total, 8);
  assert.ok(!data.entries.some((r) => r.buildId === 'deleted-0'));
  for (const [clause, index] of [
    ["<>'deleted'", 'cleanup_history_non_deleted'],
    ["='deleted'", 'cleanup_history_deleted'],
  ]) {
    const plan = c.store.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT json_extract(body,'$.at'),id FROM records WHERE kind='cleanupHistory' AND tenant=? AND json_extract(body,'$.outcome')${clause} ORDER BY json_extract(body,'$.at'),id LIMIT 1 OFFSET 1`,
      )
      .all(c.tenant.id);
    assert.match(JSON.stringify(plan), new RegExp(index));
    assert.doesNotMatch(JSON.stringify(plan), /TEMP B-TREE/);
  }
});

test('coalesced age bounds use last seen and expired observations restart their counters', async (t) => {
  const c = await fixture(t, { days: 2 });
  c.history.record(entry({ buildId: 'deletion' }));
  const attempt = entry({ buildId: 'protected', outcome: 'skipped', reason: 'Pinned' });
  c.history.record(attempt);
  const first = c.history.list(c.tenant, { outcome: 'skipped' }).entries[0];
  c.advance(day);
  c.history.record(attempt);
  c.advance(day + day / 2);
  c.history.prune();
  const data = c.history.list(c.tenant);
  assert.equal(data.summary.total, 1);
  assert.equal(data.entries[0].firstSeenAt, first.at);
  assert.equal(data.entries[0].occurrences, 2);
  c.advance(day);
  assert.equal(c.history.list(c.tenant).summary.total, 0);
  c.history.record(attempt);
  assert.equal(c.history.list(c.tenant).entries[0].occurrences, 1);
  assert.equal(c.history.list(c.tenant).entries[0].firstSeenAt, new Date(c.now()).toISOString());
});

test('older observation fields default safely and failed counter updates remain non-fatal', async (t) => {
  const c = await fixture(t);
  const attempt = entry({ outcome: 'failed', reason: 'Denied' });
  c.history.record(attempt);
  const saved = c.store.all('cleanupHistory')[0];
  const { occurrences: ignoredCount, firstSeenAt: ignoredTime, ...legacy } = saved;
  c.store.put('cleanupHistory', legacy);
  let row = c.history.list(c.tenant).entries[0];
  assert.equal(row.occurrences, 1);
  assert.equal(row.firstSeenAt, saved.at);
  c.advance();
  c.history.record(attempt);
  row = c.history.list(c.tenant).entries[0];
  assert.equal(row.occurrences, 2);
  assert.equal(row.firstSeenAt, saved.at);
  const put = c.store.put.bind(c.store);
  c.store.put = (kind, value) => {
    if (kind === 'cleanupHistory') throw Error('Update rejected');
    return put(kind, value);
  };
  c.advance();
  assert.equal(c.history.record(attempt), false);
  assert.equal(c.history.list(c.tenant).entries[0].occurrences, 2);
  assert.ok(c.logs.some((s) => s.includes('write failed')));
});

test('directory changes hide historical details and application choices without changing stored evidence', async (t) => {
  const c = await fixture(t);
  c.history.record(
    entry({
      recipeId: c.recipe.id,
      applicationName: 'Previous directory application',
      appId: 'previous-app-id',
      assignmentId: 'previous-assignment-id',
      reason: 'Previous directory details',
      kind: 'intune-assignment',
    }),
  );
  const original = c.history.list(c.tenant).entries[0];
  const changed = c.store.put('tenant', { ...c.tenant, directoryId: 'new-directory' });
  const data = c.history.list(changed);
  assert.equal(data.summary.total, 1);
  assert.equal(data.entries[0].id, original.id);
  assert.equal(data.entries[0].at, original.at);
  assert.match(data.entries[0].reason, /historical details are hidden/);
  assert.equal(data.entries[0].appId, '');
  assert.deepEqual(data.applications, []);
  assert.doesNotMatch(
    JSON.stringify(data),
    /previous-app-id|previous-assignment-id|Previous directory details|Previous directory application/,
  );
  assert.equal(c.history.list(changed, { application: c.recipe.id }).summary.total, 0);
  assert.equal(c.store.get('cleanupHistory', original.id).appId, 'previous-app-id');
});

test('backfill is bounded and idempotent; it uses confirmed items and scoped storage ownership only', async (t) => {
  const dataDir = tempDir('cleanup-backfill-'),
    store = new Store(join(dataDir, 'db.sqlite'), { now: () => fixed });
  t.after(() => store.close());
  store.put('tenant', { id: 'a', directoryId: 'dir-a' });
  store.put('build', {
    id: 'legacy-build',
    tenantId: 'a',
    recipeId: 'app',
    recipe: { name: 'Legacy app' },
    packagePath: 'artifacts/folder/package.intunewin',
    artifactsDeletedAt: new Date(fixed - day).toISOString(),
    artifactsDeletedBy: 'scheduler',
  });
  store.put('lifecycleJob', {
    id: 'legacy',
    tenantId: 'a',
    directoryId: 'dir-a',
    recipeId: 'app',
    kind: 'cleanup',
    actor: 'operator',
    policyRevision: 3,
    createdAt: new Date(fixed - 2 * day).toISOString(),
    finishedAt: new Date(fixed - day).toISOString(),
    entries: [
      { kind: 'local', buildId: 'legacy-build', status: 'completed', bytes: 21, version: '1' },
      { kind: 'intune', appId: 'legacy-app', status: 'completed', version: '1' },
      { kind: 'intune', appId: 'unconfirmed', status: 'running' },
    ],
  });
  store.put('build', {
    id: 'failed-build',
    tenantId: 'a',
    recipeId: 'app',
    packagePath: 'artifacts/failed-folder/package.intunewin',
  });
  store.put('storageRun', {
    id: 'last',
    at: new Date(fixed - day).toISOString(),
    removed: ['folder', 'unowned'],
    errors: [{ id: 'failed-folder', error: 'Access denied' }],
    reclaimedBytes: 999,
  });
  const history = new CleanupHistory(store, { now: () => fixed });
  await history.ready;
  await history.backfill();
  const data = history.list({ id: 'a', directoryId: 'dir-a' });
  assert.equal(
    data.entries.length,
    3,
    'storage and lifecycle records of the same deleted build are deduplicated',
  );
  assert.equal(data.summary.bytes, 21, 'run totals are never assigned to each item');
  assert.equal(data.summary.deleted, 2);
  assert.equal(data.summary.failed, 1);
  assert.equal(data.summary.occurrences, 3);
  assert.ok(data.entries.every((r) => r.legacy));
  assert.doesNotMatch(JSON.stringify(data.entries), /unowned|unconfirmed/);
  const bodies = store.all('cleanupHistory');
  store.remove('migration', 'cleanup-history-v1');
  await history.backfill();
  assert.deepEqual(store.all('cleanupHistory'), bodies);
  for (let i = 0; i < cleanupHistoryLimits.backfillJobs + 1; i++)
    store.put('lifecycleJob', {
      id: 'z' + String(i).padStart(4, '0'),
      tenantId: 'a',
      kind: 'cleanup',
      entries: [],
    });
  store.remove('migration', 'cleanup-history-v1');
  await history.backfill();
  assert.equal(
    store.get('migration', 'cleanup-history-v1').jobs,
    cleanupHistoryLimits.backfillJobs,
  );
});

test('manual local deletion records files and bytes with bookkeeping, shared references free bytes once', async (t) => {
  const c = await fixture(t),
    build = c.builds[0];
  const shared = c.store.put('build', { ...build, id: 'shared', tenantId: 'other' });
  let preview = await c.storage.previewBuild(build);
  await c.storage.removeBuild(build, { revision: preview.revision }, 'operator');
  let row = c.history.list(c.tenant).entries[0];
  assert.equal(row.bytes, 0);
  assert.equal(row.fileCount, 1);
  assert.deepEqual(row.files, ['app.intunewin']);
  assert.equal(row.rule, 'Manual');
  assert.equal(row.approval.actor, 'operator');
  assert.equal(row.approval.at, row.at);
  assert.ok(existsSync(build.packagePath));
  preview = await c.storage.previewBuild(shared);
  await c.storage.removeBuild(shared, { revision: preview.revision }, 'operator');
  row = c.history.list({ id: 'other' }).entries[0];
  assert.equal(row.bytes, 15);
  assert.equal(existsSync(build.packagePath), false);
  assert.equal(row.at, c.store.get('build', 'shared').artifactsDeletedAt);
});

test('a partial backfill write failure leaves the marker unset and retries only missing journal items', async (t) => {
  const c = await fixture(t);
  c.store.remove('migration', 'cleanup-history-v1');
  c.store.put('lifecycleJob', {
    id: 'legacy-retry',
    tenantId: c.tenant.id,
    directoryId: c.tenant.directoryId,
    recipeId: c.recipe.id,
    kind: 'cleanup',
    createdAt: new Date(c.now() - day).toISOString(),
    finishedAt: new Date(c.now()).toISOString(),
    entries: c.pubs.map((p) => ({ kind: 'intune', appId: p.appId, status: 'completed' })),
  });
  const put = c.store.put.bind(c.store);
  let rejected = false;
  c.store.put = (kind, row) => {
    if (kind === 'cleanupHistory' && !rejected) {
      rejected = true;
      throw Error('Busy journal');
    }
    return put(kind, row);
  };
  await c.history.backfill();
  assert.equal(c.store.get('migration', 'cleanup-history-v1'), null);
  assert.equal(c.history.list(c.tenant).summary.deleted, 1);
  c.store.put = put;
  await c.history.backfill();
  assert.equal(c.history.list(c.tenant).summary.deleted, 2);
  assert.ok(c.store.get('migration', 'cleanup-history-v1'));
});

test('server storage cleanup records selected items, protected skips and one physical byte total', async (t) => {
  const c = await fixture(t);
  // This fixture has no application override; the newest version is protected by the server count.
  c.storage.save({ ...c.storage.policy(), enabled: true, keepVersions: 1, maxAgeDays: 1 }, 'admin');
  for (const build of c.builds) {
    utimesSync(build.packagePath, new Date('2020-01-01'), new Date('2020-01-01'));
    utimesSync(join(build.packagePath, '..'), new Date('2020-01-01'), new Date('2020-01-01'));
  }
  c.store.put('build', { ...c.builds[0], id: 'shared-folder-record' });
  const result = await c.storage.clean();
  const data = c.history.list(c.tenant);
  assert.equal(result.reclaimedBytes, 15);
  assert.equal(data.summary.bytes, 15);
  assert.equal(data.summary.deleted, 2);
  assert.equal(data.summary.skipped, 1);
  assert.match(data.entries.find((r) => r.outcome === 'skipped').reason, /Recent version/);
  assert.ok(
    data.entries
      .filter((r) => r.outcome === 'deleted')
      .every((r) => r.policy.keepVersions === 1 && r.automatic),
  );
});

test('local removal failures remain recorded without secrets or filesystem paths', async (t) => {
  const c = await fixture(t),
    build = c.builds[0],
    preview = await c.storage.previewBuild(build);
  t.mock.method(fs, 'rm', async () => {
    throw Error('Access denied api_key="TOP SECRET" at D:\\private\\artifacts\\folder');
  });
  await assert.rejects(
    c.storage.removeBuild(build, { revision: preview.revision }, 'operator'),
    /Access denied/,
  );
  const row = c.history.list(c.tenant).entries[0];
  assert.equal(row.outcome, 'failed');
  assert.match(row.reason, /Access denied/);
  assert.doesNotMatch(row.reason, /TOP|SECRET|private|artifacts/);
  assert.ok(existsSync(build.packagePath));
  c.advance();
  await assert.rejects(
    c.storage.removeBuild(build, { revision: preview.revision }, 'operator'),
    /Access denied/,
  );
  assert.equal(c.history.list(c.tenant).summary.failed, 1);
  assert.equal(c.history.list(c.tenant).entries[0].occurrences, 2);
});

test('history participates in the deletion transaction and cached bounds recover after rollback', async (t) => {
  const c = await fixture(t, { itemsPerCustomer: 2 });
  c.history.record(entry({ buildId: 'first' }));
  assert.throws(
    () =>
      c.store.transaction(() => {
        c.history.record(entry({ buildId: 'rolled-back' }));
        throw Error('Bookkeeping rollback');
      }),
    /rollback/,
  );
  c.advance();
  c.history.record(entry({ buildId: 'second' }));
  c.advance();
  c.history.record(entry({ buildId: 'third' }));
  const data = c.history.list(c.tenant);
  assert.equal(data.summary.total, 2);
  assert.deepEqual(new Set(data.entries.map((r) => r.buildId)), new Set(['second', 'third']));
  const put = c.store.put.bind(c.store);
  let withinTransaction = false;
  c.store.put = (kind, row) => {
    if (kind === 'cleanupHistory') withinTransaction = c.store.db.isTransaction;
    return put(kind, row);
  };
  const build = c.builds[0],
    preview = await c.storage.previewBuild(build);
  await c.storage.removeBuild(build, { revision: preview.revision }, 'operator');
  assert.equal(withinTransaction, true);
});

test('reviewed and automatic retention preserve the policy and approval on item deletion', async (t) => {
  for (const automatic of [false, true]) {
    const c = await fixture(t);
    c.r.savePolicy(
      c.tenant,
      c.recipe.id,
      {
        enabled: true,
        keepVersions: 1,
        minAgeDays: 0,
        localArtifacts: true,
        intuneApps: true,
        revision: 0,
      },
      'operator',
    );
    const plan = await c.r.preview(c.tenant, c.recipe.id, { automatic });
    let job;
    if (automatic) {
      await c.r.automatic.enable(
        c.tenant,
        c.recipe.id,
        { revision: plan.revision, intervalHours: 1, maxDeletionsPerRun: 20, confirm: true },
        'operator',
      );
      c.advance(3600001);
      await c.r.automatic.tick();
      job = c.store.all('lifecycleJob', c.tenant.id)[0];
    } else
      job = await c.r.approveCleanup(
        c.tenant,
        { recipeId: c.recipe.id, revision: plan.revision, confirm: true },
        'operator',
      );
    await c.r.run(c.tenant, job.id);
    const deleted = c.history.list(c.tenant).entries.filter((r) => r.outcome === 'deleted');
    assert.equal(deleted.length, 2);
    assert.deepEqual(new Set(deleted.map((r) => r.kind)), new Set(['local-files', 'intune-app']));
    assert.ok(
      deleted.every(
        (r) =>
          r.approval.jobId === job.id && r.policy.keepVersions === 1 && r.automatic === automatic,
      ),
    );
    await c.r.run(c.tenant, job.id);
    assert.equal(c.history.list(c.tenant).summary.deleted, 2);
  }
});

test('manual Intune deletion records uncertain failures and successful reconciliation without secrets', async (t) => {
  const c = await fixture(t),
    pub = c.pubs[0];
  const input = () =>
    c.removal.preview(c.tenant, pub.appId).then((p) => ({
      revision: p.revision,
      confirmAppId: pub.appId,
      removeAssignments: false,
      disableAutoPublish: false,
    }));
  c.graph.deleteError = Error(
    'Connection lost Bearer SECRET client_secret=TOPSECRET https://example.invalid/?sig=SAS',
  );
  await assert.rejects(c.removal.remove(c.tenant, pub.appId, await input(), 'operator'));
  let data = c.history.list(c.tenant);
  assert.equal(data.entries[0].outcome, 'failed');
  assert.match(data.entries[0].reason, /uncertain/);
  assert.doesNotMatch(JSON.stringify(data), /SECRET|SAS|example\.invalid/);
  c.advance();
  await assert.rejects(c.removal.remove(c.tenant, pub.appId, await input(), 'operator'));
  data = c.history.list(c.tenant);
  assert.equal(data.summary.failed, 1);
  assert.equal(data.entries[0].occurrences, 2);
  c.advance();
  c.graph.deleteError = null;
  await c.removal.remove(c.tenant, pub.appId, await input(), 'operator');
  data = c.history.list(c.tenant);
  assert.equal(data.summary.deleted, 1);
  assert.equal(data.summary.failed, 1);
  assert.equal(data.entries[0].version, '1.0');
  assert.equal(data.entries[0].appId, pub.appId);
  assert.equal(data.entries[0].rule, 'Manual');
});

test('journal failure cannot fail deletion or undo its bookkeeping; protections produce skips', async (t) => {
  const c = await fixture(t),
    build = c.builds[0];
  c.store.put('build', { ...build, pinned: true });
  const blocked = await c.storage.previewBuild(c.store.get('build', build.id));
  await assert.rejects(
    c.storage.removeBuild(build, { revision: blocked.revision }, 'operator'),
    /Pinned/,
  );
  assert.equal(c.history.list(c.tenant).entries[0].outcome, 'skipped');
  const unpinned = c.store.put('build', { ...build, pinned: false }),
    preview = await c.storage.previewBuild(unpinned),
    put = c.store.put.bind(c.store);
  c.store.put = (kind, row) => {
    if (kind === 'cleanupHistory') throw Error('Journal write rejected');
    return put(kind, row);
  };
  await c.storage.removeBuild(unpinned, { revision: preview.revision }, 'operator');
  assert.ok(c.store.get('build', build.id).artifactsDeletedAt);
  assert.equal(existsSync(build.packagePath), false);
  assert.ok(c.logs.some((s) => s.includes('write failed')));
  const pub = c.pubs[0],
    p = await c.removal.preview(c.tenant, pub.appId);
  await c.removal.remove(
    c.tenant,
    pub.appId,
    { revision: p.revision, confirmAppId: pub.appId },
    'operator',
  );
  assert.equal(c.store.get('appRemoval', 'customer:' + pub.appId).status, 'deleted');
});

test('profile removal records metadata removal and explicitly retains package and Intune objects', async (t) => {
  const c = await fixture(t),
    p = profileRemovalPreview(c.store, c.tenant, c.recipe.id);
  removeProfile(
    c.store,
    c.tenant,
    c.recipe.id,
    { revision: p.revision, confirmName: p.name },
    'operator',
  );
  const row = c.history.list(c.tenant).entries[0];
  assert.equal(row.kind, 'application-profile');
  assert.equal(row.bytes, 0);
  assert.match(row.reason, /files and Intune apps retained/);
  assert.equal(c.store.get('recipe', c.recipe.id), null);
  assert.ok(existsSync(c.builds[0].packagePath));
});

test('blocked profile deletion records the protection reason after its transaction rolls back', async (t) => {
  const c = await fixture(t);
  c.store.put('job', {
    tenantId: c.tenant.id,
    status: 'queued',
    payload: { recipeId: c.recipe.id },
  });
  const p = profileRemovalPreview(c.store, c.tenant, c.recipe.id);
  assert.throws(
    () =>
      removeProfile(
        c.store,
        c.tenant,
        c.recipe.id,
        { revision: p.revision, confirmName: p.name },
        'operator',
      ),
    /job.*queued or running/i,
  );
  const row = c.history.list(c.tenant).entries[0];
  assert.equal(row.outcome, 'skipped');
  assert.match(row.reason, /job.*queued or running/i);
  assert.ok(c.store.get('recipe', c.recipe.id));
});

test('handover retains apps; retirement journals each deleted assignment through partial failure and retry', async (t) => {
  const c = await fixture(t),
    previous = c.pubs[0],
    successor = c.store.put('publication', {
      ...c.pubs[1],
      assignmentsInheritedAt: new Date(c.now()).toISOString(),
    });
  const rows = ['one', 'two'].map((id) => ({
    id,
    intent: 'required',
    target: { '@odata.type': '#microsoft.graph.allLicensedUsersAssignmentTarget' },
    settings: { notifications: 'showAll' },
  }));
  c.graph.assignments.set(c.tenant.id + ':' + previous.appId, structuredClone(rows));
  c.graph.assignments.set(c.tenant.id + ':' + successor.appId, structuredClone(rows));
  const worker = new Worker(c.store, c.graph, '.', c.dataDir);
  worker.deployment = new Deployment(c.store, c.graph);
  const service = new AssignmentInheritance(c.store, worker);
  c.store.put('subscription', {
    id: c.tenant.id + ':' + c.recipe.id,
    tenantId: c.tenant.id,
    recipeId: c.recipe.id,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    retirePreviousAssignments: true,
    inheritancePolicyId: 'policy',
    inheritanceDirectoryId: c.tenant.directoryId,
  });
  await service.handover(c.tenant, previous, successor);
  assert.equal(c.history.list(c.tenant).summary.total, 0, 'handover is not a deletion');
  const job = {
    id: 'retire-job',
    payload: {
      recipeId: c.recipe.id,
      publicationId: previous.id,
      successorPublicationId: successor.id,
      directoryId: c.tenant.directoryId,
      policyId: 'policy',
      expectedRows: rows.map((r) => revisionHash(inheritedAssignments([r])[0])),
      expectedSuccessorDigest: revisionHash(inheritedAssignments(rows)),
    },
  };
  const subscription = c.store.get('subscription', c.tenant.id + ':' + c.recipe.id);
  c.store.put('subscription', { ...subscription, paused: true });
  await assert.rejects(service.retire(c.tenant, job), { code: 'DELIVERY_DEFERRED' });
  assert.equal(c.history.list(c.tenant).summary.total, 0);
  assert.deepEqual(c.graph.assignments.get(c.tenant.id + ':' + previous.appId), rows);
  c.store.put('subscription', { ...subscription, inheritancePolicyId: 'changed' });
  await assert.rejects(service.retire(c.tenant, job), /update policy changed/);
  c.advance();
  await assert.rejects(service.retire(c.tenant, job), /update policy changed/);
  assert.equal(c.history.list(c.tenant).summary.skipped, 1);
  assert.equal(c.history.list(c.tenant).entries[0].occurrences, 2);
  c.store.put('subscription', subscription);
  let fail = true;
  const request = c.graph.request.bind(c.graph);
  c.graph.request = async (...args) => {
    if (args[2] === 'DELETE' && args[1].endsWith('/two') && fail) throw Error('Connection lost');
    return request(...args);
  };
  await assert.rejects(service.retire(c.tenant, job), /Connection lost/);
  assert.equal(c.history.list(c.tenant).summary.deleted, 1);
  assert.equal(c.history.list(c.tenant).summary.failed, 1);
  c.advance();
  await assert.rejects(service.retire(c.tenant, job), /Connection lost/);
  assert.equal(c.history.list(c.tenant).summary.failed, 1);
  assert.equal(c.history.list(c.tenant, { outcome: 'failed' }).entries[0].occurrences, 2);
  fail = false;
  c.advance();
  await service.retire(c.tenant, job);
  const data = c.history.list(c.tenant);
  assert.equal(data.summary.deleted, 2);
  assert.ok(
    data.entries.every((r) => r.kind === 'intune-assignment' && r.appId === previous.appId),
  );
  assert.ok(c.graph.appsByTenant.has(c.tenant.id + ':' + previous.appId));
  assert.equal(
    c.store.get('publication', previous.id).assignmentsRetiredAt,
    new Date(c.now()).toISOString(),
  );
});

test('viewer, operator and admin can read only their customers; the API has no mutation routes', async (t) => {
  const c = createApplication({
    dataDir: tempDir('cleanup-api-'),
    password: 'Cleanup fixture password 2026',
    graph: new RetentionRecoveryGraph(),
    cleanupHistoryOptions: { now: () => fixed },
  });
  await c.cleanupHistory.ready;
  c.store.put('tenant', { id: 'a', name: 'Allowed' });
  c.store.put('tenant', { id: 'b', name: 'Denied' });
  c.cleanupHistory.record(entry({ tenantId: 'a', buildId: 'a' }));
  c.cleanupHistory.record(
    entry({ tenantId: 'b', buildId: 'b', applicationName: 'Secret customer' }),
  );
  const server = c.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    c.store.close();
  });
  const api = async (path, cookie = '', method = 'GET', body, csrf = '') =>
    fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
      method,
      headers: { cookie, 'content-type': 'application/json', 'x-csrf-token': csrf },
      body: body ? JSON.stringify(body) : undefined,
    });
  assert.equal((await api('/tenants/a/cleanup-history')).status, 401);
  for (const role of ['viewer', 'operator', 'admin']) {
    c.store.put('user', {
      id: role,
      name: role,
      role,
      tenantIds: ['a'],
      passwordHash: passwordHash('Cleanup fixture password 2026'),
    });
    const login = await api('/login', '', 'POST', {
        username: role,
        password: 'Cleanup fixture password 2026',
      }),
      cookie = login.headers.get('set-cookie').split(';')[0],
      { csrf } = await login.json();
    const allowed = await api('/tenants/a/cleanup-history', cookie);
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).summary.total, 1);
    const denied = await api('/tenants/b/cleanup-history', cookie);
    assert.equal(denied.status, role === 'admin' ? 200 : 404);
    assert.equal((await api('/tenants/a/cleanup-history?application=another', cookie)).status, 200);
    assert.equal((await api('/tenants/a/cleanup-history?limit=101', cookie)).status, 400);
    assert.equal((await api('/tenants/a/cleanup-history?tenantId=b', cookie)).status, 400);
    if (role === 'admin') {
      for (const method of ['POST', 'PUT', 'DELETE'])
        assert.equal(
          (await api('/tenants/a/cleanup-history', cookie, method, {}, csrf)).status,
          404,
        );
      assert.equal((await c.cleanupHistory.list({ id: 'a' })).summary.total, 1);
    }
  }
});
