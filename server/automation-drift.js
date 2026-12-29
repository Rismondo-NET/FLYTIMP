import { z } from 'zod';
import { revision, referenceFields } from './portable-profiles.js';
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const opaque = (key) =>
  /^profile[:.]/.test(String(key || ''))
    ? !['installerPolicy', 'installerArchitecture', 'updaterControl'].includes(
        String(key).replace(/^profile[:.]/, ''),
      )
    : referenceFields.some((candidate) => candidate === String(key || ''));
function redact(value, key = '') {
  if (opaque(key) && value !== null && value !== undefined)
    return { redacted: true, sha256: revision(value) };
  if (Array.isArray(value)) return value.map((v) => redact(v));
  if (value && typeof value === 'object') {
    const hide = opaque(value.key);
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        hide && ['value', 'before', 'after', 'desired', 'observed', 'live'].includes(k)
          ? { redacted: true, sha256: revision(v) }
          : redact(v, k),
      ]),
    );
  }
  return value;
}
export class AutomationDrift {
  constructor(api) {
    this.api = api;
    this.store = api.store;
    this.pending = new Set();
  }
  service() {
    const value = this.api.desiredState || this.api.worker?.desiredConfiguration;
    if (!value) fail('Desired configuration service is not available', 503);
    return value;
  }
  tenant(context, id, action) {
    return this.api.tenant(context, id, action);
  }
  async inspect(context, tenantId, appId) {
    const tenant = this.tenant(context, tenantId, 'drift:read'),
      value = await this.service().inspect(tenant, appId, context.actor);
    this.tenant(context, tenantId, 'drift:read');
    return redact(value);
  }
  view(context, tenantId, appId) {
    return redact(this.service().view(this.tenant(context, tenantId, 'drift:read'), appId));
  }
  export(context, tenantId, appId) {
    return this.service().exportPortable(this.tenant(context, tenantId, 'drift:read'), appId);
  }
  async preview(context, tenantId, appId, input, key, portable = false) {
    const tenant = this.tenant(context, tenantId, 'drift:plan');
    if (typeof key !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(key))
      fail('Supply an Idempotency-Key', 400);
    const id = revision([context.identityId, tenantId, key]),
      requestHash = revision([appId, input, portable]),
      old = this.store.get('automationDriftRequest', id, tenantId);
    if (old) {
      if (old.requestHash !== requestHash)
        fail('Idempotency key conflicts with an earlier request');
      if (old.planId) return this.plan(context, tenantId, old.planId, 'drift:plan');
      fail(
        'An earlier planning attempt has an uncertain result. Inspect existing plans before using a new key',
      );
    }
    this.store.put('automationDriftRequest', {
      id,
      tenantId,
      identityId: context.identityId,
      requestHash,
      status: 'planning',
    });
    try {
      const service = this.service(),
        plan = await (portable
          ? service.previewPortable(tenant, appId, input, context.actor)
          : service.preview(tenant, appId, input, context.actor));
      this.tenant(context, tenantId, 'drift:plan');
      const value = this.store.put('automationDriftPlan', {
        id: plan.id,
        tenantId,
        appId,
        identityId: context.identityId,
        generation: context.generation,
        actor: context.actor,
        expectedDirectoryId: tenant.directoryId || null,
        createdAt: new Date(this.api.now()).toISOString(),
        reviewRevision: plan.revision,
        reviewDigest: revision(plan),
        status: 'planned',
      });
      this.store.put('automationDriftRequest', {
        ...this.store.get('automationDriftRequest', id, tenantId),
        status: 'planned',
        planId: plan.id,
      });
      return {
        ...redact(plan),
        automation: {
          reviewDigest: value.reviewDigest,
          expectedDirectoryId: value.expectedDirectoryId,
        },
      };
    } catch (error) {
      this.store.put('automationDriftRequest', {
        ...this.store.get('automationDriftRequest', id, tenantId),
        status: 'failed',
      });
      throw error;
    }
  }
  assertWrite(plan) {
    const binding = this.store.get('automationDriftPlan', plan.id);
    if (!binding) {
      if (String(plan.actor || '').startsWith('automation:'))
        fail('Automation plan authorization binding is missing');
      return;
    }
    const tenant = this.tenant(
      { identityId: binding.identityId, generation: binding.generation, actor: binding.actor },
      binding.tenantId,
      'drift:apply',
    );
    if ((tenant.directoryId || null) !== binding.expectedDirectoryId)
      fail('Customer directory changed');
    if (plan.expiresAt && Date.parse(plan.expiresAt) <= this.api.now())
      fail('Reviewed drift plan expired');
  }
  binding(context, tenantId, id, action) {
    this.tenant(context, tenantId, action);
    const binding = this.store.get('automationDriftPlan', id, tenantId);
    if (
      !binding ||
      binding.identityId !== context.identityId ||
      binding.generation !== context.generation
    )
      fail('Plan not found', 404);
    return binding;
  }
  plan(context, tenantId, id, action = 'drift:read') {
    const binding = this.binding(context, tenantId, id, action),
      tenant = this.tenant(context, tenantId, action),
      plan = this.service()
        .view(tenant, binding.appId)
        .plans.find((p) => p.id === id);
    if (!plan) fail('Plan not found', 404);
    return {
      ...redact(plan),
      automation: {
        reviewDigest: binding.reviewDigest,
        expectedDirectoryId: binding.expectedDirectoryId,
      },
    };
  }
  start(context, tenantId, id, input, key) {
    const body = z
        .object({
          revision: z.string(),
          reviewDigest: z.string(),
          expectedDirectoryId: z.string().nullable(),
        })
        .strict()
        .parse(input),
      binding = this.binding(context, tenantId, id, 'drift:apply');
    if (
      body.reviewDigest !== binding.reviewDigest ||
      body.expectedDirectoryId !== binding.expectedDirectoryId ||
      body.revision !== binding.reviewRevision
    )
      fail('Reviewed drift plan changed');
    return this.api.idempotent(context, tenantId, 'drift-execute:' + id, key, body, () => {
      const existing = this.store.get('automationDriftExecution', id, tenantId);
      if (existing)
        return {
          id,
          kind: 'desired-configuration',
          status: this.plan(context, tenantId, id, 'drift:apply').status,
        };
      this.assertWrite({ id });
      const plan = this.service().start(
        this.tenant(context, tenantId, 'drift:apply'),
        id,
        { revision: body.revision },
        context.actor,
      );
      this.store.put('automationDriftExecution', {
        id,
        tenantId,
        identityId: context.identityId,
        requestedAt: new Date(this.api.now()).toISOString(),
      });
      return { id, kind: 'desired-configuration', status: plan.status };
    });
  }
  job(context, tenantId, id) {
    const plan = this.plan(context, tenantId, id, 'jobs:read');
    return {
      id: plan.id,
      kind: 'desired-configuration',
      status: plan.status,
      steps: plan.steps,
      error: plan.error,
      completedAt: plan.completedAt,
    };
  }
}
export function registerAutomationDrift(router, service) {
  router.get('/customers/:tenantId/deployments/:appId/drift', (req, res) =>
    res.json(service.view(req.automation, req.params.tenantId, req.params.appId)),
  );
  router.post('/customers/:tenantId/deployments/:appId/drift/inspect', async (req, res) =>
    res.json(await service.inspect(req.automation, req.params.tenantId, req.params.appId)),
  );
  router.get('/customers/:tenantId/deployments/:appId/desired/export', (req, res) =>
    res.json(service.export(req.automation, req.params.tenantId, req.params.appId)),
  );
  for (const [path, portable] of [
    ['drift-plans', false],
    ['desired-import-plans', true],
  ])
    router.post('/customers/:tenantId/deployments/:appId/' + path, async (req, res) =>
      res
        .status(201)
        .json(
          await service.preview(
            req.automation,
            req.params.tenantId,
            req.params.appId,
            req.body,
            req.get('Idempotency-Key'),
            portable,
          ),
        ),
    );
  router.get('/customers/:tenantId/drift-plans/:id', (req, res) =>
    res.json(service.plan(req.automation, req.params.tenantId, req.params.id)),
  );
  router.post('/customers/:tenantId/drift-plans/:id/execute', (req, res) =>
    res
      .status(202)
      .json(
        service.start(
          req.automation,
          req.params.tenantId,
          req.params.id,
          req.body,
          req.get('Idempotency-Key'),
        ),
      ),
  );
  router.get('/customers/:tenantId/drift-jobs/:id', (req, res) =>
    res.json(service.job(req.automation, req.params.tenantId, req.params.id)),
  );
}
