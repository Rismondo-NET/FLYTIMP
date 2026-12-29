import { assertRelationshipApps, liveContext } from './installation-context.js';
import { assertPublicationInstallerVersion } from './installer-version-gate.js';
import { profileWarnings } from './profiles.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { assignmentBody, directAssignmentSchema, uuid } from './domain.js';
import {
  ApplicationLocks,
  applicationLockConflict,
  lifecycleConflict,
  publicationConfigurationPendingCode,
} from './lifecycle-conflicts.js';

const beta = 'https://graph.microsoft.com/beta/deviceAppManagement/mobileApps';
const dependencyType = '#microsoft.graph.mobileAppDependency';
const supersedenceType = '#microsoft.graph.mobileAppSupersedence';
const fail = (message, status = 400) => {
  throw Object.assign(new Error(message), { status });
};
export const dependenciesSchema = z
  .array(z.object({ appId: uuid, mode: z.enum(['autoInstall', 'detect']) }))
  .max(100)
  .superRefine((v, c) => {
    if (new Set(v.map((x) => x.appId)).size !== v.length)
      c.addIssue({ code: 'custom', message: 'Select each dependency only once' });
  });
const outgoing = (r, appId) => r.targetType !== 'parent' && (!r.sourceId || r.sourceId === appId);
const isDependency = (r) => r['@odata.type'] === dependencyType;
const signature = (rows) =>
  createHash('sha256')
    .update(
      JSON.stringify(
        rows
          .map((r) => [
            r['@odata.type'],
            r.sourceId || '',
            r.targetId,
            r.targetType || 'child',
            r.dependencyType || '',
            r.supersedenceType || '',
          ])
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      ),
    )
    .digest('hex');

export const missingUploadMessage = (publication) =>
  `An earlier upload of this package was recorded as Intune app ${publication.appId}, which no longer exists in Intune. Under Applications → Packages & jobs → Published to Intune, choose Delete from Intune for version ${publication.version} to clear it before uploading this package again.`;

export class Deployment {
  constructor(store, graph) {
    this.store = store;
    this.graph = graph;
    // The store's injected clock; a standalone store without one records no hold time.
    this.locks = new ApplicationLocks(() => store?.now?.());
  }
  // The publication of a failed upload whose Intune app no longer exists; only an explicit deletion resolves that upload.
  async missingUpload(tenant, job) {
    const publication = this.store.get('publication', job.payload?.publicationKey, tenant.id);
    if (!publication || publication.deletedAt || !publication.appId) return null;
    try {
      await this.graph.request(tenant, `${beta}/${publication.appId}`);
      return null;
    } catch (error) {
      return error.status === 404 ? publication : null;
    }
  }
  async app(tenant, id) {
    if (this.store.get('appRemoval', tenant.id + ':' + id))
      fail(
        'This app was deleted or its deletion needs reconciliation. Review its deletion preview before making changes.',
        409,
      );
    uuid.parse(id);
    const app = await this.graph.request(tenant, `${beta}/${id}`);
    if (app['@odata.type'] !== '#microsoft.graph.win32LobApp')
      fail('Dependencies require Win32 apps in this customer');
    if (app.publishingState !== 'published') fail('The selected Intune app is not fully published');
    return app;
  }
  async apps(tenant) {
    const apps = await this.graph.list(
      tenant,
      `${beta}?$filter=isof('microsoft.graph.win32LobApp')&$top=100`,
    );
    return apps
      .filter(
        (a) =>
          a['@odata.type'] === '#microsoft.graph.win32LobApp' && a.publishingState === 'published',
      )
      .map((a) => ({
        id: a.id,
        name: a.displayName,
        installContext: liveContext(a),
        version: a.displayVersion || '',
        publisher: a.publisher || '',
        updatesOnly: this.store
          .all('publication', tenant.id)
          .some((p) => p.appId === a.id && p.updatesOnly),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  async relationships(tenant, appId) {
    return this.graph.list(tenant, `${beta}/${appId}/relationships`);
  }
  async dependencies(tenant, appId) {
    await this.app(tenant, appId);
    const all = await this.relationships(tenant, appId);
    return {
      revision: signature(all),
      dependencies: all
        .filter((r) => outgoing(r, appId) && isDependency(r))
        .map((r) => ({
          appId: r.targetId,
          name: r.targetDisplayName || r.targetId,
          version: r.targetDisplayVersion || '',
          mode: r.dependencyType,
        })),
    };
  }
  async setDependencies(
    tenant,
    appId,
    input,
    actor,
    {
      beforeWrite = () => {},
      configuration = false,
      requester = undefined,
      onDispatch = undefined,
    } = {},
  ) {
    const { dependencies, revision } = z
      .object({ dependencies: dependenciesSchema, revision: z.string().regex(/^[a-f0-9]{64}$/) })
      .parse(input);
    const options = { queueDeployment: false, requester };
    const assertAvailable = (id) =>
      this.assertLifecycleAvailable?.(tenant.id, id, undefined, undefined, options);
    const assertTarget = async () => {
      await beforeWrite();
      if (configuration) this.configurationGuard?.(tenant.id, appId);
      else assertAvailable(appId);
    };
    await assertTarget();
    for (const d of dependencies) assertAvailable(d.appId);
    const key = tenant.id + ':' + appId;
    if (this.locks.has(key))
      throw applicationLockConflict(
        this.locks,
        key,
        'This app is being updated. Reload dependencies and try again.',
      );
    this.locks.add(key);
    try {
      await this.app(tenant, appId);
      const current = await this.relationships(tenant, appId);
      if (signature(current) !== revision)
        fail('Intune relationships changed. Reload dependencies before saving.', 409);
      const seen = new Set([appId]),
        visiting = new Set([appId]),
        done = new Set();
      const walk = async (id) => {
        if (visiting.has(id))
          fail('This dependency would create a circular application dependency');
        if (done.has(id)) return;
        seen.add(id);
        if (seen.size > 101)
          fail('The dependency chain exceeds Intune’s limit of 100 dependencies');
        visiting.add(id);
        await this.app(tenant, id);
        for (const r of await this.relationships(tenant, id))
          if (outgoing(r, id) && isDependency(r)) await walk(r.targetId);
        visiting.delete(id);
        done.add(id);
      };
      for (const d of dependencies) {
        if (d.appId === appId) fail('An application cannot depend on itself');
        if (
          d.mode === 'autoInstall' &&
          this.store.all('publication', tenant.id).some((p) => p.appId === d.appId && p.updatesOnly)
        )
          fail(
            'An update-only app cannot install a missing prerequisite. Select its installation app or Require already installed.',
          );
        await walk(d.appId);
      }
      const preserved = current
        .filter((r) => outgoing(r, appId) && !isDependency(r))
        .map((r) => {
          if (r['@odata.type'] !== supersedenceType)
            fail(
              'An unsupported relationship type exists. Edit this app’s relationships in Intune.',
            );
          return {
            '@odata.type': supersedenceType,
            targetId: r.targetId,
            supersedenceType: r.supersedenceType,
          };
        });
      // Detect edits made while checking the dependency graph. Never submit a stale replacement.
      if (signature(await this.relationships(tenant, appId)) !== revision)
        fail('Intune relationships changed during validation. Reload and try again.', 409);
      const relationships = [
        ...preserved,
        ...dependencies.map((d) => ({
          '@odata.type': dependencyType,
          targetId: d.appId,
          dependencyType: d.mode,
        })),
      ];
      await assertTarget();
      for (const d of dependencies) assertAvailable(d.appId);
      this.store.audit(actor, tenant.id, 'dependencies.requested', { appId, dependencies });
      const changed = dependencies.filter(
        (d) =>
          !current.some(
            (r) =>
              outgoing(r, appId) &&
              isDependency(r) &&
              r.targetId === d.appId &&
              r.dependencyType === d.mode,
          ),
      );
      const guard = async () => {
        await assertTarget();
        await assertRelationshipApps(
          this.store,
          this.graph,
          tenant,
          appId,
          changed.map((d) => d.appId),
          { dependency: true },
        );
        await assertTarget();
        const current = this.store.get('tenant', tenant.id);
        if (current && (current.directoryId || '') !== (tenant.directoryId || ''))
          fail('Customer directory changed. Reload before editing.', 409);
        for (const d of dependencies) assertAvailable(d.appId);
      };
      await guard();
      await this.graph.request(
        tenant,
        `${beta}/${appId}/updateRelationships`,
        'POST',
        { relationships },
        { beforeWrite: guard, onDispatch },
      );
      await guard();
      const verified = await this.dependencies(tenant, appId),
        same = (rows) => JSON.stringify(rows.map((d) => [d.appId, d.mode]).sort());
      if (same(verified.dependencies) !== same(dependencies))
        fail(
          'Intune has not confirmed the dependency change. Reload the current relationships before retrying.',
        );
      this.store.audit(actor, tenant.id, 'dependencies.saved', { appId, dependencies });
      return verified;
    } finally {
      this.locks.delete(key);
    }
  }
  checkDirect(pub, assignment, queueOptions) {
    assertPublicationInstallerVersion(
      this.store,
      (pub.id && this.store.get('publication', pub.id, pub.tenantId)) || pub,
    );
    this.assertLifecycleAvailable?.(pub.tenantId, pub.appId, pub.recipeId, undefined, queueOptions);
    if (pub.deletedAt || this.store.get('appRemoval', pub.tenantId + ':' + pub.appId))
      fail('This app was deleted or has an unresolved deletion.', 409);
    if (['pending', 'failed'].includes(pub.configurationStatus))
      throw lifecycleConflict(
        this.store,
        pub.tenantId,
        publicationConfigurationPendingCode,
        'Finish publication configuration before assigning this application.',
        { details: { publicationId: pub.id, status: pub.configurationStatus } },
      );
    if (pub.configurationStatus && pub.configurationStatus !== 'completed')
      fail('Finish publication configuration before assigning this application.', 409);
    const value = directAssignmentSchema.parse(assignment);
    if (pub.updatesOnly && value.intent !== 'required')
      fail('Update-only apps require Required assignments');
    const rollout = this.store
      .all('rollout', pub.tenantId)
      .find(
        (r) =>
          (r.recipeId === pub.recipeId || r.appId === pub.appId) &&
          ['active', 'paused'].includes(r.status),
      );
    if (rollout)
      fail(
        'An update-ring rollout is active for this application. Finish or cancel its future rings before assigning directly.',
        409,
      );
    return value;
  }
  async assign(
    tenant,
    pub,
    input,
    createdAt,
    { beforeWrite = () => {}, beforeStep = async () => {}, requester = undefined } = {},
  ) {
    const lock = tenant.id + ':' + pub.appId;
    if (this.locks.has(lock))
      throw applicationLockConflict(
        this.locks,
        lock,
        'This application is being updated. Retry after the current operation finishes.',
      );
    this.locks.add(lock);
    try {
      const options = { queueDeployment: false, requester };
      const value = this.checkDirect(pub, input, options);
      await this.app(tenant, pub.appId);
      await this.graph.validateGroups(tenant, [...value.groupIds, ...value.excludeGroupIds]);
      await this.controls?.validate(tenant, [value]);
      const path = `/deviceAppManagement/mobileApps/${pub.appId}/assignments`,
        existing = await this.graph.list(tenant, path);
      for (const x of existing) {
        const id = x.target?.groupId,
          type = x.target?.['@odata.type'];
        if (
          (value.groupIds.includes(id) &&
            type === '#microsoft.graph.exclusionGroupAssignmentTarget') ||
          (value.excludeGroupIds.includes(id) && type === '#microsoft.graph.groupAssignmentTarget')
        )
          fail(
            'A selected group has a conflicting existing Intune inclusion/exclusion. Review existing assignments first.',
          );
      }
      const assigned = [];
      for (const [ids, exclude] of /** @type {[(string | null)[], boolean][]} */ ([
        [value.excludeGroupIds, true],
        [value.target !== 'groups' ? [null] : value.groupIds, false],
      ]))
        for (const id of ids) {
          this.assertLifecycleAvailable?.(tenant.id, pub.appId, pub.recipeId, undefined, options);
          await beforeStep();
          beforeWrite();
          const body = assignmentBody(id, value, exclude, new Date(createdAt));
          // Reconcile each target separately after an interrupted or partially completed attempt.
          assigned.push(
            (
              await this.graph.ensureAssignment(tenant, pub.appId, body, () => {
                beforeWrite();
                assertPublicationInstallerVersion(
                  this.store,
                  (pub.id && this.store.get('publication', pub.id, tenant.id)) || pub,
                );
                this.controls?.directory(tenant);
                this.assertLifecycleAvailable?.(
                  tenant.id,
                  pub.appId,
                  pub.recipeId,
                  undefined,
                  options,
                );
              })
            ).id,
          );
        }
      const warnings = await profileWarnings(this.store, tenant, pub.recipeId, [value], this.graph);
      if (warnings.length)
        this.store.audit('worker', tenant.id, 'profile.targeting.warning', {
          recipeId: pub.recipeId,
          warnings,
        });
      return { appId: pub.appId, assignmentIds: assigned, warnings };
    } finally {
      this.locks.delete(lock);
    }
  }
}

export function registerDeployment(scoped, { store, worker, graph, find, deployment }) {
  scoped.get('/intune-apps', async (req, res) =>
    res.json({
      apps: await deployment.apps(req.tenant),
      checkedAt: new Date(store.now()).toISOString(),
    }),
  );
  scoped.get('/publications/:id/dependencies', async (req, res) =>
    res.json(
      await deployment.dependencies(
        req.tenant,
        find('publication', req.params.id, req.tenant.id).appId,
      ),
    ),
  );
  scoped.put('/publications/:id/dependencies', async (req, res) =>
    res.json(
      await deployment.setDependencies(
        req.tenant,
        find('publication', req.params.id, req.tenant.id).appId,
        req.body,
        req.user.id,
      ),
    ),
  );
  scoped.get('/publications/:id/assignments', async (req, res) => {
    const p = find('publication', req.params.id, req.tenant.id);
    res.json({
      assignments: await graph.list(
        req.tenant,
        `/deviceAppManagement/mobileApps/${p.appId}/assignments`,
      ),
    });
  });
  scoped.post('/publications/:id/assignments', async (req, res) => {
    const pub = find('publication', req.params.id, req.tenant.id),
      assignment = deployment.checkDirect(pub, req.body);
    await graph.validateGroups(req.tenant, [...assignment.groupIds, ...assignment.excludeGroupIds]);
    await deployment.controls?.validate(req.tenant, [assignment]);
    deployment.checkDirect(pub, assignment);
    const pending = store
      .all('job', req.tenant.id)
      .find(
        (j) =>
          j.kind === 'assign' &&
          j.payload.publicationId === pub.id &&
          ['queued', 'running'].includes(j.status),
      );
    if (pending) fail('An assignment is already queued for this app. Wait for it to finish.', 409);
    const job = worker.enqueue(
      'assign',
      req.tenant.id,
      {
        recipeId: pub.recipeId,
        directoryId: req.tenant.directoryId,
        publicationId: pub.id,
        assignment,
        assignmentAt: new Date(store.now()).toISOString(),
      },
      'operator',
    );
    store.audit(req.user.id, req.tenant.id, 'assignment.requested', {
      publicationId: pub.id,
      jobId: job.id,
      assignment,
    });
    res.status(202).json({
      ...job,
      warnings: await profileWarnings(store, req.tenant, pub.recipeId, [assignment], graph),
    });
  });
}
