import { randomUUID, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { z } from 'zod';
import { customerTagsSchema } from './customer-tags.js';
/** Actions that apply to the whole installation rather than to a customer. */
export const platformActions = /** @type {const} */ ([
  'platform:read',
  'platform-updates:write',
  'platform-certificate:read',
  'platform-certificate:write',
]);
/** @param {string} action */
const isPlatformAction = (action) =>
  /** @type {readonly string[]} */ (platformActions).includes(action);
export const automationActions = /** @type {const} */ ([
  'profiles:read',
  'profiles:plan',
  'profiles:apply',
  'drift:read',
  'drift:plan',
  'drift:apply',
  'jobs:read',
  'package-jobs:read',
  'reporting:read',
  'risk:read',
  'update-health:read',
  'inventory:read',
  'builds:write',
  'publishes:write',
  'rings:write',
  'campaigns:write',
  ...platformActions,
]);
const fail = (message, status = 403) => {
  throw Object.assign(Error(message), { status });
};
const hash = (value) => createHash('sha256').update(value).digest();
const inputSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    tenantIds: z.array(z.string().min(1).max(150)).max(200).default([]),
    customerTags: customerTagsSchema.optional(),
    actions: z.array(z.enum(automationActions)).min(1).max(automationActions.length),
    // null means the credential never expires. It must be sent, so a forgotten field cannot grant it.
    expiresAt: z.string().datetime().nullable(),
    requestsPerMinute: z.number().int().min(1).max(600).default(120),
  })
  .strict()
  .superRefine((data, context) => {
    const platformOnly = data.actions.every((action) => isPlatformAction(action));
    if (!platformOnly && !data.tenantIds.length)
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['tenantIds'],
        message: 'Select at least one customer for customer actions',
      });
  });
const scopeTagsInput = z
  .object({
    expectedDirectoryId: z.string().nullable(),
    automationScopeTags: customerTagsSchema,
  })
  .strict();
const scopeTagsView = (tenant) => ({
  id: tenant.id,
  directoryId: tenant.directoryId || null,
  automationScopeTags: tenant.automationScopeTags || [],
});
/** Anything except an explicit null or a readable future date counts as expired. */
export const identityExpired = (row, now) =>
  row.expiresAt !== null && !(Date.parse(row.expiresAt) > now);
export const publicIdentity = (row) => {
  const { secretHash, ...safe } = row;
  return safe;
};
export class AutomationIdentities {
  constructor(store, { now = store.now } = {}) {
    this.store = store;
    this.now = now;
    this.attempts = new Map();
    this.attemptSweepAt = 0;
  }
  list() {
    return this.store.all('automationIdentity').map((row) => {
      const used = this.store.get('automationRate', row.id);
      return {
        ...publicIdentity(row),
        // Requests are counted per minute, so the last use is known to the minute.
        lastUsedAt: used ? new Date(used.window * 60000).toISOString() : null,
      };
    });
  }
  create(input, actor) {
    const data = inputSchema.parse(input),
      now = this.now();
    // Platform actions grant no customer access, so a customer selection must not list customers.
    if (data.actions.every((action) => isPlatformAction(action))) {
      data.tenantIds = [];
      delete data.customerTags;
    }
    if (
      identityExpired(data, now) ||
      (data.expiresAt && Date.parse(data.expiresAt) > now + 366 * 86400000)
    )
      fail('Choose an expiry within the next 366 days, or no expiry', 400);
    const dynamic = data.tenantIds.includes('*');
    if ((dynamic && data.tenantIds.length !== 1) || (!dynamic && data.customerTags?.length))
      fail('Use either explicit customers or the MSP customer selector', 400);
    const customers = (
      dynamic ? this.store.all('tenant').map((tenant) => tenant.id) : [...new Set(data.tenantIds)]
    ).map((id) => {
      const t = this.store.get('tenant', id);
      if (!t) fail('Customer not found', 404);
      return { tenantId: id, directoryId: t.directoryId || null };
    });
    if (this.store.all('automationIdentity').filter((r) => !r.revokedAt).length >= 200)
      fail('Revoke an existing identity before adding another', 409);
    const id = randomUUID(),
      secret = randomBytes(32).toString('base64url'),
      token = 'pfa_' + id + '.' + secret;
    const identity = this.store.put('automationIdentity', {
      id,
      name: data.name,
      customers,
      ...(dynamic
        ? {
            customerScope: data.customerTags?.length ? 'tags' : 'all',
            customerTags: data.customerTags || [],
          }
        : {}),
      actions: [...new Set(data.actions)],
      expiresAt: data.expiresAt,
      requestsPerMinute: data.requestsPerMinute,
      secretHash: hash(token).toString('hex'),
      generation: 1,
      createdBy: actor,
      createdAt: new Date(now).toISOString(),
    });
    this.store.audit(actor, '', 'automation.identity.created', {
      identityId: id,
      customers: customers.map((c) => c.tenantId),
      customerScope: identity.customerScope || 'explicit',
      customerTags: identity.customerTags || [],
      actions: identity.actions,
      expiresAt: identity.expiresAt,
    });
    return { identity: publicIdentity(identity), token };
  }
  revoke(id, actor) {
    const old = this.store.get('automationIdentity', id);
    if (!old) fail('Identity not found', 404);
    if (old.revokedAt) return publicIdentity(old);
    const identity = this.store.put('automationIdentity', {
      ...old,
      generation: old.generation + 1,
      revokedAt: new Date(this.now()).toISOString(),
      revokedBy: actor,
    });
    this.store.audit(actor, '', 'automation.identity.revoked', { identityId: id });
    return publicIdentity(identity);
  }
  /** Removes the entry of a credential that no longer works. The audit history stays. */
  remove(id, actor) {
    this.store.transaction(() => {
      const row = this.store.get('automationIdentity', id);
      if (!row) fail('Identity not found', 404);
      if (!row.revokedAt && !identityExpired(row, this.now()))
        fail('Revoke this credential before deleting it', 409);
      this.store.remove('automationIdentity', id);
      this.store.remove('automationRate', id);
      this.store.audit(actor, '', 'automation.identity.deleted', {
        identityId: id,
        name: row.name,
      });
    });
    return { deleted: id };
  }
  preRate(ip) {
    const now = this.now();
    if (now >= this.attemptSweepAt) {
      for (const [id, v] of this.attempts) if (v.until <= now) this.attempts.delete(id);
      this.attemptSweepAt = now + 60000;
    }
    const key = String(ip || 'unknown');
    if (this.attempts.get(key)?.until <= now) this.attempts.delete(key);
    const v = this.attempts.get(key) || { count: 0, until: now + 60000 };
    if (v.count >= 300) fail('Automation rate limit exceeded', 429);
    // Fixed expiry windows follow insertion order, so capacity evicts expired then oldest clients.
    if (!this.attempts.has(key) && this.attempts.size >= 10000)
      this.attempts.delete(this.attempts.keys().next().value);
    v.count++;
    this.attempts.set(key, v);
  }
  authenticate(req) {
    this.preRate(req.ip);
    if (!req.secure && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip))
      fail('Automation requires HTTPS');
    const header = req.headers.authorization;
    if (typeof header !== 'string' || header.length > 200)
      fail('An automation bearer credential is required', 401);
    const match = header.match(/^Bearer (pfa_([a-f0-9-]{36})\.[A-Za-z0-9_-]{43})$/);
    if (!match) fail('Invalid automation credential', 401);
    const row = this.store.get('automationIdentity', match[2]),
      expected = Buffer.from(row?.secretHash || '0'.repeat(64), 'hex');
    if (
      !timingSafeEqual(hash(match[1]), expected) ||
      !row ||
      row.revokedAt ||
      identityExpired(row, this.now())
    )
      fail('Invalid or expired automation credential', 401);
    const window = Math.floor(this.now() / 60000),
      rate = this.store.get('automationRate', row.id),
      count = rate?.window === window ? rate.count : 0;
    if (count >= row.requestsPerMinute) fail('Automation rate limit exceeded', 429);
    this.store.put('automationRate', { id: row.id, window, count: count + 1 });
    return { identityId: row.id, generation: row.generation, actor: 'automation:' + row.id };
  }
  working(context) {
    const row = this.store.get('automationIdentity', context.identityId);
    return row &&
      !row.revokedAt &&
      row.generation === context.generation &&
      !identityExpired(row, this.now())
      ? row
      : undefined;
  }
  active(context) {
    return this.working(context) || fail('Automation authorization was revoked or expired', 401);
  }
  /** The credential behind a stored request while it may still act for this customer. Reads only:
   * `authorize` decides, and can bind a customer. */
  requester(context, tenant, action) {
    const row = this.working(context);
    if (!row?.actions.includes(action) || !this.customerAccess(row, tenant)) return undefined;
    const customer = row.customers.find((c) => c.tenantId === tenant.id);
    return !customer || customer.directoryId === (tenant.directoryId || null) ? row : undefined;
  }
  customerAccess(row, tenant) {
    if (!tenant) return false;
    if (row.customerScope === 'all') return true;
    if (row.customerScope === 'tags')
      return row.customerTags?.some((tag) => tenant.automationScopeTags?.includes(tag)) || false;
    return row.customers.some((customer) => customer.tenantId === tenant.id);
  }
  scopeTags(tenantId) {
    const tenant = this.store.get('tenant', tenantId);
    if (!tenant) fail('Customer not found', 404);
    return scopeTagsView(tenant);
  }
  saveScopeTags(tenantId, input, actor) {
    const { expectedDirectoryId, automationScopeTags } = scopeTagsInput.parse(input);
    return this.store.transaction(() => {
      const tenant = this.store.get('tenant', tenantId);
      if (!tenant) fail('Customer not found', 404);
      const previous = scopeTagsView(tenant);
      if (previous.directoryId !== expectedDirectoryId) fail('Customer directory changed', 409);
      if (JSON.stringify(previous.automationScopeTags) === JSON.stringify(automationScopeTags))
        return previous;
      const updated = { ...tenant, automationScopeTags };
      const now = this.now();
      const affectedIdentityIds = this.store
        .all('automationIdentity')
        .filter(
          (row) =>
            row.customerScope === 'tags' &&
            !row.revokedAt &&
            !identityExpired(row, now) &&
            this.customerAccess(row, tenant) !== this.customerAccess(row, updated),
        )
        .map((row) => row.id)
        .sort();
      this.store.put('tenant', updated);
      this.store.audit(actor, tenantId, 'automation.scope.changed', {
        before: previous.automationScopeTags,
        after: automationScopeTags,
        affectedIdentityIds,
      });
      return scopeTagsView(updated);
    });
  }
  customers(context) {
    const row = this.active(context);
    return this.store.all('tenant').filter((tenant) => {
      const binding = row.customers.find((customer) => customer.tenantId === tenant.id);
      return (
        this.customerAccess(row, tenant) &&
        (!binding || binding.directoryId === (tenant.directoryId || null))
      );
    });
  }
  authorizePlatform(context, action) {
    const row = this.active(context);
    if (!platformActions.includes(action) || !row.actions.includes(action))
      fail('Credential does not allow this action');
    return row;
  }
  authorize(context, tenantId, action) {
    const row = this.active(context);
    if (!row.actions.includes(action)) fail('Credential does not allow this action');
    const customer = row.customers.find((c) => c.tenantId === tenantId),
      tenant = this.store.get('tenant', tenantId);
    if (!this.customerAccess(row, tenant)) fail('Customer not found', 404);
    if (!customer && row.customerScope) {
      const directoryId = tenant.directoryId || null;
      const bind = () => {
        this.store.put('automationIdentity', {
          ...row,
          customers: [...row.customers, { tenantId, directoryId }],
        });
        this.store.audit(context.actor, tenantId, 'automation.identity.bound', {
          identityId: row.id,
          directoryId,
          customerScope: row.customerScope,
        });
      };
      if (this.store.db.isTransaction) bind();
      else this.store.transaction(bind);
      return tenant;
    }
    if (!customer || customer.directoryId !== (tenant.directoryId || null))
      fail('Customer directory changed; create a newly reviewed credential', 409);
    return tenant;
  }
}
export function registerAutomationIdentities(app, identities) {
  const admin = (req, res, next) => {
    if (req.user?.role !== 'admin' || req.user.portalOnly)
      return res.status(403).json({ error: 'Administrator access is required' });
    next();
  };
  app.get('/api/automation-identities', admin, (_req, res) =>
    res.json({ identities: identities.list(), actions: automationActions }),
  );
  app.post('/api/automation-identities', admin, (req, res) =>
    res.status(201).json(identities.create(req.body, req.user.id)),
  );
  app.delete('/api/automation-identities/:id', admin, (req, res) =>
    res.json(identities.revoke(req.params.id, req.user.id)),
  );
  app.delete('/api/automation-identities/:id/entry', admin, (req, res) =>
    res.json(identities.remove(req.params.id, req.user.id)),
  );
  const tags = '/api/automation/scope/customers/:tenantId/tags';
  app.get(tags, admin, (req, res) => res.json(identities.scopeTags(req.params.tenantId)));
  app.put(tags, admin, (req, res) =>
    res.json(identities.saveScopeTags(req.params.tenantId, req.body, req.user.id)),
  );
}
