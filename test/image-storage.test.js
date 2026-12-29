import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import { tempDir } from './temp.js';
import { createHash } from 'node:crypto';

const now = () => Date.parse('2026-10-28T12:00:00Z');
const image = 'iVBORw0KGgo' + 'a'.repeat(12000);
function fixture(t) {
  const path = join(tempDir('image-storage-'), 'db.sqlite');
  const store = new Store(path, { now });
  t.after(() => store.close());
  return { store, path };
}

test('image cache retains a frequently used asset and charges its UTF-8 bytes', (t) => {
  const { store } = fixture(t);
  for (let i = 0; i < 160; i++)
    store.put('build', { id: `icon-${i}`, tenantId: 'a', recipe: { iconBase64: `${image}${i}` } });
  store.images.clear();
  store.get('build', 'icon-0', 'a');
  const [key, asset] = store.images.cache.entries().next().value;
  assert.equal(
    store.images.cacheBytes,
    Buffer.byteLength(key) + Buffer.byteLength(asset.encoded) + Buffer.byteLength(asset.value),
  );
  store.get('build', 'icon-1', 'a');
  const cold = [...store.images.cache.keys()].at(-1);
  for (let i = 2; i < 160; i++) {
    store.get('build', 'icon-0', 'a');
    store.get('build', `icon-${i}`, 'a');
  }
  assert.equal(store.images.cache.get(key), asset);
  assert.ok(!store.images.cache.has(cold));
});

test('repeated image snapshots occupy one scoped asset and hydrate exact independent records', (t) => {
  const { store } = fixture(t);
  const saved = [];
  for (let i = 0; i < 5; i++)
    saved.push(
      store.put('build', {
        id: `b${i}`,
        tenantId: 'a',
        recipeId: 'r',
        recipe: { iconBase64: image },
        settings: {
          psadtBranding: { logoBase64: image, logoDarkBase64: image, bannerBase64: image },
        },
      }),
    );
  const raw = store.db.prepare("SELECT body FROM records WHERE kind='build'").all();
  assert.ok(
    raw.every((r) => !r.body.includes(image)),
    'full image bytes must not repeat in stored records',
  );
  assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 1);
  assert.deepEqual(store.all('build', 'a'), saved);
  assert.deepEqual(store.get('build', 'b0', 'a'), saved[0]);
  assert.equal(store.get('build', 'b0', 'b'), null);
  const read = store.get('build', 'b0', 'a');
  read.settings.psadtBranding.logoBase64 = 'changed by reader';
  assert.deepEqual(store.get('build', 'b0', 'a'), saved[0]);
});

for (const [label, chunk] of [
  ['plain', 'a'],
  ['escaped', '\\"\\\\'],
])
  test(`a large ${label} non-image string next to an image field survives storage`, (t) => {
    const { store } = fixture(t);
    const original = {
      id: 'large',
      settings: { psadtBranding: { logoBase64: image } },
      message: chunk.repeat((10 * 1024 * 1024) / chunk.length),
      updatedAt: new Date(now()).toISOString(),
    };
    assert.doesNotThrow(() => store.put('tenant', original));
    assert.deepEqual(store.get('tenant', 'large'), original);
    const raw = store.db
      .prepare("SELECT body FROM records WHERE kind='tenant' AND id='large'")
      .get();
    assert.ok(!raw.body.includes(image));
    assert.match(
      JSON.parse(raw.body).settings.psadtBranding.logoBase64,
      /^@flytimp-image-v1:[a-f0-9]{64}$/,
    );
    assert.equal(
      store.db.prepare('SELECT encoded FROM image_assets').get().encoded,
      JSON.stringify(image),
    );
  });

test('legacy migration preserves a large non-image string next to an image field byte-exactly', (t) => {
  const path = join(tempDir('image-storage-large-legacy-'), 'db.sqlite');
  const legacy = new Store(path, { now });
  const original =
    '{ "id":"large", "settings":{"psadtBranding":{"logoBase64":"abc\\/def"}}, "message":' +
    JSON.stringify('a'.repeat(10 * 1024 * 1024)) +
    ' }';
  try {
    legacy.db.prepare('INSERT INTO records VALUES(?,?,?,?)').run('tenant', 'large', '', original);
    legacy.db.exec('UPDATE image_storage_migration SET completed=0,cursor=0');
  } finally {
    legacy.close();
  }
  const store = new Store(path, { now });
  t.after(() => store.close());
  assert.equal(
    store.db.prepare('SELECT completed FROM image_storage_migration').get().completed,
    1,
  );
  assert.deepEqual(store.get('tenant', 'large'), JSON.parse(original));
  const raw = store.db
    .prepare("SELECT id,body FROM records WHERE kind='tenant' AND id='large'")
    .get();
  assert.equal(store.images.restoreBody('tenant', raw), original);
  assert.ok(!raw.body.includes('abc\\/def'));
  assert.match(
    JSON.parse(raw.body).settings.psadtBranding.logoBase64,
    /^@flytimp-image-v1:[a-f0-9]{64}$/,
  );
  assert.equal(store.db.prepare('SELECT encoded FROM image_assets').get().encoded, '"abc\\/def"');
});

test('image token boundaries preserve neighbouring strings through writes and legacy migration', (t) => {
  const document = JSON.stringify({ iconBase64: 'literal', message: 'a'.repeat(10 * 1024 * 1024) });
  const original = String.raw`{ "id":"boundaries", "updatedAt":"2026-10-28T12:00:00.000Z", "logoBase64":"abc\/def", "quotes":"say \"hello\"", "trailing":"ends\\", "after":"iconBase64", "unicode":"\u0041\u263a", "document":${JSON.stringify(document)}, "nested":[{"icon\u0042ase64":"nested\/image"}] }`;
  const value = JSON.parse(original);
  const { store } = fixture(t);
  assert.deepEqual(store.put('tenant', value), value);
  assert.deepEqual(store.get('tenant', value.id), value);
  const row = store.db.prepare("SELECT id,body FROM records WHERE kind='tenant'").get();
  assert.equal(store.images.restoreBody('tenant', row), JSON.stringify(value));
  assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 2);

  const path = join(tempDir('image-storage-boundaries-'), 'db.sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,tenant TEXT NOT NULL DEFAULT '',body TEXT NOT NULL,PRIMARY KEY(kind,id))",
    );
    db.prepare('INSERT INTO records VALUES(?,?,?,?)').run('tenant', value.id, '', original);
  } finally {
    db.close();
  }
  const migrated = new Store(path, { now });
  t.after(() => migrated.close());
  assert.deepEqual(migrated.get('tenant', value.id), value);
  const migratedRow = migrated.db.prepare("SELECT id,body FROM records WHERE kind='tenant'").get();
  assert.equal(migrated.images.restoreBody('tenant', migratedRow), original);
  assert.equal(migrated.db.prepare('SELECT count(*) n FROM image_assets').get().n, 2);
});

test('customer and shared scopes retain their own images and historical branding', (t) => {
  const { store } = fixture(t);
  for (const tenantId of ['a', 'b', ''])
    store.put('build', {
      id: tenantId || 'shared',
      tenantId,
      settings: { psadtBranding: { logoBase64: image } },
    });
  const customer = store.put('tenant', {
    id: 'a',
    settings: { psadtBranding: { logoBase64: image } },
  });
  assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 3);
  store.put('tenant', { ...customer, settings: { psadtBranding: { logoBase64: image + 'new' } } });
  assert.equal(store.get('build', 'a', 'a').settings.psadtBranding.logoBase64, image);
  assert.equal(store.get('tenant', 'a').settings.psadtBranding.logoBase64, image + 'new');
  assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 4);
});

test('new image data and references roll back with a failed record transaction', (t) => {
  const { store } = fixture(t);
  assert.throws(
    () =>
      store.transaction(() => {
        store.put('job', {
          id: 'failed',
          tenantId: 'a',
          payload: { settings: { psadtBranding: { logoBase64: image } } },
        });
        assert.equal(store.get('job', 'failed').payload.settings.psadtBranding.logoBase64, image);
        throw Error('abort');
      }),
    /abort/,
  );
  assert.equal(store.get('job', 'failed'), null);
  assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 0);
});

test('automatic legacy migration preserves timestamps, escaping and bytes outside image tokens', () => {
  const path = join(tempDir('image-storage-legacy-'), 'db.sqlite');
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,tenant TEXT NOT NULL DEFAULT '',body TEXT NOT NULL,PRIMARY KEY(kind,id))",
  );
  // Use independently valid JSON with deliberate whitespace and escaped image slashes.
  const original =
    '{ "id":"legacy", "tenantId":"a", "updatedAt":"2020-01-01T00:00:00Z", "settings":{"psadtBranding":{"logoBase64":"abc\\/def"}}, "unrelated":"unchanged" }';
  db.prepare('INSERT INTO records VALUES(?,?,?,?)').run('job', 'legacy', 'a', original);
  db.close();
  let store = new Store(path, { now });
  try {
    assert.deepEqual(store.get('job', 'legacy', 'a'), JSON.parse(original));
    assert.ok(
      !store.db
        .prepare("SELECT body FROM records WHERE kind='job' AND id='legacy'")
        .get()
        .body.includes('abc\\/def'),
    );
    assert.equal(
      store.images.restoreBody('job', {
        body: store.db.prepare("SELECT body FROM records WHERE kind='job' AND id='legacy'").get()
          .body,
        tenant: 'a',
      }),
      original,
    );
  } finally {
    store.close();
  }
  store = new Store(path, { now });
  try {
    assert.deepEqual(store.get('job', 'legacy'), JSON.parse(original));
    assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 1);
  } finally {
    store.close();
  }
});

test('migration accepts mixed inline and referenced rows after an interrupted upgrade', (t) => {
  const path = join(tempDir('image-storage-mixed-'), 'db.sqlite');
  let store = new Store(path, { now });
  const saved = store.put('build', {
    id: 'already-packed',
    tenantId: 'a',
    recipe: { iconBase64: image },
  });
  store.close();
  const db = new DatabaseSync(path);
  db.exec('UPDATE image_storage_migration SET completed=0,cursor=0');
  db.prepare('INSERT INTO records VALUES(?,?,?,?)').run(
    'build',
    'inline',
    'a',
    JSON.stringify({ id: 'inline', tenantId: 'a', recipe: { iconBase64: image } }),
  );
  db.close();
  store = new Store(path, { now });
  t.after(() => store.close());
  assert.deepEqual(store.get('build', saved.id, 'a'), saved);
  assert.equal(store.get('build', 'inline', 'a').recipe.iconBase64, image);
  assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 1);
});

test('a failed migration batch rolls back assets and resumes from its committed checkpoint', (t) => {
  const path = join(tempDir('image-storage-resume-'), 'db.sqlite');
  let db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,tenant TEXT NOT NULL DEFAULT '',body TEXT NOT NULL,PRIMARY KEY(kind,id))",
  );
  for (let i = 0; i < 45; i++)
    db.prepare('INSERT INTO records VALUES(?,?,?,?)').run(
      'job',
      `job-${i}`,
      'a',
      JSON.stringify({
        id: `job-${i}`,
        tenantId: 'a',
        payload: { recipe: { iconBase64: image + (i < 20 ? 'first' : 'second') } },
      }),
    );
  db.exec(
    "CREATE TRIGGER interrupt_images BEFORE UPDATE ON records WHEN old.id='job-25' BEGIN SELECT RAISE(ABORT,'simulated interruption'); END",
  );
  db.close();
  assert.throws(() => new Store(path, { now }), /simulated interruption/);
  db = new DatabaseSync(path);
  assert.equal(db.prepare('SELECT cursor FROM image_storage_migration').get().cursor, 20);
  assert.equal(db.prepare('SELECT count(*) n FROM image_assets').get().n, 1);
  assert.ok(db.prepare("SELECT body FROM records WHERE id='job-20'").get().body.includes(image));
  db.exec('DROP TRIGGER interrupt_images');
  db.close();
  const store = new Store(path, { now });
  t.after(() => store.close());
  assert.equal(store.all('job', 'a').length, 45);
  assert.equal(store.get('job', 'job-25', 'a').payload.recipe.iconBase64, image + 'second');
  assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 2);
  assert.equal(
    store.db.prepare('SELECT completed FROM image_storage_migration').get().completed,
    1,
  );
});

test('a complete SQLite backup restores all historical images without extra image files', (t) => {
  const { store, path } = fixture(t);
  const saved = store.put('job', {
    id: 'job',
    tenantId: 'a',
    payload: {
      recipe: { iconBase64: image },
      settings: { psadtBranding: { bannerBase64: image } },
    },
  });
  const backup = path + '.backup';
  store.db.exec(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
  const restored = new Store(backup, { now });
  t.after(() => restored.close());
  assert.deepEqual(restored.get('job', 'job', 'a'), saved);
  assert.equal(restored.db.prepare('SELECT count(*) n FROM image_assets').get().n, 1);
});

test('image-like JSON text in scripts stays text and does not create references', (t) => {
  const { store } = fixture(t);
  const message = JSON.stringify({ iconBase64: image });
  const saved = store.put('job', {
    id: 'script',
    tenantId: 'a',
    message,
    payload: { recipe: { postInstallScript: message } },
  });
  assert.deepEqual(store.get('job', 'script', 'a'), saved);
  assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 0);
});

test('references cannot resolve another customer image and corrupt asset contents fail closed', (t) => {
  const { store } = fixture(t);
  store.put('build', { id: 'owned', tenantId: 'a', recipe: { iconBase64: image } });
  const packed = JSON.parse(
    store.db.prepare("SELECT body FROM records WHERE kind='build' AND id='owned'").get().body,
  );
  packed.id = 'foreign';
  packed.tenantId = 'b';
  store.db
    .prepare('INSERT INTO records VALUES(?,?,?,?)')
    .run('build', 'foreign', 'b', JSON.stringify(packed));
  store.db.prepare('INSERT INTO image_record_format VALUES(?,?,1)').run('build', 'foreign');
  assert.throws(() => store.get('build', 'foreign', 'b'), /integrity check/);
  assert.equal(store.get('build', 'owned', 'b'), null);
  const asset = store.db.prepare('SELECT digest FROM image_assets').get();
  store.db
    .prepare('INSERT INTO image_assets VALUES(?,?,?)')
    .run('customer:b', asset.digest, JSON.stringify('corrupted'));
  assert.throws(() => store.get('build', 'foreign', 'b'), /integrity check/);
  assert.equal(store.get('build', 'owned', 'a').recipe.iconBase64, image);
  assert.throws(
    () => store.db.prepare('UPDATE image_assets SET encoded=?').run(JSON.stringify('changed')),
    /immutable/,
  );
});

test('metadata-preserving rewrites retain deduplication and complete snapshots', (t) => {
  const { store } = fixture(t);
  const saved = store.put('job', {
    id: 'job',
    tenantId: 'a',
    payload: { recipe: { iconBase64: image } },
  });
  store.rewrite('job', 'job', JSON.stringify({ ...saved, status: 'recovered' }));
  const read = store.get('job', 'job', 'a');
  assert.equal(read.updatedAt, saved.updatedAt);
  assert.equal(read.status, 'recovered');
  assert.equal(read.payload.recipe.iconBase64, image);
  assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 1);
  assert.ok(
    !store.db
      .prepare("SELECT body FROM records WHERE kind='job' AND id='job'")
      .get()
      .body.includes(image),
  );
});

test('legacy strings that resemble internal references remain literal across migration', (t) => {
  const path = join(tempDir('image-storage-literal-reference-'), 'db.sqlite');
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,tenant TEXT NOT NULL DEFAULT '',body TEXT NOT NULL,PRIMARY KEY(kind,id))",
  );
  const literal =
    '@flytimp-image-v1:' + createHash('sha256').update(JSON.stringify('original')).digest('hex');
  for (const [id, value] of [
    ['first', 'original'],
    ['literal', literal],
  ])
    db.prepare('INSERT INTO records VALUES(?,?,?,?)').run(
      'build',
      id,
      'a',
      JSON.stringify({ id, tenantId: 'a', recipe: { iconBase64: value } }),
    );
  db.close();
  const store = new Store(path, { now });
  t.after(() => store.close());
  assert.equal(store.get('build', 'literal', 'a').recipe.iconBase64, literal);
  assert.equal(store.get('build', 'first', 'a').recipe.iconBase64, 'original');
  assert.equal(store.db.prepare('SELECT count(*) n FROM image_assets').get().n, 2);
});

test('raw inline rewrites and reused identities cannot inherit encoded interpretation', (t) => {
  const { store } = fixture(t);
  store.put('job', { id: 'reused', tenantId: 'a', payload: { recipe: { iconBase64: image } } });
  const packed = store.db
    .prepare("SELECT body FROM records WHERE kind='job' AND id='reused'")
    .get();
  const literal = JSON.parse(packed.body).payload.recipe.iconBase64;
  const inline = JSON.stringify({ id: 'reused', tenantId: 'a', recipe: { iconBase64: literal } });
  store.db.prepare("UPDATE records SET body=? WHERE kind='job' AND id='reused'").run(inline);
  assert.equal(store.get('job', 'reused', 'a').recipe.iconBase64, literal);
  store.put('job', { id: 'reused', tenantId: 'a', recipe: { iconBase64: image } });
  store.remove('job', 'reused');
  store.db.prepare('INSERT INTO records VALUES(?,?,?,?)').run('job', 'reused', 'a', inline);
  assert.equal(store.get('job', 'reused', 'a').recipe.iconBase64, literal);
});

test('metadata projections preserve literal reference-like profile labels', (t) => {
  const { store } = fixture(t);
  const profileName = '@flytimp-image-v1:example';
  store.put('libraryRevision', {
    id: 'revision',
    libraryId: 'library',
    revision: 1,
    recipe: { profileName, iconBase64: image },
  });
  assert.deepEqual(store.overviews('libraryRevision'), [
    { libraryId: 'library', revision: 1, profileName },
  ]);
});
