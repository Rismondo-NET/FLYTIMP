import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../server/store.js';
import { Inventory } from '../server/inventory.js';
import { registerConsoleRevision } from '../server/console-revision.js';
import { tempDir } from './temp.js';

const now = () => Date.parse('2026-10-02T12:00:00Z');
function fixture(t) {
  const store = new Store(join(tempDir('phase-two-store-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  return store;
}

test('warm record and image reads reuse statements and skip asset lookups', (t) => {
  const store = fixture(t);
  store.put('tenant', { id: 'a', iconBase64: 'image' });
  assert.equal(store.get('tenant', 'a').iconBase64, 'image');
  const prepare = t.mock.method(store.db, 'prepare');
  for (let i = 0; i < 20; i++) assert.equal(store.get('tenant', 'a').iconBase64, 'image');
  assert.equal(prepare.mock.callCount(), 0);
  const original = store.prepare('SELECT 299');
  for (let i = 0; i < 300; i++) store.prepare(`SELECT ${i}`);
  assert.notEqual(store.prepare('SELECT 299'), original);
  assert.equal(store.statements.size, 256);
});

test('the database may keep 64 MB in memory', (t) => {
  const store = fixture(t);
  assert.equal(store.db.prepare('PRAGMA cache_size').get().cache_size, -65536);
});

test('inventory sync reads profiles and bindings once and preserves match and binding precedence', async (t) => {
  const store = fixture(t);
  const tenant = store.put('tenant', { id: 'a', directoryId: 'directory' });
  store.put('recipe', { id: 'recipe', tenantId: 'a', name: 'Office Tool', publisher: 'Vendor' });
  store.put('publication', { id: 'published', appId: 'app-0', tenantId: 'a', recipeId: 'recipe' });
  store.put('deploymentLink', { id: 'link', appId: 'app-0', tenantId: 'a', recipeId: 'older' });
  const all = t.mock.method(store, 'all');
  const inventory = new Inventory(
    store,
    {
      list: async () =>
        Array.from({ length: 4 }, (_, i) => ({
          '@odata.type': '#microsoft.graph.win32LobApp',
          id: `app-${i}`,
          displayName: 'Office Tool',
          publisher: 'Vendor',
          installExperience: { runAsAccount: 'system' },
        })),
    },
    { locks: new Set() },
  );
  const result = await inventory.sync(tenant);
  assert.deepEqual(
    result.apps.map((app) => app.recipeId),
    ['recipe', undefined, undefined, undefined],
  );
  for (const app of result.apps)
    assert.deepEqual(app.matches, [
      { recipeId: 'recipe', name: 'Office Tool', installContext: 'system', contextVerified: true },
    ]);
  for (const kind of ['recipe', 'publication', 'deploymentLink'])
    assert.equal(all.mock.calls.filter((call) => call.arguments[0] === kind).length, 1, kind);
  assert.equal(result.checkedAt, new Date(now()).toISOString());
});

test('console revision tracks global and tenant writes, moves, audits, and rollbacks', (t) => {
  const store = fixture(t);
  let handler;
  registerConsoleRevision(
    {
      get: (_path, get) => {
        handler = get;
      },
    },
    store,
    { nonce: 'fixture' },
  );
  const revision = (id) => {
    let wire;
    handler(
      { tenant: { id }, user: { role: 'operator', tenantIds: [id] } },
      {
        set() {},
        json: (body) => {
          wire = body;
        },
      },
    );
    return wire.revision;
  };
  const a = revision('a');
  const b = revision('b');
  store.put('job', { id: 'job', tenantId: 'a' });
  const afterA = revision('a');
  assert.notEqual(afterA, a);
  assert.equal(revision('b'), b);
  store.audit('operator', 'a', 'job.changed');
  assert.equal(revision('b'), b);
  const afterAudit = revision('a');
  assert.throws(() => store.put('job', { id: 'job', tenantId: 'b' }), { status: 409 });
  assert.deepEqual([revision('a'), revision('b')], [afterAudit, b]);
  // Transfers allocate a distinct destination identity and retire the original.
  store.transaction(() => {
    store.put('job', { id: 'destination', tenantId: 'b' });
    store.remove('job', 'job');
  });
  const before = [revision('a'), revision('b')];
  assert.notEqual(before[0], afterAudit);
  assert.notEqual(before[1], b);
  assert.throws(
    () =>
      store.transaction(() => {
        store.remove('job', 'destination');
        throw Error('roll back');
      }),
    /roll back/,
  );
  assert.deepEqual([revision('a'), revision('b')], before);
  store.put('storagePolicy', { id: 'global' });
  assert.notEqual(revision('a'), before[0]);
  assert.notEqual(revision('b'), before[1]);
});

test('image collection counts before deleting and preserves references in every record scope', (t) => {
  const store = fixture(t);
  store.put('tenant', { id: 'a', settings: { logoBase64: 'old' } });
  store.put('build', { id: 'history', tenantId: 'a', settings: { logoBase64: 'old' } });
  store.put('tenant', { id: 'a', settings: { logoBase64: 'current' } });
  store.put('libraryRevision', { id: 'shared', recipe: { iconBase64: 'old' } });
  store.put('job', { id: 'removed', tenantId: 'b', payload: { iconBase64: 'old' } });
  store.get('job', 'removed');
  store.remove('job', 'removed');
  assert.equal(store.images.collect(), 1);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM image_assets').get().n, 4);
  assert.equal(store.images.collect({ dryRun: false }), 1);
  assert.equal(store.images.collect(), 0);
  assert.equal(store.get('build', 'history').settings.logoBase64, 'old');
  assert.equal(store.get('tenant', 'a').settings.logoBase64, 'current');
  assert.equal(store.get('libraryRevision', 'shared').recipe.iconBase64, 'old');
  assert.throws(() => store.db.exec('DELETE FROM image_assets'), /immutable/);
});

test('audit retention preserves recovery evidence and unconsumed notification input', (t) => {
  const store = fixture(t);
  store.put('notificationConfig', { id: 'a', tenantId: 'a', directoryId: 'directory' });
  store.put('notificationState', { id: 'a', tenantId: 'a', directoryId: 'directory', cursor: 4 });
  const old = '2025-01-01T00:00:00.000Z';
  const add = store.db.prepare(
    'INSERT INTO audit(at,actor,tenant,action,detail) VALUES(?,?,?,?,?)',
  );
  for (const action of [
    'unrelated',
    'signer.migrated',
    'application.removed',
    'build.skipped.unchanged',
    'publish.failed',
  ])
    add.run(old, 'operator', 'a', action, '{}');
  add.run(new Date(now()).toISOString(), 'operator', 'a', 'recent', '{}');
  assert.equal(store.pruneAudit(365), 1);
  assert.deepEqual(
    store.events('a').map((row) => row.action),
    [
      'recent',
      'publish.failed',
      'build.skipped.unchanged',
      'application.removed',
      'signer.migrated',
    ],
  );
  assert.equal(store.pruneAudit(365, []), 1, 'disabled notification policies have no unread input');
});

test('artifact paths are portable in new rows and legacy rows stay byte-identical until saved', (t) => {
  const store = fixture(t);
  const path = join(store.dataDir, 'artifacts', 'one', 'package.intunewin');
  store.put('build', {
    id: 'new',
    packagePath: path,
    recipe: { detectionPath: 'C:\\Program Files' },
  });
  const read = store.db.prepare("SELECT body FROM records WHERE kind='build' AND id=?");
  assert.equal(
    JSON.parse(read.get('new').body).packagePath,
    join('artifacts', 'one', 'package.intunewin'),
  );
  assert.equal(store.get('build', 'new').packagePath, path);
  assert.equal(store.overviews('build')[0].recipe.detectionPath, 'C:\\Program Files');
  const legacy = JSON.stringify({ id: 'legacy', packagePath: path });
  store.db.prepare('INSERT INTO records VALUES(?,?,?,?)').run('build', 'legacy', '', legacy);
  assert.equal(store.get('build', 'legacy').packagePath, path);
  assert.equal(read.get('legacy').body, legacy);
  const destination = tempDir('relocated-artifacts-');
  const relocated = new Store(store.file, { now, dataDir: destination });
  try {
    assert.equal(
      relocated.get('build', 'new').packagePath,
      join(destination, 'artifacts', 'one', 'package.intunewin'),
    );
    assert.equal(relocated.get('build', 'legacy').packagePath, path);
  } finally {
    relocated.close();
  }
});

test('indexed queue lookup keeps legacy jobs in the dispatcher and skips canonical future jobs', (t) => {
  const store = fixture(t);
  const createdAt = new Date(now()).toISOString();
  const notBefore = new Date(now() + 1000).toISOString();
  store.put('job', { id: 'previous', status: 'succeeded' });
  store.put('job', { id: 'deferred', status: 'queued', createdAt, notBefore });
  const prepare = t.mock.method(store, 'prepare');
  assert.equal(store.hasDispatchCandidate(now()), false);
  const sql = prepare.mock.calls[0].arguments[0];
  assert.match(
    store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).get(createdAt).detail,
    /job_status_due.*<expr>=\? AND <expr><\?/,
  );
  assert.equal(store.hasDispatchCandidate(now() + 1000), true);
  store.put('job', { id: 'legacy', status: 'queued', notBefore });
  assert.equal(store.hasDispatchCandidate(now()), true);
  store.put('job', { id: 'running', status: 'running', createdAt: 'now' });
  assert.deepEqual(
    store.jobsWithStatus('running').map((row) => row.id),
    ['running'],
  );
});

test('session expiry reads use their index and preserve legacy matches', (t) => {
  const store = fixture(t);
  store.put('session', { id: 'numeric', expires: now() - 1000 });
  store.put('session', { id: 'string', expires: String(now() - 1000) });
  store.put('session', { id: 'invalid', expires: 'invalid' });
  store.put('session', { id: 'unset' });
  store.put('session', { id: 'boundary', expires: now() });
  const prepare = t.mock.method(store, 'prepare');
  assert.deepEqual(store.expiredSessionIds(now()).sort(), ['numeric', 'string']);
  const [sessions] = prepare.mock.calls.map(({ arguments: [sql] }) => sql);
  const plan = (sql, value) =>
    store.db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all(value)
      .map(({ detail }) => detail)
      .join('\n');
  assert.match(plan(sessions, now()), /SEARCH records USING INDEX session_expiry/);
});

test('opening an existing database drops the obsolete build-key index and retains its builds', (t) => {
  const file = join(tempDir('legacy-build-index-'), 'db.sqlite');
  const legacy = new DatabaseSync(file);
  try {
    legacy.exec(`CREATE TABLE records (kind TEXT NOT NULL,id TEXT NOT NULL,tenant TEXT NOT NULL DEFAULT '',body TEXT NOT NULL,PRIMARY KEY(kind,id));
      CREATE INDEX build_reuse_key ON records(json_extract(body,'$.buildKey'),tenant) WHERE kind='build';
      INSERT INTO records VALUES ('build','existing','','{"id":"existing","buildKey":"legacy"}');`);
  } finally {
    legacy.close();
  }
  const store = new Store(file, { now });
  t.after(() => store.close());
  assert.equal(store.get('build', 'existing').buildKey, 'legacy');
  assert.deepEqual(
    store.db.prepare("SELECT name FROM sqlite_schema WHERE name='build_reuse_key'").all(),
    [],
  );
});

test('record ownership includes global scope and conflicts roll back assets and history', (t) => {
  const store = fixture(t);
  const kind = 'deploymentTelemetryHistory';
  store.put(kind, { id: 'event', tenantId: 'a', appId: 'original' });
  store.put('job', { id: 'global' });
  store.put('job', { id: 'owned', tenantId: 'a' });
  let notifications = 0;
  store.onRecordsChanged([kind, 'job'], () => notifications++);
  const revision = store.revision;
  for (const [id, tenantId] of [
    ['global', 'a'],
    ['owned', ''],
    ['owned', 'b'],
  ])
    assert.throws(() => store.put('job', { id, tenantId, payload: { iconBase64: 'orphan' } }), {
      status: 409,
    });
  assert.throws(() => store.put(kind, { id: 'event', tenantId: 'b', appId: 'changed' }), {
    status: 409,
  });
  assert.equal(store.revision, revision);
  assert.equal(notifications, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM image_assets').get().n, 0);
  assert.equal(
    store.db.prepare('SELECT app FROM report_history WHERE tenant=?').get('a').app,
    'original',
  );
  assert.equal(store.get(kind, 'event', 'a').appId, 'original');
  assert.equal(store.get('job', 'owned', 'b'), null);
  store.put('job', { id: 'owned', tenantId: 'a', status: 'queued' });
  assert.equal(notifications, 1);
});
