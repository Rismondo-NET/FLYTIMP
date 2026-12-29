// Derived metadata for lists and reference checks. Never write these records back or
// use them as packaging payloads. Authoritative records keep every snapshot intact.
const projection = (row) => `CASE ${row}.kind
  WHEN 'job' THEN json_remove(${row}.body,
    '$.payload.settings', '$.payload.recipe.iconBase64',
    '$.payload.recipe.profileSettings.psadtBranding')
  WHEN 'build' THEN json_remove(${row}.body,
    '$.settings', '$.recipe.iconBase64', '$.recipe.profileSettings.psadtBranding')
  WHEN 'libraryRevision' THEN json_object(
    'libraryId', json_extract(${row}.body,'$.libraryId'),
    'revision', json_extract(${row}.body,'$.revision'),
    'profileName', coalesce(json_extract(${row}.body,'$.recipe.profileName'),'Default'))
  END`;

/** @param {import('node:sqlite').DatabaseSync} db */
export function initializeRecordOverviews(db) {
  // SQLite triggers keep inserts, moves, deletes and rollbacks atomic, including
  // direct SQL writes. Missing derived rows rebuild automatically on opening.
  db.exec('SAVEPOINT record_overviews_setup');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS record_overviews (
        kind TEXT NOT NULL, id TEXT NOT NULL, tenant TEXT NOT NULL,
        position INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(kind,id)
      );
      CREATE INDEX IF NOT EXISTS record_overviews_scope ON record_overviews(kind,tenant,position);
      CREATE INDEX IF NOT EXISTS record_overviews_build_recipe ON record_overviews(tenant,json_extract(body,'$.recipeId'),position) WHERE kind='build';
      CREATE TRIGGER IF NOT EXISTS record_overviews_insert AFTER INSERT ON records
        WHEN new.kind IN ('job','build','libraryRevision') BEGIN
        INSERT INTO record_overviews(kind,id,tenant,position,body)
        VALUES(new.kind,new.id,new.tenant,new.rowid,${projection('new')});
      END;
      CREATE TRIGGER IF NOT EXISTS record_overviews_update AFTER UPDATE ON records
        WHEN old.kind IN ('job','build','libraryRevision') OR new.kind IN ('job','build','libraryRevision') BEGIN
        DELETE FROM record_overviews WHERE kind=old.kind AND id=old.id;
        INSERT INTO record_overviews(kind,id,tenant,position,body)
        SELECT new.kind,new.id,new.tenant,new.rowid,${projection('new')}
        WHERE new.kind IN ('job','build','libraryRevision');
      END;
      CREATE TRIGGER IF NOT EXISTS record_overviews_delete AFTER DELETE ON records
        WHEN old.kind IN ('job','build','libraryRevision') BEGIN
        DELETE FROM record_overviews WHERE kind=old.kind AND id=old.id;
      END;
      INSERT INTO record_overviews(kind,id,tenant,position,body)
      SELECT r.kind,r.id,r.tenant,r.rowid,${projection('r')} FROM records r
      WHERE r.kind IN ('job','build','libraryRevision') AND NOT EXISTS (
        SELECT 1 FROM record_overviews v WHERE v.kind=r.kind AND v.id=r.id
      );
      RELEASE record_overviews_setup;
    `);
  } catch (error) {
    db.exec('ROLLBACK TO record_overviews_setup; RELEASE record_overviews_setup');
    throw error;
  }
}
