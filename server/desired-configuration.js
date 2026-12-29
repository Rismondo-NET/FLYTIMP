import { isAssignmentSweep } from './assignment-sweep-selection.js';
import {
  assertProvisioningContext,
  espBlocksAll,
  espBlocksAllMessage,
} from './intune-configuration.js';
import { withoutNullProperties } from './assignment-comparison.js';
import {
  assertRecipeWriteAllowed,
  bindingContext,
  liveContext,
  assertBoundContext,
  contextError,
} from './installation-context.js';
import { assertRecipePreflight } from '../public/recipe-validation.js';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { configurationHash } from './msp-management.js';
import { recipeSchema, recipeRewriteSchema, assignmentBody, discoveryKey } from './domain.js';
import { installerPolicySchema, defaultReturnCodes } from './assignment-controls.js';
import { effectiveSettings } from './profiles.js';
import { rolloutAssignmentStages } from './rollout-assignments.js';
import {
  applicationLockConflict,
  blocksLifecycle,
  compareLifecycleOrder,
  deferredLifecycleLock,
  desiredConfigurationPendingCode,
  configurationPendingCode,
  isLifecycleConflict,
  lifecycleJobHasWritten,
  lifecycleConflict,
  lifecycleJobWriting,
  lifecycleRequesterKeys,
  lifecycleRetryDelay,
  lifecycleWait,
  pendingDesiredConfigurationMessage,
  rolloutHasWritten,
  rolloutLifecycleOrder,
  rolloutWaitDetails,
  transitionHasStartedWriting,
  versionTransitionPendingCode,
  waitNamesRequester,
  withLifecycleRequester,
  withLockHolder,
} from './lifecycle-conflicts.js';

const beta = 'https://graph.microsoft.com/beta',
  apps = '/deviceAppManagement/mobileApps',
  esp = '/deviceManagement/deviceEnrollmentConfigurations';
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const same = (a, b) => configurationHash(a ?? null) === configurationHash(b ?? null);
// Only a remote step writes to Intune; adopt-live, leave-unmanaged and profile restores change
// local records only.
const remoteStep = (step) =>
  step.action === 'restore-desired' && !String(step.key).startsWith('profile:');
// A plan has written once a Graph write of one of its steps was dispatched; a partial plan that
// never wrote holds nothing. A remote step marks `dispatchedAt: null` while it runs until its write
// is dispatched, and a re-attempt keeps its first dispatch, so a plan that has ever written never
// counts as unwritten. A remote step from before that marker (no `dispatchedAt` at all) that ran or
// completed counts as written; a local step never does.
const planStartedWriting = (plan) =>
  !!plan.steps?.some(
    (step) =>
      !!step.dispatchedAt ||
      (remoteStep(step) &&
        step.dispatchedAt === undefined &&
        ['running', 'completed'].includes(step.status)),
  );
// Started work is never reordered: a plan that is executing or has written goes first.
const planWriting = (plan) => plan.status === 'running' || planStartedWriting(plan);
const planOrder = (plan) => ({ id: plan.id, createdAt: plan.createdAt });
// The plan's own work, as every guard it reaches sees it: its place in line, also through
// deployment, assignment and dependency code that asks for the current requester.
const asPlan = (plan, run) => withLifecycleRequester(planOrder(plan), run);
// A queued job that has not written keeps its place in line: the older of plan and job goes first.
const planGoesFirst = (job, plan) =>
  !!plan &&
  job.status === 'queued' &&
  !lifecycleJobWriting(job) &&
  (planStartedWriting(plan) ||
    compareLifecycleOrder(planOrder(plan), job.payload?.lifecycleOrder || job) < 0);
// A job that waits for this plan, directly or behind other waiting work, never holds the plan back
// before it has written.
const waitsForPlan = (store, tenantId, job, planId) =>
  !!planId &&
  !lifecycleJobHasWritten(job) &&
  waitNamesRequester(store, tenantId, 'job', job, lifecycleRequesterKeys({ id: planId }));
const terminal = ['completed', 'cancelled'],
  actions = /** @type {['adopt-live', 'restore-desired', 'leave-unmanaged']} */ ([
    'adopt-live',
    'restore-desired',
    'leave-unmanaged',
  ]);
const orderedSteps = (steps) => {
  const rank = (s) =>
    !s.key.startsWith('assignment:') || s.action !== 'restore-desired'
      ? 1
      : s.value === null
        ? s.before?.target?.['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget'
          ? 3
          : 1
        : s.value.target?.['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget'
          ? 0
          : 2;
  return steps.sort((a, b) => rank(a) - rank(b));
};
const profileFields = [
  'installArgs',
  'uninstallArgs',
  'detectionPath',
  'detectionFile',
  'detectionRegistryKey',
  'uninstallRegistryKey',
  'closeApps',
  'installerPolicy',
  'installerArchitecture',
  'updaterControl',
];
const codeSort = (rows) =>
  rows
    .map((r) => ({ returnCode: r.returnCode, type: r.type }))
    .sort((a, b) => a.returnCode - b.returnCode);
const win32Type = '#microsoft.graph.win32LobApp',
  categoryType = '#microsoft.graph.mobileAppCategory',
  dependencyType = '#microsoft.graph.mobileAppDependency',
  espType = '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration';
/** @type {['#microsoft.graph.groupAssignmentTarget', '#microsoft.graph.exclusionGroupAssignmentTarget', '#microsoft.graph.allDevicesAssignmentTarget', '#microsoft.graph.allLicensedUsersAssignmentTarget']} */
const supportedTargets = [
  '#microsoft.graph.groupAssignmentTarget',
  '#microsoft.graph.exclusionGroupAssignmentTarget',
  '#microsoft.graph.allDevicesAssignmentTarget',
  '#microsoft.graph.allLicensedUsersAssignmentTarget',
];
const canonicalDates = (value) =>
  Array.isArray(value)
    ? value.map(canonicalDates)
    : value && typeof value === 'object'
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([k]) => !k.startsWith('@odata.'))
            .map(([k, v]) => [
              k,
              k.endsWith('DateTime') && typeof v === 'string' && Number.isFinite(Date.parse(v))
                ? new Date(v).toISOString()
                : canonicalDates(v),
            ]),
        )
      : value;
const assignmentValue = (row) => ({
  intent: row.intent,
  target: Object.fromEntries(
    [
      '@odata.type',
      'groupId',
      'deviceAndAppManagementAssignmentFilterId',
      'deviceAndAppManagementAssignmentFilterType',
    ]
      .filter((k) => row.target?.[k] !== undefined && row.target[k] !== null)
      .map((k) => [k, row.target[k]]),
  ),
  settings: canonicalDates(
    Object.fromEntries(
      ['notifications', 'deliveryOptimizationPriority', 'installTimeSettings', 'restartSettings']
        .filter((k) => row.settings?.[k] !== undefined && row.settings[k] !== null)
        .map((k) => [k, row.settings[k]]),
    ),
  ),
});
const exclusionType = '#microsoft.graph.exclusionGroupAssignmentTarget',
  exclusionPrefix = 'assignment:' + encodeURIComponent(exclusionType) + ':';
const assignmentTargetKey = (row) =>
  'assignment:' +
  encodeURIComponent(row.target?.['@odata.type'] || 'unknown') +
  ':' +
  (row.target?.groupId || '*');
// Inclusion keys stay stable; app-wide exclusions can coexist for several intents.
const assignmentKey = (row) =>
  assignmentTargetKey(row) +
  (row.target?.['@odata.type'] === exclusionType ? ':' + row.intent : '');
const legacyExclusionKey = (key) => key.startsWith(exclusionPrefix) && key.split(':').length === 3;
const resourceKind = (key) => key.split(':')[0],
  resourceId = (key) => key.slice(key.indexOf(':') + 1);
const localRecipe = (recipe) => recipeSchema.parse(recipe);
const withoutTime = (row) => {
  if (!row) return null;
  const { updatedAt, ...rest } = row;
  return rest;
};
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
function normalizedField(key, value) {
  if (!value || !key.startsWith('assignment:')) return value;
  const row = assignmentValue(value);
  const filterType = 'deviceAndAppManagementAssignmentFilterType',
    filterId = 'deviceAndAppManagementAssignmentFilterId';
  if (['none', 'notConfigured'].includes(row.target[filterType])) {
    delete row.target[filterType];
    delete row.target[filterId];
  }
  if (!row.target[filterType] && row.target[filterId] === '00000000-0000-0000-0000-000000000000')
    delete row.target[filterId];
  if (row.settings.deliveryOptimizationPriority === 'notConfigured')
    delete row.settings.deliveryOptimizationPriority;
  if (
    row.settings.installTimeSettings &&
    !row.settings.installTimeSettings.startDateTime &&
    !row.settings.installTimeSettings.deadlineDateTime
  )
    delete row.settings.installTimeSettings;
  if (
    row.settings.restartSettings &&
    !Object.keys(withoutNullProperties(row.settings.restartSettings) || {}).length
  )
    delete row.settings.restartSettings;
  return withoutNullProperties(row);
}

const sameField = (key, a, b) => same(normalizedField(key, a), normalizedField(key, b));

function assertEspMembership(profile, appId, desired) {
  if (espBlocksAll(profile)) fail(espBlocksAllMessage);
  if (
    profile?.['@odata.type'] !== espType ||
    !Array.isArray(profile.selectedMobileAppIds) ||
    profile.showInstallationProgress === false
  )
    fail('ESP no longer tracks selected applications');
  if (!desired && profile.selectedMobileAppIds.every((id) => id === appId))
    fail(
      'Removing the last selected app would block on all apps. Edit this ESP profile in Intune.',
    );
}

const normalizedFields = (fields) =>
  Object.fromEntries(
    Object.entries(fields)
      .filter(
        ([key, value]) =>
          value !== null &&
          !(value === false && ['category', 'scopeTag', 'esp'].includes(resourceKind(key))),
      )
      .map(([key, value]) => [key, normalizedField(key, value)]),
  );
const latestSnapshot = (rows) =>
  rows
    .sort(
      (a, b) =>
        String(a.createdAt).localeCompare(String(b.createdAt)) ||
        String(a.id).localeCompare(String(b.id)),
    )
    .at(-1);
const desiredAssignmentSchema = z
  .object({
    intent: z.enum(['required', 'available', 'uninstall']),
    target: z
      .object({
        '@odata.type': z.enum(supportedTargets),
        groupId: z.string().uuid().optional(),
        deviceAndAppManagementAssignmentFilterId: z.string().uuid().optional(),
        deviceAndAppManagementAssignmentFilterType: z
          .enum(['none', 'include', 'exclude'])
          .optional(),
      })
      .strict(),
    settings: z
      .object({
        notifications: z.enum(['showAll', 'showReboot', 'hideAll']).optional(),
        deliveryOptimizationPriority: z.enum(['notConfigured', 'foreground']).optional(),
        installTimeSettings: z
          .object({
            useLocalTime: z.boolean().optional(),
            startDateTime: z.string().datetime({ offset: true }).nullable().optional(),
            deadlineDateTime: z.string().datetime({ offset: true }).nullable().optional(),
          })
          .strict()
          .optional(),
        restartSettings: z
          .object({
            gracePeriodInMinutes: z.number().int().nonnegative().optional(),
            countdownDisplayBeforeRestartInMinutes: z.number().int().nonnegative().optional(),
            restartNotificationSnoozeDurationInMinutes: z.number().int().nonnegative().optional(),
          })
          .strict()
          .optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((row, context) => {
    const target = row.target,
      group = ![
        '#microsoft.graph.allDevicesAssignmentTarget',
        '#microsoft.graph.allLicensedUsersAssignmentTarget',
      ].includes(target['@odata.type']);
    if (group !== !!target.groupId)
      context.addIssue({
        code: 'custom',
        message: 'Group assignments need a group; All Devices and All Users cannot specify a group',
      });
    if (
      !!target.deviceAndAppManagementAssignmentFilterId !==
      ['include', 'exclude'].includes(target.deviceAndAppManagementAssignmentFilterType)
    )
      context.addIssue({
        code: 'custom',
        message: 'Assignment filters need an ID and include or exclude mode',
      });
    if (
      target['@odata.type'] === '#microsoft.graph.exclusionGroupAssignmentTarget' &&
      target.deviceAndAppManagementAssignmentFilterId
    )
      context.addIssue({
        code: 'custom',
        message: 'Group exclusions cannot have assignment filters',
      });
  });

const alias = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,99}$/);
export const portableDesiredSchema = z
  .object({
    schemaVersion: z.literal(1),
    fields: z.record(
      z
        .object({
          value: z.unknown(),
          owner: z.enum(['shared', 'customer', 'platform']).optional(),
        })
        .strict(),
    ),
    resources: z
      .array(
        z
          .object({
            reference: alias,
            kind: z.enum(['assignment', 'dependency', 'category', 'scopeTag', 'esp']),
            value: z.unknown(),
          })
          .strict(),
      )
      .max(200)
      .default([]),
    references: z
      .array(
        z
          .object({
            reference: alias,
            kind: z.enum([
              'group',
              'filter',
              'dependency',
              'category',
              'scopeTag',
              'esp',
              'profileValue',
            ]),
            field: z.string().optional(),
          })
          .strict(),
      )
      .max(500)
      .default([]),
  })
  .strict();
export const parsePortableDesired = (input) => portableDesiredSchema.parse(input);

export class DesiredConfiguration {
  constructor(store, graph, worker, options = {}) {
    this.store = store;
    this.graph = graph;
    this.worker = worker;
    this.options = options;
    this.now = options.now || (() => store.now());
    this.running = false;
    this.execution = new AsyncLocalStorage();
  }
  find(kind, id, tenantId) {
    const row = this.store.get(kind, id, tenantId);
    if (!row) fail(`${kind} not found in this customer`, 404);
    return row;
  }
  current(tenant, directoryId = tenant.directoryId) {
    const live = this.find('tenant', tenant.id);
    if (
      !directoryId ||
      live.directoryId !== directoryId ||
      live.connectionStatus === 'disconnected'
    )
      fail('Customer directory changed or disconnected');
    return live;
  }
  binding(tenant, appId) {
    this.current(tenant);
    const binding = ['publication', 'deploymentLink']
      .flatMap((k) => this.store.all(k, tenant.id).map((p) => ({ ...p, bindingKind: k })))
      .find(
        (p) =>
          p.appId === appId &&
          !p.deletedAt &&
          (!p.directoryId || p.directoryId === tenant.directoryId),
      );
    if (!binding) fail('Select an existing deployment in this customer', 404);
    return binding;
  }
  overrideRecord(tenant, appId) {
    const row = this.store.get('desiredConfiguration', tenant.id + ':' + appId, tenant.id);
    if (row && row.directoryId !== tenant.directoryId)
      fail('Desired configuration belongs to another customer directory');
    return row;
  }
  desired(tenant, appId) {
    const binding = this.binding(tenant, appId),
      recipe = this.store.get('recipe', binding.recipeId, tenant.id),
      enrollment = this.store
        .all('enrollment', tenant.id)
        .find((e) => e.recipeId === binding.recipeId && e.desiredRecipe && e.fieldOwnership),
      overrides = this.overrideRecord(tenant, appId);
    let effective = recipe ? localRecipe(recipe) : null;
    if (enrollment) {
      effective = localRecipe(enrollment.desiredRecipe);
      for (const change of enrollment.overrides || []) {
        const parts = change.path.split('.');
        if (parts.some((p) => ['__proto__', 'constructor', 'prototype'].includes(p)))
          fail('Invalid customer override path');
        let cursor = effective;
        for (const p of parts.slice(0, -1)) cursor = cursor[p] ??= {};
        cursor[parts.at(-1)] = structuredClone(change.after);
      }
      effective = localRecipe(effective);
    }
    const fields = {},
      own = (key, value, source, owner = 'platform') => {
        fields[key] = { value, source, owner };
      };
    if (effective?.installerPolicy) {
      const policy = installerPolicySchema.parse(effective.installerPolicy);
      own('app.restartBehavior', policy.restartBehavior, 'profile');
      own(
        'app.allowAvailableUninstall',
        binding.updatesOnly ? false : policy.allowAvailableUninstall,
        'profile',
      );
      own('app.returnCodes', codeSort(policy.returnCodes), 'profile');
    }
    if (enrollment)
      for (const key of profileFields)
        if (effective[key] !== undefined)
          own(
            'profile:' + key,
            effective[key],
            'shared profile',
            enrollment.fieldOwnership[key]?.owner || 'shared',
          );
    const config = this.worker.intuneConfiguration?.binding(
      tenant,
      binding.recipeId,
      binding.updatesOnly ? 'update' : 'install',
    );
    if (config?.id)
      for (const [kind, property] of [
        ['category', 'categoryIds'],
        ['scopeTag', 'scopeTagIds'],
        ['esp', 'espProfileIds'],
      ])
        for (const id of config[property] || [])
          own(kind + ':' + id, true, 'customer configuration');
    for (const target of this.store
      .all('campaignTarget', tenant.id)
      .filter(
        (t) =>
          t.directoryId === tenant.directoryId &&
          t.recipeId === binding.recipeId &&
          t.checkpoints?.dependencies?.status === 'completed',
      )
      .sort((a, b) =>
        String(a.checkpoints.dependencies.completedAt).localeCompare(
          String(b.checkpoints.dependencies.completedAt),
        ),
      )) {
      const publicationId = target.checkpoints.publish?.result?.appId;
      if (publicationId !== appId) continue;
      for (const dependency of target.dependencies || []) {
        const sibling =
            dependency.targetId &&
            this.store
              .all('campaignTarget', tenant.id)
              .find(
                (t) => t.campaignId === target.campaignId && t.targetId === dependency.targetId,
              ),
          id =
            dependency.appId ||
            (dependency.existingPublicationId &&
              this.store.get('publication', dependency.existingPublicationId, tenant.id)?.appId) ||
            sibling?.checkpoints?.publish?.result?.appId;
        if (id)
          own('dependency:' + id, { mode: dependency.mode }, 'completed shared campaign', 'shared');
      }
    }
    const captures = [],
      captureAssignments = (policy, at, source, completedAt = at) => {
        if (!policy || !at || !Number.isFinite(Date.parse(at))) return;
        for (const [ids, exclude] of [
          [policy.excludeGroupIds || [], true],
          [
            ['allDevices', 'allUsers'].includes(policy.target) ? [null] : policy.groupIds || [],
            false,
          ],
        ])
          for (const id of ids)
            captures.push({
              at: completedAt,
              row: assignmentBody(id, policy, exclude, new Date(at)),
              source,
            });
      };
    for (const job of this.store
      .all('job', tenant.id)
      .filter(
        (j) => j.kind === 'assign' && j.status === 'succeeded' && j.result?.appId === appId,
      )) {
      const p = job.payload || {};
      if (p.inheritancePlan)
        for (const row of p.inheritancePlan.assignments || [])
          captures.push({
            at: job.finishedAt || p.inheritancePlan.capturedAt || '',
            row,
            source: 'completed inheritance',
          });
      else
        captureAssignments(
          p.assignment,
          p.assignmentAt,
          'completed assignment',
          job.finishedAt || p.assignmentAt,
        );
    }
    for (const rollout of this.store.all('rollout', tenant.id).filter((r) => r.appId === appId)) {
      const superseded = new Set(rollout.supersededRings);
      for (const ring of rolloutAssignmentStages(rollout)) {
        const wasSuperseded = superseded.has(ring);
        if (!wasSuperseded && ring.status !== 'assigned') continue;
        const at = ring.assignedAt || ring.assignmentStartedAt;
        if (ring.assignmentSnapshots) {
          const source = wasSuperseded ? 'superseded ring' : 'completed ring';
          for (const row of ring.assignmentSnapshots) captures.push({ at, row, source });
        } else if (!wasSuperseded) {
          captureAssignments(ring, ring.assignmentStartedAt, 'completed ring', at);
        }
      }
    }
    for (const transition of this.store
      .all('versionTransition', tenant.id)
      .filter((r) => r.directoryId === tenant.directoryId))
      for (const step of transition.steps || [])
        if (
          step.appId === appId &&
          step.status === 'completed' &&
          ['assignment-add', 'assignment-remove', 'assignment-remove-temporary'].includes(
            step.kind,
          ) &&
          step.body
        )
          captures.push({
            at: step.completedAt || transition.completedAt || '',
            row: step.body,
            removed: step.kind !== 'assignment-add',
            source: 'completed version transition',
          });
    for (const c of captures.sort((a, b) => String(a.at).localeCompare(String(b.at))))
      own(assignmentKey(c.row), c.removed ? null : assignmentValue(c.row), c.source);
    const previous = latestSnapshot(
      this.store
        .all('desiredSnapshot', tenant.id)
        .filter((s) => s.appId === appId && s.directoryId === tenant.directoryId),
    );
    for (const [key, field] of Object.entries(previous?.desired?.fields || {}))
      if (field.source === 'customer configuration' && !fields[key])
        own(key, false, field.source, field.owner);
    for (const [key, field] of Object.entries(overrides?.fields || {})) {
      let resolvedKey = key;
      if (legacyExclusionKey(key)) {
        // Null legacy decisions need their own review evidence. Retained
        // assignment provenance cannot identify the original decision's intent.
        const snapshot =
            field.snapshotId && this.store.get('desiredSnapshot', field.snapshotId, tenant.id),
          reviewed =
            snapshot?.appId === appId && snapshot.directoryId === tenant.directoryId
              ? (snapshot.desired?.fields[key]?.value ?? snapshot.live?.fields[key])
              : null,
          value = field.value ?? reviewed;
        if (
          value &&
          assignmentTargetKey(value) === key &&
          ['required', 'available', 'uninstall'].includes(value.intent)
        )
          resolvedKey = assignmentKey(value);
      }
      // A newer explicit choice wins without rewriting any legacy stored record.
      if (resolvedKey !== key && has(overrides.fields, resolvedKey)) continue;
      fields[resolvedKey] = structuredClone(field);
    }
    own('app.runAsAccount', bindingContext(binding), 'installation binding');
    const source = {
      recipeId: binding.recipeId,
      publicationId: binding.bindingKind === 'publication' ? binding.id : undefined,
      enrollmentId: enrollment?.id,
      libraryRevision: enrollment?.desiredLibraryRevision,
    };
    const value = {
      source,
      fields,
      overridesRevision: overrides?.revision || 0,
      bindingHash: configurationHash(withoutTime(binding)),
      profileHash: configurationHash(recipe ? localRecipe(recipe) : null),
      enrollmentHash: configurationHash(
        enrollment
          ? {
              desiredRecipe: enrollment.desiredRecipe,
              overrides: enrollment.overrides,
              fieldOwnership: enrollment.fieldOwnership,
              desiredLibraryRevision: enrollment.desiredLibraryRevision,
            }
          : null,
      ),
    };
    return { ...value, revision: configurationHash(value) };
  }
  exportPortable(tenant, appId) {
    const desired = this.desired(tenant, appId),
      fields = {},
      resources = [],
      references = [];
    for (const [key, field] of Object.entries(desired.fields))
      if (field.managed !== false && key !== 'app.runAsAccount') {
        if (key.startsWith('app.') || key.startsWith('profile:')) {
          const privateValue =
            key.startsWith('profile:') &&
            ![
              'profile:installerPolicy',
              'profile:installerArchitecture',
              'profile:updaterControl',
            ].includes(key);
          if (privateValue) {
            const reference = 'profile' + (references.length + 1);
            references.push({ reference, kind: 'profileValue', field: key });
            fields[key] = { value: { $reference: reference }, owner: field.owner };
          } else fields[key] = { value: field.value, owner: field.owner };
        } else {
          const kind = resourceKind(key),
            reference = 'resource' + (resources.length + 1),
            value = structuredClone(field.value);
          if (kind === 'assignment' && value) {
            const target = value.target;
            for (const [property, type] of [
              ['groupId', 'group'],
              ['deviceAndAppManagementAssignmentFilterId', 'filter'],
            ])
              if (target[property]) {
                const ref = reference + '-' + type;
                references.push({ reference: ref, kind: type });
                target[property] = ref;
              }
            resources.push({ reference, kind, value });
          } else {
            references.push({ reference, kind });
            resources.push({ reference, kind, value });
          }
        }
      }
    return { schemaVersion: 1, fields, resources, references };
  }
  safeSnapshot(snapshot) {
    if (!snapshot) return null;
    const { raw, ...live } = snapshot.live;
    return { ...snapshot, live };
  }
  view(tenant, appId) {
    this.binding(tenant, appId);
    return {
      desired: this.desired(tenant, appId),
      snapshot: this.safeSnapshot(
        latestSnapshot(
          this.store
            .all('desiredSnapshot', tenant.id)
            .filter((s) => s.appId === appId && s.directoryId === tenant.directoryId),
        ),
      ),
      plans: this.store
        .all('desiredPlan', tenant.id)
        .filter((p) => p.appId === appId && p.directoryId === tenant.directoryId)
        .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
        .slice(-50)
        .map((p) => ({
          ...p,
          expiresAt: p.expiresAt || null,
          executionExpiresAt: p.executionExpiresAt || null,
          ...(p.status === 'planned' && Date.parse(p.expiresAt) <= this.now()
            ? { status: 'expired' }
            : {}),
        })),
    };
  }
  async collect(tenant, appId) {
    this.current(tenant);
    const raw = {},
      unavailable = {},
      fields = {},
      capture = async (key, call) => {
        try {
          raw[key] = await call();
        } catch (error) {
          unavailable[key] = {
            status: Number(error.status) || null,
            message:
              Number(error.status) === 403
                ? 'Permission unavailable'
                : Number(error.status) === 404
                  ? 'Resource missing'
                  : 'Collection failed',
          };
        }
      };
    await Promise.all([
      capture('app', () => this.graph.request(tenant, beta + apps + '/' + appId)),
      capture('assignments', () => this.graph.list(tenant, apps + '/' + appId + '/assignments')),
      capture('dependencies', () =>
        this.graph.list(tenant, beta + apps + '/' + appId + '/relationships'),
      ),
      capture('categories', () => this.graph.list(tenant, apps + '/' + appId + '/categories')),
      capture('esp', () => this.graph.list(tenant, beta + esp)),
      capture('scopeTags', () => this.graph.list(tenant, beta + '/deviceManagement/roleScopeTags')),
    ]);
    this.current(tenant);
    const app = raw.app;
    if (app && app['@odata.type'] !== '#microsoft.graph.win32LobApp')
      unavailable.app = { message: 'Deployment is no longer a Win32 application' };
    if (app && !unavailable.app) {
      fields['app.runAsAccount'] = liveContext(app);
      if (app.installExperience?.deviceRestartBehavior !== undefined)
        fields['app.restartBehavior'] = app.installExperience.deviceRestartBehavior;
      if (typeof app.allowAvailableUninstall === 'boolean')
        fields['app.allowAvailableUninstall'] = app.allowAvailableUninstall;
      if (Array.isArray(app.returnCodes)) fields['app.returnCodes'] = codeSort(app.returnCodes);
      if (Array.isArray(app.roleScopeTagIds) && !unavailable.scopeTags)
        for (const id of app.roleScopeTagIds) fields['scopeTag:' + id] = true;
      else if (!Array.isArray(app.roleScopeTagIds))
        unavailable.scopeTags = { message: 'Scope-tag membership unavailable' };
    }
    for (const row of raw.assignments || []) {
      if (!supportedTargets.includes(row.target?.['@odata.type'])) continue;
      const key = assignmentKey(row);
      if (has(fields, key)) {
        unavailable.assignments = {
          message: 'Multiple assignments share a target; resolve the ambiguous target in Intune',
        };
        continue;
      }
      fields[key] = normalizedField(key, row);
    }
    for (const row of raw.dependencies || [])
      if (
        row['@odata.type'] === dependencyType &&
        row.targetType !== 'parent' &&
        (!row.sourceId || row.sourceId === appId)
      )
        fields['dependency:' + row.targetId] = { mode: row.dependencyType };
    for (const row of raw.categories || []) fields['category:' + row.id] = true;
    for (const row of raw.esp || [])
      if (
        row['@odata.type'] === espType &&
        Array.isArray(row.selectedMobileAppIds) &&
        !espBlocksAll(row)
      )
        fields['esp:' + row.id] = row.selectedMobileAppIds.includes(appId);
    const binding = this.binding(tenant, appId),
      recipe = this.store.get('recipe', binding.recipeId, tenant.id);
    if (recipe)
      for (const key of profileFields)
        if (recipe[key] !== undefined) fields['profile:' + key] = recipe[key];
    const remoteRevision = configurationHash({
      app: app
        ? {
            id: app.id,
            content: app.committedContentVersion,
            type: app['@odata.type'],
            publishingState: app.publishingState,
          }
        : null,
      fields,
      unavailable,
    });
    return {
      appId,
      directoryId: tenant.directoryId,
      collectedAt: new Date(this.now()).toISOString(),
      fields,
      unavailable,
      remoteRevision,
      raw,
    };
  }
  fieldAvailability(key, live) {
    if (legacyExclusionKey(key))
      return 'Legacy exclusion decision has no recorded intent; review the individual assignment intents';
    const group = key.startsWith('app.')
      ? 'app'
      : {
          assignment: 'assignments',
          dependency: 'dependencies',
          category: 'categories',
          scopeTag: 'scopeTags',
          esp: 'esp',
        }[resourceKind(key)];
    if (group && live.unavailable[group]) return live.unavailable[group].message;
    if (key.startsWith('app.') && !has(live.fields, key)) return 'App property unavailable';
    if (resourceKind(key) === 'esp') {
      const profile = live.raw.esp?.find((p) => p.id === resourceId(key));
      if (!profile) return 'ESP profile missing or unavailable';
      if (espBlocksAll(profile)) return espBlocksAllMessage;
    }
    return null;
  }
  actual(key, live) {
    if (has(live.fields, key)) return live.fields[key];
    return ['category', 'scopeTag', 'esp'].includes(resourceKind(key)) ? false : null;
  }
  diff(desired, live) {
    return [...new Set([...Object.keys(desired.fields), ...Object.keys(live.fields)])]
      .sort()
      .map((key) => {
        const field = desired.fields[key],
          unavailable = this.fieldAvailability(key, live),
          actual = this.actual(key, live),
          managed = !!field && field.managed !== false;
        if (key === 'app.runAsAccount') {
          const reason =
            actual === 'unknown' || actual === null || field?.value === 'unknown'
              ? 'LIVE_CONTEXT_UNKNOWN'
              : actual !== field?.value
                ? 'INSTALL_CONTEXT_MISMATCH'
                : null;
          return {
            key,
            desired: field?.value,
            live: actual,
            owner: 'platform',
            source: 'installation binding',
            managed: true,
            status: reason ? 'blocked' : 'in sync',
            blocking: !!reason,
            reason,
            restorable: false,
            actions: [],
            affectedGroups: [],
          };
        }
        return {
          key,
          desired: field?.value ?? null,
          live: actual,
          owner: field?.owner || 'unmanaged',
          source: field?.source || 'external',
          managed,
          status: unavailable
            ? 'unavailable'
            : !managed
              ? 'unmanaged'
              : sameField(key, field.value, actual)
                ? 'in sync'
                : actual === null || actual === false
                  ? 'removed'
                  : field.value === null || field.value === false
                    ? 'added'
                    : 'changed',
          unavailable,
          affectedGroups: key.startsWith('assignment:')
            ? [...new Set([actual?.target?.groupId, field?.value?.target?.groupId].filter(Boolean))]
            : [],
          affectedDeviceCount: null,
        };
      });
  }
  async inspect(tenant, appId, actor) {
    const desired = this.desired(tenant, appId),
      live = await this.collect(tenant, appId);
    if (this.desired(tenant, appId).revision !== desired.revision)
      fail('Desired configuration changed during collection');
    return this.safeSnapshot(
      this.store.put('desiredSnapshot', {
        id: randomUUID(),
        tenantId: tenant.id,
        appId,
        directoryId: tenant.directoryId,
        desired,
        live,
        diff: this.diff(desired, live),
        createdAt: new Date(this.now()).toISOString(),
        collectedBy: actor,
      }),
    );
  }
  assertRestores(tenant, recipeId, steps) {
    for (const step of steps)
      if (step.action === 'restore-desired' && step.key.startsWith('profile:')) {
        const field = resourceId(step.key);
        if (!profileFields.includes(field))
          fail('Unsupported profile field: installation context is not restorable');
        const recipe = this.find('recipe', recipeId, tenant.id);
        assertRecipeWriteAllowed(this.store, tenant, { ...recipe, [field]: step.value }, recipe);
      }
  }
  async preview(tenant, appId, input, actor) {
    const body = z
        .object({
          snapshotId: z.string().uuid(),
          expectedDesiredRevision: z.string().length(64),
          reason: z.string().trim().min(3).max(1000),
          choices: z
            .array(z.object({ key: z.string().min(1).max(400), action: z.enum(actions) }).strict())
            .min(1)
            .max(200),
        })
        .strict()
        .parse(input),
      snapshot = this.find('desiredSnapshot', body.snapshotId, tenant.id),
      desired = this.desired(tenant, appId);
    if (
      snapshot.appId !== appId ||
      snapshot.directoryId !== tenant.directoryId ||
      desired.revision !== body.expectedDesiredRevision ||
      snapshot.desired.revision !== desired.revision ||
      this.now() - Date.parse(snapshot.live.collectedAt) > 900000
    )
      fail('Refresh this deployment before choosing reconciliation');
    if (new Set(body.choices.map((c) => c.key)).size !== body.choices.length)
      fail('Choose each field once');
    const choices = body.choices.map((choice) => {
      const diff = snapshot.diff.find((d) => d.key === choice.key);
      if (choice.key === 'app.runAsAccount')
        throw contextError(
          diff?.reason || 'INSTALL_CONTEXT_MISMATCH',
          'Installation context drift is blocking and cannot be restored or adopted.',
        );
      if (!diff || (diff.status === 'unavailable' && choice.action !== 'leave-unmanaged'))
        fail(
          diff?.unavailable === espBlocksAllMessage
            ? espBlocksAllMessage
            : 'Choose an available field from this snapshot',
        );
      if (choice.action === 'restore-desired' && !diff.managed)
        fail('Unmanaged fields have no desired value to restore');
      const value = choice.action === 'restore-desired' ? diff.desired : diff.live;
      if (choice.action !== 'leave-unmanaged') this.validateValue(tenant, appId, choice.key, value);
      if (choice.action === 'restore-desired' && resourceKind(choice.key) === 'esp')
        assertEspMembership(
          snapshot.live.raw.esp.find((p) => p.id === resourceId(choice.key)),
          appId,
          value,
        );
      return { ...choice, value, before: diff.live, owner: diff.owner };
    });
    this.assertRestores(tenant, desired.source.recipeId, choices);
    const current = await this.collect(tenant, appId);
    if (
      current.remoteRevision !== snapshot.live.remoteRevision ||
      this.desired(tenant, appId).revision !== desired.revision
    )
      fail('Live or desired configuration changed; refresh and review again');
    this.available(tenant, appId);
    const value = {
      id: randomUUID(),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId,
      recipeId: desired.source.recipeId,
      actor,
      reason: body.reason,
      snapshotId: snapshot.id,
      desiredRevision: desired.revision,
      expectedRemoteRevision: current.remoteRevision,
      expectedFields: current.fields,
      expectedUnavailable: current.unavailable,
      expectedContentVersion: current.raw.app?.committedContentVersion,
      steps: orderedSteps(choices.map((c) => ({ ...c, id: randomUUID(), status: 'pending' }))),
      status: 'planned',
      createdAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + 900000).toISOString(),
    };
    this.assertRestores(tenant, value.recipeId, value.steps);
    return this.store.put('desiredPlan', { ...value, revision: configurationHash(value) });
  }
  validateValue(tenant, appId, key, value) {
    const binding = this.binding(tenant, appId),
      kind = resourceKind(key);
    if (key === 'app.runAsAccount')
      throw contextError(
        'INSTALL_CONTEXT_MISMATCH',
        'Installation context is not a restorable field',
      );
    if (key === 'app.restartBehavior')
      z.enum(['basedOnReturnCode', 'allow', 'suppress', 'force']).parse(value);
    else if (key === 'app.allowAvailableUninstall') {
      z.boolean().parse(value);
      if (value && binding.updatesOnly)
        fail('Update-only apps cannot enable Company Portal uninstall');
    } else if (key === 'app.returnCodes') installerPolicySchema.parse({ returnCodes: value });
    else if (key.startsWith('profile:')) {
      const field = resourceId(key);
      if (!profileFields.includes(field)) fail('Unsupported profile field');
      const recipe = this.find('recipe', binding.recipeId, tenant.id);
      recipeRewriteSchema.parse({ ...recipe, [field]: value });
    } else if (kind === 'assignment') {
      if (value === null) return;
      desiredAssignmentSchema.parse(value);
      if (
        assignmentKey(value) !== key &&
        !(legacyExclusionKey(key) && assignmentTargetKey(value) === key)
      )
        fail('Assignment value must match the reviewed target');
      if (binding.updatesOnly && value.intent !== 'required')
        fail('Update-only applications require Required assignment intent');
      if (value.target.groupId) z.string().uuid().parse(value.target.groupId);
      if (value.target.deviceAndAppManagementAssignmentFilterId)
        z.string().uuid().parse(value.target.deviceAndAppManagementAssignmentFilterId);
    } else if (kind === 'dependency') {
      z.string().uuid().parse(resourceId(key));
      if (value !== null)
        z.object({ mode: z.enum(['autoInstall', 'detect']) })
          .strict()
          .parse(value);
    } else if (['category', 'scopeTag', 'esp'].includes(kind)) {
      z.string()
        .regex(/^[a-zA-Z0-9_-]{1,150}$/)
        .parse(resourceId(key));
      z.boolean().parse(value);
      if (kind === 'esp' && value) assertProvisioningContext(bindingContext(binding));
      if (kind === 'esp' && value && binding.updatesOnly)
        fail('Update-only applications cannot be ESP blockers');
    } else fail('Unsupported desired configuration field');
  }
  async previewPortable(tenant, appId, input, actor) {
    const body = z
        .object({
          document: portableDesiredSchema,
          mappings: z.record(z.unknown()).default({}),
          expectedDesiredRevision: z.string().length(64),
          snapshotId: z.string().uuid(),
          reason: z.string().trim().min(3).max(1000),
        })
        .strict()
        .parse(input),
      desired = this.desired(tenant, appId),
      snapshot = this.find('desiredSnapshot', body.snapshotId, tenant.id);
    if (
      snapshot.appId !== appId ||
      snapshot.directoryId !== tenant.directoryId ||
      snapshot.desired.revision !== desired.revision ||
      desired.revision !== body.expectedDesiredRevision ||
      this.now() - Date.parse(snapshot.live.collectedAt) > 900000
    )
      fail('Refresh before importing desired configuration');
    if (
      new Set(body.document.references.map((r) => r.reference)).size !==
      body.document.references.length
    )
      fail('Use each portable reference once');
    const resolve = (reference, kind, field) => {
        const ref = body.document.references.find((r) => r.reference === reference);
        if (
          !ref ||
          ref.kind !== kind ||
          (field && ref.field !== field) ||
          !has(body.mappings, reference)
        )
          fail('Supply an explicit customer mapping for ' + reference);
        return body.mappings[reference];
      },
      choices = [];
    for (const [key, field] of Object.entries(body.document.fields)) {
      if (!key.startsWith('app.') && !key.startsWith('profile:'))
        fail('Resource IDs must use portable references');
      const reference = /** @type {{$reference?: string}} */ (field.value);
      let value = reference?.$reference
        ? resolve(reference.$reference, 'profileValue', key)
        : field.value;
      if (key === 'app.returnCodes' && Array.isArray(value)) value = codeSort(value);
      this.validateValue(tenant, appId, key, value);
      choices.push({ key, value });
    }
    for (const row of body.document.resources) {
      let key,
        value = /** @type {{target?: Record<string, unknown>}} */ (structuredClone(row.value));
      if (row.kind === 'assignment') {
        if (!value) fail('Portable assignment removal needs an explicit customer-owned target');
        for (const [property, kind] of [
          ['groupId', 'group'],
          ['deviceAndAppManagementAssignmentFilterId', 'filter'],
        ])
          if (value.target?.[property])
            value.target[property] = resolve(value.target[property], kind);
        key = assignmentKey(value);
      } else key = row.kind + ':' + resolve(row.reference, row.kind);
      this.validateValue(tenant, appId, key, value);
      choices.push({ key, value });
    }
    if (
      !choices.length ||
      choices.length > 200 ||
      new Set(choices.map((c) => c.key)).size !== choices.length
    )
      fail('Import at most 200 distinct desired fields');
    const live = await this.collect(tenant, appId);
    if (
      live.remoteRevision !== snapshot.live.remoteRevision ||
      this.desired(tenant, appId).revision !== desired.revision
    )
      fail('Live or desired state changed during import review');
    this.available(tenant, appId);
    for (const c of choices) {
      if (resourceKind(c.key) === 'assignment') {
        const target = /** @type {import('zod').output<typeof desiredAssignmentSchema>} */ (c.value)
          .target;
        if (target.groupId) await this.graph.validateGroups(tenant, [target.groupId]);
        await this.worker.assignmentControls?.validate(tenant, [
          {
            filter: target.deviceAndAppManagementAssignmentFilterId
              ? {
                  id: target.deviceAndAppManagementAssignmentFilterId,
                  mode: target.deviceAndAppManagementAssignmentFilterType,
                }
              : null,
          },
        ]);
      } else if (
        c.value &&
        ['category', 'scopeTag', 'esp', 'dependency'].includes(resourceKind(c.key))
      ) {
        const paths = {
          category: '/deviceAppManagement/mobileAppCategories/',
          scopeTag: '/deviceManagement/roleScopeTags/',
          esp: esp + '/',
          dependency: apps + '/',
        };
        await this.graph.request(tenant, beta + paths[resourceKind(c.key)] + resourceId(c.key));
      }
    }
    this.current(tenant);
    if (this.desired(tenant, appId).revision !== desired.revision)
      fail('Desired state changed during mapping validation');
    const value = {
      id: randomUUID(),
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      appId,
      recipeId: desired.source.recipeId,
      actor,
      reason: body.reason,
      snapshotId: snapshot.id,
      desiredRevision: desired.revision,
      expectedRemoteRevision: live.remoteRevision,
      expectedFields: live.fields,
      expectedUnavailable: live.unavailable,
      expectedContentVersion: live.raw.app?.committedContentVersion,
      steps: choices.map((c) => ({
        ...c,
        before: this.actual(c.key, live),
        action: 'set-desired',
        owner: 'customer',
        id: randomUUID(),
        status: 'pending',
      })),
      status: 'planned',
      createdAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(this.now() + 900000).toISOString(),
      portableImport: true,
    };
    return this.store.put('desiredPlan', { ...value, revision: configurationHash(value) });
  }
  activeReferences(tenantId) {
    return this.store
      .all('desiredPlan', tenantId)
      .filter(
        (p) =>
          !terminal.includes(p.status) &&
          !(p.status === 'planned' && Date.parse(p.expiresAt) <= this.now()),
      );
  }
  // A plan keeps its place in line from its review: earlier work goes first until the plan starts
  // writing. Without a place in line (an operator request) the plan protects the deployment. A
  // plan that has not written never holds back the work it waits for.
  assertAvailable(tenantId, appId, recipeId, requester = undefined, keys = undefined) {
    const asking = keys ?? lifecycleRequesterKeys(requester);
    const plan = this.activeReferences(tenantId).find(
      (p) =>
        p.id !== this.execution.getStore() &&
        (p.appId === appId || p.recipeId === recipeId) &&
        blocksLifecycle(requester, { id: p.id, createdAt: p.createdAt }, planWriting(p)) &&
        (planWriting(p) || !waitNamesRequester(this.store, tenantId, 'desiredPlan', p, asking)),
    );
    if (plan)
      throw lifecycleConflict(
        this.store,
        tenantId,
        desiredConfigurationPendingCode,
        pendingDesiredConfigurationMessage,
        { details: { planId: plan.id, status: plan.status, appId: plan.appId } },
      );
  }
  // A version transition meets an active plan by the same order the plan uses against it: the
  // plan goes first while it is earlier in line or has written, unless the transition has written
  // and the plan has not. Without a reviewed transition (a new review) an active plan refuses it.
  assertTransitionAvailable(tenantId, recipeId, appIds, transition = undefined) {
    const plan = this.activeReferences(tenantId).find(
      (p) => p.recipeId === recipeId || appIds.includes(p.appId),
    );
    if (
      !plan ||
      (transition &&
        !planWriting(plan) &&
        (transitionHasStartedWriting(transition) ||
          compareLifecycleOrder(planOrder(plan), transition) > 0 ||
          waitNamesRequester(
            this.store,
            tenantId,
            'desiredPlan',
            plan,
            lifecycleRequesterKeys(transition),
          )))
    )
      return;
    throw lifecycleConflict(
      this.store,
      tenantId,
      desiredConfigurationPendingCode,
      pendingDesiredConfigurationMessage,
      { details: { planId: plan.id, status: plan.status, appId: plan.appId } },
    );
  }
  available(tenant, appId, ownId, plan = undefined) {
    if (this.worker.storage?.locked) fail('Storage maintenance is active');
    const binding = this.binding(tenant, appId);
    if (
      this.activeReferences(tenant.id).some(
        (p) => p.id !== ownId && (p.appId === appId || p.recipeId === binding.recipeId),
      )
    )
      fail('Another desired configuration plan owns this deployment');
    const owns = (p) =>
      !['completed', 'cancelled', 'deleted'].includes(p.status) &&
      (p.appId === appId ||
        p.targetAppId === appId ||
        p.sourceAppId === appId ||
        p.recipeId === binding.recipeId);
    const active = (kind) => this.store.all(kind, tenant.id).filter(owns);
    const transitions = active('versionTransition'),
      operations = active('intuneConfigurationOperation'),
      retention = active('lifecycleJob'),
      rollouts = active('rollout');
    // Without a plan in hand (a review or a change before start), any active lifecycle operation
    // protects the deployment.
    if (!plan && [transitions, operations, retention, rollouts].some((rows) => rows.length))
      fail('Finish or cancel the active deployment lifecycle operation');
    // A plan writes no step while another writer holds this application's lock (an operator's
    // change, a job, a ring or a transition writing): it waits with a clock, and its execution
    // lease still ends the wait.
    const locks = this.worker.deployment?.locks,
      lockKey = tenant.id + ':' + appId,
      holder = locks?.has(lockKey) && locks.holders().find((h) => h.key === lockKey)?.holder;
    if (plan && locks?.has(lockKey) && !(holder?.type === 'plan' && holder.id === plan.id))
      throw Object.assign(
        applicationLockConflict(
          locks,
          lockKey,
          'Waiting for the current operation on this application to finish.',
        ),
        { planWait: true },
      );
    if (plan && !planStartedWriting(plan)) {
      // A started plan that has not written keeps its place in line and never turns partial
      // because of other work: an earlier rollout or transition (or one that has written) makes it
      // wait with a clock, and a later one waits for the plan in its own guard. A configuration
      // operation and a retention plan never yield to a plan, so the plan waits for them.
      const earlier = (order) => compareLifecycleOrder(order, planOrder(plan)) < 0;
      const wait = (message, code, details) => {
        throw Object.assign(Error(message), {
          status: 409,
          code,
          lifecycleLock: true,
          details,
          planWait: true,
        });
      };
      // Work that has not written and waits for this plan never holds it back.
      const keys = lifecycleRequesterKeys(planOrder(plan));
      const yields = (type, row, written) =>
        !written && waitNamesRequester(this.store, tenant.id, type, row, keys);
      const rollout = rollouts.find(
        (r) =>
          earlier(rolloutLifecycleOrder(this.store, r)) &&
          !yields('rollout', r, rolloutHasWritten(r)),
      );
      if (rollout)
        wait(
          'Waiting for the earlier rollout of this application to finish.',
          'DELIVERY_DEFERRED',
          rolloutWaitDetails(rollout),
        );
      const transition = transitions.find(
        (t) =>
          (transitionHasStartedWriting(t) || earlier(t)) &&
          !yields('versionTransition', t, transitionHasStartedWriting(t)),
      );
      if (transition)
        wait(
          'Waiting for the version transition of this application to finish.',
          versionTransitionPendingCode,
          { transitionId: transition.id, status: transition.status },
        );
      if (operations.length)
        wait(
          'Waiting for the pending Intune configuration operation of this application.',
          configurationPendingCode,
          {
            operationId: operations[0].id,
            status: operations[0].status,
            failureClass: operations[0].failureClass,
          },
        );
      if (retention.length)
        wait('Waiting for the retention plan of this application.', 'RETENTION_PLAN_PROTECTED', {
          planId: retention[0].id,
          automatic: retention[0].kind === 'cleanup' && retention[0].automatic === true,
          status: retention[0].status,
        });
    }
    // A plan that has written goes first past rollouts and transitions, which wait for it; a
    // configuration operation or retention plan that runs alongside it stops it for review.
    if (plan && planStartedWriting(plan) && (operations.length || retention.length))
      fail('Finish or cancel the active deployment lifecycle operation');
    const blocking = this.store
      .all('job', tenant.id)
      .find(
        (j) =>
          !isAssignmentSweep(j) &&
          ['queued', 'running'].includes(j.status) &&
          j.payload?.recipeId === binding.recipeId &&
          !waitsForPlan(this.store, tenant.id, j, ownId) &&
          !planGoesFirst(j, plan),
      );
    if (blocking && !plan) fail('Wait for the active profile job');
    if (blocking)
      throw Object.assign(
        deferredLifecycleLock('Waiting for the earlier profile job on this deployment to finish.', {
          blockingJobId: blocking.id,
        }),
        { planWait: true },
      );
  }
  guard(plan) {
    const tenant = this.current(this.find('tenant', plan.tenantId), plan.directoryId),
      latest = this.find('desiredPlan', plan.id, tenant.id);
    this.assertRestores(tenant, latest.recipeId, latest.steps);
    if (!['queued', 'running', 'partial'].includes(latest.status))
      fail('Desired configuration plan is no longer active');
    if (!(Date.parse(latest.executionExpiresAt || latest.expiresAt) > this.now()))
      fail('Execution lease expired; cancel and review current configuration');
    if (this.desired(tenant, plan.appId).revision !== latest.desiredRevision)
      fail('Desired configuration changed; cancel and create a new plan');
    // The write guard comes after the lease: a plan waiting behind a package update still ends
    // with its execution lease.
    this.options.beforeWrite?.(plan);
    this.available(tenant, plan.appId, plan.id, latest);
    return tenant;
  }
  start(tenant, planId, input, actor) {
    const plan = this.find('desiredPlan', planId, tenant.id);
    this.assertRestores(tenant, plan.recipeId, plan.steps);
    this.current(tenant, plan.directoryId);
    const automation =
      this.store.get('automationDriftPlan', plan.id, tenant.id) ||
      String(plan.actor || '').startsWith('automation:') ||
      String(actor).startsWith('automation:');
    const resuming = plan.status === 'partial' && !automation;
    const alreadyResumed =
      ['queued', 'running', 'completed'].includes(plan.status) &&
      plan.resumedBy === actor &&
      !automation;
    if ((!resuming && !alreadyResumed && plan.actor !== actor) || input.revision !== plan.revision)
      fail('Plan belongs to another actor or revision');
    // Earlier work on this deployment goes first: the started plan waits behind it with a clock.
    // A package update the write guard meets is such work too, unless the plan has written (a
    // resumed partial plan stays refused, as its tick would stop it).
    let wait;
    try {
      asPlan(plan, () => this.options.beforeWrite?.(plan));
    } catch (error) {
      if (!isLifecycleConflict(error) || planStartedWriting(plan)) throw error;
      wait = error;
    }
    if (['queued', 'running', 'completed'].includes(plan.status)) return plan;
    if (
      !['planned', 'partial'].includes(plan.status) ||
      !(Date.parse(plan.startedAt ? plan.executionExpiresAt : plan.expiresAt) > this.now())
    )
      fail('Plan expired or cancelled');
    if (this.desired(tenant, plan.appId).revision !== plan.desiredRevision)
      fail('Desired configuration changed');
    try {
      this.available(tenant, plan.appId, plan.id, plan);
    } catch (error) {
      if (!error.planWait) throw error;
      wait ??= error;
    }
    const result = this.store.put('desiredPlan', {
      ...plan,
      status: 'queued',
      startedAt: plan.startedAt || new Date(this.now()).toISOString(),
      executionExpiresAt:
        plan.executionExpiresAt || new Date(this.now() + 2 * 3600000).toISOString(),
      ...(plan.status === 'partial'
        ? { resumedBy: actor, resumedAt: new Date(this.now()).toISOString() }
        : {}),
      error: undefined,
    });
    this.store.audit(actor, tenant.id, 'desired.plan.started', {
      planId,
      reason: plan.reason,
      ...(plan.status === 'partial' ? { resumed: true, reviewedBy: plan.actor } : {}),
      ...(wait ? { waiting: wait.message } : {}),
    });
    return wait ? this.waitBehind(result, wait) : result;
  }
  cancel(tenant, planId, actor) {
    const plan = this.find('desiredPlan', planId, tenant.id);
    this.current(tenant, plan.directoryId);
    if (terminal.includes(plan.status)) return plan;
    const result = this.store.put('desiredPlan', {
      ...plan,
      status: 'cancelled',
      cancelledAt: new Date(this.now()).toISOString(),
      cancelledBy: actor,
    });
    this.store.audit(actor, tenant.id, 'desired.plan.cancelled', {
      planId,
      appliedSteps: plan.steps.filter((s) => s.status === 'completed').length,
    });
    return result;
  }
  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      for (const plan of this.store
        .all('desiredPlan')
        .filter((p) => ['queued', 'running'].includes(p.status))) {
        if (plan.lifecycleWait && Date.parse(plan.waitNotBefore) > this.now()) continue;
        try {
          // The plan holds the locks its own writes take, so its guard never waits for itself.
          await this.execution.run(plan.id, () =>
            withLockHolder({ type: 'plan', id: plan.id }, () =>
              asPlan(plan, () => this.advance(plan)),
            ),
          );
        } catch (error) {
          const current = this.find('desiredPlan', plan.id, plan.tenantId);
          if (terminal.includes(current.status)) continue;
          // A plan that never wrote never turns partial because of other work: it waits with a
          // clock until its execution lease ends.
          if (error.planWait || (isLifecycleConflict(error) && !planStartedWriting(current)))
            this.waitBehind(current, error);
          else
            this.store.put('desiredPlan', { ...current, status: 'partial', error: error.message });
        }
      }
    } finally {
      this.running = false;
    }
  }
  // Earlier work on this deployment goes first: the plan stays queued with the standard back-off
  // and its reason. Its execution lease still ends the wait, after which the plan is partial for
  // review; a plan that never wrote a step holds nothing back while it waits or after it stops.
  waitBehind(plan, error) {
    const at = this.now();
    const wait = lifecycleWait(error, plan.lifecycleWait, at, this.store, plan.tenantId);
    return this.store.put('desiredPlan', {
      ...plan,
      // A step stopped before its write was dispatched wrote nothing: it runs again from pending.
      steps: plan.steps.map((s) =>
        s.status === 'running' && s.dispatchedAt === null
          ? { ...s, status: 'pending', dispatchedAt: undefined }
          : s,
      ),
      status: 'queued',
      error: String(error.message),
      lifecycleWait: wait,
      waitNotBefore: new Date(at + lifecycleRetryDelay(wait.startedAt, at)).toISOString(),
    });
  }
  async advance(original) {
    let plan = this.find('desiredPlan', original.id, original.tenantId),
      tenant = this.guard(plan);
    plan = this.store.put('desiredPlan', {
      ...plan,
      ...(plan.lifecycleWait
        ? { lifecycleWait: undefined, waitNotBefore: undefined, error: undefined }
        : {}),
      status: 'running',
      steps: orderedSteps([...plan.steps]),
      startedAt: plan.startedAt || new Date(this.now()).toISOString(),
      executionExpiresAt:
        plan.executionExpiresAt || new Date(this.now() + 2 * 3600000).toISOString(),
    });
    for (const originalStep of plan.steps) {
      plan = this.find('desiredPlan', plan.id, tenant.id);
      const step = plan.steps.find((s) => s.id === originalStep.id);
      if (step.status === 'completed') continue;
      tenant = this.guard(plan);
      const live = await this.collect(tenant, plan.appId);
      this.guard(plan);
      if (step.action === 'restore-desired' && !step.key.startsWith('profile:'))
        assertBoundContext(this.store, tenant.id, plan.appId, live.raw.app);
      if (
        live.raw.app?.committedContentVersion !== plan.expectedContentVersion ||
        (live.unavailable.app &&
          step.action === 'restore-desired' &&
          !step.key.startsWith('profile:'))
      )
        fail('The reviewed app content changed or is unavailable');
      const expected = { ...plan.expectedFields };
      if (
        step.status === 'running' &&
        step.action === 'restore-desired' &&
        !step.key.startsWith('profile:')
      ) {
        if (!sameField(step.key, this.actual(step.key, live), step.value)) {
          if (live.remoteRevision !== plan.expectedRemoteRevision)
            fail('Live configuration changed while reconciling an uncertain write');
        } else {
          expected[step.key] = step.value;
          if (
            !same(normalizedFields(live.fields), normalizedFields(expected)) ||
            !same(live.unavailable, plan.expectedUnavailable)
          )
            fail('Unrelated configuration changed during reconciliation');
          plan = this.checkpoint(plan, step, live);
          continue;
        }
      } else if (live.remoteRevision !== plan.expectedRemoteRevision)
        fail('Live configuration changed after review; cancel and create a new plan');
      this.guard(plan);
      plan = this.store.put('desiredPlan', {
        ...plan,
        steps: plan.steps.map((s) =>
          s.id === step.id
            ? {
                ...s,
                status: 'running',
                attempts: (s.attempts || 0) + 1,
                // A re-attempt of an uncertain step keeps its first dispatch: it has written.
                dispatchedAt: s.status === 'running' ? s.dispatchedAt : null,
              }
            : s,
        ),
      });
      if (step.action === 'restore-desired' && !step.key.startsWith('profile:'))
        await this.writeRemote(tenant, plan, step, live);
      else {
        this.writeLocal(tenant, plan, step, live);
        continue;
      }
      this.guard(plan);
      const confirmed = await this.collect(tenant, plan.appId);
      this.guard(plan);
      assertBoundContext(this.store, tenant.id, plan.appId, confirmed.raw.app);
      if (
        step.action === 'restore-desired' &&
        !sameField(step.key, this.actual(step.key, confirmed), step.value)
      )
        fail('Intune has not confirmed this field; resume to reconcile the existing write');
      const expectedAfter = { ...plan.expectedFields, [step.key]: step.value };
      if (
        confirmed.raw.app?.committedContentVersion !== plan.expectedContentVersion ||
        !same(normalizedFields(confirmed.fields), normalizedFields(expectedAfter)) ||
        !same(confirmed.unavailable, plan.expectedUnavailable)
      )
        fail(
          'Unrelated live configuration changed during the write; review again before continuing',
        );
      plan = this.checkpoint(plan, step, confirmed);
    }
    this.guard(plan);
    plan = this.store.put('desiredPlan', {
      ...this.find('desiredPlan', plan.id, tenant.id),
      status: 'completed',
      completedAt: new Date(this.now()).toISOString(),
      error: undefined,
    });
    this.store.audit(plan.actor, tenant.id, 'desired.plan.completed', {
      planId: plan.id,
      reason: plan.reason,
    });
    return plan;
  }
  checkpoint(plan, step, live) {
    this.guard(plan);
    return this.store.put('desiredPlan', {
      ...this.find('desiredPlan', plan.id, plan.tenantId),
      expectedRemoteRevision: live.remoteRevision,
      expectedFields: live.fields,
      expectedUnavailable: live.unavailable,
      steps: this.find('desiredPlan', plan.id, plan.tenantId).steps.map((s) =>
        s.id === step.id
          ? { ...s, status: 'completed', completedAt: new Date(this.now()).toISOString() }
          : s,
      ),
    });
  }
  writeLocal(tenant, plan, step, live) {
    this.guard(plan);
    this.store.transaction(() => {
      this.guard(plan);
      const old = this.overrideRecord(tenant, plan.appId) || {
          id: tenant.id + ':' + plan.appId,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          appId: plan.appId,
          revision: 0,
          fields: {},
        },
        previous = old.fields[step.key];
      if (step.action === 'restore-desired' && step.key.startsWith('profile:')) {
        const field = resourceId(step.key);
        if (!profileFields.includes(field))
          fail('Unsupported profile field: installation context is not restorable');
        const recipe = this.find('recipe', plan.recipeId, tenant.id);
        const updated = { ...recipe, [field]: step.value };
        assertRecipeWriteAllowed(this.store, tenant, updated, recipe);
        // A release that an earlier selection of the profile discovered says nothing about this one.
        const release = this.store.get('release', tenant.id + ':' + recipe.id, tenant.id);
        assertRecipePreflight(
          updated,
          !release?.discoveryKey || release.discoveryKey === discoveryKey(updated)
            ? release
            : undefined,
        );
        this.store.put('recipe', updated);
      } else {
        const field = {
          value: ['adopt-live', 'set-desired'].includes(step.action)
            ? step.value
            : (previous?.value ?? this.desired(tenant, plan.appId).fields[step.key]?.value ?? null),
          owner: 'customer',
          managed: step.action !== 'leave-unmanaged',
          source: 'reviewed customer choice',
          snapshotId: plan.snapshotId,
          reason: plan.reason,
          actor: plan.actor,
        };
        this.store.put('desiredConfiguration', {
          ...old,
          revision: old.revision + 1,
          fields: { ...old.fields, [step.key]: field },
        });
        if (step.action === 'adopt-live' && step.key.startsWith('profile:')) {
          const enrollment = this.store
            .all('enrollment', tenant.id)
            .find((e) => e.recipeId === plan.recipeId && e.desiredRecipe && e.fieldOwnership);
          if (enrollment) {
            const key = resourceId(step.key),
              base = enrollment.desiredRecipe[key],
              overrides = [
                ...(enrollment.overrides || []).filter(
                  (o) => o.path !== key && !o.path.startsWith(key + '.'),
                ),
                ...(!same(base, step.value)
                  ? [{ path: key, before: base ?? null, after: step.value }]
                  : []),
              ];
            const effective = structuredClone(enrollment.desiredRecipe);
            for (const change of overrides) {
              const parts = change.path.split('.');
              if (parts.some((p) => ['__proto__', 'constructor', 'prototype'].includes(p)))
                fail('Invalid override path');
              let cursor = effective;
              for (const part of parts.slice(0, -1)) cursor = cursor[part] ??= {};
              cursor[parts.at(-1)] = change.after;
            }
            const currentRecipe = localRecipe(this.find('recipe', plan.recipeId, tenant.id));
            this.store.put('enrollment', {
              ...enrollment,
              overrides,
              desiredConfigurationHash: configurationHash({
                recipe: localRecipe(effective),
                settings: effectiveSettings(tenant, effective),
              }),
              appliedConfigurationHash: configurationHash({
                recipe: currentRecipe,
                settings: effectiveSettings(tenant, currentRecipe),
              }),
              fieldOwnership: {
                ...enrollment.fieldOwnership,
                [key]: {
                  owner: 'customer',
                  sourceRevision: enrollment.desiredLibraryRevision,
                  lastAppliedValue: step.value,
                },
              },
            });
          }
        }
      }
      const revision = this.desired(tenant, plan.appId).revision,
        fields = { ...live.fields };
      if (step.action === 'restore-desired' && step.key.startsWith('profile:'))
        fields[step.key] = step.value;
      const app = live.raw.app,
        remoteRevision = configurationHash({
          app: app
            ? {
                id: app.id,
                content: app.committedContentVersion,
                type: app['@odata.type'],
                publishingState: app.publishingState,
              }
            : null,
          fields,
          unavailable: live.unavailable,
        }),
        current = this.find('desiredPlan', plan.id, tenant.id);
      this.store.put('desiredPlan', {
        ...current,
        desiredRevision: revision,
        expectedFields: fields,
        expectedRemoteRevision: remoteRevision,
        expectedUnavailable: live.unavailable,
        steps: current.steps.map((s) =>
          s.id === step.id
            ? { ...s, status: 'completed', completedAt: new Date(this.now()).toISOString() }
            : s,
        ),
      });
      this.store.audit(plan.actor, tenant.id, 'desired.field.chosen', {
        planId: plan.id,
        key: step.key,
        action: step.action,
        reason: plan.reason,
      });
    });
  }
  async writeRemote(tenant, plan, step, live) {
    const key = step.key,
      kind = resourceKind(key),
      appPath = beta + apps + '/' + plan.appId,
      guard = async () => {
        this.guard(plan);
        assertBoundContext(
          this.store,
          tenant.id,
          plan.appId,
          await this.graph.request(tenant, appPath),
        );
        if (kind === 'esp' && step.value)
          assertProvisioningContext(liveContext(await this.graph.request(tenant, appPath)));
        this.guard(plan);
      },
      // The step has written from the moment its Graph write is dispatched.
      onDispatch = () => {
        const latest = this.find('desiredPlan', plan.id, plan.tenantId);
        this.store.put('desiredPlan', {
          ...latest,
          steps: latest.steps.map((s) =>
            s.id === step.id && !s.dispatchedAt
              ? { ...s, dispatchedAt: new Date(this.now()).toISOString() }
              : s,
          ),
        });
      },
      etag = (row) => ({
        beforeWrite: guard,
        onDispatch,
        headers: row?.['@odata.etag'] ? { 'If-Match': row['@odata.etag'] } : {},
      });
    this.validateValue(tenant, plan.appId, key, step.value);
    if (key.startsWith('app.')) {
      const patch =
        key === 'app.restartBehavior'
          ? {
              installExperience: {
                ...live.raw.app.installExperience,
                deviceRestartBehavior: step.value,
              },
            }
          : key === 'app.returnCodes'
            ? { returnCodes: step.value }
            : { allowAvailableUninstall: step.value };
      await this.graph.request(
        tenant,
        appPath,
        'PATCH',
        { '@odata.type': live.raw.app['@odata.type'] || win32Type, ...patch },
        etag(live.raw.app),
      );
    } else if (kind === 'assignment') {
      const existing = live.raw.assignments.find((r) => assignmentKey(r) === key);
      if (step.value === null) {
        if (existing)
          await this.graph.request(
            tenant,
            appPath + '/assignments/' + encodeURIComponent(existing.id),
            'DELETE',
            undefined,
            etag(existing),
          );
        return;
      }
      const target = step.value.target;
      if (target.groupId) await this.graph.validateGroups(tenant, [target.groupId]);
      await this.worker.assignmentControls?.validate(tenant, [
        {
          filter: target.deviceAndAppManagementAssignmentFilterId
            ? {
                id: target.deviceAndAppManagementAssignmentFilterId,
                mode: target.deviceAndAppManagementAssignmentFilterType,
              }
            : null,
        },
      ]);
      await guard();
      const body = {
        '@odata.type': '#microsoft.graph.mobileAppAssignment',
        ...step.value,
        settings: {
          '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
          ...existing?.settings,
          ...step.value.settings,
        },
      };
      if (existing)
        await this.graph.request(
          tenant,
          appPath + '/assignments/' + encodeURIComponent(existing.id),
          'PATCH',
          body,
          etag(existing),
        );
      else
        await this.graph.ensureAssignment(tenant, plan.appId, body, guard, undefined, onDispatch);
    } else if (kind === 'dependency') {
      const current = await this.worker.deployment.dependencies(tenant, plan.appId),
        dependencies = [
          ...current.dependencies.filter((d) => d.appId !== resourceId(key)),
          ...(step.value ? [{ appId: resourceId(key), mode: step.value.mode }] : []),
        ];
      await guard();
      await this.worker.deployment.setDependencies(
        tenant,
        plan.appId,
        { revision: current.revision, dependencies },
        plan.actor,
        { beforeWrite: guard, onDispatch },
      );
    } else if (kind === 'category') {
      const id = resourceId(key);
      if (step.value) {
        await this.graph.request(tenant, beta + '/deviceAppManagement/mobileAppCategories/' + id);
        await guard();
        await this.graph.request(
          tenant,
          appPath + '/categories/$ref',
          'POST',
          { '@odata.id': beta + '/deviceAppManagement/mobileAppCategories/' + id },
          { beforeWrite: guard, onDispatch },
        );
      } else
        await this.graph.request(
          tenant,
          appPath + '/categories/' + id + '/$ref',
          'DELETE',
          undefined,
          { beforeWrite: guard, onDispatch },
        );
    } else if (kind === 'scopeTag') {
      const id = resourceId(key);
      if (step.value && !live.raw.scopeTags.some((r) => r.id === id))
        fail('Scope tag no longer exists');
      const ids = [
        ...new Set([
          ...(live.raw.app.roleScopeTagIds || []).filter((v) => v !== id),
          ...(step.value ? [id] : []),
        ]),
      ];
      await this.graph.request(
        tenant,
        appPath,
        'PATCH',
        { '@odata.type': live.raw.app['@odata.type'] || win32Type, roleScopeTagIds: ids },
        etag(live.raw.app),
      );
    } else if (kind === 'esp') {
      const id = resourceId(key),
        row = await this.graph.request(tenant, beta + esp + '/' + id),
        before = live.raw.esp.find((p) => p.id === id);
      if (
        !same(row.selectedMobileAppIds, before?.selectedMobileAppIds) ||
        row.version !== before?.version
      )
        fail('ESP changed during validation');
      assertEspMembership(row, plan.appId, step.value);
      const ids = [
        ...row.selectedMobileAppIds.filter((v) => v !== plan.appId),
        ...(step.value ? [plan.appId] : []),
      ];
      if (ids.length > 100) fail('ESP profile is full');
      await this.graph.request(
        tenant,
        beta + esp + '/' + id,
        'PATCH',
        { '@odata.type': espType, selectedMobileAppIds: ids },
        {
          ...etag(row),
          beforeWrite: async () => {
            await guard();
            const latest = await this.graph.request(tenant, beta + esp + '/' + id);
            assertEspMembership(latest, plan.appId, step.value);
            if (
              !same(latest.selectedMobileAppIds, row.selectedMobileAppIds) ||
              latest.version !== row.version
            )
              fail('ESP changed during validation');
            this.guard(plan);
          },
        },
      );
    }
  }
}

export function registerDesiredConfiguration(scoped, { desiredConfiguration: service }) {
  scoped.get('/deployments/:appId/desired', (q, s) =>
    s.json(service.view(q.tenant, z.string().uuid().parse(q.params.appId))),
  );
  scoped.get('/deployments/:appId/desired/inspect', async (q, s) =>
    s.json(await service.inspect(q.tenant, z.string().uuid().parse(q.params.appId), q.user.id)),
  );
  scoped.post('/deployments/:appId/desired/preview', async (q, s) =>
    s.json(
      await service.preview(q.tenant, z.string().uuid().parse(q.params.appId), q.body, q.user.id),
    ),
  );
  scoped.post('/desired-plans/:id/start', (q, s) =>
    s.json(service.start(q.tenant, q.params.id, q.body, q.user.id)),
  );
  scoped.post('/desired-plans/:id/cancel', (q, s) =>
    s.json(service.cancel(q.tenant, q.params.id, q.user.id)),
  );
}
