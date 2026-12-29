import { promises as fs } from 'node:fs';
import { resolve, join, dirname, relative, isAbsolute, sep } from 'node:path';
import { z } from 'zod';
import { hash } from './reuse.js';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';

const day = 86400000;
const maxPruningBackupAge = 26 * 3600000;
const backupName = /^factory-\d{8}T\d{9}Z-[\da-f-]{36}\.sqlite$/;
const legacyBackupName = /^before-(\d+\.\d+\.\d+(?:-[\w.-]+)?)-\d{8}-\d{6}$/;
const legacyStagingName = /^(?:PackageFactoryConsole|FLYTIMP)-|^release-\d+-stage$/;
const stagingVersion = /^(?:PackageFactoryConsole|FLYTIMP)-(\d+\.\d+\.\d+)(?!\d)/;
const receiptName = 'maintenance-receipt.json';
const acceptanceReason = 'Accepted by operator as a completed legacy upgrade';
const fail = (message) => {
  throw Object.assign(Error(message), { status: 409 });
};
const canonical = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
const same = (a, b) =>
  typeof a === 'string' && typeof b === 'string' && canonical(a) === canonical(b);
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const within = (root, path) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};
export const maintenanceSchema = z
  .object({
    enabled: z.boolean().default(false),
    keepBackups: z.number().int().min(1).max(50).default(3),
    backupDays: z.number().int().min(1).max(3650).default(30),
    stagingDays: z.number().int().min(1).max(365).default(7),
    auditRetentionDays: z.number().int().min(30).max(3650).default(365),
  })
  .strict();
async function json(path) {
  return JSON.parse((await fs.readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}
async function exists(path) {
  try {
    await fs.lstat(path);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}
async function unlinkReceipt(path, identity) {
  const stat = await fs.lstat(path, { bigint: true });
  if (!stat.isFile() || !sameFile(stat, identity)) fail('Receipt file changed.');
  await fs.unlink(path);
}

export class ServerMaintenance {
  constructor(
    store,
    worker,
    storage,
    root,
    dataDir,
    updates,
    {
      legacyTemp = process.platform === 'win32' ? 'C:\\temp' : null,
      databaseBackupFolder = 'backups/database',
      now = store.now,
    } = {},
  ) {
    this.store = store;
    this.worker = worker;
    this.storage = storage;
    this.updates = updates;
    this.now = now;
    this.root = resolve(root);
    this.dataDir = resolve(dataDir);
    this.databaseBackupDir = resolve(this.dataDir, databaseBackupFolder);
    if (same(this.dataDir, this.databaseBackupDir) || !within(this.dataDir, this.databaseBackupDir))
      fail('Database backups must use a subdirectory of the data directory.');
    if (within(join(this.dataDir, 'private'), this.databaseBackupDir))
      fail('Database backups must be outside the private directory used for platform rollback.');
    this.roots = {
      backup: join(this.dataDir, 'backups'),
      update: join(this.dataDir, 'private', 'platform-updates'),
      ...(legacyTemp ? { legacy: resolve(legacyTemp) } : {}),
    };
    this.running = false;
    this.scanning = false;
    this.lastScan = null;
    this.lastAttempt = 0;
    this.controlWaitUntil = 0;
    this.backupRunning = false;
    this.databasePruningBlocked = null;
    this.nextStateMaintenance = -Infinity;
    this.lastBackupAttempt = -Infinity;
    this.nextDatabaseCheck = -Infinity;
  }
  policy() {
    return maintenanceSchema.parse(this.store.get('maintenancePolicy', 'global')?.policy || {});
  }
  status() {
    const lastRun = this.store.get('maintenanceRun', 'last');
    const policy = this.policy();
    return {
      policy,
      lastRun,
      nextRunAt: policy.enabled
        ? new Date(Math.max(this.now(), Date.parse(lastRun?.at || 0) + day)).toISOString()
        : null,
      scanning: this.scanning,
      running: this.running,
      lastScan: this.lastScan,
      roots: this.roots,
      databaseBackup: this.store.get('maintenanceRun', 'database-backup'),
      databaseBackupRunning: this.backupRunning,
      databasePruningBlocked: policy.enabled
        ? this.databasePruningBlocked
        : 'Audit and image pruning is paused because automatic server maintenance is disabled.',
    };
  }
  async backupInformation() {
    return {
      dataDirectory: this.dataDir,
      privateDirectory: join(this.dataDir, 'private'),
      databasePath: this.store.file,
      artifactsDirectory: this.storage.root,
      runtimeDirectory: join(this.root, 'runtime'),
      databaseBackupsDirectory: this.databaseBackupDir,
      updateBackupsDirectory: this.roots.backup,
      lastDatabaseBackupAt: this.store.get('maintenanceRun', 'database-backup')?.at,
      lastPlatformBackupAt: await this.lastPlatformBackupAt(),
    };
  }
  async lastPlatformBackupAt() {
    const root = this.roots.backup,
      times = [];
    // One after the other: a long history must not occupy the disk while the page loads.
    for (const name of await fs.readdir(root).catch(() => [])) {
      const path = join(root, name);
      try {
        await this.assertManagedPath(root, path);
        times.push((await this.completionReceipt('backup', path))?.completedAt);
      } catch {
        // A folder that maintenance would refuse does not count as a backup.
      }
    }
    return times
      .filter((at) => this.isPast(at))
      .sort((a, b) => Date.parse(a) - Date.parse(b))
      .at(-1);
  }
  isPast(at) {
    return Number.isFinite(Date.parse(at)) && Date.parse(at) <= this.now();
  }
  // The proof that a backup or staging folder is complete, read here for the scan and for the
  // backup date alike. Before it offers a folder for deletion, the scan also looks for links in it.
  async completionReceipt(kind, path) {
    try {
      const receiptPath = join(path, receiptName),
        receipt = (await fs.lstat(receiptPath)).isFile() && (await json(receiptPath));
      return receipt?.schema === 1 &&
        receipt.kind === (kind === 'backup' ? 'backup' : 'staging') &&
        same(receipt.root, this.root) &&
        same(receipt.path, path) &&
        receipt.verified === true
        ? receipt
        : null;
    } catch {
      return null;
    }
  }
  async assertManagedPath(root, path) {
    const rel = relative(root, path);
    if (!rel || isAbsolute(rel) || rel.includes(sep) || rel === '..')
      fail('Maintenance target must be a direct child of its managed folder.');
    // Check every ancestor, not just the leaf: a redirected parent can leave the managed tree.
    for (let p = resolve(path); ; p = dirname(p)) {
      const s = await fs.lstat(p);
      if (s.isSymbolicLink())
        fail('Symbolic links and junctions are not eligible for maintenance.');
      if (dirname(p) === p) break;
    }
    if (!same(await fs.realpath(path), path)) fail('Maintenance target is redirected.');
  }
  async inspect(root, path) {
    await this.assertManagedPath(root, path);
    let bytes = 0,
      files = 0,
      modifiedAt = 0;
    const fingerprints = [];
    const walk = async (p) => {
      const s = await fs.lstat(p);
      if (s.isSymbolicLink()) fail('Folder contains a symbolic link or junction.');
      modifiedAt = Math.max(modifiedAt, s.mtimeMs);
      fingerprints.push([relative(path, p), s.size, s.mtimeMs, s.ino, s.birthtimeMs]);
      if (s.isDirectory()) {
        for (const name of (await fs.readdir(p)).sort()) await walk(join(p, name));
      } else if (s.isFile()) {
        bytes += s.size;
        files++;
      } else fail('Folder contains an unsupported file type.');
    };
    await walk(path);
    return { bytes, files, modifiedAt, fingerprint: hash(fingerprints) };
  }
  async updateEvidence() {
    const operation = this.updates.record();
    let deployed = null;
    try {
      deployed = await json(join(this.dataDir, 'release-deployment.json'));
    } catch {}
    return {
      operation,
      deployed,
      blocked:
        (!!operation && operation.phase !== 'completed') ||
        (await exists(join(this.dataDir, 'update-in-progress.json'))),
    };
  }
  async plan(input = this.policy(), evidence) {
    if (this.scanning) fail('A maintenance scan is already running. Wait for it to finish.');
    this.scanning = true;
    try {
      const policy = maintenanceSchema.parse({
          auditRetentionDays: this.policy().auditRetentionDays,
          ...input,
        }),
        entries =
          /** @type {(import('../types/contracts.js').MaintenanceEntry & { legacy?: boolean })[]} */ ([]);
      const { operation, deployed, blocked } = evidence ?? (await this.updateEvidence());
      for (const [kind, root] of Object.entries(this.roots)) {
        if (!(await exists(root))) continue;
        // Refuse redirected roots before enumerating names or reading completion evidence.
        let names;
        try {
          for (let p = root; ; p = dirname(p)) {
            if ((await fs.lstat(p)).isSymbolicLink()) fail('Managed folder is redirected.');
            if (dirname(p) === p) break;
          }
          names = (await fs.readdir(root)).sort();
        } catch (error) {
          entries.push({
            id: kind,
            path: root,
            kind,
            bytes: 0,
            reasons: [error.message],
            eligible: false,
          });
          continue;
        }
        for (const name of names) {
          if (kind === 'legacy' && !legacyStagingName.test(name)) continue;
          const path = join(root, name);
          if (kind === 'backup' && within(path, this.databaseBackupDir)) continue;
          const entry = {
            id: kind + ':' + name,
            kind,
            path,
            name,
            bytes: 0,
            reasons: [],
            eligible: false,
          };
          entries.push(entry);
          try {
            const stat = await fs.lstat(path);
            if (stat.isSymbolicLink())
              fail('Symbolic links and junctions are not eligible for maintenance.');
            if (!stat.isDirectory()) fail('Not a managed release folder.');
            const info = await this.inspect(root, path);
            Object.assign(entry, info);
            if (kind === 'update') {
              const state = await json(join(path, 'state.json')),
                request = await json(join(path, 'request.json'));
              if (
                state.operationId !== name ||
                request.operationId !== name ||
                !same(request.root, this.root) ||
                !same(request.directory, path) ||
                state.phase !== 'completed'
              )
                fail('Update completion is not confirmed; keep for review or recovery.');
              entry.completedAt = state.updatedAt;
              entry.version = request.release?.version;
              entry.backup = state.backup;
              if (operation?.operationId === name)
                entry.reasons.push('Latest update and rollback evidence retained');
            } else {
              entry.legacy = !(await exists(join(path, receiptName)));
              const receipt = await this.completionReceipt(kind, path);
              if (!receipt)
                fail(
                  entry.legacy
                    ? 'Legacy folder: verified upgrade completion is not recorded.'
                    : 'The completion receipt is invalid.',
                );
              entry.completedAt = receipt.completedAt;
              entry.version = receipt.version;
              if (
                kind === 'backup' &&
                (same(deployed?.backup, path) || same(operation?.backup, path))
              )
                entry.reasons.push('Current rollback backup retained');
            }
            if (!this.isPast(entry.completedAt)) fail('Completion time is missing or invalid.');
            if (blocked)
              entry.reasons.push('Resolve the current platform update before maintenance');
            entry.eligibleAt = new Date(
              Math.max(Date.parse(entry.completedAt), info.modifiedAt) +
                (kind === 'backup' ? policy.backupDays : policy.stagingDays) * day,
            ).toISOString();
            if (Date.parse(entry.eligibleAt) > this.now())
              entry.reasons.push('Within maintenance retention age');
            entry.verified = true;
          } catch (error) {
            entry.reasons.push(error.message);
          }
        }
      }
      const backups = entries
        .filter((e) => e.kind === 'backup' && e.verified)
        .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt));
      for (const e of backups.slice(0, policy.keepBackups))
        e.reasons.push('Recent upgrade backup retained');
      for (const e of entries) e.eligible = e.verified === true && !e.reasons.length;
      const result = {
        policy,
        entries,
        totalBytes: entries.reduce((n, e) => n + e.bytes, 0),
        reclaimBytes: entries.filter((e) => e.eligible).reduce((n, e) => n + e.bytes, 0),
        checkedAt: new Date(this.now()).toISOString(),
      };
      const currentPolicy = this.policy();
      result.revision = hash({
        currentPolicy,
        policy,
        operation,
        deployed,
        blocked,
        entries,
      });
      if (hash(currentPolicy) === hash(policy)) {
        const review = entries.filter((e) => !e.verified),
          legacy = review.filter((e) => e.legacy);
        this.lastScan = {
          checkedAt: result.checkedAt,
          totalBytes: result.totalBytes,
          reclaimBytes: result.reclaimBytes,
          folders: entries.length,
          review: review.length,
          eligible: entries.filter((e) => e.eligible).length,
          legacy: legacy.length,
          legacyBytes: legacy.reduce((n, e) => n + e.bytes, 0),
          revision: result.revision,
          entries,
        };
      }
      return result;
    } finally {
      this.scanning = false;
    }
  }
  async legacyPreview(evidence) {
    const current = evidence ?? (await this.updateEvidence()),
      { blocked, deployed, operation } = current,
      scan = await this.plan(this.policy(), current),
      installedAt =
        deployed?.version === this.updates.version ? Date.parse(deployed?.installedAt) : NaN,
      reason = blocked
        ? 'Resolve the current platform update before accepting legacy folders.'
        : !Number.isFinite(installedAt) || installedAt > this.now()
          ? 'The current platform version’s deployment time is unavailable.'
          : null;
    const qualified = [],
      excluded = [];
    for (const entry of scan.entries.filter((e) => !e.verified)) {
      const backup = entry.kind === 'backup' && legacyBackupName.exec(entry.name || ''),
        staging = entry.kind === 'legacy' && legacyStagingName.test(entry.name || '');
      let exclusion = reason;
      if (!entry.legacy) exclusion = entry.reasons.join(' ');
      else if (!exclusion && !backup && !staging)
        exclusion = 'Folder name does not match a known legacy release folder.';
      else if (
        !exclusion &&
        (same(deployed?.backup, entry.path) || same(operation?.backup, entry.path))
      )
        exclusion = 'Current rollback backup retained.';
      else if (!exclusion && !(entry.modifiedAt < installedAt))
        exclusion = 'Folder was modified on or after the current platform deployment.';
      if (exclusion) excluded.push({ ...entry, reason: exclusion });
      else
        qualified.push({
          ...entry,
          version: backup ? backup[1] : (stagingVersion.exec(entry.name)?.[1] ?? null),
        });
    }
    return {
      qualified,
      excluded,
      reason,
      roots: this.roots,
      revision: hash([scan.revision, reason]),
    };
  }
  async acceptLegacy(input, actor) {
    const { revision } = z
      .object({ revision: z.string(), confirm: z.literal(true) })
      .strict()
      .parse(input);
    this.requireIdle(1);
    this.running = true;
    const accepted = [],
      errors = [],
      warnings = [],
      at = new Date(this.now()).toISOString();
    try {
      const evidence = await this.updateEvidence(),
        review = await this.legacyPreview(evidence);
      if (review.revision !== revision)
        fail('Maintenance state changed. Review legacy folders again.');
      if (!review.qualified.length)
        fail(review.reason || 'No legacy folders qualify for acceptance.');
      for (const entry of review.qualified) {
        let locked = false;
        try {
          if (
            this.storage.locked ||
            this.worker.busy ||
            this.worker.controlBusy ||
            this.storage.mutations > 1
          )
            fail('Wait for platform work to finish before maintenance.');
          this.storage.locked = true;
          locked = true;
          const info = await this.inspect(this.roots[entry.kind], entry.path);
          if (info.fingerprint !== entry.fingerprint) fail('Folder changed after review.');
          if (
            this.worker.busy ||
            this.worker.controlBusy ||
            this.storage.mutations > 1 ||
            hash(await this.updateEvidence()) !== hash(evidence)
          )
            fail('Platform work changed after review.');
          await this.writeLegacyReceipt(entry, actor, at, warnings);
          accepted.push(entry.id);
        } catch (error) {
          errors.push({ id: entry.id, error: error.message });
        } finally {
          if (locked) this.storage.locked = false;
        }
      }
      this.store.audit(actor, '', 'maintenance.legacy.accepted', {
        at,
        accepted,
        errors,
        warnings,
      });
      this.lastScan = null;
      return { accepted, errors, warnings };
    } finally {
      this.running = false;
    }
  }
  async writeLegacyReceipt(entry, actor, at, warnings) {
    const folder = await fs.lstat(entry.path, { bigint: true }),
      completed = new Date(entry.modifiedAt),
      name = '.' + randomUUID() + '.receipt',
      temporary = join(entry.path, name);
    if (!folder.isDirectory() || !same(await fs.realpath(entry.path), entry.path))
      fail('Folder changed after review.');
    const file = await fs.open(temporary, 'wx');
    let identity,
      location = entry.path;
    const cleanup = async (label, action) => {
      try {
        await action();
        return true;
      } catch (error) {
        warnings.push({ id: entry.id, warning: label + ': ' + error.message });
        return false;
      }
    };
    const restoreTimestamp = () =>
      cleanup('Could not restore the folder timestamp', async () => {
        if (!sameFile(folder, await fs.lstat(location, { bigint: true })))
          fail('Folder changed after review.');
        await fs.utimes(location, folder.atime, folder.mtime);
      });
    try {
      try {
        identity = await file.stat({ bigint: true });
        await file.writeFile(
          JSON.stringify({
            schema: 1,
            kind: entry.kind === 'backup' ? 'backup' : 'staging',
            root: this.root,
            path: entry.path,
            verified: true,
            completedAt: completed.toISOString(),
            version: entry.version,
            accepted: { by: actor, at, reason: acceptanceReason },
          }),
        );
      } finally {
        await file.close();
      }
      await fs.utimes(temporary, completed, completed);
      await fs.link(temporary, join(entry.path, receiptName));
      try {
        location = await fs.realpath(entry.path);
        if (
          !same(location, entry.path) ||
          !sameFile(folder, await fs.lstat(location, { bigint: true }))
        )
          fail('Folder was redirected or replaced while linking its receipt.');
      } catch (error) {
        await cleanup('Could not roll back the linked receipt', () =>
          unlinkReceipt(join(location, receiptName), identity),
        );
        throw error;
      }
    } finally {
      await restoreTimestamp();
      const removed = await cleanup('Could not remove the temporary receipt', () =>
        unlinkReceipt(join(location, name), identity),
      );
      // Removing the temporary name changes the directory's mtime again.
      if (removed) await restoreTimestamp();
    }
  }
  async save(input, actor) {
    const { policy, revision, confirm } = z
      .object({
        policy: maintenanceSchema.partial({ auditRetentionDays: true }),
        revision: z.string(),
        confirm: z.literal(true),
      })
      .strict()
      .parse(input);
    const plan = await this.plan(policy);
    if (plan.revision !== revision)
      fail('Maintenance state changed. Scan and review the policy again.');
    if (hash(this.policy()) !== hash(plan.policy)) this.lastScan = null;
    this.store.put('maintenancePolicy', { id: 'global', policy: plan.policy });
    this.store.audit(actor, '', 'maintenance.policy.saved', { policy: plan.policy });
    return this.status();
  }
  requireIdle(allowedMutations) {
    if (
      this.running ||
      this.worker.busy ||
      this.worker.controlBusy ||
      this.storage.locked ||
      this.storage.mutations > allowedMutations
    )
      fail('Wait for platform work to finish before maintenance.');
  }
  async clean(input, actor = 'scheduler', automatic = false) {
    this.requireIdle(automatic ? 0 : 1);
    this.running = true;
    try {
      const plan = await this.plan();
      if (!automatic && (input.confirm !== true || input.revision !== plan.revision))
        fail('Maintenance state changed. Scan and review cleanup again.');
      if (automatic && !plan.policy.enabled) return;
      const removed = [],
        errors = [];
      let reclaimedBytes = 0;
      for (const entry of plan.entries.filter((e) => e.eligible)) {
        let locked = false;
        try {
          if (
            this.storage.locked ||
            this.worker.busy ||
            this.worker.controlBusy ||
            this.storage.mutations > (automatic ? 0 : 1)
          )
            fail('Wait for platform work to finish before maintenance.');
          this.storage.locked = true;
          locked = true;
          if (this.updates.record() && this.updates.record().phase !== 'completed')
            fail('Platform update state changed.');
          if (hash(this.policy()) !== hash(plan.policy)) fail('Maintenance policy changed.');
          const info = await this.inspect(this.roots[entry.kind], entry.path);
          if (info.fingerprint !== entry.fingerprint)
            fail('Folder changed after review. Scan again.');
          if (this.updates.record() && this.updates.record().phase !== 'completed')
            fail('Platform update state changed.');
          if (
            hash(this.policy()) !== hash(plan.policy) ||
            this.storage.mutations > (automatic ? 0 : 1)
          )
            fail('Maintenance policy or active edits changed.');
          await fs.rm(entry.path, { recursive: true, force: false });
          removed.push(entry.id);
          reclaimedBytes += entry.bytes;
          this.store.audit(actor, '', 'maintenance.folder.deleted', {
            path: entry.path,
            bytes: entry.bytes,
          });
        } catch (error) {
          errors.push({ id: entry.id, error: error.message });
        } finally {
          if (locked) this.storage.locked = false;
        }
      }
      const result = {
        id: 'last',
        at: new Date(this.now()).toISOString(),
        removed,
        errors,
        reclaimedBytes,
      };
      this.store.put('maintenanceRun', result);
      this.lastScan = null;
      return result;
    } finally {
      this.running = false;
    }
  }
  get waitingForControl() {
    // After the queue resumes, keep the next idle slot free of new control cycles.
    if (!this.controlWaitUntil) return false;
    if (this.blockerDeadline !== undefined && this.now() >= this.blockerDeadline)
      return !(this.scanning || this.storage.locked || this.storage.mutations);
    return true;
  }
  get holdingQueue() {
    return this.now() < this.controlWaitUntil;
  }
  async automatic() {
    const previousWait = this.controlWaitUntil;
    this.controlWaitUntil = 0;
    if (!this.policy().enabled) return;
    const last = Math.max(
      this.lastAttempt,
      Date.parse(this.store.get('maintenanceRun', 'last')?.at || 0),
    );
    if (this.now() - last < day) return;
    if (
      this.running ||
      this.scanning ||
      this.worker.busy ||
      this.storage.locked ||
      this.storage.mutations
    ) {
      // Keep the original deadline across transient blockers. A sustained blocker
      // must not starve reporting and rollouts in turn.
      if (previousWait) {
        this.blockerDeadline ??= this.now() + 30_000;
        if (this.now() < this.blockerDeadline) this.controlWaitUntil = previousWait;
      }
      if (!this.controlWaitUntil) this.blockerDeadline = undefined;
      return;
    }
    this.blockerDeadline = undefined;
    if (this.worker.controlBusy) {
      // Staggered queue and control cycles may never be idle together. Reserve the
      // idle queue for up to three ticks, but never let a stuck control loop block it.
      this.controlWaitUntil = previousWait || this.now() + 30_000;
      return;
    }
    this.lastAttempt = this.now();
    try {
      await this.clean({}, 'scheduler', true);
    } catch (error) {
      this.store.put('maintenanceRun', {
        id: 'last',
        at: new Date(this.now()).toISOString(),
        removed: [],
        reclaimedBytes: 0,
        errors: [{ error: error.message }],
      });
    }
  }
  async prepareBackupFolder() {
    for (let path = this.dataDir; ; path = dirname(path)) {
      const info = await fs.lstat(path);
      if (info.isSymbolicLink() || !info.isDirectory())
        fail('Database backup folder is redirected.');
      if (dirname(path) === path) break;
    }
    let path = this.dataDir;
    for (const part of relative(this.dataDir, this.databaseBackupDir).split(sep)) {
      path = join(path, part);
      try {
        await fs.mkdir(path, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const info = await fs.lstat(path);
      if (info.isSymbolicLink() || !info.isDirectory())
        fail('Database backup folder is redirected.');
    }
    if (!same(await fs.realpath(path), path)) fail('Database backup folder is redirected.');
  }
  async backupDatabase(keep = this.policy().keepBackups) {
    if (!this.store.file) fail('Database backups require a persistent SQLite database.');
    if (this.backupRunning) fail('A database backup is already running.');
    this.backupRunning = true;
    let temporary;
    try {
      await this.prepareBackupFolder();
      const at = new Date(this.now()).toISOString(),
        file = `factory-${at.replace(/[-:.]/g, '')}-${randomUUID()}.sqlite`,
        target = join(this.databaseBackupDir, file);
      temporary = target + '.partial';
      await new Promise((resolve, reject) => {
        const task = new Worker(new URL('./sqlite-backup.js', import.meta.url), {
          workerData: { source: this.store.file, target: temporary },
        });
        task.once('error', reject);
        task.once('exit', (code) =>
          code === 0 ? resolve(undefined) : reject(Error('SQLite backup worker failed.')),
        );
      });
      await fs.rename(temporary, target);
      temporary = undefined;
      const result = this.store.put('maintenanceRun', { id: 'database-backup', at, file });
      const managed = (await fs.readdir(this.databaseBackupDir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && backupName.test(entry.name) && entry.name !== file)
        .map((entry) => entry.name)
        .sort()
        .reverse();
      for (const old of managed.slice(keep - 1)) await fs.unlink(join(this.databaseBackupDir, old));
      return result;
    } finally {
      try {
        if (temporary) await fs.rm(temporary, { force: true });
      } finally {
        this.backupRunning = false;
      }
    }
  }
  /** @param {import('./notifications.js').Notifications} [notifications] */
  async automaticDatabase(notifications) {
    const now = this.now();
    if (!this.store.file || this.backupRunning || now < this.nextDatabaseCheck) return;
    this.nextDatabaseCheck = now + 60000;
    const update = this.updates.record();
    if (update && update.phase !== 'completed') return;
    const policy = this.policy();
    if (!policy.enabled) {
      this.databasePruningBlocked = null;
      return;
    }
    const backupAge = now - Date.parse(this.store.get('maintenanceRun', 'database-backup')?.at);
    const recentBackup = backupAge >= 0 && backupAge <= maxPruningBackupAge;
    let tookSnapshot = false;
    if (now - this.lastBackupAttempt >= 3600000 && !(recentBackup && backupAge < day)) {
      this.lastBackupAttempt = now;
      try {
        await this.backupDatabase(policy.keepBackups);
        tookSnapshot = true;
      } catch (error) {
        this.databasePruningBlocked =
          'Audit and image pruning was skipped because the database snapshot failed.';
        throw error;
      }
    }
    if (!tookSnapshot && !recentBackup) {
      this.databasePruningBlocked =
        'Audit and image pruning is paused until there is a successful database snapshot within the last 26 hours.';
      return;
    }
    this.databasePruningBlocked = null;
    if (now >= this.nextStateMaintenance) {
      this.nextStateMaintenance = now + 60000;
      const notificationTenants = notifications
        ? this.store
            .all('notificationConfig')
            .filter(({ tenantId }) => {
              try {
                return notifications.config(tenantId).enabled;
              } catch {
                return true;
              }
            })
            .map(({ tenantId }) => tenantId)
        : undefined;
      const audits = this.store.pruneAudit(policy.auditRetentionDays, notificationTenants),
        images = this.store.images.collect({ dryRun: false });
      if (audits < 1000 && images < 500) this.nextStateMaintenance = now + day;
    }
  }
}
