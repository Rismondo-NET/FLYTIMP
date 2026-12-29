import { configurationFailureClass } from './graph-errors.js';
import {
  ApplicationLocks,
  applicationLockConflict,
  configurationResumable,
  currentLockHolder,
  withLifecycleIdentity,
} from './lifecycle-conflicts.js';
import { deferredDelivery } from './delivery-outcome.js';
import { boundedErrorDetails } from './error-details.js';
import { ASSIGNMENT_SETTLE_MS } from './inventory-settle.js';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { monotonicNow } from './clock.js';
import { z } from 'zod';
import {
  effectiveContext,
  liveContext,
  assertBoundContext,
  assertRelationshipApps,
  contextError,
} from './installation-context.js';

export function assertProvisioningContext(context, feature = 'esp') {
  if (context === 'system') return;
  // Device preparation explicitly requires System during OOBE:
  // https://learn.microsoft.com/en-us/autopilot/device-preparation/tutorial/user-driven/entra-join-assign-apps-scripts
  // ESP documents user-targeted Win32 apps in account setup, with hybrid/device-targeting exclusions:
  // https://learn.microsoft.com/en-us/intune/device-enrollment/windows/setup-status-page#account-setup
  // Our selectedMobileAppIds binding does not establish account phase, join type or user targeting.
  const reason =
    feature === 'devicePreparation'
      ? 'Autopilot device preparation requires system-context applications during OOBE.'
      : feature === 'esp'
        ? 'User-context Win32 apps in this unqualified ESP blocking list are not documented as supported; account-setup phase and user targeting are not established.'
        : `${feature}: user-context applications are not documented as supported.`;
  throw contextError('INSTALL_CONTEXT_UNSUPPORTED_PROVISIONING', reason);
}

const beta = 'https://graph.microsoft.com/beta',
  apps = '/deviceAppManagement/mobileApps',
  esp = '/deviceManagement/deviceEnrollmentConfigurations',
  tags = '/deviceManagement/roleScopeTags',
  categories = '/deviceAppManagement/mobileAppCategories';
const espType = '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration';
export const espBlocksAll = (profile) =>
  profile?.['@odata.type'] === espType &&
  Array.isArray(profile.selectedMobileAppIds) &&
  !profile.selectedMobileAppIds.length;
const isSelectedEsp = (profile) =>
  profile?.['@odata.type'] === espType &&
  profile.showInstallationProgress !== false &&
  Array.isArray(profile.selectedMobileAppIds) &&
  profile.selectedMobileAppIds.length > 0;
export const espBlocksAllMessage =
  'This ESP blocks on all apps. Edit it in Intune to select specific applications.';
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,150}$/),
  ids = z
    .array(id)
    .max(100)
    .transform((v) => [...new Set(v)]);
export const intuneConfigurationSchema = z
  .object({
    purpose: z.enum(['install', 'update']).default('install'),
    espProfileIds: ids.default([]),
    scopeTagIds: ids.default([]),
    categoryIds: ids.default([]),
  })
  .strict()
  .superRefine((v, c) => {
    if (v.purpose === 'update' && v.espProfileIds.length)
      c.addIssue({
        code: 'custom',
        message: 'Update-only applications cannot be ESP blocking applications.',
      });
  });
const names = z.array(z.string().trim().min(1).max(256)).max(100);
export const intuneConfigurationIntentSchema = z
  .object({
    purpose: z.enum(['install', 'update']).default('install'),
    espProfiles: names.default([]),
    scopeTags: names.default([]),
    categories: names.default([]),
  })
  .strict();
const unique = (v) => [...new Set(v)],
  same = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const collections = { espProfiles: esp, scopeTags: tags, categories };

export class IntuneConfiguration {
  constructor(store, graph, options = {}) {
    this.store = store;
    this.graph = graph;
    this.options = options;
    this.now = options.now || store.now;
    this.monotonicNow = options.monotonicNow ?? monotonicNow;
    this.locks = new ApplicationLocks(() => this.now());
  }
  activeReferences(tenantId) {
    return this.store
      .all('intuneConfigurationOperation', tenantId)
      .filter((r) => !['completed', 'cancelled'].includes(r.status));
  }
  cancel(tenant, operationId, actor, { transitionId = undefined } = {}) {
    const operation = this.store.get('intuneConfigurationOperation', operationId, tenant.id);
    const plan = transitionId && this.store.get('versionTransition', transitionId, tenant.id);
    const currentTenant = this.store.get('tenant', tenant.id);
    // A terminal transition can close only its own abandoned journal after a rebind.
    const abandoned =
      plan?.status === 'cancelled' &&
      currentTenant?.directoryId === tenant.directoryId &&
      plan.directoryId !== tenant.directoryId &&
      operation?.directoryId === plan.directoryId &&
      operation?.sourceAppId === plan.sourceAppId &&
      operation?.targetAppId === plan.targetAppId &&
      plan.steps.some((step) => step.kind === 'integration' && step.snapshot?.id === operationId);
    if (!abandoned) {
      this.current(tenant);
      if (!operation || operation.directoryId !== tenant.directoryId)
        fail('Configuration operation not found', 404);
    }
    if (this.locks.has(tenant.id + ':configuration'))
      fail('Wait for the current configuration write to finish.');
    if (
      this.store
        .all('versionTransition', tenant.id)
        .some(
          (p) =>
            !['completed', 'cancelled'].includes(p.status) &&
            p.steps.some((s) => s.snapshot?.id === operationId),
        )
    )
      fail('Cancel the owning version transition first.');
    const result = this.store.put('intuneConfigurationOperation', {
      ...operation,
      status: 'cancelled',
      cancelledAt: new Date(this.now()).toISOString(),
      cancelledBy: actor,
    });
    this.store.audit(actor, tenant.id, 'intune.configuration.cancelled', {
      operationId,
      retainedAppliedChanges: true,
    });
    return result;
  }
  current(tenant, directoryId = tenant.directoryId) {
    const current = this.store.get('tenant', tenant.id) || tenant;
    if (
      !directoryId ||
      current.directoryId !== directoryId ||
      current.connectionStatus === 'disconnected'
    )
      fail('Reconnect the original customer directory before applying Intune configuration.');
    return current;
  }
  binding(tenant, recipeId, purpose = 'install') {
    return (
      this.store
        .all('intuneConfiguration', tenant.id)
        .find(
          (r) =>
            r.directoryId === tenant.directoryId &&
            r.recipeId === recipeId &&
            r.purpose === purpose,
        ) || { recipeId, purpose, espProfileIds: [], scopeTagIds: [], categoryIds: [] }
    );
  }
  view(tenant) {
    return {
      directoryId: tenant.directoryId,
      bindings: this.store
        .all('intuneConfiguration', tenant.id)
        .filter((r) => r.directoryId === tenant.directoryId),
      operations: this.store
        .all('intuneConfigurationOperation', tenant.id)
        .filter((r) => r.directoryId === tenant.directoryId)
        .slice(-100)
        .map((r) => ({ ...r, resumable: configurationResumable(this.store, tenant.id, r) })),
      permissions: {
        esp: 'DeviceManagementServiceConfig.ReadWrite.All',
        scopeTags: 'DeviceManagementRBAC.Read.All',
        categories: 'DeviceManagementApps.ReadWrite.All',
      },
      beta: ['ESP selectedMobileAppIds', 'Intune scope tags'],
    };
  }
  async lookup(tenant, kind, { offset = 0, limit = 50, search = '' } = {}) {
    this.current(tenant);
    if (!collections[kind]) fail('Unknown Intune picker', 400);
    const rows = await this.graph.list(tenant, beta + collections[kind]);
    this.current(tenant);
    const filtered = rows
      .filter((r) => kind !== 'espProfiles' || r['@odata.type'] === espType)
      .filter((r) =>
        String(r.displayName || '')
          .toLowerCase()
          .includes(search.toLowerCase()),
      )
      .sort((a, b) => String(a.displayName).localeCompare(String(b.displayName)));
    return {
      directoryId: tenant.directoryId,
      items: filtered.slice(offset, offset + limit).map((r) => ({
        id: r.id,
        displayName: r.displayName,
        ...(kind === 'espProfiles'
          ? {
              appCount: r.selectedMobileAppIds?.length || 0,
              capacity: 100,
              selectedMode: isSelectedEsp(r),
            }
          : {}),
      })),
      total: filtered.length,
      offset,
      nextOffset: offset + limit < filtered.length ? offset + limit : null,
    };
  }
  /**
   * @param tenant
   * @param binding
   * @param {{targetAppId?: string, sourceAppId?: string, context?: string}} [options]
   */
  async validate(tenant, binding, { targetAppId, sourceAppId, context } = {}) {
    this.current(tenant);
    if (binding.espProfileIds.length) {
      if (targetAppId) {
        const app = await this.graph.request(tenant, beta + apps + '/' + targetAppId);
        assertBoundContext(this.store, tenant.id, targetAppId, app);
        assertProvisioningContext(liveContext(app));
      } else if (context) assertProvisioningContext(context);
    }
    const result = { espProfiles: [], scopeTags: [], categories: [] };
    for (const [kind, key] of [
      ['espProfiles', 'espProfileIds'],
      ['scopeTags', 'scopeTagIds'],
      ['categories', 'categoryIds'],
    ])
      for (const value of binding[key]) {
        const row = await this.graph.request(
          tenant,
          beta + collections[kind] + '/' + id.parse(value),
        );
        if (row.id !== value) fail('Intune returned a different configuration identity.');
        if (kind === 'espProfiles') {
          if (binding.purpose === 'update')
            fail('Update-only applications cannot be ESP blocking applications.');
          if (espBlocksAll(row)) fail(espBlocksAllMessage);
          if (!isSelectedEsp(row))
            fail('Choose an ESP profile configured to track selected applications.');
          const remaining = row.selectedMobileAppIds.filter(
            (v) => v !== sourceAppId && v !== targetAppId,
          );
          if (remaining.length >= 100)
            fail(`ESP profile ${row.displayName || row.id} is full (100 applications).`);
        }
        result[kind].push(row);
      }
    this.current(tenant);
    return result;
  }
  async save(tenant, recipeId, input, actor) {
    const binding = intuneConfigurationSchema.parse(input);
    if (!this.store.get('recipe', recipeId, tenant.id)) fail('Deployment profile not found', 404);
    this.options.assertAvailable?.(tenant.id, undefined, recipeId);
    const rows = await this.validate(tenant, binding, {
      context: effectiveContext(this.store.get('recipe', recipeId, tenant.id)),
    });
    this.current(tenant);
    this.options.assertAvailable?.(tenant.id, undefined, recipeId);
    const saved = this.store.put('intuneConfiguration', {
      ...binding,
      id: digest([tenant.id, tenant.directoryId, recipeId, binding.purpose]),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId,
      intent: {
        purpose: binding.purpose,
        espProfiles: rows.espProfiles.map((r) => r.displayName),
        scopeTags: rows.scopeTags.map((r) => r.displayName),
        categories: rows.categories.map((r) => r.displayName),
      },
    });
    this.store.audit(actor, tenant.id, 'intune.configuration.saved', {
      recipeId,
      purpose: binding.purpose,
    });
    return saved;
  }
  exportIntent(tenant, recipeId, purpose = 'install') {
    const b = this.binding(tenant, recipeId, purpose);
    return b.intent
      ? structuredClone(b.intent)
      : { purpose, espProfiles: [], scopeTags: [], categories: [] };
  }
  async resolveIntent(tenant, input) {
    const intent = intuneConfigurationIntentSchema.parse(input),
      binding = { purpose: intent.purpose };
    for (const [kind, key] of [
      ['espProfiles', 'espProfileIds'],
      ['scopeTags', 'scopeTagIds'],
      ['categories', 'categoryIds'],
    ]) {
      binding[key] = [];
      if (!intent[kind].length) continue;
      const rows = await this.graph.list(tenant, beta + collections[kind]);
      for (const name of unique(intent[kind])) {
        const matches = rows.filter(
          (r) => r.displayName === name && (kind !== 'espProfiles' || r['@odata.type'] === espType),
        );
        if (matches.length !== 1)
          fail(
            `Map ${kind}: ${name} to exactly one object in this customer; ${matches.length} matches found.`,
          );
        binding[key].push(matches[0].id);
      }
    }
    await this.validate(tenant, intuneConfigurationSchema.parse(binding));
    return binding;
  }
  async saveIntent(tenant, recipeId, intent, actor) {
    return this.save(tenant, recipeId, await this.resolveIntent(tenant, intent), actor);
  }
  async createCategory(tenant, input, actor) {
    const { displayName } = z
      .object({ displayName: z.string().trim().min(1).max(256) })
      .strict()
      .parse(input);
    this.current(tenant);
    const key = tenant.id + ':category';
    if (this.locks.has(key)) fail('A category creation is already running.');
    this.locks.add(key);
    try {
      const existing = (await this.graph.list(tenant, categories)).filter(
        (r) => r.displayName.toLowerCase() === displayName.toLowerCase(),
      );
      if (existing.length > 1)
        fail('Multiple categories share this name. Resolve the ambiguity in Intune.');
      if (existing.length) return { ...existing[0], reconciled: true };
      this.current(tenant);
      let created;
      try {
        created = await this.graph.request(
          tenant,
          categories,
          'POST',
          { '@odata.type': '#microsoft.graph.mobileAppCategory', displayName },
          { beforeWrite: () => this.current(tenant) },
        );
      } catch (error) {
        this.current(tenant);
        const found = (await this.graph.list(tenant, categories)).filter(
          (r) => r.displayName === displayName,
        );
        if (found.length !== 1) throw error;
        created = { ...found[0], reconciled: true };
      }
      this.current(tenant);
      this.store.audit(actor, tenant.id, 'intune.category.created', {
        categoryId: created.id,
        displayName,
      });
      return created;
    } finally {
      this.locks.delete(key);
    }
  }
  async previewTransition(tenant, sourceAppId, targetAppId, context = {}) {
    const publication =
      context.publication ||
      this.store.all('publication', tenant.id).find((p) => p.appId === targetAppId && !p.deletedAt);
    if (!publication) fail('A customer publication is required to configure Intune.', 404);
    const purpose = publication.updatesOnly ? 'update' : 'install',
      binding = this.binding(tenant, publication.recipeId, purpose);
    if (binding.directoryId && binding.directoryId !== tenant.directoryId)
      fail('Configuration belongs to a different customer directory.');
    const source = sourceAppId
        ? await this.graph.request(tenant, beta + apps + '/' + sourceAppId)
        : null,
      target = await this.graph.request(tenant, beta + apps + '/' + targetAppId);
    if (sourceAppId)
      await assertRelationshipApps(this.store, this.graph, tenant, sourceAppId, [targetAppId]);
    const desired = {
      ...binding,
      scopeTagIds: unique([...(source?.roleScopeTagIds || []), ...binding.scopeTagIds]),
      categoryIds: unique([
        ...(sourceAppId
          ? (await this.graph.list(tenant, apps + '/' + sourceAppId + '/categories')).map(
              (r) => r.id,
            )
          : []),
        ...binding.categoryIds,
      ]),
      espProfileIds: [...binding.espProfileIds],
    };
    // Update-only apps cannot be ESP blocking applications, so only an installation app carries ESP membership.
    // A profile that still waits for an older version of the same deployment waits for the new one instead.
    const replaced = unique([sourceAppId, ...(context.replaceAppIds || [])].filter(Boolean));
    if (sourceAppId && purpose === 'install') {
      const profiles = await this.graph.list(tenant, beta + esp);
      desired.espProfileIds = unique([
        ...desired.espProfileIds,
        ...profiles
          .filter(
            (r) =>
              r['@odata.type'] === espType &&
              r.showInstallationProgress !== false &&
              replaced.some((v) => r.selectedMobileAppIds?.includes(v)),
          )
          .map((r) => r.id),
      ]);
    }
    await this.validate(tenant, desired, { sourceAppId, targetAppId });
    const steps = [];
    if (desired.scopeTagIds.length)
      steps.push({
        kind: 'tags',
        ids: desired.scopeTagIds,
        sourceIds: (source?.roleScopeTagIds || []).filter((v) => !binding.scopeTagIds.includes(v)),
      });
    for (const categoryId of desired.categoryIds)
      steps.push({
        kind: 'category',
        categoryId,
        fromSource: !!sourceAppId && !binding.categoryIds.includes(categoryId),
      });
    for (const profileId of desired.espProfileIds)
      steps.push({
        kind: 'esp',
        profileId,
        sourceAppId,
        ...(replaced.length > 1 ? { replaceAppIds: replaced } : {}),
        requireSource: !!sourceAppId && !binding.espProfileIds.includes(profileId),
      });
    return {
      id: randomUUID(),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId: publication.recipeId,
      purpose,
      targetAppId,
      sourceAppId,
      targetContentVersion: target.committedContentVersion,
      steps: steps.map((s, index) => ({ ...s, id: String(index), status: 'pending' })),
    };
  }
  // The publication's current Intune configuration operation, if any.
  publicationOperation(tenant, publication) {
    return this.store
      .all('intuneConfigurationOperation', tenant.id)
      .find(
        (r) =>
          r.directoryId === tenant.directoryId &&
          r.publicationId === publication.id &&
          r.status !== 'cancelled',
      );
  }
  /**
   * @param {object} tenant
   * @param {object} publication
   * @param {{beforeWrite?: () => void, origin?: 'publication' | 'operator'}} [options] Who starts
   *   the operation: the automatic publication configuration or an operator. Without an explicit
   *   origin, an operator's console request starts it as the operator; any other work as the
   *   automatic publication configuration.
   */
  async applyPublication(tenant, publication, { beforeWrite = () => {}, origin = undefined } = {}) {
    origin ??= currentLockHolder()?.type === 'operator' ? 'operator' : 'publication';
    const existing = this.publicationOperation(tenant, publication);
    const binding = this.binding(
      tenant,
      publication.recipeId,
      publication.updatesOnly ? 'update' : 'install',
    );
    if (!existing && !binding.id) return { status: 'unconfigured' };
    // An operation handed back to an operator is resumed only by an operator, never automatically.
    const handedBack = ['operator', 'ownerless'].includes(existing?.failureClass);
    if (handedBack && origin !== 'operator')
      throw Object.assign(
        Error(
          'An operator must resume or cancel the stopped Intune configuration operation of this publication. Automatic configuration never resumes it.',
        ),
        { status: 409, code: 'WRITE_CONFIGURATION_REVIEW', operationId: existing.id },
      );
    const key = tenant.id + ':' + publication.appId,
      locks = this.options.locks || new Set();
    if (locks.has(key))
      throw applicationLockConflict(
        locks,
        key,
        'Another deployment edit is using this application.',
      );
    locks.add(key);
    try {
      // The configuration acts for its publication and operation: work waiting for them never
      // holds it back before that work has written.
      const identity = {
        publicationId: publication.id,
        ...(existing ? { operationId: existing.id } : {}),
      };
      const guard = () =>
        withLifecycleIdentity(identity, () => {
          beforeWrite();
          this.current(tenant);
          this.options.assertAvailable?.(tenant.id, publication.appId, publication.recipeId);
        });
      guard();
      const snapshot = existing || {
        ...(await this.previewTransition(tenant, null, publication.appId, { publication })),
        publicationId: publication.id,
        origin,
      };
      guard();
      // The operator's explicit resume ends the hand-back once the operation starts writing. The
      // publication's configuration is finished only by its full configuration, never here.
      return await this.applyTransition(tenant, snapshot, {
        beforeWrite: guard,
        resumeHandBack: handedBack,
      });
    } finally {
      locks.delete(key);
    }
  }
  async acquireConfigurationLock(key) {
    if (this.locks.has(key)) {
      const deadline = this.monotonicNow() + (this.options.lockWaitMs ?? 5000);
      do {
        const remaining = deadline - this.monotonicNow();
        if (remaining <= 0)
          throw applicationLockConflict(
            this.locks,
            key,
            'Intune configuration is busy. Retry later.',
            { code: 'INTUNE_CONFIGURATION_BUSY' },
          );
        await delay(Math.min(remaining, 25));
      } while (this.locks.has(key));
    }
    this.locks.add(key);
  }
  // A fresh hand-over previews live memberships, but an earlier dispatch can still be settling.
  // Read only the last attempt for this pair. A completed hand-over or operator cancellation
  // ends the chain, even if an older attempt still has an unresolved receipt.
  restoreHandoverDispatches(tenant, snapshot) {
    const row = this.store
      .prepare(
        `SELECT id FROM records WHERE kind='intuneConfigurationOperation' AND tenant=?
       AND json_extract(body,'$.origin')='handover' AND json_extract(body,'$.directoryId')=?
       AND json_extract(body,'$.sourceAppId')=? AND json_extract(body,'$.targetAppId')=?
       ORDER BY rowid DESC LIMIT 1`,
      )
      .get(tenant.id, tenant.directoryId, snapshot.sourceAppId, snapshot.targetAppId);
    const previous = row && this.store.get('intuneConfigurationOperation', row.id, tenant.id);
    if (
      !previous?.handoverHealReason ||
      previous.recipeId !== snapshot.recipeId ||
      previous.targetContentVersion !== snapshot.targetContentVersion
    )
      return;
    for (const step of snapshot.steps) {
      const earlier = previous.steps.find(
        (old) =>
          old.kind === step.kind &&
          old.profileId === step.profileId &&
          old.categoryId === step.categoryId,
      );
      const marker = step.kind === 'category' ? 'categoryDispatch' : 'patchDispatch';
      if (earlier?.status !== 'running' || !earlier[marker]) continue;
      step[marker] = earlier[marker];
      // A receipt confirms only its own requested membership. Re-read changed intent after settlement.
      if (
        earlier.writeAcceptedAt &&
        JSON.stringify(earlier.ids) === JSON.stringify(step.ids) &&
        JSON.stringify(earlier.replaceAppIds) === JSON.stringify(step.replaceAppIds)
      )
        step.writeAcceptedAt = earlier.writeAcceptedAt;
    }
  }
  async applyTransition(
    tenant,
    snapshot,
    {
      beforeWrite = () => {},
      afterAssignmentGuard = () => {},
      assertDispatch = () => {},
      afterWrite = () => {},
      origin = undefined,
      resumeHandBack = false,
    } = {},
  ) {
    if (snapshot.tenantId !== tenant.id || snapshot.directoryId !== tenant.directoryId)
      fail('Intune configuration belongs to a different customer directory.');
    this.current(tenant, snapshot.directoryId);
    if (
      this.store.get('intuneConfigurationOperation', snapshot.id, tenant.id)?.status === 'cancelled'
    )
      fail('Configuration operation was cancelled.');
    const key = tenant.id + ':configuration';
    await this.acquireConfigurationLock(key);
    // An operator's resume of a handed-back operation ends the hand-back at its first write.
    const endHandBack = (current) =>
      resumeHandBack && current.handedBackAt
        ? {
            failureClass: undefined,
            handedBackAt: undefined,
            lastResumeError: undefined,
            resumedAt: new Date(this.now()).toISOString(),
            resumedBy: 'operator',
          }
        : {};
    let operation;
    let guardFailed = false,
      phase = 'Intune configuration';
    const checkDispatch = () => {
      this.current(tenant, snapshot.directoryId);
      assertDispatch();
    };
    const guard = async () => {
      try {
        this.current(tenant, snapshot.directoryId);
        if (
          this.store.get('intuneConfigurationOperation', snapshot.id, tenant.id)?.status ===
          'cancelled'
        )
          fail('Configuration operation was cancelled.');
        await beforeWrite();
      } catch (error) {
        guardFailed = true;
        throw error;
      }
    };
    try {
      this.current(tenant, snapshot.directoryId);
      operation = this.store.get('intuneConfigurationOperation', snapshot.id, tenant.id);
      if (operation?.status === 'cancelled') fail('Configuration operation was cancelled.');
      if (!operation && snapshot.origin === 'handover')
        this.restoreHandoverDispatches(tenant, snapshot);
      // The operation records who started it, so recovery knows who can resume it.
      operation ||= this.store.put('intuneConfigurationOperation', {
        ...snapshot,
        ...(!snapshot.origin && origin ? { origin } : {}),
        status: 'running',
      });
      for (const original of snapshot.steps) {
        let step = operation.steps.find((s) => s.id === original.id);
        if (step.status === 'completed') continue;
        phase =
          { tags: 'Scope tags', category: 'Category', esp: 'Enrollment Status Page' }[step.kind] ||
          'Intune configuration';
        await guard();
        const app = await this.graph.request(tenant, beta + apps + '/' + snapshot.targetAppId);
        if (
          app['@odata.type'] !== '#microsoft.graph.win32LobApp' ||
          app.publishingState !== 'published' ||
          !app.committedContentVersion
        )
          fail('The target must have published, committed Win32 content.');
        if (
          snapshot.targetContentVersion &&
          app.committedContentVersion !== snapshot.targetContentVersion
        )
          fail('Target content changed after configuration preview.');
        const checkpoint = (patch) => {
          operation = this.store.get('intuneConfigurationOperation', operation.id, tenant.id);
          if (operation.status === 'cancelled') fail('Configuration operation was cancelled.');
          operation.steps = operation.steps.map((s) => (s.id === step.id ? { ...s, ...patch } : s));
          operation = this.store.put('intuneConfigurationOperation', {
            ...operation,
            ...endHandBack(operation),
            status: 'running',
            error: undefined,
          });
          step = operation.steps.find((s) => s.id === step.id);
        };
        const legacyCategoryAttempt =
          step.kind === 'category' &&
          step.status === 'running' &&
          step.categoryDispatch === undefined;
        const journalPatch = ['tags', 'esp'].includes(step.kind);
        checkpoint({
          status: 'running',
          attempts: (step.attempts || 0) + 1,
          ...(legacyCategoryAttempt
            ? { categoryDispatch: { writeStartedAt: operation.updatedAt } }
            : {}),
          ...(journalPatch && step.patchDispatch === undefined
            ? {
                patchDispatch:
                  step.status === 'running' && !step.writeAcceptedAt
                    ? { writeStartedAt: operation.updatedAt }
                    : null,
              }
            : {}),
        });
        const accepted = () => checkpoint({ writeAcceptedAt: new Date(this.now()).toISOString() });
        const waitForConfirmation = (message) => {
          if (!step.writeAcceptedAt) accepted();
          const settleUntil = Date.parse(step.writeAcceptedAt) + ASSIGNMENT_SETTLE_MS;
          if (this.now() >= settleUntil) fail(`${message} Review the live Intune configuration.`);
          throw Object.assign(deferredDelivery(message), { settleUntil });
        };
        const reconcileUncertain = (marker, readStarted, message) => {
          const pending = step[marker];
          if (!pending) return;
          const settleUntil = Date.parse(pending.writeStartedAt) + ASSIGNMENT_SETTLE_MS;
          if (!(readStarted >= settleUntil)) throw deferredDelivery(message);
          if (pending.absentReadAt >= settleUntil && pending.absentReadAt < readStarted) return;
          checkpoint({ [marker]: { ...pending, absentReadAt: readStarted } });
          throw deferredDelivery(message);
        };
        const patchDispatched = () => {
          checkDispatch();
          checkpoint({ patchDispatch: { writeStartedAt: new Date(this.now()).toISOString() } });
          return () => checkpoint({ patchDispatch: null });
        };
        if (step.kind === 'category') {
          if (
            step.fromSource &&
            !(
              await this.graph.list(
                tenant,
                beta + apps + '/' + snapshot.sourceAppId + '/categories',
              )
            ).some((r) => r.id === step.categoryId)
          )
            fail('Source category membership changed after preview.');
          await this.graph.request(tenant, beta + categories + '/' + step.categoryId);
          const path = beta + apps + '/' + snapshot.targetAppId + '/categories';
          const present = async () =>
            (await this.graph.list(tenant, path)).some((row) => row.id === step.categoryId);
          const readStarted = this.now();
          if (!(await present())) {
            const pending = step.categoryDispatch;
            const message = 'Waiting for Intune to confirm the category reference.';
            if (step.writeAcceptedAt || pending?.accepted) waitForConfirmation(message);
            reconcileUncertain('categoryDispatch', readStarted, message);
            const alreadyPresent = new Error('The category reference already exists.');
            let dispatched = false;
            try {
              await this.graph.request(
                tenant,
                path + '/$ref',
                'POST',
                { '@odata.id': beta + categories + '/' + step.categoryId },
                {
                  beforeWrite: guard,
                  afterAssignmentGuard: async () => {
                    if (await present()) throw alreadyPresent;
                    await afterAssignmentGuard();
                  },
                  onDispatch: () => {
                    checkDispatch();
                    checkpoint({
                      categoryDispatch: { writeStartedAt: new Date(this.now()).toISOString() },
                    });
                    dispatched = true;
                    return () => {
                      dispatched = false;
                      checkpoint({ categoryDispatch: null });
                    };
                  },
                },
              );
            } catch (error) {
              if (error !== alreadyPresent) {
                if (dispatched) await afterWrite();
                throw error;
              }
            }
            if (dispatched) {
              checkpoint({ categoryDispatch: { ...step.categoryDispatch, accepted: true } });
              accepted();
              await afterWrite();
            }
            if (!(await present())) waitForConfirmation(message);
          }
        } else if (step.kind === 'tags') {
          if (step.sourceIds?.length) {
            const source = await this.graph.request(
              tenant,
              beta + apps + '/' + snapshot.sourceAppId,
            );
            if (!step.sourceIds.every((v) => source.roleScopeTagIds?.includes(v)))
              fail('Source scope tags changed after preview.');
          }
          for (const tag of step.ids) await this.graph.request(tenant, beta + tags + '/' + tag);
          const readStarted = this.now();
          const path = beta + apps + '/' + snapshot.targetAppId,
            current = await this.graph.request(tenant, path),
            desired = unique([...(current.roleScopeTagIds || []), ...step.ids]);
          if (!same(current.roleScopeTagIds || [], desired)) {
            if (step.writeAcceptedAt)
              waitForConfirmation('Waiting for Intune to confirm the scope tags.');
            reconcileUncertain(
              'patchDispatch',
              readStarted,
              'Waiting for Intune to confirm the scope tags.',
            );
            await guard();
            await this.graph.request(
              tenant,
              path,
              'PATCH',
              { '@odata.type': current['@odata.type'], roleScopeTagIds: desired },
              {
                beforeWrite: guard,
                afterAssignmentGuard,
                onDispatch: patchDispatched,
                headers: current['@odata.etag'] ? { 'If-Match': current['@odata.etag'] } : {},
              },
            );
            accepted();
            await afterWrite();
          }
          const confirmed = await this.graph.request(tenant, path);
          if (!desired.every((v) => confirmed.roleScopeTagIds?.includes(v)))
            waitForConfirmation('Waiting for Intune to confirm the scope tags.');
        } else if (step.kind === 'esp') {
          const contextGuard = async () => {
            await guard();
            const live = await this.graph.request(tenant, beta + apps + '/' + snapshot.targetAppId);
            assertBoundContext(this.store, tenant.id, snapshot.targetAppId, live);
            assertProvisioningContext(liveContext(live));
            await guard();
          };
          await contextGuard();
          if (snapshot.purpose === 'update')
            fail('Update-only applications cannot be ESP blocking applications.');
          const readStarted = this.now();
          const path = beta + esp + '/' + step.profileId,
            current = await this.graph.request(tenant, path);
          if (espBlocksAll(current)) fail(espBlocksAllMessage);
          if (!isSelectedEsp(current)) fail('ESP no longer uses selected application tracking.');
          const replaced = step.replaceAppIds || [step.sourceAppId];
          if (
            step.writeAcceptedAt &&
            (!current.selectedMobileAppIds.includes(snapshot.targetAppId) ||
              replaced.some((v) => current.selectedMobileAppIds.includes(v)))
          )
            waitForConfirmation('Waiting for Intune to confirm ESP membership.');
          if (
            step.requireSource &&
            !replaced.some((v) => current.selectedMobileAppIds.includes(v)) &&
            !current.selectedMobileAppIds.includes(snapshot.targetAppId)
          )
            fail('Source ESP membership was removed externally after preview.');
          const before = current.selectedMobileAppIds,
            desired = unique([
              ...before.filter((v) => !replaced.includes(v)),
              snapshot.targetAppId,
            ]);
          if (desired.length > 100)
            fail('ESP profile is full (100 applications); free capacity before resuming.');
          if (!same(before, desired)) {
            reconcileUncertain(
              'patchDispatch',
              readStarted,
              'Waiting for Intune to confirm ESP membership.',
            );
            const latest = await this.graph.request(tenant, path);
            if (espBlocksAll(latest)) fail(espBlocksAllMessage);
            if (
              !isSelectedEsp(latest) ||
              !same(latest.selectedMobileAppIds, before) ||
              latest.version !== current.version
            )
              fail('ESP changed during validation. Resume to merge its current applications.');
            await guard();
            await this.graph.request(
              tenant,
              path,
              'PATCH',
              { '@odata.type': espType, selectedMobileAppIds: desired },
              {
                beforeWrite: async () => {
                  await contextGuard();
                  const liveProfile = await this.graph.request(tenant, path);
                  if (espBlocksAll(liveProfile)) fail(espBlocksAllMessage);
                  if (
                    !isSelectedEsp(liveProfile) ||
                    !same(liveProfile.selectedMobileAppIds, before) ||
                    liveProfile.version !== latest.version
                  )
                    fail(
                      'ESP changed during validation. Resume to merge its current applications.',
                    );
                  await guard();
                },
                afterAssignmentGuard,
                onDispatch: patchDispatched,
                headers: latest['@odata.etag'] ? { 'If-Match': latest['@odata.etag'] } : {},
              },
            );
            accepted();
            await afterWrite();
          }
          await contextGuard();
          const confirmed = await this.graph.request(tenant, path);
          if (
            !desired.every((v) => confirmed.selectedMobileAppIds?.includes(v)) ||
            replaced.some((v) => v && confirmed.selectedMobileAppIds?.includes(v))
          )
            waitForConfirmation('Waiting for Intune to confirm ESP membership.');
        } else fail('Unknown Intune configuration step.');
        await guard();
        checkpoint({ status: 'completed', completedAt: new Date(this.now()).toISOString() });
      }
      operation = this.store.put('intuneConfigurationOperation', {
        ...operation,
        ...endHandBack(operation),
        status: operation.steps.every((s) => s.status === 'completed') ? 'completed' : 'partial',
        error: undefined,
      });
      return operation;
    } catch (error) {
      const stored = this.store.get('intuneConfigurationOperation', snapshot.id, tenant.id);
      error.details = boundedErrorDetails({ ...boundedErrorDetails(error.details), phase });
      const failureClass = configurationFailureClass(error, guardFailed);
      // A hand-back that never started writing stays with the operator, with its critical item.
      if (stored && stored.status !== 'cancelled')
        this.store.put('intuneConfigurationOperation', {
          ...stored,
          status: 'partial',
          ...(stored.handedBackAt
            ? { lastResumeError: error.message }
            : { error: error.message, failureClass }),
        });
      throw error;
    } finally {
      this.locks.delete(key);
    }
  }
}

export function registerIntuneConfiguration(scoped, { intuneConfiguration: service }) {
  const input = (req) => {
    const { expectedDirectoryId, ...body } = req.body || {};
    if (expectedDirectoryId !== req.tenant.directoryId)
      fail('Customer directory changed. Reload before saving.');
    if (req.user.role === 'viewer') fail('Viewers cannot change Intune configuration.', 403);
    return body;
  };
  scoped.post('/intune-configuration/operations/:id/cancel', (req, res) => {
    input(req);
    res.json(service.cancel(req.tenant, req.params.id, req.user.id));
  });
  scoped.get('/intune-configuration', (req, res) => res.json(service.view(req.tenant)));
  scoped.get('/intune-configuration/lookup/:kind', async (req, res) => {
    const query = z
      .object({
        offset: z.coerce.number().int().min(0).default(0),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        search: z.string().max(256).default(''),
      })
      .parse(req.query);
    res.json(await service.lookup(req.tenant, req.params.kind, query));
  });
  scoped.put('/recipes/:id/intune-configuration', async (req, res) =>
    res.json(await service.save(req.tenant, req.params.id, input(req), req.user.id)),
  );
  scoped.post('/intune-configuration/categories', async (req, res) =>
    res.status(201).json(await service.createCategory(req.tenant, input(req), req.user.id)),
  );
  scoped.post('/intune-configuration/publications/:id/apply', async (req, res) => {
    input(req);
    const p = service.store.get('publication', req.params.id, req.tenant.id);
    if (!p || p.deletedAt) fail('Publication not found', 404);
    const operation = service.publicationOperation(req.tenant, p);
    // The operator's apply or resume acts for the publication and its operation: work waiting
    // for them never holds it back before that work has written.
    const identity = { publicationId: p.id, ...(operation ? { operationId: operation.id } : {}) };
    await withLifecycleIdentity(identity, () => applyForOperator(req, res, p, operation));
  });
  async function applyForOperator(req, res, p, operation) {
    service.options.assertAvailable?.(req.tenant.id, p.appId, p.recipeId);
    const resuming = ['operator', 'ownerless'].includes(operation?.failureClass);
    const result = await service.applyPublication(req.tenant, p, { origin: 'operator' });
    // A completed resume of a handed-back operation goes on, once its lock is released, through the
    // publication's full configuration (the same path as its configuration retry), so one action
    // unblocks the app. A failure there stays on the publication with its real error.
    const latest =
      resuming &&
      result?.status === 'completed' &&
      service.store.get('publication', p.id, req.tenant.id);
    if (latest && ['pending', 'failed'].includes(latest.configurationStatus))
      await service.options.finishPublication?.(req, latest);
    res.json(service.store.get('intuneConfigurationOperation', result.id, req.tenant.id) || result);
  }
}
