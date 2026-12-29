import {
  connectionIdentity,
  connectionFingerprint,
  assertConnection,
} from './connection-identity.js';
import { effectiveUpdateHealthSettings } from './update-health-settings.js';
import { stagesReadDevices } from './stage-check.js';
// Microsoft Graph application permissions, checked from the roles in the customer's app-only token.
// Reading the token needs no extra permission and never changes the tenant.
const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};

export const graphPermissions = [
  {
    permission: 'DeviceManagementApps.ReadWrite.All',
    required: true,
    purpose: 'Upload, update and assign Win32 apps; export installation reports',
    satisfiedBy: [],
  },
  {
    permission: 'Group.Read.All',
    required: true,
    purpose: 'Select and validate assignment groups',
    satisfiedBy: ['Group.ReadWrite.All', 'Directory.Read.All', 'Directory.ReadWrite.All'],
  },
  {
    permission: 'DeviceManagementManagedDevices.Read.All',
    feature: 'inventory',
    alsoFor: 'stageCheck',
    purpose: 'Installed software, update stages, health gates and device troubleshooting',
    satisfiedBy: ['DeviceManagementManagedDevices.ReadWrite.All'],
  },
  {
    permission: 'DeviceManagementServiceConfig.Read.All',
    feature: 'retention',
    purpose: 'Check Enrollment Status Page references before deleting apps',
    satisfiedBy: ['DeviceManagementServiceConfig.ReadWrite.All'],
  },
  {
    permission: 'DeviceManagementServiceConfig.ReadWrite.All',
    feature: 'esp',
    purpose: 'Add apps to Enrollment Status Page profiles and move them to each new version',
    satisfiedBy: [],
  },
  {
    permission: 'DeviceManagementRBAC.Read.All',
    feature: 'scopeTags',
    purpose: 'Look up Intune scope tags and give each new version the previous version’s tags',
    satisfiedBy: ['DeviceManagementRBAC.ReadWrite.All'],
  },
  {
    permission: 'DeviceManagementConfiguration.Read.All',
    feature: 'filters',
    purpose: 'Look up assignment filters',
    satisfiedBy: ['DeviceManagementConfiguration.ReadWrite.All'],
  },
  {
    permission: 'Device.Read.All',
    feature: 'healthGates',
    alsoFor: 'stageCheck',
    purpose: 'Read the devices of update stages and health gates',
    satisfiedBy: ['Directory.Read.All', 'Directory.ReadWrite.All'],
  },
  {
    permission: 'DeviceManagementScripts.ReadWrite.All',
    feature: 'remediations',
    purpose: 'Publish the update-health script package and read its run results',
    satisfiedBy: [],
  },
  {
    permission: 'Mail.Send',
    feature: 'email',
    purpose: 'Send email notifications from a mailbox',
    satisfiedBy: [],
  },
];

// These optional writes are checked when requested. Core tenant setup never asks for them.
export const deviceActionPermissions = Object.freeze({
  syncDevice: 'DeviceManagementManagedDevices.PrivilegedOperations.All',
  createDeviceLogCollectionRequest: 'DeviceManagementManagedDevices.ReadWrite.All',
});

export const featureLabels = {
  inventory: 'Installed software',
  retention: 'Intune app cleanup',
  esp: 'Enrollment Status Page',
  scopeTags: 'Scope tags',
  filters: 'Assignment filters',
  healthGates: 'Health gates',
  stageCheck: 'Check between update stages',
  email: 'Email notifications',
  remediations: 'Update health scripts',
};

// Onboarding and the live permission check share the same capability definitions.
// ServiceConfig.ReadWrite covers the separate read-only cleanup requirement.
export function registrationPermissionGuide() {
  const row = (p) => ({ permission: p.permission, purpose: p.purpose });
  return {
    delivery: graphPermissions
      .filter(
        (p) => !['Mail.Send', 'DeviceManagementServiceConfig.Read.All'].includes(p.permission),
      )
      .map(row),
    email: graphPermissions.filter((p) => p.permission === 'Mail.Send').map(row),
    coveredReadPermission: 'DeviceManagementServiceConfig.Read.All',
  };
}

// Roles from the payload of a JWT access token. Signature validation belongs to Graph, not this display check.
export function tokenRoles(token) {
  const payload = String(token || '').split('.')[1];
  if (!payload) fail('The customer token has an unexpected format', 502);
  let claims;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    fail('The customer token has an unexpected format', 502);
  }
  return {
    roles: Array.isArray(claims.roles)
      ? claims.roles.filter((r) => typeof r === 'string').sort()
      : [],
    appId: typeof claims.appid === 'string' ? claims.appid : null,
    directoryId: typeof claims.tid === 'string' ? claims.tid : null,
    expiresAt: Number.isFinite(claims.exp) ? new Date(claims.exp * 1000).toISOString() : null,
  };
}

// Features in use decide whether a missing optional permission needs attention.
/**
 * @param store
 * @param tenantId
 * @param {{notifications?: import('./notifications.js').Notifications}} [options]
 */
export function featureUsage(store, tenantId, { notifications } = {}) {
  const tenant = store.get('tenant', tenantId),
    configs = store.all('intuneConfiguration', tenantId),
    healthGates = !!store.get('healthPolicy', tenantId, tenantId)?.policy?.enabled;
  const filtered = (rings) => (rings || []).some((r) => r?.filter?.id);
  let email = false;
  try {
    email = !!notifications
      ?.config(tenantId)
      ?.destinations?.some((d) => d.type === 'email' && d.enabled !== false);
  } catch {
    email = false;
  }
  return {
    inventory:
      !!store.get('softwareDiscoverySnapshot', tenantId, tenantId) ||
      store.get('softwareDiscoveryConfig', tenantId, tenantId)?.enabled === true ||
      healthGates,
    retention:
      store.all('profileRetention', tenantId).some((p) => p.enabled && p.intuneApps) ||
      !!store.get('customerIntuneRetention', tenantId, tenantId)?.enabled ||
      store.all('intuneRetention', tenantId).some((p) => p.enabled && p.mode !== 'inherit'),
    esp: configs.some((c) => (c.espProfileIds || []).length),
    scopeTags: configs.some((c) => (c.scopeTagIds || []).length),
    filters:
      store
        .all('subscription', tenantId)
        .some((s) => s.directAssignment?.filter?.id || filtered(s.rings)) ||
      filtered(store.get('ringTemplate', tenantId)?.rings) ||
      store
        .all('rollout', tenantId)
        .some((r) => ['active', 'paused'].includes(r.status) && filtered(r.rings)),
    healthGates,
    stageCheck: stagesReadDevices(store, tenantId, tenant?.directoryId),
    remediations:
      !!tenant && effectiveUpdateHealthSettings(store, { id: tenantId }).remediation.mode !== 'off',
    email,
  };
}

/** Without `roles`, what was granted is unknown. */
export function evaluatePermissions(roles, usage) {
  const granted = new Set(roles || []);
  return graphPermissions.map((p) => {
    const via = [p.permission, ...p.satisfiedBy].find((r) => granted.has(r)) || null,
      feature = [p.feature, p.alsoFor].find((name) => usage[name]),
      inUse = p.required || !!feature;
    return {
      permission: p.permission,
      purpose: p.purpose,
      required: !!p.required,
      feature: p.feature || null,
      featureLabel: featureLabels[feature || p.feature] || null,
      inUse,
      granted: roles ? !!via : null,
      grantedAs: via,
      status: !roles ? 'unknown' : via ? 'granted' : inUse ? 'missing' : 'optional',
    };
  });
}

export class PermissionCheck {
  constructor(
    store,
    graph,
    { now = store.now, maxAgeMs = 24 * 3600000, notifications = null } = {},
  ) {
    this.store = store;
    this.graph = graph;
    this.now = now;
    this.maxAgeMs = maxAgeMs;
    this.notifications = notifications;
    this.pending = new Map();
  }
  latest(tenantId) {
    const tenant = this.store.get('tenant', tenantId),
      row = this.store.get('permissionCheck', tenantId, tenantId);
    return row &&
      tenant?.directoryId &&
      row.directoryId === tenant.directoryId &&
      row.connectionFingerprint === connectionFingerprint(tenant)
      ? row
      : null;
  }
  usage(tenantId) {
    return featureUsage(this.store, tenantId, { notifications: this.notifications });
  }
  view(tenantId) {
    const tenant = this.store.get('tenant', tenantId);
    if (!tenant) fail('Customer not found', 404);
    const row = this.latest(tenantId);
    return {
      tenantId,
      directoryId: tenant.directoryId || null,
      clientId: tenant.clientId || null,
      checkedAt: row?.checkedAt || null,
      error: row?.error || null,
      results: evaluatePermissions(row?.roles, this.usage(tenantId)),
      consentUrl:
        tenant.directoryId && tenant.clientId
          ? `https://login.microsoftonline.com/${encodeURIComponent(tenant.directoryId)}/adminconsent?client_id=${encodeURIComponent(tenant.clientId)}`
          : null,
    };
  }
  stale(tenantId) {
    const row = this.latest(tenantId);
    return !row || this.now() - Date.parse(row.checkedAt) > this.maxAgeMs;
  }
  async check(tenant, { actor = 'scheduler', fresh = true } = {}) {
    if (!tenant.directoryId) fail('Connect this customer to Intune before checking permissions');
    const key = tenant.id + ':' + connectionIdentity(tenant);
    if (this.pending.has(key)) return this.pending.get(key);
    const task = (async () => {
      const checkedAt = new Date(this.now()).toISOString();
      // A new token reflects consent granted since the cached token was issued.
      if (fresh) this.graph.tokens?.delete(tenant.id);
      try {
        const claims = tokenRoles(await this.graph.accessToken(tenant));
        if (
          claims.directoryId &&
          claims.directoryId.toLowerCase() !== String(tenant.directoryId).toLowerCase()
        )
          fail('The token belongs to a different directory. Check the customer connection.', 409);
        assertConnection(this.store, tenant);
        this.store.put('permissionCheck', {
          id: tenant.id,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          connectionFingerprint: connectionFingerprint(tenant),
          checkedAt,
          roles: claims.roles,
          error: null,
        });
        const missing = evaluatePermissions(claims.roles, this.usage(tenant.id))
          .filter((r) => r.status === 'missing')
          .map((r) => r.permission);
        this.store.audit(actor, tenant.id, 'permissions.checked', {
          granted: claims.roles.length,
          missing,
        });
      } catch (error) {
        if (connectionIdentity(this.store.get('tenant', tenant.id)) !== connectionIdentity(tenant))
          throw error;
        const previous = this.latest(tenant.id);
        this.store.put('permissionCheck', {
          id: tenant.id,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          connectionFingerprint: connectionFingerprint(tenant),
          checkedAt,
          roles: previous?.roles || null,
          error: String(error.message).replace(/(Bearer\s+)\S+/gi, '$1[redacted]'),
        });
        this.store.audit(actor, tenant.id, 'permissions.check.failed', {
          error: String(error.message).slice(0, 300),
        });
      }
      return this.view(tenant.id);
    })();
    this.pending.set(key, task);
    try {
      return await task;
    } finally {
      this.pending.delete(key);
    }
  }
}

export function registerPermissions(scoped, { permissions }) {
  scoped.get('/permissions', (req, res) => res.json(permissions.view(req.tenant.id)));
  scoped.post('/permissions/check', async (req, res) =>
    res.json(await permissions.check(req.tenant, { actor: req.user.id })),
  );
}
