import { isAssignmentSweep } from './assignment-sweep-selection.js';
import { comparableAssignments } from './assignment-comparison.js';
import { assertBoundContext, liveContext } from './installation-context.js';
import { retentionReasonSentence, retentionStatus } from './retention-status.js';
import { AutomaticRetention, retentionJobAppIds } from './automatic-retention.js';
import { CustomerIntuneRetention } from './customer-intune-retention.js';
import { cleanupJobContext } from './cleanup-history.js';
import { lifecycleLocalRevision } from './removal.js';
import {
  intunePolicyContext,
  intunePolicyKey,
  nextIntunePolicyRevision,
} from './intune-retention-policy.js';
import { z } from 'zod';
import { hash, fileHash } from './reuse.js';
import { promises as fs, existsSync } from 'node:fs';
import { protectionIndex } from './protection-index.js';
import { join, relative, resolve } from 'node:path';
import { uuid } from './domain.js';
import { assertReviewedSubscriptionChange } from './deployment-flow-policy.js';

const base = '/deviceAppManagement/mobileApps',
  beta = 'https://graph.microsoft.com/beta',
  day = 86400000;
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const finished = (r) => ['completed', 'cancelled', 'deleted'].includes(r.status);
const isAutomaticCleanup = (job) => job.kind === 'cleanup' && job.automatic;
const isActiveAutomaticCleanup = (job) =>
  isAutomaticCleanup(job) && ['approved', 'running'].includes(job.status);
const protectsApplication = (job, appId, recipeId) =>
  (recipeId && job.recipeId === recipeId) ||
  (appId && (job.appId === appId || job.entries?.some((entry) => entry.appId === appId)));
const body = (a) => ({
  '@odata.type': a['@odata.type'] || '#microsoft.graph.mobileAppAssignment',
  intent: a.intent,
  target: a.target,
  settings: a.settings || null,
});
const canonical = (rows) => rows.map(body).sort((a, b) => hash(a).localeCompare(hash(b)));
const digest = (rows) => hash(canonical(rows));
const comparisonDigest = (rows) => hash(comparableAssignments(canonical(rows), hash));
const matchesAssignments = (rows, legacyDigest, expectedRows) =>
  digest(rows) === legacyDigest ||
  (Array.isArray(expectedRows) && comparisonDigest(rows) === comparisonDigest(expectedRows));
const appBinding = (app) =>
  hash({
    id: app.id,
    type: app['@odata.type'],
    version: app.displayVersion || '',
    content: app.committedContentVersion || '',
    install: app.installCommandLine || '',
    uninstall: app.uninstallCommandLine || '',
    rules: app.rules || [],
    requirements: app.requirementRules || [],
    msi: app.msiInformation || null,
  });
export const profileRetentionSchema = z
  .object({
    enabled: z.boolean().default(false),
    keepVersions: z.number().int().min(1).max(50).default(3),
    minAgeDays: z.number().int().min(0).max(3650).default(30),
    localArtifacts: z.boolean().default(true),
    intuneApps: z.boolean().default(false),
    protectedVersions: z.array(z.string().trim().min(1).max(150)).max(100).default([]),
  })
  .strict();
/**
 * @param {import('./store.js').Store} store
 * @param {string} tenantId
 * @param {{ignoreJobId?: string, buildId?: string, appId?: string, recipeId?: string, version?: string}} [refs]
 * @param {ReturnType<typeof protectionIndex>} [index]
 */
export function protectionReasons(
  store,
  tenantId,
  { ignoreJobId, ...refs } = {},
  index = protectionIndex(store, ignoreJobId),
) {
  return index.reasons(tenantId, refs);
}

export class RetentionRecovery {
  constructor(store, graph, worker, storage, removal, options = {}) {
    this.store = store;
    this.graph = graph;
    this.worker = worker;
    this.storage = storage;
    this.removal = removal;
    this.options = options;
    const clock = storage.now || store.now;
    this.now = () => this.options.now?.() ?? clock();
    storage.now = this.now;
    removal.now = this.now;
    this.running = false;
    this.ignoredJobId = null;
    this.automatic = new AutomaticRetention(this);
    this.intuneAutomatic = new AutomaticRetention(this, { intuneOnly: true });
    this.customerIntune = new CustomerIntuneRetention(this);
    storage.retentionRecovery = this;
    removal.retentionRecovery = this;
  }
  find(kind, id, tenant) {
    const v = this.store.get(kind, id, tenant.id);
    if (!v) fail('Record not found in this customer', 404);
    return v;
  }
  recipe(tenant, id) {
    return this.find('recipe', id, tenant);
  }
  assertDirectory(tenant) {
    if ((this.store.get('tenant', tenant.id)?.directoryId || '') !== (tenant.directoryId || ''))
      fail('Customer directory changed; reload before continuing');
  }
  pendingRecoveryWork(tenant, recipeId) {
    return this.store
      .all('job', tenant.id)
      .filter(
        (j) =>
          !isAssignmentSweep(j) &&
          j.payload?.recipeId === recipeId &&
          ['publish', 'assign', 'retire', 'handover'].includes(j.kind) &&
          ['queued', 'running'].includes(j.status),
      );
  }
  recoverySubscriptionsToPause(tenantId, recipeId) {
    const subscriptions = this.store
      .all('subscription', tenantId)
      .filter((sub) => sub.recipeId === recipeId && sub.autoPublish && !sub.paused);
    for (const sub of subscriptions)
      assertReviewedSubscriptionChange(this.store, sub, { ...sub, paused: true });
    return subscriptions;
  }
  async artifactBinding(build) {
    const dir = this.storage.directory(build.packagePath);
    await this.storage.inspect(dir);
    const files = [];
    const walk = async (path) => {
      for (const name of (await fs.readdir(path)).sort()) {
        const file = join(path, name),
          stat = await fs.lstat(file);
        if (stat.isSymbolicLink()) fail('Artifact tree changed during inspection');
        if (stat.isDirectory()) await walk(file);
        else if (stat.isFile()) files.push([relative(dir, file), await fileHash(file)]);
        else fail('Unsupported artifact file type');
      }
    };
    if (existsSync(dir)) await walk(dir);
    await this.storage.inspect(dir);
    return hash({
      id: build.id,
      recipeId: build.recipeId,
      version: build.release?.version,
      packagePath: resolve(build.packagePath),
      buildKey: build.buildKey,
      packageSha256: build.packageSha256,
      files,
    });
  }
  // One retention setting applies everywhere: the storage default covers every application until one
  // overrides it, so the console can always say how many versions are kept and where that came from.
  defaults() {
    const g = this.storage.policy();
    return {
      ...profileRetentionSchema.parse({
        enabled: !!g.enabled,
        keepVersions: Math.min(g.keepVersions, 50),
        minAgeDays: Math.min(g.maxAgeDays, 3650),
        localArtifacts: true,
        intuneApps: !!g.intuneApps,
      }),
      updatedAt: g.updatedAt || null,
    };
  }
  policy(tenant, recipeId) {
    this.recipe(tenant, recipeId);
    const row = this.store.get('profileRetention', `${tenant.id}:${recipeId}`, tenant.id);
    if (row) return { ...row, source: 'application' };
    const { updatedAt, ...defaults } = this.defaults();
    return {
      id: `${tenant.id}:${recipeId}`,
      tenantId: tenant.id,
      recipeId,
      ...defaults,
      revision: 0,
      source: 'default',
      defaultUpdatedAt: updatedAt,
    };
  }
  intunePolicy(tenant, recipeId) {
    this.recipe(tenant, recipeId);
    return intunePolicyContext(this.store, tenant, recipeId).policy;
  }
  separateIntuneControls(tenant, recipeId) {
    const row = this.store.get('intuneRetention', tenant.id + ':' + recipeId, tenant.id),
      context = intunePolicyContext(this.store, tenant, recipeId);
    return (
      row?.directoryId === (tenant.directoryId || '') ||
      (context.policy.source === 'customer' && context.customer.revision > 0)
    );
  }
  saveIntunePolicy(tenant, recipeId, input, actor) {
    const data = z
      .object({
        enabled: z.boolean(),
        keepVersions: z.number().int().min(1).max(50),
        minAgeDays: z.number().int().min(0).max(3650),
        revision: z.number().int().nonnegative(),
        policyKey: z.string().optional(),
      })
      .strict()
      .parse(input);
    this.assertDirectory(tenant);
    this.assertAvailable(tenant.id, null, recipeId);
    if (!tenant.directoryId) fail('Connect this customer before configuring Intune retention.');
    const old = this.intunePolicy(tenant, recipeId);
    if (
      old.revision !== data.revision ||
      (data.policyKey && data.policyKey !== intunePolicyKey(old))
    )
      fail('Intune retention changed. Reload and review it again.');
    const { policyKey, ...fields } = data;
    const value = this.store.put('intuneRetention', {
      id: old.id,
      tenantId: tenant.id,
      recipeId,
      directoryId: tenant.directoryId,
      ...fields,
      revision: nextIntunePolicyRevision(this.store, tenant, recipeId, old),
    });
    this.customerIntune.sync(tenant);
    this.store.audit(actor, tenant.id, 'intune.retention.saved', { recipeId, ...data });
    return value;
  }
  savePolicy(tenant, recipeId, input, actor) {
    const old = this.policy(tenant, recipeId);
    if (input.revision !== old.revision) fail('Retention policy changed. Reload it.'); // A policy the console handed out can be sent straight back: drop the fields that describe it.
    const {
      revision,
      source,
      defaultUpdatedAt,
      id,
      tenantId,
      recipeId: _recipeId,
      name,
      profileName,
      automation,
      localAutomation,
      ...data
    } = input;
    const p = this.store.put('profileRetention', {
      ...profileRetentionSchema.parse(data),
      id: old.id,
      tenantId: tenant.id,
      recipeId,
      revision: revision + 1,
    });
    this.customerIntune.sync(tenant);
    this.store.audit(actor, tenant.id, 'retention.policy.saved', p);
    return p;
  }
  reasons(tenantId, refs, index) {
    return protectionReasons(
      this.store,
      tenantId,
      { ...refs, ignoreJobId: this.ignoredJobId },
      index,
    );
  }
  assertAvailable(tenantId, appId, recipeId, { queueDeployment = false } = {}) {
    const plan = this.store
      .all('lifecycleJob', tenantId)
      .find(
        (j) =>
          !finished(j) &&
          !(queueDeployment && isActiveAutomaticCleanup(j)) &&
          protectsApplication(j, appId, recipeId),
      );
    if (!plan) return;
    const kind = isAutomaticCleanup(plan) ? 'automatic cleanup' : plan.kind,
      status =
        plan.status === 'awaiting-endpoint-evidence' ? 'awaiting endpoint evidence' : plan.status,
      reason =
        plan.error &&
        (plan.directoryId || '') === (this.store.get('tenant', tenantId)?.directoryId || '')
          ? ` ${retentionReasonSentence(plan.error)}`
          : '';
    throw Object.assign(
      Error(`The ${kind} plan is ${status}.${reason} Open Retention & recovery to review it.`),
      {
        status: 409,
        code: 'RETENTION_PLAN_PROTECTED',
        details: { planId: plan.id, automatic: !!isAutomaticCleanup(plan), status: plan.status },
      },
    );
  }
  activeAutomaticCleanup(tenantId, appId, recipeId) {
    return this.store
      .all('lifecycleJob', tenantId)
      .some((plan) => isActiveAutomaticCleanup(plan) && protectsApplication(plan, appId, recipeId));
  }
  deferQueuedWork() {
    const plans = this.store.all('lifecycleJob').filter(isActiveAutomaticCleanup);
    return (job) => {
      if (!job.payload?.guidedId && !['publish', 'assign', 'handover', 'retire'].includes(job.kind))
        return false;
      const matching = plans.filter((plan) => plan.tenantId === job.tenantId);
      if (!matching.length) return false;
      const { recipeId } = job.payload || {};
      if (matching.some((plan) => protectsApplication(plan, null, recipeId))) return true;
      return retentionJobAppIds(this.store, job).some((appId) =>
        matching.some((plan) => protectsApplication(plan, appId, null)),
      );
    };
  }
  localReasons(build, index = protectionIndex(this.store, this.ignoredJobId)) {
    const reasons = index.reasons(build.tenantId, {
      buildId: build.id,
      recipeId: build.recipeId,
      version: build.release?.version,
    });
    const own = index.policies.get(`${build.tenantId}:${build.recipeId}`);
    if (!this.ignoredJobId && own)
      reasons.push(
        own.enabled
          ? 'Use this profile’s reviewed retention cleanup'
          : 'Local cleanup disabled by this application’s policy',
      );
    return reasons;
  }
  async followServerPreview(tenant, recipeId) {
    const policy = this.policy(tenant, recipeId);
    this.assertDirectory(tenant);
    this.assertAvailable(tenant.id, null, recipeId);
    if (policy.source === 'default') fail('This application already follows the server policy.');
    const id = tenant.id + ':' + recipeId,
      store = this.store;
    const shadowStore = {
      revisions: (kinds) => store.revisions(kinds),
      overviews: (kind, t) => store.overviews(kind, t),
      all: (kind, t) =>
        store.all(kind, t).filter((r) => kind !== 'profileRetention' || r.id !== id),
      get: (kind, key, t) =>
        kind === 'profileRetention' && key === id ? null : store.get(kind, key, t),
    };
    const shadowStorage = Object.assign(
      Object.create(Object.getPrototypeOf(this.storage)),
      this.storage,
      { store: shadowStore },
    );
    new RetentionRecovery(shadowStore, this.graph, this.worker, shadowStorage, {}, this.options);
    const plan = await shadowStorage.plan(),
      buildIds = new Set(
        store
          .all('build', tenant.id)
          .filter((b) => b.recipeId === recipeId)
          .map((b) => b.id),
      );
    const entries = plan.entries.filter((e) => e.buildIds?.some((id) => buildIds.has(id)));
    return {
      policy: plan.policy,
      entries,
      stateRevision: plan.stateRevision,
      directoryId: tenant.directoryId || '',
      revision: hash({
        own: policy,
        default: plan.policy,
        directoryId: tenant.directoryId || '',
        entries: entries.map(({ ageDays, ...entry }) => entry),
      }),
    };
  }
  async followServer(tenant, recipeId, input, actor) {
    const data = z
        .object({ revision: z.string(), confirm: z.literal(true) })
        .strict()
        .parse(input),
      plan = await this.followServerPreview(tenant, recipeId);
    if (plan.revision !== data.revision || plan.stateRevision !== this.storage.stateRevision())
      fail('Retention state changed. Review the server policy again.');
    this.storage.idle();
    this.automatic.disable(tenant, recipeId, actor);
    this.store.remove('profileRetention', tenant.id + ':' + recipeId);
    this.store.audit(actor, tenant.id, 'retention.policy.inherited', {
      recipeId,
      policy: plan.policy,
    });
    return this.policy(tenant, recipeId);
  }
  state(tenant) {
    const same = (r) => (r.directoryId || '') === (tenant.directoryId || '');
    return {
      directoryId: tenant.directoryId || '',
      defaults: this.defaults(),
      policies: this.store.all('recipe', tenant.id).map((r) => ({
        ...this.policy(tenant, r.id),
        name: r.name,
        profileName: r.profileName,
        automation: this.automatic.status(tenant, r.id),
        localAutomation: retentionStatus(this.store, tenant, r),
      })),
      snapshots: this.store.all('recoverySnapshot', tenant.id).filter(same),
      capabilities: this.store.all('recoveryCapability', tenant.id).filter(same),
      jobs: this.store
        .all('lifecycleJob', tenant.id)
        .map((j) =>
          same(j)
            ? j
            : {
                id: j.id,
                kind: j.kind,
                status: 'different-directory',
                createdAt: j.createdAt,
                historical: true,
              },
        )
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
      limitations: [
        'Repair and downgrade require an application-specific tested procedure and explicit endpoint evidence. Default greater-or-equal detection cannot verify a downgrade.',
        'Intune retention requires read access to beta Enrollment Status Page configuration. Unknown references block deletion.',
      ],
    };
  }
  async liveReferences(
    tenant,
    appId,
    snapshot,
    reads = this.previewReads(tenant),
    { scanIncoming = true } = {},
  ) {
    uuid.parse(appId);
    const reasons = [];
    let app,
      assignments = [],
      relations = [],
      incoming = [],
      esp = [];
    try {
      app = snapshot?.app || (await reads.request(`${beta}${base}/${appId}`));
    } catch (e) {
      if (e.status !== 404) return { reasons: ['App state unknown: ' + e.message] };
      return { missing: true, reasons: [], revision: hash({ missing: true, appId }) };
    }
    try {
      [assignments, relations] = snapshot
        ? [snapshot.assignments, snapshot.relationships]
        : await Promise.all([
            reads.list(`${base}/${appId}/assignments`),
            reads.list(`${beta}${base}/${appId}/relationships`),
          ]);
      // Manual deletion uses the target's relationship collection, which includes parent references.
      // Retention keeps its conservative tenant-wide cross-check before unattended removal.
      if (scanIncoming) {
        const apps = await reads.list(`${beta}${base}?$select=id`);
        if (apps.length > 2000) fail('Reference scan exceeds 2000 applications');
        // Check every incoming reference with bounded concurrency. Stable result order
        // keeps review revisions independent of network completion order.
        const candidates = apps.filter((a) => a.id !== appId),
          matches = new Array(candidates.length);
        let cursor = 0,
          scanError;
        for (const a of candidates) uuid.parse(a.id);
        await Promise.all(
          Array.from({ length: Math.min(4, candidates.length) }, async () => {
            while (!scanError && cursor < candidates.length) {
              const index = cursor++,
                a = candidates[index];
              try {
                const rows = await reads.list(`${beta}${base}/${a.id}/relationships`);
                matches[index] = rows
                  .filter((r) => r.targetId === appId || r.sourceId === appId)
                  .map((relationship) => ({ appId: a.id, relationship }));
              } catch (error) {
                scanError = error;
              }
            }
          }),
        );
        incoming = matches.flat().filter(Boolean);
        if (scanError) throw scanError;
      }
      let configs;
      try {
        configs = await reads.list(`${beta}/deviceManagement/deviceEnrollmentConfigurations`);
      } catch (error) {
        if (error.status === 403)
          throw Error(
            'Enrollment Status Page references cannot be checked. Grant Microsoft Graph application permission DeviceManagementServiceConfig.Read.All and administrator consent to this customer’s app registration, then reload the preview.',
          );
        throw error;
      }
      for (const c of configs.filter(
        (c) =>
          c['@odata.type'] === '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
      )) {
        if (!Array.isArray(c.selectedMobileAppIds))
          fail('Enrollment Status Page app references unavailable');
        if (c.selectedMobileAppIds.includes(appId)) esp.push(c.id);
      }
    } catch (e) {
      reasons.push('Live reference state unknown: ' + e.message);
    }
    if (assignments.length) reasons.push('Existing Intune assignments');
    if (relations.length || incoming.length)
      reasons.push('Dependency or supersedence relationship');
    if (esp.length) reasons.push('Enrollment Status Page reference');
    return {
      appId,
      missing: false,
      appBinding: appBinding(app),
      assignments,
      relations,
      incoming,
      esp,
      reasons,
      revision: hash({
        appId,
        appBinding: appBinding(app),
        modified: app.lastModifiedDateTime,
        assignments,
        relations,
        incoming,
        esp,
        reasons,
      }),
    };
  }
  // One review shares reads, including failures. A scheduled batch shares successful
  // reads underneath each app's review cache; rejected reads never poison the next app.
  // Approval and execution always create fresh contexts.
  /**
   * @param tenant
   * @param {{shared?: ReturnType<RetentionRecovery['previewReads']>, cacheFailures?: boolean}} [options]
   */
  previewReads(tenant, { shared, cacheFailures = true } = {}) {
    const cache = new Map();
    const read = (method, path) => {
      const key = method + ':' + path;
      if (!cache.has(key)) {
        let pending = Promise.resolve().then(() =>
          shared ? shared[method](path) : this.graph[method](tenant, path),
        );
        if (!cacheFailures)
          pending = pending.catch((error) => {
            cache.delete(key);
            throw error;
          });
        cache.set(key, pending);
      }
      return cache.get(key);
    };
    return { request: (path) => read('request', path), list: (path) => read('list', path) };
  }
  /**
   * @param tenant
   * @param recipeId
   * @param {{intuneOnly?: boolean, policyOverride?: ReturnType<RetentionRecovery['policy']>}} [options]
   */
  previewContext(tenant, recipeId, { intuneOnly = false, policyOverride } = {}) {
    const policy =
        policyOverride ||
        (intuneOnly ? this.intunePolicy(tenant, recipeId) : this.policy(tenant, recipeId)),
      builds = intuneOnly
        ? []
        : this.store.all('build', tenant.id).filter((b) => b.recipeId === recipeId),
      pubs = this.store
        .all('publication', tenant.id)
        .filter((p) => p.recipeId === recipeId && !p.deletedAt),
      rows = [
        ...builds.map((b) => ({ date: b.createdAt, version: b.release?.version })),
        ...pubs.map((p) => ({ date: p.createdAt, version: p.version })),
      ].sort((a, b) => String(b.date).localeCompare(String(a.date))),
      versions = [...new Set(rows.map((r) => r.version).filter(Boolean))],
      keep = new Set(versions.slice(0, policy.keepVersions));
    const retained = (records) =>
      new Set(
        [...records]
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .map((r) => r.release?.version || r.version)
          .filter((v, i, a) => v && a.indexOf(v) === i)
          .slice(0, policy.keepVersions),
      );
    const keepBuilds = retained(builds.filter((b) => !b.artifactsDeletedAt)),
      keepInstallApps = retained(pubs.filter((p) => !p.updatesOnly)),
      keepUpdateApps = retained(pubs.filter((p) => p.updatesOnly));
    const common = (version, date, retainedVersions = keep) => {
      const reasons = [];
      if (!policy.enabled) reasons.push('Manual retention: policy disabled');
      if (retainedVersions.has(version)) reasons.push('Recent version retained');
      if (
        !date ||
        !Number.isFinite(Date.parse(date)) ||
        (this.now() - Date.parse(date)) / day < policy.minAgeDays
      )
        reasons.push('Within minimum retention age');
      return reasons;
    };
    return {
      policy,
      builds,
      pubs,
      common,
      keepBuilds,
      keepInstallApps,
      keepUpdateApps,
      storage: this.storage.snapshot(),
      remote: new Map(),
    };
  }
  /**
   * @param tenant
   * @param recipeId
   * @param target
   * @param {{automatic?: boolean, intuneOnly?: boolean, fullScan?: boolean, policyOverride?: ReturnType<RetentionRecovery['policy']>, reads?: ReturnType<RetentionRecovery['previewReads']>, context?: ReturnType<RetentionRecovery['previewContext']>}} [options]
   */
  async validateEntry(
    tenant,
    recipeId,
    target,
    {
      automatic = false,
      intuneOnly = false,
      fullScan = false,
      policyOverride,
      reads = this.previewReads(tenant),
      context = this.previewContext(tenant, recipeId, { intuneOnly, policyOverride }),
    } = {},
  ) {
    const { policy, builds, pubs, common, keepBuilds, keepInstallApps, keepUpdateApps } = context,
      liveFor = async (appId) => {
        if (!context.remote.has(appId))
          context.remote.set(appId, await this.liveReferences(tenant, appId, undefined, reads));
        return context.remote.get(appId);
      };
    /** @type {import('../types/contracts.js').RetentionEntry} */
    let entry;
    if (target.kind === 'local') {
      const b = builds.find((b) => b.id === target.id && !b.artifactsDeletedAt);
      if (!b) return;
      const reasons = common(b.release?.version, b.createdAt, keepBuilds);
      if (!policy.localArtifacts) reasons.push('Local artifact retention disabled');
      let info;
      try {
        info = await this.storage.previewBuild(b, context.storage);
        reasons.push(
          ...info.reasons.filter((r) => r !== 'Use this profile’s reviewed retention cleanup'),
        );
      } catch (e) {
        reasons.push(e.message);
      }
      if (!automatic || fullScan || !reasons.length)
        for (const p of pubs.filter((p) => p.buildId === b.id))
          reasons.push(...(await liveFor(p.appId)).reasons);
      let artifactBinding;
      if (!reasons.length)
        try {
          artifactBinding = await this.artifactBinding(b);
        } catch (e) {
          reasons.push(e.message);
        }
      entry = {
        kind: 'local',
        id: b.id,
        buildId: b.id,
        version: b.release?.version || '',
        bytes: info?.reclaimBytes || 0,
        shared: !!info?.shared,
        artifactRevision: info?.revision,
        artifactBinding,
        reasons: [...new Set(reasons)],
        eligible: !reasons.length,
      };
    } else {
      const p = pubs.find((p) => p.appId === target.id);
      if (!p) return;
      let live = !automatic ? await liveFor(p.appId) : context.remote.get(p.appId) || {},
        extra = {};
      const reasons = [
        ...common(p.version, p.createdAt, p.updatesOnly ? keepUpdateApps : keepInstallApps),
        ...context.storage.protection.reasons(tenant.id, {
          appId: p.appId,
          recipeId,
          buildId: p.buildId,
          version: p.version,
        }),
        ...(!automatic ? (await liveFor(p.appId)).reasons : []),
      ];
      if (!policy.intuneApps) reasons.push('Intune retention disabled');
      if (!intuneOnly && this.separateIntuneControls(tenant, recipeId))
        reasons.push('Managed by the separate Intune retention policy');
      if (
        this.store
          .all('publication', tenant.id)
          .some((q) => q.appId === p.appId && q.recipeId !== recipeId && !q.deletedAt) ||
        this.store
          .all('deploymentLink', tenant.id)
          .some((q) => q.appId === p.appId && q.recipeId !== recipeId && !q.deletedAt)
      )
        reasons.push('Shared by another deployment profile');
      if (!automatic || fullScan || !reasons.length) {
        if (automatic) {
          live = await liveFor(p.appId);
          reasons.push(...live.reasons);
        }
        try {
          extra = await this.removal.preview(tenant, p.appId, {
            reads,
            references: live,
            protection: context.storage.protection,
          });
        } catch (error) {
          if (!automatic || !live.reasons.some((reason) => reason.startsWith('App state unknown:')))
            throw error;
        }
        reasons.push(...(extra.reasons || []));
      }
      if (extra.automaticPublishing && !automatic)
        reasons.push('Automatic publishing enabled; disable it before remote cleanup');
      entry = {
        kind: 'intune',
        id: p.appId,
        appId: p.appId,
        buildId: p.buildId,
        version: p.version || '',
        updatesOnly: !!p.updatesOnly,
        missing: !!live.missing,
        liveRevision: live.revision,
        removalRevision: extra.revision,
        reasons: [...new Set(reasons)],
        eligible: !reasons.length,
      };
      Object.defineProperty(entry, 'removalPreview', { value: extra });
    }
    if (automatic) {
      const busy =
        this.automatic.hasProfileWork(tenant, recipeId) ||
        this.store.all('rollout', tenant.id).some((j) => j.recipeId === recipeId && !finished(j));
      if (busy) entry.reasons.push('Profile jobs or rollout rings are unfinished');
      const references =
        entry.kind === 'intune'
          ? [entry.appId]
          : pubs.filter((p) => p.buildId === entry.buildId).map((p) => p.appId);
      entry.replacements = [];
      if (fullScan || !entry.reasons.length)
        for (const appId of references)
          try {
            const proof = await this.automatic.replacement(tenant, recipeId, appId, reads);
            entry.replacements.push({ sourceAppId: appId, ...proof });
            if (entry.kind === 'intune') entry.replacement = proof;
          } catch (error) {
            entry.reasons.push(error.message);
          }
      entry.reasons = [...new Set(entry.reasons)];
      entry.eligible = !entry.reasons.length;
    }
    this.assertDirectory(tenant);
    return entry;
  }
  /**
   * @param tenant
   * @param recipeId
   * @param {{automatic?: boolean, intuneOnly?: boolean, fullScan?: boolean, policyOverride?: ReturnType<RetentionRecovery['policy']>, reads?: ReturnType<RetentionRecovery['previewReads']>}} [options]
   */
  async preview(
    tenant,
    recipeId,
    {
      automatic = false,
      intuneOnly = false,
      fullScan = false,
      policyOverride,
      reads = this.previewReads(tenant),
    } = {},
  ) {
    const context = this.previewContext(tenant, recipeId, { intuneOnly, policyOverride }),
      { policy, builds, pubs } = context,
      entries = /** @type {import('../types/contracts.js').RetentionEntry[]} */ ([]);
    if (!automatic || fullScan)
      for (const p of pubs)
        if (!context.remote.has(p.appId))
          context.remote.set(p.appId, await this.liveReferences(tenant, p.appId, undefined, reads));
    for (const target of [
      ...builds.filter((b) => !b.artifactsDeletedAt).map((b) => ({ kind: 'local', id: b.id })),
      ...new Set(pubs.map((p) => p.appId)),
    ].map((t) => (typeof t === 'string' ? { kind: 'intune', id: t } : t)))
      entries.push(
        await this.validateEntry(tenant, recipeId, target, {
          automatic,
          intuneOnly,
          fullScan,
          reads,
          context,
        }),
      );
    this.assertDirectory(tenant);
    return {
      recipeId,
      directoryId: tenant.directoryId || '',
      policy,
      entries,
      automatic,
      revision: hash({ directoryId: tenant.directoryId || '', policy, entries, automatic }),
    };
  }
  async approveCleanup(tenant, input, actor) {
    const data = z
      .object({ recipeId: z.string(), revision: z.string(), confirm: z.literal(true) })
      .strict()
      .parse(input);
    this.assertAvailable(tenant.id, null, data.recipeId);
    const plan = await this.preview(tenant, data.recipeId);
    if (plan.revision !== data.revision) fail('Cleanup state changed. Preview again.');
    const entries = plan.entries.filter((e) => e.eligible);
    for (const entry of plan.entries.filter((e) => !e.eligible))
      this.store.cleanupHistory?.record({
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        recipeId: data.recipeId,
        buildId: entry.buildId,
        appId: entry.appId,
        version: entry.version,
        kind: entry.kind === 'local' ? 'local-files' : 'intune-app',
        outcome: 'skipped',
        actor,
        automatic: false,
        sourceId: 'review:' + plan.revision,
        policy: plan.policy,
        rule: 'Reviewed retention policy; protected targets kept',
        reason: entry.reasons.join('; '),
      });
    if (!entries.length) fail('No eligible cleanup entries');
    this.assertAvailable(tenant.id, null, data.recipeId);
    this.assertDirectory(tenant);
    const job = this.store.put('lifecycleJob', {
      tenantId: tenant.id,
      directoryId: tenant.directoryId || '',
      kind: 'cleanup',
      recipeId: data.recipeId,
      status: 'approved',
      actor,
      createdAt: new Date(this.now()).toISOString(),
      policyRevision: plan.policy.revision,
      cleanupPolicy: plan.policy,
      entries: entries.map((e) => ({ ...e, status: 'pending' })),
    });
    this.store.audit(actor, tenant.id, 'retention.cleanup.approved', { jobId: job.id, plan });
    return job;
  }
  async snapshot(tenant, recipeId, appId, actor) {
    this.recipe(tenant, recipeId);
    uuid.parse(appId);
    if (
      !this.store
        .all('publication', tenant.id)
        .some((p) => p.recipeId === recipeId && p.appId === appId && !p.deletedAt)
    )
      fail('Select a live publication of this deployment profile');
    const app = await this.graph.request(tenant, `${base}/${appId}`),
      assignments = canonical(await this.graph.list(tenant, `${base}/${appId}/assignments`));
    this.assertDirectory(tenant);
    assertBoundContext(this.store, tenant.id, appId, app);
    const s = this.store.put('recoverySnapshot', {
      tenantId: tenant.id,
      directoryId: tenant.directoryId || '',
      recipeId,
      appId,
      installContext: liveContext(app),
      version: app.displayVersion || '',
      appBinding: appBinding(app),
      assignments,
      digest: digest(assignments),
      actor,
      createdAt: new Date(this.now()).toISOString(),
    });
    this.store.audit(actor, tenant.id, 'recovery.snapshot.created', { snapshotId: s.id, appId });
    return s;
  }
  capability(tenant, recipeId) {
    const c = this.store.get('recoveryCapability', `${tenant.id}:${recipeId}`, tenant.id);
    return c && (c.directoryId || '') === (tenant.directoryId || '')
      ? c
      : {
          enabled: false,
          mode: 'unsupported',
          reason: 'No tested application-specific recovery procedure has been configured.',
        };
  }
  saveCapability(tenant, recipeId, input, actor) {
    this.recipe(tenant, recipeId);
    const data = z
      .object({
        enabled: z.boolean(),
        mode: z.enum(['repair', 'downgrade']),
        buildId: z.string(),
        evidenceId: z.string(),
        procedure: z.string().trim().min(20).max(12000),
        dataEffects: z.string().trim().min(10).max(3000),
        uninstallReinstall: z.boolean(),
        exactVersionVerification: z.boolean(),
        expectedVersion: z.string().min(1).max(150),
      })
      .strict()
      .parse(input);
    const b = this.find('build', data.buildId, tenant),
      e = this.find('validationEvidence', data.evidenceId, tenant);
    if (b.recipeId !== recipeId || e.buildId !== b.id)
      fail('Recovery evidence belongs to another build or profile');
    if (data.enabled) {
      if (data.mode === 'downgrade')
        fail(
          'Downgrade validation is not yet supported by the lifecycle evidence matrix. Greater-or-equal detection is insufficient.',
        );
      const readiness = this.worker.readiness?.status(b);
      if (
        !readiness ||
        readiness.invalidation.length ||
        !readiness.evidence.some(
          (v) =>
            v.id === e.id &&
            !v.stale &&
            v.level === 'endpoint' &&
            v.result === 'passed' &&
            v.scenario === 'repair',
        )
      )
        fail('Repair requires current passing endpoint repair evidence for the exact package');
      if (!data.exactVersionVerification)
        fail('Recovery requires explicit exact-version verification');
      this.storage.requireAvailable(b);
    }
    const value = this.store.put('recoveryCapability', {
      ...data,
      id: `${tenant.id}:${recipeId}`,
      tenantId: tenant.id,
      directoryId: tenant.directoryId || '',
      recipeId,
      actor,
    });
    this.store.audit(actor, tenant.id, 'recovery.capability.saved', value);
    return value;
  }
  async recoveryPreview(tenant, input) {
    const data = z
      .object({
        recipeId: z.string(),
        mode: z.enum(['pause', 'restore', 'repair', 'downgrade']),
        snapshotId: z.string().optional(),
        pauseFutureRings: z.boolean().default(true),
      })
      .strict()
      .parse(input);
    this.recipe(tenant, data.recipeId);
    const reasons = [],
      rollouts = this.store
        .all('rollout', tenant.id)
        .filter((r) => r.recipeId === data.recipeId && ['active', 'paused'].includes(r.status));
    let snapshot,
      current = [],
      capability;
    if (this.pendingRecoveryWork(tenant, data.recipeId).length)
      reasons.push(
        'Queued or running publication/assignment jobs must finish or be explicitly resolved before recovery',
      );
    if (data.mode === 'restore') {
      snapshot = this.find('recoverySnapshot', data.snapshotId, tenant);
      if (
        snapshot.recipeId !== data.recipeId ||
        snapshot.directoryId !== (tenant.directoryId || '')
      )
        fail('Snapshot customer directory or profile changed');
      const app = await this.graph.request(tenant, `${base}/${snapshot.appId}`);
      assertBoundContext(this.store, tenant.id, snapshot.appId, app);
      if (!snapshot.appBinding || snapshot.appBinding !== appBinding(app))
        fail('Published application content changed since this snapshot');
      current = canonical(await this.graph.list(tenant, `${base}/${snapshot.appId}/assignments`));
    }
    if (data.mode === 'downgrade')
      reasons.push('Downgrade execution and validation are not supported in this release.');
    if (data.mode === 'repair') {
      capability = this.capability(tenant, data.recipeId);
      if (!capability.enabled || capability.mode !== data.mode)
        reasons.push(capability.reason || 'No supported tested procedure for this recovery mode');
      else {
        try {
          this.saveCapabilityCheck(tenant, capability);
        } catch (e) {
          reasons.push(e.message);
        }
      }
    }
    this.assertDirectory(tenant);
    return {
      ...data,
      directoryId: tenant.directoryId || '',
      snapshot,
      appId: snapshot?.appId,
      current,
      capability,
      rollouts: rollouts.map((r) => ({ id: r.id, status: r.status })),
      reasons,
      execution:
        data.mode === 'downgrade'
          ? 'Downgrade is unavailable. No recovery action can be approved.'
          : data.mode === 'repair'
            ? 'Operator executes the tested endpoint procedure; console pauses automation and awaits new endpoint evidence.'
            : data.mode === 'restore'
              ? 'Replace this app’s complete assignment configuration with the selected snapshot. This can remove assignments created after that snapshot.'
              : 'Pause future rings and automatic publishing.',
      revision: hash({
        directoryId: tenant.directoryId || '',
        data,
        snapshot,
        current,
        capability,
        rollouts,
      }),
    };
  }
  saveCapabilityCheck(tenant, c) {
    this.assertDirectory(tenant);
    if ((c.directoryId || '') !== (tenant.directoryId || ''))
      fail('Recovery procedure belongs to another directory');
    const b = this.find('build', c.buildId, tenant),
      s = this.worker.readiness?.status(b);
    this.storage.requireAvailable(b);
    if (
      !s ||
      s.invalidation.length ||
      !s.evidence.some(
        (e) =>
          e.id === c.evidenceId &&
          !e.stale &&
          e.result === 'passed' &&
          e.level === 'endpoint' &&
          e.scenario === 'repair',
      )
    )
      fail('Recovery evidence is stale or unavailable');
  }
  async approveRecovery(tenant, input, actor) {
    const { revision, confirm, ...request } = input;
    if (confirm !== true) fail('Confirm the recovery plan');
    this.assertAvailable(tenant.id, null, request.recipeId);
    const plan = await this.recoveryPreview(tenant, request);
    if (plan.revision !== revision) fail('Recovery state changed. Preview again.');
    if (plan.reasons.length) fail(plan.reasons.join('; '));
    this.assertAvailable(tenant.id, null, request.recipeId);
    this.assertDirectory(tenant);
    if (this.pendingRecoveryWork(tenant, request.recipeId).length)
      fail(
        'Queued or running publication/assignment jobs must be explicitly resolved before recovery',
      );
    this.recoverySubscriptionsToPause(tenant.id, request.recipeId);
    const job = this.store.put('lifecycleJob', {
      tenantId: tenant.id,
      directoryId: tenant.directoryId || '',
      recipeId: request.recipeId,
      appId: plan.appId,
      kind: 'recovery',
      mode: request.mode,
      status: 'approved',
      actor,
      createdAt: new Date(this.now()).toISOString(),
      plan,
      baselineDigest: digest(plan.current),
      targetDigest: plan.snapshot?.digest,
      step: 'pause',
    });
    this.store.audit(actor, tenant.id, 'recovery.approved', { jobId: job.id, plan });
    return job;
  }
  assertJob(tenant, id) {
    this.assertDirectory(tenant);
    const job = this.find('lifecycleJob', id, tenant);
    if (job.status !== 'running' || job.directoryId !== (tenant.directoryId || ''))
      fail('Lifecycle job is no longer running in this directory');
    if (job.automatic)
      (job.intuneOnly ? this.intuneAutomatic : this.automatic).assert(
        tenant,
        job.recipeId,
        job.automationGeneration,
      );
    return job;
  }
  async run(tenant, id, { operatorRequested = false } = {}) {
    let job = this.find('lifecycleJob', id, tenant);
    if (finished(job) || job.status === 'awaiting-endpoint-evidence') return job;
    const automatic = isAutomaticCleanup(job);
    // A duplicate request must not close the plan that already owns this run.
    if (automatic && this.ignoredJobId === id && !operatorRequested) return job;
    const locks = this.worker.deployment?.locks || new Set();
    let keys = [],
      started = false;
    try {
      this.assertDirectory(tenant);
      if (this.running || this.worker.busy || this.storage.locked)
        throw Object.assign(Error('Wait for active work before resuming lifecycle work'), {
          status: 409,
          code: 'RETENTION_WORK_BUSY',
        });
      if ((tenant.directoryId || '') !== job.directoryId)
        fail('Customer directory changed; cancel this plan and preview again');
      keys = [
        ...new Set(
          [job.appId, ...(job.entries || []).map((e) => e.appId)]
            .filter(Boolean)
            .map((a) => `${tenant.id}:${a}`),
        ),
      ];
      if (keys.some((k) => locks.has(k)))
        throw Object.assign(Error('An application is being updated'), {
          status: 409,
          code: 'LIFECYCLE_LOCKED',
        });
      keys.forEach((k) => locks.add(k, { type: 'retention', id: job.id }));
      this.running = true;
      this.ignoredJobId = job.id;
      started = true;
      job = this.store.put('lifecycleJob', { ...job, status: 'running', error: undefined });
      if (job.kind === 'cleanup') {
        if (
          (job.intuneOnly
            ? this.intunePolicy(tenant, job.recipeId)
            : this.policy(tenant, job.recipeId)
          ).revision !== job.policyRevision
        )
          fail('Retention policy changed; cancel this plan and preview again');
        for (let i = 0; i < job.entries.length; i++) {
          let e = job.entries[i];
          if (e.status === 'completed') continue;
          if (job.automatic)
            await (job.intuneOnly ? this.intuneAutomatic : this.automatic).checkEntry(
              tenant,
              job,
              e,
            );
          job.entries[i] = { ...e, status: 'running' };
          job = this.store.put('lifecycleJob', job);
          const target = {
            recipeId: job.recipeId,
            appId: e.kind === 'intune' ? e.appId || e.id : undefined,
            buildId: e.buildId || (e.kind === 'local' ? e.id : undefined),
          };
          const localRevision = lifecycleLocalRevision(this.store, tenant.id, target);
          const readPolicy = () =>
            job.intuneOnly
              ? this.intunePolicy(tenant, job.recipeId)
              : this.policy(tenant, job.recipeId);
          const { updatedAt, defaultUpdatedAt, ...policy } = readPolicy();
          const policyRevision = hash(policy);
          const assertState = () => {
            this.assertJob(tenant, job.id);
            const { updatedAt, defaultUpdatedAt, ...policy } = readPolicy();
            if (
              hash(policy) !== policyRevision ||
              lifecycleLocalRevision(this.store, tenant.id, target) !== localRevision
            )
              fail('Local retention state changed during validation. Review cleanup again.');
          };
          const candidate = await this.validateEntry(tenant, job.recipeId, e, {
            automatic: !!job.automatic,
            intuneOnly: !!job.intuneOnly,
          });
          assertState();
          if (!candidate) {
            if (
              (e.kind === 'local' && this.find('build', e.id, tenant).artifactsDeletedAt) ||
              (e.kind === 'intune' &&
                this.store.get('appRemoval', `${tenant.id}:${e.id}`)?.status === 'deleted')
            ) {
              job.entries[i] = { ...e, status: 'completed', reconciled: true };
              job = this.store.put('lifecycleJob', job);
              continue;
            }
            fail('Cleanup target is no longer available');
          }
          if (!candidate.eligible) fail(candidate.reasons.join('; '));
          if (candidate.version !== e.version)
            fail('Approved cleanup target version changed. Cancel and preview again.');
          if (e.kind === 'local' && candidate.shared !== e.shared)
            fail('Artifact sharing changed. Cancel and preview again.');
          if (
            e.kind === 'local' &&
            (!e.artifactBinding || candidate.artifactBinding !== e.artifactBinding)
          )
            fail('Approved artifact content or path changed. Cancel and preview again.');
          if (
            e.kind === 'intune' &&
            !candidate.missing &&
            (candidate.liveRevision !== e.liveRevision ||
              candidate.removalRevision !== e.removalRevision)
          )
            fail('Approved Intune app or reference state changed. Cancel and preview again.');
          if (e.kind === 'local') {
            if (
              (await this.artifactBinding(this.find('build', e.id, tenant))) !== e.artifactBinding
            )
              fail('Approved artifact content or path changed before deletion');
            this.assertDirectory(tenant);
            if (job.automatic)
              await (job.intuneOnly ? this.intuneAutomatic : this.automatic).checkEntry(
                tenant,
                job,
                e,
              );
            assertState();
            await this.storage.removeBuild(
              this.find('build', e.id, tenant),
              { revision: candidate.artifactRevision },
              job.actor,
              { beforeWrite: assertState, cleanup: cleanupJobContext(job) },
            );
          } else {
            assertState();
            await this.removal.remove(
              tenant,
              e.id,
              {
                revision: candidate.removalRevision,
                confirmAppId: e.id,
                removeAssignments: false,
                disableAutoPublish: false,
              },
              job.actor,
              {
                lifecycleJobId: job.id,
                retentionJobId: job.automatic ? job.id : undefined,
                beforeWrite: () => this.assertJob(tenant, job.id),
                validatedPreview: candidate.removalPreview,
                cleanup: cleanupJobContext(job),
              },
            );
          }
          job.entries[i] = {
            ...e,
            status: 'completed',
            completedAt: new Date(this.now()).toISOString(),
          };
          job = this.store.put('lifecycleJob', job);
        }
      } else {
        if (this.pendingRecoveryWork(tenant, job.recipeId).length)
          fail(
            'Queued or running publication/assignment jobs must be explicitly resolved before recovery',
          );
        if (job.step === 'pause') {
          const subscriptions = this.recoverySubscriptionsToPause(tenant.id, job.recipeId);
          if (job.plan.pauseFutureRings || job.mode === 'pause')
            for (const r of this.store
              .all('rollout', tenant.id)
              .filter((r) => r.recipeId === job.recipeId && r.status === 'active')) {
              this.store.put('rollout', {
                ...r,
                status: 'paused',
                pauseReason: 'Recovery ' + job.id,
              });
              this.store.audit(job.actor, tenant.id, 'rollout.pause', {
                rolloutId: r.id,
                recoveryJobId: job.id,
              });
            }
          for (const sub of subscriptions) this.store.put('subscription', { ...sub, paused: true });
          for (const t of this.store
            .all('versionTransition', tenant.id)
            .filter((t) => t.recipeId === job.recipeId && t.status === 'active'))
            this.store.put('versionTransition', {
              ...t,
              status: 'paused',
              pauseReason: 'Recovery ' + job.id,
            });
          job = this.store.put('lifecycleJob', { ...job, step: 'execute' });
        }
        if (job.mode === 'restore') {
          const target = { recipeId: job.recipeId, appId: job.appId };
          const localRevision = lifecycleLocalRevision(this.store, tenant.id, target);
          const liveApp = await this.graph.request(tenant, `${base}/${job.appId}`);
          assertBoundContext(this.store, tenant.id, job.appId, liveApp);
          if (appBinding(liveApp) !== job.plan.snapshot.appBinding)
            fail('Published application content changed since this recovery plan');
          const path = `${base}/${job.appId}/assignments`,
            current = await this.graph.list(tenant, path),
            currentDigest = digest(current);
          if (!matchesAssignments(current, job.targetDigest, job.plan.snapshot.assignments)) {
            if (
              currentDigest !== job.baselineDigest &&
              !matchesAssignments(current, job.baselineDigest, job.plan.current)
            )
              fail('Assignments changed outside this approved plan. Cancel and preview again.');
            this.assertDirectory(tenant);
            await this.graph.request(
              tenant,
              `${base}/${job.appId}/assign`,
              'POST',
              { mobileAppAssignments: job.plan.snapshot.assignments },
              {
                beforeWrite: async () => {
                  this.assertJob(tenant, job.id);
                  const live = await this.graph.request(tenant, `${base}/${job.appId}`);
                  assertBoundContext(this.store, tenant.id, job.appId, live);
                  if (appBinding(live) !== job.plan.snapshot.appBinding)
                    fail('Published application content changed before recovery');
                  const latest = await this.graph.list(tenant, path);
                  if (!matchesAssignments(latest, currentDigest, current))
                    fail('Assignments changed before recovery. Review a new plan.');
                  this.assertJob(tenant, job.id);
                  if (
                    this.storage.locked ||
                    lifecycleLocalRevision(this.store, tenant.id, target) !== localRevision
                  )
                    fail('Local deployment state changed before recovery. Review a new plan.');
                },
              },
            );
            assertBoundContext(
              this.store,
              tenant.id,
              job.appId,
              await this.graph.request(tenant, `${base}/${job.appId}`),
            );
            if (
              !matchesAssignments(
                await this.graph.list(tenant, path),
                job.targetDigest,
                job.plan.snapshot.assignments,
              )
            )
              fail('Assignment restore not yet confirmed; resume to reconcile.');
          }
        } else if (job.mode === 'repair') {
          this.saveCapabilityCheck(tenant, job.plan.capability);
          return this.store.put('lifecycleJob', {
            ...job,
            status: 'awaiting-endpoint-evidence',
            step: 'verify',
            startedAt: new Date(this.now()).toISOString(),
          });
        }
      }
      job = this.store.put('lifecycleJob', {
        ...job,
        status: 'completed',
        finishedAt: new Date(this.now()).toISOString(),
      });
      this.store.audit(job.actor, tenant.id, 'lifecycle.completed', {
        jobId: job.id,
        kind: job.kind,
      });
      return job;
    } catch (failure) {
      let e = failure;
      // A throttled write is not replayed by Graph. Check whether the plan was
      // revoked in flight before leaving a retryable lifecycle state.
      if (started && e.status === 429) {
        try {
          this.assertJob(tenant, id);
        } catch (guardError) {
          e = guardError;
        }
      }
      const operatorWait =
        operatorRequested &&
        !started &&
        ['RETENTION_WORK_BUSY', 'LIFECYCLE_LOCKED'].includes(e?.code);
      if (automatic && !operatorWait) this.closeAutomaticCleanup(job, e);
      else if (started && !finished(this.find('lifecycleJob', id, tenant))) {
        this.recordCleanupFailure(job, e);
        this.store.put('lifecycleJob', {
          ...this.find('lifecycleJob', id, tenant),
          status: 'paused',
          error: e.message,
        });
        this.store.audit(job.actor, tenant.id, 'lifecycle.paused', { jobId: id, error: e.message });
      }
      throw e;
    } finally {
      if (started) {
        this.running = false;
        this.ignoredJobId = null;
        keys.forEach((k) => locks.delete(k));
      }
    }
  }
  recordCleanupFailure(job, error) {
    if (job.kind !== 'cleanup' || error.cleanupHistoryRecorded) return;
    const entry = job.entries?.find((entry) => entry.status !== 'completed');
    if (entry)
      this.store.cleanupHistory?.record({
        ...cleanupJobContext(job),
        tenantId: job.tenantId,
        buildId: entry.buildId,
        appId: entry.appId,
        version: entry.version,
        kind: entry.kind === 'local' ? 'local-files' : 'intune-app',
        outcome: error.status === 409 ? 'skipped' : 'failed',
        reason: error.message,
      });
  }
  closeAutomaticCleanup(job, failure) {
    const error = {
      message: String(failure?.message || failure || 'Automatic cleanup could not continue.'),
      code: failure?.code,
      status: failure?.status,
      cleanupHistoryRecorded: failure?.cleanupHistoryRecorded,
    };
    this.store.transaction(() => {
      const current = this.store.get('lifecycleJob', job.id, job.tenantId);
      if (!current || finished(current)) return;
      this.recordCleanupFailure(current, error);
      this.store.put('lifecycleJob', {
        ...current,
        status: 'cancelled',
        cancelledAt: new Date(this.now()).toISOString(),
        closedBy: 'automatic',
        error: error.message,
      });
      (current.intuneOnly ? this.intuneAutomatic : this.automatic).rescheduleAfterClosure(
        current,
        error,
      );
      this.store.audit('scheduler', current.tenantId, 'lifecycle.cancelled', {
        jobId: current.id,
        closedBy: 'automatic',
        error: error.message,
      });
    });
  }
  completeRepair(tenant, id, input, actor) {
    const job = this.find('lifecycleJob', id, tenant);
    if (job.status !== 'awaiting-endpoint-evidence' || job.mode !== 'repair')
      fail('This job is not awaiting repair evidence');
    const data = z
        .object({
          evidenceId: z.string(),
          observedVersion: z.string(),
          endpoint: z.string().trim().min(3),
          confirm: z.literal(true),
        })
        .strict()
        .parse(input),
      c = job.plan.capability;
    this.saveCapabilityCheck(tenant, c);
    const e = this.find('validationEvidence', data.evidenceId, tenant),
      status = this.worker.readiness?.status(this.find('build', c.buildId, tenant));
    if (!status?.evidence.some((v) => v.id === e.id && !v.stale))
      fail('New repair evidence is stale or unavailable');
    if (
      e.buildId !== c.buildId ||
      e.scenario !== 'repair' ||
      e.level !== 'endpoint' ||
      e.result !== 'passed' ||
      Date.parse(e.testedAt) < Date.parse(job.startedAt) ||
      e.id === c.evidenceId
    )
      fail('Attach new passing endpoint repair evidence for this execution');
    if (data.observedVersion !== c.expectedVersion)
      fail('Observed version does not equal the recovery target');
    const result = this.store.put('lifecycleJob', {
      ...job,
      status: 'completed',
      finishedAt: new Date(this.now()).toISOString(),
      verification: { ...data, actor },
    });
    this.store.audit(actor, tenant.id, 'recovery.endpoint-confirmed', { jobId: id, ...data });
    return result;
  }
  cancel(tenant, id, actor) {
    if (this.running) fail('Wait for current lifecycle work');
    const job = this.find('lifecycleJob', id, tenant);
    if (finished(job)) return job;
    const value = this.store.put('lifecycleJob', {
      ...job,
      status: 'cancelled',
      cancelledAt: new Date(this.now()).toISOString(),
    });
    this.store.audit(actor, tenant.id, 'lifecycle.cancelled', {
      jobId: id,
      note: 'Completed remote changes and paused automation remain; cancellation does not roll them back.',
    });
    return value;
  }
  async schedule() {
    if (!this.nextHistoryPruneAt || this.now() >= this.nextHistoryPruneAt) {
      this.nextHistoryPruneAt = this.now() + 3600000;
      this.store.cleanupHistory?.prune();
    }
    if (this.running || this.worker.busy || this.storage.locked) return;
    const jobs = this.store.all('lifecycleJob');
    for (const job of jobs)
      if (job.status === 'paused' && isAutomaticCleanup(job))
        this.closeAutomaticCleanup(job, {
          message: job.error || 'The previous automatic cleanup was paused.',
          // The original failure already ran through the cleanup journal.
          cleanupHistoryRecorded: true,
        });
    for (const job of jobs.filter((j) => ['approved', 'running'].includes(j.status))) {
      const tenant = this.store.get('tenant', job.tenantId);
      if (!tenant || (tenant.directoryId || '') !== job.directoryId) {
        if (isAutomaticCleanup(job)) {
          this.closeAutomaticCleanup(job, {
            message: tenant ? 'Customer directory changed' : 'Customer no longer exists',
            status: 409,
          });
          continue;
        }
        const error = tenant
          ? 'Customer directory changed; cancel this plan and preview again'
          : 'Customer no longer exists; lifecycle work has been paused';
        this.store.put('lifecycleJob', { ...job, status: 'paused', error });
        this.store.audit('scheduler', job.tenantId, 'lifecycle.paused', { jobId: job.id, error });
        continue;
      }
      try {
        await this.run(tenant, job.id);
      } catch (error) {
        if (error?.code === 'LIFECYCLE_LOCKED') continue;
      }
      break;
    }
    if (!this.nextCustomerSyncAt || this.intuneAutomatic.now() >= this.nextCustomerSyncAt) {
      this.nextCustomerSyncAt = this.intuneAutomatic.now() + 60000;
      for (const tenant of this.store.all('tenant')) this.customerIntune.sync(tenant);
    }
    await this.automatic.tick();
    await this.intuneAutomatic.tick();
  }
}

export function registerRetentionRecovery(scoped, { retentionRecovery: r }) {
  scoped.use((q, _s, next) => {
    if (
      (q.path.startsWith('/intune-retention') ||
        q.path.startsWith('/retention-recovery') ||
        /^\/recipes\/[^/]+\/(retention|intune-retention|recovery-snapshots|recovery-capability)/.test(
          q.path,
        )) &&
      q.method !== 'GET' &&
      Object.hasOwn(q.body || {}, 'expectedDirectoryId')
    ) {
      if (q.body.expectedDirectoryId !== (q.tenant.directoryId || ''))
        fail('Customer directory changed. Reload this customer.');
      delete q.body.expectedDirectoryId;
    }
    next();
  });
  scoped.get('/intune-retention', (q, s) => s.json(r.customerIntune.state(q.tenant)));
  scoped.post('/intune-retention/preview', async (q, s) =>
    s.json(await r.customerIntune.preview(q.tenant, q.body)),
  );
  scoped.put('/intune-retention', async (q, s) =>
    s.json(await r.customerIntune.save(q.tenant, q.body, q.user.id)),
  );
  scoped.delete('/intune-retention/automation', (q, s) =>
    s.json(r.customerIntune.disable(q.tenant, q.user.id)),
  );
  scoped.get('/retention-recovery', (q, s) => s.json(r.state(q.tenant)));
  scoped.get('/recipes/:id/intune-retention', (q, s) => {
    const policy = r.intunePolicy(q.tenant, q.params.id);
    s.json({
      policy,
      policyKey: intunePolicyKey(policy),
      automation: r.intuneAutomatic.status(q.tenant, q.params.id),
      directoryId: q.tenant.directoryId,
    });
  });
  scoped.post('/recipes/:id/intune-retention/inherit/preview', async (q, s) =>
    s.json(await r.customerIntune.inheritPreview(q.tenant, q.params.id)),
  );
  scoped.delete('/recipes/:id/intune-retention', async (q, s) =>
    s.json(await r.customerIntune.inherit(q.tenant, q.params.id, q.body, q.user.id)),
  );
  scoped.put('/recipes/:id/intune-retention', (q, s) =>
    s.json(r.saveIntunePolicy(q.tenant, q.params.id, q.body, q.user.id)),
  );
  scoped.post('/recipes/:id/intune-retention/preview', async (q, s) =>
    s.json(
      await r.preview(q.tenant, q.params.id, {
        automatic: true,
        intuneOnly: true,
        fullScan: q.body.fullScan === true,
      }),
    ),
  );
  scoped.post('/recipes/:id/intune-retention/automation', async (q, s) =>
    s.json(await r.intuneAutomatic.enable(q.tenant, q.params.id, q.body, q.user.id)),
  );
  scoped.delete('/recipes/:id/intune-retention/automation', (q, s) =>
    s.json(r.intuneAutomatic.disable(q.tenant, q.params.id, q.user.id)),
  );
  scoped.put('/recipes/:id/retention', (q, s) =>
    s.json(r.savePolicy(q.tenant, q.params.id, q.body, q.user.id)),
  );
  scoped.post('/recipes/:id/retention/inherit/preview', async (q, s) =>
    s.json(await r.followServerPreview(q.tenant, q.params.id)),
  );
  scoped.delete('/recipes/:id/retention', async (q, s) =>
    s.json(await r.followServer(q.tenant, q.params.id, q.body, q.user.id)),
  );
  scoped.post('/recipes/:id/retention/preview', async (q, s) =>
    s.json(
      await r.preview(q.tenant, q.params.id, {
        automatic: q.body.automatic === true,
        fullScan: q.body.fullScan === true,
      }),
    ),
  );
  scoped.post('/recipes/:id/retention/automation', async (q, s) =>
    s.json(await r.automatic.enable(q.tenant, q.params.id, q.body, q.user.id)),
  );
  scoped.delete('/recipes/:id/retention/automation', (q, s) =>
    s.json(r.automatic.disable(q.tenant, q.params.id, q.user.id)),
  );
  scoped.post('/retention-recovery/cleanup', async (q, s) =>
    s.status(202).json(await r.approveCleanup(q.tenant, q.body, q.user.id)),
  );
  scoped.post('/retention-recovery/jobs/:id/resume', async (q, s) =>
    s.json(await r.run(q.tenant, q.params.id, { operatorRequested: true })),
  );
  scoped.post('/retention-recovery/jobs/:id/cancel', (q, s) =>
    s.json(r.cancel(q.tenant, q.params.id, q.user.id)),
  );
  scoped.post('/retention-recovery/jobs/:id/evidence', (q, s) =>
    s.json(r.completeRepair(q.tenant, q.params.id, q.body, q.user.id)),
  );
  scoped.post('/recipes/:id/recovery-snapshots', async (q, s) =>
    s
      .status(201)
      .json(await r.snapshot(q.tenant, q.params.id, uuid.parse(q.body.appId), q.user.id)),
  );
  scoped.put('/recipes/:id/recovery-capability', (q, s) =>
    s.json(r.saveCapability(q.tenant, q.params.id, q.body, q.user.id)),
  );
  scoped.post('/retention-recovery/preview', async (q, s) =>
    s.json(await r.recoveryPreview(q.tenant, q.body)),
  );
  scoped.post('/retention-recovery/recover', async (q, s) =>
    s.status(202).json(await r.approveRecovery(q.tenant, q.body, q.user.id)),
  );
}
