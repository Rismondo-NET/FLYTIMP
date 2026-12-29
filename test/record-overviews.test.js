import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { DatabaseSync } from 'node:sqlite';
import { tempDir } from './temp.js';

const now = () => Date.parse('2026-10-28T12:00:00Z');

test('compact reads preserve order, customer scope and full job and build snapshots', (t) => {
  const store = new Store(join(tempDir('record-overviews-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  for (const kind of ['job', 'build']) {
    for (const [id, tenantId] of [
      ['z', 'a'],
      ['other', 'b'],
      ['a', 'a'],
    ]) {
      store.put(kind, {
        id,
        tenantId,
        status: 'failed',
        recipe: { name: 'Fixture', iconBase64: 'image', architecture: 'x64' },
        settings: { psadtBranding: { logoBase64: 'branding' } },
        payload: {
          recipeId: 'recipe',
          release: { version: '2.0' },
          recipe: { name: 'Fixture', iconBase64: 'image' },
          settings: { psadtBranding: { logoBase64: 'branding' } },
        },
        result: { buildId: 'built', warnings: ['Review'], sourceManifest: [{ path: 'file' }] },
        sourceManifest: [{ path: 'file' }],
      });
    }
    const records = store.all(kind, 'a');
    const compact = store.overviews(kind, 'a');
    assert.deepEqual(
      compact.map((r) => r.id),
      ['z', 'a'],
    );
    assert.deepEqual(
      store.overviews(kind).map((r) => r.id),
      store.all(kind).map((r) => r.id),
    );
    assert.deepEqual(compact[0].sourceManifest, [{ path: 'file' }]);
    if (kind === 'job') {
      assert.equal(compact[0].payload.settings, undefined);
      assert.equal(compact[0].payload.recipe.iconBase64, undefined);
      assert.equal(compact[0].payload.release.version, '2.0');
      assert.equal(compact[0].result.buildId, 'built');
      assert.deepEqual(compact[0].result.warnings, ['Review']);
    } else {
      assert.equal(compact[0].settings, undefined);
      assert.equal(compact[0].recipe.iconBase64, undefined);
      assert.equal(compact[0].recipe.architecture, 'x64');
    }
    compact[0].status = 'changed by reader';
    assert.equal(store.overviews(kind, 'a')[0].status, 'failed');
    assert.deepEqual(store.all(kind, 'a'), records);
    assert.deepEqual(store.get(kind, 'z', 'a'), records[0]);
  }
});

test('compact reads follow writes, rejected tenant moves, deletes and transaction rollback immediately', (t) => {
  const store = new Store(join(tempDir('record-overview-writes-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  store.put('job', { id: 'job', tenantId: 'a', status: 'queued' });
  assert.equal(store.overviews('job', 'a')[0].status, 'queued');
  assert.throws(() => store.put('job', { id: 'job', tenantId: 'b', status: 'running' }), {
    status: 409,
  });
  assert.equal(store.overviews('job', 'a')[0].status, 'queued');
  assert.deepEqual(store.overviews('job', 'b'), []);
  assert.throws(
    () =>
      store.transaction(() => {
        store.remove('job', 'job');
        store.put('job', { id: 'job-b', tenantId: 'b', status: 'running' });
        assert.equal(store.overviews('job', 'a').length, 0);
        assert.equal(store.overviews('job', 'b')[0].status, 'running');
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(store.overviews('job', 'a')[0].status, 'queued');
  assert.equal(store.overviews('job', 'b').length, 0);
  store.remove('job', 'job');
  store.put('job', { id: 'job-b', tenantId: 'b', status: 'succeeded' });
  assert.equal(store.overviews('job', 'a').length, 0);
  assert.equal(store.overviews('job', 'b')[0].status, 'succeeded');
  store.remove('job', 'job-b');
  assert.deepEqual(store.overviews('job'), []);
});

test('opening an existing database automatically reconstructs missing compact records', () => {
  const path = join(tempDir('record-overview-upgrade-'), 'db.sqlite');
  let store = new Store(path, { now });
  try {
    for (const kind of ['job', 'build'])
      for (const id of ['z', 'a']) store.put(kind, { id, tenantId: 'a', status: 'succeeded' });
    store.db.exec('DELETE FROM record_overviews');
  } finally {
    store.close();
  }
  store = new Store(path, { now });
  try {
    for (const kind of ['job', 'build'])
      assert.deepEqual(store.overviews(kind, 'a'), store.all(kind, 'a'));
  } finally {
    store.close();
  }
});

test('upgrading an old database builds compact rows without changing authoritative bytes', () => {
  const path = join(tempDir('record-overview-legacy-'), 'db.sqlite');
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,tenant TEXT NOT NULL DEFAULT '',body TEXT NOT NULL,PRIMARY KEY(kind,id))",
  );
  const bytes =
    '{"id":"legacy","tenantId":"a","payload":{"recipeId":"r","settings":{"image":"retain"}}}';
  db.prepare('INSERT INTO records VALUES(?,?,?,?)').run('job', 'legacy', 'a', bytes);
  db.close();
  const store = new Store(path, { now });
  try {
    assert.deepEqual(store.overviews('job', 'a'), [
      { id: 'legacy', tenantId: 'a', payload: { recipeId: 'r' } },
    ]);
    assert.equal(
      store.db.prepare("SELECT body FROM records WHERE kind='job' AND id='legacy'").get().body,
      bytes,
    );
    const changed = bytes.replace('"recipeId":"r"', '"recipeId":"changed"');
    store.db.prepare("UPDATE records SET body=? WHERE kind='job' AND id='legacy'").run(changed);
    assert.equal(store.overviews('job', 'a')[0].payload.recipeId, 'changed');
  } finally {
    store.close();
  }
});

test('full profile reads retain all snapshot bytes and follow changed profile ownership', (t) => {
  const store = new Store(join(tempDir('profile-build-read-'), 'db.sqlite'), { now });
  t.after(() => store.close());
  const original = store.put('build', {
    id: 'build',
    tenantId: 'a',
    recipeId: 'r',
    settings: { image: 'retain' },
  });
  store.put('build', { id: 'other-customer', tenantId: 'b', recipeId: 'r' });
  store.put('build', { id: 'other-profile', tenantId: 'a', recipeId: 'other' });
  assert.deepEqual(store.buildsForRecipe('a', 'r'), [original]);
  store.put('build', { ...original, recipeId: 'changed' });
  assert.deepEqual(store.buildsForRecipe('a', 'r'), []);
  assert.equal(store.buildsForRecipe('a', 'changed')[0].settings.image, 'retain');
});
