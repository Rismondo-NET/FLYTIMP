import { assignmentBody } from './domain.js';
import { randomUUID } from 'node:crypto';
import { hash } from './reuse.js';
import { describePolicy, uploadPurposes, deploymentLines } from './update-policy.js';
import {
  automaticContentRefreshAvailable,
  effectiveUpdateHealthSettings,
} from './update-health-settings.js';
import { defaultHealthPolicy, evaluateHealth, maintenanceDecision } from './health-gates.js';
import { rolloutReport } from './ring-failure-breaker.js';

const fail = (message) => {
  throw Object.assign(Error(message), { status: 409 });
};
const actor = 'content-refresh-scheduler';

// Shared read-only deployment scope; reviewed assignment sources are never replaced by a newer head.
export function contentPublicationScope(store, tenant, recipeId) {
  const publications = store.db
    .prepare(
      "SELECT body FROM records WHERE kind='publication' AND tenant=? AND json_extract(body,'$.recipeId')=? ORDER BY json_extract(body,'$.recipeId'), json_extract(body,'$.directoryId'), rowid",
    )
    .all(tenant.id, recipeId)
    .map((row) => store.decode('publication', row, tenant.id))
    .filter(
      (pub) =>
        !pub.deletedAt && pub.appId && (!pub.directoryId || pub.directoryId === tenant.directoryId),
    );
  const sub = store.get('subscription', tenant.id + ':' + recipeId, tenant.id);
  return {
    publications,
    heads: deploymentLines(publications).map((line) => line.publicationId),
    sources: sub?.inheritanceSources
      ? Object.values(sub.inheritanceSources)
      : [sub?.inheritFromPublicationId],
  };
}

/**
 * @param {import('./store.js').Store} store
 * @param {import('./content-refresh.js').ContentRefresh | undefined} model
 * @param {import('../types/contracts.js').Tenant} tenant
 * @param {import('../types/update-health.js').UpdateHealthIssue} issue
 */
export function detectionRefreshAssessment(store, model, tenant, issue) {
  if (issue.class !== 'detection' || !model) return null;
  const publication = store.get('publication', issue.publicationId, tenant.id);
  const version = publication ? publication.version : issue.version;
  const stale = model
    .rows(tenant, issue.recipeId)
    .filter(
      (row) =>
        row.recipeId === issue.recipeId &&
        row.state === 'behind' &&
        row.reasons.includes('detection'),
    );
  // The failing app's own assessment decides; another app of the version only when it has none.
  return (
    stale.find((row) => row.publicationId === issue.publicationId) ||
    stale.find((row) => version != null && row.version === version) ||
    null
  );
}

export class ContentRefreshPolicy {
  constructor(store, worker, model, refresh, { testOnlyAutomaticContentRefresh = false } = {}) {
    this.automaticEnabled = automaticContentRefreshAvailable || testOnlyAutomaticContentRefresh;
    this.store = store;
    this.worker = worker;
    this.model = model;
    this.refresh = refresh;
    this.now = model.now;
    this.cursor = 0;
    this.nextScan = 0;
    this.busy = false;
    store.db
      .exec(`CREATE INDEX IF NOT EXISTS content_plan_scope ON records(tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.recipeId')) WHERE kind='contentRefreshPlan';
      CREATE INDEX IF NOT EXISTS content_plan_operation ON records(tenant,json_extract(body,'$.operationId')) WHERE kind='contentRefreshPlan';
      CREATE INDEX IF NOT EXISTS content_plan_date ON records(tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.changedAt')) WHERE kind='contentRefreshPlan';
      CREATE INDEX IF NOT EXISTS content_rollout_publication ON records(tenant,json_extract(body,'$.publicationId')) WHERE kind='rollout';`);
  }
  mode(tenant) {
    const effective = effectiveUpdateHealthSettings(this.store, tenant);
    if (this.automaticEnabled) {
      // Explicit test-only access preserves coverage of the withheld implementation.
      const own = this.store.get('updateHealthPolicy', tenant.id, tenant.id);
      const saved =
        own?.directoryId === effective.directoryId && own.contentRefresh !== undefined
          ? own.contentRefresh
          : this.store.get('updateHealthDefaults', 'platform')?.contentRefresh;
      if (saved === 'automatic') return saved;
    }
    return effective.contentRefresh;
  }
  plans(tenant, context = undefined) {
    // Only a complete, same-customer synchronous view can supply these rows.
    const rows =
      context?.tenantId === tenant.id &&
      context.directoryId === tenant.directoryId &&
      Array.isArray(context.rows)
        ? context.rows
        : this.model.rows(tenant, undefined, context);
    const behind = rows.filter((row) => row.state === 'behind');
    return this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='contentRefreshPlan' AND tenant=? AND json_extract(body,'$.directoryId')=? ORDER BY json_extract(body,'$.changedAt') DESC LIMIT 100",
      )
      .all(tenant.id, tenant.directoryId || '')
      .map((row) => this.store.decode('contentRefreshPlan', row, tenant.id))
      .filter(
        (plan) =>
          !['review', 'blocked'].includes(plan.status) ||
          behind.some(
            (row) =>
              row.recipeId === plan.recipeId &&
              row.version === plan.version &&
              row.expectedBuildKey === plan.expectedBuildKey,
          ),
      );
  }
  publications(tenant, recipeId) {
    return contentPublicationScope(this.store, tenant, recipeId).publications;
  }
  scope(tenant, recipeId, row) {
    this.refresh.directory(tenant);
    const sub = this.store.get('subscription', tenant.id + ':' + recipeId, tenant.id);
    const { publications, heads, sources } = contentPublicationScope(this.store, tenant, recipeId);
    const policy = describePolicy(sub, { publications });
    if (policy.paused || !['current', 'rings', 'upload'].includes(policy.mode))
      fail('The application publishing policy does not authorize automatic content refresh.');
    const pub = this.store.get('publication', row.publicationId, tenant.id);
    if (!pub || pub.recipeId !== recipeId || !publications.some((p) => p.id === pub.id))
      fail('The publication is outside this customer or application.');
    if (!uploadPurposes(sub, publications).includes(!!pub.updatesOnly))
      fail('The publication kind is outside the application publishing policy.');
    if (policy.mode === 'current') {
      if (!sources.includes(pub.id))
        fail('The publication is not a source of the application publishing policy.');
    } else {
      if (!heads.includes(pub.id))
        fail(
          'Only the current deployment of each policy-authorized publication kind can refresh automatically.',
        );
      if (policy.mode === 'upload' && row.assignments !== undefined && row.assignments !== 0)
        fail('An upload-only publishing policy cannot automatically refresh assigned content.');
    }
    return { sub, policy, pub };
  }
  ringScope(sub, rollout, targets) {
    const anchor = new Date(0);
    const shape = (ring) => ({
      assignment: assignmentBody('scope', ring, false, anchor),
      groupIds: [...(ring.groupIds || [])].sort(),
      excludeGroupIds: [...(ring.excludeGroupIds || [])].sort(),
      requireApproval: !!ring.requireApproval,
      delayHours: ring.delayHours || 0,
    });
    if (hash((sub.rings || []).map(shape)) !== hash((rollout.rings || []).map(shape)))
      fail('The assigned rings differ from the application publishing policy.');
    const targetShape = (assignment) => {
      const target = assignment.target || {};
      return hash({
        type: target['@odata.type'],
        groupId: target.groupId || null,
        intent: assignment.intent,
        filter: target.deviceAndAppManagementAssignmentFilterId || null,
        filterType: target.deviceAndAppManagementAssignmentFilterType || 'none',
      });
    };
    const allowed = new Set();
    for (const ring of rollout.rings) {
      const ids = ring.target === 'allDevices' ? ['allDevices'] : ring.groupIds || [];
      for (const id of ids) allowed.add(targetShape(assignmentBody(id, ring, false, anchor)));
      for (const id of ring.excludeGroupIds || [])
        allowed.add(targetShape(assignmentBody(id, ring, true, anchor)));
    }
    const actual = new Set(
      (targets || []).map((assignment) => {
        const target = assignment.target || {};
        const type = target['@odata.type'] || '';
        const id =
          type === '#microsoft.graph.allDevicesAssignmentTarget' ? 'allDevices' : target.groupId;
        if (
          !id ||
          ![
            '#microsoft.graph.allDevicesAssignmentTarget',
            '#microsoft.graph.groupAssignmentTarget',
            '#microsoft.graph.exclusionGroupAssignmentTarget',
          ].includes(type)
        )
          fail('Assigned targets cannot be verified against the ring policy.');
        return targetShape(assignment);
      }),
    );
    if (hash([...actual].sort()) !== hash([...allowed].sort()))
      fail('Live assignments differ from the authorized rings.');
  }
  gates(tenant, recipeId, row, buildId) {
    const { sub, policy, pub } = this.scope(tenant, recipeId, row);
    const build = this.store.get('build', buildId, tenant.id);
    if (!build) fail('The reviewed build is unavailable.');
    this.worker.readiness?.assertPublish(build, { updatesOnly: pub.updatesOnly });
    const currentPolicy = this.worker.healthGates?.config(tenant) || defaultHealthPolicy();
    const policies = [currentPolicy];
    let rollout = null;
    if (policy.mode === 'rings') {
      const found = this.store.db
        .prepare(
          "SELECT body FROM records WHERE kind='rollout' AND tenant=? AND json_extract(body,'$.publicationId')=? ORDER BY json_extract(body,'$.createdAt') DESC LIMIT 1",
        )
        .get(tenant.id, pub.id);
      rollout = found && this.store.decode('rollout', found, tenant.id);
      if (
        !rollout ||
        rollout.status !== 'completed' ||
        rollout.healthDirectoryId !== tenant.directoryId ||
        !rollout.rings?.length ||
        rollout.rings.some(
          (ring) => ring.status !== 'assigned' || (ring.requireApproval && !ring.approvedAt),
        )
      )
        fail(
          'Every ring and its required approval must complete before automatic content refresh.',
        );
      this.ringScope(sub, rollout, row.assignmentTargets);
      if (rollout.healthPolicy) policies.push(rollout.healthPolicy);
    }
    for (const health of policies) {
      if (!health.enabled) continue;
      if (!maintenanceDecision(health, this.now()).allowed)
        fail('Automatic refresh is waiting for the maintenance window.');
      if (health.requireValidation) {
        const decision = this.worker.readiness?.decision(build);
        if (!decision?.enabled || !decision.allowed)
          fail('Automatic refresh requires current build validation.');
      }
      // Non-ring policies have no frozen ring population: never invent one or bypass the gate.
      if (!rollout)
        fail('Automatic refresh requires reviewed ring health evidence for this health policy.');
      const telemetry = this.store.get(
        'deploymentTelemetry',
        JSON.stringify([tenant.id, pub.appId]),
        tenant.id,
      );
      for (let index = 0; index < rollout.rings.length; index++) {
        const id = JSON.stringify(['rollout', rollout.id, index]);
        const population = this.store.get('healthPopulation', id, tenant.id);
        if (
          !population ||
          population.directoryId !== tenant.directoryId ||
          telemetry?.directoryId !== tenant.directoryId
        )
          fail('Automatic refresh is waiting for current ring health evidence.');
        const previous = this.store.get('healthDecision', id, tenant.id);
        if (
          evaluateHealth({
            policy: health,
            population,
            telemetry: rolloutReport(rollout, telemetry),
            assignedAt: rollout.rings[index].assignedAt,
            version: pub.version,
            now: this.now(),
            previous,
          }).status !== 'pass'
        )
          fail('Automatic refresh is waiting for passing ring health evidence.');
      }
    }
    return { rollout, policies };
  }
  assertAutomatic(tenant, recipeId, rows, buildId) {
    if (!this.automaticEnabled) fail('Automatic content refresh is not available in this release.');
    if (this.mode(tenant) !== 'automatic') fail('Automatic content refresh is no longer enabled.');
    if (!rows.length || rows.some((row) => !row.automaticSafe || row.error))
      fail('These content changes require operator approval.');
    for (const row of rows) this.gates(tenant, recipeId, row, buildId);
  }
  assertOperation(tenant, operation) {
    if (effectiveUpdateHealthSettings(this.store, tenant).contentRefresh === 'off')
      fail('Content refresh is off for this customer.');
    if (operation.automatic)
      this.assertAutomatic(
        tenant,
        operation.recipeId,
        operation.publications.filter((row) => !['succeeded', 'needs-review'].includes(row.status)),
        operation.buildId,
      );
  }
  async beforeActivation(tenant, job, reviewedRemoteRevision) {
    const requestId = job.payload.replacement?.requestId;
    const operation = this.refresh.forRequest(tenant, requestId);
    if (!operation) return;
    if (!['queued', 'running'].includes(operation.status)) fail('Content refresh is stopped.');
    const build = this.store.get('build', operation.buildId, tenant.id);
    if (this.refresh.current(tenant, build) !== operation.sourceRevision)
      fail('Package inputs changed before content activation.');
    this.assertOperation(tenant, operation);
    if (operation.automatic) {
      const row = operation.publications.find((row) => row.requestId === requestId);
      const pub = this.store.get('publication', row.publicationId, tenant.id);
      const live = await this.refresh.revisions.snapshot(tenant, pub.appId, build, pub);
      this.assertAutomatic(
        tenant,
        operation.recipeId,
        [{ ...row, assignments: live.assignments.length, assignmentTargets: live.assignments }],
        build.id,
      );
      const checked = this.gates(
        tenant,
        operation.recipeId,
        { ...row, assignments: live.assignments.length, assignmentTargets: live.assignments },
        build.id,
      );
      if (checked.rollout && checked.policies.some((policy) => policy.enabled)) {
        // Reuse the health service's live membership verification, rather than trusting a frozen list forever.
        for (let index = 0; index < checked.rollout.rings.length; index++) {
          const id = JSON.stringify(['rollout', checked.rollout.id, index]);
          const population = this.store.get('healthPopulation', id, tenant.id);
          const current = await this.worker.healthGates.population(
            tenant,
            checked.rollout.rings[index],
            checked.rollout.rings,
          );
          if (!population?.revision || current.revision !== population.revision)
            fail('Ring membership changed from the reviewed health population.');
          this.assertAutomatic(
            tenant,
            operation.recipeId,
            [{ ...row, assignments: live.assignments.length, assignmentTargets: live.assignments }],
            build.id,
          );
        }
      }
      const final = await this.refresh.revisions.snapshot(tenant, pub.appId, build, pub);
      if (reviewedRemoteRevision && final.revision !== reviewedRemoteRevision)
        fail('Intune content or assignments changed during automatic authorization.');
      this.assertAutomatic(
        tenant,
        operation.recipeId,
        [{ ...row, assignments: final.assignments.length, assignmentTargets: final.assignments }],
        build.id,
      );
    }
    const latest = this.refresh.get(tenant, operation.id);
    if (!['queued', 'running'].includes(latest.status))
      fail('Content refresh stopped during authorization.');
    this.assertOperation(tenant, latest);
    if (this.refresh.current(tenant, build) !== latest.sourceRevision)
      fail('Package inputs changed during authorization.');
  }
  issueNeedsRefresh(tenant, issue) {
    return !!detectionRefreshAssessment(this.store, this.model, tenant, issue);
  }
  save(plan, patch) {
    const value = this.store.put('contentRefreshPlan', {
      ...plan,
      ...patch,
      changedAt: new Date(this.now()).toISOString(),
    });
    if (plan.status !== value.status || plan.reason !== value.reason)
      this.store.audit(actor, plan.tenantId, 'contentRefresh.policy.' + value.status, {
        planId: value.id,
        recipeId: value.recipeId,
        directoryId: value.directoryId,
        reason: value.reason,
        buildJobId: value.buildJobId,
        operationId: value.operationId,
      });
    if (value.status === 'blocked')
      this.worker.notifications?.emit(value.tenantId, 'content-refresh.pending', value.id, {
        resourceId: value.id,
      });
    return value;
  }
  operationChanged(operation, action) {
    for (const row of this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='contentRefreshPlan' AND tenant=? AND json_extract(body,'$.operationId')=?",
      )
      .all(operation.tenantId, operation.id)) {
      const plan = this.store.decode('contentRefreshPlan', row, operation.tenantId);
      if (plan.directoryId === operation.directoryId && plan.status !== operation.status)
        this.save(plan, { status: operation.status, reason: null });
    }
    const type =
      action === 'completed'
        ? 'content-refresh.applied'
        : operation.status === 'partial'
          ? 'content-refresh.failed'
          : null;
    if (type)
      this.worker.notifications?.emit(
        operation.tenantId,
        type,
        operation.id + ':' + operation.revision,
        { resourceId: operation.id },
      );
  }
  async consider(tenant, rows) {
    const first = rows[0];
    const id = hash([
      tenant.id,
      tenant.directoryId,
      first.recipeId,
      first.version,
      first.expectedBuildKey,
    ]);
    let plan = this.store.get('contentRefreshPlan', id, tenant.id) || {
      id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId: first.recipeId,
      application: first.application,
      version: first.version,
      expectedBuildKey: first.expectedBuildKey,
      createdAt: new Date(this.now()).toISOString(),
      status: null,
    };
    const operation =
      plan.operationId && this.store.get('contentRefreshOperation', plan.operationId, tenant.id);
    if (operation) {
      if (plan.status !== operation.status)
        plan = this.save(plan, { status: operation.status, reason: null });
      return;
    }
    const mode = this.mode(tenant);
    if (mode === 'off') return;
    if (this.automaticEnabled && plan.buildJobId) {
      const job = this.store.get('job', plan.buildJobId, tenant.id);
      if (!job)
        return this.save(plan, {
          status: 'blocked',
          reason: 'The refresh build job is unavailable; review manually.',
        });
      if (['failed', 'interrupted', 'cancelled'].includes(job.status))
        return this.save(plan, {
          status: 'blocked',
          reason: 'The refresh build stopped; review its job before continuing.',
        });
      if (job.status !== 'succeeded') return;
      if (!first.expectedBuildId) {
        this.model.nextScan = 0;
        return;
      }
    }
    const eligible = rows.filter((row) => row.automaticSafe);
    if (mode !== 'automatic' || !eligible.length) {
      plan = this.save(plan, {
        status: 'review',
        reason: 'Review and approve the same-version content changes.',
      });
      this.worker.notifications?.emit(tenant.id, 'content-refresh.pending', id, {
        resourceId: plan.id,
      });
      return;
    }
    const scoped = [];
    let blocked = '';
    for (const row of eligible) {
      try {
        this.scope(tenant, first.recipeId, row);
        scoped.push(row);
      } catch (error) {
        blocked = error.message;
      }
    }
    if (!scoped.length)
      return this.save(plan, {
        status: 'blocked',
        reason: blocked || 'The application publishing policy requires approval.',
      });
    if (this.refresh.active(tenant).some((op) => op.recipeId === first.recipeId)) return;
    if (!first.expectedBuildId) {
      const preview = this.refresh.revisions.rebuildPreview(tenant, first.recipeId);
      if (preview.requiresDiscovery || preview.version !== first.version)
        return this.save(plan, {
          status: 'blocked',
          reason: 'A current release review for this same version is required before rebuilding.',
        });
      // Existing rebuild service owns the build review and application guard. Building alone never writes Intune.
      const job = this.store.transaction(() => {
        const queued = this.refresh.revisions.rebuild(
          tenant,
          first.recipeId,
          { revision: preview.revision },
          actor,
          'automatic',
        );
        plan = this.save(plan, { status: 'building', reason: null, buildJobId: queued.id });
        return queued;
      });
      this.store.audit(actor, tenant.id, 'contentRefresh.build.queued', {
        planId: id,
        jobId: job.id,
      });
      return;
    }
    const preview = await this.refresh.preview(tenant, first.expectedBuildId);
    const selected = preview.publications.filter((row) =>
      scoped.some((candidate) => candidate.publicationId === row.publicationId),
    );
    this.assertAutomatic(
      tenant,
      first.recipeId,
      selected.filter((row) => !row.needsReview),
      first.expectedBuildId,
    );
    const op = await this.refresh.queue(
      tenant,
      first.expectedBuildId,
      {
        fingerprint: preview.fingerprint,
        publicationIds: selected.map((row) => row.publicationId),
        requestId: randomUUID(),
      },
      actor,
      { automatic: true },
    );
    this.save(plan, { status: 'queued', reason: null, operationId: op.id });
  }
  async assessmentChanged(tenant, row) {
    if (!this.automaticEnabled && row.state === 'behind') await this.consider(tenant, [row]);
  }
  async tick() {
    if (!this.automaticEnabled) return;
    if (this.busy || this.now() < this.nextScan) return;
    this.busy = true;
    this.nextScan = this.now() + 5 * 60000;
    try {
      const pending = [];
      for (const tenant of this.store.all('tenant')) {
        if (!tenant.directoryId) continue;
        const groups = new Map();
        for (const row of this.model.rows(tenant).filter((row) => row.state === 'behind')) {
          const key = row.recipeId + ':' + row.version;
          groups.set(key, [...(groups.get(key) || []), row]);
        }
        for (const rows of groups.values()) pending.push({ tenant, rows });
      }
      const start = this.cursor % (pending.length || 1);
      for (let offset = 0; offset < Math.min(5, pending.length); offset++) {
        const { tenant, rows } = pending[(start + offset) % pending.length];
        this.cursor = start + offset + 1;
        try {
          await this.consider(tenant, rows);
        } catch (error) {
          const first = rows[0],
            id = hash([
              tenant.id,
              tenant.directoryId,
              first.recipeId,
              first.version,
              first.expectedBuildKey,
            ]);
          const old = this.store.get('contentRefreshPlan', id, tenant.id);
          this.save(
            old || {
              id,
              tenantId: tenant.id,
              directoryId: tenant.directoryId,
              recipeId: first.recipeId,
              application: first.application,
              version: first.version,
              expectedBuildKey: first.expectedBuildKey,
            },
            { status: 'blocked', reason: String(error.message || error).slice(0, 1000) },
          );
        }
      }
    } catch (error) {
      try {
        this.store.audit(actor, '', 'contentRefresh.policy.failed', {
          message: String(error.message || error).slice(0, 1000),
        });
      } catch {
        /* Background passes may finish while the store closes. */
      }
    } finally {
      this.busy = false;
    }
  }
}
