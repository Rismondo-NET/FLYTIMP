import { waitingForWinget, wingetWait } from './winget-check.js';
import {
  assertRecipeWriteAllowed,
  assertUserInstallDestinations,
  assertUserInstallPlatformAllowed,
} from './installation-context.js';
import { randomUUID, createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { z } from 'zod';
import { recipeSchema, recipeSaveSchema, ringsSchema } from './domain.js';
import { requiredRolloutRings } from './automatic-rings.js';
import { cancelRollout, resultsOfStatus } from './stage-check.js';
import { assertNoTransitionPolicy } from './update-policy.js';
import { saveReviewedSubscription } from './deployment-flow-policy.js';
import { assertRecipePreflight } from '../public/recipe-validation.js';
import { effectiveSettings, profileNameKey } from './profiles.js';
import { recipeIdentity } from './reuse.js';
import { signerTrustChange } from './signer-trust.js';
import { PackageTransfer } from './package-transfer.js';
import { mapGraphReads } from './graph.js';
import { isDeliveryDeferred, transientDeliveryError } from './delivery-outcome.js';
import {
  campaignOrder,
  isLifecycleConflict,
  lifecycleWait,
  rolloutWaitDetails,
} from './lifecycle-conflicts.js';
import { unresolvedUpload } from './upload-state.js';
import { newReportReading } from './ring-failure-breaker.js';
import {
  intuneConfigurationSchema,
  intuneConfigurationIntentSchema,
} from './intune-configuration.js';

const stageRetryDelays = [60_000, 5 * 60_000, 15 * 60_000];
const stageRetryAttempts = (target, step) =>
  target.stageRetry?.step === step
    ? target.stageRetry.attempts
    : target.checkpoints?.[step]?.retryAttempts || 0;
const transientStageJob = (job) =>
  ['failed', 'interrupted'].includes(job?.status) &&
  !unresolvedUpload(job) &&
  (job.status === 'interrupted' ||
    job.sourceFailure?.class === 'transient' ||
    transientDeliveryError({
      code: job.code,
      message: job.error,
      status: job.details?.httpStatus,
    }));

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const canonical = (value) =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .filter((k) => value[k] !== undefined)
            .map((k) => [k, canonical(value[k])]),
        )
      : value;
export const configurationHash = (value) =>
  createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex');
const clean = (value) => {
  if (!value) return null;
  const { updatedAt, ...rest } = value;
  return rest;
};
const subscriptionConfiguration = (row, includeInheritance, committed) =>
  row
    ? Object.fromEntries(
        [
          'id',
          'tenantId',
          'recipeId',
          'enabled',
          'autoBuild',
          'autoPublish',
          'assignmentMode',
          'rings',
          ...(includeInheritance
            ? [
                'paused',
                'inheritancePolicyId',
                'inheritanceDirectoryId',
                'inheritanceBehavior',
                'inheritanceTiming',
                'retirePreviousAssignments',
                'supersedePrevious',
                'updatePurpose',
                // Successful inheritance advances source pointers within the same policy.
                ...(committed ? [] : ['inheritanceSources', 'inheritFromPublicationId']),
              ]
            : []),
        ]
          .filter((k) => row[k] !== undefined)
          .map((k) => [k, row[k]]),
      )
    : null;
const id = z.string().min(1).max(200),
  key = z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/),
  uuid = z.string().uuid();
const contentPolicy = z
  .object({
    kind: z.literal('customer-content'),
    mode: z.enum(['installer', 'script', 'licensed']),
    version: z
      .string()
      .regex(/^\d+(\.\d+){1,3}$/)
      .optional(),
    enabled: z.boolean().default(true),
  })
  .strict();
const dependencyIntent = z
  .object({
    key,
    entryId: id.optional(),
    mode: z.enum(['autoInstall', 'detect']).default('autoInstall'),
  })
  .strict();
const mappingsSchema = z
  .object({
    groupKeys: z.array(key).max(100).default([]),
    filterKeys: z.array(key).max(100).default([]),
    dependencies: z.array(dependencyIntent).max(100).default([]),
  })
  .strict();
const librarySchema = z
  .object({
    recipe: z.unknown(),
    sourcePolicy: contentPolicy.optional(),
    intuneConfigurationIntent: intuneConfigurationIntentSchema.optional(),
    mappingIntent: mappingsSchema.default({}),
    expectedRevision: z.number().int().min(1).optional(),
  })
  .strict();
const entrySchema = z
  .object({
    entryId: id.optional(),
    libraryId: id,
    libraryRevision: z.number().int().positive().optional(),
    profileName: z.string().trim().min(1).max(100).optional(),
  })
  .strict();
const setSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    description: z.string().max(2000).default(''),
    entries: z.array(entrySchema).min(1).max(100).optional(),
    libraryIds: z.array(id).min(1).max(100).optional(),
    expectedRevision: z.number().int().positive().optional(),
  })
  .strict();
const bindingSchema = z
  .object({
    expectedDirectoryId: uuid.nullable(),
    expectedRevision: z.number().int().nonnegative(),
    recipeId: id.optional(),
    customSourceId: uuid.optional(),
    customSourceVersionId: uuid.optional(),
    groups: z.record(key, z.array(uuid).min(1).max(100)).default({}),
    filters: z.record(key, uuid).default({}),
    dependencies: z.record(key, uuid).default({}),
    intuneConfiguration: intuneConfigurationSchema.optional(),
  })
  .strict();
export const campaignSchema = z.object({
  appSetId: id,
  tenantIds: z.array(id).min(1).max(200),
  stage: z.enum(['configure', 'build', 'publish', 'rollout']),
  overwrite: z.boolean().default(false),
  replacePaths: z.array(z.string().min(1).max(200)).max(100).default([]),
  overrideReason: z.string().max(1000).default(''),
  updatesOnly: z.boolean().default(true),
  automation: z.enum(['manual', 'build', 'publish']).default('manual'),
  assignmentMode: z.enum(['none', 'rings']).default('none'),
});
const managedCampaignSchema = campaignSchema.extend({
  assignmentMode: z.enum(['none', 'rings', 'inherit']).default('none'),
  useSharedContent: z.boolean().default(false),
});
const terminal = ['completed', 'cancelled', 'skipped'];
function normalizedRecipe(recipe) {
  const parsed = recipeSchema.parse({ ...recipe, profileName: recipe.profileName || 'Default' });
  for (const field of ['allowedHosts', 'closeApps'])
    if (Array.isArray(parsed[field])) parsed[field] = [...new Set(parsed[field])].sort();
  return parsed;
}
function fieldChanges(before, after, prefix = '') {
  const result = [];
  for (const k of new Set([...Object.keys(before || {}), ...Object.keys(after || {})])) {
    const path = prefix ? prefix + '.' + k : k,
      a = before?.[k],
      b = after?.[k];
    if (configurationHash(a ?? null) === configurationHash(b ?? null)) continue;
    if (
      a &&
      b &&
      !Array.isArray(a) &&
      !Array.isArray(b) &&
      typeof a === 'object' &&
      typeof b === 'object'
    )
      result.push(...fieldChanges(a, b, path));
    else result.push({ path, before: a ?? null, after: b ?? null });
  }
  return result;
}
function replacePath(obj, path, value) {
  const parts = path.split('.');
  if (parts.some((p) => ['__proto__', 'constructor', 'prototype'].includes(p)))
    fail('Invalid configuration path');
  let target = obj;
  for (const p of parts.slice(0, -1)) target = target[p] ??= {};
  if (value === undefined) delete target[parts.at(-1)];
  else target[parts.at(-1)] = structuredClone(value);
}
const atPath = (obj, path) => path.split('.').reduce((v, k) => v?.[k], obj);

export class MspManagement {
  constructor(store, worker) {
    this.retrying = new Set();
    this.store = store;
    this.worker = worker;
    this.migrate();
  }
  find(kind, id, tenantId) {
    const row = this.store.get(kind, id, tenantId);
    if (!row) fail(`${kind} not found`, 404);
    return row;
  }
  revision(kind, id, revision) {
    const row = this.find(kind + 'Revision', `${id}:${revision}`);
    const { digest, recordedAt, updatedAt, [kind + 'Id']: headId, ...value } = row;
    if (configurationHash({ ...value, id: headId }) !== digest)
      fail('Immutable revision integrity check failed');
    return row;
  }
  migrate() {
    this.store.transaction(() => {
      for (const row of this.store.all('library'))
        if (!this.store.get('libraryRevision', `${row.id}:${row.revision}`))
          this.snapshot('library', row);
      for (const row of this.store.all('appSet')) {
        const entries =
          row.entries ||
          row.libraryIds.map((libraryId) => ({
            entryId: libraryId,
            libraryId,
            libraryRevision: this.find('library', libraryId).revision,
          }));
        if (!this.store.get('appSetRevision', `${row.id}:${row.revision}`))
          this.snapshot('appSet', { ...row, entries });
      }
      if (!this.store.get('migration', 'msp-immutable-v1'))
        this.store.put('migration', { id: 'msp-immutable-v1' });
    });
  }
  snapshot(kind, row) {
    const value = {
      ...row,
      id: `${row.id}:${row.revision}`,
      [kind + 'Id']: row.id,
      digest: configurationHash(clean(row)),
      recordedAt: new Date(this.store.now()).toISOString(),
    };
    if (this.store.get(kind + 'Revision', value.id)) fail('Immutable revision already exists');
    return this.store.put(kind + 'Revision', value);
  }
  saveLibrary(input, actor, libraryId) {
    const body = librarySchema.parse(input),
      old = libraryId ? this.find('library', libraryId) : null;
    if (old && body.expectedRevision !== old.revision)
      fail('Shared recipe changed. Reload its current revision.');
    let recipe;
    if (body.sourcePolicy) {
      recipe = recipeSaveSchema
        .innerType()
        .omit({ customSourceId: true, customSourceVersionId: true })
        .strict()
        .parse(body.recipe);
      if (recipe.source !== 'custom') fail('Customer-content slots must use a custom source');
    } else {
      recipe = normalizedRecipe(recipeSaveSchema.parse(body.recipe));
      if (recipe.source === 'custom')
        fail(
          'A shared custom profile requires a customer-content slot; private upload IDs cannot enter the library.',
        );
    }
    assertUserInstallPlatformAllowed(this.store, recipe);
    assertRecipePreflight(recipe);
    if (recipe.githubConnectionId)
      fail(
        'Private GitHub connections belong to one customer. Use a public recipe in the shared library.',
      );
    const duplicate =
      !old &&
      recipe.source !== 'custom' &&
      this.store
        .all('library')
        .find(
          (l) =>
            recipeIdentity(l.recipe) === recipeIdentity(recipe) &&
            profileNameKey(l.recipe.profileName) === profileNameKey(recipe.profileName) &&
            configurationHash(l.sourcePolicy || null) ===
              configurationHash(body.sourcePolicy || null),
        );
    if (duplicate) return { ...duplicate, reused: true };
    return this.store.transaction(() => {
      if (old && this.find('library', old.id).revision !== body.expectedRevision)
        fail('Shared recipe changed');
      const value = this.store.put('library', {
        id: old?.id || randomUUID(),
        name: recipe.name,
        recipe,
        ...(recipe.source === 'custom' && old?.sharedSource
          ? { sharedSource: old.sharedSource }
          : {}),
        sourcePolicy: body.sourcePolicy,
        intuneConfigurationIntent: body.intuneConfigurationIntent,
        mappingIntent: body.mappingIntent,
        revision: (old?.revision || 0) + 1,
        createdBy: old?.createdBy || actor,
      });
      this.snapshot('library', value);
      this.store.audit(actor, '', 'library.saved', { id: value.id, revision: value.revision });
      return value;
    });
  }
  saveSet(input, actor, setId) {
    const body = setSchema.parse(input),
      old = setId ? this.find('appSet', setId) : null;
    if (old && body.expectedRevision !== old.revision)
      fail('Application set changed. Reload its current revision.');
    const previous = old && this.revision('appSet', old.id, old.revision);
    const entries = (body.entries || body.libraryIds?.map((libraryId) => ({ libraryId })))?.map(
      (entry) => {
        const lib = this.find('library', entry.libraryId),
          prior = previous?.entries.find((e) => e.libraryId === lib.id);
        return {
          entryId: entry.entryId || prior?.entryId || lib.id,
          libraryId: lib.id,
          libraryRevision: entry.libraryRevision || prior?.libraryRevision || lib.revision,
          profileName:
            entry.profileName || prior?.profileName || lib.recipe.profileName || 'Default',
        };
      },
    );
    if (!entries?.length) fail('Choose shared applications');
    if (new Set(entries.map((e) => e.entryId)).size !== entries.length)
      fail('Use each application-set entry once');
    for (const e of entries) this.revision('library', e.libraryId, e.libraryRevision);
    this.checkDag(entries);
    return this.store.transaction(() => {
      const value = this.store.put('appSet', {
        id: old?.id || randomUUID(),
        name: body.name,
        description: body.description,
        entries,
        libraryIds: [...new Set(entries.map((e) => e.libraryId))],
        revision: (old?.revision || 0) + 1,
      });
      this.snapshot('appSet', value);
      this.store.audit(actor, '', 'appSet.saved', { id: value.id, revision: value.revision });
      return value;
    });
  }
  checkDag(entries) {
    const visiting = new Set(),
      done = new Set(),
      walk = (e) => {
        if (visiting.has(e.entryId)) fail('Application-set dependencies contain a cycle');
        if (done.has(e.entryId)) return;
        visiting.add(e.entryId);
        for (const d of this.revision('library', e.libraryId, e.libraryRevision).mappingIntent
          ?.dependencies || [])
          if (d.entryId) {
            const found = entries.find((x) => x.entryId === d.entryId);
            if (!found) fail(`Dependency entry ${d.entryId} is missing from this set`);
            walk(found);
          }
        visiting.delete(e.entryId);
        done.add(e.entryId);
      };
    entries.forEach(walk);
  }
  binding(tenant, entryId) {
    return this.store.get('mspCustomerBinding', `${tenant.id}:${entryId}`, tenant.id);
  }
  async saveBinding(tenant, entryId, input, actor) {
    const body = bindingSchema.parse(input),
      old = this.binding(tenant, entryId);
    if (
      body.expectedDirectoryId !== (tenant.directoryId || null) ||
      (old?.revision || 0) !== body.expectedRevision
    )
      fail('Customer directory or binding changed. Reload before saving.');
    if (body.recipeId) this.find('recipe', body.recipeId, tenant.id);
    const assertSource = () => {
      if (body.customSourceId) {
        const source = this.find('customSource', body.customSourceId, tenant.id),
          version = this.find('customSourceVersion', body.customSourceVersionId, tenant.id);
        if (version.sourceId !== source.id || version.status !== 'ready')
          fail('Choose a verified source version in this customer');
      } else if (body.customSourceVersionId) fail('Select its customer source');
    };
    assertSource();
    await this.validateMappings(tenant, body);
    if (
      (this.binding(tenant, entryId)?.revision || 0) !== body.expectedRevision ||
      this.find('tenant', tenant.id).directoryId !== tenant.directoryId
    )
      fail('Binding changed while validating');
    assertSource();
    const { expectedRevision, expectedDirectoryId, ...data } = body;
    const value = this.store.put('mspCustomerBinding', {
      ...data,
      id: `${tenant.id}:${entryId}`,
      entryId,
      tenantId: tenant.id,
      directoryId: tenant.directoryId || null,
      revision: expectedRevision + 1,
    });
    this.store.audit(actor, tenant.id, 'msp.binding.saved', { entryId, revision: value.revision });
    return value;
  }
  async validateMappings(tenant, binding) {
    const groups = [...new Set(Object.values(binding.groups || {}).flat())];
    if (groups.length) await this.worker.graph.validateGroups(tenant, groups);
    for (const filterId of Object.values(binding.filters || {}))
      await this.worker.assignmentControls.validate(tenant, [
        {
          filter: { id: filterId, mode: 'include' },
          target: 'allDevices',
          groupIds: [],
          excludeGroupIds: [],
          intent: 'required',
        },
      ]);
    for (const appId of Object.values(binding.dependencies || {}))
      await this.worker.deployment.app(tenant, appId);
    if (binding.intuneConfiguration)
      await this.worker.intuneConfiguration.validate(tenant, binding.intuneConfiguration);
  }
  localSnapshot(tenant, entry, recipeId, includeInheritance = false, committed = false) {
    return {
      directoryId: tenant.directoryId || null,
      settings: effectiveSettings(tenant, this.store.get('recipe', recipeId, tenant.id) || {}),
      recipe: clean(this.store.get('recipe', recipeId, tenant.id)),
      binding: clean(this.binding(tenant, entry.entryId)),
      rings: clean(this.store.get('ringTemplate', tenant.id)),
      subscription: subscriptionConfiguration(
        this.store.all('subscription', tenant.id).find((s) => s.recipeId === recipeId),
        includeInheritance,
        committed,
      ),
      intuneConfiguration: this.store
        .all('intuneConfiguration', tenant.id)
        .filter((b) => b.recipeId === recipeId)
        .map(clean),
    };
  }
  sourceEvidence(tenant, recipe, policy) {
    if (recipe.source !== 'custom') return null;
    const source = this.find('customSource', recipe.customSourceId, tenant.id),
      version = this.find('customSourceVersion', recipe.customSourceVersionId, tenant.id);
    if (!policy?.enabled || source.mode !== policy.mode)
      fail('Customer-content policy is disabled or the selected upload mode differs');
    if (policy.version && version.version !== policy.version)
      fail(`Upload version ${policy.version} for this customer`);
    const release = this.worker.customSources.discover(tenant.id, recipe);
    if (source.mode === 'licensed') {
      const maintained = this.find('recipe', source.maintainedRecipeId, tenant.id),
        vendor = this.find('release', `${tenant.id}:${maintained.id}`, tenant.id);
      if (
        !maintained.requireSignature ||
        version.verification.signature !== 'Valid' ||
        !version.verification.publisherMatches ||
        vendor.version !== version.version ||
        !vendor.sha256 ||
        version.trust?.expectedSha256 !== vendor.sha256.toUpperCase()
      )
        fail(
          'Licensed content requires the current maintained vendor version, hash and verified publisher signature',
        );
    }
    return {
      sourceId: source.id,
      versionId: version.id,
      fingerprint: release.sourceFingerprint,
      sourcePolicyHash: configurationHash(clean(source)),
      version: release.version,
    };
  }
  sharedSourceEvidence(lib, recipe) {
    if (lib.sourcePolicy?.mode === 'licensed')
      fail('Licensed content cannot be distributed from Shared');
    if (!lib.sharedSource)
      fail('This entry has no verified shared content. Select a customer upload.');
    const { sourceId, versionId } = lib.sharedSource;
    const source = this.store.get('customSource', sourceId, '');
    if (!source) fail('The verified shared source is unavailable');
    if (source.mode === 'licensed') fail('Licensed content cannot be distributed from Shared');
    if (source.sharingRights !== 'redistributable' || !source.rightsStatement?.trim())
      fail('Shared content must be marked redistributable with a recorded rights statement');
    return this.sourceEvidence(
      { id: '' },
      {
        ...recipe,
        customSourceId: sourceId,
        customSourceVersionId: versionId,
      },
      lib.sourcePolicy,
    );
  }
  // Accept the legacy input argument; destination checks use the recipe on each target.
  assertCampaignDestinations(targets, _input = undefined) {
    assertUserInstallDestinations(
      this.store,
      targets.map((target) => ({
        ...target,
        buildId: target.buildId || target.checkpoints?.build?.result?.buildId,
      })),
    );
  }
  assertAutomaticRings(target, input) {
    if (input.automation !== 'publish' || input.assignmentMode !== 'rings') return;
    const subscription = this.store
      .all('subscription', target.tenantId)
      .find((row) => row.recipeId === target.recipeId);
    if (
      !requiredRolloutRings(
        subscription?.rings || this.store.get('ringTemplate', target.tenantId)?.rings,
      )
    )
      fail('Automatic update rollouts need Required assignment rings', 400);
  }
  async preview(input, actor) {
    const body = managedCampaignSchema.parse(input);
    if ((body.overwrite || body.replacePaths.length) && !body.overrideReason.trim())
      fail('Record why customer overrides should be replaced');
    const inherit = body.assignmentMode === 'inherit';
    if (inherit && body.stage === 'rollout')
      fail('Keep up to date cannot start an update-ring rollout in the same campaign.', 400);
    if (inherit && body.automation !== 'publish')
      fail('Keep up to date requires automatic publishing.', 400);
    const set = this.find('appSet', body.appSetId),
      setRevision = this.revision('appSet', set.id, set.revision);
    if (
      new Set(body.tenantIds).size !== body.tenantIds.length ||
      body.tenantIds.length * setRevision.entries.length > 1000
    )
      fail('Select unique customers and at most 1,000 targets');
    const entries = body.tenantIds.flatMap((tenantId) => {
      const tenant = this.find('tenant', tenantId);
      return setRevision.entries.map((entry) => ({ tenantId, tenant, entry }));
    });
    const targets = await mapGraphReads(
      entries,
      // Build targets concurrently while retaining customer and entry order for review.
      async ({ tenantId, tenant, entry }) => {
        const lib = this.revision('library', entry.libraryId, entry.libraryRevision),
          binding = this.binding(tenant, entry.entryId),
          enrollment = this.store.get(
            'enrollment',
            `${tenantId}:${set.id}:${entry.entryId}`,
            tenantId,
          );
        const profileName = entry.profileName || lib.recipe.profileName || 'Default',
          existing = binding?.recipeId
            ? this.find('recipe', binding.recipeId, tenantId)
            : enrollment?.recipeId
              ? this.store.get('recipe', enrollment.recipeId, tenantId)
              : this.store
                  .all('recipe', tenantId)
                  .find(
                    (r) =>
                      recipeIdentity(r) === recipeIdentity(lib.recipe) &&
                      profileNameKey(r.profileName) === profileNameKey(profileName),
                  );
        const recipeId = existing?.id || `${tenantId}:${set.id}:${entry.entryId}`;
        const initialLocalHash = configurationHash(
          this.localSnapshot(tenant, entry, recipeId, inherit),
        );
        const errors = [],
          target = {
            id: `${tenantId}:${entry.entryId}`,
            tenantId,
            directoryId: tenant.directoryId || null,
            customerName: tenant.name,
            entry,
            libraryId: lib.libraryId,
            libraryRevision: lib.revision,
            libraryDigest: lib.digest,
            recipeId,
            profileName,
            errors,
          };
        let desired = { ...lib.recipe, profileName: existing?.profileName || profileName };
        try {
          if (body.automation === 'publish' && (body.assignmentMode === 'rings' || inherit))
            assertNoTransitionPolicy(this.store, tenant, recipeId);
          if (binding && binding.directoryId !== target.directoryId)
            fail('Reconnect and rebind this customer directory');
          if (lib.sourcePolicy) {
            if (binding?.customSourceId && binding?.customSourceVersionId) {
              desired = {
                ...desired,
                customSourceId: binding.customSourceId,
                customSourceVersionId: binding.customSourceVersionId,
              };
            } else if (body.useSharedContent) {
              const origin = this.sharedSourceEvidence(lib, desired);
              const prior = enrollment?.sharedContent;
              const reusable =
                prior &&
                existing &&
                configurationHash(prior.origin) === configurationHash(origin) &&
                prior.localSourceId === existing.customSourceId &&
                prior.localVersionId === existing.customSourceVersionId &&
                this.store.get('customSourceVersion', prior.localVersionId, tenantId)
                  ?.fingerprint === prior.localFingerprint;
              desired = {
                ...desired,
                customSourceId: reusable ? existing.customSourceId : origin.sourceId,
                customSourceVersionId: reusable ? existing.customSourceVersionId : origin.versionId,
              };
              target.sharedContent = { origin, copyRequired: !reusable };
            } else {
              fail('Select a verified customer upload for this content slot');
            }
          }
          desired = normalizedRecipe(desired);
          const oldBase =
            enrollment?.desiredRecipe ||
            (existing &&
              this.store.get('libraryRevision', `${existing.libraryId}:${existing.libraryRevision}`)
                ?.recipe);
          const overrides = existing
            ? fieldChanges(
                oldBase
                  ? normalizedRecipe({
                      ...oldBase,
                      ...(oldBase.source === 'custom'
                        ? {
                            customSourceId: existing.customSourceId,
                            customSourceVersionId: existing.customSourceVersionId,
                          }
                        : {}),
                    })
                  : desired,
                normalizedRecipe(existing),
              )
            : [];
          const recipe = structuredClone(desired);
          for (const change of overrides)
            if (!body.overwrite && !body.replacePaths.includes(change.path))
              replacePath(recipe, change.path, atPath(existing, change.path));
          target.recipe = normalizedRecipe(recipe);
          recipeSaveSchema.parse(target.recipe);
          this.assertCampaignDestinations([target], body);
          target.desiredRecipe = desired;
          target.overrides = overrides.filter(
            (c) => !body.overwrite && !body.replacePaths.includes(c.path),
          );
          target.diff = fieldChanges(existing ? normalizedRecipe(existing) : {}, target.recipe);
          target.action = !existing
            ? 'Add'
            : target.overrides.length
              ? 'Keep customer override'
              : target.diff.length
                ? 'Update baseline'
                : 'Keep current';
          if (
            target.sharedContent &&
            (target.recipe.source !== 'custom' ||
              target.recipe.customSourceId !== desired.customSourceId ||
              target.recipe.customSourceVersionId !== desired.customSourceVersionId)
          )
            fail(
              'Replace the conflicting customer source override before distributing shared content.',
            );
          target.sourceEvidence = target.sharedContent?.copyRequired
            ? target.sharedContent.origin
            : this.sourceEvidence(tenant, target.recipe, lib.sourcePolicy);
          target.settings = effectiveSettings(tenant, target.recipe);
          target.configurationHash = configurationHash({
            recipe: target.recipe,
            settings: target.settings,
          });
          this.assertAutomaticRings(target, body);
          target.rings = structuredClone(this.store.get('ringTemplate', tenantId)?.rings || []);
          const intent = lib.mappingIntent || {};
          for (const k of intent.groupKeys || [])
            if (!binding?.groups?.[k]?.length) fail(`Map customer group: ${k}`);
          for (const k of intent.filterKeys || [])
            if (!binding?.filters?.[k]) fail(`Map customer filter: ${k}`);
          target.dependencies = (intent.dependencies || []).map((d) =>
            d.entryId
              ? { ...d, targetId: `${tenantId}:${d.entryId}` }
              : { ...d, appId: binding?.dependencies?.[d.key] },
          );
          if (target.dependencies.some((d) => !d.targetId && !d.appId))
            fail('Map the missing customer dependency');
          if (
            target.rings.length &&
            ((intent.groupKeys || []).length || (intent.filterKeys || []).length)
          )
            target.rings = target.rings.map((r, i) => ({
              ...r,
              ...(intent.groupKeys?.[i]
                ? { target: 'groups', groupIds: binding.groups[intent.groupKeys[i]] }
                : {}),
              ...(intent.filterKeys?.[i]
                ? {
                    filter: {
                      id: binding.filters[intent.filterKeys[i]],
                      mode: r.filter?.mode === 'exclude' ? 'exclude' : 'include',
                    },
                  }
                : {}),
            }));
          const localIntune =
            existing &&
            this.worker.intuneConfiguration?.binding(
              tenant,
              existing.id,
              body.updatesOnly ? 'update' : 'install',
            );
          target.intuneConfiguration =
            binding?.intuneConfiguration ||
            (localIntune?.id && !body.overwrite
              ? intuneConfigurationSchema.parse(
                  Object.fromEntries(
                    ['purpose', 'espProfileIds', 'scopeTagIds', 'categoryIds'].map((k) => [
                      k,
                      localIntune[k],
                    ]),
                  ),
                )
              : lib.intuneConfigurationIntent
                ? await this.worker.intuneConfiguration.resolveIntent(
                    tenant,
                    lib.intuneConfigurationIntent,
                  )
                : null);
          if (
            target.intuneConfiguration?.purpose !== (body.updatesOnly ? 'update' : 'install') &&
            target.intuneConfiguration
          )
            fail('Mapped Intune configuration differs from the campaign publication purpose');
          await this.validateMappings(tenant, binding || {});
          if (target.intuneConfiguration) {
            const rows = await this.worker.intuneConfiguration.validate(
              tenant,
              target.intuneConfiguration,
            );
            target.intuneConfigurationIntent = {
              purpose: target.intuneConfiguration.purpose,
              ...Object.fromEntries(
                ['espProfiles', 'scopeTags', 'categories'].map((k) => [
                  k,
                  rows[k].map((r) => r.displayName),
                ]),
              ),
            };
          }
          if (['publish', 'rollout'].includes(body.stage) || body.automation === 'publish') {
            if (!tenant.directoryId || (!tenant.secretEncrypted && !tenant.certificateThumbprint))
              fail('Configure Intune credentials');
          }
          if (inherit) {
            const reviewed = await this.worker.assignmentInheritance.snapshots(tenant, recipeId);
            if (!reviewed.sources.some((source) => source.assignments.length))
              fail('Assign an existing deployment before enabling Keep up to date.');
            target.inheritance = {
              ...reviewed,
              retirePreviousAssignments: true,
              supersedePrevious: false,
            };
          }
          if (
            body.stage === 'rollout' ||
            (body.automation === 'publish' && body.assignmentMode === 'rings')
          ) {
            target.rings = ringsSchema.parse(target.rings);
            if (body.updatesOnly && target.rings.some((r) => r.intent !== 'required'))
              fail('Update-only publishing requires Required rings');
            await this.worker.graph.validateGroups(
              tenant,
              target.rings.flatMap((r) => [...r.groupIds, ...r.excludeGroupIds]),
            );
            await this.worker.assignmentControls?.validate(tenant, target.rings);
          }
          target.localHash = initialLocalHash;
          if (
            configurationHash(
              this.localSnapshot(this.find('tenant', tenantId), entry, recipeId, inherit),
            ) !== initialLocalHash
          )
            fail('Customer configuration changed during preview');
          target.skip =
            !!enrollment &&
            enrollment.appliedConfigurationHash === target.configurationHash &&
            enrollment.deliveryStage === body.stage &&
            enrollment.status === 'completed' &&
            !inherit &&
            !target.diff.length &&
            enrollment.mappingHash ===
              configurationHash({
                binding: clean(binding),
                intune: target.intuneConfiguration,
                rings: target.rings,
              });
          target.mappingHash = configurationHash({
            binding: clean(binding),
            intune: target.intuneConfiguration,
            rings: target.rings,
          });
        } catch (error) {
          errors.push(error.message);
          target.recipe ??= {
            installContext: lib.recipe.installContext,
            name: lib.recipe.name,
            source: lib.recipe.source,
            architecture: lib.recipe.architecture,
          };
          target.settings ??= {};
          target.rings ??= [];
          target.action ??= 'Blocked';
        }
        return target;
      },
    );
    for (const t of targets) {
      if (
        targets.some(
          (other) => other !== t && other.tenantId === t.tenantId && other.recipeId === t.recipeId,
        )
      )
        t.errors.push(
          'Application-set entries resolve to the same customer profile; select distinct profile names',
        );
      for (const d of t.dependencies || []) {
        const prerequisite = targets.find((p) => p.id === d.targetId);
        if (prerequisite?.skip) {
          const prior = this.store
              .all('campaignTarget', t.tenantId)
              .filter((p) => p.recipeId === prerequisite.recipeId && p.status === 'completed')
              .at(-1),
            publication = prior && this.publication(prior, false);
          if (publication) d.existingPublicationId = publication.id;
          else if (['publish', 'rollout'].includes(body.stage))
            t.errors.push(`Previously completed dependency ${d.key} has no verified publication`);
        }
      }
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of targets)
        for (const d of t.dependencies || []) {
          const prerequisite = targets.find((p) => p.id === d.targetId),
            message = `Dependency ${d.key} is blocked`;
          if (prerequisite?.errors.length && !t.errors.includes(message)) {
            t.errors.push(message);
            changed = true;
          }
        }
    }
    this.assertCampaignDestinations(targets, body);
    const data = {
      actor,
      input: body,
      appSetId: set.id,
      appSetName: set.name,
      appSetRevision: set.revision,
      appSetDigest: setRevision.digest,
      targets,
      expiresAt: new Date(this.store.now() + 15 * 60000).toISOString(),
      createdAt: new Date(this.store.now()).toISOString(),
    };
    const digest = configurationHash(data),
      plan = this.store.put('campaignPlan', { ...data, id: randomUUID(), revision: digest });
    return {
      ...plan,
      planId: plan.id,
      valid: targets.every((t) => !t.errors.length),
      ready: targets.filter((t) => !t.errors.length && !t.skip).length,
    };
  }
  assertTarget(target, { committed = false } = {}) {
    if (
      committed &&
      this.store.get('campaignTarget', target.id, target.tenantId)?.status === 'cancelled'
    )
      fail('Campaign target was cancelled');
    const tenant = this.find('tenant', target.tenantId);
    this.assertCampaignDestinations([target], target.input);
    assertRecipeWriteAllowed(
      this.store,
      tenant,
      target.recipe,
      this.store.get('recipe', target.recipeId, tenant.id),
    );
    if ((tenant.directoryId || null) !== target.directoryId)
      fail('Customer directory changed; create a new preview');
    const head = this.find('library', target.libraryId);
    if (head.sourcePolicy?.enabled === false) fail('Shared source policy was revoked');
    if (
      this.revision('library', target.libraryId, target.libraryRevision).digest !==
      target.libraryDigest
    )
      fail('Shared revision integrity changed');
    const expected = committed ? target.committedLocalHash : target.localHash;
    if (
      configurationHash(
        this.localSnapshot(tenant, target.entry, target.recipeId, !!target.inheritance, committed),
      ) !== expected
    )
      fail('Customer profile, mappings, settings or content binding changed; create a new preview');
    const lib = this.revision('library', target.libraryId, target.libraryRevision);
    const shared = target.sharedContent;
    const origin = shared && this.sharedSourceEvidence(lib, target.recipe);
    if (shared && configurationHash(origin) !== configurationHash(shared.origin))
      fail('Shared content or redistribution rights changed. Create a new preview.');
    const evidence = shared?.copyRequired
      ? origin
      : this.sourceEvidence(tenant, target.recipe, lib.sourcePolicy);
    if (configurationHash(evidence) !== configurationHash(target.sourceEvidence))
      fail('Customer content or source policy changed');
    return tenant;
  }
  async commit(input, actor) {
    const body = z
        .object({
          planId: uuid,
          revision: z.string().length(64),
          operationKey: uuid,
          targetIds: z.array(id).min(1).max(1000),
        })
        .strict()
        .parse(input),
      existing = this.store.all('campaign').find((c) => c.operationKey === body.operationKey);
    if (existing) {
      if (
        existing.actor !== actor ||
        existing.planId !== body.planId ||
        configurationHash(existing.selectedTargetIds) !==
          configurationHash([...body.targetIds].sort())
      )
        fail('Operation key belongs to a different request');
      this.assertCampaignDestinations(
        existing.targets.filter((t) => existing.selectedTargetIds.includes(t.id)),
        existing.input,
      );
      return existing;
    }
    const plan = this.find('campaignPlan', body.planId);
    if (
      plan.actor !== actor ||
      plan.revision !== body.revision ||
      Date.parse(plan.expiresAt) < this.store.now()
    )
      fail('Preview expired or belongs to another operator. Preview again.');
    if (new Set(body.targetIds).size !== body.targetIds.length) fail('Choose each target once');
    const targets = body.targetIds.map((id) => {
      const t = plan.targets.find((x) => x.id === id);
      if (!t || t.errors.length || t.skip) fail('Select only ready targets from this preview');
      return t;
    });
    this.assertCampaignDestinations(targets, plan.input);
    for (const t of targets)
      for (const d of t.dependencies || [])
        if (
          d.targetId &&
          !targets.some((x) => x.id === d.targetId) &&
          !plan.targets.find((x) => x.id === d.targetId)?.skip
        )
          fail('Select prerequisite targets together with their consumers');
    const inheritancePolicies = new Map();
    for (const t of targets) {
      if (
        this.store
          .all('campaignTarget', t.tenantId)
          .some((p) => p.recipeId === t.recipeId && !terminal.includes(p.status))
      )
        fail('Finish or cancel the existing campaign target for this profile');
      recipeSaveSchema.parse(t.recipe);
      const tenant = this.assertTarget(t);
      await this.validateMappings(tenant, this.binding(tenant, t.entry.entryId) || {});
      if (t.intuneConfiguration)
        await this.worker.intuneConfiguration.validate(tenant, t.intuneConfiguration);
      if (t.inheritance)
        inheritancePolicies.set(
          t.id,
          await this.worker.assignmentInheritance.configureAll(
            tenant,
            t.recipeId,
            t.inheritance.revision,
          ),
        );
      this.assertCampaignDestinations(targets, plan.input);
      this.assertTarget(t);
      this.worker.deployment?.assertLifecycleAvailable?.(t.tenantId, undefined, t.recipeId);
    }
    const copies = new Map(),
      created = [];
    const checkActor = targets.some((t) => t.sharedContent) && this.store.get('user', actor);
    const assertSharedAccess = () => {
      if (!checkActor) return;
      const user = this.store.get('user', actor);
      if (
        !user ||
        user.disabled ||
        user.portalOnly ||
        (user.role !== 'admin' &&
          (user.role !== 'operator' ||
            targets.some(
              (t) => !user.tenantIds?.includes('*') && !user.tenantIds?.includes(t.tenantId),
            )))
      )
        fail('Customer outside your operator access scope', 403);
    };
    let committed = false;
    try {
      if (targets.some((t) => t.sharedContent?.copyRequired)) {
        const transfer = new PackageTransfer(this.store, this.worker, this.worker.storage);
        for (const target of targets.filter((t) => t.sharedContent?.copyRequired)) {
          assertSharedAccess();
          this.assertTarget(target);
          copies.set(
            target.id,
            await transfer.copySource('', target.recipe, target.tenantId, created),
          );
        }
      }
      const result = this.commitReviewed(
        body,
        plan,
        targets,
        actor,
        inheritancePolicies,
        copies,
        assertSharedAccess,
      );
      committed = result.created;
      return result.campaign;
    } finally {
      if (!committed) for (const path of created) await rm(path, { recursive: true, force: true });
    }
  }
  commitReviewed(body, plan, targets, actor, inheritancePolicies, copies, assertSharedAccess) {
    return this.store.transaction(() => {
      const concurrent = this.store
        .all('campaign')
        .find((c) => c.operationKey === body.operationKey);
      if (concurrent) {
        if (
          concurrent.actor !== actor ||
          concurrent.planId !== body.planId ||
          configurationHash(concurrent.selectedTargetIds) !==
            configurationHash([...body.targetIds].sort())
        )
          fail('Operation key belongs to another request');
        return { campaign: concurrent, created: false };
      }
      if (Date.parse(plan.expiresAt) < this.store.now())
        fail('Preview expired during validation. Preview again.');
      this.assertCampaignDestinations(targets, plan.input);
      assertSharedAccess();
      if (this.find('appSet', plan.appSetId).revision !== plan.appSetRevision)
        fail('Application set changed. Preview again.');
      for (const t of targets) {
        if (
          this.store
            .all('campaignTarget', t.tenantId)
            .some((p) => p.recipeId === t.recipeId && !terminal.includes(p.status))
        )
          fail('Finish or cancel the existing campaign target for this profile');
        this.assertTarget(t);
        this.assertAutomaticRings(t, plan.input);
        this.worker.deployment?.assertLifecycleAvailable?.(t.tenantId, undefined, t.recipeId);
      }
      const selected = targets.map((target) => {
        const content = copies.get(target.id);
        if (!content) return target;
        this.store.put('customSource', content.source);
        this.store.put('customSourceVersion', content.version);
        this.store.put('customUpload', content.upload);
        const ids = {
          customSourceId: content.source.id,
          customSourceVersionId: content.version.id,
        };
        const recipe = { ...target.recipe, ...ids };
        const lib = this.revision('library', target.libraryId, target.libraryRevision);
        return {
          ...target,
          recipe,
          desiredRecipe: { ...target.desiredRecipe, ...ids },
          configurationHash: configurationHash({ recipe, settings: target.settings }),
          sourceEvidence: this.sourceEvidence({ id: target.tenantId }, recipe, lib.sourcePolicy),
          sharedContent: { ...target.sharedContent, copyRequired: false },
        };
      });
      const selectedById = new Map(selected.map((target) => [target.id, target]));
      const campaign = this.store.put('campaign', {
        ...plan,
        targets: plan.targets.map((t) => selectedById.get(t.id) || t),
        id: randomUUID(),
        planId: plan.id,
        operationKey: body.operationKey,
        selectedTargetIds: [...body.targetIds].sort(),
        managed: true,
        status: 'active',
      });
      for (const target of selected) {
        const tenant = this.find('tenant', target.tenantId),
          old = this.store.get('recipe', target.recipeId, tenant.id);
        const saved = this.store.put('recipe', {
          ...old,
          ...target.recipe,
          installContext: target.recipe.installContext,
          id: target.recipeId,
          tenantId: tenant.id,
          libraryId: target.libraryId,
          libraryRevision: target.libraryRevision,
          baselineHash: configurationHash(target.desiredRecipe),
          isDefaultProfile:
            old?.isDefaultProfile ?? profileNameKey(target.profileName) === 'default',
        });
        const trust = signerTrustChange(old, saved);
        if (trust)
          this.store.audit(actor, tenant.id, 'recipe.updated', {
            recipeId: saved.id,
            profileName: saved.profileName,
            source: 'application-set',
            ...trust,
          });
        if (target.intuneConfiguration)
          this.store.put('intuneConfiguration', {
            ...target.intuneConfiguration,
            intent: target.intuneConfigurationIntent,
            id: configurationHash([
              tenant.id,
              tenant.directoryId,
              target.recipeId,
              target.intuneConfiguration.purpose,
            ]),
            tenantId: tenant.id,
            directoryId: tenant.directoryId,
            recipeId: target.recipeId,
          });
        if (
          plan.input.automation === 'publish' &&
          (plan.input.assignmentMode === 'rings' || target.inheritance)
        )
          assertNoTransitionPolicy(this.store, tenant, target.recipeId);
        if (plan.input.automation !== 'manual') {
          const subscription = this.store
            .all('subscription', tenant.id)
            .find((s) => s.recipeId === target.recipeId);
          saveReviewedSubscription(this.store, subscription, {
            ...subscription,
            id: `${tenant.id}:${target.recipeId}`,
            tenantId: tenant.id,
            recipeId: target.recipeId,
            enabled: true,
            autoBuild: true,
            autoPublish: plan.input.automation === 'publish',
            assignmentMode: plan.input.assignmentMode,
            ...(target.inheritance
              ? {
                  ...inheritancePolicies.get(target.id),
                  paused: false,
                  updatePurpose: 'follow',
                  retirePreviousAssignments: target.inheritance.retirePreviousAssignments,
                  supersedePrevious: target.inheritance.supersedePrevious,
                }
              : {}),
            lastCheckedAt: new Date(this.store.now()).toISOString(),
          });
        }
        const enrollmentId = `${tenant.id}:${plan.appSetId}:${target.entry.entryId}`;
        this.store.put('enrollment', {
          ...this.store.get('enrollment', enrollmentId, tenant.id),
          id: enrollmentId,
          tenantId: tenant.id,
          appSetId: plan.appSetId,
          entryId: target.entry.entryId,
          libraryId: target.libraryId,
          recipeId: target.recipeId,
          desiredLibraryRevision: target.libraryRevision,
          appliedConfigurationRevision: target.libraryRevision,
          appSetRevision: plan.appSetRevision,
          libraryRevision: target.libraryRevision,
          desiredRecipe: target.desiredRecipe,
          desiredConfigurationHash: target.configurationHash,
          appliedConfigurationHash: target.configurationHash,
          overrides: target.overrides,
          fieldOwnership: Object.fromEntries(
            Object.keys(target.recipe).map((k) => [
              k,
              {
                owner: target.overrides.some((o) => o.path === k || o.path.startsWith(k + '.'))
                  ? 'customer'
                  : 'shared',
                sourceRevision: target.libraryRevision,
                lastAppliedValue: target.recipe[k],
              },
            ]),
          ),
          mappingHash: target.mappingHash,
          sharedContent: target.sharedContent
            ? {
                origin: target.sharedContent.origin,
                localSourceId: target.recipe.customSourceId,
                localVersionId: target.recipe.customSourceVersionId,
                localFingerprint: target.sourceEvidence.fingerprint,
              }
            : undefined,
          status: plan.input.stage === 'configure' ? 'completed' : 'configured',
          deliveryStage: 'configure',
          campaignId: campaign.id,
        });
        this.store.put('campaignTarget', {
          ...target,
          id: `${campaign.id}:${target.id}`,
          targetId: target.id,
          tenantId: tenant.id,
          campaignId: campaign.id,
          enrollmentId,
          createdAt: new Date(this.store.now()).toISOString(),
          input: plan.input,
          status: plan.input.stage === 'configure' ? 'completed' : 'pending',
          step: 'configure',
          checkpoints: {
            configure: {
              status: 'completed',
              completedAt: new Date(this.store.now()).toISOString(),
            },
          },
          committedLocalHash: configurationHash(
            this.localSnapshot(tenant, target.entry, target.recipeId, !!target.inheritance, true),
          ),
          publicationKey: randomUUID(),
        });
        this.store.audit(actor, tenant.id, 'appSet.enrolled', {
          campaignId: campaign.id,
          entryId: target.entry.entryId,
          revision: target.libraryRevision,
          overridePaths: target.overrides.map((o) => o.path),
          replacedPaths: plan.input.replacePaths,
          replaceAll: plan.input.overwrite,
          reason: plan.input.overrideReason,
        });
      }
      this.aggregate(campaign.id);
      return { campaign: this.find('campaign', campaign.id), created: true };
    });
  }
  publication(target, required = true) {
    const direct = this.store.get(
        'publication',
        target.checkpoints.publish?.result?.publicationId || target.publicationKey,
        target.tenantId,
      ),
      appId = target.checkpoints.publish?.result?.appId;
    const found =
      direct ||
      (appId &&
        this.store
          .all('publication', target.tenantId)
          .find((p) => p.appId === appId && p.recipeId === target.recipeId && !p.deletedAt));
    if (!found && required) fail('Campaign publication has not been reconciled');
    return found;
  }
  aggregate(campaignId) {
    const campaign = this.find('campaign', campaignId),
      targets = this.store.all('campaignTarget').filter((t) => t.campaignId === campaignId);
    const status = targets.every((t) => terminal.includes(t.status))
      ? targets.every((t) => t.status === 'cancelled')
        ? 'cancelled'
        : 'completed'
      : targets.some((t) => ['pending', 'running', 'waiting'].includes(t.status))
        ? 'active'
        : 'partial';
    return this.store.put('campaign', { ...campaign, status });
  }
  jobGuard(job) {
    if (!job.payload.managedCampaign) return;
    const target = this.find('campaignTarget', job.payload.campaignTargetId, job.tenantId);
    if (terminal.includes(target.status)) fail('Campaign target was cancelled or completed');
    this.assertTarget(target, { committed: true });
  }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      for (const target of this.store.all('campaignTarget')) {
        if (!['pending', 'running', 'waiting'].includes(target.status)) {
          const checkpoint = target.checkpoints?.[target.step];
          const job = checkpoint?.jobId && this.store.get('job', checkpoint.jobId, target.tenantId);
          if (
            target.status !== 'failed' ||
            checkpoint?.status === 'completed' ||
            !transientStageJob(job) ||
            stageRetryAttempts(target, target.step) >= stageRetryDelays.length
          )
            continue;
        }
        if (Date.parse(target.operationRetryAt) > this.store.now()) continue;
        try {
          await this.advance(target);
        } catch (error) {
          const current = this.find('campaignTarget', target.id);
          if (!terminal.includes(current.status)) {
            const waiting = isDeliveryDeferred(error) || transientDeliveryError(error);
            const now = this.store.now();
            this.store.put('campaignTarget', {
              ...current,
              status: waiting ? 'waiting' : 'blocked',
              lifecycleWait: isLifecycleConflict(error)
                ? lifecycleWait(error, current.lifecycleWait, now)
                : undefined,
              operationRetryAt: waiting ? new Date(now + 60_000).toISOString() : undefined,
              error: error.message,
            });
          }
        }
        this.aggregate(target.campaignId);
      }
    } finally {
      this.running = false;
    }
  }
  checkpoint(target, step, value) {
    const current = this.find('campaignTarget', target.id);
    return this.store.put('campaignTarget', {
      ...current,
      step,
      lifecycleWait: undefined,
      ...(value.status === 'completed' && current.stageRetry?.step === step
        ? { stageRetry: undefined }
        : {}),
      checkpoints: { ...current.checkpoints, [step]: value },
    });
  }
  enqueueStage(target, tenant, step, retry = undefined) {
    this.assertTarget(target, { committed: true });
    const job = this.worker.enqueue(
      step,
      tenant.id,
      {
        recipeId: target.recipeId,
        directoryId: target.directoryId,
        recipe: target.recipe,
        settings: target.settings,
        release: retry?.release || target.checkpoints.discover?.result,
        buildId: target.checkpoints.build?.result?.buildId,
        campaignId: target.campaignId,
        targetId: target.targetId,
        campaignTargetId: target.id,
        lifecycleOrder: campaignOrder(target),
        managedCampaign: true,
        stage: 'configure',
        updatesOnly: target.input.updatesOnly,
        publicationKey: target.publicationKey,
        ...(retry ? { retryOf: retry.jobId } : {}),
      },
      'operator',
    );
    const checkpoint = this.checkpoint(target, step, {
      status: 'running',
      jobId: job.id,
      retryAttempts: retry?.attempts,
    });
    this.store.put('campaignTarget', {
      ...checkpoint,
      status: 'running',
      error: undefined,
      operationRetryAt: undefined,
      stageRetry: undefined,
    });
    return job;
  }
  retryStage(target, tenant, step, job) {
    if (!transientStageJob(job)) return false;
    const previous = target.stageRetry;
    const attempts = stageRetryAttempts(target, step);
    if (previous?.jobId !== job.id) {
      if (attempts >= stageRetryDelays.length) return false;
      this.store.put('campaignTarget', {
        ...target,
        status: 'waiting',
        error: job.error,
        stageRetry: {
          step,
          jobId: job.id,
          attempts: attempts + 1,
          at: new Date(this.store.now() + stageRetryDelays[attempts]).toISOString(),
        },
      });
      return true;
    }
    if (Date.parse(previous.at) > this.store.now()) return true;
    this.store.transaction(() => {
      if (step === 'publish' && job.result?.publicationId) {
        this.store.put('job', {
          ...job,
          status: 'queued',
          error: undefined,
          code: undefined,
          notBefore: undefined,
          finishedAt: undefined,
          startedAt: undefined,
          deliveryRetry: undefined,
        });
        this.store.put('campaignTarget', {
          ...target,
          status: 'running',
          error: undefined,
          checkpoints: {
            ...target.checkpoints,
            [step]: { ...target.checkpoints[step], retryAttempts: attempts },
          },
          stageRetry: undefined,
        });
      } else
        this.enqueueStage(target, tenant, step, {
          jobId: job.id,
          release: job.payload.release,
          attempts,
        });
    });
    return true;
  }
  async advance(target) {
    const tenant = this.assertTarget(target, { committed: true }),
      stages = [
        'discover',
        'build',
        ...(['publish', 'rollout'].includes(target.input.stage) ? ['publish', 'dependencies'] : []),
        ...(target.input.stage === 'rollout' ? ['rollout'] : []),
      ];
    for (const step of stages) {
      target = this.find('campaignTarget', target.id);
      if (target.checkpoints[step]?.status === 'completed') continue;
      const checkpoint = target.checkpoints[step];
      if (
        step === 'discover' &&
        waitingForWinget(this.worker.catalogue, target.recipe) &&
        (!checkpoint?.jobId || this.find('job', checkpoint.jobId, tenant.id).status === 'queued')
      ) {
        if (!target.waitingForWinget)
          this.store.put('campaignTarget', {
            ...target,
            step,
            status: 'waiting',
            waitingForWinget: true,
            error: wingetWait,
          });
        return;
      }
      if (target.waitingForWinget)
        target = this.store.put('campaignTarget', {
          ...target,
          status: 'running',
          waitingForWinget: undefined,
          error: undefined,
        });
      if (['discover', 'build', 'publish'].includes(step)) {
        if (checkpoint?.jobId) {
          const job = this.find('job', checkpoint.jobId, tenant.id);
          if (['queued', 'running'].includes(job.status)) return;
          if (!(job.status === 'succeeded' || (job.status === 'recovered' && job.result))) {
            if (this.retryStage(target, tenant, step, job)) return;
            this.store.put('campaignTarget', {
              ...target,
              status: 'failed',
              error: job.error || 'Child job did not succeed',
            });
            return;
          }
          target = this.checkpoint(target, step, {
            ...checkpoint,
            status: 'completed',
            result: job.result,
            retryAttempts: undefined,
            completedAt: new Date(this.store.now()).toISOString(),
          });
          continue;
        }
        this.store.transaction(() => this.enqueueStage(target, tenant, step));
        return;
      }
      if (step === 'dependencies') {
        const publication = this.publication(target);
        if (publication.configurationStatus !== 'completed')
          fail('Resume publication configuration before continuing');
        const dependencies = [];
        for (const d of target.dependencies || []) {
          if (d.existingPublicationId) {
            const p = this.find('publication', d.existingPublicationId, tenant.id);
            if (p.deletedAt || p.configurationStatus !== 'completed')
              fail('Previously completed dependency is no longer available');
            dependencies.push({ appId: p.appId, mode: d.mode });
            continue;
          }
          if (d.appId) {
            dependencies.push({ appId: d.appId, mode: d.mode });
            continue;
          }
          const sibling = this.store
              .all('campaignTarget', tenant.id)
              .find((t) => t.campaignId === target.campaignId && t.targetId === d.targetId),
            pub = sibling && this.publication(sibling, false);
          if (!pub || pub.configurationStatus !== 'completed') {
            this.store.put('campaignTarget', {
              ...target,
              status: 'waiting',
              lifecycleWait: undefined,
              error: `Waiting for dependency ${d.key}`,
            });
            return;
          }
          dependencies.push({ appId: pub.appId, mode: d.mode });
        }
        if (dependencies.length) {
          const current = await this.worker.deployment.dependencies(tenant, publication.appId),
            merged = [
              ...current.dependencies.filter((d) => !dependencies.some((x) => x.appId === d.appId)),
              ...dependencies,
            ];
          this.assertTarget(target, { committed: true });
          await this.worker.deployment.setDependencies(
            tenant,
            publication.appId,
            { revision: current.revision, dependencies: merged },
            this.find('campaign', target.campaignId).actor,
            {
              beforeWrite: () => this.assertTarget(target, { committed: true }),
              requester: campaignOrder(target),
            },
          );
        }
        this.assertTarget(target, { committed: true });
        this.checkpoint(target, step, {
          status: 'completed',
          completedAt: new Date(this.store.now()).toISOString(),
        });
        continue;
      }
      if (step === 'rollout') {
        let rollout =
          checkpoint?.rolloutId && this.find('rollout', checkpoint.rolloutId, tenant.id);
        if (!rollout) {
          const blocking = this.store
            .all('rollout', tenant.id)
            .find((r) => r.recipeId === target.recipeId && ['active', 'paused'].includes(r.status));
          if (blocking) {
            this.store.put('campaignTarget', {
              ...target,
              status: 'waiting',
              lifecycleWait: lifecycleWait(
                { code: 'PACKAGE_REVISION_ROLLOUT_PENDING', details: rolloutWaitDetails(blocking) },
                target.lifecycleWait,
                this.store.now(),
              ),
              error:
                'Waiting for the existing active or paused rollout for this application. Finish or cancel it first.',
            });
            return;
          }
          const publication = this.publication(target);
          this.store.transaction(() => {
            this.assertTarget(target, { committed: true });
            this.worker.deployment.assertLifecycleAvailable?.(
              tenant.id,
              publication.appId,
              target.recipeId,
              undefined,
              { requester: campaignOrder(target) },
            );
            rollout = this.store.put('rollout', {
              tenantId: tenant.id,
              directoryId: tenant.directoryId,
              recipeId: target.recipeId,
              publicationId: publication.id,
              appId: publication.appId,
              version: publication.version,
              status: 'active',
              failureBreaker: true,
              reportTimes: newReportReading(this.store, tenant, publication.appId),
              createdAt: new Date(this.store.now()).toISOString(),
              ...this.worker.healthGates?.newStageCheck(tenant),
              campaignId: target.campaignId,
              campaignTargetId: target.id,
              rings: target.rings.map((r) => ({ ...r, status: 'pending' })),
            });
            this.checkpoint(target, step, { status: 'running', rolloutId: rollout.id });
          });
          return;
        }
        if (rollout.status === 'completed') {
          this.checkpoint(target, step, {
            ...checkpoint,
            status: 'completed',
            completedAt: new Date(this.store.now()).toISOString(),
          });
          continue;
        }
        if (
          rollout.status === 'cancelled' ||
          (rollout.status === 'paused' &&
            rollout.pauseReason !== 'failure breaker' &&
            !resultsOfStatus(rollout).stageStop)
        )
          this.store.put('campaignTarget', {
            ...target,
            status: 'failed',
            error: 'Review the existing rollout; completed rings will be preserved',
          });
        return;
      }
    }
    target = this.find('campaignTarget', target.id);
    this.store.put('campaignTarget', {
      ...target,
      status: 'completed',
      error: undefined,
      operationRetryAt: undefined,
      stageRetry: undefined,
      completedAt: new Date(this.store.now()).toISOString(),
    });
    const enrollment = this.find('enrollment', target.enrollmentId, tenant.id);
    this.store.put('enrollment', {
      ...enrollment,
      status: 'completed',
      deliveryStage: target.input.stage,
      lastSuccessfulStage: target.input.stage,
      completedAt: new Date(this.store.now()).toISOString(),
    });
  }
  reviewRetry(campaignId, targetId) {
    const target = this.find('campaignTarget', targetId);
    if (target.campaignId !== campaignId || !['failed', 'blocked'].includes(target.status))
      fail('Select a failed or blocked target');
    this.assertTarget(target, { committed: true });
    const checkpoint = target.checkpoints[target.step],
      job = checkpoint?.jobId && this.find('job', checkpoint.jobId, target.tenantId);
    if (job?.kind === 'publish' && job.uploadAttempted && !this.publication(target, false))
      fail(
        'Upload outcome is uncertain. Reconcile the existing publication before resuming; another upload will not be queued.',
      );
    return { target, tenant: this.find('tenant', target.tenantId), job };
  }
  retryPreview(campaignId, targetId, actor) {
    const { target } = this.reviewRetry(campaignId, targetId);
    return this.store.put('campaignResumePlan', {
      id: randomUUID(),
      campaignId,
      targetId,
      actor,
      revision: configurationHash(clean(target)),
      expiresAt: new Date(this.store.now() + 15 * 60000).toISOString(),
      step: target.step,
      completed: Object.keys(target.checkpoints).filter(
        (k) => target.checkpoints[k].status === 'completed',
      ),
    });
  }
  retryTargets(campaignId) {
    const campaign = this.find('campaign', campaignId);
    if (!campaign.managed || campaign.status === 'cancelled')
      fail('Select an active managed campaign');
    return this.store
      .all('campaignTarget')
      .filter((t) => t.campaignId === campaignId && ['failed', 'blocked'].includes(t.status))
      .sort((a, b) => a.id.localeCompare(b.id));
  }
  retryAllPreview(campaignId, actor, authorize) {
    const candidates = this.retryTargets(campaignId);
    if (!candidates.length) fail('This campaign has no failed or blocked targets');
    candidates.forEach((target) => authorize(target.tenantId));
    const targets = candidates.map((target) => {
      const errors = [];
      try {
        this.reviewRetry(campaignId, target.id);
      } catch (error) {
        errors.push(error.message);
      }
      return {
        targetId: target.id,
        tenantId: target.tenantId,
        step: target.step,
        status: target.status,
        completed: Object.keys(target.checkpoints).filter(
          (k) => target.checkpoints[k].status === 'completed',
        ),
        targetRevision: configurationHash(clean(target)),
        errors,
      };
    });
    const plan = {
      id: randomUUID(),
      campaignId,
      actor,
      targets,
      ready: targets.every((target) => !target.errors.length),
      expiresAt: new Date(this.store.now() + 900000).toISOString(),
    };
    return this.store.put('campaignResumePlan', { ...plan, revision: configurationHash(plan) });
  }
  async reconcileRetry({ tenant, target, job }, beforeWrite) {
    if (job?.kind !== 'publish') return null;
    const publication = this.publication(target, false);
    if (!publication) {
      if (job.uploadAttempted) fail('Reconcile the uncertain upload before resuming');
      return null;
    }
    const build = this.find('build', publication.buildId, tenant.id);
    await this.worker.configurePublication(tenant, publication, build, beforeWrite);
    beforeWrite();
    return { ...job, status: 'succeeded', result: { appId: publication.appId, reconciled: true } };
  }
  async retryAll(campaignId, input, actor, authorize) {
    const body = z
      .object({ planId: uuid, revision: z.string().length(64) })
      .strict()
      .parse(input);
    const plan = this.find('campaignResumePlan', body.planId);
    if (
      plan.campaignId !== campaignId ||
      !plan.targets ||
      plan.actor !== actor ||
      plan.revision !== body.revision
    )
      fail('Resume preview belongs to a different request');
    const reviewedIds = plan.targets.map((t) => t.targetId);
    const reads = () => reviewedIds.map((id) => this.find('campaignTarget', id));
    const assertScope = () => plan.targets.forEach((row) => authorize(row.tenantId));
    const guard = () => {
      assertScope();
      if (!plan.ready || this.store.now() >= Date.parse(plan.expiresAt))
        fail('One or more targets are blocked, or the retry preview expired. Preview again.');
      const current = this.retryTargets(campaignId);
      if (
        current.length !== plan.targets.length ||
        current.some(
          (row, i) =>
            row.id !== reviewedIds[i] ||
            configurationHash(clean(row)) !== plan.targets[i].targetRevision,
        )
      )
        fail('Campaign targets changed. Preview the retry again.');
      return current.map((row) => this.reviewRetry(campaignId, row.id));
    };
    assertScope();
    if (plan.usedAt) return reads();
    if (this.retrying.has(campaignId)) fail('Campaign retry validation is already running');
    this.retrying.add(campaignId);
    try {
      const candidates = guard();
      const reconciled = [];
      for (const candidate of candidates)
        reconciled.push(await this.reconcileRetry(candidate, guard));
      return this.store.transaction(() => {
        const current = guard();
        const result = current.map(({ target, job }, i) => {
          if (reconciled[i]) this.store.put('job', reconciled[i]);
          return this.resumeTarget(
            target,
            actor,
            job && !reconciled[i] && job.status !== 'succeeded',
            false,
          );
        });
        this.aggregate(campaignId);
        this.store.put('campaignResumePlan', {
          ...plan,
          usedAt: new Date(this.store.now()).toISOString(),
        });
        return result;
      });
    } finally {
      this.retrying.delete(campaignId);
    }
  }
  resumeTarget(target, actor, retryStep, aggregate = true) {
    const checkpoints = { ...target.checkpoints };
    if (retryStep) delete checkpoints[target.step];
    const result = this.store.put('campaignTarget', {
      ...target,
      checkpoints,
      status: 'pending',
      error: undefined,
      operationRetryAt: undefined,
      stageRetry: undefined,
    });
    this.store.audit(actor, target.tenantId, 'campaign.target.resumed', {
      campaignId: target.campaignId,
      targetId: target.id,
      step: target.step,
    });
    if (aggregate) this.aggregate(target.campaignId);
    return result;
  }
  // The trust endpoint owns the transaction. The approved signer applies to this customer
  // target only. Preserve the reviewed library revision, content and all completed steps.
  resumePublisherBuild(job, authored, release, actor, saveRecipe) {
    const payload = job.payload,
      campaign = this.find('campaign', payload.campaignId),
      target = this.find('campaignTarget', payload.campaignTargetId, job.tenantId);
    if (
      !campaign.managed ||
      campaign.status === 'cancelled' ||
      target.campaignId !== campaign.id ||
      target.recipeId !== payload.recipeId ||
      target.step !== 'build' ||
      !['failed', 'blocked'].includes(target.status) ||
      target.checkpoints.build?.jobId !== job.id ||
      configurationHash(target.recipe) !== configurationHash(authored)
    )
      fail('Review the Application sets campaign target under Application sets before continuing.');
    const tenant = this.assertTarget(target, { committed: true });
    const saved = saveRecipe(),
      recipe = {
        ...target.recipe,
        signerPattern: saved.signerPattern,
        signerIssuer: saved.signerIssuer,
      },
      configuration = configurationHash({ recipe, settings: target.settings }),
      signerFields = ['signerPattern', 'signerIssuer'],
      enrollment = this.find('enrollment', target.enrollmentId, tenant.id),
      changed = fieldChanges(target.desiredRecipe, recipe).filter((o) =>
        signerFields.includes(o.path),
      ),
      overrides = [...target.overrides.filter((o) => !signerFields.includes(o.path)), ...changed],
      fieldOwnership = { ...enrollment.fieldOwnership };
    for (const field of signerFields)
      fieldOwnership[field] = {
        owner: changed.some((o) => o.path === field) ? 'customer' : 'shared',
        sourceRevision: target.libraryRevision,
        lastAppliedValue: recipe[field],
      };
    this.store.put('enrollment', {
      ...enrollment,
      overrides,
      fieldOwnership,
      appliedConfigurationHash: configuration,
    });
    const resumed = this.resumeTarget(
      {
        ...target,
        recipe,
        configurationHash: configuration,
        overrides,
        committedLocalHash: configurationHash(
          this.localSnapshot(tenant, target.entry, target.recipeId, !!target.inheritance, true),
        ),
      },
      actor,
      true,
    );
    return this.enqueueStage(resumed, tenant, 'build', { jobId: job.id, release });
  }
  async resume(campaignId, targetId, input, actor) {
    const plan = this.find('campaignResumePlan', input.planId),
      target = this.find('campaignTarget', targetId);
    this.assertCampaignDestinations([target], target.input);
    if (plan.usedAt) {
      if (
        plan.actor !== actor ||
        plan.targetId !== targetId ||
        plan.campaignId !== campaignId ||
        input.revision !== plan.revision
      )
        fail('Resume preview belongs to a different request');
      return this.find('campaignTarget', targetId);
    }
    if (
      plan.campaignId !== campaignId ||
      plan.targetId !== targetId ||
      plan.actor !== actor ||
      input.revision !== plan.revision ||
      configurationHash(clean(target)) !== plan.revision ||
      Date.parse(plan.expiresAt) < this.store.now()
    )
      fail('Resume preview changed or expired');
    const guard = () => {
      const current = this.reviewRetry(campaignId, targetId);
      if (
        configurationHash(clean(current.target)) !== plan.revision ||
        Date.parse(plan.expiresAt) < this.store.now()
      )
        fail('Resume preview changed or expired');
      return current;
    };
    if (this.retrying.has(campaignId)) fail('Campaign retry validation is already running');
    this.retrying.add(campaignId);
    try {
      const reconciled = await this.reconcileRetry(guard(), guard);
      return this.store.transaction(() => {
        const { target: latest, job } = guard();
        if (reconciled) this.store.put('job', reconciled);
        const result = this.resumeTarget(
          latest,
          actor,
          job && !reconciled && job.status !== 'succeeded',
        );
        this.store.put('campaignResumePlan', {
          ...plan,
          usedAt: new Date(this.store.now()).toISOString(),
        });
        return result;
      });
    } finally {
      this.retrying.delete(campaignId);
    }
  }
  cancel(campaignId, targetId, actor) {
    const campaign = this.find('campaign', campaignId);
    const targets = this.store
      .all('campaignTarget')
      .filter((t) => t.campaignId === campaignId && (!targetId || t.id === targetId));
    for (const target of targets) {
      if (terminal.includes(target.status)) continue;
      this.store.transaction(() => {
        this.store.put('campaignTarget', { ...target, status: 'cancelled' });
        for (const job of this.store
          .all('job', target.tenantId)
          .filter((j) => j.payload.campaignTargetId === target.id && j.status === 'queued'))
          this.store.put('job', { ...job, status: 'cancelled' });
        for (const r of this.store
          .all('rollout', target.tenantId)
          .filter((r) => r.campaignTargetId === target.id && r.status !== 'completed'))
          cancelRollout(this.store, r, actor);
        this.store.audit(actor, target.tenantId, 'campaign.target.cancelled', {
          campaignId,
          targetId: target.id,
        });
      });
    }
    if (campaign.managed) this.aggregate(campaignId);
    return { ok: true };
  }
}
