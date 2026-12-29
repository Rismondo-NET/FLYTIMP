import { z } from 'zod';
import { createHash } from 'node:crypto';
import { connectionFingerprint } from './connection-identity.js';
import { fresh, isWaiting } from './reporting-summary.js';
import { classifyFailure, classifyFailureForIssue } from './update-failure-classes.js';
import { deviceWaitReason } from './remediation-evidence.js';
import { updateMarkerId, normalizeMarkerVersion } from './reuse.js';
import { deviceActionPermissions, tokenRoles } from './permissions.js';
import { reportingLineVersions } from './assignment-evidence.js';
import { storedReportAbsences } from './report-retention.js';

const fail = (message, status = 409) => {
  throw Object.assign(Error(message), { status });
};
const uuid = z.string().uuid();
const searchText = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\p{Cc}]+$/u);
const querySchema = z.union([
  z.object({ deviceId: uuid }).strict(),
  z.object({ name: searchText }).strict(),
  z.object({ upn: searchText }).strict(),
]);
const actions = {
  syncDevice: undefined,
  createDeviceLogCollectionRequest: {
    templateType: {
      '@odata.type': '#microsoft.graph.deviceLogCollectionRequest',
      templateType: 'predefined',
    },
  },
};
const actionSchema = z
  .object({
    action: z.enum(['syncDevice', 'createDeviceLogCollectionRequest']),
    directoryRevision: z.string().regex(/^[a-f0-9]{64}$/),
    confirmDeviceId: uuid,
  })
  .strict();
const devices = '/deviceManagement/managedDevices';
const fields = 'id,deviceName,operatingSystem,lastSyncDateTime,userPrincipalName';
const devicePath = (id) => devices + '/' + id;
const directoryRevisionOf = (tenant) =>
  createHash('sha256')
    .update(JSON.stringify([connectionFingerprint(tenant), tenant?.directoryChangedAt || null]))
    .digest('hex');
const cleanDevice = (d) => ({
  id: uuid.parse(d.id),
  name: d.deviceName || '',
  userPrincipalName: d.userPrincipalName || null,
  operatingSystem: d.operatingSystem || null,
  lastSyncDateTime: d.lastSyncDateTime || null,
});

export class DeviceLookup {
  constructor(store, graph, reporting) {
    this.store = store;
    this.graph = graph;
    this.reporting = reporting;
  }
  rows(kind, tenant) {
    return this.store.all(kind, tenant.id).filter((row) => row.directoryId === tenant.directoryId);
  }
  guard(tenant, revision) {
    const current = this.store.get('tenant', tenant.id);
    if (!current?.directoryId || directoryRevisionOf(current) !== revision)
      fail('Customer directory or connection changed. Look up the device again.');
    return current;
  }
  async device(tenant, query, telemetry = []) {
    if (query.deviceId) {
      const row = await this.graph.request(
        tenant,
        devicePath(query.deviceId) + '?$select=' + fields,
      );
      if (row?.id?.toLowerCase() !== query.deviceId.toLowerCase())
        fail('Managed device not found in this customer', 404);
      return cleanDevice(row);
    }
    const byUser = typeof query.upn === 'string';
    const term = byUser ? query.upn : query.name;
    const needle = term.toLowerCase();
    const literal = "'" + term.replaceAll("'", "''") + "'";
    const filter = byUser
      ? 'userPrincipalName eq ' + literal
      : 'startswith(deviceName,' + literal + ')';
    const list = (expression) =>
      this.graph.list(
        tenant,
        devices + '?$select=' + fields + '&$filter=' + encodeURIComponent(expression),
      );
    const rows = await list(filter).catch((error) => {
      if (!byUser && [400, 501].includes(error.status)) return list('deviceName eq ' + literal);
      if (byUser && [400, 501].includes(error.status)) return [];
      throw error;
    });
    const candidates = new Map();
    for (const row of rows) {
      if (!uuid.safeParse(row.id).success) continue;
      const value = byUser ? row.userPrincipalName : row.deviceName;
      if ((value || '').toLowerCase().startsWith(needle))
        candidates.set(row.id.toLowerCase(), cleanDevice(row));
    }
    const stored = new Set();
    for (const record of telemetry)
      for (const row of record.devices?.rows || []) {
        const value = byUser ? row.userPrincipalName : row.deviceName;
        if (!value?.toLowerCase().includes(needle) || !uuid.safeParse(row.deviceId).success)
          continue;
        const id = row.deviceId.toLowerCase();
        if (!candidates.has(id)) {
          candidates.set(
            id,
            cleanDevice({
              id,
              deviceName: row.deviceName,
              userPrincipalName: row.userPrincipalName,
            }),
          );
          stored.add(id);
        }
      }
    if (!candidates.size)
      fail(
        'No matching managed device in this customer. Check the name or user and try Find device again.',
        404,
      );
    if (candidates.size > 1)
      return {
        candidates: [...candidates.values()]
          .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
          .slice(0, 50),
        matchesTruncated: candidates.size > 50,
      };
    const [id, match] = candidates.entries().next().value;
    return stored.has(id) ? this.device(tenant, { deviceId: id }) : match;
  }
  async lookup(tenant, input) {
    const query = querySchema.parse(input);
    const directoryRevision = directoryRevisionOf(tenant);
    this.guard(tenant, directoryRevision);
    const telemetry = this.rows('deploymentTelemetry', tenant);
    const device = await this.device(tenant, query, telemetry);
    this.guard(tenant, directoryRevision);
    if (device.candidates)
      return {
        tenantId: tenant.id,
        directoryRevision,
        matches: device.candidates,
        matchesTruncated: device.matchesTruncated,
      };
    let software;
    try {
      const rows = await this.graph.list(
        tenant,
        'https://graph.microsoft.com/beta' + devicePath(device.id) + '/detectedApps',
      );
      software = {
        available: true,
        items: rows.map((r) => ({
          id: r.id,
          name: r.displayName || '',
          version: r.version || null,
          publisher: r.publisher || null,
          platform: r.platform || null,
        })),
        error: null,
      };
    } catch {
      software = {
        available: false,
        items: [],
        error:
          'Intune discovered software could not be read. Check the customer’s inventory read permission, then use Find device again.',
      };
    }
    this.guard(tenant, directoryRevision);
    const evidence = this.store.get('remediationEvidence', tenant.id + ':' + device.id, tenant.id);
    const remediationEvidence = evidence?.directoryId === tenant.directoryId ? evidence : null;
    const waiting = new Map(this.rows('updateHealthWaiting', tenant).map((r) => [r.appId, r]));
    const publications = new Map(
      this.rows('publication', tenant)
        .filter((p) => !p.deletedAt)
        .map((p) => [p.appId, p]),
    );
    const now = this.reporting.now();
    const lineVersions = reportingLineVersions(this.store, tenant, now, {
      telemetry,
      reportAbsences: storedReportAbsences(this.store, tenant),
    });
    const outcomes = telemetry
      .flatMap((record) => {
        const versionInfo = lineVersions(record.appId, record);
        if (versionInfo.removedFromIntune) return [];
        const rows = record.devices?.rows?.filter((r) => r.deviceId === device.id) || [];
        if (!rows.length) return [];
        const publication = publications.get(record.appId);
        const version = record.requiredVersion || publication?.version || null;
        const wait = waiting.get(record.appId);
        const member =
          wait && wait.version === version
            ? wait.devices?.find((row) => row.deviceId === device.id)
            : null;
        const build =
          publication?.buildId && this.store.get('build', publication.buildId, tenant.id);
        const recipeId = record.recipeId || publication?.recipeId;
        const recipe = build?.recipe || (recipeId && this.store.get('recipe', recipeId, tenant.id));
        const resilient =
          build?.updateResilience === true || build?.updateResilience?.enabled === true;
        const markerId = recipe && updateMarkerId(recipe);
        const markerVersion = normalizeMarkerVersion(version);
        const marker =
          version &&
          markerId &&
          remediationEvidence?.markers?.find(
            (m) => m.markerId?.toLowerCase() === markerId && m.version === markerVersion,
          );
        const markerAge = now - Date.parse(remediationEvidence?.markersAt);
        const markerReason =
          marker?.version === markerVersion &&
          markerAge >= 0 &&
          markerAge <= this.reporting.staleAfterMs
            ? classifyFailure({ errorCode: marker.exitCode, facts: { resilient } })
            : null;
        const reportReasons = [
          ...new Set(
            rows
              .filter(isWaiting)
              .map((row) => classifyFailureForIssue(row).explanation)
              .filter(Boolean),
          ),
        ];
        const sinceMs = Date.parse(member?.since);
        return [
          {
            appId: record.appId,
            name: record.name || publication?.displayName || recipe?.name || 'Intune application',
            ...versionInfo,
            version,
            collectedAt: record.collectedAt,
            complete: !!record.devices.complete,
            rows: rows.map((row) => fresh(row, now, this.reporting.staleAfterMs)),
            waiting:
              member || rows.some(isWaiting)
                ? {
                    since: member?.since || null,
                    durationMs: Number.isFinite(sinceMs) ? Math.max(0, now - sinceMs) : null,
                    evidenceAt: member ? wait.evidenceAt || null : record.collectedAt,
                    reason:
                      (markerAge >= 0 && markerAge <= this.reporting.staleAfterMs
                        ? deviceWaitReason(
                            remediationEvidence,
                            markerId,
                            markerVersion,
                            now,
                            this.reporting.staleAfterMs,
                          )
                        : null) ||
                      (markerReason?.class === 'waiting'
                        ? markerReason.explanation
                        : reportReasons.length === 1
                          ? reportReasons[0]
                          : null),
                  }
                : null,
          },
        ];
      })
      .sort((a, b) => a.name.localeCompare(b.name) || a.appId.localeCompare(b.appId));
    return {
      tenantId: tenant.id,
      directoryRevision,
      device,
      appOutcomes: outcomes.filter((app) => app.isCurrent),
      previousAppOutcomes: outcomes.filter((app) => !app.isCurrent),
      remediationEvidence,
      software,
    };
  }
  async action(tenant, rawId, input, actor, authorize) {
    const id = uuid.parse(rawId);
    const body = actionSchema.parse(input);
    if (body.confirmDeviceId !== id) fail('Confirm the exact managed device ID');
    const guard = () => {
      authorize();
      return this.guard(tenant, body.directoryRevision);
    };
    const current = guard();
    const permission = deviceActionPermissions[body.action];
    const { roles } = tokenRoles(await this.graph.accessToken(current));
    guard();
    if (!roles.includes(permission)) fail('The customer connection needs ' + permission, 403);
    const device = await this.device(current, { deviceId: id });
    guard();
    const result = await this.graph.request(
      current,
      devicePath(device.id) + '/' + body.action,
      'POST',
      actions[body.action],
      { beforeWrite: guard },
    );
    const requestId = result?.value?.id || result?.id;
    this.store.audit(actor, tenant.id, 'device.action.requested', {
      action: body.action,
      deviceId: device.id,
      directoryId: tenant.directoryId,
      requestId: typeof requestId === 'string' ? requestId : null,
    });
    return {
      accepted: true,
      action: body.action,
      deviceId: device.id,
      requestId: typeof requestId === 'string' ? requestId : null,
    };
  }
}

export function registerDeviceLookup(
  scoped,
  { store, graph, deviceReporting, canAccess, authentication },
) {
  const lookup = new DeviceLookup(store, graph, deviceReporting);
  scoped.get('/device-lookup', async (req, res) =>
    res.json(await lookup.lookup(req.tenant, req.query)),
  );
  scoped.post('/device-lookup/:deviceId/actions', async (req, res) => {
    const authorize = () => {
      const user = store.get('user', req.user.id);
      if (
        !user ||
        user.disabled ||
        user.portalOnly ||
        !['admin', 'operator'].includes(user.role) ||
        !canAccess(user, req.tenant.id) ||
        !authentication.sessionValid(store.get('session', req.session.id))
      )
        fail('Operator authorization changed before the device action', 403);
    };
    res
      .status(202)
      .json(await lookup.action(req.tenant, req.params.deviceId, req.body, req.user.id, authorize));
  });
}
