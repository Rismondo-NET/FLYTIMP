import { isAssignmentSweep } from './assignment-sweep-selection.js';
import { z } from 'zod';
import { existsSync, mkdirSync, promises as fs, statfsSync } from 'node:fs';
import { resolve, join, relative, sep, isAbsolute } from 'node:path';
import { hash } from './reuse.js';
import { setImmediate as yieldEntry } from 'node:timers/promises';
import { protectionIndex } from './protection-index.js';

const GiB = 1024 ** 3,
  day = 86400000;
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
// The default retention for every customer and application. Applications can override it; unassigned
// Intune apps are only ever removed through a reviewed cleanup, never by the hourly local cleanup.
export const retentionSchema = z.object({
  enabled: z.boolean().default(false),
  keepVersions: z.number().int().min(1).max(20).default(2),
  maxAgeDays: z.number().int().min(1).max(3650).default(30),
  failedDays: z.number().int().min(1).max(365).default(7),
  minFreeGiB: z.number().min(10).max(10000).default(20),
  maxArtifactGiB: z.number().min(1).max(100000).default(100),
  intuneApps: z.boolean().default(false),
});
const live = (b) => !b.artifactsDeletedAt;
const refsRule = (ids, policy) =>
  ids?.length
    ? `Outside newest ${policy.keepVersions} versions; age at least ${policy.maxAgeDays} days`
    : `Failed/orphan output age at least ${policy.failedDays} days`;
const storageKinds = [
  'build',
  'publication',
  'job',
  'contentRefreshOperation',
  'contentRefreshPlan',
  'rollout',
  'deploymentFlow',
  'lifecycleJob',
  'versionTransition',
  'intuneConfigurationOperation',
  'subscription',
  'profileDependencies',
  'profileRetention',
  'validationRun',
  'vmValidationRun',
  'recoveryCapability',
  'storagePolicy',
  'tenant',
  'recipe',
];
const active = (j) => ['queued', 'running'].includes(j.status);

// All deletion paths come from records and are restricted to a single direct child
// of artifacts. Reject junctions/symlinks throughout the tree before recursive removal.
export class Storage {
  constructor(store, worker, dataDir, { disk = statfsSync, now = store.now } = {}) {
    this.store = store;
    this.worker = worker;
    this.disk = disk;
    this.now = now;
    this.dataDir = resolve(dataDir);
    this.root = join(this.dataDir, 'artifacts');
    mkdirSync(this.root, { recursive: true });
    this.downloads = new Map();
    this.deleting = new Set();
    this.mutations = 0;
    this.locked = false;
  }
  policy() {
    return retentionSchema.parse(this.store.get('storagePolicy', 'global') || {});
  }
  stateRevision() {
    return this.store.revisions(storageKinds);
  }
  save(input, actor) {
    const policy = retentionSchema.parse(input);
    this.store.put('storagePolicy', {
      id: 'global',
      ...policy,
      authorizedBy: actor,
      authorizedAt: new Date(this.now()).toISOString(),
    });
    this.store.audit(actor, '', 'storage.policy.saved', policy);
    return policy;
  }
  free() {
    return this.diskSpace().freeBytes;
  }
  diskSpace() {
    const s = this.disk(this.root);
    const bsize = Number(s.bsize),
      capacity = Number(s.blocks) * bsize;
    return {
      freeBytes: Number(s.bavail) * bsize,
      capacityBytes: Number.isFinite(capacity) && capacity > 0 ? capacity : undefined,
    };
  }
  status() {
    return {
      freeBytes: this.free(),
      policy: this.policy(),
      lastRun: this.store.get('storageRun', 'last'),
    };
  }
  directory(path) {
    if (typeof path !== 'string' || !path) fail('Build has no artifact path.');
    const rel = relative(this.root, resolve(path)),
      id = rel.split(sep)[0];
    if (!rel || isAbsolute(rel) || id === '..' || !id)
      fail('Artifact path is outside the managed artifact directory.');
    return join(this.root, id);
  }
  async inspect(dir) {
    const rel = relative(this.root, resolve(dir));
    if (!rel || rel === '..' || isAbsolute(rel) || rel.split(sep).length !== 1)
      fail('Invalid artifact directory.');
    if (
      (await fs.lstat(this.root)).isSymbolicLink() ||
      (await fs.realpath(this.root)) !== join(await fs.realpath(this.dataDir), 'artifacts')
    )
      fail('Artifact root is redirected.');
    let bytes = 0,
      modifiedAt = 0,
      visited = 0,
      fileCount = 0;
    const fileNames = [];
    const files = [];
    const walk = async (path) => {
      const s = await fs.lstat(path);
      if (s.isSymbolicLink()) fail('Artifact directory contains a symbolic link or junction.');
      modifiedAt = Math.max(modifiedAt, s.mtimeMs);
      files.push([relative(dir, path), s.size, s.mtimeMs, s.ctimeMs, s.ino]);
      if (s.isDirectory())
        for (const entry of (await fs.readdir(path)).sort()) {
          if (++visited % 200 === 0) await yieldEntry();
          await walk(join(path, entry));
        }
      else if (s.isFile()) {
        bytes += s.size;
        fileCount++;
        if (fileNames.length < 20) fileNames.push(relative(dir, path));
      } else fail('Artifact directory contains an unsupported file type.');
    };
    try {
      await fs.lstat(dir);
    } catch (e) {
      if (e.code === 'ENOENT')
        return { bytes: 0, modifiedAt: 0, fingerprint: hash([]), fileCount: 0, files: [] };
      throw e;
    }
    await walk(dir);
    return { bytes, modifiedAt, fingerprint: hash(files), fileCount, files: fileNames };
  }
  snapshot() {
    const builds = this.store.all('build').filter(live),
      protection = protectionIndex(this.store, this.retentionRecovery?.ignoredJobId),
      jobs = this.store.all('job'),
      jobsById = new Map(jobs.map((job) => [job.id, job])),
      directories = new Map(),
      jobsByBuild = new Set(),
      jobsByPublication = new Set(),
      rolloutPublications = new Set(),
      rolloutApps = new Set(),
      flows = new Set();
    for (const b of builds)
      try {
        const dir = this.directoryKey(this.directory(b.packagePath));
        let rows = directories.get(dir);
        if (!rows) directories.set(dir, (rows = []));
        rows.push(b);
      } catch {}
    for (const j of jobs)
      if (
        !isAssignmentSweep(j) &&
        (active(j) ||
          (j.kind === 'publish' &&
            j.uploadAttempted !== false &&
            ['failed', 'interrupted'].includes(j.status)))
      ) {
        jobsByBuild.add(j.payload?.buildId);
        jobsByBuild.add(j.result?.buildId);
        jobsByPublication.add(j.payload?.publicationId);
      }
    for (const r of this.store.all('rollout'))
      if (['active', 'paused'].includes(r.status)) {
        if (r.publicationId) rolloutPublications.add(r.tenantId + ':' + r.publicationId);
        if (r.appId) rolloutApps.add(r.tenantId + ':' + r.appId);
      }
    for (const f of this.store.all('deploymentFlow'))
      if (['active', 'attention'].includes(f.status)) flows.add(f.tenantId + ':' + f.recipeId);
    return {
      builds,
      jobsById,
      protection,
      directories,
      jobsByBuild,
      jobsByPublication,
      rolloutPublications,
      rolloutApps,
      flows,
      revision: this.store.revisions(storageKinds),
    };
  }
  directoryKey(dir) {
    return process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
  }
  sameDirectory(build, dir) {
    try {
      const canonical = (p) =>
        process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p);
      return canonical(this.directory(build.packagePath)) === canonical(dir);
    } catch {
      return false;
    }
  }
  reasons(build, context = this.snapshot()) {
    const reasons = [],
      key = build.tenantId + ':',
      pubs = context.protection.publications.get(key + build.id) || [];
    if (this.retentionRecovery)
      reasons.push(...this.retentionRecovery.localReasons(build, context.protection));
    if (build.pinned) reasons.push('Pinned for recovery');
    if (this.downloads.has(build.id)) reasons.push('Download in progress');
    if (
      pubs.some(
        (p) =>
          context.rolloutPublications.has(key + p.id) || context.rolloutApps.has(key + p.appId),
      )
    )
      reasons.push('Active or paused rollout');
    if (context.jobsByBuild.has(build.id) || pubs.some((p) => context.jobsByPublication.has(p.id)))
      reasons.push('Queued work or unresolved upload');
    if (context.flows.has(key + build.recipeId)) reasons.push('Deployment workflow in progress');
    return reasons;
  }
  requireAvailable(build) {
    if (!live(build) || !build.packagePath || !existsSync(build.packagePath))
      fail(
        'Local files were removed. Build this application again before downloading or publishing.',
        410,
      );
  }
  lease(build, res) {
    if (this.deleting.has(build.id))
      fail('Storage cleanup is in progress. Retry the download shortly.');
    this.requireAvailable(build);
    this.downloads.set(build.id, (this.downloads.get(build.id) || 0) + 1);
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      const n = this.downloads.get(build.id) - 1;
      if (n) this.downloads.set(build.id, n);
      else this.downloads.delete(build.id);
    };
    res.once('finish', release);
    res.once('close', release);
    return release;
  }
  async previewBuild(build, context = this.snapshot()) {
    if (!live(build))
      return {
        id: build.id,
        removed: true,
        bytes: 0,
        reclaimBytes: 0,
        reasons: [],
        shared: false,
        revision: hash([build.id, build.artifactsDeletedAt]),
      };
    const dir = this.directory(build.packagePath),
      info = await this.inspect(dir),
      others = (context.directories.get(this.directoryKey(dir)) || []).filter(
        (b) => b.id !== build.id,
      ),
      reasons = this.reasons(build, context);
    return {
      id: build.id,
      bytes: info.bytes,
      fileCount: info.fileCount,
      files: info.files,
      reclaimBytes: others.length ? 0 : info.bytes,
      shared: others.length > 0,
      reasons,
      revision: hash([build, info, others.sort((a, b) => a.id.localeCompare(b.id)), reasons]),
    };
  }
  idle() {
    if (this.locked || this.worker.busy || this.mutations > 1)
      fail('Wait for the current job or edit to finish, then retry cleanup.');
  }
  async removeBuild(
    build,
    input,
    actor,
    {
      beforeWrite = () => {},
      cleanup = /** @type {Partial<ReturnType<typeof import('./cleanup-history.js').cleanupJobContext>>} */ ({
        automatic: false,
      }),
    } = {},
  ) {
    this.idle();
    this.locked = true;
    try {
      build = this.store.get('build', build.id, build.tenantId) || build;
      const context = this.snapshot(),
        preview = await this.previewBuild(build, context);
      if (input.revision !== preview.revision)
        fail('Package state changed. Preview deletion again.');
      if (preview.reasons.length) fail(preview.reasons.join('; '));
      if (preview.removed) return preview;
      const dir = this.directory(build.packagePath);
      this.deleting.add(build.id);
      try {
        const info = await this.inspect(dir),
          current = this.store.get('build', build.id, build.tenantId),
          fresh = this.snapshot(),
          others = (fresh.directories.get(this.directoryKey(dir)) || [])
            .filter((b) => b.id !== build.id)
            .sort((a, b) => a.id.localeCompare(b.id));
        if (
          !current ||
          hash([current, info, others, this.reasons(current, fresh)]) !== preview.revision ||
          this.downloads.has(build.id) ||
          this.mutations > 1
        )
          fail('Package state changed. Preview deletion again.');
        beforeWrite();
        if (!preview.shared) await fs.rm(dir, { recursive: true, force: true });
        this.store.transaction(() => {
          const at = new Date(this.now()).toISOString();
          this.store.put('build', {
            ...this.store.get('build', build.id),
            artifactsDeletedAt: at,
            artifactsDeletedBy: actor,
          });
          this.store.audit(actor, build.tenantId, 'build.files.deleted', {
            buildId: build.id,
            reclaimedBytes: preview.reclaimBytes,
            shared: preview.shared,
          });
          this.store.cleanupHistory?.record({
            ...cleanup,
            tenantId: build.tenantId,
            build,
            kind: 'local-files',
            outcome: 'deleted',
            actor,
            automatic: cleanup.automatic ?? false,
            approval: cleanup.approval || { actor, at },
            at,
            bytes: preview.reclaimBytes,
            fileCount: info.fileCount,
            files: info.files,
            reason: preview.shared
              ? 'Build reference removed; shared files remain'
              : 'Package files and bundled installers removed',
          });
        });
        return preview;
      } finally {
        this.deleting.delete(build.id);
      }
    } catch (error) {
      this.store.cleanupHistory?.record({
        ...cleanup,
        tenantId: build.tenantId,
        build,
        kind: 'local-files',
        outcome: error.status === 409 ? 'skipped' : 'failed',
        actor,
        automatic: cleanup.automatic ?? false,
        approval: cleanup.approval || { actor, at: new Date(this.now()).toISOString() },
        reason: error.message,
      });
      error.cleanupHistoryRecorded = true;
      throw error;
    } finally {
      this.locked = false;
    }
  }
  retained(builds, policy) {
    const keep = new Set(),
      groups = new Map();
    for (const b of [...builds].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
      const key = JSON.stringify([b.tenantId, b.recipeId, b.release?.architecture]);
      let versions = groups.get(key);
      if (!versions) groups.set(key, (versions = new Set()));
      const v = b.release?.version || b.id;
      if (!versions.has(v) && versions.size < policy.keepVersions) {
        versions.add(v);
        keep.add(b.id);
      }
    }
    return keep;
  }

  async plan(
    now = this.now(),
    context = this.snapshot(),
    policy = this.policy(),
    keep = this.retained(context.builds, policy),
  ) {
    const { builds } = context;
    /** @type {import('../types/contracts.js').StorageEntry[]} */
    const entries = [];
    let totalBytes = 0;
    for (const id of (await fs.readdir(this.root)).sort()) {
      await yieldEntry();
      const dir = join(this.root, id),
        refs = context.directories.get(this.directoryKey(dir)) || [],
        reasons = [];
      let info;
      try {
        if (!(await fs.lstat(dir)).isDirectory()) fail('Not an artifact directory');
        info = await this.inspect(dir);
        totalBytes += info.bytes;
      } catch (e) {
        entries.push({
          id,
          buildIds: refs.map((b) => b.id),
          bytes: 0,
          reasons: [e.message],
          eligible: false,
        });
        continue;
      }
      for (const b of refs) {
        reasons.push(...this.reasons(b, context));
        if (keep.has(b.id)) reasons.push('Recent version retained');
      }
      const job = context.jobsById.get(id) || null;
      if (job && active(job)) reasons.push('Job in progress');
      const date = Math.max(
          info.modifiedAt,
          ...refs.map((b) => Date.parse(b.createdAt) || now),
          job ? Date.parse(job.finishedAt || job.createdAt) || now : 0,
        ),
        ageDays = (now - date) / day;
      // Orphans and failed outputs must age out; low disk does not override this grace period.
      if (!refs.length && ageDays < policy.failedDays) reasons.push('Failed/orphan grace period');
      const aged = ageDays >= (refs.length ? policy.maxAgeDays : policy.failedDays);
      entries.push({
        id,
        bytes: info.bytes,
        fingerprint: info.fingerprint,
        records: hash([refs, job]),
        ageDays,
        eligibleAt: new Date(
          date + (refs.length ? policy.maxAgeDays : policy.failedDays) * day,
        ).toISOString(),
        buildIds: refs.map((b) => b.id),
        reasons: [...new Set(reasons)],
        eligible: !reasons.length,
        aged,
      });
    }
    // Missing/legacy/redirected files are surfaced instead of silently changing their records.
    for (const b of builds)
      try {
        if (!existsSync(this.directory(b.packagePath)))
          entries.push({
            id: b.id,
            buildIds: [b.id],
            bytes: 0,
            reasons: ['Files missing; use Delete local files to update history'],
            eligible: false,
          });
      } catch (e) {
        entries.push({
          id: b.id,
          buildIds: [b.id],
          bytes: 0,
          reasons: [e.message],
          eligible: false,
        });
      }
    if (this.store.revisions(storageKinds) !== context.revision)
      throw Object.assign(
        Error('Storage state changed during inspection. Refresh the cleanup preview.'),
        { status: 409, code: 'STORAGE_STATE_CHANGED' },
      );
    const { freeBytes, capacityBytes } = this.diskSpace();
    let projectedFreeBytes = freeBytes,
      projectedArtifactBytes = totalBytes;
    for (const entry of entries.filter((e) => e.eligible).sort((a, b) => b.ageDays - a.ageDays)) {
      entry.selected =
        entry.aged ||
        projectedFreeBytes < policy.minFreeGiB * GiB ||
        projectedArtifactBytes > policy.maxArtifactGiB * GiB;
      entry.cleanupRule = entry.aged
        ? refsRule(entry.buildIds, policy)
        : projectedFreeBytes < policy.minFreeGiB * GiB
          ? `Free disk below ${policy.minFreeGiB} GiB; older unprotected output`
          : `Artifact storage above ${policy.maxArtifactGiB} GiB; older unprotected output`;
      if (entry.selected) {
        projectedFreeBytes += entry.bytes;
        projectedArtifactBytes -= entry.bytes;
      }
    }
    return {
      policy,
      freeBytes,
      capacityBytes,
      totalBytes,
      projectedFreeBytes,
      projectedArtifactBytes,
      reclaimBytes: totalBytes - projectedArtifactBytes,
      pressure:
        projectedFreeBytes < policy.minFreeGiB * GiB ||
        projectedArtifactBytes > policy.maxArtifactGiB * GiB,
      entries,
      stateRevision: context.revision,
      revision: hash({
        policy,
        entries: entries.map((e) => [
          e.id,
          e.bytes,
          e.fingerprint,
          e.records,
          e.buildIds,
          e.reasons,
          !!e.selected,
        ]),
      }),
    };
  }
  async clean(actor = 'scheduler', internal = false, revision) {
    if (!internal) this.idle();
    else if (this.locked || this.mutations)
      return {
        skipped: true,
        reason: 'Storage cleanup deferred while another edit is in progress.',
      };
    this.locked = true;
    try {
      const policy = this.policy();
      let context = this.snapshot(),
        keep = this.retained(context.builds, policy);
      const plan = await this.plan(this.now(), context, policy, keep),
        removed = new Set(),
        errors = [];
      const approvalRecord =
        actor === 'scheduler' ? this.store.get('storagePolicy', 'global') : null;
      if (revision !== undefined && revision !== plan.revision)
        fail('Storage state changed. Refresh the cleanup preview.');
      const sourceId = 'storage:' + new Date(this.now()).toISOString();
      const recordEntry = (entry, outcome, reason, bytes, info) => {
        if (!this.store.cleanupHistory) return;
        const builds = (entry.buildIds || [])
            .map((id) => this.store.get('build', id))
            .filter(Boolean),
          job = builds.length ? null : this.store.get('job', entry.id);
        const owners = builds.length
          ? builds
          : job?.tenantId
            ? [{ tenantId: job.tenantId, recipeId: job.payload?.recipeId }]
            : [];
        owners.forEach((build, i) =>
          this.store.cleanupHistory?.record({
            tenantId: build.tenantId,
            build,
            folderId: entry.id,
            kind: 'local-files',
            outcome,
            sourceId,
            actor,
            automatic: actor === 'scheduler',
            policy: plan.policy,
            rule: entry.cleanupRule || refsRule(entry.buildIds, plan.policy),
            reason,
            bytes: bytes === undefined ? undefined : i === 0 ? bytes : 0,
            fileCount: info?.fileCount,
            files: info?.files,
            approval:
              actor === 'scheduler'
                ? approvalRecord?.authorizedBy
                  ? {
                      actor: approvalRecord.authorizedBy,
                      at: approvalRecord.authorizedAt,
                    }
                  : undefined
                : { actor, at: new Date(this.now()).toISOString() },
          }),
        );
      };
      for (const entry of plan.entries.filter((e) => !e.selected && e.reasons.length))
        recordEntry(entry, 'skipped', entry.reasons.join('; '), undefined, undefined);
      for (const entry of plan.entries.filter((e) => e.selected))
        try {
          for (const id of entry.buildIds || []) this.deleting.add(id);
          const dir = join(this.root, entry.id),
            info = await this.inspect(dir);
          if (context.revision !== this.stateRevision()) {
            context = this.snapshot();
            keep = this.retained(context.builds, plan.policy);
          }
          const key = this.directoryKey(dir),
            refs = context.directories.get(key) || [];
          if (
            this.mutations > (internal ? 0 : 1) ||
            hash(this.policy()) !== hash(plan.policy) ||
            info.fingerprint !== entry.fingerprint ||
            hash([refs, context.jobsById.get(entry.id) || null]) !== entry.records ||
            refs.some((b) => keep.has(b.id) || this.reasons(b, context).length)
          )
            fail('Storage state changed before deletion. Review cleanup again.');
          const expected = this.stateRevision().split(':');
          const buildRevision = storageKinds.indexOf('build');
          expected[buildRevision] = String(
            Number(expected[buildRevision]) + (entry.buildIds || []).length,
          );
          await fs.rm(dir, { recursive: true, force: true });
          this.store.transaction(() => {
            for (const id of entry.buildIds || []) {
              const b = this.store.get('build', id);
              this.store.put('build', {
                ...b,
                artifactsDeletedAt: new Date(this.now()).toISOString(),
                artifactsDeletedBy: actor,
              });
              this.store.audit(actor, b.tenantId, 'build.files.expired', { buildId: id });
            }
            recordEntry(
              entry,
              'deleted',
              'Package folder and bundled installers removed',
              entry.bytes,
              info,
            );
          });
          if (this.stateRevision() === expected.join(':')) {
            // Selected builds are outside the retention set. Removing them leaves that set intact.
            context.directories.delete(key);
            context.revision = this.stateRevision();
          }
          removed.add(entry.id);
        } catch (e) {
          errors.push({ id: entry.id, error: e.message });
          recordEntry(
            entry,
            e.status === 409 ? 'skipped' : 'failed',
            e.message,
            undefined,
            undefined,
          );
        } finally {
          for (const id of entry.buildIds || []) this.deleting.delete(id);
        }
      const result = {
        at: new Date(this.now()).toISOString(),
        removed: [...removed],
        errors,
        freeBytes: this.free(),
        reclaimedBytes: plan.entries
          .filter((e) => removed.has(e.id))
          .reduce((sum, e) => sum + e.bytes, 0),
      };
      result.pressure =
        result.freeBytes < plan.policy.minFreeGiB * GiB ||
        plan.totalBytes - result.reclaimedBytes > plan.policy.maxArtifactGiB * GiB;
      this.store.put('storageRun', { id: 'last', ...result });
      this.store.audit(actor, '', 'storage.cleanup', result);
      return result;
    } finally {
      this.locked = false;
    }
  }
  async automatic() {
    const p = this.policy();
    if (!p.enabled || this.locked || this.mutations) return;
    const last = Date.parse(this.store.get('storageRun', 'last')?.at || 0);
    if (this.now() - last < 3600000) return;
    return this.clean('scheduler', true);
  }
  async beforeBuild() {
    const policy = this.policy();
    if (!policy.enabled) return;
    try {
      let plan = await this.plan();
      if (
        plan.freeBytes < policy.minFreeGiB * GiB ||
        plan.totalBytes > policy.maxArtifactGiB * GiB
      ) {
        const result = await this.clean('scheduler', true);
        if (result.skipped)
          throw Object.assign(Error(result.reason), { code: 'STORAGE_CLEANUP_DEFERRED' });
        plan = await this.plan();
      }
      if (plan.freeBytes < policy.minFreeGiB * GiB)
        fail(
          `Not enough disk space on the server: free space is below the target of ${policy.minFreeGiB} GiB. Add disk space, or delete local files of packages that are no longer needed.`,
        );
      if (plan.totalBytes > policy.maxArtifactGiB * GiB)
        fail(
          `Package files use more than their limit of ${policy.maxArtifactGiB} GiB. Delete local files of packages that are no longer needed, or let an administrator change the limit in Storage & maintenance.`,
        );
    } catch (error) {
      if (error.code === 'STORAGE_STATE_CHANGED')
        throw Object.assign(
          Error('Storage cleanup deferred because package state changed during inspection.'),
          { code: 'STORAGE_CLEANUP_DEFERRED' },
        );
      throw error;
    }
  }
}

export function registerStorage(app, scoped, { storage, store, find, adminOnly }) {
  app.get('/api/storage', adminOnly, async (_req, res) =>
    res.json({ ...(await storage.plan()), lastRun: store.get('storageRun', 'last') }),
  );
  app.put('/api/storage/policy', adminOnly, (req, res) =>
    res.json(storage.save(req.body, req.user.id)),
  );
  app.post('/api/storage/cleanup', adminOnly, async (req, res) => {
    if (req.body.confirm !== true) fail('Confirm the cleanup preview.');
    res.json(await storage.clean(req.user.id, false, z.string().parse(req.body.revision)));
  });
  scoped.get('/builds/:id/deletion', async (req, res) =>
    res.json(await storage.previewBuild(find('build', req.params.id, req.tenant.id))),
  );
  scoped.delete('/builds/:id/files', async (req, res) =>
    res.json(
      await storage.removeBuild(find('build', req.params.id, req.tenant.id), req.body, req.user.id),
    ),
  );
  scoped.put('/builds/:id/pin', (req, res) => {
    const build = find('build', req.params.id, req.tenant.id),
      { pinned } = z.object({ pinned: z.boolean() }).parse(req.body);
    storage.requireAvailable(build);
    store.put('build', { ...build, pinned });
    store.audit(req.user.id, req.tenant.id, 'build.pin.changed', { buildId: build.id, pinned });
    res.json({ pinned });
  });
}
