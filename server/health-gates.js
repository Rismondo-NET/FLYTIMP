import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isWaiting } from './reporting-summary.js';
import { publicRollout, rolloutReport } from './ring-failure-breaker.js';
import { begun, shownRollout, stageToCheck } from './stage-check.js';

const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const hour = 3600000,
  iso = (n) => new Date(n).toISOString();
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const healthPolicySchema = z
  .object({
    enabled: z.boolean().default(false),
    minimumDevices: z.number().int().min(1).max(100000).default(5),
    coveragePercent: z.number().min(1).max(100).default(100),
    successPercent: z.number().min(1).max(100).default(95),
    failurePercent: z.number().min(0).max(100).default(0),
    observationHours: z.number().min(0).max(720).default(24),
    freshnessHours: z.number().min(0.1).max(168).default(48),
    timeoutHours: z.number().min(1).max(2160).default(168),
    timeoutAction: z.enum(['pause', 'wait']).default('pause'),
    requireValidation: z.boolean().default(false),
    timezone: z
      .string()
      .max(100)
      .default('UTC')
      .refine((v) => {
        try {
          new Intl.DateTimeFormat('en', { timeZone: v });
          return true;
        } catch {
          return false;
        }
      }, 'Use an IANA timezone'),
    windows: z
      .array(
        z
          .object({
            days: z.array(z.number().int().min(0).max(6)).min(1).max(7),
            start: clock,
            end: clock,
          })
          .strict()
          .refine((w) => w.start !== w.end, 'Window start and end must differ'),
      )
      .max(20)
      .default([]),
    blackouts: z
      .array(
        z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .refine((v) => {
            try {
              return new Date(v).toISOString().slice(0, 10) === v;
            } catch {
              return false;
            }
          }),
      )
      .max(366)
      .default([]),
  })
  .strict()
  .refine((p) => p.timeoutHours >= p.observationHours, 'Timeout must cover the observation period');
export const defaultHealthPolicy = () => healthPolicySchema.parse({});
export function maintenanceDecision(policy, now) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: policy.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    })
      .formatToParts(new Date(now))
      .map((p) => [p.type, p.value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`,
    day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday),
    time = parts.hour + ':' + parts.minute;
  if (policy.blackouts.includes(date))
    return { allowed: false, reason: `Blackout date ${date} (${policy.timezone})` };
  const allowed =
    !policy.windows.length ||
    policy.windows.some((w) =>
      w.start < w.end
        ? w.days.includes(day) && time >= w.start && time < w.end
        : (w.days.includes(day) && time >= w.start) ||
          (w.days.includes((day + 6) % 7) && time < w.end),
    );
  return {
    allowed,
    reason: allowed
      ? 'Within the customer maintenance window'
      : `Outside customer maintenance windows (${policy.timezone})`,
  };
}

// The denominator never shrinks for offline, unknown, deferred or not-applicable devices.
export function evaluateHealth({
  policy,
  population,
  telemetry,
  assignedAt,
  version,
  now,
  previous,
}) {
  const ids = population.deviceIds,
    denominator = ids.length,
    start = Date.parse(assignedAt),
    counts = {
      installed: 0,
      failed: 0,
      pending: 0,
      notApplicable: 0,
      unknown: 0,
      stale: 0,
      missing: 0,
    };
  const result = {
    status: 'wait',
    reason: 'Waiting for telemetry',
    denominator,
    covered: 0,
    counts,
    coveragePercent: 0,
    successPercent: 0,
    failurePercent: 0,
    healthySince: null,
    evaluatedAt: iso(now),
    populationRevision: population.revision,
  };
  const wait = (reason) => ({
    ...result,
    status:
      now - start >= policy.timeoutHours * hour && policy.timeoutAction === 'pause'
        ? 'pause'
        : 'wait',
    reason,
  });
  if (!denominator) return wait('The frozen ring is empty');
  if (denominator < policy.minimumDevices)
    return wait(
      `Frozen population ${denominator} is below minimum sample ${policy.minimumDevices}`,
    );
  if (
    !telemetry?.devices?.complete ||
    telemetry.appStatus !== 'available' ||
    !Number.isFinite(Date.parse(telemetry.collectedAt)) ||
    Date.parse(telemetry.collectedAt) > now ||
    now - Date.parse(telemetry.collectedAt) > policy.freshnessHours * hour ||
    Date.parse(telemetry.collectedAt) < start
  )
    return wait('Missing, partial, stale or pre-assignment report');
  const byDevice = new Map();
  for (const row of telemetry.devices.rows) {
    if (!byDevice.has(row.deviceId)) byDevice.set(row.deviceId, []);
    byDevice.get(row.deviceId).push(row);
  }
  for (const id of ids) {
    const rows = byDevice.get(id) || [];
    if (!rows.length) {
      counts.missing++;
      continue;
    }
    const valid = rows.filter(
      (r) =>
        Number.isFinite(Date.parse(r.reportedAt)) &&
        Date.parse(r.reportedAt) >= start &&
        Date.parse(r.reportedAt) <= now &&
        now - Date.parse(r.reportedAt) <= policy.freshnessHours * hour,
    );
    if (!valid.length) {
      counts.stale++;
      continue;
    }
    // A failure on any fresh user observation wins; contradictory or stale user rows cannot become success.
    if (valid.some((r) => r.state === 'failed' && !isWaiting(r))) {
      counts.failed++;
      result.covered++;
      continue;
    }
    if (
      valid.length !== rows.length ||
      valid.some((r) => r.conflicting) ||
      new Set(valid.map((r) => r.state)).size !== 1
    ) {
      counts.unknown++;
      continue;
    }
    const state = valid[0].state;
    if (state === 'installed' && valid.every((r) => r.installedVersion === version)) {
      counts.installed++;
      result.covered++;
    } else if (state === 'notApplicable') {
      counts.notApplicable++;
      result.covered++;
    } else if (
      valid.every(isWaiting) ||
      ['pendingInstall', 'notInstalled', 'installing'].includes(state)
    ) {
      counts.pending++;
      result.covered++;
    } else counts.unknown++;
  }
  result.coveragePercent = (result.covered / denominator) * 100;
  result.successPercent = (counts.installed / denominator) * 100;
  result.failurePercent = (counts.failed / denominator) * 100;
  if (result.failurePercent > policy.failurePercent)
    return {
      ...result,
      status: 'pause',
      reason: `Failure rate ${result.failurePercent.toFixed(1)}% exceeds ${policy.failurePercent}%`,
    };
  result.observedSample = counts.installed + counts.failed;
  if (result.observedSample < policy.minimumDevices)
    return wait(
      `Fresh installation outcome sample ${result.observedSample} is below ${policy.minimumDevices}`,
    );
  if (result.coveragePercent < policy.coveragePercent)
    return wait(
      `Reporting coverage ${result.coveragePercent.toFixed(1)}% is below ${policy.coveragePercent}%`,
    );
  if (result.successPercent < policy.successPercent)
    return wait(
      `Confirmed current-version installation ${result.successPercent.toFixed(1)}% is below ${policy.successPercent}%`,
    );
  const continuity =
    previous?.healthySince &&
    previous.populationRevision === population.revision &&
    now - Date.parse(previous.evaluatedAt) <= policy.freshnessHours * hour;
  result.healthySince = continuity ? previous.healthySince : iso(now);
  if (now - Date.parse(result.healthySince) < policy.observationHours * hour)
    return { ...result, reason: 'Thresholds met; observing sustained health' };
  return {
    ...result,
    status: 'pass',
    reason:
      'Frozen ring sample, coverage, success, failure, freshness and observation gates passed',
  };
}

export class HealthGates {
  /**
   * @param {import('./store.js').Store} store
   * @param {import('./graph.js').Graph} graph
   * @param {{now?: () => number, reporting?: import('./device-reporting.js').DeviceReporting, readiness?: import('./readiness.js').Readiness, notifications?: import('./notifications.js').Notifications}} [options]
   */
  constructor(store, graph, { now = store.now, reporting, readiness, notifications } = {}) {
    this.store = store;
    this.graph = graph;
    this.now = now;
    this.reporting = reporting;
    this.readiness = readiness;
    this.notifications = notifications;
    this.authorizations = new Map();
    this.verifiedPopulations = new Map();
  }
  saved(tenant) {
    const p = this.store.get('healthPolicy', tenant.id, tenant.id);
    return p?.directoryId === tenant.directoryId ? p : undefined;
  }
  // A new staged update of a customer without a saved policy is also checked between two stages.
  newStageCheck(tenant) {
    return this.saved(tenant) ? {} : { stageCheck: true, healthDirectoryId: tenant.directoryId };
  }
  config(tenant) {
    return this.saved(tenant)?.policy ?? defaultHealthPolicy();
  }
  configure(tenant, input, actor) {
    if (input.expectedDirectoryId !== tenant.directoryId) fail('Customer directory changed');
    const saved = this.saved(tenant);
    if (input.useDefault === true) {
      if (saved)
        this.store.transaction(() => {
          // A rollout that has not begun keeps the policy it was started with.
          for (const kind of ['rollout', 'versionTransition'])
            for (const row of this.store.all(kind, tenant.id))
              if (
                !row.stageCheck &&
                ['active', 'paused'].includes(row.status) &&
                (row.directoryId ?? tenant.directoryId) === tenant.directoryId
              )
                this.init(kind, row);
          this.store.remove('healthPolicy', saved.id);
          this.store.audit(actor, tenant.id, 'health.policy.default', {});
        });
      return { policy: this.config(tenant) };
    }
    const policy = healthPolicySchema.parse(input.policy);
    // Saving the untouched form keeps the default.
    if (!saved && hash(policy) === hash(defaultHealthPolicy())) return { policy };
    const value = this.store.put('healthPolicy', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      policy,
    });
    this.store.audit(actor, tenant.id, 'health.policy.configured', { policy });
    return value;
  }
  get(kind, id, tenantId) {
    const row = this.store.get(kind, id, tenantId);
    if (!row) fail('Rollout not found', 404);
    return row;
  }
  init(kind, row) {
    const tenant = this.store.get('tenant', row.tenantId),
      // A policy saved before the first intent applies instead of the check between stages.
      replaced = !!row.stageCheck && !row.rings.some(begun) && !!this.saved(tenant);
    if (row.healthPolicy && !replaced) return row;
    const started = row.rings.some(row.stageCheck ? begun : (r) => r.status === 'assigned');
    return this.store.put(kind, {
      ...row,
      ...(replaced ? { stageCheck: undefined, deliveryRetry: undefined } : {}),
      // The results of a stage that began earlier belong to the directory it began in.
      healthDirectoryId: (started && row.healthDirectoryId) || tenant.directoryId,
      healthPolicy: started ? defaultHealthPolicy() : this.config(tenant),
    });
  }
  assert(kind, id, tenantId, index) {
    const r = this.get(kind, id, tenantId);
    if (
      r.status !== 'active' ||
      this.store.get('tenant', tenantId)?.directoryId !== r.healthDirectoryId
    )
      fail('Rollout paused, cancelled or customer directory changed');
    if (index < r.rings.length && r.rings[index].requireApproval && !r.rings[index].approvedAt)
      fail('Independent manual approval is still required');
    return r;
  }
  key(kind, id, index) {
    return JSON.stringify([kind, id, index]);
  }
  populationRings(row) {
    if (!row.targetAppId) return row.rings;
    const assignments = (row.steps || []).filter(
      (s) => s.kind === 'assignment-add' && s.appId === row.targetAppId,
    );
    for (const { body } of assignments) {
      const target = body.target || {},
        type = target['@odata.type'];
      if (
        target.deviceAndAppManagementAssignmentFilterId ||
        (target.deviceAndAppManagementAssignmentFilterType &&
          target.deviceAndAppManagementAssignmentFilterType !== 'none')
      )
        fail('Transition assignment filters cannot supply a verified frozen eligible population');
      if (
        ![
          '#microsoft.graph.groupAssignmentTarget',
          '#microsoft.graph.allDevicesAssignmentTarget',
          '#microsoft.graph.exclusionGroupAssignmentTarget',
        ].includes(type) ||
        (type !== '#microsoft.graph.exclusionGroupAssignmentTarget' && body.intent !== 'required')
      )
        fail('Health-gated transitions require device Required assignment targets');
    }
    const excludeGroupIds = [
      ...new Set(
        assignments
          .filter(
            (s) =>
              s.body.target['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget',
          )
          .map((s) => s.body.target.groupId),
      ),
    ];
    return row.rings.map((ring, index) => {
      const included = assignments.filter(
        (s) =>
          s.phase === index &&
          s.body.target['@odata.type'] !== '#microsoft.graph.exclusionGroupAssignmentTarget',
      );
      return {
        ...ring,
        intent: 'required',
        target: included.some(
          (s) => s.body.target['@odata.type'] === '#microsoft.graph.allDevicesAssignmentTarget',
        )
          ? 'allDevices'
          : 'groups',
        groupIds: [...new Set(included.map((s) => s.body.target.groupId).filter(Boolean))],
        excludeGroupIds,
      };
    });
  }
  async population(tenant, ring, allRings) {
    if (ring.intent !== 'required') fail('Health gates require device Required assignments');
    if (
      allRings.some(
        (r) =>
          r.filter?.id ||
          r.assignmentFilterId ||
          r.filterId ||
          (r.assignmentFilterType && r.assignmentFilterType !== 'none'),
      )
    )
      fail('Assignment filters cannot supply a verified frozen eligible population');
    const managed = await this.graph.list(
      tenant,
      '/deviceManagement/managedDevices?$select=id,azureADDeviceId,operatingSystem&$top=999',
    );
    if (managed.length > 100000 || managed.some((d) => !d.id))
      fail('Managed device population is incomplete or too large');
    const byAad = new Map();
    for (const d of managed) {
      const key = String(d.azureADDeviceId || '').toLowerCase();
      if (key) {
        if (byAad.has(key))
          fail('Duplicate managed-device registration prevents an unambiguous denominator');
        byAad.set(key, d);
      }
    }
    const group = async (id) => {
      const meta = await this.graph.request(
        tenant,
        `/groups/${encodeURIComponent(id)}?$select=id,securityEnabled,groupTypes,visibility`,
      );
      if (
        meta.securityEnabled !== true ||
        !Array.isArray(meta.groupTypes) ||
        meta.groupTypes?.includes('DynamicMembership') ||
        meta.visibility === 'HiddenMembership'
      )
        fail('Only visible static device security groups support frozen health gates');
      const members = await this.graph.list(tenant, `/groups/${encodeURIComponent(id)}/members`);
      if (
        members.length > 100000 ||
        members.some((m) => m['@odata.type'] !== '#microsoft.graph.device' || !m.deviceId)
      )
        fail(
          'User, nested, mixed or unreadable group membership cannot provide verified device eligibility',
        );
      return members.map((m) => {
        const device = byAad.get(m.deviceId.toLowerCase());
        if (!device) fail('A group member has no unique Intune managed-device registration');
        if (device.operatingSystem !== 'Windows')
          fail('A group member is not a verified Windows managed device');
        return device.id;
      });
    };
    const included =
      ring.target === 'allDevices'
        ? managed.filter((d) => d.operatingSystem === 'Windows').map((d) => d.id)
        : (await Promise.all(ring.groupIds.map(group))).flat();
    const excluded = new Set(
      (
        await Promise.all([...new Set(allRings.flatMap((r) => r.excludeGroupIds || []))].map(group))
      ).flat(),
    );
    const deviceIds = [...new Set(included.filter((id) => !excluded.has(id)))].sort();
    return {
      deviceIds,
      revision: hash(deviceIds),
      capturedAt: iso(this.now()),
      directoryId: tenant.directoryId,
      semantics:
        'Frozen Windows managed devices; app-wide exclusions applied; every frozen device remains in the denominator',
    };
  }
  async freeze(kind, row, index, revalidate = false) {
    const tenant = this.store.get('tenant', row.tenantId),
      id = this.key(kind, row.id, index),
      existing = this.store.get('healthPopulation', id, row.tenantId);
    if (existing && !revalidate) return existing;
    const rings = this.populationRings(row),
      population = await this.population(tenant, rings[index], rings);
    this.assert(kind, row.id, row.tenantId, index);
    if (existing) {
      if (existing.revision !== population.revision) {
        this.verifiedPopulations.delete(id);
        this.decision(kind, row, index, {
          status: 'pause',
          reason:
            'Group membership changed from the frozen population; review and start a new rollout',
          evaluatedAt: iso(this.now()),
          populationRevision: existing.revision,
          currentPopulationRevision: population.revision,
        });
        return null;
      }
      return existing;
    }
    return this.store.put('healthPopulation', {
      ...population,
      id,
      tenantId: row.tenantId,
      kind,
      rolloutId: row.id,
      index,
    });
  }
  decision(kind, row, index, decision) {
    const id = this.key(kind, row.id, index),
      previous = this.store.get('healthDecision', id, row.tenantId);
    const result = this.store.put('healthDecision', {
      ...decision,
      id,
      tenantId: row.tenantId,
      kind,
      rolloutId: row.id,
      index,
      directoryId: row.healthDirectoryId,
    });
    if (decision.status === 'pause') {
      const current = this.get(kind, row.id, row.tenantId);
      if (current.status === 'active') {
        this.store.put(kind, {
          ...current,
          status: 'paused',
          // An earlier retry no longer explains why this rollout waits.
          deliveryRetry: undefined,
          healthPause: { index, reason: decision.reason },
        });
        this.store.audit('health-scheduler', row.tenantId, 'rollout.paused', {
          rolloutId: row.id,
          index,
          reason: decision.reason,
        });
        if (previous?.status !== 'pause' || previous.reason !== decision.reason)
          this.notifications?.emit(
            row.tenantId,
            'rollout.paused',
            id + ':' + hash(decision.reason),
            { resourceId: row.id },
          );
      }
    }
    return result;
  }
  override(tenant, kind, id, input, actor) {
    const data = z
      .object({
        expectedDirectoryId: z.string(),
        index: z.number().int().min(0).max(10),
        scope: z.enum(['health', 'maintenance']),
        reason: z.string().trim().min(10).max(1000),
        minutes: z.number().int().min(1).max(120).default(30),
      })
      .strict()
      .parse(input);
    let row = this.get(kind, id, tenant.id);
    if (
      data.expectedDirectoryId !== tenant.directoryId ||
      row.healthDirectoryId !== tenant.directoryId
    )
      fail('Customer directory changed');
    if (!row.healthPolicy?.enabled || ['completed', 'cancelled'].includes(row.status))
      fail('This rollout cannot be overridden');
    const next = row.rings.findIndex((r) => r.status !== 'assigned'),
      expected = next < 0 ? row.rings.length : next;
    if (data.index !== expected) fail('Override only the current promotion');
    if (data.scope === 'health' && expected === 0)
      fail('The first ring has no preceding health gate');
    const override = {
      ...data,
      actor,
      createdAt: iso(this.now()),
      expiresAt: iso(this.now() + data.minutes * 60000),
      policyRevision: hash(row.healthPolicy),
    };
    this.store.put('healthOverride', {
      id: this.key(kind, id, data.index) + ':' + data.scope,
      tenantId: tenant.id,
      kind,
      rolloutId: id,
      ...override,
    });
    this.store.audit(actor, tenant.id, 'health.override', { rolloutId: id, ...override });
    return override;
  }
  overridden(kind, row, index, scope) {
    const v = this.store.get(
      'healthOverride',
      this.key(kind, row.id, index) + ':' + scope,
      row.tenantId,
    );
    return (
      v?.expectedDirectoryId === row.healthDirectoryId &&
      v.policyRevision === hash(row.healthPolicy) &&
      Date.parse(v.expiresAt) > this.now()
    );
  }
  async before(kind, id, index, { revalidatePopulation = false } = {}) {
    this.authorizations.delete(this.key(kind, id, index));
    let row = this.init(kind, this.get(kind, id));
    if (!row.healthPolicy.enabled) return true;
    const tenant = this.store.get('tenant', row.tenantId),
      policy = row.healthPolicy;
    this.assert(kind, id, row.tenantId, index);
    const evaluationTelemetry = this.store.get(
        'deploymentTelemetry',
        JSON.stringify([tenant.id, row.appId || row.targetAppId]),
        tenant.id,
      ),
      evaluationTelemetryHash = hash(evaluationTelemetry);
    if (policy.requireValidation) {
      const pub = this.store.get(
          'publication',
          row.publicationId || row.targetPublicationId,
          tenant.id,
        ),
        build = pub && this.store.get('build', pub.buildId, tenant.id),
        decision = build && this.readiness?.decision(build);
      if (!decision?.enabled || !decision.allowed) {
        this.decision(kind, row, index, {
          status: 'pause',
          reason: 'Current build-validation policy and passing evidence are required',
          evaluatedAt: iso(this.now()),
        });
        return false;
      }
    }
    const window = maintenanceDecision(policy, this.now());
    if (!window.allowed && !this.overridden(kind, row, index, 'maintenance')) {
      this.decision(kind, row, index, {
        status: 'wait',
        reason: window.reason,
        evaluatedAt: iso(this.now()),
      });
      return false;
    }
    if (index > 0) {
      for (let prior = 0; prior < index; prior++) {
        const population = this.store.get('healthPopulation', this.key(kind, id, prior), tenant.id);
        if (!population) fail('Ring population was not frozen before assignment');
        const appId = row.appId || row.targetAppId,
          telemetry = evaluationTelemetry,
          previous = this.store.get('healthDecision', this.key(kind, id, prior), tenant.id);
        const decision = evaluateHealth({
          policy,
          population,
          telemetry:
            telemetry?.directoryId === tenant.directoryId ? rolloutReport(row, telemetry) : null,
          assignedAt: row.rings[prior].assignedAt,
          version: row.version || row.targetVersion,
          now: this.now(),
          previous,
        });
        if (decision.status === 'pass' || this.overridden(kind, row, index, 'health')) {
          const rings = this.populationRings(row),
            key = this.key(kind, id, prior),
            binding = hash({
              tenant: tenant.id,
              directory: tenant.directoryId,
              targets: rings.map(
                ({
                  intent,
                  target,
                  groupIds,
                  excludeGroupIds,
                  filter,
                  assignmentFilterId,
                  filterId,
                  assignmentFilterType,
                }) => ({
                  intent,
                  target,
                  groupIds,
                  excludeGroupIds,
                  filter,
                  assignmentFilterId,
                  filterId,
                  assignmentFilterType,
                }),
              ),
              population: population.revision,
              policy,
            }),
            cached = this.verifiedPopulations.get(key);
          if (!cached || cached.binding !== binding || cached.until <= this.now()) {
            const fresh = await this.population(tenant, rings[prior], rings);
            this.assert(kind, id, tenant.id, index);
            if (population.revision !== fresh.revision) {
              this.decision(kind, row, prior, {
                status: 'pause',
                reason:
                  'Group membership changed from the frozen population; review and start a new rollout',
                evaluatedAt: iso(this.now()),
                populationRevision: population.revision,
                currentPopulationRevision: fresh.revision,
              });
              this.verifiedPopulations.delete(key);
              return false;
            }
            for (const [id, value] of this.verifiedPopulations)
              if (value.until <= this.now()) this.verifiedPopulations.delete(id);
            this.verifiedPopulations.set(key, { binding, until: this.now() + 300000 });
          }
        }
        if (this.overridden(kind, row, index, 'health')) {
          this.decision(kind, row, prior, {
            ...decision,
            status: 'override',
            reason: 'Scoped operator health override; ' + decision.reason,
          });
        } else {
          this.decision(kind, row, prior, decision);
          if (decision.status !== 'pass') return false;
        }
      }
    }
    if (index < row.rings.length && !(await this.freeze(kind, row, index, revalidatePopulation)))
      return false;
    this.assert(kind, id, tenant.id, index);
    if (
      evaluationTelemetryHash !==
      hash(
        this.store.get(
          'deploymentTelemetry',
          JSON.stringify([tenant.id, row.appId || row.targetAppId]),
          tenant.id,
        ),
      )
    ) {
      this.decision(kind, row, index, {
        status: 'wait',
        reason: 'Telemetry changed during health evaluation; a fresh evaluation is required',
        evaluatedAt: iso(this.now()),
      });
      return false;
    }
    this.authorizations.set(this.key(kind, id, index), {
      until: this.now() + 45000,
      expiresAt: this.now() + 2 * 3600000,
      policy: hash(policy),
      healthOverrideUsed: this.overridden(kind, row, index, 'health'),
      telemetry: evaluationTelemetryHash,
    });
    return true;
  }
  beforeWrite(kind, id, index) {
    const row = this.get(kind, id);
    if (!row.healthPolicy?.enabled) return;
    this.assert(kind, id, row.tenantId, index);
    const permit = this.authorizations.get(this.key(kind, id, index));
    if (
      !permit ||
      permit.expiresAt <= this.now() ||
      permit.policy !== hash(row.healthPolicy) ||
      permit.telemetry !==
        hash(
          this.store.get(
            'deploymentTelemetry',
            JSON.stringify([row.tenantId, row.appId || row.targetAppId]),
            row.tenantId,
          ),
        )
    )
      fail(
        'Health evidence changed or the short assignment authorization expired; reevaluate before writing',
      );
    if (permit.healthOverrideUsed && !this.overridden(kind, row, index, 'health'))
      fail('Scoped health override expired');
    if (row.healthPolicy.requireValidation) {
      const pub = this.store.get(
          'publication',
          row.publicationId || row.targetPublicationId,
          row.tenantId,
        ),
        build = pub && this.store.get('build', pub.buildId, row.tenantId),
        decision = build && this.readiness?.decision(build);
      if (!decision?.enabled || !decision.allowed)
        fail('Build-validation evidence changed before assignment');
    }
    if (
      !maintenanceDecision(row.healthPolicy, this.now()).allowed &&
      !this.overridden(kind, row, index, 'maintenance')
    )
      fail('Maintenance authorization expired');
    for (let prior = 0; prior < index; prior++) {
      const population = this.store.get(
          'healthPopulation',
          this.key(kind, id, prior),
          row.tenantId,
        ),
        telemetry = this.store.get(
          'deploymentTelemetry',
          JSON.stringify([row.tenantId, row.appId || row.targetAppId]),
          row.tenantId,
        ),
        previous = this.store.get('healthDecision', this.key(kind, id, prior), row.tenantId);
      if (
        !this.overridden(kind, row, index, 'health') &&
        evaluateHealth({
          policy: row.healthPolicy,
          population,
          telemetry: rolloutReport(row, telemetry),
          assignedAt: row.rings[prior].assignedAt,
          version: row.version || row.targetVersion,
          now: this.now(),
          previous,
        }).status !== 'pass'
      )
        fail('Health evidence changed before assignment');
    }
    permit.until = this.now() + 45000;
  }
  scheduleReports() {
    let launched = 0;
    for (const kind of ['rollout', 'versionTransition'])
      for (const row of this.store
        .all(kind)
        .filter(
          (r) =>
            r.status === 'active' &&
            (r.healthPolicy?.enabled || stageToCheck(r, this.now()) !== null),
        )) {
        if (launched >= 2 || (this.reporting?.collecting?.size || 0) >= 2) return;
        const tenant = this.store.get('tenant', row.tenantId),
          appId = row.appId || row.targetAppId;
        if (!tenant || tenant.directoryId !== row.healthDirectoryId || !this.reporting) continue;
        const id = JSON.stringify([tenant.id, appId]),
          schedule = this.store.get('healthReportPoll', id, tenant.id);
        if (schedule?.directoryId === tenant.directoryId && schedule.nextAt > this.now()) continue;
        const currentDirectory = schedule?.directoryId === tenant.directoryId;
        const next = this.store.put('healthReportPoll', {
          id,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          appId,
          nextAt: this.now() + (row.healthPolicy?.enabled ? 300000 : 4 * hour),
          lastError: currentDirectory ? schedule.lastError : undefined,
        });
        launched++;
        this.reporting.collect(tenant, appId, 'health-scheduler').then(
          () => this.recordReportPollResult(next, undefined),
          (error) => this.recordReportPollResult(next, String(error?.message || error)),
        );
      }
  }
  recordReportPollResult(poll, lastError) {
    if (poll.lastError === lastError) return;
    this.store.transaction(() => {
      const current = this.store.get('healthReportPoll', poll.id, poll.tenantId);
      if (current?.directoryId !== poll.directoryId || current.nextAt !== poll.nextAt) return;
      this.store.put('healthReportPoll', { ...current, lastError });
      if (lastError)
        this.store.audit('health-scheduler', poll.tenantId, 'health.reporting.failed', {
          appId: poll.appId,
          error: lastError,
        });
    });
  }
  view(tenant) {
    return {
      policy: this.config(tenant),
      saved: !!this.saved(tenant),
      populations: this.store
        .all('healthPopulation', tenant.id)
        .filter((v) => v.directoryId === tenant.directoryId),
      decisions: this.store
        .all('healthDecision', tenant.id)
        .filter((v) => v.directoryId === tenant.directoryId),
      overrides: this.store
        .all('healthOverride', tenant.id)
        .filter((v) => v.expectedDirectoryId === tenant.directoryId),
      rollouts: [
        ...this.store
          .all('rollout', tenant.id)
          .map((r) => ({ ...shownRollout(r, tenant.directoryId), kind: 'rollout' })),
        ...this.store
          .all('versionTransition', tenant.id)
          .map((r) => ({ ...publicRollout(r), kind: 'versionTransition' })),
      ].filter((r) => r.healthPolicy?.enabled && r.healthDirectoryId === tenant.directoryId),
    };
  }
}
export function registerHealthGates(scoped, { healthGates, adminOnly }) {
  scoped.get('/health-gates', (req, res) => res.json(healthGates.view(req.tenant)));
  scoped.put('/health-gates/policy', adminOnly, (req, res) =>
    res.json(healthGates.configure(req.tenant, req.body, req.user.id)),
  );
  scoped.post('/health-gates/:kind/:id/override', adminOnly, (req, res) =>
    res.json(
      healthGates.override(
        req.tenant,
        z.enum(['rollout', 'versionTransition']).parse(req.params.kind),
        req.params.id,
        req.body,
        req.user.id,
      ),
    ),
  );
}
