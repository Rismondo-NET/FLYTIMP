import { assertUserInstallDestinations } from './installation-context.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { directAssignmentSchema, assignmentBody } from './domain.js';
import { configurationHash } from './msp-management.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const clean = (value) => {
  const { updatedAt, ...rest } = value;
  return rest;
};
const normalized = (rows) =>
  rows
    .map((r) => ({ id: r.id, intent: r.intent, target: r.target, settings: r.settings }))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
const contains = (actual, wanted) =>
  Object.entries(wanted || {}).every(
    ([k, v]) =>
      k === '@odata.type' ||
      (v && typeof v === 'object'
        ? contains(actual?.[k], v)
        : k.endsWith('DateTime') && v && actual?.[k]
          ? Date.parse(actual[k]) === Date.parse(v)
          : actual?.[k] === v),
  );
export class MspBulk {
  constructor(store, worker) {
    this.store = store;
    this.worker = worker;
  }
  find(kind, id, tenant) {
    const value = this.store.get(kind, id, tenant);
    if (!value) fail(`${kind} not found`, 404);
    return value;
  }
  assertInstallDestinations(targets) {
    assertUserInstallDestinations(
      this.store,
      targets.filter((target) => target.assignment.intent !== 'uninstall'),
    );
  }
  guard(target) {
    this.assertInstallDestinations([target]);
    const tenant = this.find('tenant', target.tenantId),
      pub = this.find(target.bindingKind, target.bindingId, tenant.id);
    if (
      tenant.directoryId !== target.directoryId ||
      pub.deletedAt ||
      configurationHash(clean(pub)) !== target.publicationHash
    )
      fail('Deployment ownership or customer directory changed');
    if (
      (target.operationId &&
        this.store.get('mspBulkOperation', target.operationId)?.status === 'cancelled') ||
      this.store.get('mspBulkTarget', target.id)?.status === 'cancelled'
    )
      fail('Bulk target was cancelled');
    return { tenant, pub };
  }
  async preview(input, actor) {
    const body = z
      .object({
        targets: z
          .array(
            z
              .object({
                tenantId: z.string().min(1),
                bindingKind: z.enum(['publication', 'deploymentLink']),
                bindingId: z.string().min(1),
                expectedDirectoryId: z.string().uuid(),
                assignment: directAssignmentSchema,
              })
              .strict(),
          )
          .min(1)
          .max(200),
      })
      .strict()
      .parse(input);
    if (
      new Set(body.targets.map((t) => `${t.tenantId}:${t.bindingKind}:${t.bindingId}`)).size !==
      body.targets.length
    )
      fail('Choose each deployment once');
    const targets = [];
    for (const row of body.targets) {
      /** @type {typeof row & {id: string, errors: string[], directoryId?: string, publicationHash?: string, appId?: string, recipeId?: string, name?: string, assignmentRevision?: string, currentAssignments?: object[]}} */
      const target = { ...row, id: randomUUID(), errors: [] };
      try {
        const tenant = this.find('tenant', row.tenantId),
          pub = this.find(row.bindingKind, row.bindingId, tenant.id);
        if (
          pub.deletedAt ||
          tenant.directoryId !== row.expectedDirectoryId ||
          (pub.directoryId && pub.directoryId !== tenant.directoryId)
        )
          fail('Choose a current deployment in this customer directory');
        target.directoryId = tenant.directoryId;
        target.publicationHash = configurationHash(clean(pub));
        target.appId = pub.appId;
        target.recipeId = pub.recipeId;
        target.name =
          this.store.get('recipe', pub.recipeId, tenant.id)?.name || pub.displayName || pub.appId;
        await this.worker.deployment.app(tenant, pub.appId);
        this.worker.deployment.checkDirect(pub, row.assignment);
        await this.worker.graph.validateGroups(tenant, [
          ...row.assignment.groupIds,
          ...row.assignment.excludeGroupIds,
        ]);
        await this.worker.assignmentControls.validate(tenant, [row.assignment]);
        const assignments = await this.worker.graph.list(
          tenant,
          `/deviceAppManagement/mobileApps/${pub.appId}/assignments`,
        );
        target.assignmentRevision = configurationHash(normalized(assignments));
        target.currentAssignments = assignments;
        this.guard(target);
      } catch (error) {
        target.errors.push(error.message);
      }
      targets.push(target);
    }
    this.assertInstallDestinations(targets);
    const plan = {
      id: randomUUID(),
      actor,
      targets,
      createdAt: new Date(this.store.now()).toISOString(),
      expiresAt: new Date(this.store.now() + 900000).toISOString(),
    };
    return this.store.put('mspBulkPlan', { ...plan, revision: configurationHash(plan) });
  }
  async commit(input, actor) {
    const body = z
        .object({
          planId: z.string().uuid(),
          revision: z.string().length(64),
          operationKey: z.string().uuid(),
          targetIds: z.array(z.string().uuid()).min(1).max(200),
        })
        .strict()
        .parse(input),
      previous = this.store
        .all('mspBulkOperation')
        .find((o) => o.operationKey === body.operationKey);
    if (previous) {
      if (
        previous.actor !== actor ||
        previous.planId !== body.planId ||
        configurationHash(previous.targetIds) !== configurationHash([...body.targetIds].sort())
      )
        fail('Operation key belongs to another bulk request');
      return previous;
    }
    const plan = this.find('mspBulkPlan', body.planId);
    if (
      plan.actor !== actor ||
      plan.revision !== body.revision ||
      Date.parse(plan.expiresAt) < this.store.now()
    )
      fail('Bulk preview expired or changed');
    const targets = body.targetIds.map((id) => {
      const t = plan.targets.find((t) => t.id === id);
      if (!t || t.errors.length) fail('Select ready targets from this preview');
      return t;
    });
    this.assertInstallDestinations(targets);
    if (new Set(body.targetIds).size !== body.targetIds.length) fail('Select each target once');
    for (const target of targets) {
      const { tenant } = this.guard(target);
      const current = await this.worker.graph.list(
        tenant,
        `/deviceAppManagement/mobileApps/${target.appId}/assignments`,
      );
      this.assertInstallDestinations(targets);
      if (configurationHash(normalized(current)) !== target.assignmentRevision)
        fail('Live assignments changed; preview the bulk action again');
      this.guard(target);
    }
    return this.store.transaction(() => {
      const concurrent = this.store
        .all('mspBulkOperation')
        .find((o) => o.operationKey === body.operationKey);
      if (concurrent) {
        if (
          concurrent.actor !== actor ||
          concurrent.planId !== body.planId ||
          configurationHash(concurrent.targetIds) !== configurationHash([...body.targetIds].sort())
        )
          fail('Operation key belongs to another request');
        return concurrent;
      }
      if (Date.parse(plan.expiresAt) <= this.store.now())
        fail('Bulk preview expired during validation; preview the bulk action again');
      this.assertInstallDestinations(targets);
      for (const target of targets) this.guard(target);
      const operation = this.store.put('mspBulkOperation', {
        id: randomUUID(),
        actor,
        operationKey: body.operationKey,
        planId: plan.id,
        targetIds: [...body.targetIds].sort(),
        status: 'active',
        createdAt: new Date(this.store.now()).toISOString(),
      });
      for (const target of targets)
        this.store.put('mspBulkTarget', {
          ...target,
          id: `${operation.id}:${target.id}`,
          operationId: operation.id,
          assignmentAt: operation.createdAt,
          status: 'pending',
        });
      this.store.audit(actor, '', 'msp.bulk.started', {
        operationId: operation.id,
        targetCount: targets.length,
      });
      return operation;
    });
  }
  async verifyJob(job) {
    if (!job.payload.mspBulkTargetId) return;
    const target = this.find('mspBulkTarget', job.payload.mspBulkTargetId, job.tenantId);
    return this.verifyRemote(target);
  }
  async verifyRemote(target) {
    const { tenant } = this.guard(target),
      current = await this.worker.graph.list(
        tenant,
        `/deviceAppManagement/mobileApps/${target.appId}/assignments`,
      ),
      prior = normalized(target.currentAssignments),
      rows = normalized(current);
    for (const old of prior) {
      const existing = rows.find((r) => r.id === old.id);
      if (!existing || configurationHash(existing) !== configurationHash(old))
        fail('Previously reviewed assignments changed; create a fresh bulk preview');
    }
    const policy = target.assignment,
      wanted = [];
    for (const [ids, exclude] of [
      [policy.excludeGroupIds, true],
      [policy.target === 'groups' ? policy.groupIds : [null], false],
    ])
      for (const id of ids)
        wanted.push(assignmentBody(id, policy, exclude, new Date(target.assignmentAt)));
    for (const extra of rows.filter((r) => !prior.some((p) => p.id === r.id)))
      if (
        !wanted.some(
          (w) => extra.target?.['@odata.type'] === w.target['@odata.type'] && contains(extra, w),
        )
      )
        fail('Additional live assignments appeared; create a fresh bulk preview');
    this.guard(target);
    return current;
  }
  jobGuard(job) {
    if (!job.payload.mspBulkTargetId) return;
    this.guard(this.find('mspBulkTarget', job.payload.mspBulkTargetId, job.tenantId));
  }
  tick() {
    for (const target of this.store
      .all('mspBulkTarget')
      .filter((t) => ['pending', 'running'].includes(t.status))) {
      try {
        const { pub } = this.guard(target);
        if (target.jobId) {
          const job = this.find('job', target.jobId, target.tenantId);
          if (['queued', 'running'].includes(job.status)) continue;
          this.store.put('mspBulkTarget', {
            ...target,
            status: job.status === 'succeeded' ? 'completed' : 'failed',
            error: job.error,
          });
          continue;
        }
        this.store.transaction(() => {
          this.guard(target);
          const job = this.worker.enqueue(
            'assign',
            target.tenantId,
            {
              recipeId: target.recipeId,
              directoryId: target.directoryId,
              ...(target.bindingKind === 'publication'
                ? { publicationId: pub.id }
                : { externalApp: { ...pub, external: true } }),
              assignment: target.assignment,
              assignmentAt: target.assignmentAt,
              mspBulkTargetId: target.id,
            },
            'operator',
          );
          this.store.put('mspBulkTarget', { ...target, status: 'running', jobId: job.id });
        });
      } catch (error) {
        this.store.put('mspBulkTarget', { ...target, status: 'blocked', error: error.message });
      }
    }
    for (const operation of this.store
      .all('mspBulkOperation')
      .filter((o) => o.status !== 'cancelled')) {
      const targets = this.store.all('mspBulkTarget').filter((t) => t.operationId === operation.id),
        status = targets.every((t) => t.status === 'completed')
          ? 'completed'
          : targets.some((t) => ['pending', 'running'].includes(t.status))
            ? 'active'
            : 'partial';
      if (status !== operation.status) this.store.put('mspBulkOperation', { ...operation, status });
    }
  }
  async retryPreview(operationId, targetId, actor) {
    const t = this.retryTarget(operationId, targetId);
    const currentAssignments = await this.verifyRemote(t);
    return this.store.put('mspBulkResumePlan', {
      id: randomUUID(),
      operationId,
      targetId,
      actor,
      currentAssignments,
      revision: configurationHash(clean(t)),
      expiresAt: new Date(this.store.now() + 900000).toISOString(),
    });
  }
  retryTarget(operationId, targetId) {
    const t = this.find('mspBulkTarget', targetId);
    if (t.operationId !== operationId || !['failed', 'blocked'].includes(t.status))
      fail('Select an incomplete bulk target');
    return t;
  }
  retryTargets(operationId) {
    if (this.find('mspBulkOperation', operationId).status === 'cancelled')
      fail('Bulk operation was cancelled');
    return this.store
      .all('mspBulkTarget')
      .filter((t) => t.operationId === operationId && ['failed', 'blocked'].includes(t.status))
      .sort((a, b) => a.id.localeCompare(b.id));
  }
  async retryAllPreview(operationId, actor, authorize) {
    const candidates = this.retryTargets(operationId);
    if (!candidates.length) fail('This bulk operation has no failed or blocked targets');
    candidates.forEach((target) => authorize(target.tenantId));
    const targets = [];
    for (const target of candidates) {
      const row = {
        targetId: target.id,
        tenantId: target.tenantId,
        status: target.status,
        targetRevision: configurationHash(clean(target)),
        currentAssignments: [],
        errors: [],
        assignmentAt: target.assignmentAt,
      };
      try {
        row.currentAssignments = await this.verifyRemote(target);
        this.retryTarget(operationId, target.id);
      } catch (error) {
        row.errors.push(error.message);
      }
      authorize(target.tenantId);
      targets.push(row);
    }
    const plan = {
      id: randomUUID(),
      operationId,
      actor,
      targets,
      ready: targets.every((target) => !target.errors.length),
      expiresAt: new Date(this.store.now() + 900000).toISOString(),
    };
    return this.store.put('mspBulkResumePlan', { ...plan, revision: configurationHash(plan) });
  }
  resetTarget(target, actor) {
    const result = this.store.put('mspBulkTarget', {
      ...target,
      jobId: undefined,
      status: 'pending',
      error: undefined,
    });
    this.store.audit(actor, target.tenantId, 'msp.bulk.resumed', {
      operationId: target.operationId,
      targetId: target.id,
    });
    return result;
  }
  async retryAll(operationId, input, actor, authorize) {
    const body = z
      .object({ planId: z.string().uuid(), revision: z.string().length(64) })
      .strict()
      .parse(input);
    const plan = this.find('mspBulkResumePlan', body.planId);
    if (
      plan.operationId !== operationId ||
      !plan.targets ||
      plan.actor !== actor ||
      plan.revision !== body.revision
    )
      fail('Resume preview belongs to a different request');
    const assertScope = () => plan.targets.forEach((row) => authorize(row.tenantId));
    const guard = () => {
      assertScope();
      if (!plan.ready || this.store.now() >= Date.parse(plan.expiresAt))
        fail('One or more targets are blocked, or the retry preview expired. Preview again.');
      const current = this.retryTargets(operationId);
      if (
        current.length !== plan.targets.length ||
        current.some(
          (row, i) =>
            row.id !== plan.targets[i].targetId ||
            configurationHash(clean(row)) !== plan.targets[i].targetRevision,
        )
      )
        fail('Bulk targets changed. Preview the retry again.');
      for (const target of current) this.guard(target);
      return current;
    };
    const replay = () =>
      this.find('mspBulkResumePlan', plan.id).usedAt &&
      plan.targets.map((target) => this.find('mspBulkTarget', target.targetId));
    assertScope();
    const used = replay();
    if (used) return used;
    const targets = guard();
    for (const [i, target] of targets.entries()) {
      const current = await this.verifyRemote(target);
      assertScope();
      if (
        configurationHash(normalized(current)) !==
        configurationHash(normalized(plan.targets[i].currentAssignments))
      )
        fail('Live assignments changed. Preview the bulk retry again.');
    }
    return this.store.transaction(() => {
      assertScope();
      const used = replay();
      if (used) return used;
      const result = guard().map((target) => this.resetTarget(target, actor));
      this.store.put('mspBulkResumePlan', {
        ...plan,
        usedAt: new Date(this.store.now()).toISOString(),
      });
      return result;
    });
  }
  async resume(operationId, targetId, input, actor) {
    const p = this.find('mspBulkResumePlan', input.planId),
      t = this.find('mspBulkTarget', targetId);
    if (
      p.operationId !== operationId ||
      p.targetId !== targetId ||
      p.actor !== actor ||
      input.revision !== p.revision
    )
      fail('Resume preview belongs to another request');
    if (p.usedAt) return t;
    if (Date.parse(p.expiresAt) < this.store.now() || configurationHash(clean(t)) !== p.revision)
      fail('Bulk target changed; preview its resume again');
    await this.verifyRemote(t);
    return this.store.transaction(() => {
      this.guard(t);
      if (this.find('mspBulkResumePlan', p.id).usedAt) return this.find('mspBulkTarget', targetId);
      if (Date.parse(p.expiresAt) <= this.store.now())
        fail('Bulk resume preview expired during validation; preview its resume again');
      if (configurationHash(clean(this.find('mspBulkTarget', targetId))) !== p.revision)
        fail('Bulk target changed during validation');
      const result = this.resetTarget(t, actor);
      this.store.put('mspBulkResumePlan', {
        ...p,
        usedAt: new Date(this.store.now()).toISOString(),
      });
      return result;
    });
  }
}
