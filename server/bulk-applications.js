import { assertUserInstallDestinations } from './installation-context.js';
import { isAssignmentSweep } from './assignment-sweep-selection.js';
import { jobAttentionResolutions } from './attention.js';
// Bulk actions and saved views for the Applications list. Every action is the same operation the
// application page performs, applied to a reviewed selection, with one result per application.
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { policyModes, uploadChoices } from './update-policy.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
/** @type {['pause', 'resume', 'check', 'retry', 'policy']} */
export const bulkActions = ['pause', 'resume', 'check', 'retry', 'policy'];
const viewSchema = z
  .object({
    query: z.string().max(200).default(''),
    source: z.string().max(40).default('all'),
    automation: z.string().max(40).default('all'),
    sort: z.string().max(40).default('name'),
    columns: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{0,39}$/))
      .max(32)
      .optional(),
  })
  .strict();
export const savedViewSchema = z
  .object({ name: z.string().trim().min(1).max(60), view: viewSchema })
  .strict();
const retryable = (j, resolutions) =>
  !isAssignmentSweep(j) &&
  ['failed', 'interrupted'].includes(j.status) &&
  !j.dismissedAt &&
  !resolutions.has(j.id) &&
  !j.payload?.guidedId &&
  !j.payload?.managedCampaign &&
  !j.payload?.mspBulkTargetId;
const currentReviewSchema = z
  .object({
    recipeId: z.string().min(1).max(200),
    expectedUpdatedAt: z.string().nullable(),
    deploymentScope: z.enum(['all', 'selected']).default('selected'),
    sourcesRevision: z.string().max(200).optional(),
    sourcePublicationId: z.string().min(1).max(200).optional(),
    inheritanceRevision: z.string().min(1).max(200).optional(),
    behavior: z.enum(['preserve', 'updateOnly']).optional(),
    retirePrevious: z.boolean().optional(),
    supersedePrevious: z.boolean().optional(),
    keepTiming: z.boolean().optional(),
  })
  .strict();

export class BulkApplications {
  constructor(store, { updatePolicies, worker, retryJob }) {
    this.store = store;
    this.updatePolicies = updatePolicies;
    this.worker = worker;
    this.retryJob = retryJob;
  }
  async run(tenant, input, actor) {
    const data = z
      .object({
        action: z.enum(bulkActions),
        recipeIds: z.array(z.string().min(1).max(200)).min(1).max(100),
        mode: z.enum(policyModes).optional(),
        uploadAs: z.enum(uploadChoices).default('follow'),
        currentReviews: z.array(currentReviewSchema).max(100).default([]),
      })
      .strict()
      .parse(input);
    if (data.action === 'policy' && !data.mode) fail('Choose the update policy to apply.', 400);
    if (data.action === 'policy' && data.mode === 'current' && !data.currentReviews.length)
      fail('Review each application’s assignments before applying Keep up to date.', 400);
    const currentReviews = new Map(
      data.currentReviews.map(({ recipeId, ...review }) => [recipeId, review]),
    );
    if (
      currentReviews.size !== data.currentReviews.length ||
      [...currentReviews.keys()].some((id) => !data.recipeIds.includes(id)) ||
      (currentReviews.size && (data.action !== 'policy' || data.mode !== 'current'))
    )
      fail('Supply one assignment review per selected Keep up to date application.', 400);
    const jobs = data.action === 'retry' ? this.store.all('job', tenant.id) : [],
      resolutions = jobAttentionResolutions(jobs, this.store),
      retryJobs = jobs.filter((j) => retryable(j, resolutions));
    if (data.action !== 'pause' && !(data.action === 'policy' && data.mode === 'off'))
      assertUserInstallDestinations(
        this.store,
        data.recipeIds.flatMap((recipeId) => [
          { tenantId: tenant.id, recipeId },
          ...(data.action === 'retry'
            ? retryJobs
                .filter((j) => j.payload?.recipeId === recipeId)
                .map((j) => ({ ...j.payload, tenantId: tenant.id }))
            : []),
        ]),
      );
    /**
     * @type {{recipeId: string, ok: boolean, error?: string, name?: string, skipped?: boolean, message?: string, jobId?: string}[]}
     */
    const results = [];
    for (const recipeId of [...new Set(data.recipeIds)]) {
      const recipe = this.store.get('recipe', recipeId, tenant.id);
      if (!recipe) {
        results.push({ recipeId, ok: false, error: 'Application not found in this customer' });
        continue;
      }
      const name =
        recipe.name +
        (recipe.profileName && recipe.profileName !== 'Default' ? ' · ' + recipe.profileName : '');
      try {
        results.push({
          recipeId,
          name,
          ...(await this.apply(
            tenant,
            recipe,
            data,
            actor,
            retryJobs,
            currentReviews.get(recipeId),
          )),
        });
      } catch (error) {
        results.push({ recipeId, name, ok: false, error: error.message });
      }
    }
    const changed = results.filter((r) => r.ok && !r.skipped).length;
    this.store.audit(actor, tenant.id, 'applications.bulk', {
      action: data.action,
      mode: data.mode,
      requested: data.recipeIds.length,
      changed,
      failed: results.filter((r) => !r.ok).length,
    });
    return { action: data.action, results, changed, failed: results.filter((r) => !r.ok).length };
  }
  async apply(tenant, recipe, data, actor, retryJobs, currentReview) {
    const sub = this.store.get('subscription', `${tenant.id}:${recipe.id}`);
    if (data.action === 'pause' || data.action === 'resume') {
      const paused = data.action === 'pause';
      if (!sub?.enabled)
        return { ok: false, error: 'Automatic updates are off for this application.' };
      if (!!sub.paused === paused)
        return { ok: true, skipped: true, message: paused ? 'Already paused' : 'Already updating' };
      this.updatePolicies.pause(
        tenant,
        recipe.id,
        { paused, expectedUpdatedAt: sub.updatedAt || null },
        actor,
      );
      return { ok: true, message: paused ? 'Updates paused' : 'Updates resumed' };
    }
    if (data.action === 'check') {
      const job = this.worker.queueDiscovery(tenant.id, recipe.id, {}, 'operator');
      return {
        ok: true,
        message: job?.message || 'Checking for a new version',
        jobId: job?.id,
        ...(job?.notBefore && job.waitReason
          ? { notBefore: job.notBefore, waitReason: job.waitReason }
          : {}),
      };
    }
    if (data.action === 'retry') {
      const job = retryJobs
        .filter((j) => j.payload?.recipeId === recipe.id)
        .sort((a, b) =>
          String(b.finishedAt || b.createdAt).localeCompare(String(a.finishedAt || a.createdAt)),
        )[0];
      if (!job) return { ok: true, skipped: true, message: 'Nothing to retry' };
      const fresh = await this.retryJob(tenant, { id: actor }, job);
      return { ok: true, message: 'Retried the last failed ' + job.kind, jobId: fresh?.id };
    }
    if (data.mode === 'current' && !currentReview)
      fail('Review this application’s assignments before applying Keep up to date.', 400);
    const saved = await this.updatePolicies.save(
      tenant,
      recipe.id,
      {
        mode: data.mode,
        uploadAs: data.uploadAs,
        expectedUpdatedAt: sub?.updatedAt || null,
        ...currentReview,
      },
      actor,
    );
    return { ok: true, message: saved.policy.label };
  }
  // Saved views belong to the operator who saved them, per customer.
  views(tenant, user) {
    return this.store
      .all('savedView', tenant.id)
      .filter((v) => v.userId === user.id)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((v) => ({ id: v.id, name: v.name, view: v.view }));
  }
  saveView(tenant, user, input) {
    const data = savedViewSchema.parse(input),
      existing = this.views(tenant, user);
    const old = existing.find((v) => v.name.toLowerCase() === data.name.toLowerCase());
    if (!old && existing.length >= 20)
      fail('You already have 20 saved views for this customer. Delete one first.', 400);
    const value = this.store.put('savedView', {
      id: old?.id || `${tenant.id}:${user.id}:${randomUUID()}`,
      tenantId: tenant.id,
      userId: user.id,
      name: data.name,
      view: data.view,
    });
    return { id: value.id, name: value.name, view: value.view };
  }
  deleteView(tenant, user, id) {
    const row = this.store.get('savedView', id, tenant.id);
    if (!row || row.userId !== user.id) fail('Saved view not found', 404);
    this.store.remove('savedView', id);
    return { removed: id };
  }
}

export function registerBulkApplications(scoped, { bulkApplications: bulk }) {
  scoped.post('/applications/bulk', async (req, res) =>
    res.json(await bulk.run(req.tenant, req.body, req.user.id)),
  );
  scoped.get('/applications/views', (req, res) =>
    res.json({ views: bulk.views(req.tenant, req.user) }),
  );
  scoped.put('/applications/views', (req, res) =>
    res.json(bulk.saveView(req.tenant, req.user, req.body)),
  );
  scoped.delete('/applications/views/:id', (req, res) =>
    res.json(bulk.deleteView(req.tenant, req.user, req.params.id)),
  );
}
