import { assertBoundContext } from './installation-context.js';
import { scriptTemplateFieldIssues, scriptTemplateTextMessage } from './script-template-text.js';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { matchUpdaterPolicy } from '../public/recipe-validation.js';
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const uuid = z.string().uuid();
export const filterSchema = z.object({ id: uuid, mode: z.enum(['include', 'exclude']) }).strict();
// Intune accepts a restart grace period of up to two weeks; the snooze cannot outlast it.
export const restartGraceSchema = z
  .object({
    gracePeriodMinutes: z.number().int().min(1).max(20160).default(1440),
    countdownMinutes: z.number().int().min(1).max(240).default(15),
    snoozeMinutes: z.number().int().min(1).max(20160).nullable().default(240),
  })
  .strict()
  .superRefine((v, c) => {
    if (v.countdownMinutes > v.gracePeriodMinutes)
      c.addIssue({
        code: 'custom',
        message: 'The restart countdown cannot start before the grace period begins',
      });
    if (v.snoozeMinutes !== null && v.snoozeMinutes > v.gracePeriodMinutes)
      c.addIssue({
        code: 'custom',
        message: 'The restart snooze cannot be longer than the grace period',
      });
  });
export const assignmentControlShape = {
  filter: filterSchema.nullable().optional(),
  notifications: z.enum(['showAll', 'showReboot', 'hideAll']).optional(),
  deliveryOptimizationPriority: z.enum(['notConfigured', 'foreground']).optional(),
  availabilityDays: z.number().int().min(0).max(90).optional(),
  useLocalTime: z.boolean().optional(),
  restartGrace: restartGraceSchema.nullable().optional(),
};
export const restartSettings = (grace) => ({
  '@odata.type': '#microsoft.graph.win32LobAppRestartSettings',
  gracePeriodInMinutes: grace.gracePeriodMinutes,
  countdownDisplayBeforeRestartInMinutes: grace.countdownMinutes,
  ...(grace.snoozeMinutes !== null
    ? { restartNotificationSnoozeDurationInMinutes: grace.snoozeMinutes }
    : {}),
});
/**
 * @type {{ returnCode: number, type: "success" | "failed" | "softReboot" | "hardReboot" | "retry" }[]}
 */
export const defaultReturnCodes = [
  { returnCode: 0, type: 'success' },
  { returnCode: 1707, type: 'success' },
  { returnCode: 3010, type: 'softReboot' },
  { returnCode: 1641, type: 'hardReboot' },
  { returnCode: 1618, type: 'retry' },
];
// maxRunTimeMinutes is optional so policies saved before it existed keep their build keys; absent means Intune's current value.
export const installerPolicySchema = z
  .object({
    restartBehavior: z
      .enum(['basedOnReturnCode', 'allow', 'suppress', 'force'])
      .default('basedOnReturnCode'),
    allowAvailableUninstall: z.boolean().default(false),
    returnCodes: z
      .array(
        z
          .object({
            returnCode: z.number().int().min(-2147483648).max(2147483647),
            type: z.enum(['success', 'failed', 'softReboot', 'hardReboot', 'retry']),
          })
          .strict(),
      )
      .min(1)
      .max(100)
      .default(defaultReturnCodes),
    maxRunTimeMinutes: z.number().int().min(1).max(1440).optional(),
  })
  .strict()
  .superRefine((v, c) => {
    if (new Set(v.returnCodes.map((r) => r.returnCode)).size !== v.returnCodes.length)
      c.addIssue({ code: 'custom', message: 'Return codes must be unique' });
    if (!v.returnCodes.some((r) => r.returnCode === 0 && r.type === 'success'))
      c.addIssue({ code: 'custom', message: 'Exit code 0 must remain success' });
    if (!v.returnCodes.some((r) => r.returnCode === 1618 && r.type === 'retry'))
      c.addIssue({
        code: 'custom',
        message: 'Exit code 1618 must remain retry for installer concurrency and deferrals',
      });
  });
export function applyAssignmentControls(target, settings, policy, exclude = false) {
  if (policy.notifications !== undefined) settings.notifications = policy.notifications;
  if (policy.deliveryOptimizationPriority !== undefined)
    settings.deliveryOptimizationPriority = policy.deliveryOptimizationPriority;
  if (!exclude && policy.filter) {
    target.deviceAndAppManagementAssignmentFilterId = policy.filter.id;
    target.deviceAndAppManagementAssignmentFilterType = policy.filter.mode;
  }
  if (!exclude && policy.restartGrace)
    settings.restartSettings = restartSettings(policy.restartGrace);
  return { target, settings };
}
// Vendor updater settings are data: a policy registry value under HKLM\SOFTWARE\...\Policies, or an
// argument for the vendor's installer. Maintained entries live in catalog/updater-policies.json and cite
// the vendor's documentation; a profile can carry its own for an application the catalogue does not cover.
const policyKey = z
  .string()
  .max(260)
  .regex(
    /^HKLM\\SOFTWARE\\(?:WOW6432Node\\)?Policies\\[^\r\n"'`$]+[^\\\r\n"'`$]$/i,
    'Use a policy key under HKLM\\SOFTWARE\\Policies or HKLM\\SOFTWARE\\WOW6432Node\\Policies',
  );
// Stored profiles keep parsing on read; catalogue policies and recipe saves refuse marker text.
export const storedUpdaterActionSchema = z
  .discriminatedUnion('type', [
    z
      .object({
        type: z.literal('registry'),
        key: policyKey,
        name: z
          .string()
          .min(1)
          .max(255)
          .regex(/^[^\\\r\n"'`$]+$/, 'Use a plain value name'),
        kind: z.enum(['DWord', 'String']),
        value: z.union([
          z.number().int().min(0).max(4294967295),
          z
            .string()
            .max(1024)
            .regex(/^[^\r\n'`$]*$/, 'Use a single-line value'),
        ]),
      })
      .strict(),
    z
      .object({
        type: z.literal('installArgument'),
        value: z
          .string()
          .min(1)
          .max(500)
          .regex(/^[^\r\n'`$]+$/, 'Use a single-line argument'),
        installerTypes: z
          .array(z.enum(['msi', 'exe']))
          .min(1)
          .max(2)
          .optional(),
        property: z
          .string()
          .regex(/^[A-Za-z_][A-Za-z0-9_.]{0,71}$/)
          .optional(),
      })
      .strict(),
  ])
  .superRefine((a, c) => {
    if (a.type === 'registry' && (a.kind === 'DWord') !== (typeof a.value === 'number'))
      c.addIssue({ code: 'custom', message: 'A DWord needs a number and a String needs text' });
  });
export const updaterActionSchema = storedUpdaterActionSchema.superRefine((a, c) => {
  if (a.type === 'installArgument')
    for (const [path] of scriptTemplateFieldIssues('updaterActions', [a]))
      c.addIssue({ code: 'custom', path: path.slice(1), message: scriptTemplateTextMessage });
});
const policySchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{1,60}$/),
    name: z.string().min(1).max(100),
    match: z
      .object({
        evergreen: z.array(z.string()).default([]),
        winget: z.array(z.string()).default([]),
        wingetPrefixes: z.array(z.string().min(3)).default([]),
      })
      .strict(),
    minimumVersion: z
      .string()
      .regex(/^\d+(\.\d+){1,3}$/)
      .optional(),
    scope: z.string().min(1).max(600),
    reference: z.string().url().startsWith('https://'),
    disable: z.array(updaterActionSchema).min(1).max(20),
    enable: z.array(updaterActionSchema).max(20),
  })
  .strict();
export const updaterPolicies = z
  .array(policySchema)
  .parse(
    JSON.parse(readFileSync(new URL('../catalog/updater-policies.json', import.meta.url), 'utf8')),
  );
export function updaterSupport(recipe) {
  // A profile's own settings take the place of any maintained policy, as they do in the build.
  if (recipe.updaterActions?.length)
    return { supported: true, source: 'profile', name: 'custom', modes: ['disable'] };
  const policy = matchUpdaterPolicy(recipe, updaterPolicies);
  if (policy)
    return {
      supported: true,
      source: 'catalogue',
      id: policy.id,
      name: policy.name,
      scope: policy.scope,
      reference: policy.reference,
      minimumVersion: policy.minimumVersion || null,
      modes: ['disable', ...(policy.enable.length ? ['enable'] : [])],
    };
  return {
    supported: false,
    reason:
      'No maintained updater policy matches this application source. Choose one from the catalogue, or enter the updater settings for this profile.',
  };
}
const beta = 'https://graph.microsoft.com/beta',
  base = beta + '/deviceAppManagement/mobileApps';
const normalizeCodes = (rows) =>
  rows
    .map((r) => ({ returnCode: r.returnCode, type: r.type }))
    .sort((a, b) => a.returnCode - b.returnCode);
const properties = (app) => ({
  restartBehavior: app.installExperience?.deviceRestartBehavior || 'basedOnReturnCode',
  allowAvailableUninstall: !!app.allowAvailableUninstall,
  returnCodes: normalizeCodes(app.returnCodes || defaultReturnCodes),
  maxRunTimeMinutes: app.installExperience?.maxRunTimeInMinutes ?? 60,
});
// A policy without a run time keeps the value the Intune app already has.
const desiredProperties = (policy, app) => ({
  restartBehavior: policy.restartBehavior,
  allowAvailableUninstall: policy.allowAvailableUninstall,
  returnCodes: normalizeCodes(policy.returnCodes),
  maxRunTimeMinutes: policy.maxRunTimeMinutes ?? properties(app).maxRunTimeMinutes,
});
const experience = (app, policy) => ({
  ...app.installExperience,
  deviceRestartBehavior: policy.restartBehavior,
  ...(policy.maxRunTimeMinutes ? { maxRunTimeInMinutes: policy.maxRunTimeMinutes } : {}),
});
const revision = (app) =>
  createHash('sha256')
    .update(
      JSON.stringify({
        properties: properties(app),
        experience: app.installExperience,
        modified: app.lastModifiedDateTime,
      }),
    )
    .digest('hex');
export class AssignmentControls {
  constructor(store, graph, deployment, inventory) {
    this.store = store;
    this.graph = graph;
    this.deployment = deployment;
    this.inventory = inventory;
  }
  directory(tenant) {
    const current = this.store.get('tenant', tenant.id);
    if (current && (current.directoryId || '') !== (tenant.directoryId || ''))
      fail('Customer directory changed. Reload before editing.');
  }
  async filters(tenant) {
    const rows = await this.graph.list(tenant, beta + '/deviceManagement/assignmentFilters');
    this.directory(tenant);
    return {
      directoryId: tenant.directoryId,
      filters: rows.map((r) => ({
        id: r.id,
        name: r.displayName,
        platform: r.platform,
        managementType: r.assignmentFilterManagementType || 'devices',
        supported:
          r.platform === 'windows10AndLater' &&
          (!r.assignmentFilterManagementType || r.assignmentFilterManagementType === 'devices'),
      })),
    };
  }
  async validate(tenant, policies) {
    for (const id of new Set(policies.map((p) => p?.filter?.id).filter(Boolean))) {
      uuid.parse(id);
      const r = await this.graph.request(
        tenant,
        beta + '/deviceManagement/assignmentFilters/' + id,
      );
      if (
        r.id !== id ||
        r.platform !== 'windows10AndLater' ||
        (r.assignmentFilterManagementType && r.assignmentFilterManagementType !== 'devices')
      )
        fail('Select an existing Windows managed-device filter in this customer.');
    }
    this.directory(tenant);
  }
  async detail(tenant, appId) {
    const app = await this.deployment.app(tenant, appId);
    this.directory(tenant);
    return {
      appId,
      policy: properties(app),
      revision: revision(app),
      updatesOnly: !!this.inventory.binding(tenant, appId)?.updatesOnly,
    };
  }
  async save(tenant, appId, input, actor) {
    const data = z
      .object({ revision: z.string().regex(/^[a-f0-9]{64}$/), policy: installerPolicySchema })
      .strict()
      .parse(input);
    return this.inventory.exclusive(tenant, appId, async () => {
      const app = await this.deployment.app(tenant, appId);
      if (revision(app) !== data.revision)
        fail('Installer settings changed in Intune. Reload before saving.');
      if (data.policy.allowAvailableUninstall && this.inventory.binding(tenant, appId)?.updatesOnly)
        fail('Company Portal uninstall is available only for installation apps.');
      assertBoundContext(this.store, tenant.id, appId, app);
      const patch = {
          '@odata.type': app['@odata.type'] || '#microsoft.graph.win32LobApp',
          installExperience: experience(app, data.policy),
          returnCodes: data.policy.returnCodes,
          allowAvailableUninstall: data.policy.allowAvailableUninstall,
        },
        want = desiredProperties(data.policy, app);
      this.directory(tenant);
      this.inventory.assertEditable(tenant, appId);
      await this.graph.request(tenant, base + '/' + appId, 'PATCH', patch, {
        beforeWrite: async () => {
          this.directory(tenant);
          this.inventory.assertEditable(tenant, appId);
          const live = await this.deployment.app(tenant, appId);
          assertBoundContext(this.store, tenant.id, appId, live);
          this.directory(tenant);
          this.inventory.assertEditable(tenant, appId);
          patch.installExperience = experience(live, data.policy);
        },
        headers: app['@odata.etag'] ? { 'If-Match': app['@odata.etag'] } : {},
      });
      assertBoundContext(this.store, tenant.id, appId, await this.deployment.app(tenant, appId));
      const result = await this.detail(tenant, appId);
      if (JSON.stringify(result.policy) !== JSON.stringify(want))
        fail('Intune has not confirmed installer settings. Reload before retrying.');
      this.store.audit(actor, tenant.id, 'installer.settings.saved', {
        appId,
        policy: data.policy,
      });
      return result;
    });
  }
  async applyPublication(tenant, publication, build, { beforeWrite = () => {} } = {}) {
    if (!build.recipe.installerPolicy) return;
    const desired = installerPolicySchema.parse(build.recipe.installerPolicy);
    if (publication.updatesOnly) desired.allowAvailableUninstall = false;
    const key = tenant.id + ':' + publication.appId;
    if (this.deployment.locks.has(key))
      throw applicationLockConflict(
        this.deployment.locks,
        key,
        'Publication configuration is busy.',
      );
    this.deployment.locks.add(key);
    try {
      const app = await this.deployment.app(tenant, publication.appId);
      this.directory(tenant);
      assertBoundContext(this.store, tenant.id, publication.appId, app, publication);
      const want = desiredProperties(desired, app);
      if (JSON.stringify(properties(app)) === JSON.stringify(want)) return;
      this.directory(tenant);
      (this.configurationGuard || this.deployment.assertLifecycleAvailable)?.(
        tenant.id,
        publication.appId,
        publication.recipeId,
      );
      const patch = {
        '@odata.type': app['@odata.type'] || '#microsoft.graph.win32LobApp',
        installExperience: experience(app, desired),
        returnCodes: desired.returnCodes,
        allowAvailableUninstall: desired.allowAvailableUninstall,
      };
      const guard = async () => {
        await beforeWrite();
        this.directory(tenant);
        (this.configurationGuard || this.deployment.assertLifecycleAvailable)?.(
          tenant.id,
          publication.appId,
          publication.recipeId,
        );
        const live = await this.deployment.app(tenant, publication.appId);
        assertBoundContext(this.store, tenant.id, publication.appId, live, publication);
        await beforeWrite();
        this.directory(tenant);
        patch.installExperience = experience(live, desired);
      };
      // Without a Graph ETag a race remains after the fresh read; confirm the context after PATCH.
      await guard();
      await this.graph.request(tenant, base + '/' + publication.appId, 'PATCH', patch, {
        beforeWrite: guard,
        headers: app['@odata.etag'] ? { 'If-Match': app['@odata.etag'] } : undefined,
      });
      const confirmed = await this.deployment.app(tenant, publication.appId);
      this.directory(tenant);
      assertBoundContext(this.store, tenant.id, publication.appId, confirmed, publication);
      if (JSON.stringify(properties(confirmed)) !== JSON.stringify(want))
        fail('Publication installer settings are not yet confirmed');
      this.store.audit('worker', tenant.id, 'publication.installer.settings', {
        publicationId: publication.id,
      });
    } finally {
      this.deployment.locks.delete(key);
    }
  }
}
export function registerAssignmentControls(scoped, { assignmentControls: c }) {
  scoped.get('/assignment-filters', async (q, s) => s.json(await c.filters(q.tenant)));
  scoped.get('/deployments/:appId/installer-settings', async (q, s) =>
    s.json(await c.detail(q.tenant, uuid.parse(q.params.appId))),
  );
  scoped.put('/deployments/:appId/installer-settings', async (q, s) =>
    s.json(await c.save(q.tenant, uuid.parse(q.params.appId), q.body, q.user.id)),
  );
}
import { applicationLockConflict } from './lifecycle-conflicts.js';
