import {
  appBinding,
  bindingContext,
  buildContext,
  effectiveContext,
  liveContext,
  assertLiveContext,
} from './installation-context.js';
import { profileLabel, profileWarnings } from './profiles.js';
import { registerIntuneViews } from './intune-views.js';
import { z } from 'zod';
import { uuid, portalLinkSchema, companyPortalSchema, requirementsSchema } from './domain.js';
import { hash, recipeIdentity } from './reuse.js';
import { withoutNullProperties } from './assignment-comparison.js';
import { filterSchema, restartGraceSchema, restartSettings } from './assignment-controls.js';
import { appRemovalInDirectory, publicationInDirectory } from './write-gate.js';

const base = '/deviceAppManagement/mobileApps';
const beta = 'https://graph.microsoft.com/beta' + base;
// Both Graph's collection and its individual app endpoint can lag after the upload is committed.
const publicationVisibilityGraceMs = 10 * 60000;
const missingConfirmationTtlMs = 3600000;
const fail = (message, status = 400) => {
  throw Object.assign(Error(message), { status });
};
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const fields = [
  'displayName',
  'description',
  'publisher',
  'installCommandLine',
  'uninstallCommandLine',
  'informationUrl',
  'privacyInformationUrl',
  'developer',
  'owner',
];
const metadata = (a) => ({
  ...Object.fromEntries(fields.map((k) => [k, a[k] || ''])),
  isFeatured: !!a.isFeatured,
});
// Company Portal details and hardware minimums of a deployment profile, as Intune app properties.
export function profileAppDetails(recipe, updatesOnly) {
  const portal = companyPortalSchema.parse(recipe.companyPortal || {}),
    minimums = requirementsSchema.parse(recipe.requirements || {});
  return {
    ...(portal.description ? { description: portal.description } : {}),
    informationUrl: portal.informationUrl || null,
    privacyInformationUrl: portal.privacyUrl || null,
    developer: portal.developer,
    owner: portal.owner,
    isFeatured: !updatesOnly && portal.featured,
    minimumFreeDiskSpaceInMB: minimums.minimumFreeDiskSpaceMB || null,
    minimumMemoryInMB: minimums.minimumMemoryMB || null,
    minimumNumberOfProcessors: minimums.minimumProcessors || null,
    minimumCpuSpeedInMHz: minimums.minimumCpuSpeedMHz || null,
  };
}
const sameDetail = (value, wanted) =>
  typeof wanted === 'boolean'
    ? !!value === wanted
    : typeof wanted === 'number' || (wanted === null && typeof value === 'number')
      ? (value || null) === (wanted || null)
      : String(value ?? '') === String(wanted ?? '');
const hasDetails = (app, wanted) => Object.entries(wanted).every(([k, v]) => sameDetail(app[k], v));
const normal = (v) =>
  String(v || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
const matchCandidate = (recipe) => ({
  recipeId: recipe.id,
  name: recipe.name,
  normalizedName: normal(recipe.name),
  installContext: effectiveContext(recipe),
  architecture: recipe.architecture,
});
const namedArchitecture = (v) =>
  /\b(arm64|aarch64)\b/i.test(v || '')
    ? 'arm64'
    : /\b(x64|amd64)\b/i.test(v || '')
      ? 'x64'
      : /\b(x86|i386)\b/i.test(v || '')
        ? 'x86'
        : null;
const architectureMatches = (observed, expected) =>
  expected === 'arm64' ? observed === 'arm64' : !observed || !expected || observed === expected;

export class Inventory {
  constructor(store, graph, deployment) {
    this.store = store;
    this.graph = graph;
    this.deployment = deployment;
    this.syncs = new Map();
    this.locks = deployment.locks;
  }
  binding(tenant, appId) {
    return appBinding(this.store, tenant.id, appId);
  }
  assertEditable(tenant, appId) {
    this.deployment.assertLifecycleAvailable?.(
      tenant.id,
      appId,
      this.binding(tenant, appId)?.recipeId,
    );
    if (
      this.store
        .all('rollout', tenant.id)
        .some((r) => r.appId === appId && ['active', 'paused'].includes(r.status))
    )
      fail('Finish or cancel this app’s future rings before editing its deployment.', 409);
    if (
      this.store
        .all('job', tenant.id)
        .some(
          (j) =>
            j.kind === 'assign' &&
            ['queued', 'running'].includes(j.status) &&
            (j.payload.externalApp?.appId === appId ||
              (j.payload.publicationId &&
                this.store.get('publication', j.payload.publicationId, tenant.id)?.appId ===
                  appId)),
        )
    )
      fail('Wait for the queued assignment to finish before editing.', 409);
  }
  beforeWrite(tenant, id) {
    if ((this.store.get('tenant', tenant.id)?.directoryId || '') !== (tenant.directoryId || ''))
      fail('Customer directory changed. Reload before editing.', 409);
    this.assertEditable(tenant, id);
  }
  async reconcilePublications(tenant, listed, publications, startedAt) {
    const all = [...listed],
      visible = new Set(
        listed
          .filter((app) => app['@odata.type'] === '#microsoft.graph.win32LobApp')
          .map((app) => app.id),
      ),
      pending = [],
      unverified = [],
      missing = [],
      historical = [];
    let confirmed;
    for (const p of publications) {
      if (!p.appId || p.deletedAt) continue;
      const row = { appId: p.appId, recipeId: p.recipeId, version: p.version };
      if (!publicationInDirectory(tenant, p)) {
        historical.push(row);
        continue;
      }
      if (visible.has(p.appId)) continue;
      if (!confirmed) {
        const previous = this.store.get('inventory', tenant.id, tenant.id);
        confirmed = new Map(
          (previous && previous.directoryId === tenant.directoryId ? previous.missing || [] : [])
            .filter((entry) => Date.parse(entry.confirmedAt) > startedAt - missingConfirmationTtlMs)
            .map((entry) => [entry.appId, entry.confirmedAt]),
        );
      }
      const last404 = confirmed.get(p.appId),
        createdAt = Date.parse(p.createdAt) || 0;
      if (last404 && createdAt < Date.parse(last404)) {
        missing.push({ ...row, confirmedAt: last404 });
        continue;
      }
      try {
        const app = await this.graph.request(tenant, `${beta}/${encodeURIComponent(p.appId)}`);
        if (app?.id !== p.appId || app['@odata.type'] !== '#microsoft.graph.win32LobApp')
          fail('Intune returned an unexpected app when checking a publication.', 502);
        all.push(app);
        visible.add(app.id);
      } catch (error) {
        if (error.status === 403) {
          unverified.push(row);
          continue;
        }
        if (error.status !== 404) throw error;
        if (createdAt > startedAt - publicationVisibilityGraceMs) pending.push(row);
        else missing.push({ ...row, confirmedAt: new Date(this.store.now()).toISOString() });
      }
    }
    return { all, pending, missing, historical, unverified };
  }
  async sync(tenant) {
    const snapshot = await this.displayInventory(tenant);
    if (!snapshot.complete) fail('Access denied when checking an Intune publication.', 403);
    return snapshot;
  }
  async displayInventory(tenant) {
    const scope = JSON.stringify([tenant.id, tenant.directoryId]);
    if (this.syncs.has(scope)) return this.syncs.get(scope);
    const removals = () =>
      new Set(
        this.store
          .all('appRemoval', tenant.id)
          .filter((row) => row.status === 'deleted' && appRemovalInDirectory(tenant, row))
          .map((row) => row.appId),
      );
    const read = async (retry) => {
      const before = removals();
      const startedAt = new Date(this.store.now()).toISOString();
      const listed = await this.graph.list(
          tenant,
          `${beta}?$filter=isof('microsoft.graph.win32LobApp')&$top=100`,
        ),
        // Publications created during the subsequent point reads belong to the next roster.
        checkedAt = new Date(this.store.now()).toISOString(),
        publications = this.store.all('publication', tenant.id),
        bindings = new Map(),
        builds = new Map(),
        recipeMatches = new Map();
      const { all, missing, pending, historical, unverified } = await this.reconcilePublications(
        tenant,
        listed.filter((app) => !before.has(app.id)),
        publications.filter((p) => !before.has(p.appId) || !publicationInDirectory(tenant, p)),
        Date.parse(startedAt),
      );
      for (const r of this.store.all('recipe', tenant.id)) {
        const publisher = normal(r.publisher);
        if (!recipeMatches.has(publisher)) recipeMatches.set(publisher, []);
        recipeMatches.get(publisher).push(matchCandidate(r));
      }
      for (const [kind, rows] of [
        ['publication', publications],
        ['deploymentLink', this.store.all('deploymentLink', tenant.id)],
      ]) {
        for (const row of rows)
          if (!row.deletedAt && publicationInDirectory(tenant, row) && !bindings.has(row.appId))
            bindings.set(row.appId, { ...row, bindingKind: kind });
      }
      // Apps from Microsoft's Enterprise App Catalog are Win32 apps the tenant does not package itself.
      // They are recorded separately, read-only, so the console can point out an existing package
      // instead of deploying a second one for the same product.
      const catalogApps = all
        .filter((a) => a['@odata.type'] === '#microsoft.graph.win32CatalogApp')
        .map((a) => ({
          id: a.id,
          name: a.displayName,
          publisher: a.publisher || '',
          version: a.displayVersion || '',
          state: a.publishingState,
          assigned: !!a.isAssigned,
          assignmentKnown: typeof a.isAssigned === 'boolean',
          source: 'enterprise-app-catalog',
          installContext: liveContext(a),
          matches: this.matches(tenant, a, undefined, recipeMatches),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const apps = all
        .filter((a) => a['@odata.type'] === '#microsoft.graph.win32LobApp')
        .map((a) => {
          // Collection context is a matching hint, never evidence for establishing an adoption.
          const link = bindings.get(a.id);
          if (link?.buildId && !builds.has(link.buildId))
            builds.set(
              link.buildId,
              this.store.get('build', link.buildId, tenant.id)?.recipe?.architecture,
            );
          const packageArchitecture = link?.buildId ? builds.get(link.buildId) : null,
            architecture = packageArchitecture || namedArchitecture(a.displayName);
          const candidates = this.matches(tenant, a, architecture, recipeMatches),
            context = liveContext(a),
            contextVerified = context !== 'unknown',
            matches = candidates
              .filter((r) => !contextVerified || r.installContext === context)
              .map((r) => ({ ...r, contextVerified })),
            otherContextMatches = candidates
              .filter((r) => contextVerified && r.installContext !== context)
              .map((r) => ({ ...r, label: 'same product, other installation context' }));
          return {
            id: a.id,
            name: a.displayName,
            publisher: a.publisher || '',
            version: a.displayVersion || '',
            architecture,
            architectureEvidence: packageArchitecture
              ? 'package-record'
              : architecture
                ? 'display-name-claim'
                : 'unknown',
            state: a.publishingState,
            assigned: !!a.isAssigned,
            assignmentKnown: typeof a.isAssigned === 'boolean',
            recipeId: link?.recipeId,
            updatesOnly: link ? !!link.updatesOnly : undefined,
            publicationId: link?.buildId ? link.id : undefined,
            origin: link?.buildId ? 'Packaged here' : link ? 'Linked existing app' : 'Intune',
            installContext: context,
            contextVerified,
            observedContext: {
              value: context,
              observedAt: checkedAt,
              lastModifiedDateTime: a.lastModifiedDateTime || null,
            },
            matches,
            otherContextMatches,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      if ((this.store.get('tenant', tenant.id)?.directoryId || '') !== (tenant.directoryId || ''))
        fail('Customer directory changed. Reload the Intune inventory.', 409);
      // A completed deletion invalidates even a successful list read that began before it.
      if ([...removals()].some((id) => !before.has(id))) {
        if (retry) return read(false);
        fail('Intune apps changed during refresh. Reload the Intune inventory.', 409);
      }
      const snapshot = {
        apps,
        catalogApps,
        missing,
        pending,
        historical,
        startedAt,
        checkedAt,
        complete: true,
        directoryId: tenant.directoryId,
      };
      // Only the interactive list can use partial results. Never replace authoritative evidence.
      if (unverified.length) return { ...snapshot, complete: false, unverified };
      this.store.put('inventory', { id: tenant.id, tenantId: tenant.id, ...snapshot });
      return snapshot;
    };
    const task = read(true);
    this.syncs.set(scope, task);
    try {
      return await task;
    } finally {
      this.syncs.delete(scope);
    }
  }
  // The same product, by publisher and name, whatever packaged it.
  matches(tenant, app, architecture, byPublisher = undefined) {
    const name = normal(app.displayName),
      publisher = normal(app.publisher),
      candidates = byPublisher
        ? byPublisher.get(publisher) || []
        : this.store
            .all('recipe', tenant.id)
            .filter((recipe) => normal(recipe.publisher) === publisher)
            .map(matchCandidate);
    return candidates
      .filter(
        (r) =>
          (architecture === undefined || architectureMatches(architecture, r.architecture)) &&
          name.startsWith(r.normalizedName),
      )
      .map(({ recipeId, name, installContext }) => ({ recipeId, name, installContext }));
  }
  async detail(tenant, id) {
    const app = await this.deployment.app(tenant, id),
      assignments = await this.graph.list(tenant, `${base}/${id}/assignments`);
    return {
      app: metadata(app),
      id,
      installContext: liveContext(app),
      observedContext: {
        value: liveContext(app),
        observedAt: new Date(this.store.now()).toISOString(),
        lastModifiedDateTime: app.lastModifiedDateTime || null,
      },
      version: app.displayVersion,
      metadataRevision: hash(metadata(app)),
      assignments,
      assignmentRevision: hash(assignments),
      binding: this.observeLink(tenant, app),
      rules: app.rules || app.detectionRules || [],
    };
  }
  async exclusive(tenant, id, fn) {
    const key = tenant.id + ':' + id;
    if (this.locks.has(key)) fail('Another deployment edit is running. Reload and try again.', 409);
    this.locks.add(key);
    try {
      this.assertEditable(tenant, id);
      return await fn();
    } finally {
      this.locks.delete(key);
    }
  }
  async editMetadata(tenant, id, input, actor) {
    const data = z
      .object({
        revision,
        app: z.object({
          displayName: z.string().min(1).max(256),
          publisher: z.string().min(1).max(256),
          description: z.string().max(10000),
          installCommandLine: z.string().min(1).max(2000),
          uninstallCommandLine: z.string().min(1).max(2000),
          informationUrl: portalLinkSchema.optional(),
          privacyInformationUrl: portalLinkSchema.optional(),
          developer: z.string().trim().max(200).optional(),
          owner: z.string().trim().max(200).optional(),
          isFeatured: z.boolean().optional(),
        }),
      })
      .parse(input);
    return this.exclusive(tenant, id, async () => {
      const current = await this.deployment.app(tenant, id);
      if (hash(metadata(current)) !== data.revision)
        fail('App properties changed in Intune. Reload before saving.', 409);
      this.assertEditable(tenant, id);
      // Fields an older console omits keep their current Intune values.
      const wanted = { ...metadata(current), ...data.app };
      if (wanted.isFeatured && this.binding(tenant, id)?.updatesOnly)
        fail('Update-only apps are not offered in Company Portal and cannot be featured.');
      this.store.audit(actor, tenant.id, 'deployment.metadata.requested', {
        appId: id,
        fields: [...fields, 'isFeatured'].filter((k) => metadata(current)[k] !== wanted[k]),
      });
      await this.graph.request(
        tenant,
        `${beta}/${id}`,
        'PATCH',
        {
          '@odata.type': '#microsoft.graph.win32LobApp',
          ...wanted,
          informationUrl: wanted.informationUrl || null,
          privacyInformationUrl: wanted.privacyInformationUrl || null,
        },
        {
          beforeWrite: () => this.beforeWrite(tenant, id),
          headers: current['@odata.etag'] ? { 'If-Match': current['@odata.etag'] } : {},
        },
      );
      const result = await this.detail(tenant, id);
      if (hash(result.app) !== hash(wanted))
        fail('Intune has not confirmed these properties. Reload before retrying.');
      this.store.audit(actor, tenant.id, 'deployment.metadata.saved', { appId: id });
      return result;
    });
  }
  // Writes the profile's Company Portal details and hardware minimums to every live Intune app FLYTIMP uploaded for it.
  async applyProfileDetails(tenant, recipeId, actor) {
    const recipe = this.store.get('recipe', recipeId, tenant.id);
    if (!recipe) fail('Application not found in this customer', 404);
    const publications = [
      ...new Map(
        this.store
          .all('publication', tenant.id)
          .filter(
            (p) =>
              p.recipeId === recipeId &&
              p.appId &&
              !p.deletedAt &&
              !this.store.get('appRemoval', tenant.id + ':' + p.appId),
          )
          .map((p) => [p.appId, p]),
      ).values(),
    ];
    this.store.audit(actor, tenant.id, 'profile.app-details.requested', {
      recipeId,
      appIds: publications.map((p) => p.appId),
    });
    const results = [];
    for (const publication of publications) {
      const row = {
        appId: publication.appId,
        version: publication.version,
        updatesOnly: !!publication.updatesOnly,
      };
      try {
        row.status = await this.exclusive(tenant, publication.appId, async () => {
          const wanted = profileAppDetails(recipe, row.updatesOnly),
            current = await this.deployment.app(tenant, publication.appId);
          if (hasDetails(current, wanted)) return 'unchanged';
          this.assertEditable(tenant, publication.appId);
          await this.graph.request(
            tenant,
            `${beta}/${publication.appId}`,
            'PATCH',
            { '@odata.type': current['@odata.type'] || '#microsoft.graph.win32LobApp', ...wanted },
            {
              beforeWrite: () => {
                this.beforeWrite(tenant, publication.appId);
                if (hash(this.store.get('recipe', recipeId, tenant.id)) !== hash(recipe))
                  fail('Application details changed. Apply them again.', 409);
              },
              headers: current['@odata.etag'] ? { 'If-Match': current['@odata.etag'] } : {},
            },
          );
          if (!hasDetails(await this.deployment.app(tenant, publication.appId), wanted))
            fail('Intune has not confirmed the details. Reload before retrying.', 409);
          return 'updated';
        });
      } catch (error) {
        row.status = 'failed';
        row.error = error.message;
      }
      results.push(row);
    }
    this.store.audit(actor, tenant.id, 'profile.app-details.applied', {
      recipeId,
      updated: results.filter((r) => r.status === 'updated').length,
      failed: results.filter((r) => r.status === 'failed').length,
    });
    return { recipeId, results };
  }
  async editAssignment(tenant, id, assignmentId, input, actor, remove = false) {
    const data = z
      .object({
        revision,
        filter: filterSchema.nullable().optional(),
        deliveryOptimizationPriority: z.enum(['notConfigured', 'foreground']).optional(),
        intent: z
          .enum(['required', 'available', 'uninstall', 'availableWithoutEnrollment'])
          .optional(),
        notifications: z.enum(['showAll', 'showReboot', 'hideAll']).optional(),
        timing: z.enum(['preserve', 'default', 'custom']).default('preserve'),
        startDateTime: z.string().datetime().optional(),
        deadlineDateTime: z.string().datetime().optional(),
        useLocalTime: z.boolean().optional(),
        restartGrace: restartGraceSchema.nullable().optional(),
      })
      .parse(input);
    return this.exclusive(tenant, id, async () => {
      await this.deployment.app(tenant, id);
      const path = `${base}/${id}/assignments`,
        rows = await this.graph.list(tenant, path),
        old = rows.find((a) => a.id === assignmentId);
      if (hash(rows) !== data.revision)
        fail('Assignments changed in Intune. Reload before saving.', 409);
      if (!old) fail('Assignment no longer exists', 404);
      const target = { ...old.target },
        settings = { ...old.settings };
      if (!remove) {
        if (data.notifications) settings.notifications = data.notifications;
        if (data.timing === 'default') settings.installTimeSettings = null;
        if (data.deliveryOptimizationPriority !== undefined)
          settings.deliveryOptimizationPriority = data.deliveryOptimizationPriority;
        if (data.filter !== undefined) {
          if (target['@odata.type']?.includes('exclusion'))
            fail('Filters are supported on included targets; keep exclusion groups unfiltered.');
          await this.deployment.controls?.validate(tenant, [data]);
          target.deviceAndAppManagementAssignmentFilterId = data.filter?.id || null;
          target.deviceAndAppManagementAssignmentFilterType = data.filter?.mode || 'none';
        }
        if (data.timing === 'custom') {
          if (
            !data.startDateTime ||
            !data.deadlineDateTime ||
            Date.parse(data.deadlineDateTime) < Date.parse(data.startDateTime)
          )
            fail('Deadline must follow the start time');
          settings.installTimeSettings = {
            ...settings.installTimeSettings,
            '@odata.type': '#microsoft.graph.mobileAppInstallTimeSettings',
            useLocalTime: !!data.useLocalTime,
            startDateTime: data.startDateTime,
            deadlineDateTime: data.deadlineDateTime,
          };
        }
        if (data.restartGrace !== undefined) {
          if (target['@odata.type']?.includes('exclusion'))
            fail('Restart settings apply to included targets.');
          if (data.restartGrace && (data.intent || old.intent) === 'uninstall')
            fail('Uninstall assignments use Intune’s default restart settings.');
          settings.restartSettings = data.restartGrace ? restartSettings(data.restartGrace) : null;
        }
        if (this.binding(tenant, id)?.updatesOnly && data.intent && data.intent !== 'required')
          fail('Update-only apps require Required intent');
        if (target.groupId) await this.graph.validateGroups(tenant, [target.groupId]);
      }
      // Check again after live group validation; preserve the original target, filters and untouched settings.
      if (hash(await this.graph.list(tenant, path)) !== data.revision)
        fail('Assignments changed during validation. Reload before saving.', 409);
      this.assertEditable(tenant, id);
      this.deployment.controls?.directory(tenant);
      this.store.audit(
        actor,
        tenant.id,
        remove ? 'assignment.removal.requested' : 'assignment.edit.requested',
        { appId: id, assignmentId, changes: data },
      );
      await this.graph.request(
        tenant,
        `${path}/${encodeURIComponent(assignmentId)}`,
        remove ? 'DELETE' : 'PATCH',
        remove
          ? undefined
          : {
              '@odata.type': '#microsoft.graph.mobileAppAssignment',
              intent: data.intent || old.intent,
              target,
              settings,
            },
        { beforeWrite: () => this.beforeWrite(tenant, id) },
      );
      const result = await this.detail(tenant, id),
        saved = result.assignments.find((a) => a.id === assignmentId);
      if (
        remove
          ? saved
          : !saved ||
            saved.intent !== (data.intent || old.intent) ||
            hash(withoutNullProperties(saved.target)) !== hash(withoutNullProperties(target))
      )
        fail('Intune has not confirmed the assignment change. Reload before retrying.');
      if (!remove && data.notifications && saved.settings?.notifications !== data.notifications)
        fail('Intune has not confirmed notification settings. Reload before retrying.');
      if (
        !remove &&
        data.deliveryOptimizationPriority !== undefined &&
        saved.settings?.deliveryOptimizationPriority !== data.deliveryOptimizationPriority
      )
        fail('Intune has not confirmed download priority. Reload before retrying.');
      if (
        !remove &&
        data.timing === 'custom' &&
        (['startDateTime', 'deadlineDateTime'].some(
          (k) => Date.parse(saved.settings?.installTimeSettings?.[k]) !== Date.parse(data[k]),
        ) ||
          saved.settings?.installTimeSettings?.useLocalTime !== !!data.useLocalTime)
      )
        fail('Intune has not confirmed installation timing. Reload before retrying.');
      if (!remove && data.restartGrace !== undefined) {
        const got = saved.settings?.restartSettings,
          want = data.restartGrace && restartSettings(data.restartGrace);
        if (
          want
            ? !got ||
              ['gracePeriodInMinutes', 'countdownDisplayBeforeRestartInMinutes'].some(
                (k) => got[k] !== want[k],
              ) ||
              (got.restartNotificationSnoozeDurationInMinutes ?? null) !==
                (want.restartNotificationSnoozeDurationInMinutes ?? null)
            : got
        )
          fail('Intune has not confirmed restart settings. Reload before retrying.');
      }
      if (!remove && data.timing === 'default' && saved.settings?.installTimeSettings)
        fail('Intune has not confirmed default timing. Reload before retrying.');
      this.store.audit(actor, tenant.id, remove ? 'assignment.removed' : 'assignment.edited', {
        appId: id,
        assignmentId,
      });
      return result;
    });
  }
  observeLink(tenant, app) {
    const binding = this.binding(tenant, app.id),
      context = liveContext(app);
    // An operator's selection is never evidence. Only establish an unknown adoption from a
    // successful full single-app read agreeing with its profile; never rewrite an established binding.
    if (
      binding?.bindingKind === 'deploymentLink' &&
      bindingContext(binding) === 'unknown' &&
      context !== 'unknown' &&
      context === effectiveContext(this.store.get('recipe', binding.recipeId, tenant.id))
    ) {
      const { bindingKind, ...record } = binding;
      return {
        ...this.store.put('deploymentLink', {
          ...record,
          inventoryOnly: false,
          observedContext: {
            value: context,
            observedAt: new Date(this.store.now()).toISOString(),
            lastModifiedDateTime: app.lastModifiedDateTime || null,
          },
        }),
        bindingKind,
      };
    }
    return binding;
  }
  async link(tenant, id, input, actor) {
    const { recipeId, updatesOnly } = z
        .object({ recipeId: z.string().min(1).max(200), updatesOnly: z.boolean() })
        .parse(input),
      recipe = this.store.get('recipe', recipeId, tenant.id);
    if (!recipe) fail('Recipe not found in this customer', 404);
    let app;
    try {
      app = await this.deployment.app(tenant, id);
    } catch (error) {
      if (error.status !== 403) throw error;
      app = { id: uuid.parse(id) };
    }
    const old = this.binding(tenant, id);
    if (old && old.recipeId !== recipeId)
      fail('This Intune app is already linked to another recipe');
    const context = liveContext(app);
    if (context !== 'unknown') assertLiveContext(app, effectiveContext(recipe));
    if (
      !architectureMatches(
        (old?.buildId
          ? this.store.get('build', old.buildId, tenant.id)?.recipe?.architecture
          : null) || namedArchitecture(app.displayName),
        recipe.architecture,
      )
    )
      fail(
        'The Intune app architecture conflicts with, or does not establish, this ARM64 profile. Review the application variant before linking.',
      );
    this.beforeWrite(tenant, id);
    this.deployment.assertLifecycleAvailable?.(tenant.id, id, recipeId);
    const result = old
      ? this.observeLink(tenant, app)
      : this.store.put('deploymentLink', {
          id: tenant.id + ':' + id,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          appId: id,
          recipeId,
          version: app.displayVersion,
          updatesOnly,
          inventoryOnly: context === 'unknown',
          observedContext: {
            value: context,
            observedAt: new Date(this.store.now()).toISOString(),
            lastModifiedDateTime: app.lastModifiedDateTime || null,
          },
        });
    this.store.audit(actor, tenant.id, 'deployment.linked', { appId: id, recipeId, updatesOnly });
    return result;
  }
  async publishedRelease(tenant, recipe, release, updatesOnly) {
    // Automatic updates follow vendor releases, independently of packaging-script changes.
    if (!release?.version) return null;
    const candidates = this.store
      .all('publication', tenant.id)
      .filter(
        (p) =>
          !p.deletedAt &&
          p.recipeId === recipe.id &&
          p.version === release.version &&
          bindingContext(p) === effectiveContext(recipe) &&
          p.updatesOnly === updatesOnly &&
          !['pending', 'failed'].includes(p.configurationStatus),
      );
    for (const p of candidates) {
      const build = this.store.get('build', p.buildId, tenant.id);
      if (!build?.recipe || recipeIdentity(build.recipe) !== recipeIdentity(recipe)) continue;
      if (
        ['github', 'vendor'].includes(recipe.source) &&
        build.release?.sourceFingerprint !== release.sourceFingerprint
      )
        continue;
      try {
        const app = await this.deployment.app(tenant, p.appId),
          current = this.store.get('publication', p.id, tenant.id);
        if (
          current &&
          bindingContext(current) === effectiveContext(recipe) &&
          liveContext(app) === effectiveContext(recipe) &&
          !current.deletedAt &&
          !['pending', 'failed'].includes(current.configurationStatus) &&
          app.publishingState === 'published' &&
          app.committedContentVersion &&
          app.displayVersion === release.version
        )
          return current;
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    }
    return null;
  }
  async publication(tenant, build, updatesOnly) {
    const context = buildContext(build),
      version = build.release?.version;
    const matchesBuild = (p) =>
      !p.deletedAt &&
      p.recipeId === build.recipeId &&
      (!p.directoryId || p.directoryId === tenant.directoryId) &&
      bindingContext(p) === context &&
      (p.buildId === build.id || (build.buildKey && p.buildKey === build.buildKey)) &&
      p.updatesOnly === updatesOnly;
    const candidates = this.store.all('publication', tenant.id).filter(matchesBuild);
    let drifted = false;
    for (const p of candidates) {
      try {
        const app = await this.deployment.app(tenant, p.appId);
        if (liveContext(app) !== context) continue;
        const current = this.store.get('publication', p.id, tenant.id);
        if (!current || current.deletedAt) continue;
        if (
          current.appId !== p.appId ||
          current.buildId !== p.buildId ||
          !matchesBuild(current) ||
          !version ||
          (current.version && current.version !== version) ||
          app.displayVersion !== version ||
          (current.contentVersion && app.committedContentVersion !== current.contentVersion)
        ) {
          drifted = true;
          continue;
        }
        if (app.publishingState !== 'published' || !app.committedContentVersion) continue;
        if (current.contentVersion) return current;
        // The Graph read has completed. With no further await, concurrent reuses see
        // this baseline and compare it instead of replacing it.
        return this.store.transaction(() => {
          const contentVersion = app.committedContentVersion;
          const adopted = this.store.put('publication', { ...current, contentVersion });
          this.store.audit('inventory', tenant.id, 'intune.publication.content-revision-adopted', {
            publicationId: current.id,
            appId: current.appId,
            contentVersion,
          });
          return adopted;
        });
      } catch (e) {
        if (e.status !== 404) throw e;
      }
    }
    if (drifted)
      throw Object.assign(
        Error(
          'The live application version or committed content could not be verified against the saved publication. Review the published app before reusing it.',
        ),
        { status: 409, code: 'PUBLICATION_DRIFT' },
      );
    return null;
  }
  async duplicateCandidates(tenant, build, updatesOnly) {
    const list = await this.sync(tenant),
      candidates = list.apps.filter(
        (a) =>
          architectureMatches(a.architecture, build.recipe.architecture) &&
          a.state === 'published' &&
          normal(a.publisher) === normal(build.recipe.publisher) &&
          [
            build.recipe.name,
            profileLabel(this.store.get('recipe', build.recipeId, tenant.id) || build.recipe),
          ].some((n) => normal(a.name).startsWith(normal(n))) &&
          a.version === build.release.version,
      );
    return {
      duplicates: candidates.filter(
        (a) =>
          (a.installContext === 'unknown' || a.installContext === buildContext(build)) &&
          (!this.binding(tenant, a.id) ||
            (this.binding(tenant, a.id).recipeId === build.recipeId &&
              this.binding(tenant, a.id).updatesOnly === updatesOnly)),
      ),
      otherContexts: candidates
        .filter((a) => a.installContext !== 'unknown' && a.installContext !== buildContext(build))
        .map((a) => ({
          ...a,
          label: 'same product, other installation context',
          reusable: false,
          adoptable: false,
        })),
    };
  }
  async duplicates(tenant, build, updatesOnly) {
    return (await this.duplicateCandidates(tenant, build, updatesOnly)).duplicates;
  }
}

export function registerInventory(scoped, { inventory, deployment, worker, store }) {
  registerIntuneViews(scoped, store);
  scoped.get('/deployments', async (req, res) =>
    res.json(
      await (req.query.view === 'inventory'
        ? inventory.displayInventory(req.tenant)
        : inventory.sync(req.tenant)),
    ),
  );
  scoped.get('/deployments/:appId', async (req, res) =>
    res.json(await inventory.detail(req.tenant, uuid.parse(req.params.appId))),
  );
  scoped.put('/deployments/:appId', async (req, res) =>
    res.json(
      await inventory.editMetadata(req.tenant, uuid.parse(req.params.appId), req.body, req.user.id),
    ),
  );
  scoped.post('/recipes/:recipeId/app-details/apply', async (req, res) =>
    res.json(await inventory.applyProfileDetails(req.tenant, req.params.recipeId, req.user.id)),
  );
  scoped.put('/deployments/:appId/assignments/:assignmentId', async (req, res) =>
    res.json(
      await inventory.editAssignment(
        req.tenant,
        uuid.parse(req.params.appId),
        req.params.assignmentId,
        req.body,
        req.user.id,
      ),
    ),
  );
  scoped.delete('/deployments/:appId/assignments/:assignmentId', async (req, res) =>
    res.json(
      await inventory.editAssignment(
        req.tenant,
        uuid.parse(req.params.appId),
        req.params.assignmentId,
        req.body,
        req.user.id,
        true,
      ),
    ),
  );
  scoped.post('/deployments/:appId/link', async (req, res) =>
    res.json(await inventory.link(req.tenant, uuid.parse(req.params.appId), req.body, req.user.id)),
  );
  scoped.get('/deployments/:appId/dependencies', async (req, res) =>
    res.json(await deployment.dependencies(req.tenant, uuid.parse(req.params.appId))),
  );
  scoped.put('/deployments/:appId/dependencies', async (req, res) =>
    res.json(
      await deployment.setDependencies(
        req.tenant,
        uuid.parse(req.params.appId),
        req.body,
        req.user.id,
      ),
    ),
  );
  scoped.post('/deployments/:appId/assignments', async (req, res) => {
    const appId = uuid.parse(req.params.appId);
    inventory.assertEditable(req.tenant, appId);
    const remote = await deployment.app(req.tenant, appId);
    const binding = inventory.binding(req.tenant, appId),
      pub = {
        ...(binding?.bindingKind === 'publication' ? { id: binding.id } : {}),
        buildId: binding?.buildId,
        tenantId: req.tenant.id,
        appId,
        name: remote.displayName,
        recipeId: binding?.recipeId || 'intune:' + appId,
        updatesOnly: !!binding?.updatesOnly,
      };
    const assignment = deployment.checkDirect(pub, req.body);
    await deployment.graph.validateGroups(req.tenant, [
      ...assignment.groupIds,
      ...assignment.excludeGroupIds,
    ]);
    await deployment.controls?.validate(req.tenant, [assignment]);
    deployment.checkDirect(pub, assignment);
    if (
      store
        .all('job', req.tenant.id)
        .some(
          (j) =>
            j.kind === 'assign' &&
            j.payload.externalApp?.appId === appId &&
            ['queued', 'running'].includes(j.status),
        )
    )
      fail('An assignment is already queued for this app', 409);
    const job = worker.enqueue(
      'assign',
      req.tenant.id,
      {
        recipeId: pub.recipeId,
        directoryId: req.tenant.directoryId,
        externalApp: pub,
        assignment,
        assignmentAt: new Date(store.now()).toISOString(),
      },
      'operator',
    );
    store.audit(req.user.id, req.tenant.id, 'assignment.requested', { appId, jobId: job.id });
    res.status(202).json({
      ...job,
      warnings: await profileWarnings(
        store,
        req.tenant,
        pub.recipeId,
        [assignment],
        deployment.graph,
      ),
    });
  });
}
