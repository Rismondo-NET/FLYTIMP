import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ringSchema, ringsSchema } from './domain.js';
import { configurationHash } from './msp-management.js';
import { connectionFingerprint } from './connection-identity.js';
import {
  deviceActionPermissions,
  graphPermissions,
  registrationPermissionGuide,
} from './permissions.js';
import { notificationDefaultsSchema } from './notifications.js';
import {
  effectiveUpdateHealthSettings,
  saveUpdateHealthSettings,
  updateHealthFieldsSchema,
} from './update-health-settings.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const uuid = z.string().uuid();
const bindingKey = z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/);
const ringTemplateSchema = ringSchema
  .innerType()
  .omit({ groupIds: true, excludeGroupIds: true, filter: true })
  .extend({
    groupKeys: z.array(bindingKey).max(100).default([]),
    excludeGroupKeys: z.array(bindingKey).max(100).default([]),
    filter: z
      .object({ key: bindingKey, mode: z.enum(['include', 'exclude']) })
      .strict()
      .optional(),
  })
  .strict();
const blueprintSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    appSetId: z.string().min(1).max(200),
    rings: z.array(ringTemplateSchema).min(1).max(10).optional(),
    notificationDefaults: notificationDefaultsSchema.optional(),
    policyDefaults: updateHealthFieldsSchema.optional(),
    expectedRevision: z.number().int().positive().optional(),
  })
  .strict();
const previewSchema = z
  .object({
    blueprintId: uuid,
    groups: z.record(bindingKey, z.array(uuid).min(1).max(100)).default({}),
    filters: z.record(bindingKey, uuid).default({}),
  })
  .strict();
const commitSchema = z
  .object({
    planId: uuid,
    revision: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const actionNames = /** @type {const} */ (['syncDevice', 'createDeviceLogCollectionRequest']);
const scriptSchema = z
  .object({
    displayName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[\p{L}\p{M}\p{N} -~]+$/u),
    includeEmail: z.boolean().default(false),
    deviceActions: z.array(z.enum(actionNames)).max(actionNames.length).default([]),
  })
  .strict();

function registrationScript(input) {
  const body = scriptSchema.parse(input);
  const guide = registrationPermissionGuide();
  const selected = new Set([
    ...guide.delivery.map((p) => p.permission),
    ...(body.includeEmail ? guide.email.map((p) => p.permission) : []),
    ...body.deviceActions.map((action) => deviceActionPermissions[action]),
  ]);
  const permissions = [...selected].filter(
    (permission) =>
      !graphPermissions
        .find((p) => p.permission === permission)
        ?.satisfiedBy.some((other) => selected.has(other)),
  );
  const literal = (value) => "'" + value.replaceAll("'", "''") + "'";
  return {
    permissions,
    script: [
      'param([Parameter(Mandatory)][guid] $TenantId)',
      "$ErrorActionPreference = 'Stop'",
      "Connect-MgGraph -TenantId $TenantId -Scopes 'Application.ReadWrite.All' -ContextScope Process -NoWelcome",
      '$graph = Get-MgServicePrincipal -Filter "appId eq \'00000003-0000-0000-c000-000000000000\'" -Property AppId,AppRoles',
      '$permissionNames = @(',
      ...permissions.map((permission) => '    ' + literal(permission)),
      ')',
      '$resourceAccess = foreach ($permission in $permissionNames) {',
      "    $role = @($graph.AppRoles | Where-Object { $_.IsEnabled -and $_.Value -eq $permission -and $_.AllowedMemberTypes -contains 'Application' })",
      '    if ($role.Count -ne 1) { throw "Microsoft Graph application role unavailable: $permission" }',
      "    @{ Id = $role[0].Id; Type = 'Role' }",
      '}',
      '$app = New-MgApplication -DisplayName ' +
        literal(body.displayName) +
        " -SignInAudience 'AzureADMyOrg' -RequiredResourceAccess @(@{ ResourceAppId = $graph.AppId; ResourceAccess = @($resourceAccess) })",
      '$null = New-MgServicePrincipal -AppId $app.AppId',
      '[pscustomobject]@{ TenantId = (Get-MgContext).TenantId; ClientId = $app.AppId }',
      '# Review and grant admin consent in Entra, then configure a certificate or secret separately.',
      '',
    ].join('\n'),
  };
}

function materializeRings(rings, bindings, placeholder = false) {
  if (!rings) return { rings: null, missing: [] };
  const missing = new Set(),
    synthetic = new Map();
  const get = (kind, key) => {
    if (placeholder) {
      if (!synthetic.has(key)) synthetic.set(key, randomUUID());
      return kind === 'groups' ? [synthetic.get(key)] : synthetic.get(key);
    }
    if (!Object.hasOwn(bindings[kind], key)) missing.add(kind + '.' + key);
    return Object.hasOwn(bindings[kind], key) ? bindings[kind][key] : undefined;
  };
  const values = rings.map(({ groupKeys, excludeGroupKeys, filter, ...ring }) => ({
    ...ring,
    groupIds: groupKeys.flatMap((key) => get('groups', key) || []),
    excludeGroupIds: excludeGroupKeys.flatMap((key) => get('groups', key) || []),
    ...(filter ? { filter: { id: get('filters', filter.key), mode: filter.mode } } : {}),
  }));
  return { rings: missing.size ? null : ringsSchema.parse(values), missing: [...missing] };
}

// Existing settings writers own their validation and audit. Join the caller's SQLite transaction.
function inTransaction(store) {
  return new Proxy(store, {
    get(target, property) {
      if (property === 'transaction') return (write) => write();
      const value = target[property];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export class OnboardingBlueprints {
  constructor(store, worker, notifications) {
    this.store = store;
    this.worker = worker;
    this.notifications = notifications;
  }
  find(kind, id, tenantId) {
    const row = this.store.get(kind, id, tenantId);
    if (!row) fail(kind + ' not found', 404);
    return row;
  }
  assertAdmin(actor) {
    const user = this.store.get('user', actor);
    if (!user || user.disabled || user.portalOnly || user.role !== 'admin')
      fail('Administrator access is required for onboarding', 403);
  }
  save(input, actor, id = undefined) {
    const { expectedRevision, ...blueprint } = blueprintSchema.parse(input);
    const current = id ? this.find('onboardingBlueprint', id) : null;
    if (expectedRevision !== current?.revision)
      fail('Blueprint changed. Reload and review it again.');
    this.find('appSet', blueprint.appSetId);
    materializeRings(blueprint.rings, null, true);
    if (blueprint.policyDefaults?.remediation?.groupIds.length)
      fail('Customer group IDs cannot be saved in a shared remediation default.', 400);
    const notifications = blueprint.notificationDefaults;
    if (notifications) {
      try {
        new Intl.DateTimeFormat('en', { timeZone: notifications.timezone });
      } catch {
        fail('Choose a valid notification time zone.', 400);
      }
      if (
        notifications.quietHours.enabled &&
        notifications.quietHours.start === notifications.quietHours.end
      )
        fail('Quiet hours must have different start and end times.', 400);
    }
    return this.store.transaction(() => {
      const saved = this.store.put('onboardingBlueprint', {
        ...blueprint,
        id: id || randomUUID(),
        revision: (current?.revision || 0) + 1,
      });
      this.store.audit(actor, '', 'onboarding.blueprint.saved', {
        id: saved.id,
        revision: saved.revision,
      });
      return saved;
    });
  }
  state(tenantId, blueprintId) {
    const tenant = this.find('tenant', tenantId);
    if (!tenant.directoryId || tenant.connectionStatus !== 'connected')
      fail('Test the customer connection before applying an onboarding blueprint.');
    if (
      tenant.onboarding?.directoryId === tenant.directoryId ||
      this.store.all('recipe', tenantId).length
    )
      fail('This customer already has onboarding settings or deployment profiles.');
    const blueprint = this.find('onboardingBlueprint', blueprintId);
    const set = this.find('appSet', blueprint.appSetId);
    const policy = effectiveUpdateHealthSettings(this.store, tenant);
    const notifications = this.store.get('notificationConfig', tenantId, tenantId);
    const destination = {
      connection: connectionFingerprint(tenant),
      rings: this.store.get('ringTemplate', tenantId, tenantId) || null,
      notifications: notifications?.directoryId === tenant.directoryId ? notifications : null,
      policy,
    };
    if (blueprint.rings && destination.rings)
      fail('This customer already has an update ring template. Review it in Update rings.');
    if (blueprint.notificationDefaults && destination.notifications)
      fail('This customer already has notification settings. Review them in Notifications.');
    if (blueprint.policyDefaults && policy.revision)
      fail('This customer already has update health defaults. Review them in Update health.');
    return {
      tenant,
      blueprint,
      set,
      destination,
      revision: configurationHash({ blueprint, set, destination }),
    };
  }
  async validateRings(tenant, rings) {
    if (!rings) return;
    await this.worker.graph.validateGroups(
      tenant,
      rings.flatMap((r) => [...r.groupIds, ...r.excludeGroupIds]),
    );
    await this.worker.assignmentControls.validate(tenant, rings);
  }
  async preview(tenant, input, actor) {
    this.assertAdmin(actor);
    const body = previewSchema.parse(input);
    const state = this.state(tenant.id, body.blueprintId);
    const { blueprint, set } = state;
    const { rings, missing } = materializeRings(blueprint.rings, body);
    if (!missing.length) await this.validateRings(state.tenant, rings);
    this.assertAdmin(actor);
    if (this.state(tenant.id, blueprint.id).revision !== state.revision)
      fail('Onboarding settings changed during preview.');
    const plan = {
      id: randomUUID(),
      tenantId: tenant.id,
      directoryId: state.tenant.directoryId,
      actor,
      blueprintId: blueprint.id,
      blueprintRevision: blueprint.revision,
      appSet: { id: set.id, name: set.name, revision: set.revision },
      rings,
      notificationDefaults: blueprint.notificationDefaults || null,
      policyDefaults: blueprint.policyDefaults || null,
      missing,
      ready: missing.length === 0,
      expiresAt: new Date(this.store.now() + 900000).toISOString(),
      stateRevision: state.revision,
    };
    return this.store.put('onboardingPlan', { ...plan, revision: configurationHash(plan) });
  }
  async commit(tenant, input, actor) {
    const body = commitSchema.parse(input);
    const plan = this.find('onboardingPlan', body.planId, tenant.id);
    if (plan.actor !== actor || plan.revision !== body.revision)
      fail('Onboarding preview belongs to a different request.');
    const current = () => {
      this.assertAdmin(actor);
      const currentTenant = this.find('tenant', tenant.id);
      if (currentTenant.directoryId !== plan.directoryId)
        fail('Customer directory changed. Preview again.');
      const latest = this.find('onboardingPlan', plan.id, tenant.id);
      if (latest.receipt) return { receipt: latest.receipt };
      if (!plan.ready || this.store.now() >= Date.parse(plan.expiresAt))
        fail('Complete the onboarding bindings and open a current preview.');
      const state = this.state(tenant.id, plan.blueprintId);
      if (state.revision !== plan.stateRevision)
        fail('Onboarding settings changed. Preview again.');
      return state;
    };
    const state = current();
    if (state.receipt) return state.receipt;
    await this.validateRings(state.tenant, plan.rings);
    return this.store.transaction(() => {
      const final = current();
      if (final.receipt) return final.receipt;
      const store = inTransaction(this.store);
      if (plan.rings)
        store.put('ringTemplate', { id: tenant.id, tenantId: tenant.id, rings: plan.rings });
      if (plan.notificationDefaults) {
        const notifications = Object.assign(Object.create(this.notifications), { store });
        notifications.save(
          tenant.id,
          { ...plan.notificationDefaults, enabled: false, destinations: [] },
          actor,
        );
      }
      if (plan.policyDefaults)
        saveUpdateHealthSettings(
          store,
          final.tenant,
          {
            ...plan.policyDefaults,
            revision: final.destination.policy.revision,
            expectedDirectoryId: plan.directoryId,
          },
          actor,
        );
      const receipt = {
        planId: plan.id,
        tenantId: tenant.id,
        directoryId: plan.directoryId,
        blueprintId: plan.blueprintId,
        blueprintRevision: plan.blueprintRevision,
        appSet: plan.appSet,
        appliedAt: new Date(store.now()).toISOString(),
      };
      store.put('tenant', {
        ...final.tenant,
        defaultAppSetId: plan.appSet.id,
        defaultAppSetRevision: plan.appSet.revision,
        onboarding: receipt,
      });
      store.put('onboardingPlan', { ...plan, receipt });
      store.audit(actor, tenant.id, 'onboarding.applied', receipt);
      return receipt;
    });
  }
}

export function registerOnboardingBlueprints(
  app,
  scoped,
  { store, worker, notifications, adminOnly },
) {
  const service = new OnboardingBlueprints(store, worker, notifications);
  app.get('/api/onboarding-blueprints', adminOnly, (_req, res) =>
    res.json(store.all('onboardingBlueprint')),
  );
  app.post('/api/onboarding-blueprints', adminOnly, (req, res) =>
    res.status(201).json(service.save(req.body, req.user.id)),
  );
  app.put('/api/onboarding-blueprints/:id', adminOnly, (req, res) =>
    res.json(service.save(req.body, req.user.id, req.params.id)),
  );
  app.post('/api/entra-registration-script', adminOnly, (req, res) =>
    res.json(registrationScript(req.body)),
  );
  scoped.post('/onboarding/preview', adminOnly, async (req, res) =>
    res.json(await service.preview(req.tenant, req.body, req.user.id)),
  );
  scoped.post('/onboarding/commit', adminOnly, async (req, res) =>
    res.json(await service.commit(req.tenant, req.body, req.user.id)),
  );
}
