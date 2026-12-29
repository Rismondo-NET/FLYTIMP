import { createHash } from 'node:crypto';

const imageKeys = new Set(['iconBase64', 'logoBase64', 'logoDarkBase64', 'bannerBase64']);
const prefix = '@flytimp-image-v1:';
const reference = /^@flytimp-image-v1:([a-f0-9]{64})$/;
const guardAssetDeletion = `CREATE TRIGGER IF NOT EXISTS image_assets_immutable_delete
  BEFORE DELETE ON image_assets BEGIN
    SELECT RAISE(ABORT,'Image snapshots are immutable');
  END;`;
// Only formatted records can own references. Overviews are transactional projections
// of those same bodies and can remove image fields but cannot introduce references.
const imageReferences = `WITH referenced(scope,digest) AS MATERIALIZED (
  SELECT DISTINCT CASE WHEN r.kind='tenant' THEN 'customer:'||r.id
    WHEN r.tenant<>'' THEN 'customer:'||r.tenant ELSE 'shared' END,
    substr(j.atom,${prefix.length + 1})
  FROM image_record_format f JOIN records r ON r.kind=f.kind AND r.id=f.id
  JOIN json_tree(r.body) j
  WHERE f.version=1 AND j.key IN (${[...imageKeys].map((key) => `'${key}'`).join(',')})
    AND j.type='text' AND substr(j.atom,1,${prefix.length})='${prefix}'
), unreferenced(scope,digest) AS (
  SELECT scope,digest FROM image_assets EXCEPT SELECT scope,digest FROM referenced
)`;
const digest = (encoded) => createHash('sha256').update(encoded, 'utf8').digest('hex');
const scopeFor = (kind, tenant, id) =>
  kind === 'tenant' ? 'customer:' + id : tenant ? 'customer:' + tenant : 'shared';

// Lex complete JSON strings, so quoted JSON inside scripts/messages is never
// interpreted as a field. Splice only image value tokens: whitespace, escaping,
// property order and every byte outside those tokens survive legacy migration.
function rewriteImages(body, replace) {
  if (!body.includes('Base64') && !body.includes('\\u')) return body;
  let previous = '',
    key,
    quoted,
    end = 0;
  const parts = [];
  // Regex engines keep a backtrack entry per loop iteration and overflow on large strings.
  for (let index = 0; index < body.length;) {
    const start = index,
      code = body.charCodeAt(index++);
    if (code === 34) {
      while (true) {
        const quote = body.indexOf('"', index);
        if (quote === -1) throw new SyntaxError('Unterminated JSON string');
        let slash = quote;
        while (slash > start && body.charCodeAt(slash - 1) === 92) slash--;
        index = quote + 1;
        if ((quote - slash) % 2 === 0) break;
      }
    } else if (
      code !== 123 &&
      code !== 125 &&
      code !== 91 &&
      code !== 93 &&
      code !== 58 &&
      code !== 44
    )
      continue;
    const token = body.slice(start, index);
    if (token.startsWith('"')) {
      if (previous === ':' && imageKeys.has(key)) {
        const next = replace(token);
        if (next !== token) {
          parts.push(body.slice(end, start), next);
          end = start + token.length;
        }
      }
      quoted = token;
    } else if (token === ':') key = previous === 'string' ? JSON.parse(quoted) : undefined;
    else key = undefined;
    previous = token.startsWith('"') ? 'string' : token;
  }
  return parts.length ? parts.join('') + body.slice(end) : body;
}

/** Internal immutable image storage. References never cross the Store/API boundary. */
export class ImageStorage {
  /** Construction is read-only, including on legacy databases used by verification tools.
   * @param {import('node:sqlite').DatabaseSync} db */
  constructor(db, prepare = (sql) => db.prepare(sql)) {
    this.db = db;
    this.prepare = prepare;
    this.cache = new Map();
    this.cacheBytes = 0;
    this.hasFormats = !!db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='image_record_format'")
      .get();
  }
  initialize() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS image_assets (
        scope TEXT NOT NULL,digest TEXT NOT NULL,encoded TEXT NOT NULL,
        PRIMARY KEY(scope,digest)
      );
      CREATE TABLE IF NOT EXISTS image_storage_migration (
        version INTEGER PRIMARY KEY,cursor INTEGER NOT NULL,completed INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS image_record_format (
        kind TEXT NOT NULL,id TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(kind,id)
      );
      CREATE TRIGGER IF NOT EXISTS image_record_format_delete AFTER DELETE ON records BEGIN
        DELETE FROM image_record_format WHERE kind=old.kind AND id=old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS image_record_format_update AFTER UPDATE OF body,tenant ON records BEGIN
        DELETE FROM image_record_format WHERE (kind=old.kind AND id=old.id) OR (kind=new.kind AND id=new.id);
      END;
      CREATE TRIGGER IF NOT EXISTS image_record_format_move AFTER UPDATE OF kind,id ON records
        WHEN old.kind<>new.kind OR old.id<>new.id BEGIN
        UPDATE image_record_format SET kind=new.kind,id=new.id WHERE kind=old.kind AND id=old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS image_assets_immutable_update BEFORE UPDATE ON image_assets BEGIN
        SELECT RAISE(ABORT,'Image snapshots are immutable');
      END;
      ${guardAssetDeletion}
      INSERT OR IGNORE INTO image_storage_migration VALUES(1,0,0);
    `);
    this.hasFormats = true;
    this.migrate();
  }
  formatted(kind, id) {
    return (
      typeof id === 'string' &&
      this.hasFormats &&
      !!this.prepare('SELECT 1 FROM image_record_format WHERE kind=? AND id=? AND version=1').get(
        kind,
        id,
      )
    );
  }
  format(kind, id, encoded) {
    if (encoded)
      this.prepare('INSERT OR IGNORE INTO image_record_format VALUES(?,?,1)').run(kind, id);
    else this.prepare('DELETE FROM image_record_format WHERE kind=? AND id=?').run(kind, id);
  }
  clear() {
    this.cache.clear();
    this.cacheBytes = 0;
  }
  /** Count orphaned images or collect one batch while holding the database write lock. */
  collect({ dryRun = true } = {}) {
    if (dryRun)
      return Number(
        this.prepare(`${imageReferences} SELECT count(*) AS n FROM unreferenced`).get().n,
      );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DROP TRIGGER image_assets_immutable_delete');
      const removed = this.prepare(
        `${imageReferences}
        DELETE FROM image_assets WHERE (scope,digest) IN (SELECT scope,digest FROM unreferenced LIMIT 500)`,
      ).run().changes;
      this.db.exec(guardAssetDeletion);
      this.db.exec('COMMIT');
      if (removed) this.clear();
      return Number(removed);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  asset(scope, hash, cacheDuringWrite = false) {
    const key = JSON.stringify([scope, hash]);
    const cached = this.cache.get(key);
    if (cached) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    const row = this.prepare('SELECT encoded FROM image_assets WHERE scope=? AND digest=?').get(
      scope,
      hash,
    );
    if (!row || typeof row.encoded !== 'string' || digest(row.encoded) !== hash)
      throw Error('Stored image snapshot is missing or failed its integrity check');
    const value = JSON.parse(row.encoded);
    if (typeof value !== 'string') throw Error('Stored image snapshot is not a string');
    const asset = { encoded: row.encoded, value };
    const bytes =
      Buffer.byteLength(key) + Buffer.byteLength(asset.encoded) + Buffer.byteLength(value);
    // Keep several branded customers and dozens of uploaded icons warm within 32 MiB.
    const entryLimit = 128,
      byteLimit = 32 * 1024 * 1024;
    // Only our own outermost write can warm the cache before commit. It clears
    // the cache on rollback, while a caller's raw transaction may not.
    if ((cacheDuringWrite || !this.db.isTransaction) && bytes <= byteLimit) {
      while (this.cache.size >= entryLimit || this.cacheBytes + bytes > byteLimit) {
        const first = this.cache.keys().next().value;
        this.cacheBytes -= this.cache.get(first).bytes;
        this.cache.delete(first);
      }
      this.cache.set(key, { ...asset, bytes });
      this.cacheBytes += bytes;
    }
    return asset;
  }
  encode(kind, id, tenant, body, { migrating = false, cacheDuringWrite = false } = {}) {
    const scope = scopeFor(kind, tenant, id),
      seen = new Map();
    return rewriteImages(body, (encoded) => {
      const value = JSON.parse(encoded);
      if (typeof value !== 'string' || !value) return encoded;
      const ref = reference.exec(value);
      if (migrating && ref) {
        this.asset(scope, ref[1]);
        return encoded;
      }
      let hash = seen.get(encoded);
      if (!hash) {
        hash = digest(encoded);
        this.prepare('INSERT OR IGNORE INTO image_assets(scope,digest,encoded) VALUES(?,?,?)').run(
          scope,
          hash,
          encoded,
        );
        if (this.asset(scope, hash, cacheDuringWrite).encoded !== encoded)
          throw Error('Image snapshot digest collision');
        seen.set(encoded, hash);
      }
      return JSON.stringify(prefix + hash);
    });
  }
  /** @param {string} kind
   * @param {Record<string, import('node:sqlite').SQLOutputValue>} row
   * @param {string} [tenant] */
  decode(kind, row, tenant) {
    const value = JSON.parse(String(row.body));
    if (!String(row.body).includes(prefix) || !this.formatted(kind, row.id ?? value.id))
      return value;
    const scope = scopeFor(kind, tenant ?? row.tenant ?? value.tenantId ?? '', row.id ?? value.id);
    const visit = (object) => {
      if (!object || typeof object !== 'object') return;
      for (const key of Object.keys(object)) {
        const child = object[key],
          ref = imageKeys.has(key) && typeof child === 'string' && reference.exec(child);
        if (ref) object[key] = this.asset(scope, ref[1]).value;
        else visit(child);
      }
    };
    visit(value);
    return value;
  }
  /** Reconstruct original serialized bytes for migration and read-only integrity tools.
   * @param {string} kind
   * @param {Record<string, import('node:sqlite').SQLOutputValue>} row
   * @param {string} [tenant] */
  restoreBody(kind, row, tenant) {
    const body = String(row.body);
    if (!body.includes(prefix)) return body;
    const value = JSON.parse(body);
    if (!this.formatted(kind, row.id ?? value.id)) return body;
    const scope = scopeFor(kind, tenant ?? row.tenant ?? value.tenantId ?? '', row.id ?? value.id);
    return rewriteImages(body, (encoded) => {
      const ref = reference.exec(JSON.parse(encoded));
      return ref ? this.asset(scope, ref[1]).encoded : encoded;
    });
  }
  /** Persist assets and their owning record in one transaction/savepoint. */
  write(kind, id, tenant, body, save) {
    const cacheDuringWrite = !this.db.isTransaction;
    this.db.exec('SAVEPOINT image_storage_write');
    try {
      const packed = this.encode(kind, id, tenant, body, { cacheDuringWrite });
      save(packed);
      this.format(kind, id, packed !== body);
      this.db.exec('RELEASE image_storage_write');
    } catch (error) {
      this.clear();
      this.db.exec('ROLLBACK TO image_storage_write; RELEASE image_storage_write');
      throw error;
    }
  }
  migrate() {
    while (true) {
      const progress = this.prepare(
        'SELECT cursor,completed FROM image_storage_migration WHERE version=1',
      ).get();
      if (progress.completed) return;
      this.db.exec('SAVEPOINT image_storage_batch');
      try {
        const rows = this.prepare(
          'SELECT rowid AS position FROM records WHERE rowid>? ORDER BY rowid LIMIT 20',
        ).all(progress.cursor);
        for (const { position } of rows) {
          const row = this.prepare('SELECT kind,id,tenant,body FROM records WHERE rowid=?').get(
            position,
          );
          const original = String(row.body);
          const expanded = this.restoreBody(String(row.kind), row);
          const wasEncoded = this.formatted(row.kind, row.id);
          const packed = this.encode(row.kind, row.id, row.tenant, original, {
            migrating: wasEncoded,
          });
          if (packed !== original) {
            JSON.parse(original);
            this.prepare('UPDATE records SET body=? WHERE kind=? AND id=?').run(
              packed,
              row.kind,
              row.id,
            );
          }
          this.format(row.kind, row.id, wasEncoded || packed !== original);
          if (this.restoreBody(String(row.kind), { ...row, body: packed }) !== expanded)
            throw Error('Image migration changed snapshot bytes');
        }
        this.prepare('UPDATE image_storage_migration SET cursor=?,completed=? WHERE version=1').run(
          rows.at(-1)?.position ?? progress.cursor,
          rows.length < 20 ? 1 : 0,
        );
        this.db.exec('RELEASE image_storage_batch');
      } catch (error) {
        this.db.exec('ROLLBACK TO image_storage_batch; RELEASE image_storage_batch');
        this.clear();
        throw error;
      }
    }
  }
}
