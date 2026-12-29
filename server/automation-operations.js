import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ringsSchema } from './domain.js';
import { revision } from './portable-profiles.js';
import { requestTokenMatches } from './security.js';
import { campaignSchema } from './msp-management.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const id = z.string().min(1).max(250);
const reviewed = z.object({ reviewDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const automationOperationRequests = {
  builds: z.object({}).strict(),
  publishes: z
    .object({
      updatesOnly: z.boolean(),
      allowDuplicate: z.boolean().optional(),
      overrideId: id.optional(),
    })
    .strict(),
  rings: z.discriminatedUnion('action', [
    z.object({ action: z.literal('start'), rings: ringsSchema }).strict(),
    z.object({ action: z.literal('approve'), index: z.number().int().min(0).max(9) }).strict(),
    z.object({ action: z.enum(['pause', 'resume', 'cancel']) }).strict(),
  ]),
  campaigns: z
    .object({
      revision: z.string().regex(/^[a-f0-9]{64}$/),
      targetIds: z.array(id).min(1).max(1000),
    })
    .strict(),
};
export const automationCampaignPreviewRequest = campaignSchema
  .omit({ tenantIds: true })
  .extend({ expectedDirectoryId: z.string().nullable() })
  .strict();
const planRequest = z
  .object({ resourceId: id, expectedDirectoryId: z.string().nullable(), request: z.unknown() })
  .strict();
const scope = (kind) => kind + ':write';
const kindSchema = z.enum(['builds', 'publishes', 'rings', 'campaigns']);
const publicPlan = ({ identityId, generation, actor, ...plan }) => plan;

export class AutomationOperations {
  constructor(api, { readRevision, execute, previewCampaign, mayApprove }) {
    this.api = api;
    this.store = api.store;
    this.now = api.now;
    this.readRevision = readRevision;
    this.executeOperation = execute;
    this.previewCampaign = previewCampaign;
    this.mayApprove = mayApprove;
  }
  get(tenantId, kind, id) {
    const plan = this.store.get('automationPlan', id, tenantId);
    if (plan?.kind !== 'operation' || plan.operation !== kind)
      fail('Operation plan not found', 404);
    return plan;
  }
  owned(context, tenantId, kind, id) {
    this.api.tenant(context, tenantId, scope(kind));
    const plan = this.get(tenantId, kind, id);
    if (plan.identityId !== context.identityId || plan.generation !== context.generation)
      fail('Operation plan not found', 404);
    return plan;
  }
  plan(context, tenantId, kind, input, key) {
    const tenant = this.api.tenant(context, tenantId, scope(kind));
    const body = planRequest.parse(input);
    const request = automationOperationRequests[kind].parse(body.request);
    if ((tenant.directoryId || null) !== body.expectedDirectoryId)
      fail('Customer directory changed');
    return this.api.idempotent(context, tenantId, kind + ':plan', key, { ...body, request }, () => {
      const active = this.store
        .all('automationPlan', tenantId)
        .filter(
          (p) =>
            p.kind === 'operation' &&
            ['planned', 'approved', 'executing'].includes(p.status) &&
            Date.parse(p.expiresAt) > this.now(),
        );
      if (active.length >= 200) fail('This customer already has 200 active operation plans');
      const expiresAt = new Date(this.now() + 30 * 60000).toISOString();
      const target = this.readRevision(tenant, kind, body.resourceId, request, context.actor);
      const plan = {
        id: randomUUID(),
        tenantId,
        kind: 'operation',
        operation: kind,
        resourceId: body.resourceId,
        expectedDirectoryId: body.expectedDirectoryId,
        resourceRevision: target.revision,
        resourceName: target.name,
        preview: target.preview,
        request,
        identityId: context.identityId,
        generation: context.generation,
        actor: context.actor,
        createdAt: new Date(this.now()).toISOString(),
        expiresAt,
        status: 'planned',
      };
      const saved = this.store.put('automationPlan', { ...plan, reviewDigest: revision(plan) });
      this.store.audit(context.actor, tenantId, 'automation.operation.planned', {
        planId: plan.id,
        operation: kind,
      });
      return publicPlan(saved);
    });
  }
  guard(plan, context) {
    const tenant = this.api.tenant(context, plan.tenantId, scope(plan.operation));
    if (Date.parse(plan.expiresAt) <= this.now()) fail('Reviewed operation expired');
    if ((tenant.directoryId || null) !== plan.expectedDirectoryId)
      fail('Customer directory changed');
    if (this.api.worker.storage?.locked) fail('Storage maintenance is active');
    if (
      this.readRevision(tenant, plan.operation, plan.resourceId, plan.request, plan.actor)
        .revision !== plan.resourceRevision
    )
      fail('Reviewed operation inputs changed; create a new plan');
    return tenant;
  }
  review(tenantId, kind, id, user, input = undefined) {
    if (!this.mayApprove(user, tenantId, kind)) fail('Operation plan not found', 404);
    const plan = this.get(tenantId, kind, id),
      requester = this.requester(plan),
      blocked =
        plan.status === 'planned' && !requester
          ? 'The credential that sent this request no longer works for this customer, so the request cannot be approved.'
          : undefined;
    if (input === undefined) return { ...publicPlan(plan), requestedBy: requester?.name, blocked };
    if (!requestTokenMatches(reviewed.parse(input).reviewDigest, plan.reviewDigest))
      fail('Reviewed operation digest does not match');
    if (plan.status !== 'planned') fail('Only a planned operation can be approved');
    if (blocked) fail(blocked);
    this.guard(plan, plan);
    return this.store.transaction(() => {
      const saved = this.store.put('automationPlan', {
        ...plan,
        status: 'approved',
        approvedBy: user.id,
        approvedAt: new Date(this.now()).toISOString(),
      });
      this.store.audit(user.id, tenantId, 'automation.operation.approved', {
        planId: plan.id,
        operation: kind,
      });
      return { ...publicPlan(saved), requestedBy: requester.name };
    });
  }
  /** The credential that sent this request, while the request can still go ahead. */
  requester(plan) {
    const tenant = this.store.get('tenant', plan.tenantId);
    return tenant && (tenant.directoryId || null) === plan.expectedDirectoryId
      ? this.api.identities.requester(plan, tenant, scope(plan.operation))
      : undefined;
  }
  /** Requests that still need a decision from this person, the one that expires first on top. */
  waiting(user) {
    if (!['admin', 'operator'].includes(user?.role)) return [];
    // An unanswered plan stays planned after it expired, and plans keep large bodies.
    return this.store
      .prepare(
        `SELECT id, tenant FROM records WHERE kind='automationPlan'
         AND json_extract(body,'$.status')='planned' AND json_extract(body,'$.kind')='operation'
         AND json_extract(body,'$.expiresAt')>?
         ORDER BY json_extract(body,'$.expiresAt')`,
      )
      .all(new Date(this.now()).toISOString())
      .flatMap(({ id, tenant }) => {
        const plan = this.store.get('automationPlan', id, tenant),
          requester = this.mayApprove(user, tenant, plan.operation) && this.requester(plan);
        return requester
          ? {
              id,
              tenantId: tenant,
              operation: plan.operation,
              resourceName: plan.resourceName || plan.resourceId,
              requestedBy: requester.name,
              createdAt: plan.createdAt,
              expiresAt: plan.expiresAt,
            }
          : [];
      });
  }
  async apply(context, tenantId, kind, id, input, key) {
    const body = reviewed.parse(input);
    const plan = this.owned(context, tenantId, kind, id);
    if (!requestTokenMatches(body.reviewDigest, plan.reviewDigest))
      fail('Reviewed operation digest does not match');
    const guard = () => {
      const tenant = this.guard(plan, context);
      if (!this.mayApprove(this.store.get('user', plan.approvedBy), tenantId, kind))
        fail('Interactive approval authorization changed', 403);
      return tenant;
    };
    let started = false;
    this.api.idempotent(context, tenantId, kind + ':execute:' + id, key, body, () => {
      if (plan.status !== 'approved') fail('The operation needs an unused interactive approval');
      guard();
      this.store.put('automationPlan', { ...plan, status: 'executing' });
      started = true;
      return { id };
    });
    if (!started) return publicPlan(this.get(tenantId, kind, id));
    try {
      const result = await this.executeOperation(guard(), plan, guard);
      const saved = this.store.put('automationPlan', {
        ...plan,
        status: 'applied',
        result,
        finishedAt: new Date(this.now()).toISOString(),
      });
      this.store.audit(context.actor, tenantId, 'automation.operation.applied', {
        planId: id,
        operation: kind,
      });
      return publicPlan(saved);
    } catch (error) {
      this.store.put('automationPlan', {
        ...plan,
        status: 'failed',
        error: 'Operation stopped. Review the console state before creating another plan.',
        finishedAt: new Date(this.now()).toISOString(),
      });
      this.store.audit(context.actor, tenantId, 'automation.operation.failed', {
        planId: id,
        operation: kind,
      });
      fail(
        'Operation stopped. Review the console state before creating another plan.',
        error.status === 401 || error.status === 403 ? error.status : 409,
      );
    }
  }
  register(router) {
    const base = '/customers/:tenantId/operations/:kind/plans';
    router.post('/customers/:tenantId/operations/campaigns/preview', async (req, res) => {
      const tenant = this.api.tenant(req.automation, req.params.tenantId, 'campaigns:write');
      const { expectedDirectoryId, ...candidate } = automationCampaignPreviewRequest.parse(
        req.body,
      );
      if ((tenant.directoryId || null) !== expectedDirectoryId) fail('Customer directory changed');
      const guard = () => {
        const current = this.api.tenant(req.automation, tenant.id, 'campaigns:write');
        if ((current.directoryId || null) !== expectedDirectoryId)
          fail('Customer directory changed');
      };
      res
        .status(201)
        .json(await this.previewCampaign(tenant, candidate, req.automation.actor, guard));
    });
    router.post(base, (req, res) =>
      res
        .status(201)
        .json(
          this.plan(
            req.automation,
            req.params.tenantId,
            kindSchema.parse(req.params.kind),
            req.body,
            req.get('Idempotency-Key'),
          ),
        ),
    );
    router.get(base + '/:id', (req, res) =>
      res.json(
        publicPlan(
          this.owned(
            req.automation,
            req.params.tenantId,
            kindSchema.parse(req.params.kind),
            req.params.id,
          ),
        ),
      ),
    );
    router.post(base + '/:id/execute', async (req, res) =>
      res
        .status(202)
        .json(
          await this.apply(
            req.automation,
            req.params.tenantId,
            kindSchema.parse(req.params.kind),
            req.params.id,
            req.body,
            req.get('Idempotency-Key'),
          ),
        ),
    );
  }
  registerReview(scoped) {
    const base = '/automation/operations/:kind/plans/:id';
    scoped.get(base, (req, res) =>
      res.json(
        this.review(req.tenant.id, kindSchema.parse(req.params.kind), req.params.id, req.user),
      ),
    );
    scoped.post(base + '/approve', (req, res) =>
      res.json(
        this.review(
          req.tenant.id,
          kindSchema.parse(req.params.kind),
          req.params.id,
          req.user,
          req.body,
        ),
      ),
    );
  }
}
