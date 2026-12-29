import { runningAppBuildPayload } from './running-app-settings.js';
import { randomUUID } from 'node:crypto';
import { liveVersionMismatchCode } from './package-revisions.js';
import { z } from 'zod';
import { currentBuildKey, hash, buildKeyInputs } from './reuse.js';
import { effectiveSettings } from './profiles.js';
import { effectiveUpdateHealthSettings } from './update-health-settings.js';
import { automaticContentSafe, compareContent } from './content-refresh.js';
import { automaticContentRefreshAvailable } from './update-health-settings.js';
import { isDeliveryDeferred, transientDeliveryError } from './delivery-outcome.js';
import { lifecycleAttentionMs, lifecycleRetryDelay, lifecycleWait } from './lifecycle-conflicts.js';
import { activationVerificationPending } from './package-revision-recovery.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const queued = ['queued', 'running'];
const unresolved = [...queued, 'partial'];
const stopped = (job) => ['failed', 'interrupted'].includes(job?.status);
const finished = (job) => ['succeeded', 'recovered', 'cancelled'].includes(job?.status);
const liveVersionChanged = (job) =>
  job.code === liveVersionMismatchCode && !activationVerificationPending(job);
const reviewClosures = [
  'superseded',
  'refresh-version-changed',
  'different-content',
  'different-fields',
  'review-unavailable',
  'app-missing',
  'verification-unavailable',
  'lifecycle-wait-ended',
  'dismissed',
  'recovery-expired',
];
const cancelledForReview = (job) =>
  job?.status === 'cancelled' &&
  (reviewClosures.includes(job.replacementRecovery?.outcome) || liveVersionChanged(job));
const decisionSchema = z
  .object({
    fingerprint: z.string().length(64),
    requestId: z.string().uuid(),
    publicationIds: z
      .array(z.string().min(1).max(200))
      .min(1)
      .max(200)
      .refine((ids) => new Set(ids).size === ids.length),
  })
  .strict();

export class ContentRefreshRevisions {
  constructor(store, worker, model, revisions, { now = model.now } = {}) {
    this.store = store;
    this.worker = worker;
    this.model = model;
    this.revisions = revisions;
    this.now = now;
    this.running = new Set();
    store.db
      .exec(`CREATE INDEX IF NOT EXISTS content_publication_recipe ON records(tenant,json_extract(body,'$.recipeId'),json_extract(body,'$.version')) WHERE kind='publication';
      CREATE INDEX IF NOT EXISTS content_operation_scope ON records(tenant,json_extract(body,'$.directoryId'),json_extract(body,'$.recipeId'),json_extract(body,'$.status')) WHERE kind='contentRefreshOperation';
      CREATE INDEX IF NOT EXISTS content_job_request ON records(tenant,json_extract(body,'$.payload.replacement.requestId')) WHERE kind='job';`);
  }
  directory(tenant) {
    const live = this.store.get('tenant', tenant.id);
    if (!live?.directoryId || live.directoryId !== tenant.directoryId)
      fail('Customer directory changed. Review content refresh again.');
    return live;
  }
  current(tenant, build) {
    const recipe = this.store.get('recipe', build.recipeId, tenant.id);
    if (!recipe) fail('Application is unavailable.');
    const settings = effectiveSettings(tenant, recipe);
    const release = this.model.release(recipe, build);
    const key = currentBuildKey(
      this.worker.root,
      runningAppBuildPayload(this.store, tenant, { recipe, settings, release }),
      build,
      buildKeyInputs(this.worker.root),
    );
    if (!key || key !== build.buildKey)
      fail(
        'Build the current catalogue and generator for this application version before reviewing a refresh.',
      );
    return hash({ key, directoryId: tenant.directoryId });
  }
  publications(tenant, build) {
    return this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='publication' AND tenant=? AND json_extract(body,'$.recipeId')=? AND json_extract(body,'$.version')=?",
      )
      .all(tenant.id, build.recipeId, build.release.version)
      .map((row) => this.store.decode('publication', row, tenant.id))
      .filter(
        (pub) =>
          !pub.deletedAt &&
          pub.appId &&
          pub.buildId !== build.id &&
          (!pub.directoryId || pub.directoryId === tenant.directoryId),
      );
  }
  async preview(tenant, buildId, publicationIds = null) {
    tenant = this.directory(tenant);
    const build = this.revisions.find('build', buildId, tenant.id);
    const sourceRevision = this.current(tenant, build);
    const expected = await this.model.fingerprints(build);
    const rows = [];
    const candidates = this.publications(tenant, build);
    const delivering = this.model.deliveryScope(tenant, build.recipeId);
    if (publicationIds && publicationIds.some((id) => !candidates.some((pub) => pub.id === id)))
      fail('A selected publication changed or is outside this application version.');
    for (const pub of candidates.filter(
      (pub) => !publicationIds || publicationIds.includes(pub.id),
    )) {
      const row = {
        publicationId: pub.id,
        delivering: delivering.has(pub.id),
        appId: pub.appId,
        updatesOnly: !!pub.updatesOnly,
        kind: pub.updatesOnly ? 'Update-only' : 'Install',
        revision: null,
        assignments: 0,
        reasons: [],
        changed: '',
        error: null,
      };
      try {
        const published = this.store.get('build', pub.buildId || '', tenant.id);
        const actual = published ? await this.model.publishedFingerprints(pub, published) : null;
        const comparison = compareContent(actual, expected, pub.updatesOnly);
        Object.assign(row, comparison, {
          automaticSafe: automaticContentSafe(comparison, actual, expected),
        });
        if (comparison.state === 'current') continue;
        if (comparison.state === 'unknown')
          fail(
            'The published content cannot be compared. Restore its retained build evidence before refreshing.',
          );
        // Each publication gets the revision service's own independent live review.
        const preview = await this.revisions.preview(tenant, buildId, pub.id);
        row.revision = preview.revision;
        row.assignments = preview.assignments.length;
        if (row.assignments > 0) row.delivering = true;
        row.assignmentTargets = preview.assignments;
      } catch (error) {
        row.error = String(error.message || error).slice(0, 1000);
        row.needsReview = error.code === liveVersionMismatchCode;
        if (error.needsOwnApp) row.needsOwnApp = true;
      }
      rows.push(row);
    }
    this.directory(tenant);
    if (sourceRevision !== this.current(tenant, build))
      fail('Package inputs changed during content review.');
    return {
      buildId,
      recipeId: build.recipeId,
      application: build.recipe.name,
      version: build.release.version,
      directoryId: tenant.directoryId,
      sourceRevision,
      publications: rows,
      fingerprint: hash({
        buildId,
        sourceRevision,
        // Delivery scope is presentation; live assignment revisions remain review inputs.
        rows: rows.map(({ delivering: _delivering, ...review }) => review),
      }),
    };
  }
  view(tenant) {
    const rows = this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='contentRefreshOperation' AND tenant=? AND json_extract(body,'$.directoryId')=? AND json_extract(body,'$.status') NOT IN ('queued','running','partial') ORDER BY json_extract(body,'$.createdAt') DESC LIMIT 50",
      )
      .all(tenant.id, tenant.directoryId || '')
      .map((row) => this.store.decode('contentRefreshOperation', row, tenant.id));
    return [...this.active(tenant), ...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
  active(tenant) {
    return this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='contentRefreshOperation' AND tenant=? AND json_extract(body,'$.directoryId')=? AND json_extract(body,'$.status') IN ('queued','running','partial')",
      )
      .all(tenant.id, tenant.directoryId || '')
      .map((row) => this.store.decode('contentRefreshOperation', row, tenant.id));
  }
  get(tenant, id) {
    const operation = this.store.get('contentRefreshOperation', id, tenant.id);
    if (!operation || operation.directoryId !== tenant.directoryId)
      fail('Content refresh not found in this customer.', 404);
    return operation;
  }
  save(operation, patch, action, actor = operation.actor) {
    const old = this.store.get('contentRefreshOperation', operation.id, operation.tenantId);
    if (old && old.revision !== operation.revision)
      fail('Content refresh changed. Reload its progress.');
    const at = new Date(this.now()).toISOString();
    const value = this.store.put('contentRefreshOperation', {
      ...operation,
      ...patch,
      revision: (operation.revision || 0) + 1,
      changedAt: at,
    });
    this.store.audit(actor, operation.tenantId, 'contentRefresh.' + action, {
      operationId: value.id,
      buildId: value.buildId,
      recipeId: value.recipeId,
      directoryId: value.directoryId,
      status: value.status,
      publications: value.publications.map((row) => ({
        publicationId: row.publicationId,
        jobId: row.jobId,
        status: row.status,
        error: row.error,
      })),
    });
    this.worker.contentRefreshPolicy?.operationChanged(value, action);
    return value;
  }
  async queue(tenant, buildId, input, actor, options = {}) {
    const data = decisionSchema.parse(input);
    const operationId = tenant.id + ':' + tenant.directoryId + ':' + data.requestId;
    const existing = this.store.get('contentRefreshOperation', operationId, tenant.id);
    if (existing) {
      if (
        existing.buildId !== buildId ||
        existing.reviewFingerprint !== data.fingerprint ||
        hash(existing.publications.map((row) => row.publicationId).sort()) !==
          hash(data.publicationIds.slice().sort())
      )
        fail('This request was already used for another content review.');
      return this.get(tenant, existing.id);
    }
    if (effectiveUpdateHealthSettings(this.store, tenant).contentRefresh === 'off')
      fail('Content refresh is off for this customer. An administrator can enable approval first.');
    const preview = await this.preview(tenant, buildId);
    if (preview.fingerprint !== data.fingerprint)
      fail('A publication or its assignments changed. Review all selected publications again.');
    const selected = preview.publications.filter((row) =>
      data.publicationIds.includes(row.publicationId),
    );
    if (selected.length !== data.publicationIds.length)
      fail('A selected publication changed. Review its current content again.');
    if (selected.some((row) => !row.needsReview && (row.error || !row.revision)))
      fail('Resolve the blocked publication reviews before starting this refresh.');
    this.directory(tenant);
    if (
      options.automatic &&
      !automaticContentRefreshAvailable &&
      !this.worker.contentRefreshPolicy?.automaticEnabled
    )
      fail('Automatic content refresh is not available in this release.');
    if (options.automatic)
      this.worker.contentRefreshPolicy?.assertAutomatic(
        tenant,
        preview.recipeId,
        selected.filter((row) => !row.needsReview),
        buildId,
      );
    if (this.store.get('contentRefreshOperation', operationId, tenant.id))
      return this.queue(tenant, buildId, input, actor, options);
    const active = this.active(tenant).find((op) => op.recipeId === preview.recipeId);
    if (active) fail('Continue or cancel the existing content refresh for this application first.');
    const at = new Date(this.now()).toISOString();
    const operation = this.store.transaction(() =>
      this.save(
        {
          id: operationId,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          recipeId: preview.recipeId,
          application: preview.application,
          version: preview.version,
          buildId,
          sourceRevision: preview.sourceRevision,
          reviewFingerprint: preview.fingerprint,
          createdAt: at,
          actor,
          status: 'queued',
          revision: 0,
          automatic: !!options.automatic,
          publications: selected.map((row) => ({
            ...row,
            status: row.needsReview ? 'needs-review' : 'pending',
            requestId: randomUUID(),
            jobId: null,
          })),
        },
        {},
        'approved',
        actor,
      ),
    );
    // The worker advances one publication at a time, so its existing application-wide guard stays intact.
    return operation;
  }
  job(tenant, row) {
    if (row.jobId) return this.store.get('job', row.jobId, tenant.id);
    const result = this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='job' AND tenant=? AND json_extract(body,'$.payload.replacement.requestId')=?",
      )
      .get(tenant.id, row.requestId);
    return result ? this.store.decode('job', result, tenant.id) : null;
  }
  async advance(tenant, operation) {
    const key = tenant.id + ':' + operation.recipeId;
    if (this.running.has(key)) return operation;
    this.running.add(key);
    try {
      tenant = this.directory(tenant);
      operation = this.get(tenant, operation.id);
      if (!queued.includes(operation.status)) return operation;
      const publications = structuredClone(operation.publications);
      let row = publications.find((item) => !['succeeded', 'needs-review'].includes(item.status));
      if (!row) {
        this.model.nextScan = 0;
        return this.save(
          operation,
          {
            status: publications.some((item) => item.status === 'needs-review')
              ? 'partial'
              : 'completed',
            finishedAt: new Date(this.now()).toISOString(),
          },
          publications.some((item) => item.status === 'needs-review')
            ? 'review.required'
            : 'completed',
        );
      }
      if (Date.parse(row.retryAt) > this.now()) return operation;
      let job = this.job(tenant, row);
      if (job) {
        if (
          job.payload.buildId !== operation.buildId ||
          job.payload.replacement?.reviewRevision !== row.revision ||
          job.payload.replacement?.publicationId !== row.publicationId
        )
          fail('Content refresh job refers to a different publication review.');
        row.jobId = job.id;
        job = await this.recoverPublication(tenant, job);
        if (['succeeded', 'recovered'].includes(job.status)) {
          const pub = this.store.get('publication', row.publicationId, tenant.id);
          if (pub?.buildId !== operation.buildId) {
            row.status = 'needs-review';
            row.needsReview = true;
            row.error =
              'The publication points to a different package. Review it before another refresh.';
            return this.save(
              operation,
              { publications, status: 'running' },
              'publication.review.required',
            );
          }
          row.status = 'succeeded';
          row.error = null;
          return this.save(operation, { publications, status: 'running' }, 'publication.completed');
        }
        if (cancelledForReview(job) || (stopped(job) && liveVersionChanged(job))) {
          row.status = 'needs-review';
          row.needsReview = true;
          row.error = job.error;
          return this.save(
            operation,
            { publications, status: 'running' },
            'publication.review.required',
          );
        }
        if (['failed', 'interrupted', 'cancelled'].includes(job.status)) {
          row.status = 'failed';
          row.error = job.error || 'Publication job ' + job.status;
          return this.save(operation, { publications, status: 'partial' }, 'publication.failed');
        }
        if (
          row.jobId !==
          operation.publications.find((item) => item.publicationId === row.publicationId).jobId
        )
          return this.save(operation, { publications, status: 'running' }, 'publication.recovered');
        return operation;
      }
      const build = this.revisions.find('build', operation.buildId, tenant.id);
      if (this.current(tenant, build) !== operation.sourceRevision)
        fail('Package inputs changed after content review.');
      if (
        operation.automatic &&
        !automaticContentRefreshAvailable &&
        !this.worker.contentRefreshPolicy?.automaticEnabled
      )
        fail('Automatic content refresh is not available in this release.');
      this.worker.contentRefreshPolicy?.assertOperation(tenant, operation);
      const queuedJob = await this.revisions.queue(
        tenant,
        operation.buildId,
        {
          publicationId: row.publicationId,
          revision: row.revision,
          requestId: row.requestId,
        },
        operation.actor,
        operation.origin || (operation.automatic ? 'automatic' : 'operator'),
        operation,
      );
      row.jobId = queuedJob.id;
      row.status = 'publishing';
      row.error = null;
      row.retryAt = undefined;
      row.lifecycleWait = undefined;
      return this.save(operation, { publications, status: 'running' }, 'publication.queued');
    } catch (error) {
      const fresh = this.store.get('contentRefreshOperation', operation.id, tenant.id);
      if (!fresh) throw error;
      if (!queued.includes(fresh.status)) return fresh;
      const publications = structuredClone(fresh.publications);
      const row = publications.find((item) => !['succeeded', 'needs-review'].includes(item.status));
      const accepted = row && this.job(tenant, row);
      if (
        accepted &&
        ['queued', 'running'].includes(accepted.status) &&
        accepted.payload.buildId === fresh.buildId &&
        accepted.payload.replacement?.reviewRevision === row.revision
      ) {
        row.status = 'publishing';
        row.jobId = accepted.id;
        row.error = null;
        row.retryAt = undefined;
        row.lifecycleWait = undefined;
        return this.save(fresh, { status: 'running', publications }, 'publication.recovered');
      }
      if (row && !accepted && (isDeliveryDeferred(error) || transientDeliveryError(error))) {
        const alreadyWaiting = row.status === 'waiting';
        const now = this.now();
        const wait = lifecycleWait(error, row.lifecycleWait, now, this.store, tenant.id);
        const deadline = wait.systemStartedAt + lifecycleAttentionMs;
        if (now >= deadline) {
          row.status = 'needs-review';
          row.needsReview = true;
          row.error =
            'Could not queue this publication after six hours. Review the current publication before starting another refresh.';
          row.retryAt = undefined;
          row.lifecycleWait = undefined;
          return this.save(
            fresh,
            { status: 'running', publications },
            'publication.review.required',
          );
        }
        row.status = 'waiting';
        row.error = String(error.message || error).slice(0, 1000);
        row.lifecycleWait = wait;
        const delay = lifecycleRetryDelay(wait.startedAt, now);
        row.retryAt = new Date(Math.min(now + delay, deadline || Infinity)).toISOString();
        if (alreadyWaiting)
          return this.store.put('contentRefreshOperation', { ...fresh, publications });
        return this.save(fresh, { status: 'running', publications }, 'publication.waiting');
      }
      if (row) {
        row.status =
          error.code === liveVersionMismatchCode && !accepted ? 'needs-review' : 'failed';
        row.needsReview = row.status === 'needs-review';
        row.error = String(error.message || error).slice(0, 1000);
        row.retryAt = undefined;
        row.lifecycleWait = undefined;
      }
      return this.save(
        fresh,
        { status: row?.needsReview ? 'running' : 'partial', publications },
        row?.needsReview ? 'publication.review.required' : 'stopped',
      );
    } finally {
      this.running.delete(key);
    }
  }
  resume(tenant, id, input, actor) {
    this.directory(tenant);
    const operation = this.get(tenant, id);
    if (input.revision !== operation.revision || operation.status !== 'partial')
      fail('Review the current stopped refresh before continuing.');
    const publications = structuredClone(operation.publications);
    const row = publications.find((item) => item.status === 'failed');
    const job = row && this.job(tenant, row);
    if (!job || !['failed', 'interrupted'].includes(job.status))
      fail(
        'This review changed before a job was queued. Cancel this refresh and review the remaining publications again.',
      );
    // A retry may only reconcile content that is already active. The activation hook
    // still checks current authority before every new write; do not block recovery here.
    this.revisions.retry(tenant, job.id, 'operator');
    row.status = 'publishing';
    row.error = null;
    return this.save(
      operation,
      { status: 'running', publications, origin: 'operator' },
      'continued',
      actor,
    );
  }
  async cancel(tenant, id, input, actor) {
    const operation = this.get(tenant, id);
    if (input.revision !== operation.revision || !unresolved.includes(operation.status))
      fail('Content refresh changed or is already finished.');
    const key = tenant.id + ':' + operation.recipeId;
    const jobs = operation.publications.map((row) => this.job(tenant, row)).filter(Boolean);
    if (this.running.has(key) || jobs.some((job) => !finished(job) && !stopped(job)))
      fail('Finish or cancel the current publication job before cancelling the remaining refresh.');
    this.running.add(key);
    try {
      for (const job of jobs.filter(stopped)) await this.revisions.cancel(tenant, job.id);
      const current = this.get(tenant, id);
      if (current.revision !== input.revision || !unresolved.includes(current.status))
        fail('Content refresh changed or is already finished.');
      return this.save(
        current,
        { status: 'cancelled', finishedAt: new Date(this.now()).toISOString() },
        'cancelled',
        actor,
      );
    } finally {
      this.running.delete(key);
    }
  }
  assertQueueAllowed(tenant, build, requestId) {
    const operation = this.forRequest(tenant, requestId);
    if (!operation) return;
    if (operation.buildId !== build.id)
      fail('This content refresh request belongs to another build.');
    this.worker.contentRefreshPolicy?.assertOperation(tenant, operation);
    if (!queued.includes(operation.status))
      fail('This content refresh was cancelled or stopped before queuing.');
    if (this.current(this.directory(tenant), build) !== operation.sourceRevision)
      fail('Content refresh package inputs changed.');
  }
  forRequest(tenant, requestId) {
    if (!requestId) return null;
    const row = this.store.db
      .prepare(
        "SELECT body FROM records WHERE kind='contentRefreshOperation' AND tenant=? AND json_extract(body,'$.directoryId')=? AND EXISTS (SELECT 1 FROM json_each(records.body,'$.publications') WHERE json_extract(value,'$.requestId')=?)",
      )
      .get(tenant.id, tenant.directoryId, requestId);
    return row ? this.store.decode('contentRefreshOperation', row, tenant.id) : null;
  }
  ownsReplacement(tenant, job) {
    const operation = this.forRequest(tenant, job.payload?.replacement?.requestId);
    return !!operation && unresolved.includes(operation.status);
  }
  cancelSupersededReplacement(tenant, job) {
    return this.revisions.recovery.cancelQueuedIfSuperseded(tenant, job);
  }
  async recoverPublication(tenant, job) {
    job = job && this.revisions.recovery.stopLegacyRetry(job);
    if (
      !stopped(job) ||
      (Date.parse(job.replacementRecovery?.notBefore) > this.now() &&
        !this.revisions.recovery.closeReason(job)) ||
      this.revisions.recovery.locked()
    )
      return job;
    await this.revisions.recovery.resolve(tenant, job);
    return this.store.get('job', job.id, tenant.id);
  }
  async tick() {
    try {
      for (const tenant of this.store.all('tenant'))
        for (let operation of this.active(tenant)) {
          if (this.running.has(tenant.id + ':' + operation.recipeId)) continue;
          for (const row of operation.publications.filter(
            (item) => item.status === 'needs-review',
          )) {
            const job = this.job(tenant, row);
            if (
              job?.payload.buildId === operation.buildId &&
              job.payload.replacement?.reviewRevision === row.revision &&
              job.payload.replacement?.publicationId === row.publicationId &&
              stopped(job)
            )
              await this.recoverPublication(tenant, job);
          }
          operation = this.get(tenant, operation.id);
          if (operation.status === 'partial') {
            const row = operation.publications.find((item) => item.status === 'failed');
            if (!row) continue;
            let job = this.job(tenant, row);
            if (
              job &&
              job.payload.buildId === operation.buildId &&
              job.payload.replacement?.reviewRevision === row.revision &&
              job.payload.replacement?.publicationId === row.publicationId
            )
              job = await this.recoverPublication(tenant, job);
            if (!(
              ['succeeded', 'recovered'].includes(job?.status) ||
              cancelledForReview(job) ||
              (!job && transientDeliveryError({ message: row.error }))
            ))
              continue;
            operation = this.save(
              operation,
              { status: 'running', finishedAt: undefined },
              'verification.resumed',
            );
          }
          await this.advance(tenant, operation);
        }
    } catch (error) {
      try {
        this.store.audit('scheduler', '', 'contentRefresh.progress.failed', {
          message: String(error.message || error).slice(0, 500),
        });
      } catch {
        /* The store can close while a background pass completes. */
      }
    }
  }
  async bulkPreview(tenant, buildIds) {
    z.array(z.string().min(1))
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length)
      .parse(buildIds);
    const results = [];
    for (const buildId of buildIds) {
      try {
        results.push({ buildId, preview: await this.preview(tenant, buildId), error: null });
      } catch (error) {
        results.push({
          buildId,
          preview: null,
          error: String(error.message || error).slice(0, 1000),
        });
      }
    }
    return { results };
  }
  async bulkQueue(tenant, rows, actor) {
    z.array(z.object({ buildId: z.string().min(1), decision: decisionSchema }).strict())
      .min(1)
      .max(50)
      .parse(rows);
    const results = [];
    for (const row of rows) {
      try {
        results.push({
          buildId: row.buildId,
          operation: await this.queue(tenant, row.buildId, row.decision, actor),
          error: null,
        });
      } catch (error) {
        results.push({
          buildId: row.buildId,
          operation: null,
          error: String(error.message || error).slice(0, 1000),
        });
      }
    }
    return { results };
  }
}

export function registerContentRefreshRevisions(scoped, service) {
  const operator = (req, res, next) =>
    ['admin', 'operator'].includes(req.user.role)
      ? next()
      : res
          .status(403)
          .json({ error: 'Only operators and administrators can refresh published content' });
  scoped.get('/content-refresh/operations', (req, res) => res.json(service.view(req.tenant)));
  scoped.get('/builds/:id/content-refresh-preview', operator, async (req, res) =>
    res.json(await service.preview(req.tenant, req.params.id)),
  );
  scoped.post('/builds/:id/content-refresh', operator, async (req, res) =>
    res.status(202).json(await service.queue(req.tenant, req.params.id, req.body, req.user.id)),
  );
  scoped.post('/content-refresh/bulk-preview', operator, async (req, res) =>
    res.json(await service.bulkPreview(req.tenant, req.body.buildIds)),
  );
  scoped.post('/content-refresh/bulk', operator, async (req, res) =>
    res.status(202).json(await service.bulkQueue(req.tenant, req.body.reviews, req.user.id)),
  );
  for (const action of ['resume', 'cancel'])
    scoped.post('/content-refresh/operations/:id/' + action, operator, async (req, res) =>
      res.json(await service[action](req.tenant, req.params.id, req.body, req.user.id)),
    );
}
