import { isAssignmentSweep } from './assignment-sweep-selection.js';
import { matchesPublication } from './brand.js';
import { z } from 'zod';
import { uuid } from './domain.js';
import { hash } from './reuse.js';
import { assignmentInheritanceSourceReason, protectionIndex } from './protection-index.js';
import {
  assertReviewedSubscriptionChange,
  saveReviewedSubscription,
} from './deployment-flow-policy.js';

const base = '/deviceAppManagement/mobileApps',
  beta = 'https://graph.microsoft.com/beta' + base;
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const revision = z.string().regex(/^[a-f0-9]{64}$/);

const policyKinds = [
  'subscription',
  'profileDependencies',
  'profileRetention',
  'intuneRetention',
  'recoveryCapability',
];
const planKinds = [
  'contentRefreshOperation',
  'contentRefreshPlan',
  'deploymentFlow',
  'desiredPlan',
  'intuneConfigurationOperation',
  'lifecycleJob',
  'rollout',
  'validationRun',
  'versionTransition',
  'vmValidationRun',
];
const bookkeepingFields = new Set([
  'updatedAt',
  'lastCheckedAt',
  'lastAttemptAt',
  'lastReviewedAt',
  'nextRunAt',
  'installationContextBlock',
]);

function lifecycleRecord(record) {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !bookkeepingFields.has(key)));
}

function unlinkInheritanceSources(sub, publicationIds) {
  const inheritanceSources = sub.inheritanceSources
      ? Object.fromEntries(
          Object.entries(sub.inheritanceSources).filter(([, id]) => !publicationIds.has(id)),
        )
      : null,
    inheritFromPublicationId = publicationIds.has(sub.inheritFromPublicationId)
      ? null
      : sub.inheritFromPublicationId;
  return {
    ...sub,
    inheritanceSources,
    inheritFromPublicationId,
    updateCompanion: publicationIds.has(sub.updateCompanion?.sourcePublicationId)
      ? undefined
      : sub.updateCompanion,
    assignmentMode:
      Object.keys(inheritanceSources || {}).length || inheritFromPublicationId ? 'inherit' : 'none',
  };
}

/** @param {import('./store.js').Store} store
 * @param {string} tenantId
 * @param {{appId?: string, recipeId?: string, buildId?: string, uploadJobIds?: string[]}} target
 */
export function lifecycleLocalRevision(
  store,
  tenantId,
  { appId, recipeId, buildId, uploadJobIds = [] },
) {
  const tenant = store.get('tenant', tenantId);
  const bindings = ['publication', 'deploymentLink'].flatMap((kind) => store.all(kind, tenantId));
  const recipes = new Set(
    [
      recipeId,
      ...bindings
        .filter((row) => (appId && row.appId === appId) || (buildId && row.buildId === buildId))
        .map((row) => row.recipeId),
      ...uploadJobIds.map((id) => store.get('job', id, tenantId)?.payload?.recipeId),
    ].filter(Boolean),
  );
  const lineBindings = bindings.filter(
    (row) => (row.appId === appId && !!appId) || recipes.has(row.recipeId),
  );
  const apps = new Set([appId, ...lineBindings.map((row) => row.appId)].filter(Boolean));
  const publications = new Set(lineBindings.map((row) => row.id));
  const builds = store
    .overviews('build', tenantId)
    .filter((row) => (buildId && row.id === buildId) || recipes.has(row.recipeId));
  const buildIds = new Set(
    [buildId, ...lineBindings.map((row) => row.buildId), ...builds.map((row) => row.id)].filter(
      Boolean,
    ),
  );
  const references = (row) =>
    row &&
    (recipes.has(row.recipeId) ||
      [row.appId, row.sourceAppId, row.targetAppId].some((id) => apps.has(id)) ||
      [row.buildId, row.previousBuildId, row.newerBuildId].some((id) => buildIds.has(id)) ||
      publications.has(row.publicationId));
  const referencesAny = (rows) => Array.isArray(rows) && rows.some(references);
  const jobs = store.overviews('job', tenantId).filter((job) => {
    const p = job.payload || {};
    if (uploadJobIds.includes(job.id)) return true;
    return (
      ['queued', 'running', 'failed', 'interrupted'].includes(job.status) &&
      !isAssignmentSweep(job) &&
      (references(p) ||
        apps.has(p.externalApp?.appId) ||
        apps.has(p.replacement?.appId) ||
        apps.has(p.inheritancePlan?.sourceAppId) ||
        [
          p.publicationKey,
          p.previousPublicationId,
          p.successorPublicationId,
          p.inheritance?.sourcePublicationId,
        ].some((id) => publications.has(id)))
    );
  });
  const policies = policyKinds.flatMap((kind) =>
    store
      .all(kind, tenantId)
      .filter(
        (row) =>
          references(row) ||
          [
            row.inheritFromPublicationId,
            row.updateCompanion?.sourcePublicationId,
            ...Object.values(row.inheritanceSources || {}),
          ].some((id) => publications.has(id)) ||
          referencesAny(row.dependencies),
      ),
  );
  const plans = planKinds.flatMap((kind) =>
    store
      .all(kind, tenantId)
      .filter(
        (row) =>
          ![
            'completed',
            'cancelled',
            'deleted',
            'succeeded',
            'recovered',
            'results-received',
          ].includes(row.status) &&
          (references(row) || [row.entries, row.steps, row.publications].some(referencesAny)),
      ),
  );
  const rows = (values) =>
    values
      .filter(Boolean)
      .map(lifecycleRecord)
      .sort((a, b) => a.id.localeCompare(b.id));
  return hash({
    directoryId: tenant?.directoryId,
    connectionStatus: tenant?.connectionStatus,
    bindings: rows(lineBindings),
    recipes: rows([...recipes].map((id) => store.get('recipe', id, tenantId))),
    removals: rows([...apps].map((id) => store.get('appRemoval', tenantId + ':' + id))),
    builds: rows(builds),
    jobs: rows(jobs),
    policies: rows(policies),
    plans: rows(plans),
  });
}

export class Removal {
  constructor(store, graph, worker, storage) {
    this.store = store;
    this.graph = graph;
    this.worker = worker;
    this.storage = storage;
    this.now = storage?.now || store.now;
    this.locks = worker?.deployment?.locks || new Set();
  }
  inheritanceSubscriptions(tenantId, publicationIds) {
    const ids = new Set(publicationIds);
    return this.store
      .all('subscription', tenantId)
      .filter(
        (s) =>
          s.assignmentMode === 'inherit' &&
          [
            s.inheritFromPublicationId,
            s.updateCompanion?.sourcePublicationId,
            ...Object.values(s.inheritanceSources || {}),
          ].some((id) => ids.has(id)),
      );
  }
  /**
   * @param tenant
   * @param id
   * @param {{manual?: boolean, references?: Awaited<ReturnType<import('./retention-recovery.js').RetentionRecovery['liveReferences']>>, protection?: ReturnType<typeof protectionIndex>, reads?: ReturnType<import('./retention-recovery.js').RetentionRecovery['previewReads']>}} [options]
   */
  async preview(
    tenant,
    id,
    {
      manual = false,
      references,
      protection,
      reads = {
        request: (path) => this.graph.request(tenant, path),
        list: (path) => this.graph.list(tenant, path),
      },
    } = {},
  ) {
    uuid.parse(id);
    let app;
    const publications = this.store.all('publication', tenant.id).filter((p) => p.appId === id),
      link = this.store.all('deploymentLink', tenant.id).find((p) => p.appId === id),
      previous = this.store.get('appRemoval', tenant.id + ':' + id);
    try {
      app = await reads.request(`${beta}/${id}`);
    } catch (e) {
      if (e.status !== 404) throw e;
      if (!publications.length && !link && !previous) throw e;
    }
    if (app && app['@odata.type'] !== '#microsoft.graph.win32LobApp')
      fail('Only Win32 application deletion is supported.');
    const [assignments, relationships] = app
      ? await Promise.all([
          reads.list(`${base}/${id}/assignments`),
          reads.list(`${beta}/${id}/relationships`),
        ])
      : [[], []];
    // A recorded publication still identifies its upload after the Intune app and its notes are gone.
    const uploadJobs = this.store
      .all('job', tenant.id)
      .filter(
        (j) =>
          j.kind === 'publish' &&
          j.payload?.publicationKey &&
          (matchesPublication(app?.notes, j.payload.publicationKey) ||
            publications.some((p) => p.id === j.payload.publicationKey) ||
            previous?.uploadJobIds?.includes(j.id)),
      );
    const reasons = [];
    if (
      this.store
        .all('rollout', tenant.id)
        .some((r) => r.appId === id && ['active', 'paused'].includes(r.status))
    )
      reasons.push('Cancel or finish this app’s future rollout rings first.');
    const recipeIds = [
      ...publications.map((p) => p.recipeId),
      link?.recipeId,
      ...uploadJobs.map((j) => j.payload.recipeId),
    ].filter(Boolean);
    if (this.retentionRecovery) {
      if (app) {
        const refs =
          references ||
          (await this.retentionRecovery.liveReferences(
            tenant,
            id,
            { app, assignments, relationships },
            reads,
            { scanIncoming: !manual },
          ));
        reasons.push(...refs.reasons.filter((r) => r !== 'Existing Intune assignments'));
      }
      // Refresh the request's shared snapshot so later entries reuse the same current index.
      if (protection && !protection.current())
        Object.assign(protection, protectionIndex(this.store, this.retentionRecovery.ignoredJobId));
      protection ??= protectionIndex(this.store, this.retentionRecovery.ignoredJobId);
      for (const recipeId of new Set(recipeIds))
        reasons.push(
          ...this.retentionRecovery
            .reasons(
              tenant.id,
              { appId: id, recipeId, version: app?.displayVersion || publications[0]?.version },
              protection,
            )
            .filter((reason) => !manual || reason !== assignmentInheritanceSourceReason),
        );
    }
    if (
      this.store
        .all('job', tenant.id)
        .some(
          (j) =>
            !isAssignmentSweep(j) &&
            ['queued', 'running'].includes(j.status) &&
            (j.payload.externalApp?.appId === id ||
              publications.some((p) => p.id === j.payload.publicationId) ||
              recipeIds.includes(j.payload.recipeId)),
        )
    )
      reasons.push('Wait for queued or running work for this application.');
    if (uploadJobs.some((j) => ['queued', 'running'].includes(j.status)))
      reasons.push('Wait for this app’s upload job to finish.');
    if (relationships.length)
      reasons.push(
        'Remove dependency and supersedence relationships in Intune before deleting this app.',
      );
    const inheritance = this.inheritanceSubscriptions(
        tenant.id,
        publications.map((p) => p.id),
      ),
      affectedRecipeIds = new Set([...recipeIds, ...inheritance.map((s) => s.recipeId)]),
      automation = this.store
        .all('subscription', tenant.id)
        .filter((s) => affectedRecipeIds.has(s.recipeId) && s.autoPublish);
    const snapshot = {
      id,
      name:
        app?.displayName ||
        previous?.name ||
        this.store.get('recipe', recipeIds[0], tenant.id)?.name ||
        id,
      version: app?.displayVersion || publications[0]?.version || '',
      missing: !app,
      assignments,
      relationships,
      reasons,
      automaticPublishing: automation.length > 0,
      assignmentInheritance: inheritance.length > 0,
      uploadJobIds: uploadJobs
        .filter((j) => ['failed', 'interrupted'].includes(j.status))
        .map((j) => j.id),
    };
    return {
      ...snapshot,
      revision: hash({
        snapshot,
        modified: app?.lastModifiedDateTime,
        publications: publications.map(lifecycleRecord),
        automation: automation.map(lifecycleRecord),
        inheritance: inheritance.map(lifecycleRecord),
      }),
    };
  }
  recoverInterrupted() {
    // Startup only: a crash can occur on either side of the remote request. Never replay it.
    for (const row of this.store.all('appRemoval')) {
      if (row.status !== 'pending') continue;
      const error = 'Service restarted during deletion. Check the app in Intune before retrying.';
      this.store.transaction(() => {
        this.store.put('appRemoval', { ...row, status: 'uncertain', error });
        this.store.audit('system', row.tenantId, 'intune.deletion.uncertain', {
          appId: row.appId,
          error,
        });
      });
    }
  }
  async remove(tenant, id, input, actor, options = {}) {
    const data = z
      .object({
        revision,
        confirmAppId: uuid,
        removeAssignments: z.boolean().default(false),
        disableAutoPublish: z.boolean().default(false),
      })
      .parse(input);
    if (data.confirmAppId !== id) fail('Enter the exact Intune app ID to confirm deletion.');
    this.storage.idle();
    const key = tenant.id + ':' + id;
    const holdsLifecycleLock =
      !!options.lifecycleJobId &&
      this.retentionRecovery?.running &&
      this.retentionRecovery.ignoredJobId === options.lifecycleJobId;
    if (this.locks.has(key) && !holdsLifecycleLock)
      fail('An application operation is running. Wait before removing it.');
    if (!holdsLifecycleLock) this.locks.add(key, { type: 'removal', id });
    let preview;
    const publication = this.store.all('publication', tenant.id).find((p) => p.appId === id),
      link = this.store.all('deploymentLink', tenant.id).find((p) => p.appId === id);
    const history = (outcome, reason, at) =>
      this.store.cleanupHistory?.record({
        ...options.cleanup,
        tenantId: tenant.id,
        directoryId: tenant.directoryId,
        recipeId: options.cleanup?.recipeId || publication?.recipeId || link?.recipeId,
        buildId: publication?.buildId,
        appId: id,
        applicationName: preview?.name,
        version: preview?.version || publication?.version,
        kind: 'intune-app',
        outcome,
        actor,
        reason,
        at,
        automatic: options.cleanup?.automatic ?? false,
        approval: options.cleanup?.approval || { actor, at: new Date(this.now()).toISOString() },
      });
    try {
      const localRevision = lifecycleLocalRevision(this.store, tenant.id, { appId: id });
      const manual = options.manual === true && !options.retentionJobId;
      const removedPublicationIds = () =>
        new Set(
          this.store
            .all('publication', tenant.id)
            .filter((p) => p.appId === id)
            .map((p) => p.id),
        );
      const guardInheritancePolicy = () => {
        if (!manual) return;
        const ids = removedPublicationIds();
        for (const sub of this.inheritanceSubscriptions(tenant.id, ids))
          assertReviewedSubscriptionChange(this.store, sub, unlinkInheritanceSources(sub, ids));
      };
      preview = options.validatedPreview || (await this.preview(tenant, id, { manual }));
      if (preview.revision !== data.revision)
        fail('Intune app state changed. Review a fresh deletion preview.');
      if (preview.reasons.length) fail(preview.reasons.join(' '));
      if (preview.assignments.length && !data.removeAssignments)
        fail('Confirm removal of this app’s existing assignments.');
      if (options.retentionJobId)
        await this.retentionRecovery.automatic.assertRemoval(tenant, id, options.retentionJobId);
      else if (preview.automaticPublishing && !data.disableAutoPublish)
        fail('Confirm disabling automatic publishing for this recipe.');
      if (
        this.storage.locked ||
        lifecycleLocalRevision(this.store, tenant.id, { appId: id }) !== localRevision
      )
        fail('Local deployment state changed. Review a fresh deletion preview.');
      this.retentionRecovery?.assertDirectory(tenant);
      options.beforeWrite?.();
      guardInheritancePolicy();
      const previous = this.store.get('appRemoval', key);
      // Reserve the approved removal in one local transaction before sending the Graph request.
      this.storage.locked = true;
      try {
        this.store.transaction(() => {
          this.store.put('appRemoval', {
            id: key,
            tenantId: tenant.id,
            directoryId: tenant.directoryId,
            appId: id,
            name: preview.name,
            uploadJobIds: preview.uploadJobIds,
            status: 'pending',
            actor,
            requestedAt: new Date(this.now()).toISOString(),
          });
          this.store.audit(actor, tenant.id, 'intune.deletion.requested', {
            appId: id,
            name: preview.name,
            assignments: preview.assignments,
          });
          // Persist the approved automation stop before the remote request, including
          // when its outcome becomes uncertain because the connection drops.
          if (data.disableAutoPublish) {
            const recipes = new Set(
              [
                ...this.store.all('publication', tenant.id),
                ...this.store.all('deploymentLink', tenant.id),
              ]
                .filter((p) => p.appId === id)
                .map((p) => p.recipeId),
            );
            for (const jobId of preview.uploadJobIds)
              recipes.add(this.store.get('job', jobId, tenant.id)?.payload.recipeId);
            for (const sub of this.inheritanceSubscriptions(
              tenant.id,
              this.store
                .all('publication', tenant.id)
                .filter((p) => p.appId === id)
                .map((p) => p.id),
            ))
              recipes.add(sub.recipeId);
            for (const sub of this.store
              .all('subscription', tenant.id)
              .filter((s) => recipes.has(s.recipeId)))
              saveReviewedSubscription(this.store, sub, { ...sub, autoPublish: false });
          }
        });
      } finally {
        this.storage.locked = false;
      }
      const target = { appId: id, uploadJobIds: preview.uploadJobIds };
      const guardedRevision = lifecycleLocalRevision(this.store, tenant.id, target);
      let guardFailed = false,
        attempted = false;
      try {
        if (!preview.missing) {
          this.retentionRecovery?.assertDirectory(tenant);
          if (options.retentionJobId)
            await this.retentionRecovery.automatic.assertRemoval(
              tenant,
              id,
              options.retentionJobId,
            );
          await this.graph.request(tenant, `${base}/${id}`, 'DELETE', undefined, {
            beforeWrite: () => {
              try {
                if (
                  (this.store.get('tenant', tenant.id)?.directoryId || '') !==
                  (tenant.directoryId || '')
                )
                  fail('Customer directory changed; reload before continuing');
                this.retentionRecovery?.assertDirectory(tenant);
                if (options.retentionJobId)
                  this.retentionRecovery.assertJob(tenant, options.retentionJobId);
                options.beforeWrite?.();
                guardInheritancePolicy();
                if (
                  this.storage.locked ||
                  lifecycleLocalRevision(this.store, tenant.id, target) !== guardedRevision
                )
                  fail('Local deployment state changed. Review a fresh deletion preview.');
                attempted = true;
              } catch (error) {
                guardFailed = true;
                throw error;
              }
            },
          });
        }
      } catch (e) {
        if (guardFailed && !attempted) {
          if (previous) this.store.put('appRemoval', previous);
          else this.store.remove('appRemoval', key);
          throw e;
        }
        if (e.status !== 404) {
          this.store.put('appRemoval', {
            ...this.store.get('appRemoval', key),
            status: 'uncertain',
            error: e.message,
          });
          this.store.audit(actor, tenant.id, 'intune.deletion.uncertain', {
            appId: id,
            error: e.message,
          });
          throw e;
        }
      }
      this.store.transaction(() => {
        const deletedAt = new Date(this.now()).toISOString(),
          recipeIds = new Set();
        for (const jobId of preview.uploadJobIds) {
          const job = this.store.get('job', jobId, tenant.id);
          this.store.put('job', {
            ...job,
            status: 'cancelled',
            error: 'The unresolved Intune app was explicitly deleted.',
            finishedAt: deletedAt,
          });
        }
        for (const kind of ['publication', 'deploymentLink'])
          for (const record of this.store.all(kind, tenant.id).filter((p) => p.appId === id)) {
            recipeIds.add(record.recipeId);
            this.store.put(kind, { ...record, deletedAt, deletedBy: actor, automatic: false });
          }
        if (data.disableAutoPublish)
          for (const sub of this.store
            .all('subscription', tenant.id)
            .filter((s) => recipeIds.has(s.recipeId)))
            this.store.put('subscription', { ...sub, autoPublish: false });
        if (manual) {
          const publicationIds = removedPublicationIds();
          for (const sub of this.inheritanceSubscriptions(tenant.id, publicationIds)) {
            this.store.put('subscription', unlinkInheritanceSources(sub, publicationIds));
            this.store.audit(actor, tenant.id, 'intune.deletion.inheritance-cleared', {
              appId: id,
              subscriptionId: sub.id,
            });
          }
        }
        this.store.put('appRemoval', {
          ...this.store.get('appRemoval', key),
          status: 'deleted',
          deletedAt,
          error: undefined,
        });
        this.store.remove('inventory', tenant.id);
        this.store.audit(actor, tenant.id, 'intune.app.deleted', {
          appId: id,
          deletedAt,
          autoPublishDisabled: data.disableAutoPublish,
        });
        history(
          'deleted',
          preview.missing
            ? 'Already absent in Intune; local deletion bookkeeping reconciled'
            : 'Intune app object deleted',
          deletedAt,
        );
      });
      return { appId: id, deleted: true, alreadyMissing: preview.missing };
    } catch (error) {
      history(
        error.status === 409 ? 'skipped' : 'failed',
        this.store.get('appRemoval', tenant.id + ':' + id)?.status === 'uncertain'
          ? 'Remote deletion outcome is uncertain: ' + error.message
          : error.message,
        undefined,
      );
      error.cleanupHistoryRecorded = true;
      throw error;
    } finally {
      if (!holdsLifecycleLock) this.locks.delete(key);
    }
  }
}

export function registerRemoval(scoped, { removal, find }) {
  scoped.get('/deployments/:appId/deletion', async (req, res) =>
    res.json(await removal.preview(req.tenant, uuid.parse(req.params.appId), { manual: true })),
  );
  scoped.delete('/deployments/:appId', async (req, res) =>
    res.json(
      await removal.remove(req.tenant, uuid.parse(req.params.appId), req.body, req.user.id, {
        manual: true,
      }),
    ),
  );
  scoped.get('/publications/:id/deletion', async (req, res) =>
    res.json(
      await removal.preview(req.tenant, find('publication', req.params.id, req.tenant.id).appId, {
        manual: true,
      }),
    ),
  );
  scoped.delete('/publications/:id', async (req, res) =>
    res.json(
      await removal.remove(
        req.tenant,
        find('publication', req.params.id, req.tenant.id).appId,
        req.body,
        req.user.id,
        { manual: true },
      ),
    ),
  );
}
