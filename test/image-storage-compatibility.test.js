import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { createPerfApplication, createPerfStore, pinPerformanceClock } from './perf-fixture.js';
import { Store } from '../server/store.js';
import { buildIdentity } from '../server/readiness.js';
import { buildKey } from '../server/reuse.js';
import { exportProfile, serializePortable } from '../server/portable-profiles.js';
import { tempDir } from './temp.js';

test('migration preserves build keys, qualifying identity, queued payloads and portable exports', (t) => {
  const restore = pinPerformanceClock();
  t.after(restore);
  const f = createPerfStore();
  t.after(() => f.close());
  const path = join(tempDir('image-build-compatibility-'), 'db.sqlite');
  const legacy = new DatabaseSync(path);
  legacy.exec(
    "CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,tenant TEXT NOT NULL DEFAULT '',body TEXT NOT NULL,PRIMARY KEY(kind,id))",
  );
  const originals = f.store.db
    .prepare('SELECT kind,id,tenant,body FROM records ORDER BY rowid')
    .all()
    .map((row) => ({ ...row, body: f.store.images.restoreBody(row.kind, row) }));
  for (const row of originals)
    legacy
      .prepare('INSERT INTO records VALUES(?,?,?,?)')
      .run(row.kind, row.id, row.tenant, row.body);
  legacy.close();
  const originalBuild = f.builds[0];
  const originalIdentity = buildIdentity(originalBuild);
  const originalJob = f.store.get('job', 'job-0-0', f.tenant.id);
  const originalExport = serializePortable(exportProfile(f.recipes[0]));
  const migrated = new Store(path, { now: f.store.now });
  t.after(() => migrated.close());
  const build = migrated.get('build', originalBuild.id, f.tenant.id);
  assert.deepEqual(build, originalBuild);
  assert.deepEqual(buildIdentity(build), originalIdentity);
  assert.equal(
    buildKey(resolve('.'), {
      recipe: build.recipe,
      settings: build.settings,
      release: build.release,
    }),
    build.buildKey,
  );
  assert.deepEqual(migrated.get('job', originalJob.id, f.tenant.id), originalJob);
  assert.equal(
    serializePortable(exportProfile(migrated.get('recipe', f.recipes[0].id, f.tenant.id))),
    originalExport,
  );
  for (const row of originals) {
    const packed = migrated.db
      .prepare('SELECT id,tenant,body FROM records WHERE kind=? AND id=?')
      .get(row.kind, row.id);
    assert.equal(migrated.images.restoreBody(row.kind, packed), row.body, `${row.kind}:${row.id}`);
  }
});

test('content-refresh SQL lookups return complete historical build and job snapshots', async (t) => {
  const f = await createPerfApplication(t);
  const expected = f.builds[0];
  const found = f.contentRefresh.candidate(f.tenant.id, expected.recipeId, expected.buildKey);
  assert.deepEqual(found.settings, expected.settings);
  assert.equal(found.recipe.iconBase64, expected.recipe.iconBase64);
});
