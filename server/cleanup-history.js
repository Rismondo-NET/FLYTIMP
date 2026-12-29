import { createHash } from 'node:crypto';
import { setImmediate as yieldBatch } from 'node:timers/promises';
import { z } from 'zod';

const day = 86400000;
export const cleanupHistoryLimits = Object.freeze({
  days: 365,
  itemsPerCustomer: 10000,
  nonDeletedFraction: 0.25,
  occurrences: 1000000,
  pageSize: 50,
  backfillJobs: 1000,
  backfillItems: 10000,
  filesPerItem: 20,
});
const kinds = /** @type {const} */ ([
  'local-files',
  'intune-app',
  'intune-assignment',
  'application-profile',
]);
const outcomes = /** @type {const} */ (['deleted', 'skipped', 'failed']);
// Only short, allowlisted descriptive fields enter the journal. Never copy Graph
// bodies, command lines, assignments, credentials, installer URLs or absolute paths.
export const cleanupText = (value) =>
  String(value ?? '')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /(?:"|')?(?:client_secret|clientSecret|access_token|refresh_token|password|authorization|token|sig|secret|api[-_ ]?key)(?:"|')?\s*[=:]\s*(?:"[^"]*"|'[^']*'|[^\s,;&]+)/gi,
      '[redacted]',
    )
    .replace(/https?:\/\/[^\s<>"']+/gi, '[URL omitted]')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^<>\r\n"']+/g, '[path omitted]')
    .replace(/(^|[\s'"])(\/[^\s'"<>]+)/g, '$1[path omitted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .slice(0, 500);
const timestamp = (value) => {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const number = (value) => (Number.isFinite(value) && value >= 0 ? value : null);
const occurrences = (row) =>
  row.outcome === 'deleted'
    ? 1
    : Math.max(1, Math.min(cleanupHistoryLimits.occurrences, Math.trunc(row.occurrences) || 1));
const normalizedText = (value) =>
  cleanupText(String(value ?? '').normalize('NFKC'))
    .replace(/\s+/g, ' ')
    .trim();
export function cleanupJobContext(job) {
  return {
    sourceId: job.id,
    recipeId: job.recipeId,
    directoryId: job.directoryId,
    actor: job.actor,
    automatic: !!job.automatic,
    policy: job.cleanupPolicy,
    policyRevision: job.policyRevision,
    rule: 'Outside retained versions and minimum retention age; live protections rechecked',
    approval: {
      actor: job.actor,
      at: job.approvedAt || job.createdAt,
      jobId: job.id,
      generation: job.automationGeneration,
    },
  };
}
const querySchema = z
  .object({
    kind: z.enum(kinds).optional(),
    outcome: z.enum(outcomes).optional(),
    application: z.string().min(1).max(150).optional(),
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    cursor: z.string().min(1).max(1500).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(cleanupHistoryLimits.pageSize),
  })
  .strict();

export class CleanupHistory {
  constructor(
    store,
    {
      now = store.now,
      days = cleanupHistoryLimits.days,
      itemsPerCustomer = cleanupHistoryLimits.itemsPerCustomer,
      logger = console,
    } = {},
  ) {
    this.store = store;
    this.now = now;
    this.days = Math.max(1, Math.min(3650, Math.trunc(days) || cleanupHistoryLimits.days));
    this.itemsPerCustomer = Math.max(
      1,
      Math.min(10000, Math.trunc(itemsPerCustomer) || cleanupHistoryLimits.itemsPerCustomer),
    );
    this.logger = logger;
    this.nonDeletedItemLimit = Math.floor(
      this.itemsPerCustomer * cleanupHistoryLimits.nonDeletedFraction,
    );
    this.counts = new Map();
    this.prunedAt = new Map();
    this.historyRevision = store.revisions(['cleanupHistory']);
    store.cleanupHistory = this;
    this.ready = this.start().catch(() => this.logFailure('initialization'));
  }
  logFailure(operation) {
    // Even a failing logger must not turn journal loss into cleanup failure.
    try {
      this.logger.error('Cleanup history ' + operation + ' failed; cleanup continues.');
    } catch {}
  }
  record(input) {
    try {
      // This service is the only writer. Invalidate counts after external writes
      // or transaction rollback rather than recounting a full customer per item.
      if (this.historyRevision !== this.store.revisions(['cleanupHistory'])) {
        this.counts.clear();
        this.prunedAt.clear();
      }
      if (!input.tenantId || !kinds.includes(input.kind) || !outcomes.includes(input.outcome))
        return false;
      const at = timestamp(input.at || new Date(this.now()).toISOString());
      if (!at || Date.parse(at) < this.now() - this.days * day || Date.parse(at) > this.now())
        return true;
      const build =
        input.build || (input.buildId && this.store.get('build', input.buildId, input.tenantId));
      const recipeId = input.recipeId || build?.recipeId || '';
      const recipe =
        recipeId &&
        (this.store.get('recipe', recipeId, input.tenantId) ||
          this.store.get('removedRecipe', recipeId, input.tenantId));
      const policy = input.policy;
      const row = {
        tenantId: input.tenantId,
        directoryId: cleanupText(
          input.directoryId || this.store.get('tenant', input.tenantId)?.directoryId,
        ),
        at,
        kind: input.kind,
        where: input.kind.startsWith('intune-') ? 'Intune' : 'Local storage',
        outcome: input.outcome,
        recipeId: cleanupText(recipeId),
        applicationName: cleanupText(
          input.applicationName ||
            build?.recipe?.name ||
            recipe?.name ||
            (input.kind === 'local-files' && !recipeId
              ? 'Unreferenced package output'
              : 'Application name unavailable'),
        ),
        profileName: cleanupText(build?.recipe?.profileName || recipe?.profileName),
        version: cleanupText(input.version || build?.release?.version),
        buildId: cleanupText(input.buildId || build?.id),
        appId: cleanupText(input.appId),
        assignmentId: cleanupText(input.assignmentId),
        folderId: cleanupText(input.folderId),
        fileCount:
          Number.isSafeInteger(input.fileCount) && input.fileCount >= 0 ? input.fileCount : null,
        files: (input.files || []).slice(0, cleanupHistoryLimits.filesPerItem).map(cleanupText),
        bytes:
          input.outcome === 'deleted' && Number.isSafeInteger(input.bytes) && input.bytes >= 0
            ? input.bytes
            : null,
        reason: normalizedText(input.reason),
        rule: normalizedText(input.rule || 'Manual'),
        policy: policy
          ? {
              source: cleanupText(policy.source || 'server'),
              revision: number(policy.revision ?? input.policyRevision),
              keepVersions: number(policy.keepVersions),
              minAgeDays: number(policy.minAgeDays ?? policy.maxAgeDays),
              failedDays: number(policy.failedDays),
              minFreeGiB: number(policy.minFreeGiB),
              maxArtifactGiB: number(policy.maxArtifactGiB),
            }
          : null,
        policyRevision: number(input.policyRevision ?? policy?.revision),
        actor: cleanupText(input.actor || 'Unknown (legacy record)'),
        automatic: input.automatic ?? null,
        approval: input.approval
          ? {
              actor: cleanupText(input.approval.actor),
              at: timestamp(input.approval.at),
              jobId: cleanupText(input.approval.jobId),
              generation: number(input.approval.generation),
            }
          : null,
        sourceId: cleanupText(input.sourceId),
        legacy: !!input.legacy,
      };
      // Confirmed deletions have a stable identity even when a job is resumed or
      // backfilled later. Repeated failures/protections coalesce independently of
      // job/run IDs and time, while different normalized reasons/rules stay separate.
      const target = row.kind.startsWith('intune-')
        ? row.appId
        : row.kind === 'application-profile'
          ? row.recipeId
          : row.buildId || row.folderId;
      const identity = [
        row.tenantId,
        row.directoryId,
        row.kind,
        target,
        row.assignmentId,
        row.outcome,
        row.outcome === 'deleted'
          ? ''
          : createHash('sha256')
              .update(JSON.stringify([row.reason, row.rule]))
              .digest('hex'),
      ];
      const id = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
      const previous = this.store.get('cleanupHistory', id);
      const retained = previous && Date.parse(previous.at) >= this.now() - this.days * day;
      if (!previous || row.outcome !== 'deleted') {
        // Replaying the same legacy evidence is not another cleanup attempt.
        if (!(row.legacy && retained && row.at <= previous.at))
          this.store.put('cleanupHistory', {
            ...(retained && row.at < previous.at ? previous : row),
            id,
            firstSeenAt: retained
              ? [timestamp(previous.firstSeenAt) || previous.at, row.at].sort()[0]
              : row.at,
            at: retained && previous.at > row.at ? previous.at : row.at,
            occurrences: retained
              ? Math.min(cleanupHistoryLimits.occurrences, occurrences(previous) + 1)
              : 1,
          });
      }
      this.pruneCustomer(input.tenantId, previous ? undefined : row.outcome);
      this.historyRevision = this.store.revisions(['cleanupHistory']);
      return true;
    } catch {
      this.logFailure('write');
      return false;
    }
  }
  /** @param {string} tenantId @param {string} [addedOutcome] */
  pruneCustomer(tenantId, addedOutcome = undefined, force = false) {
    const cached = this.counts.get(tenantId);
    const counted =
      cached ||
      this.store.db
        .prepare(
          "SELECT count(*) AS total,coalesce(sum(json_extract(body,'$.outcome')<>'deleted'),0) AS nonDeleted FROM records WHERE kind='cleanupHistory' AND tenant=?",
        )
        .get(tenantId);
    let total = Number(counted.total) + (cached && addedOutcome ? 1 : 0);
    let nonDeleted =
      Number(counted.nonDeleted) + (cached && addedOutcome && addedOutcome !== 'deleted' ? 1 : 0);
    let removed = 0;
    const scope = (deleted) =>
      "kind='cleanupHistory' AND tenant=? AND json_extract(body,'$.outcome')" +
      (deleted ? "='deleted'" : "<>'deleted'");
    const subtract = (deleted, n) => {
      total -= n;
      if (!deleted) nonDeleted -= n;
      removed += n;
    };
    if (
      force ||
      !this.prunedAt.has(tenantId) ||
      this.now() - this.prunedAt.get(tenantId) >= 3600000
    ) {
      // Expire non-deletions first; both classes still obey the last-seen age bound.
      for (const deleted of [false, true])
        subtract(
          deleted,
          Number(
            this.store.db
              .prepare(
                `DELETE FROM records WHERE ${scope(deleted)} AND json_extract(body,'$.at')<?`,
              )
              .run(tenantId, new Date(this.now() - this.days * day).toISOString()).changes,
          ),
        );
      this.prunedAt.set(tenantId, this.now());
    }
    const evict = (deleted, count) => {
      if (count <= 0) return;
      // Separate partial indexes read only the excess of the chosen class.
      const cutoff = this.store.db
        .prepare(
          `SELECT json_extract(body,'$.at') AS at,id FROM records WHERE ${scope(deleted)} ORDER BY json_extract(body,'$.at'),id LIMIT 1 OFFSET ?`,
        )
        .get(tenantId, count - 1);
      subtract(
        deleted,
        Number(
          this.store.db
            .prepare(
              `DELETE FROM records WHERE ${scope(deleted)} AND (json_extract(body,'$.at'),id)<=(?,?)`,
            )
            .run(tenantId, cutoff.at, cutoff.id).changes,
        ),
      );
    };
    evict(false, nonDeleted - this.nonDeletedItemLimit);
    evict(false, Math.min(nonDeleted, Math.max(0, total - this.itemsPerCustomer)));
    evict(true, total - this.itemsPerCustomer);
    if (removed) this.store.changed('cleanupHistory', tenantId);
    this.counts.set(tenantId, { total, nonDeleted });
  }
  async start() {
    this.store.db
      .exec(`CREATE INDEX IF NOT EXISTS cleanup_history_time ON records(tenant,json_extract(body,'$.at'),id) WHERE kind='cleanupHistory';
      CREATE INDEX IF NOT EXISTS cleanup_history_application ON records(tenant,json_extract(body,'$.recipeId'),json_extract(body,'$.at'),id) WHERE kind='cleanupHistory';
      CREATE INDEX IF NOT EXISTS cleanup_history_non_deleted ON records(tenant,json_extract(body,'$.at'),id) WHERE kind='cleanupHistory' AND json_extract(body,'$.outcome')<>'deleted';
      CREATE INDEX IF NOT EXISTS cleanup_history_deleted ON records(tenant,json_extract(body,'$.at'),id) WHERE kind='cleanupHistory' AND json_extract(body,'$.outcome')='deleted';`);
    this.prune();
    await this.backfill();
  }
  prune() {
    try {
      this.counts.clear();
      this.prunedAt.clear();
      for (const row of this.store.db
        .prepare("SELECT DISTINCT tenant FROM records WHERE kind='cleanupHistory'")
        .all())
        this.pruneCustomer(row.tenant, undefined, true);
      this.historyRevision = this.store.revisions(['cleanupHistory']);
    } catch {
      this.logFailure('pruning');
    }
  }
  async backfill() {
    if (this.store.get('migration', 'cleanup-history-v1')) return;
    let cursor = '',
      jobs = 0,
      items = 0,
      complete = true;
    // Bounded, keyset source reads use the existing (kind,id) primary key. Legacy
    // jobs contain arbitrarily large plans; never load an entire kind at startup.
    while (jobs < cleanupHistoryLimits.backfillJobs && items < cleanupHistoryLimits.backfillItems) {
      const rows = this.store.db
        .prepare(
          "SELECT id,body FROM records WHERE kind='lifecycleJob' AND id>? ORDER BY id LIMIT 50",
        )
        .all(cursor);
      if (!rows.length) break;
      for (const raw of rows) {
        cursor = String(raw.id);
        jobs++;
        const job = this.store.decode('lifecycleJob', raw);
        if (job.kind !== 'cleanup') continue;
        for (const entry of (job.entries || []).slice(
          0,
          cleanupHistoryLimits.backfillItems - items,
        )) {
          if (entry.status !== 'completed' || !['local', 'intune'].includes(entry.kind)) continue;
          items++;
          const build = entry.buildId && this.store.get('build', entry.buildId, job.tenantId),
            removal =
              entry.appId &&
              this.store.get('appRemoval', job.tenantId + ':' + entry.appId, job.tenantId);
          const at =
            entry.completedAt ||
            (entry.kind === 'local' ? build?.artifactsDeletedAt : removal?.deletedAt) ||
            job.finishedAt;
          // A job-level pause is not proof that any particular DELETE failed.
          if (!at) continue;
          complete =
            this.record({
              ...cleanupJobContext(job),
              ...entry,
              tenantId: job.tenantId,
              kind: entry.kind === 'local' ? 'local-files' : 'intune-app',
              outcome: 'deleted',
              at,
              bytes: entry.kind === 'local' ? entry.bytes : undefined,
              legacy: true,
              reason:
                'Backfilled confirmed completion; historical policy and file details may be unavailable',
            }) && complete;
          if (items % 100 === 0) await yieldBatch();
        }
        if (
          jobs >= cleanupHistoryLimits.backfillJobs ||
          items >= cleanupHistoryLimits.backfillItems
        )
          break;
      }
      await yieldBatch();
    }
    const run = this.store.get('storageRun', 'last');
    if (run) {
      const candidates = this.store.db
        .prepare("SELECT body FROM records WHERE kind='build' ORDER BY id LIMIT 2000")
        .all()
        .map((r) => this.store.decode('build', r));
      const byFolder = new Map();
      for (const build of candidates) {
        const folder = String(build.packagePath || '')
          .replaceAll('\\', '/')
          .split('/')
          .at(-2);
        if (!byFolder.has(folder)) byFolder.set(folder, []);
        byFolder.get(folder).push(build);
      }
      for (const outcome of ['deleted', 'failed']) {
        const entries =
          outcome === 'deleted' ? (run.removed || []).map((id) => ({ id })) : run.errors || [];
        for (const entry of entries.slice(0, 1000)) {
          if (items >= cleanupHistoryLimits.backfillItems) break;
          // Older storage runs have only folder IDs, no tenant. Link through a
          // matching build or job; never guess ownership or expose unowned folders.
          const builds = byFolder.get(entry.id) || [];
          const job = this.store.get('job', entry.id);
          for (const owner of (builds.length
            ? builds
            : job?.tenantId
              ? [{ tenantId: job.tenantId, recipeId: job.payload?.recipeId }]
              : []
          ).slice(0, cleanupHistoryLimits.backfillItems - items)) {
            items++;
            complete =
              this.record({
                tenantId: owner.tenantId,
                recipeId: owner.recipeId,
                build: owner,
                kind: 'local-files',
                outcome,
                at: run.at,
                folderId: entry.id,
                sourceId: 'storageRun:last',
                actor: owner.artifactsDeletedBy,
                rule: 'Legacy server storage cleanup; exact selecting rule unavailable',
                reason: entry.error || 'Per-item bytes and file names were not recorded',
                legacy: true,
              }) && complete;
            if (items % 100 === 0) await yieldBatch();
          }
        }
      }
    }
    if (complete)
      this.store.put('migration', {
        id: 'cleanup-history-v1',
        completedAt: new Date(this.now()).toISOString(),
        jobs,
        items,
      });
  }
  list(tenant, input = {}) {
    const q = querySchema.parse(input),
      from = timestamp(q.from) || new Date(this.now() - 30 * day).toISOString(),
      to = timestamp(q.to) || new Date(this.now()).toISOString(),
      cutoff = new Date(this.now() - this.days * day).toISOString();
    if (from > to)
      throw Object.assign(Error('The start time must precede the end time'), { status: 400 });
    const where = [
        "kind='cleanupHistory'",
        'tenant=?',
        "json_extract(body,'$.at')>=?",
        "json_extract(body,'$.at')<=?",
      ],
      args = [tenant.id, from > cutoff ? from : cutoff, to];
    for (const [key, value] of [
      ['kind', q.kind],
      ['outcome', q.outcome],
      ['recipeId', q.application],
    ])
      if (value) {
        where.push(`json_extract(body,'$.${key}')=?`);
        args.push(value);
      }
    if (q.application) {
      where.push("coalesce(json_extract(body,'$.directoryId'),'')=?");
      args.push(tenant.directoryId || '');
    }
    const clause = where.join(' AND ');
    const summary = this.store.db
      .prepare(
        `SELECT count(*) AS total,
      sum(json_extract(body,'$.outcome')='deleted') AS deleted,
      sum(json_extract(body,'$.outcome')='skipped') AS skipped,
      sum(json_extract(body,'$.outcome')='failed') AS failed,
      coalesce(sum(CASE WHEN json_extract(body,'$.outcome')='deleted' THEN 1 ELSE min(${cleanupHistoryLimits.occurrences},max(1,coalesce(json_extract(body,'$.occurrences'),1))) END),0) AS occurrences,
      coalesce(sum(json_extract(body,'$.bytes')),0) AS bytes,
      sum(json_extract(body,'$.outcome')='deleted' AND json_extract(body,'$.bytes') IS NULL) AS unknownBytes
      FROM records WHERE ${clause}`,
      )
      .get(...args);
    const pageArgs = [...args];
    let pageWhere = clause;
    if (q.cursor) {
      let parsed;
      try {
        parsed = JSON.parse(Buffer.from(q.cursor, 'base64url').toString('utf8'));
      } catch {}
      if (
        !Array.isArray(parsed) ||
        parsed.length !== 2 ||
        typeof parsed[0] !== 'string' ||
        typeof parsed[1] !== 'string' ||
        !timestamp(parsed[0]) ||
        !/^[a-f0-9]{64}$/.test(parsed[1])
      )
        throw Object.assign(Error('Invalid cleanup history cursor'), { status: 400 });
      pageWhere += " AND (json_extract(body,'$.at'),id)<(?,?)";
      pageArgs.push(timestamp(parsed[0]), parsed[1]);
    }
    const rows = this.store.db
      .prepare(
        `SELECT body FROM records WHERE ${pageWhere} ORDER BY json_extract(body,'$.at') DESC,id DESC LIMIT ?`,
      )
      .all(...pageArgs, q.limit + 1)
      .map((r) => {
        const row = this.store.decode('cleanupHistory', r, tenant.id);
        return {
          ...row,
          firstSeenAt: timestamp(row.firstSeenAt) || row.at,
          occurrences: occurrences(row),
        };
      });
    const more = rows.length > q.limit,
      entries = rows.slice(0, q.limit).map((row) =>
        (row.directoryId || '') === (tenant.directoryId || '')
          ? row
          : {
              id: row.id,
              at: row.at,
              firstSeenAt: row.firstSeenAt,
              occurrences: row.occurrences,
              kind: row.kind,
              where: row.where,
              outcome: row.outcome,
              recipeId: '',
              applicationName: 'Cleanup in a previous customer directory',
              profileName: '',
              version: '',
              buildId: '',
              appId: '',
              assignmentId: '',
              folderId: '',
              fileCount: null,
              files: [],
              bytes: row.bytes,
              reason: 'Customer directory changed; historical details are hidden',
              rule: 'Historical directory',
              policy: null,
              policyRevision: null,
              actor: 'Unavailable for this directory',
              automatic: null,
              approval: null,
              legacy: row.legacy,
            },
      ),
      last = entries.at(-1);
    const applications = this.store.db
      .prepare(
        "SELECT json_extract(body,'$.recipeId') AS id,max(json_extract(body,'$.applicationName')) AS name FROM records WHERE kind='cleanupHistory' AND tenant=? AND json_extract(body,'$.at')>=? AND coalesce(json_extract(body,'$.directoryId'),'')=? AND json_extract(body,'$.recipeId')<>'' GROUP BY json_extract(body,'$.recipeId') LIMIT 1000",
      )
      .all(tenant.id, cutoff, tenant.directoryId || '');
    return {
      tenantId: tenant.id,
      entries,
      summary: Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, Number(v || 0)])),
      applications,
      from,
      to,
      retentionDays: this.days,
      itemLimit: this.itemsPerCustomer,
      nonDeletedItemLimit: this.nonDeletedItemLimit,
      nextCursor: more
        ? Buffer.from(JSON.stringify([last.at, last.id])).toString('base64url')
        : null,
      limitations:
        'History before this release is incomplete. Backfill covers at most 1,000 legacy jobs and the last storage run; unknown ownership, earlier runs and unconfirmed outcomes cannot be reconstructed.',
    };
  }
}

export function registerCleanupHistory(scoped, { cleanupHistory }) {
  scoped.get('/cleanup-history', (req, res) =>
    res.json(cleanupHistory.list(req.tenant, req.query)),
  );
}
