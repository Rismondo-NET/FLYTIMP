// What lists read about every current device report of a customer, without its device and user
// rows: its overview and its devices in columns. `records` stays authoritative: it alone says
// whose report it is, and every write to it drops the derived row. Store.reportIndexRow is the only
// place that makes one: at the start, after collecting a report, or for the first reader.
//
// Raise this number with every change of the table, a trigger or a stored field. The next start
// drops the index and builds it again from the stored reports. This also covers a newer version
// that was replaced by an older one with another number.
const reportIndexFormat = 5;

/** The current reports of one customer, for a FROM clause with that customer as its parameter.
 * A report without an overview is read whole, so a missing row costs time and never evidence. */
export const currentReports = `(SELECT r.id, r.rowid AS position, i.overview, coalesce(i.overview,r.body) AS body
  FROM records r LEFT JOIN report_index i ON i.id=r.id WHERE r.kind='deploymentTelemetry' AND r.tenant=?)`;

/** Undo a failed savepoint. SQLite can have undone it already; the first error is the one to report.
 * @param {import('node:sqlite').DatabaseSync} db @param {string} name */
export function undoSavepoint(db, name) {
  try {
    db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
  } catch {}
}

/** @param {import('node:sqlite').DatabaseSync} db */
export function initializeReportIndex(db) {
  const triggers = Object.entries({
    // Also fires for a REPLACE, which deletes the old record without a delete trigger.
    insert: `WHEN new.kind='deploymentTelemetry' BEGIN DELETE FROM report_index WHERE id=new.id`,
    update: `WHEN 'deploymentTelemetry' IN (old.kind,new.kind) BEGIN DELETE FROM report_index WHERE id IN (old.id,new.id)`,
    delete: `WHEN old.kind='deploymentTelemetry' BEGIN DELETE FROM report_index WHERE id=old.id`,
  });
  db.exec('SAVEPOINT report_index_setup');
  try {
    // Not a `migration` record: the release check compares those before and after an update.
    db.exec('CREATE TABLE IF NOT EXISTS report_index_format (format INTEGER NOT NULL)');
    if (db.prepare('SELECT format FROM report_index_format').get()?.format !== reportIndexFormat)
      db.exec(`${triggers.map(([event]) => `DROP TRIGGER IF EXISTS report_index_${event};`).join('')}
        DROP TABLE IF EXISTS report_index;
        DELETE FROM report_index_format;
        INSERT INTO report_index_format VALUES(${reportIndexFormat});`);
    // The triggers live in the database, so they also cover a version that does not know the index.
    db.exec(`
      CREATE TABLE IF NOT EXISTS report_index (id TEXT PRIMARY KEY,overview TEXT NOT NULL,columns TEXT NOT NULL);
      ${triggers.map(([event, action]) => `CREATE TRIGGER IF NOT EXISTS report_index_${event} AFTER ${event} ON records ${action}; END;`).join('')}
      RELEASE report_index_setup;`);
  } catch (error) {
    undoSavepoint(db, 'report_index_setup');
    throw error;
  }
}
