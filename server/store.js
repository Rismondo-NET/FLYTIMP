import { systemNow } from './clock.js';
import { assertRecipeWriteAllowed } from './installation-context.js';
import { profileRecord, profileNameKey } from './profiles.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { historySummary, reportColumns, reportOverview } from './reporting-summary.js';
import { rolloutForStorage } from './ring-failure-breaker.js';
import { stagesForStorage } from './stage-check.js';
import { initializeRecordOverviews } from './record-overviews.js';
import { currentReports, initializeReportIndex, undoSavepoint } from './report-index.js';
import { ImageStorage } from './image-storage.js';

const statementLimit = 256;
const isoTimestamp =
  '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z';
const queuedAt = `CASE
  WHEN json_extract(body,'$.notBefore') GLOB '${isoTimestamp}'
    AND json_extract(body,'$.createdAt') GLOB '${isoTimestamp}'
  THEN CASE WHEN julianday(json_extract(body,'$.createdAt')) IS NOT NULL
    THEN json_extract(body,'$.notBefore') ELSE '' END
  ELSE '' END`;
const artifactPaths = ['packagePath', 'detectionPath', 'requirementPath', 'iconPath', 'sourcePath'];
const consoleScope = (kind, tenant, id) =>
  kind === 'tenant' ? id : kind === 'authProvider' ? '' : tenant;
const inside = (path) => path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);

export class Store {
  /** @param {string} file SQLite database path. */
  constructor(
    file,
    { now = systemNow, dataDir = file === ':memory:' ? undefined : dirname(file) } = {},
  ) {
    mkdirSync(dirname(file), { recursive: true });
    this.file = file === ':memory:' ? null : resolve(file);
    this.dataDir = dataDir === undefined ? null : resolve(dataDir);
    this.revision = 0;
    this.globalConsoleRevision = 0;
    this.tenantConsoleRevisions = new Map();
    /** @type {Map<string, import('node:sqlite').StatementSync>} */
    this.statements = new Map();
    this.now = now;
    /** @type {import('./cleanup-history.js').CleanupHistory | undefined} */
    this.cleanupHistory = undefined;
    this.kindRevisions = new Map();
    /** @type {{kinds: string[], notify: () => void}[]} */
    this.recordListeners = [];
    this.db = new DatabaseSync(file);
    // Reads run on the server's only thread. With SQLite's default of 2 MB, each worker pass reads
    // the same tables from disk again, and a slow disk then holds up every request. Keep 64 MB.
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-65536;
      CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL,id TEXT NOT NULL,tenant TEXT NOT NULL DEFAULT '',body TEXT NOT NULL,PRIMARY KEY(kind,id));
      CREATE INDEX IF NOT EXISTS tenant_records ON records(kind,tenant);
      CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT,at TEXT NOT NULL,actor TEXT NOT NULL,tenant TEXT,action TEXT NOT NULL,detail TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audit_tenant_seq ON audit(tenant,seq);
      CREATE INDEX IF NOT EXISTS audit_tenant_action ON audit(tenant,action,seq);
      CREATE INDEX IF NOT EXISTS audit_age ON audit(at);
      CREATE INDEX IF NOT EXISTS job_status_due ON records(json_extract(body,'$.status'),${queuedAt}) WHERE kind='job';
      CREATE INDEX IF NOT EXISTS recipe_application ON records(tenant,json_extract(body,'$.applicationId')) WHERE kind='recipe';
      CREATE INDEX IF NOT EXISTS session_expiry ON records(coalesce(json_extract(body,'$.expires'),0)) WHERE kind='session';
      CREATE INDEX IF NOT EXISTS build_reuse_installer ON records(json_extract(body,'$.release.version'),json_extract(body,'$.release.uri'),tenant) WHERE kind='build' AND json_type(body,'$.installerFacts')='object';
      CREATE INDEX IF NOT EXISTS notification_pending ON records(tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.nextAttemptAt')) WHERE kind='notificationOutbox' AND json_extract(body,'$.status')='pending';
      CREATE INDEX IF NOT EXISTS notification_sending ON records(tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.leaseUntil')) WHERE kind='notificationOutbox' AND json_extract(body,'$.status')='sending';
      CREATE INDEX IF NOT EXISTS notification_event_delivery ON records(tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.eventId'),json_extract(body,'$.status')) WHERE kind='notificationOutbox';
      CREATE INDEX IF NOT EXISTS notification_digest ON records(tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.digestPending')) WHERE kind='notificationEvent';
      CREATE INDEX IF NOT EXISTS notification_age ON records(kind,tenant,json_extract(body,'$.directoryId'),coalesce(json_extract(body,'$.acceptedAt'),json_extract(body,'$.finalizedAt'),json_extract(body,'$.createdAt'),json_extract(body,'$.occurredAt'),json_extract(body,'$.updatedAt')),id) WHERE kind IN ('notificationOutbox','notificationEvent','notificationObservation');
      CREATE INDEX IF NOT EXISTS report_records_scope ON records(kind,tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.appId')) WHERE kind IN ('deploymentReportRun','deploymentReportSchedule','deploymentTelemetry');
      CREATE TABLE IF NOT EXISTS report_history (id TEXT PRIMARY KEY,tenant TEXT NOT NULL,directory TEXT NOT NULL,app TEXT NOT NULL,body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS report_history_scope ON report_history(tenant,directory,app);`);
    this.images = new ImageStorage(this.db, (sql) => this.prepare(sql));
    try {
      this.images.initialize();
      initializeRecordOverviews(this.db);
      initializeReportIndex(this.db);
      // Older installations indexed setup by the last selected workspace. Keep the
      // selection in the body, but restore global scope even after a rollback.
      this.db.exec(
        "UPDATE records SET tenant='' WHERE kind='platformSetup' AND id='installation' AND tenant<>''",
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
    if (!this.get('migration', 'report-history-summary-v1'))
      this.transaction(() => {
        for (const row of this.prepare(
          "SELECT body FROM records WHERE kind='deploymentTelemetryHistory'",
        ).iterate())
          this.historyIndex(this.decode('deploymentTelemetryHistory', row));
        this.put('migration', { id: 'report-history-summary-v1', completed: true });
      });
    this.completeReportIndex();
    if (!this.get('migration', 'drop-build-reuse-key-v1'))
      this.transaction(() => {
        this.db.exec('DROP INDEX IF EXISTS build_reuse_key');
        this.put('migration', { id: 'drop-build-reuse-key-v1', completed: true });
      });
  }
  /** @param {string} sql */
  prepare(sql) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      if (this.statements.size >= statementLimit)
        this.statements.delete(this.statements.keys().next().value);
      this.statements.set(sql, statement);
    }
    return statement;
  }
  artifactPaths(record, writing) {
    if (!this.dataDir) return record;
    let updated = record;
    for (const key of artifactPaths) {
      const value = record[key];
      if (typeof value !== 'string' || !value) continue;
      const absolute = isAbsolute(value);
      if (absolute !== writing) continue;
      const path = writing ? relative(this.dataDir, value) : value;
      const target = resolve(this.dataDir, path);
      const contained = inside(path) && inside(relative(this.dataDir, target));
      if (!contained && writing) continue;
      if (updated === record) updated = { ...record };
      updated[key] = contained ? (writing ? path : target) : undefined;
    }
    return updated;
  }
  historyIndex(record) {
    this.prepare(
      'INSERT INTO report_history(id,tenant,directory,app,body) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET tenant=excluded.tenant,directory=excluded.directory,app=excluded.app,body=excluded.body',
    ).run(
      record.id,
      record.tenantId || '',
      record.directoryId || '',
      record.appId || '',
      JSON.stringify(historySummary(record)),
    );
  }
  /** The index row of a stored report, made from the report itself. It is kept for the next reader,
   * in one step with reading the report, so it never describes an earlier content. Not being able
   * to keep it, for example on a full disk, costs the next reader time and nothing else. Inside a
   * transaction it is not kept: SQLite can end the whole transaction with such an error.
   * @param {string} id @param {string} [tenant] */
  reportIndexRow(id, tenant) {
    const keep = !this.db.isTransaction;
    let row = null;
    if (keep) this.db.exec('SAVEPOINT report_index_row');
    try {
      const record = this.get('deploymentTelemetry', id, tenant);
      if (record) {
        const columns = reportColumns(record);
        row = {
          overview: JSON.stringify(reportOverview(record, columns)),
          columns: JSON.stringify(columns),
        };
        if (keep)
          this.prepare('INSERT INTO report_index(id,overview,columns) VALUES(?,?,?)').run(
            id,
            row.overview,
            row.columns,
          );
      }
      if (keep) this.db.exec('RELEASE report_index_row');
    } catch (error) {
      if (keep) undoSavepoint(this.db, 'report_index_row');
      if (!row) throw error;
    }
    return row;
  }
  /** Make the missing rows before anybody waits for them. An interrupted start continues with the
   * next report. */
  completeReportIndex() {
    for (const { id } of this.prepare(
      "SELECT id FROM records r WHERE kind='deploymentTelemetry' AND NOT EXISTS (SELECT 1 FROM report_index i WHERE i.id=r.id)",
    ).all())
      try {
        this.reportIndexRow(String(id));
      } catch {
        // Its content cannot be read. Whoever lists this connection gets the error.
      }
  }
  /** The devices of one current report in columns.
   * @param {string} id @param {string} tenant */
  reportColumns(id, tenant) {
    const row = this.prepare(
        "SELECT i.columns FROM records r LEFT JOIN report_index i ON i.id=r.id WHERE r.kind='deploymentTelemetry' AND r.id=? AND r.tenant=?",
      ).get(id, tenant),
      columns = row && (row.columns ?? this.reportIndexRow(id, tenant)?.columns);
    return columns ? JSON.parse(String(columns)) : null;
  }
  /** The current reports of one customer connection without device or user rows, in the order of
   * `all`. A report of an earlier connection that cannot be read does not matter here.
   * @param {string} tenant @param {string | undefined} directory */
  reportOverviews(tenant, directory) {
    return this.prepare(
      `SELECT id,overview FROM ${currentReports} WHERE json_extract(body,'$.directoryId')=? ORDER BY position`,
    )
      .all(tenant, directory || null)
      .flatMap((row) => {
        const id = String(row.id),
          overview = JSON.parse(
            String(row.overview ?? this.reportIndexRow(id, tenant)?.overview ?? null),
          );
        // Another process can remove or replace a report between the two reads.
        return overview?.directoryId === directory ? [{ ...overview, id }] : [];
      });
  }
  /** @param {string} tenant
   * @param {string} directory
   * @param {string} [app]
   * @param {{full?: boolean}} [options] */
  reportHistory(tenant, directory, app, { full = false } = {}) {
    const where = 'h.tenant=? AND h.directory=?' + (app === undefined ? '' : ' AND h.app=?'),
      args = app === undefined ? [tenant, directory || ''] : [tenant, directory || '', app];
    return this.prepare(
      full
        ? "SELECT r.body FROM report_history h JOIN records r ON r.kind='deploymentTelemetryHistory' AND r.id=h.id WHERE " +
            where
        : 'SELECT h.body FROM report_history h WHERE ' + where,
    )
      .all(...args)
      .map((r) => this.decode('deploymentTelemetryHistory', r, tenant));
  }
  /** @param {string} kind
   * @param {string} tenant
   * @param {string} directory
   * @param {string} [app] */
  scoped(kind, tenant, directory, app) {
    return this.prepare(
      "SELECT body FROM records WHERE kind IN ('deploymentReportRun','deploymentReportSchedule','deploymentTelemetry') AND kind=? AND tenant=? AND json_extract(body,'$.directoryId')=?" +
        (app === undefined ? '' : " AND json_extract(body,'$.appId')=?"),
    )
      .all(...(app === undefined ? [kind, tenant, directory] : [kind, tenant, directory, app]))
      .map((r) => this.decode(kind, r, tenant));
  }
  /** Read records in one kind, optionally restricted to a customer.
   * @param {string} kind
   * @param {string} [tenant]
   * Stored JSON must be interpreted using that kind's schema at the service boundary. */
  all(kind, tenant) {
    const rows =
      tenant === undefined
        ? this.prepare('SELECT id,body,tenant FROM records WHERE kind=?').all(kind)
        : this.prepare('SELECT id,body,tenant FROM records WHERE kind=? AND tenant=?').all(
            kind,
            tenant,
          );
    return rows.map((x) => this.decode(kind, x, tenant));
  }
  /** Count records in one customer without loading their bodies.
   * @param {string} kind @param {string} tenant */
  count(kind, tenant) {
    return Number(
      this.prepare('SELECT count(*) AS total FROM records WHERE kind=? AND tenant=?').get(
        kind,
        tenant,
      ).total,
    );
  }
  /** Display names only. Full recipes must be read through get/all.
   * @param {string} tenant @returns {Map<string, string>} */
  recipeNames(tenant) {
    const names = new Map();
    for (const { id, name } of this.prepare(
      "SELECT id, json_extract(body, '$.name') AS name FROM records WHERE kind='recipe' AND tenant=?",
    ).iterate(tenant)) {
      if (typeof id === 'string' && typeof name === 'string') names.set(id, name);
    }
    return names;
  }
  /** Compact job/build metadata for lists and reference checks. Use get/all for execution or writes.
   * @param {'job' | 'build' | 'libraryRevision'} kind
   * @param {string} [tenant] */
  overviews(kind, tenant) {
    const rows =
      tenant === undefined
        ? this.prepare(
            'SELECT id,tenant,body FROM record_overviews WHERE kind=? ORDER BY tenant,position',
          ).all(kind)
        : this.prepare(
            'SELECT id,tenant,body FROM record_overviews WHERE kind=? AND tenant=? ORDER BY position',
          ).all(kind, tenant);
    return rows.map((row) => this.decode(kind, row, tenant));
  }
  /** Read compact job records for one deployment profile. */
  jobOverviewsForRecipe(tenant, recipeId) {
    return this.prepare(
      `SELECT id, tenant, body FROM record_overviews
       WHERE kind='job' AND tenant=? AND json_extract(body,'$.payload.recipeId')=?
       ORDER BY position`,
    )
      .all(tenant, recipeId)
      .map((row) => this.decode('job', row, tenant));
  }
  /** Read full snapshots for one deployment profile without decoding unrelated builds.
   * @param {string} tenant
   * @param {string} recipeId */
  buildsForRecipe(tenant, recipeId) {
    return this.prepare(
      `SELECT r.body FROM record_overviews v JOIN records r ON r.kind=v.kind AND r.id=v.id
         WHERE v.kind='build' AND v.tenant=? AND json_extract(v.body,'$.recipeId')=?
         ORDER BY v.position`,
    )
      .all(tenant, recipeId)
      .map((row) => this.decode('build', row, tenant));
  }
  /** @param {{version: string, uri?: string}} release @param {string} [tenant] */
  buildsForInstallerRelease(release, tenant) {
    const base =
      "SELECT id,body,tenant FROM records WHERE kind='build' AND json_type(body,'$.installerFacts')='object' AND json_extract(body,'$.release.version')=? AND json_extract(body,'$.release.uri') IS ?";
    const identity = [release.version, release.uri ?? null];
    const rows =
      tenant === undefined
        ? this.prepare(base + ' ORDER BY tenant,rowid').all(...identity)
        : this.prepare(base + ' AND tenant=? ORDER BY rowid').all(...identity, tenant);
    return rows.map((row) => this.decode('build', row));
  }
  /** @param {string} applicationId @param {string} [tenant] */
  recipesForApplication(applicationId, tenant) {
    const base =
      "SELECT id,body,tenant FROM records WHERE kind='recipe' AND json_extract(body,'$.applicationId')=?";
    return (
      tenant === undefined
        ? this.prepare(base + ' ORDER BY rowid').all(applicationId)
        : this.prepare(base + ' AND tenant=? ORDER BY rowid').all(applicationId, tenant)
    ).map((row) => this.decode('recipe', row, tenant));
  }
  /** @param {'publication' | 'deploymentLink'} kind @param {string} tenant @param {string} appId */
  appRecords(kind, tenant, appId) {
    if (tenant === undefined || appId == null)
      return this.all(kind, tenant).filter((record) => record.appId === appId);
    const sql =
      kind === 'publication'
        ? "SELECT id,body,tenant FROM records WHERE kind='publication' AND tenant=? AND json_extract(body,'$.appId')=? ORDER BY rowid"
        : "SELECT id,body,tenant FROM records WHERE kind='deploymentLink' AND tenant=? AND json_extract(body,'$.appId')=? ORDER BY rowid";
    return this.prepare(sql)
      .all(tenant, appId)
      .map((row) => this.decode(kind, row, tenant));
  }
  /** @param {string} status */
  jobsWithStatus(status) {
    return this.prepare(
      "SELECT id,body,tenant FROM records WHERE kind='job' AND json_extract(body,'$.status')=? ORDER BY rowid",
    )
      .all(status)
      .map((row) => this.decode('job', row));
  }
  /** Skip idle dispatch scans when every queued job has a future canonical UTC timestamp.
   * Legacy timestamps and jobs that need a first-observed time still go through the selector.
   * @param {number} now */
  hasDispatchCandidate(now) {
    if (!Number.isFinite(now)) return true;
    const at = new Date(now).toISOString();
    return (
      at.length !== 24 ||
      !!this.prepare(
        `SELECT 1 FROM records WHERE kind='job' AND json_extract(body,'$.status')='queued'
       AND (${queuedAt})<=? LIMIT 1`,
      ).get(at)
    );
  }
  /** @param {number} now */
  expiredSessionIds(now) {
    // Current rows use numeric milliseconds. Include legacy string expirations and apply
    // the original JavaScript comparison to distinguish missing, null and string values.
    return this.prepare(
      `SELECT id, json_extract(body,'$.expires') AS expires, json_type(body,'$.expires') AS expiryType
      FROM records INDEXED BY session_expiry WHERE kind='session' AND coalesce(json_extract(body,'$.expires'),0)<?
      UNION ALL
      SELECT id, json_extract(body,'$.expires'), json_type(body,'$.expires')
      FROM records INDEXED BY session_expiry WHERE kind='session' AND coalesce(json_extract(body,'$.expires'),0)>='' `,
    )
      .all(now)
      .filter((row) => row.expiryType !== null && Number(row.expires) < now)
      .map((row) => String(row.id));
  }
  /** Find a record; customer mismatch and absence both return null.
   * @param {string} kind
   * @param {string} id
   * @param {string} [tenant] */
  get(kind, id, tenant) {
    const row = this.prepare('SELECT id,body,tenant FROM records WHERE kind=? AND id=?').get(
      kind,
      id,
    );
    if (!row || (tenant !== undefined && row.tenant !== tenant)) return null;
    return this.decode(kind, row, tenant);
  }
  /** Whether a record exists for that customer, without reading or decoding its body.
   * @param {string} kind
   * @param {string} id
   * @param {string} tenant */
  exists(kind, id, tenant) {
    return !!this.prepare('SELECT 1 FROM records WHERE kind=? AND id=? AND tenant=?').get(
      kind,
      id,
      tenant,
    );
  }
  /** Decode a direct SQL snapshot read through the same image boundary.
   * @param {string} kind
   * @param {Record<string, import('node:sqlite').SQLOutputValue>} row
   * @param {string} [tenant] */
  decode(kind, row, tenant) {
    const record = this.images.decode(kind, row, tenant);
    return kind === 'build' ? this.artifactPaths(record, false) : record;
  }
  /** Internal metadata-preserving rewrite; never assigns new timestamps.
   * @param {string} kind
   * @param {string} id
   * @param {string} body */
  rewrite(kind, id, body) {
    const row = this.prepare('SELECT tenant FROM records WHERE kind=? AND id=?').get(kind, id);
    if (!row) return;
    this.images.write(kind, id, row.tenant, body, (packed) =>
      this.prepare('UPDATE records SET body=? WHERE kind=? AND id=?').run(packed, kind, id),
    );
  }
  /** Upsert one record and return its assigned identity and modification time.
   * Recipe writes also normalize profile identity and enforce installation policy.
   * @template {object} T
   * @param {string} kind
   * @param {T & {id?: string, tenantId?: string}} value
   * @returns {T & import('../types/contracts.js').RecordIdentity & {updatedAt: string}} */
  put(kind, value) {
    if (kind === 'recipe')
      assertRecipeWriteAllowed(
        this,
        value.tenantId ? this.get('tenant', value.tenantId) : null,
        value,
      );
    const obj = {
      ...(kind === 'recipe'
        ? profileRecord(value)
        : kind === 'rollout'
          ? rolloutForStorage(stagesForStorage(value))
          : value),
      id: value.id || randomUUID(),
      updatedAt: new Date(this.now()).toISOString(),
    };
    if (kind === 'recipe' && !obj.isDefaultProfile && profileNameKey(obj.profileName) === 'default')
      throw Object.assign(Error('Default is reserved for the original deployment profile'), {
        status: 409,
      });
    if (
      kind === 'recipe' &&
      this.recipesForApplication(obj.applicationId, obj.tenantId).some(
        (r) =>
          r.id !== obj.id &&
          (profileNameKey(r.profileName) === profileNameKey(obj.profileName) ||
            (r.isDefaultProfile && obj.isDefaultProfile)),
      )
    )
      throw Object.assign(
        Error('This deployment profile already exists for this application variant'),
        { status: 409 },
      );
    // Setup's tenantId selects a workspace; it does not own the installation.
    const tenant = kind === 'platformSetup' && obj.id === 'installation' ? '' : obj.tenantId || '';
    const stored = kind === 'build' ? this.artifactPaths(obj, true) : obj;
    if (kind === 'deploymentTelemetryHistory') this.db.exec('SAVEPOINT history_write');
    try {
      this.images.write(kind, obj.id, tenant, JSON.stringify(stored), (packed) => {
        // A transfer creates a new identity. An ordinary write never reassigns one,
        // including to or from global scope. Reject inside the image savepoint.
        const write = this.prepare(
          'INSERT INTO records(kind,id,tenant,body) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body WHERE records.tenant=excluded.tenant',
        ).run(kind, obj.id, tenant, packed);
        if (!write.changes)
          throw Object.assign(Error('Record ownership conflict'), { status: 409 });
      });
      if (kind === 'deploymentTelemetryHistory') {
        this.historyIndex(obj);
        this.db.exec('RELEASE history_write');
      }
    } catch (error) {
      if (kind === 'deploymentTelemetryHistory')
        this.db.exec('ROLLBACK TO history_write; RELEASE history_write');
      this.images.clear();
      throw error;
    }
    this.changed(kind, consoleScope(kind, tenant, obj.id));
    return kind === 'build' ? this.artifactPaths(stored, false) : obj;
  }
  /** @param {string} kind */
  changed(kind, tenant = '') {
    this.revision++;
    if (kind !== 'session') {
      if (tenant) this.tenantConsoleRevisions.set(tenant, this.revision);
      else this.globalConsoleRevision = this.revision;
    }
    this.kindRevisions.set(kind, (this.kindRevisions.get(kind) || 0) + 1);
    if (!this.db.isTransaction)
      for (const listener of this.recordListeners)
        if (listener.kinds.includes(kind)) listener.notify();
  }
  /** Observe changes after they commit. Listeners handle their own errors. */
  onRecordsChanged(kinds, notify) {
    this.recordListeners.push({ kinds, notify });
  }
  /** @param {string[]} kinds
   * @returns {string} */
  revisions(kinds) {
    return kinds.map((kind) => this.kindRevisions.get(kind) || 0).join(':');
  }
  /** @param {string} kind
   * @param {string} id
   * @returns {void} */
  remove(kind, id) {
    if (kind === 'deploymentTelemetryHistory') this.db.exec('SAVEPOINT history_remove');
    let removed;
    try {
      removed = this.prepare('DELETE FROM records WHERE kind=? AND id=? RETURNING tenant').get(
        kind,
        id,
      );
      if (kind === 'deploymentTelemetryHistory') {
        this.prepare('DELETE FROM report_history WHERE id=?').run(id);
        this.db.exec('RELEASE history_remove');
      }
    } catch (error) {
      if (kind === 'deploymentTelemetryHistory')
        this.db.exec('ROLLBACK TO history_remove; RELEASE history_remove');
      throw error;
    }
    if (removed) this.changed(kind, consoleScope(kind, removed.tenant, id));
  }
  /** Synchronous transaction; callers must not return a Promise.
   * @template T
   * @param {() => T & (T extends PromiseLike<unknown> ? never : unknown)} fn
   * @returns {T} */
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    const revision = this.revision,
      kinds = new Map(this.kindRevisions),
      globalRevision = this.globalConsoleRevision,
      tenantRevisions = new Map(this.tenantConsoleRevisions);
    let result;
    try {
      result = fn();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.images.clear();
      this.revision = revision;
      this.kindRevisions = kinds;
      this.globalConsoleRevision = globalRevision;
      this.tenantConsoleRevisions = tenantRevisions;
      throw error;
    }
    for (const listener of this.recordListeners)
      if (listener.kinds.some((kind) => kinds.get(kind) !== this.kindRevisions.get(kind)))
        listener.notify();
    return result;
  }
  /** @param {string} actor
   * @param {string} tenant
   * @param {string} action
   * @param {object} [detail]
   * @returns {void} */
  audit(actor, tenant, action, detail = {}) {
    this.prepare('INSERT INTO audit(at,actor,tenant,action,detail) VALUES(?,?,?,?,?)').run(
      new Date(this.now()).toISOString(),
      actor,
      tenant || '',
      action,
      JSON.stringify(detail),
    );
    // The state read returns a customer's audit events, so a customer audit is a change.
    // Platform audits (no customer) are not returned and must not move the console revision:
    // the scheduler records failures with no customer on every tick.
    if (tenant) this.changed('audit', tenant);
  }
  /** @param {string} tenant */
  events(tenant) {
    return this.prepare('SELECT * FROM audit WHERE tenant=? ORDER BY seq DESC LIMIT 150')
      .all(tenant)
      .map((x) => ({ ...x, detail: JSON.parse(/** @type {string} */ (x.detail)) }));
  }
  /** @param {number} days @param {string[]} [notificationTenants] Active notification configurations, if known. */
  pruneAudit(days, notificationTenants) {
    const cutoff = new Date(this.now() - days * 86400000).toISOString();
    const audiences =
      notificationTenants === undefined ? null : JSON.stringify(notificationTenants);
    return this.transaction(() => {
      // These actions are consulted after the fact for trust, profile names or build deduplication.
      // Keep notification input ahead of its directory-specific reader's cursor as well.
      const removed = this.prepare(
        `DELETE FROM audit WHERE seq IN (
        SELECT a.seq FROM audit a WHERE a.at<?
          AND a.action NOT IN ('signer.migrated','application.removed','build.skipped.unchanged')
          AND NOT EXISTS (
            SELECT 1 FROM records c LEFT JOIN records s
              ON s.kind='notificationState' AND s.id=c.id AND s.tenant=c.tenant
              AND json_extract(s.body,'$.directoryId') IS json_extract(c.body,'$.directoryId')
            WHERE c.kind='notificationConfig' AND c.id=a.tenant AND c.tenant=a.tenant
              AND (? IS NULL OR c.tenant IN (SELECT value FROM json_each(?)))
              AND a.seq>coalesce(json_extract(s.body,'$.cursor'),0)
          ) ORDER BY a.at,a.seq LIMIT 1000
      ) RETURNING tenant`,
      ).all(cutoff, audiences, audiences);
      for (const tenant of new Set(removed.map((row) => row.tenant)))
        if (tenant) this.changed('audit', String(tenant));
      return removed.length;
    });
  }
  close() {
    this.statements.clear();
    this.images.clear();
    this.db.close();
  }
}
