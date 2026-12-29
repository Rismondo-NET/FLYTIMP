import { registerMspManagement } from './msp-management-routes.js';
import { protectLastAdministrator } from './management-removal.js';
import {
  intuneConfigurationIntentSchema,
  intuneConfigurationSchema,
} from './intune-configuration.js';
import { effectiveSettings } from './profiles.js';
import { existingRecipe, recipeIdentity } from './reuse.js';
import { z } from 'zod';
import { jobNeedsAttention, jobAttentionState, jobAttentionResolutions } from './attention.js';
import { randomUUID } from 'node:crypto';
import { recipeSchema, defaults, ringsSchema } from './domain.js';
import { changePassword, endSessions } from './passwords.js';
import { digest } from './security.js';
import { cancelRollout, shownRollout } from './stage-check.js';
export const canAccess = (user, id) =>
  user.role === 'admin' || user.tenantIds?.includes('*') || user.tenantIds?.includes(id);
export const mspUser = (user) =>
  user.role === 'admin' || (user.role === 'operator' && user.tenantIds?.includes('*'));
const deny = (res) =>
  res.status(403).json({ error: 'Your operator role does not allow this action' });
export const adminOnly = (req, res, next) => (req.user.role === 'admin' ? next() : deny(res));
export const mspOnly = (req, res, next) => (mspUser(req.user) ? next() : deny(res));
const userPublic = ({ passwordHash, passwordOrigin, ...value }) => value;
const schemaHash = (recipe) => {
  const { profileName, ...configuration } = recipeSchema.parse(recipe);
  if (!configuration.profileSettings) delete configuration.profileSettings;
  return digest(JSON.stringify(configuration));
};
const itemSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(2000).default(''),
  libraryIds: z.array(z.string().min(1).max(150)).min(1).max(100),
});
const campaignSchema = z.object({
  appSetId: z.string().min(1),
  tenantIds: z.array(z.string().min(1)).min(1).max(200),
  stage: z.enum(['configure', 'build', 'publish', 'rollout']),
  overwrite: z.boolean().default(false),
  updatesOnly: z.boolean().default(true),
  automation: z.enum(['manual', 'build', 'publish']).default('manual'),
  assignmentMode: z.enum(['none', 'rings']).default('none'),
});
export function registerMsp(
  app,
  {
    store,
    dataDir,
    worker,
    catalogue,
    buildResponses,
    intuneConfiguration = worker.intuneConfiguration,
  },
) {
  if (
    typeof buildResponses?.job !== 'function' ||
    typeof buildResponses?.campaignTarget !== 'function'
  )
    throw new TypeError('registerMsp requires buildResponses from createBuildResponses()');
  const find = (kind, id) => {
    const obj = store.get(kind, id);
    if (!obj) throw Object.assign(new Error(`${kind} not found`), { status: 404 });
    return obj;
  };
  app.get('/api/users', adminOnly, (_req, res) => res.json(store.all('user').map(userPublic)));
  const userSchema = z.object({
    username: z.string().regex(/^[a-zA-Z0-9._-]{3,50}$/),
    name: z.string().min(1).max(100),
    role: z.enum(['admin', 'operator', 'viewer']),
    tenantIds: z.array(z.string()).default([]),
    portalOnly: z.boolean().optional(),
    password: z.string().optional(),
    disabled: z.boolean().default(false),
  });
  const saveUser = (req, res) => {
    const body = userSchema.parse(req.body),
      id = body.username.toLowerCase(),
      old = req.params.id ? find('user', req.params.id) : null;
    if (old && old.id !== id) throw new Error('Username cannot change');
    if (!old && store.get('user', id)) throw new Error('Username already exists');
    if (!old && id.startsWith('idp-'))
      throw new Error('This username prefix is reserved for identity provider accounts');
    if (
      old?.providerId &&
      (body.password ||
        body.role !== old.role ||
        JSON.stringify(body.tenantIds) !== JSON.stringify(old.tenantIds))
    )
      throw new Error(
        'Manage federated roles and customer access in the identity provider settings',
      );
    if (!old && !body.password) throw new Error('New operators require a password');
    if (id === 'admin' && (body.disabled || body.role !== 'admin'))
      throw new Error('The recovery administrator must stay enabled');
    if (id === req.user.id && body.disabled) throw new Error('You cannot disable your own account');
    if (body.tenantIds.some((t) => t !== '*' && !store.get('tenant', t)))
      throw new Error('Unknown customer access assignment');
    if (body.role !== 'admin' && !body.tenantIds.length)
      throw new Error('Select at least one customer or grant all-customer access');
    body.portalOnly = body.portalOnly ?? old?.portalOnly ?? false;
    if (body.portalOnly && (body.role !== 'viewer' || body.tenantIds.includes('*')))
      throw new Error('Customer portal access requires Viewer and explicit customers');
    const { password, username, ...data } = body;
    const replacement = { ...old, ...data, id },
      keepSession = req.session.id;
    const alongside = () => {
      protectLastAdministrator(store, old, replacement);
      store.audit(req.user.id, '', 'operator.updated', {
        id,
        role: body.role,
        disabled: body.disabled,
      });
    };
    const user =
      password === undefined
        ? store.transaction(() => {
            alongside();
            endSessions(store, id, keepSession);
            return store.put('user', replacement);
          })
        : changePassword(store, dataDir, replacement, password, {
            actor: req.user.id,
            keepSession,
            alongside,
          });
    res.json(userPublic(user));
  };
  app.post('/api/users', adminOnly, saveUser);
  app.put('/api/users/:id', adminOnly, saveUser);
  app.delete('/api/users/:id', adminOnly, (req, res) => {
    const data = z
      .object({ confirmUsername: z.string(), expectedUpdatedAt: z.string() })
      .strict()
      .parse(req.body);
    store.transaction(() => {
      const user = find('user', req.params.id);
      if (data.confirmUsername !== user.id)
        throw new Error('Enter the exact username to confirm deletion');
      if (data.expectedUpdatedAt !== user.updatedAt)
        throw Object.assign(Error('Operator changed. Reload before deleting.'), { status: 409 });
      protectLastAdministrator(store, user, null);
      if (user.id === 'admin') throw new Error('The recovery administrator cannot be deleted');
      if (user.id === req.user.id) throw new Error('You cannot delete your own account');
      if (user.providerId && user.providerId !== 'local')
        throw new Error(
          'Disable this federated account and remove its identity-provider access rule; deleting it would allow it to be recreated at sign-in',
        );
      for (const session of store.all('session'))
        if ((session.userId || 'admin') === user.id) store.remove('session', session.id);
      store.remove('user', user.id);
      store.audit(req.user.id, '', 'operator.deleted', { id: user.id });
    });
    res.json({ deleted: true });
  });
  app.get('/api/catalogue', (req, res) => {
    const query = z
      .object({
        q: z.string().max(200).default(''),
        provider: z.enum(['all', 'evergreen', 'winget']).default('all'),
        readiness: z.enum(['all', 'configured', 'template']).default('all'),
        sort: z.enum(['recommended', 'name', 'name-desc']).default('recommended'),
        offset: z.coerce.number().int().min(0).max(50000).default(0),
        limit: z.coerce.number().int().min(1).max(100).default(48),
        grouped: z
          .literal('1')
          .optional()
          .transform((value) => value === '1'),
      })
      .parse(req.query);
    res.json(catalogue.search(query));
  });
  app.get('/api/catalogue/:provider/:id/variants', async (req, res) =>
    res.json(
      await catalogue.variants(
        z.enum(['evergreen', 'winget']).parse(req.params.provider),
        req.params.id,
        z.enum(['auto', 'x64', 'x86', 'arm64']).default('auto').parse(req.query.architecture),
        {
          context: z.enum(['system', 'user']).default('system').parse(req.query.context),
          allowStale: true,
        },
      ),
    ),
  );
  app.post('/api/catalogue/sync', mspOnly, (req, res) => {
    if (!catalogue.syncing)
      catalogue
        .sync()
        .then(() => store.audit(req.user.id, '', 'catalogue.synced', catalogue.status().counts))
        .catch((e) => store.audit(req.user.id, '', 'catalogue.failed', { error: e.message }));
    res.status(202).json(catalogue.status());
  });
  registerMspManagement(app, { store, worker, mspOnly, canAccess, buildResponses });
  app.post('/api/campaigns/:id/cancel', mspOnly, (req, res) => {
    const c = find('campaign', req.params.id);
    for (const t of c.targets)
      if (!canAccess(req.user, t.tenantId)) throw new Error('Customer outside your access scope');
    store.put('campaign', { ...c, status: 'cancelled' });
    for (const job of store.all('job'))
      if (job.payload.campaignId === c.id && job.status === 'queued')
        store.put('job', { ...job, status: 'cancelled' });
    for (const r of store.all('rollout'))
      if (r.campaignId === c.id && ['active', 'paused'].includes(r.status))
        store.transaction(() => cancelRollout(store, r, req.user.id));
    store.audit(req.user.id, '', 'campaign.cancelled', { id: c.id });
    res.json({ ok: true });
  });
  app.get('/api/msp', (req, res) => {
    // Reuse only during this response; each visible customer's targets are parsed once.
    const targetsByTenant = new Map();
    const campaignTargets = (tenantId) => {
      if (!targetsByTenant.has(tenantId))
        targetsByTenant.set(tenantId, store.all('campaignTarget', tenantId));
      return targetsByTenant.get(tenantId);
    };
    const visible = store.all('tenant').filter((t) => canAccess(req.user, t.id));
    const visibleById = new Map(visible.map((tenant) => [tenant.id, tenant]));
    const jobs = store.overviews('job').filter((j) => canAccess(req.user, j.tenantId)),
      rollouts = store.all('rollout').filter((r) => canAccess(req.user, r.tenantId)),
      resolutions = jobAttentionResolutions(jobs, store);
    const failedByTenant = new Map();
    for (const job of jobs)
      if (jobNeedsAttention(job, resolutions, visibleById.get(job.tenantId)))
        failedByTenant.set(job.tenantId, (failedByTenant.get(job.tenantId) || 0) + 1);
    const customers = visible.map((t) => ({
      id: t.id,
      name: t.name,
      directoryId: t.directoryId,
      connectionStatus: t.connectionStatus,
      connectionError: t.connectionError,
      connectionCheckedAt: t.connectionCheckedAt,
      apps: store.count('recipe', t.id),
      packages: store.overviews('build', t.id).filter((b) => !b.artifactsDeletedAt).length,
      published: store.all('publication', t.id).filter((p) => !p.deletedAt).length,
      automated: store.all('subscription', t.id).filter((s) => s.enabled).length,
      failed: failedByTenant.get(t.id) || 0,
      ringCount: store.get('ringTemplate', t.id)?.rings.length || 0,
      enrollments: store.all('enrollment', t.id),
    }));
    const campaigns = store
      .all('campaign')
      .map((c) => ({
        id: c.id,
        appSetName: c.appSetName,
        stage: c.input.stage,
        actor: c.actor,
        status: c.status,
        createdAt: c.createdAt,
        targets: c.targets
          .filter((t) => canAccess(req.user, t.tenantId))
          .map((t) => {
            const history = jobs.filter(
                (j) => j.payload?.campaignId === c.id && j.payload?.targetId === t.id,
              ),
              last = history.at(-1),
              rollout = rollouts.find(
                (r) =>
                  r.campaignId === c.id && r.recipeId === t.recipeId && r.tenantId === t.tenantId,
              );
            const durable = c.managed
              ? campaignTargets(t.tenantId).find(
                  (x) => x.campaignId === c.id && x.targetId === t.id,
                )
              : null;
            return {
              id: t.id,
              tenantId: t.tenantId,
              customerName: t.customerName,
              name: t.recipe.name,
              action: t.action,
              status:
                durable?.status ||
                (c.managed
                  ? 'not selected'
                  : c.status === 'cancelled'
                    ? 'cancelled'
                    : rollout
                      ? rollout.status
                      : last?.status || 'configured'),
              step: durable?.step || (rollout ? 'rings' : last?.kind || 'configuration'),
              error: durable?.error || last?.error,
              jobId: last?.id,
              rolloutId: rollout?.id,
            };
          }),
      }))
      .filter((c) => c.targets.length);
    const recentJobs = jobs.slice(-100);
    const namesByTenant = new Map(
      [...new Set(recentJobs.map((job) => job.tenantId))]
        .filter((tenant) => typeof tenant === 'string')
        .map((tenant) => [tenant, store.recipeNames(tenant)]),
    );
    res.json({
      customers,
      campaigns,
      jobs: recentJobs.map(({ payload, ...j }) => ({
        ...buildResponses.job(j),
        ...jobAttentionState({ ...j, payload }, resolutions, visibleById.get(j.tenantId)),
        recipeId: payload?.recipeId,
        application: namesByTenant.get(j.tenantId)?.get(payload?.recipeId) || 'Application',
        campaignId: payload?.campaignId,
      })),
      rollouts: rollouts.map((r) => shownRollout(r, visibleById.get(r.tenantId)?.directoryId)),
      catalogue: catalogue.status(),
      counts: {
        customers: customers.filter((t) => t.id !== 'local').length,
        apps: customers.reduce((a, t) => a + t.apps, 0),
        published: customers.reduce((a, t) => a + t.published, 0),
        queued: jobs.filter((j) => ['queued', 'running'].includes(j.status)).length,
        failed: [...failedByTenant.values()].reduce((count, failed) => count + failed, 0),
      },
    });
  });
}
