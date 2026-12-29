import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  readdirSync,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  runPlatformPowerShell,
  platformScriptFailure,
  maintenanceTaskStatus,
} from './platform-powershell.js';
import { adminOnly } from './msp.js';
import { encrypt, decrypt } from './security.js';
import { sanitizePlatformLog } from './platform-credential.js';
import { jobNeedsAttention } from './attention.js';
import { backgroundActivities } from './background-activity.js';
import {
  issuePlatformUpdateMonitorGrant,
  prunePlatformUpdateMonitorGrants,
  retryMonitorWrite,
} from '../tools/platform-update-monitor.mjs';

export const platformRepository = 'Rismondo-NET/FLYTIMP';
export const releaseApi = `https://api.github.com/repos/${platformRepository}`;
export const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export function newerVersion(a, b) {
  if (!stableVersion.test(a) || !stableVersion.test(b)) return false;
  const aa = a.split('.').map(BigInt),
    bb = b.split('.').map(BigInt);
  for (let i = 0; i < 3; i++) if (aa[i] !== bb[i]) return aa[i] > bb[i];
  return false;
}
const fail = (message, status = 400) => {
  throw Object.assign(Error(message), { status });
};
export function assertPlatformUpgrade(root, version) {
  const installed = JSON.parse(
    readFileSync(join(root, 'release-manifest.json'), 'utf8').replace(/^\uFEFF/, ''),
  ).version;
  if (!newerVersion(version, installed))
    fail('Prepared release must be newer than the installed release; downgrade refused.', 409);
  return installed;
}
export function releaseCandidate(release, current) {
  const version = String(release.tag_name || '').replace(/^v/, '');
  if (
    release.tag_name !== 'v' + version ||
    release.draft ||
    release.prerelease ||
    !newerVersion(version, current)
  )
    return null;
  const assets = (release.assets || []).filter(
    (a) => a.name === `FLYTIMP-${version}.zip` && a.state === 'uploaded',
  );
  if (assets.length !== 1) return null;
  const asset = assets[0];
  if (
    !Number.isSafeInteger(release.id) ||
    !Number.isSafeInteger(asset.id) ||
    !Number.isSafeInteger(asset.size) ||
    asset.size < 1 ||
    asset.size > 1024 ** 3 ||
    !/^sha256:[a-f0-9]{64}$/i.test(asset.digest || '')
  )
    return null;
  const value = {
    version,
    releaseId: release.id,
    assetId: asset.id,
    bytes: asset.size,
    sha256: asset.digest.slice(7).toLowerCase(),
    name: asset.name,
    publishedAt: release.published_at || null,
    url: `https://github.com/${platformRepository}/releases/tag/v${version}`,
    notes: String(release.body || '').slice(0, 16000),
  };
  return {
    ...value,
    key: createHash('sha256')
      .update(
        JSON.stringify([value.version, value.releaseId, value.assetId, value.sha256, value.bytes]),
      )
      .digest('hex'),
  };
}
export async function githubReleaseJson(
  path,
  { fetcher = fetch, token = process.env.FLYTIMP_GITHUB_TOKEN } = {},
) {
  let response;
  try {
    response = await fetcher(releaseApi + path, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'FLYTIMP-platform-updater',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    fail('GitHub could not be reached. Check server connectivity and try again.', 502);
  }
  if (!response.ok) {
    if ([401, 403, 404].includes(response.status))
      fail(
        'GitHub release access is unavailable. The repository may be private, the server credential may need Contents read access, or the API rate limit may have been reached.',
        503,
      );
    fail('GitHub could not return release information. Try again later.', 502);
  }
  const body = await response.text();
  if (Buffer.byteLength(body) > 2 * 1024 ** 2)
    fail('GitHub release response exceeded the size limit.', 502);
  try {
    return JSON.parse(body);
  } catch {
    fail('GitHub returned invalid release information.', 502);
  }
}
export function writeUpdateState(file, value) {
  const temp = file + '.new';
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, file);
}
const activeStates = ['preparing', 'installing'];
// Live work is deliberately separate from durable package jobs and update history.
// Use the same entries for installation blockers and the administrator's Jobs panel.
function platformWorkJobs(worker, storage) {
  return [
    worker.busy
      ? [
          'worker',
          worker.queueActivity?.activityId || 'package-worker',
          worker.queueActivity?.startedAt,
          worker.queueActivity?.jobId,
          worker.queueActivity?.jobLabel,
        ]
      : null,
    worker.controlBusy
      ? [
          'scheduler',
          worker.controlActivity?.activityId || 'deployment-scheduler',
          worker.controlActivity?.startedAt,
        ]
      : null,
    storage.locked ? ['storage', 'storage-maintenance'] : null,
    storage.mutations > 1 ? ['configuration', 'configuration-changes'] : null,
  ]
    .filter(Boolean)
    .map(([id, activityId, startedAt, packageJobId, jobLabel]) => {
      const { label, detail, scheduled } = backgroundActivities[activityId];
      const application = (packageJobId && jobLabel) || label;
      return {
        id: 'platform-work:' + id,
        kind: 'platform-work',
        scope: 'platform',
        application,
        status: 'running',
        message: `In progress · ${application}. Wait for this work to finish.`,
        activityId,
        detail,
        scheduled,
        createdAt: startedAt,
        startedAt,
        updatedAt: startedAt,
        ...(packageJobId ? { packageJobId } : {}),
      };
    });
}
export function updateBlockers(store, worker, storage, now = store.now) {
  /** @type {string[]} */
  const reasons = platformWorkJobs(worker, storage).map((j) => j.message);
  /** @type {Array<[string, (record: any) => boolean, string]>} */
  const specs = [
    [
      'job',
      (r) => !(r.kind === 'retire' && r.payload?.sweep) && ['queued', 'running'].includes(r.status),
      'Wait for package and deployment jobs to finish.',
    ],
    ['deploymentFlow', (r) => r.status === 'active', 'Finish active guided deployments.'],
    ['rollout', (r) => r.status === 'active', 'Pause active rollouts.'],
    ['versionTransition', (r) => r.status === 'active', 'Pause active version transitions.'],
    [
      'lifecycleJob',
      (r) => ['approved', 'running'].includes(r.status),
      'Finish retention or recovery work.',
    ],
    [
      'intuneConfigurationOperation',
      (r) => !['completed', 'cancelled'].includes(r.status),
      'Finish pending Intune configuration.',
    ],
    [
      'vmValidationRun',
      (r) => !['completed', 'failed', 'cancelled'].includes(r.status),
      'Finish VM validation.',
    ],
    [
      'notificationOutbox',
      (r) => r.status === 'sending' && r.leaseUntil > now(),
      'Wait for notification delivery.',
    ],
    [
      'campaignTarget',
      (r) => ['pending', 'running', 'waiting'].includes(r.status),
      'Finish active campaigns.',
    ],
    ['mspBulkTarget', (r) => ['pending', 'running'].includes(r.status), 'Finish bulk operations.'],
    [
      'desiredPlan',
      (r) => ['queued', 'running', 'partial'].includes(r.status),
      'Finish desired configuration work.',
    ],
    ['automationJob', (r) => ['queued', 'running'].includes(r.status), 'Finish automation jobs.'],
    [
      'consoleCertificateDeployment',
      (r) => r.state === 'installing',
      'Wait until the console certificate has been replaced.',
    ],
  ];
  for (const [kind, predicate, message] of specs)
    if (store.all(kind).some(predicate)) reasons.push(message);
  return reasons;
}
export class PlatformUpdates {
  constructor(store, worker, storage, root, dataDir, version, options = {}) {
    this.store = store;
    this.worker = worker;
    this.storage = storage;
    this.root = root;
    this.dataDir = dataDir;
    this.version = version;
    this.options = options;
    this.now = options.now || store?.now;
    /** @type {import('./auth.js').Authentication | undefined} */
    this.authentication = undefined;
    this.folder = join(dataDir, 'private', 'platform-updates');
    this.checking = false;
    this.taskProbe = null;
    this.lastReadState = null;
  }
  token() {
    const saved = this.store.get('platformUpdateCredential', 'github');
    return saved
      ? decrypt(
          saved.encrypted,
          this.options.key || readFileSync(join(this.dataDir, 'private/master.key')),
        )
      : (this.options.token ?? process.env.FLYTIMP_GITHUB_TOKEN);
  }
  saveCredential(actor, input) {
    if (
      typeof input.token !== 'string' ||
      input.token.length > 1000 ||
      (input.token && !/^[A-Za-z0-9_]{10,1000}$/.test(input.token))
    )
      fail('Enter a valid GitHub repository token.');
    if (!input.token) {
      if (input.confirmRemove !== true) fail('Confirm removal of the saved GitHub token.');
      this.store.remove('platformUpdateCredential', 'github');
    } else
      this.store.put('platformUpdateCredential', {
        id: 'github',
        encrypted: encrypt(
          input.token,
          this.options.key || readFileSync(join(this.dataDir, 'private/master.key')),
        ),
      });
    this.store.audit(actor, '', 'platform.credential.saved', { configured: !!input.token });
    return this.status();
  }
  sanitize(value) {
    return sanitizePlatformLog(
      value,
      [this.token(), this.options.token, process.env.FLYTIMP_GITHUB_TOKEN],
      [this.dataDir, this.root],
    );
  }
  failure(record) {
    if (
      !record ||
      (record.phase === 'installing' && record.recoveryRequestedAt) ||
      (record.phase !== 'failed' && this.taskState(record) !== 'stopped')
    )
      return null;
    let failure = {};
    try {
      failure = JSON.parse(
        readFileSync(join(this.folder, record.operationId, 'failure.json'), 'utf8'),
      );
    } catch {}
    return {
      phase: this.sanitize(failure.phase || record.phase),
      message: this.sanitize(
        failure.message ||
          (record.phase === 'installing'
            ? 'The independent update task stopped without recording a completed installation.'
            : record.message),
      ),
      rollback: this.sanitize(
        record.recovery
          ? (record.recovery.rolledBack
              ? 'Restored previous version '
              : 'Verified installed version ') + record.recovery.version
          : failure.rollback || 'No verified rollback outcome recorded.',
      ),
      logExcerpt: this.sanitize(
        failure.logExcerpt || failure.message || 'No additional log output recorded.',
      ),
    };
  }
  canRecover(record) {
    return !!(
      this.supported &&
      record &&
      ['failed', 'installing'].includes(record.phase) &&
      (record.installStartedAt || record.phase === 'installing') &&
      !record.recoveryRequestedAt &&
      /^[a-f0-9-]{36}$/.test(record.operationId) &&
      existsSync(join(this.folder, record.operationId, 'request.json'))
    );
  }
  taskState(record) {
    // New progress invalidates the probe. Only an attempted probe can report unknown.
    return ['installing', 'failed'].includes(record?.phase) &&
      this.taskProbe?.operationId === record.operationId &&
      this.taskProbe?.updatedAt === record.updatedAt
      ? this.taskProbe.state
      : undefined;
  }
  retireCompletedOperation() {
    const record = this.record({ fresh: true }),
      outcome = record?.recovery?.version ?? record?.release?.version ?? '';
    if (
      !this.supported ||
      record?.phase !== 'completed' ||
      !newerVersion(this.version, outcome) ||
      existsSync(join(this.dataDir, 'update-in-progress.json'))
    )
      return false;
    try {
      const installed = JSON.parse(
        readFileSync(join(this.root, 'release-manifest.json'), 'utf8').replace(/^\uFEFF/, ''),
      );
      if (installed.version !== this.version) return false;
    } catch {
      return false;
    }
    const retired = this.store.transaction(() => {
      const current = this.record({ fresh: true });
      if (
        current?.operationId !== record.operationId ||
        current.phase !== 'completed' ||
        current.updatedAt !== record.updatedAt ||
        (current.recovery?.version ?? current.release?.version) !== outcome ||
        existsSync(join(this.dataDir, 'update-in-progress.json'))
      )
        return false;
      this.store.put('platformUpdateHistory', {
        ...current,
        id: current.operationId,
        phaseUpdatedAt: current.phaseUpdatedAt || current.updatedAt,
      });
      this.store.remove('platformUpdate', 'current');
      this.store.audit('system', '', 'platform.update.superseded', {
        operationId: current.operationId,
        version: outcome,
        installedVersion: this.version,
      });
      return true;
    });
    if (retired) {
      this.lastReadState = null;
      this.taskProbe = null;
    }
    return retired;
  }
  async reconcile() {
    if (this.retireCompletedOperation()) return;
    const record = this.record();
    if (
      !this.supported ||
      !(
        record?.phase === 'installing' ||
        (record?.phase === 'failed' && this.canRecover(record))
      ) ||
      !/^[a-f0-9-]{36}$/.test(record.operationId) ||
      (record.phase === 'installing' && this.now() - Date.parse(record.updatedAt) < 60000)
    )
      return;
    try {
      const task = await (this.options.probe || maintenanceTaskStatus)(
          this.root,
          record.operationId,
          'recover',
        ),
        current = this.record({ fresh: true });
      if (
        current?.operationId !== record.operationId ||
        current?.phase !== record.phase ||
        current?.updatedAt !== record.updatedAt
      )
        return;
      this.taskProbe = {
        operationId: record.operationId,
        updatedAt: record.updatedAt,
        state: task.running === true ? 'running' : task.running === false ? 'stopped' : 'unknown',
      };
      // A stopped installer keeps its barrier until recovery verifies the installation.
      if (task.running !== false || record.phase !== 'installing' || !record.recoveryRequestedAt)
        return;
      writeUpdateState(join(this.folder, record.operationId, 'state.json'), {
        ...current,
        phase: 'failed',
        recoveryRequestedAt: null,
        message:
          'The recovery task stopped without a completion record. Review the failure and retry Recover operation.',
        updatedAt: new Date(this.now()).toISOString(),
      });
      this.store.audit('system', '', 'platform.update.recovery.interrupted', {
        operationId: record.operationId,
      });
    } catch {
      this.taskProbe = {
        operationId: record.operationId,
        updatedAt: record.updatedAt,
        state: 'unknown',
      };
    }
  }
  async recover(actor, input) {
    const record = this.record({ fresh: true });
    if (record?.recoveryRequestedAt) fail('Recovery is already running.', 409);
    if (
      !this.canRecover(record) ||
      input.operationId !== record.operationId ||
      input.version !== record.release.version ||
      input.confirm !== true
    )
      fail('Confirm recovery of this exact update operation and version.', 409);
    const blockers = updateBlockers(this.store, this.worker, this.storage, this.now);
    if (blockers.length) fail(blockers.join(' '), 409);
    let task;
    try {
      task = await (this.options.probe || maintenanceTaskStatus)(
        this.root,
        record.operationId,
        'recover',
      );
    } catch {
      fail('Maintenance task status could not be verified. Refresh before retrying recovery.', 409);
    }
    if (task.running !== false)
      fail('A maintenance task is still running. Wait for it to finish.', 409);
    const file = join(this.folder, record.operationId, 'state.json'),
      requestedAt = new Date(this.now()).toISOString();
    await retryMonitorWrite(() => {
      const current = this.record({ fresh: true });
      if (
        current?.operationId !== record.operationId ||
        current.phase !== record.phase ||
        current.updatedAt !== record.updatedAt
      )
        fail('The update operation changed. Refresh before recovering.', 409);
      const latestBlockers = updateBlockers(this.store, this.worker, this.storage, this.now);
      if (latestBlockers.length) fail(latestBlockers.join(' '), 409);
      this.pruneMonitorGrants();
      writeUpdateState(file, {
        ...record,
        phase: 'installing',
        step: 'recover',
        recoveryRequestedAt: requestedAt,
        message: 'Starting verified recovery. The service may briefly restart.',
        updatedAt: requestedAt,
      });
    });
    this.store.audit(actor, '', 'platform.update.recovery.requested', {
      operationId: record.operationId,
      version: record.release.version,
    });
    try {
      await this.launch('recover', join(this.folder, record.operationId, 'request.json'));
    } catch (error) {
      const current = this.record({ fresh: true });
      if (
        Number.isInteger(error.code) &&
        current?.operationId === record.operationId &&
        current?.phase === 'installing' &&
        current.updatedAt === requestedAt
      )
        writeUpdateState(file, {
          ...record,
          message:
            'Recovery could not start. Another maintenance task may still be running, or the service lacks SYSTEM task privileges.',
        });
      fail('Recovery launch was not confirmed. Refresh before retrying.', 409);
    }
    return this.status();
  }
  get supported() {
    return (
      this.options.supported ??
      (process.platform === 'win32' &&
        resolve(this.dataDir) === resolve(this.root, 'data') &&
        existsSync(join(this.root, 'release-manifest.json')) &&
        existsSync(join(this.dataDir, 'private', 'server.json')))
    );
  }
  record({ fresh = false } = {}) {
    const record = this.store.get('platformUpdate', 'current');
    if (!record) {
      this.lastReadState = null;
      return null;
    }
    if (this.lastReadState?.operationId !== record.operationId) this.lastReadState = null;
    try {
      const state = JSON.parse(
        readFileSync(join(this.folder, record.operationId, 'state.json'), 'utf8'),
      );
      if (state.operationId !== record.operationId) return fresh ? null : record;
      this.lastReadState = state;
      return { ...record, ...state };
    } catch {
      // Windows can briefly deny reads during replacement. Keep the last confirmed
      // phase instead of regressing an installation to its stored preparation.
      return fresh ? null : this.lastReadState ? { ...record, ...this.lastReadState } : record;
    }
  }
  // Keep platform history outside the package queue: this worker must survive a service restart.
  jobs(tenantId = '') {
    const current = this.record(),
      records = this.store
        .all('platformUpdateHistory')
        .filter((r) => r.operationId !== current?.operationId);
    if (current) records.push(current);
    return records
      .map((r) => ({
        id: 'platform-update:' + r.operationId,
        kind: 'platform-update',
        scope: 'platform',
        application: 'FLYTIMP ' + r.release.version,
        version: r.release.version,
        operationId: r.operationId,
        phase: r.phase,
        status:
          r.phase === 'installing' && this.taskState(r) === 'stopped'
            ? 'interrupted'
            : {
                preparing: 'running',
                prepared: 'waiting',
                installing: 'running',
                completed: 'succeeded',
                failed: 'failed',
                cancelled: 'cancelled',
              }[r.phase] || 'interrupted',
        message:
          r.phase === 'completed'
            ? 'Platform update completed.'
            : r.phase === 'installing' && this.taskState(r) === 'stopped'
              ? 'The update task stopped before reporting an outcome. Open Platform updates to recover this operation.'
              : this.sanitize(r.message || ''),
        createdAt: r.createdAt || r.startedAt || r.phaseUpdatedAt || r.updatedAt,
        startedAt: r.startedAt,
        finishedAt:
          r.finishedAt ||
          (['completed', 'failed', 'cancelled'].includes(r.phase)
            ? r.phaseUpdatedAt || r.updatedAt
            : undefined),
        updatedAt: r.phaseUpdatedAt || r.updatedAt,
      }))
      .concat(
        platformWorkJobs(this.worker, this.storage).filter(
          (j) =>
            !tenantId ||
            !j.packageJobId ||
            this.store.get('job', j.packageJobId, tenantId)?.status !== 'running',
        ),
      )
      .map((job) => {
        const dismissal =
          job.kind === 'platform-update' && this.store.get('platformJobDismissal', job.operationId);
        return {
          ...job,
          needsAttention: jobNeedsAttention(job),
          ...(dismissal
            ? { dismissedAt: dismissal.dismissedAt, dismissedBy: dismissal.dismissedBy }
            : {}),
        };
      });
  }
  // Visibility only, like package job dismissal: update history and its evidence stay intact.
  dismissJobs(actor, input) {
    const jobs = Array.isArray(input?.jobs) ? input.jobs : null;
    if (!jobs?.length || jobs.length > 1000)
      fail('Select between 1 and 1000 platform update jobs.');
    if (
      jobs.some(
        (j) =>
          !j ||
          typeof j.id !== 'string' ||
          typeof j.expectedUpdatedAt !== 'string' ||
          Object.keys(j).some((k) => !['id', 'expectedUpdatedAt'].includes(k)),
      )
    )
      fail('Each selected job needs an id and expectedUpdatedAt.');
    if (new Set(jobs.map((j) => j.id)).size !== jobs.length) fail('Select each job only once.');
    if (this.locked) fail('Wait for the platform update to finish.', 409);
    return this.store.transaction(() => {
      const current = new Map(
        this.jobs()
          .filter((j) => j.kind === 'platform-update')
          .map((j) => [j.id, j]),
      );
      const rows = jobs.map((request) => {
        const job = current.get(request.id);
        if (!job) fail('Platform update job not found.', 404);
        if (job.dismissedAt) return null;
        if (job.updatedAt !== request.expectedUpdatedAt)
          fail('A selected job changed. Reload the jobs list and try again.', 409);
        if (
          !['succeeded', 'cancelled', 'failed', 'interrupted'].includes(job.status) ||
          (['failed', 'interrupted'].includes(job.status) && job.needsAttention !== false)
        )
          fail('Only finished platform updates that need no decision can be dismissed.', 409);
        return job;
      });
      const dismissedAt = new Date(this.now()).toISOString();
      const changed = rows.filter(Boolean);
      for (const job of changed)
        this.store.put('platformJobDismissal', {
          id: job.operationId,
          operationId: job.operationId,
          dismissedAt,
          dismissedBy: actor,
        });
      if (changed.length)
        this.store.audit(actor, '', 'platform.jobs.dismissed', {
          operationIds: changed.map((j) => j.operationId),
        });
      return {
        dismissed: changed.length,
        jobs: changed.map((j) => ({
          id: j.id,
          updatedAt: j.updatedAt,
          dismissedAt,
          dismissedBy: actor,
        })),
      };
    });
  }
  restoreJob(actor, id) {
    if (this.locked) fail('Wait for the platform update to finish.', 409);
    return this.store.transaction(() => {
      const job = this.jobs().find((j) => j.kind === 'platform-update' && j.id === id);
      if (!job) fail('Platform update job not found.', 404);
      if (!job.dismissedAt) return { restored: false, job };
      this.store.remove('platformJobDismissal', job.operationId);
      this.store.audit(actor, '', 'platform.job.restored', { operationId: job.operationId });
      const { dismissedAt, dismissedBy, ...rest } = job;
      return { restored: true, job: rest };
    });
  }
  get locked() {
    return (
      this.record()?.phase === 'installing' ||
      existsSync(join(this.dataDir, 'update-in-progress.json'))
    );
  }
  monitoringAvailable(record = this.record()) {
    return !!(
      this.supported &&
      record &&
      ['prepared', 'installing', 'failed'].includes(record.phase) &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(record.operationId) &&
      existsSync(
        join(this.folder, record.operationId, 'runner', 'tools', 'platform-update-monitor.mjs'),
      )
    );
  }
  monitorSessionExpiry(sessionId) {
    const session = this.store.get('session', sessionId),
      user = session && this.store.get('user', session.userId || 'admin');
    if (!this.authentication?.sessionValid(session) || user?.role !== 'admin' || user.portalOnly)
      return 0;
    return Math.min(session.expires || 0, session.idleExpires || session.expires || 0);
  }
  pruneMonitorGrants() {
    if (!existsSync(this.folder)) return;
    for (const directory of readdirSync(this.folder, { withFileTypes: true })) {
      if (
        !directory.isDirectory() ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(directory.name)
      )
        continue;
      prunePlatformUpdateMonitorGrants(
        join(this.folder, directory.name),
        directory.name,
        (sessionId) => this.monitorSessionExpiry(sessionId),
        this.now(),
      );
    }
  }
  refreshMonitorGrants() {
    void retryMonitorWrite(() => this.pruneMonitorGrants()).catch(() => {
      console.warn('Could not refresh platform update monitor grants.');
    });
  }
  async authorizeMonitor(req, res, operationId) {
    try {
      return await retryMonitorWrite(() => this.issueMonitorGrant(req, res, operationId));
    } catch {
      // Read-only monitoring is optional; install and recovery recheck grants before handover.
      return false;
    }
  }
  issueMonitorGrant(req, res, operationId) {
    const record = this.record({ fresh: true }),
      expiresAt = req.session && this.monitorSessionExpiry(req.session.id);
    if (
      req.user?.role !== 'admin' ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= this.now() ||
      record?.operationId !== operationId ||
      !this.monitoringAvailable(record)
    )
      return false;
    const currentToken = (req.headers.cookie || '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith('factory_update_status='))
      ?.slice('factory_update_status='.length);
    this.pruneMonitorGrants();
    const grant = issuePlatformUpdateMonitorGrant(
      join(this.folder, record.operationId),
      record.operationId,
      expiresAt,
      currentToken,
      req.session.id,
      this.now(),
    );
    if (grant && grant.expiresAt > this.now()) {
      res.cookie('factory_update_status', grant.token, {
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
        path: '/api/platform-updates',
        maxAge: Math.min(expiresAt, grant.expiresAt) - this.now(),
      });
      return true;
    }
    return false;
  }
  status() {
    const record = this.record(),
      taskState = this.taskState(record),
      saved = this.store.get('platformUpdateCheck', 'current'),
      check =
        saved?.candidate && !newerVersion(saved.candidate.version, this.version)
          ? {
              ...saved,
              candidate: null,
              status: 'no_release',
              message:
                'The previously checked release is already installed or older. Check GitHub for a newer release.',
            }
          : saved;
    const jobs = this.jobs();
    return {
      version: this.version,
      repository: platformRepository,
      credentialConfigured: !!this.token(),
      credentialSource: this.store.get('platformUpdateCredential', 'github')
        ? 'console'
        : this.token()
          ? 'environment'
          : 'none',
      supported: this.supported,
      checking: this.checking,
      check,
      jobs: this.options.jobHistory?.list(jobs) ?? jobs,
      operation: record
        ? {
            operationId: record.operationId,
            phase: record.phase,
            step: record.step,
            version: record.release.version,
            message: this.sanitize(
              record.phase === 'installing' && taskState === 'stopped'
                ? 'The update task stopped before reporting an outcome. Recover this operation before starting another update.'
                : record.message || '',
            ),
            updatedAt: record.updatedAt,
            backup: record.backup || null,
            failure: this.failure(record),
            recovering:
              record.phase === 'installing' &&
              (!!record.recoveryRequestedAt || record.step === 'recover'),
            taskState,
            recoveryAvailable:
              this.canRecover(record) && (record.phase === 'failed' || taskState === 'stopped'),
            ...(this.monitoringAvailable(record) ? { monitoringAvailable: true } : {}),
            ...(['completed', 'failed'].includes(record.phase) &&
            typeof record.recovery?.version === 'string' &&
            stableVersion.test(record.recovery.version)
              ? { outcomeVersion: record.recovery.version }
              : {}),
          }
        : null,
      blockers: updateBlockers(this.store, this.worker, this.storage, this.now),
    };
  }
  async check(actor) {
    if (this.checking || activeStates.includes(this.record()?.phase))
      fail('An update operation is already running.', 409);
    this.checking = true;
    try {
      const releases = await githubReleaseJson('/releases?per_page=30', {
        ...this.options,
        token: this.token(),
      });
      if (!Array.isArray(releases)) fail('GitHub returned invalid release information.', 502);
      const candidates = releases
        .map((r) => releaseCandidate(r, this.version))
        .filter(Boolean)
        .sort((a, b) => (newerVersion(a.version, b.version) ? -1 : 1));
      this.store.put('platformUpdateCheck', {
        id: 'current',
        candidate: candidates[0] || null,
        checkedAt: new Date(this.now()).toISOString(),
        status: candidates.length ? 'available' : 'no_release',
        message: candidates.length
          ? 'A verified release asset is available.'
          : 'No newer stable release with a FLYTIMP archive and SHA-256 digest is available.',
      });
      this.store.audit(actor, '', 'platform.update.checked', {
        available: candidates[0]?.version || null,
      });
      return this.status();
    } catch (error) {
      this.store.put('platformUpdateCheck', {
        id: 'current',
        candidate: null,
        checkedAt: new Date(this.now()).toISOString(),
        status: 'unavailable',
        message: this.sanitize(error.message),
      });
      this.store.audit(actor, '', 'platform.update.check.failed', {});
      return this.status();
    } finally {
      this.checking = false;
    }
  }
  async prepare(actor, key) {
    if (this.storage.locked) fail('Wait for storage maintenance to finish.', 409);
    if (!this.supported)
      fail('Prepare updates on an installed Windows platform with its release manifest.');
    if (this.consoleCertificate?.busy || activeStates.includes(this.record()?.phase))
      fail('An update operation is already running.', 409);
    if (existsSync(join(this.dataDir, 'update-in-progress.json')))
      fail('Recover the interrupted update before preparing another release.', 409);
    const check = this.store.get('platformUpdateCheck', 'current'),
      release = check?.candidate;
    if (
      !release ||
      !newerVersion(release.version, this.version) ||
      release.key !== key ||
      this.now() - Date.parse(check.checkedAt) > 3600000
    )
      fail('Check for updates again before preparing this release.', 409);
    const operationId = randomUUID(),
      directory = join(this.folder, operationId);
    mkdirSync(directory, { recursive: true });
    const now = new Date(this.now()).toISOString(),
      previous = this.record();
    if (previous) {
      const superseded = previous.phase === 'prepared';
      this.store.put('platformUpdateHistory', {
        ...previous,
        id: previous.operationId,
        phaseUpdatedAt: superseded ? now : previous.updatedAt,
        ...(superseded
          ? {
              phase: 'cancelled',
              finishedAt: now,
              message: 'Preparation replaced by a new update operation.',
            }
          : {}),
      });
    }
    const record = {
      id: 'current',
      operationId,
      phase: 'preparing',
      step: 'download',
      release,
      actor,
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      message: 'Downloading and verifying the release.',
    };
    const request = {
      ...record,
      root: this.root,
      dataDir: this.dataDir,
      version: this.version,
      directory,
    };
    writeUpdateState(join(directory, 'request.json'), request);
    writeUpdateState(join(directory, 'state.json'), record);
    this.store.put('platformUpdate', record);
    this.store.audit(actor, '', 'platform.update.preparing', {
      operationId,
      version: release.version,
      sha256: release.sha256,
    });
    try {
      await this.launch('prepare', join(directory, 'request.json'));
    } catch {
      writeUpdateState(join(directory, 'state.json'), {
        ...record,
        phase: 'failed',
        finishedAt: new Date(this.now()).toISOString(),
        updatedAt: new Date(this.now()).toISOString(),
        message: 'The update worker could not start.',
      });
      fail('The update worker could not start.');
    }
    return this.status();
  }
  async install(actor, operationId, version) {
    if (!this.supported) fail('Install updates on the configured Windows platform.');
    await retryMonitorWrite(() => {
      const record = this.record({ fresh: true });
      if (
        !record ||
        record.operationId !== operationId ||
        record.release.version !== version ||
        record.phase !== 'prepared'
      )
        fail('Prepare and review this exact release before installing.', 409);
      assertPlatformUpgrade(this.root, version);
      const blockers = updateBlockers(this.store, this.worker, this.storage, this.now);
      if (blockers.length) fail(blockers.join(' '), 409);
      this.pruneMonitorGrants();
      // Set the barrier in the same turn as the final grant and work checks.
      writeUpdateState(join(this.folder, operationId, 'state.json'), {
        ...record,
        phase: 'installing',
        step: 'verify',
        installStartedAt: new Date(this.now()).toISOString(),
        message: 'Waiting for the independent update task to start.',
        updatedAt: new Date(this.now()).toISOString(),
      });
    });
    this.store.audit(actor, '', 'platform.update.installing', { operationId, version });
    try {
      await this.launch('install', join(this.folder, operationId, 'request.json'));
    } catch (error) {
      const message =
        platformScriptFailure(error) ||
        'Update task launch was not confirmed. Refresh and use Recover operation if the independent task has stopped.';
      const current = this.record({ fresh: true });
      if (current?.operationId === operationId && current.phase === 'installing')
        writeUpdateState(join(this.folder, operationId, 'state.json'), {
          ...current,
          phase: 'installing',
          message,
          updatedAt: new Date(this.now()).toISOString(),
        });
      fail(message + ' Installation remains blocked to prevent overlapping work.');
    }
    return this.status();
  }
  async launch(mode, request) {
    if (this.options.launch) return this.options.launch(mode, request);
    if (['install', 'recover'].includes(mode)) {
      const preserved = join(dirname(request), 'runner', 'powershell', 'Start-PlatformUpdate.ps1'),
        launcher =
          mode === 'recover' && existsSync(preserved)
            ? preserved
            : join(this.root, 'powershell', 'Start-PlatformUpdate.ps1');
      return runPlatformPowerShell(
        launcher,
        ['-Root', this.root, '-RequestFile', request, '-Mode', mode],
        { timeout: 30000 },
      );
    }
    await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [join(this.root, 'tools', 'platform-update-worker.mjs'), mode, request],
        { detached: true, windowsHide: true, stdio: 'ignore' },
      );
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
  }
}
export function registerPlatformUpdates(app, service) {
  app.get('/api/platform-updates', adminOnly, async (req, res) => {
    await service.reconcile();
    const data = service.status(),
      authorized = await service.authorizeMonitor(req, res, data.operation?.operationId);
    if (data.operation?.monitoringAvailable && !authorized)
      data.operation.monitoringAvailable = false;
    res.json(data);
  });
  app.put('/api/platform-updates/credential', adminOnly, (req, res) =>
    res.json(service.saveCredential(req.user.id, req.body)),
  );
  app.post('/api/platform-updates/check', adminOnly, async (req, res) =>
    res.json(await service.check(req.user.id)),
  );
  app.post('/api/platform-updates/prepare', adminOnly, async (req, res) =>
    res.status(202).json(await service.prepare(req.user.id, req.body.key)),
  );
  app.post('/api/platform-updates/recover', adminOnly, async (req, res) =>
    res.status(202).json(await service.recover(req.user.id, req.body)),
  );
  app.post('/api/platform-updates/jobs/dismiss', adminOnly, (req, res) =>
    res.json(service.dismissJobs(req.user.id, req.body)),
  );
  app.post('/api/platform-updates/jobs/:id/restore', adminOnly, (req, res) =>
    res.json(service.restoreJob(req.user.id, req.params.id)),
  );
  app.post('/api/platform-updates/install', adminOnly, async (req, res) =>
    res
      .status(202)
      .json(await service.install(req.user.id, req.body.operationId, req.body.version)),
  );
}
