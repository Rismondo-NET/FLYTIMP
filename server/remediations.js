import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { effectiveUpdateHealthSettings } from './update-health-settings.js';
import { assertConnection, connectionFingerprint } from './connection-identity.js';
import {
  parseRemediationOutput,
  remediationObservation,
  remediationEffectiveness,
  remediationEvidenceLimits,
  validRemediationTime,
} from './remediation-evidence.js';

export const remediationPermission = 'DeviceManagementScripts.ReadWrite.All';
export const remediationContractVersion = 1;
export const remediationLimits = Object.freeze({
  permissionAgeMs: 24 * 3600000,
  reconcileMs: 6 * 3600000,
  backoffMs: 5 * 60000,
  maxBackoffMs: 6 * 3600000,
  applications: 200,
  groups: 100,
  collectMs: 30 * 60000,
  states: 50000,
  pages: 500,
  customersPerTick: 3,
  effectivenessPairs: 50000,
  retentionMs: 3600000,
});
const base = 'https://graph.microsoft.com/beta/deviceManagement/deviceHealthScripts';
const displayName = 'FLYTIMP update health';
const publisher = 'FLYTIMP';
const folders = new Map();
const reportOnlyRemediation = `Write-Output '{"v":1,"a":"reeval","r":"skipped","why":"report-only"}'\r\nexit 0\r\n`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const digest = (value) => sha256(JSON.stringify(value));
const revision = (settings) =>
  digest([settings.revision, settings.platformRevision, settings.remediation]);
const fail = (message, extra = {}) => {
  throw Object.assign(Error(message), extra);
};
const safeMessage = (error) =>
  String(error.message || error)
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /(?:client_secret|access_token|refresh_token)["']?\s*[=:]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)/gi,
      '[redacted]',
    )
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .slice(0, 300);

export function remediationScriptPackage(
  folder = fileURLToPath(new URL('../powershell/HealthScripts/', import.meta.url)),
  mode = 'repair',
) {
  const key = resolve(folder) + ':' + (mode === 'report' ? 'report' : 'repair');
  if (!folders.has(key)) {
    const scripts = ['Detect-FlytimpUpdateHealth.ps1', 'Remediate-FlytimpUpdateHealth.ps1'].map(
      (name) => {
        const bytes =
          mode === 'report' && name === 'Remediate-FlytimpUpdateHealth.ps1'
            ? Buffer.from(reportOnlyRemediation, 'utf8')
            : readFileSync(join(folder, name));
        return Object.freeze({
          name,
          sha256: sha256(bytes),
          text: bytes.toString('utf8'),
          content: bytes.toString('base64'),
        });
      },
    );
    folders.set(
      key,
      Object.freeze({
        scripts: Object.freeze(scripts),
        contentHash: sha256(
          scripts[0].sha256 + ':' + scripts[1].sha256 + ':' + remediationContractVersion,
        ),
      }),
    );
  }
  return folders.get(key);
}
export function remediationSchedule(tenantId, schedule) {
  if (schedule.kind === 'hourly')
    return {
      '@odata.type': '#microsoft.graph.deviceHealthScriptHourlySchedule',
      interval: schedule.interval,
    };
  const minute = 60 + (parseInt(sha256(tenantId).slice(0, 8), 16) % 241);
  return {
    '@odata.type': '#microsoft.graph.deviceHealthScriptDailySchedule',
    interval: 1,
    time: `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}:00.0000000`,
    useUtc: false,
  };
}
export function normalizedAssignments(rows) {
  return rows
    .map((row) => ({
      target: {
        type: row.target?.['@odata.type'],
        groupId: row.target?.groupId?.toLowerCase() || null,
        filterId:
          (!row.target?.deviceAndAppManagementAssignmentFilterType ||
            row.target.deviceAndAppManagementAssignmentFilterType === 'none') &&
          row.target?.deviceAndAppManagementAssignmentFilterId ===
            '00000000-0000-0000-0000-000000000000'
            ? null
            : row.target?.deviceAndAppManagementAssignmentFilterId || null,
        filterType: row.target?.deviceAndAppManagementAssignmentFilterType || 'none',
      },
      repair: row.runRemediationScript,
      schedule: {
        type: row.runSchedule?.['@odata.type'],
        interval: row.runSchedule?.interval,
        time: row.runSchedule?.time ? String(row.runSchedule.time).replace(/\.0+$/, '') : null,
        useUtc: row.runSchedule?.useUtc ?? null,
      },
    }))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
const sameAssignments = (a, b, contentVerified = false) => {
  // Intune can return false even after executing remediation. Verified script bytes enforce mode.
  const comparable = (rows) =>
    normalizedAssignments(rows)
      .map((row) => (contentVerified ? { ...row, repair: null } : row))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return digest(comparable(a)) === digest(comparable(b));
};
const reducesExposure = (live, desired) => {
  const current = normalizedAssignments(live);
  return normalizedAssignments(desired).every((next) =>
    current.some(
      (old) =>
        digest(old.target) === digest(next.target) &&
        digest(old.schedule) === digest(next.schedule) &&
        (old.repair === next.repair || (old.repair === true && next.repair === false)),
    ),
  );
};
const matchesPackage = (row) =>
  row.displayName === displayName && row.publisher === publisher && !row.isGlobalScript;
const creationIdentifier = (script) =>
  String(script.description || '').match(
    / Creation ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\./,
  )?.[1];
const validCreationIntent = (row, directoryId) =>
  row?.creationIntent?.directoryId === directoryId &&
  typeof row.creationIntent.id === 'string' &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.creationIntent.id);
const ownsPackage = (row, script, directoryId) =>
  !!(
    (row?.creationResponse?.directoryId === directoryId &&
      typeof row.creationResponse.scriptId === 'string' &&
      Number.isFinite(Date.parse(row.creationResponse.recordedAt)) &&
      row.creationResponse.scriptId === script.id) ||
    (validCreationIntent(row, directoryId) && row.creationIntent.id === creationIdentifier(script))
  );
const sameScriptContent = (live, expected) => {
  if (typeof live !== 'string') return false;
  const compact = live.replace(/[ \t\r\n\f\v]/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(compact) || compact.replace(/=+$/, '').length % 4 === 1)
    return false;
  return Buffer.from(compact, 'base64').equals(Buffer.from(expected, 'base64'));
};

export class Remediations {
  /** @param {import('./store.js').Store} store
   * @param {import('./graph.js').Graph} graph
   * @param {{permissions: import('./permissions.js').PermissionCheck, updateHealth?: import('./update-health.js').UpdateHealth, now?: () => number, scriptFolder?: string}} options */
  constructor(store, graph, { permissions, updateHealth, now = store.now, scriptFolder }) {
    this.store = store;
    this.graph = graph;
    this.permissions = permissions;
    this.updateHealth = updateHealth;
    this.now = now;
    this.package = remediationScriptPackage(scriptFolder);
    this.scriptFolder = scriptFolder;
    this.pending = new Map();
    this.collecting = new Map();
    this.ticking = false;
    this.cursor = 0;
    this.retentionChecks = new Map();
    this.stopping = false;
  }
  stop() {
    this.stopping = true;
  }
  row(tenant) {
    const live = this.store.get('tenant', tenant.id),
      row = this.store.get('remediationState', tenant.id, tenant.id);
    return live?.directoryId &&
      live.directoryId === tenant.directoryId &&
      row?.directoryId === live.directoryId
      ? row
      : null;
  }
  granted(tenant) {
    const live = this.store.get('tenant', tenant.id),
      row = this.permissions.latest(tenant.id);
    return !!(
      live?.directoryId &&
      live.directoryId === tenant.directoryId &&
      live.connectionStatus === 'connected' &&
      connectionFingerprint(live) === connectionFingerprint(tenant) &&
      row?.directoryId === tenant.directoryId &&
      !row.error &&
      Number.isFinite(Date.parse(row.checkedAt)) &&
      this.now() - Date.parse(row.checkedAt) < remediationLimits.permissionAgeMs &&
      row.roles?.includes(remediationPermission)
    );
  }
  status(tenant) {
    const settings = effectiveUpdateHealthSettings(this.store, tenant),
      row = this.row(tenant),
      granted = this.granted(tenant);
    const state =
      settings.remediation.mode === 'off' &&
      !row?.assignmentSnapshot?.length &&
      !row?.assignmentPending &&
      (!row || (row.settingsRevision === revision(settings) && row.state === 'inactive'))
        ? 'inactive'
        : !granted
          ? 'needs-permission'
          : !row?.state ||
              row.settingsRevision !== revision(settings) ||
              (row.assignmentPending && row.state === 'active')
            ? 'pending'
            : row.state;
    const details = {
      inactive: 'Update health scripts are off.',
      'needs-permission': 'Grant the update health scripts permission to activate this package.',
      pending: 'Update health scripts are waiting for reconciliation.',
      active: 'Update health scripts are published and assignments are verified.',
      blocked: 'Update health scripts are blocked by the tenant configuration.',
      error: 'Update health scripts could not be reconciled; a retry is scheduled.',
    };
    return {
      state,
      detail: state === row?.state ? safeMessage(row.detail || details[state]) : details[state],
      mode: settings.remediation.mode,
      contentVerified: row?.contentVerified ?? null,
      permission: {
        granted,
        missing: granted ? [] : [remediationPermission],
        feature: 'remediations',
      },
      script: row?.scriptId
        ? {
            id: row.scriptId,
            contentHash: row.contentHash,
            scripts: this.scripts(tenant).map(({ name, sha256 }) => ({ name, sha256 })),
            updatedAt: row.scriptUpdatedAt,
          }
        : null,
      assignments: {
        count: row?.assignmentSnapshot?.length || 0,
        scope: settings.remediation.scope,
        schedule: settings.remediation.schedule,
      },
      lastReconciledAt: row?.lastReconciledAt || null,
      nextReconcileAt: row?.nextReconcileAt || null,
      backoffUntil: row?.backoffUntil || null,
      blockedReason: row?.blockedReason || null,
      summary: row?.summary || null,
      effectiveness: row?.effectiveness || null,
    };
  }
  context(tenant, actor = 'scheduler') {
    const settings = effectiveUpdateHealthSettings(this.store, tenant),
      settingsRevision = revision(settings);
    const identityGuard = () => {
      const live = this.store.get('tenant', tenant.id);
      if (this.stopping) fail('The service is shutting down', { aborted: true });
      if (!tenant.directoryId || live?.directoryId !== tenant.directoryId)
        fail('Customer directory changed', { aborted: true });
      this.assertConnected(tenant);
    };
    const localGuard = () => {
      identityGuard();
      if (revision(effectiveUpdateHealthSettings(this.store, tenant)) !== settingsRevision)
        fail('Update health settings changed', { aborted: true });
    };
    const guard = () => {
      localGuard();
      if (!this.granted(tenant))
        fail('The update health scripts permission is not verified', {
          status: 403,
          permissionMissing: true,
        });
    };
    return { settings, settingsRevision, guard, localGuard, identityGuard, actor };
  }
  assertConnected(tenant) {
    let live;
    try {
      live = assertConnection(this.store, tenant);
    } catch (error) {
      fail(error.message, { aborted: true });
    }
    if (live.connectionStatus !== 'connected')
      fail('Customer connection is not connected', { aborted: true });
    return live;
  }
  save(tenant, context, fields) {
    context.guard();
    const old = this.row(tenant),
      at = new Date(this.now()).toISOString();
    const row = this.store.put('remediationState', {
      ...old,
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      settingsRevision: context.settingsRevision,
      ...fields,
      statusChangedAt:
        fields.state && fields.state !== old?.state ? at : old?.statusChangedAt || at,
    });
    if (fields.state && fields.state !== old?.state)
      this.store.audit(context.actor, tenant.id, 'remediation.status.changed', {
        state: fields.state,
        reason: fields.blockedReason || null,
      });
    return row;
  }
  async permission(tenant, actor) {
    this.assertConnected(tenant);
    const row = this.permissions.latest(tenant.id);
    if (
      !row ||
      row.error ||
      !Number.isFinite(Date.parse(row.checkedAt)) ||
      this.now() - Date.parse(row.checkedAt) >= remediationLimits.permissionAgeMs
    )
      await this.permissions.check(tenant, { actor });
    return this.granted(tenant);
  }
  async recoverCreation(tenant, context) {
    const row = this.row(tenant);
    if (row?.scriptId || !validCreationIntent(row, tenant.directoryId)) return;
    const matches = (await this.graph.list(tenant, base)).filter((script) =>
      ownsPackage(row, script, tenant.directoryId),
    );
    context.guard();
    if (matches.length > 1)
      fail('Duplicate creation identifiers require administrator review', {
        blockedReason: 'duplicate-script-packages',
      });
    if (matches.length === 1 && matches[0].id)
      this.save(tenant, context, {
        scriptId: matches[0].id,
        platformCreated: true,
        contentVerified: false,
      });
  }
  async recordedScript(tenant, context, off = false) {
    const row = this.row(tenant);
    if (!row?.scriptId) return null;
    let script;
    try {
      script = await this.graph.request(tenant, `${base}/${encodeURIComponent(row.scriptId)}`);
    } catch (error) {
      if (error.status !== 404) throw error;
      this.save(tenant, context, {
        scriptId: null,
        platformCreated: false,
        creationIntent: null,
        creationResponse: null,
        assignmentSnapshot: [],
        assignmentPending: false,
        contentVerified: false,
        contentHash: null,
        executionMode: null,
        assignmentMode: null,
        assignmentScriptId: null,
      });
      return null;
    }
    context.guard();
    if (script.id !== row.scriptId) fail('Graph returned a different recorded package');
    if (!matchesPackage(script)) {
      // Retain the reference and live exposure even when a portal edit blocks publication.
      const assignments = await this.graph.list(
        tenant,
        `${base}/${encodeURIComponent(row.scriptId)}/assignments`,
      );
      this.save(tenant, context, { assignmentSnapshot: assignments, contentVerified: false });
      if (!off || script.isGlobalScript)
        fail('The recorded package identity no longer matches', {
          blockedReason: 'package-identity-changed',
        });
    }
    return script;
  }
  async ensureScript(tenant, context, { allowCreate = true } = {}) {
    if (effectiveUpdateHealthSettings(this.store, tenant).remediation.mode === 'off') return null;
    if (!context) {
      if (!(await this.permission(tenant, 'scheduler')))
        fail('The update health scripts permission is not verified', {
          status: 403,
          permissionMissing: true,
        });
      context = this.context(tenant);
    }
    const pack = remediationScriptPackage(this.scriptFolder, context.settings.remediation.mode);
    const recorded = await this.recordedScript(tenant, context);
    const find = async () => (await this.graph.list(tenant, base)).filter(matchesPackage);
    let matches = await find();
    context.guard();
    if (matches.length > 1 || (recorded && matches.some((s) => s.id !== recorded.id)))
      fail('Duplicate update health script packages require administrator review', {
        blockedReason: 'duplicate-script-packages',
      });
    let description = `Managed by FLYTIMP. Content ${pack.contentHash.slice(0, 16)}. Changes made here are overwritten.`;
    const contents = {
      description,
      detectionScriptContent: pack.scripts[0].content,
      remediationScriptContent: pack.scripts[1].content,
    };
    let script = recorded || matches[0],
      action,
      reason;
    let creationIntent = this.row(tenant)?.creationIntent;
    if (script && ownsPackage(this.row(tenant), script, tenant.directoryId) && creationIntent) {
      description += ` Creation ${creationIntent.id}.`;
      contents.description = description;
    }
    if (!script) {
      if (!allowCreate) return null;
      // Persist proof before Graph can accept the POST, including a lost response or shutdown.
      if (
        !validCreationIntent(this.row(tenant), tenant.directoryId) ||
        this.row(tenant)?.creationResponse
      )
        creationIntent = {
          id: randomUUID(),
          directoryId: tenant.directoryId,
          createdAt: new Date(this.now()).toISOString(),
        };
      this.save(tenant, context, { creationIntent, creationResponse: null });
      description += ` Creation ${creationIntent.id}.`;
      contents.description = description;
      try {
        script = await this.graph.request(
          tenant,
          base,
          'POST',
          {
            displayName,
            publisher,
            ...contents,
            runAsAccount: 'system',
            runAs32Bit: false,
            enforceSignatureCheck: false,
            roleScopeTagIds: ['0'],
          },
          {
            beforeWrite: async () => {
              context.guard();
              if ((await find()).length)
                fail('A package appeared during creation', { rediscover: true });
              context.guard();
            },
          },
        );
        if (!script?.id || !matchesPackage(script))
          fail('Graph returned an invalid created package');
        this.save(
          tenant,
          { ...context, guard: context.identityGuard },
          {
            scriptId: script.id,
            platformCreated: true,
            contentHash: pack.contentHash,
            contentVerified: false,
            executionMode: context.settings.remediation.mode,
            creationResponse: {
              scriptId: script.id,
              directoryId: tenant.directoryId,
              recordedAt: new Date(this.now()).toISOString(),
            },
          },
        );
        action = 'published';
      } catch (error) {
        // A retry guard also discovers a POST that was accepted but whose response was lost.
        if (error.aborted || error.status === 403) throw error;
        matches = await find();
        context.guard();
        if (matches.length > 1)
          fail('Duplicate update health script packages require administrator review', {
            blockedReason: 'duplicate-script-packages',
          });
        if (!matches.length) throw error;
        script = matches[0];
        if (ownsPackage(this.row(tenant), script, tenant.directoryId)) action = 'published';
        else {
          // A same-name package is adoptable, but cannot acquire our creation proof through PATCH.
          description = description.replace(` Creation ${creationIntent.id}.`, '');
          contents.description = description;
        }
      }
    }
    if (!script?.id) fail('Graph returned a script without an id');
    this.save(tenant, context, {
      scriptId: script.id,
      platformCreated: ownsPackage(this.row(tenant), script, tenant.directoryId),
      contentVerified: false,
    });
    if (
      !recorded &&
      (typeof script.detectionScriptContent !== 'string' ||
        typeof script.remediationScriptContent !== 'string')
    ) {
      const item = await this.graph.request(tenant, `${base}/${encodeURIComponent(script.id)}`);
      context.guard();
      if (item.id !== script.id || !matchesPackage(item))
        fail('The recorded package identity no longer matches', {
          blockedReason: 'package-identity-changed',
        });
      script = { ...script, ...item };
    }
    const contentDrift =
      (typeof script.detectionScriptContent === 'string' &&
        !sameScriptContent(script.detectionScriptContent, contents.detectionScriptContent)) ||
      (typeof script.remediationScriptContent === 'string' &&
        !sameScriptContent(script.remediationScriptContent, contents.remediationScriptContent));
    const packageChanged =
      String(script.description || '').match(/Content ([0-9a-f]{16})\./)?.[1] !==
      pack.contentHash.slice(0, 16);
    const needsPatch =
      contentDrift ||
      script.description !== description ||
      script.runAsAccount !== 'system' ||
      script.runAs32Bit !== false ||
      script.enforceSignatureCheck !== false ||
      digest(script.roleScopeTagIds) !== digest(['0']);
    if (
      (context.settings.remediation.mode === 'report' &&
        !sameScriptContent(script.detectionScriptContent, contents.detectionScriptContent)) ||
      ((context.settings.remediation.mode === 'report' || needsPatch) &&
        !sameScriptContent(script.remediationScriptContent, contents.remediationScriptContent))
    ) {
      // Replace executable bodies while unassigned: settings can change after Graph accepts a write.
      const live = await this.graph.list(
        tenant,
        `${base}/${encodeURIComponent(script.id)}/assignments`,
      );
      this.save(tenant, context, { assignmentSnapshot: live });
      if (live.length || this.row(tenant)?.assignmentPending)
        await this.assign(tenant, context, script.id, []);
    }
    if (needsPatch) {
      await this.graph.request(
        tenant,
        `${base}/${encodeURIComponent(script.id)}`,
        'PATCH',
        {
          ...contents,
          runAsAccount: 'system',
          runAs32Bit: false,
          enforceSignatureCheck: false,
          roleScopeTagIds: ['0'],
        },
        { beforeWrite: context.guard },
      );
      // Record accepted bytes before the verification read, which can fail independently.
      this.save(
        tenant,
        { ...context, guard: context.identityGuard },
        {
          contentHash: pack.contentHash,
          executionMode: context.settings.remediation.mode,
          contentVerified: false,
          scriptUpdatedAt: new Date(this.now()).toISOString(),
        },
      );
      action = 'updated';
      reason = packageChanged
        ? 'package-changed'
        : contentDrift
          ? 'content-drift'
          : 'package-changed';
    }
    if (action) {
      const item = await this.graph.request(tenant, `${base}/${encodeURIComponent(script.id)}`);
      context.guard();
      if (item.id !== script.id || !matchesPackage(item))
        fail('The recorded package identity no longer matches', {
          blockedReason: 'package-identity-changed',
        });
      script = item;
      if (
        script.description !== description ||
        script.runAsAccount !== 'system' ||
        script.runAs32Bit !== false ||
        script.enforceSignatureCheck !== false ||
        digest(script.roleScopeTagIds) !== digest(['0']) ||
        (typeof script.detectionScriptContent === 'string' &&
          !sameScriptContent(script.detectionScriptContent, contents.detectionScriptContent)) ||
        (typeof script.remediationScriptContent === 'string' &&
          !sameScriptContent(script.remediationScriptContent, contents.remediationScriptContent))
      )
        fail('The script package read back from Graph does not match the pinned package');
    }
    const contentVerified =
      sameScriptContent(script.detectionScriptContent, contents.detectionScriptContent) &&
      sameScriptContent(script.remediationScriptContent, contents.remediationScriptContent);
    const at = action
      ? new Date(this.now()).toISOString()
      : this.row(tenant)?.scriptUpdatedAt || new Date(this.now()).toISOString();
    this.save(tenant, context, {
      scriptId: script.id,
      platformCreated: ownsPackage(this.row(tenant), script, tenant.directoryId),
      contentHash: pack.contentHash,
      contentVerified,
      executionMode: context.settings.remediation.mode,
      scriptUpdatedAt: at,
    });
    if (context.settings.remediation.mode === 'report' && !contentVerified)
      fail('Report-only remediation content could not be verified');
    if (action)
      this.store.audit(context.actor, tenant.id, 'remediation.' + action, {
        scriptId: script.id,
        contentHash: pack.contentHash.slice(0, 16),
        ...(reason ? { reason } : {}),
      });
    return script;
  }
  publications(tenant, bounded = false) {
    const ids = [
      ...new Set(
        this.store
          .all('publication', tenant.id)
          .filter(
            (p) =>
              p.appId && !p.deletedAt && (!p.directoryId || p.directoryId === tenant.directoryId),
          )
          .map((p) => p.appId),
      ),
    ].sort();
    if (bounded && ids.length > remediationLimits.applications)
      fail('More than 200 published applications require explicit scope', {
        blockedReason: 'application-limit',
      });
    return ids;
  }
  async desiredAssignments(tenant, settings) {
    const config = settings.remediation,
      targets = new Map();
    let note = null,
      signature = null;
    const add = (type, groupId) => {
      if (
        type === '#microsoft.graph.groupAssignmentTarget' &&
        (typeof groupId !== 'string' ||
          !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(groupId))
      )
        fail('Graph returned an invalid assignment group');
      targets.set(type + ':' + (groupId?.toLowerCase() || ''), {
        '@odata.type': type,
        ...(groupId ? { groupId: groupId.toLowerCase() } : {}),
      });
    };
    if (config.mode === 'off') return { assignments: [], note, signature };
    const all = '#microsoft.graph.allDevicesAssignmentTarget',
      group = '#microsoft.graph.groupAssignmentTarget',
      users = '#microsoft.graph.allLicensedUsersAssignmentTarget';
    if (config.scope === 'all') add(all);
    else if (config.scope === 'groups') {
      await this.graph.validateGroups(tenant, config.groupIds);
      for (const id of config.groupIds) add(group, id);
    } else {
      const required = [];
      for (const id of this.publications(tenant, true)) {
        for (const row of await this.graph.list(
          tenant,
          `/deviceAppManagement/mobileApps/${encodeURIComponent(id)}/assignments`,
        )) {
          const type = row.target?.['@odata.type'];
          if (row.intent !== 'required' || ![all, group, users].includes(type)) continue;
          add(type, row.target?.groupId);
          required.push([id, row.intent, row.target]);
        }
      }
      signature = digest(
        required.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
      );
      if (
        targets.has(all + ':') ||
        [...targets.values()].filter((t) => t['@odata.type'] === group).length >
          remediationLimits.groups
      ) {
        targets.clear();
        add(all);
        note = 'Required application targeting is covered by all devices.';
      }
      if (!targets.size) note = 'No application is assigned with a required intent yet';
    }
    const runSchedule = remediationSchedule(tenant.id, config.schedule);
    return {
      assignments: [...targets.values()]
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
        .map((target) => ({ target, runRemediationScript: config.mode === 'repair', runSchedule })),
      note,
      signature,
    };
  }
  async assign(tenant, context, scriptId, assignments, beforeWrite = context.guard) {
    const previous = this.row(tenant)?.assignmentSnapshot || [];
    const payload = assignments.map((assignment) => {
      const target = digest(normalizedAssignments([assignment])[0].target);
      const matching = previous.filter(
        (row) => digest(normalizedAssignments([row])[0].target) === target,
      );
      return {
        ...assignment,
        '@odata.type': '#microsoft.graph.deviceHealthScriptAssignment',
        ...(matching.length === 1 && typeof matching[0].id === 'string'
          ? { id: matching[0].id }
          : {}),
      };
    });
    this.save(tenant, context, { assignmentPending: true });
    await this.graph.request(
      tenant,
      `${base}/${encodeURIComponent(scriptId)}/assign`,
      'POST',
      { deviceHealthScriptAssignments: payload },
      { beforeWrite },
    );
    const live = await this.graph.list(
      tenant,
      `${base}/${encodeURIComponent(scriptId)}/assignments`,
    );
    context.guard();
    const row = this.row(tenant);
    if (
      !sameAssignments(
        live,
        assignments,
        row?.scriptId === scriptId && row.contentVerified === true,
      )
    )
      fail('The script assignments read back from Graph do not match the requested set');
    this.save(tenant, context, {
      assignmentSnapshot: assignments,
      assignmentPending: false,
      assignmentMode: context.settings.remediation.mode,
      assignmentScriptId: scriptId,
    });
    this.store.audit(
      context.actor,
      tenant.id,
      assignments.length ? 'remediation.assigned' : 'remediation.unassigned',
      {
        scriptId,
        count: assignments.length,
        contentHash: this.row(tenant)?.contentHash?.slice(0, 16),
      },
    );
  }
  reconcile(tenant, { actor = 'scheduler' } = {}) {
    if (this.pending.has(tenant.id)) return this.pending.get(tenant.id);
    const task = (async () => {
      let result;
      for (let attempt = 0; attempt < 2; attempt++) {
        const settingsRevision = revision(effectiveUpdateHealthSettings(this.store, tenant));
        result = await this.runReconcile(tenant, actor);
        if (this.stopping) break;
        try {
          this.assertConnected(tenant);
        } catch {
          break;
        }
        if (settingsRevision === revision(effectiveUpdateHealthSettings(this.store, tenant))) break;
        if (attempt === 1) return this.unassignSuperseded(tenant, actor);
        // Follow superseding settings under this lease; further edits defer to the next tick.
      }
      return result;
    })().finally(() => this.pending.delete(tenant.id));
    this.pending.set(tenant.id, task);
    return task;
  }
  async unassignSuperseded(tenant, actor) {
    const context = this.context(tenant, actor);
    // Only remove exposure: further policy edits cannot authorize activation on this exhausted lease.
    const guard = () => {
      context.identityGuard();
      if (!this.granted(tenant))
        fail('The update health scripts permission is not verified', {
          status: 403,
          permissionMissing: true,
        });
    };
    const reduction = { ...context, guard };
    try {
      if (!(await this.permission(tenant, actor)))
        return this.saveFailure(tenant, context, { status: 403, permissionMissing: true });
      const script = await this.recordedScript(tenant, reduction, true);
      if (!script) return this.status(tenant);
      const live = await this.graph.list(
        tenant,
        `${base}/${encodeURIComponent(script.id)}/assignments`,
      );
      this.save(tenant, reduction, { assignmentSnapshot: live });
      if (live.length || this.row(tenant)?.assignmentPending)
        await this.assign(tenant, reduction, script.id, []);
      this.save(tenant, reduction, {
        state: 'pending',
        detail: 'Settings changed during reconciliation; assignments are removed until a retry.',
        nextReconcileAt: new Date(this.now()).toISOString(),
      });
      return this.status(tenant);
    } catch (error) {
      return error.aborted ? this.status(tenant) : this.saveFailure(tenant, context, error);
    }
  }
  async reduceDuringBackoff(tenant, context) {
    this.save(tenant, context, {
      lastExposureReductionKey: digest([
        context.settingsRevision,
        this.publications(tenant),
        remediationScriptPackage(this.scriptFolder, context.settings.remediation.mode).contentHash,
      ]),
    });
    let script = await this.recordedScript(tenant, context, true);
    if (!script) return this.status(tenant);
    // Disabling repair must replace its executable body even while assignment retries are delayed.
    const modeChanged =
      this.row(tenant)?.assignmentMode !== context.settings.remediation.mode ||
      this.row(tenant)?.assignmentScriptId !== script.id;
    const beforeReplacement =
      context.settings.remediation.mode === 'report'
        ? await this.graph.list(tenant, `${base}/${encodeURIComponent(script.id)}/assignments`)
        : null;
    if (context.settings.remediation.mode === 'report')
      script = await this.ensureScript(tenant, context, { allowCreate: false });
    if (!script) return this.status(tenant);
    const live = await this.graph.list(
      tenant,
      `${base}/${encodeURIComponent(script.id)}/assignments`,
    );
    const desired = await this.desiredAssignments(tenant, context.settings);
    this.save(tenant, context, { assignmentSnapshot: live });
    if (
      (!sameAssignments(live, desired.assignments, this.row(tenant)?.contentVerified === true) ||
        modeChanged ||
        this.row(tenant)?.assignmentPending) &&
      reducesExposure(beforeReplacement || live, desired.assignments)
    )
      await this.assign(tenant, context, script.id, desired.assignments);
    // New publication and any exposure increase still wait for the saved deadline.
    return this.status(tenant);
  }
  async runReconcile(tenant, actor) {
    const context = this.context(tenant, actor),
      at = new Date(this.now()).toISOString();
    try {
      const prior = this.row(tenant);
      if (
        context.settings.remediation.mode === 'off' &&
        !prior?.scriptId &&
        !prior?.assignmentSnapshot?.length &&
        !prior?.assignmentPending
      ) {
        this.save(
          tenant,
          { ...context, guard: context.localGuard },
          {
            state: 'inactive',
            detail: 'Update health scripts are off.',
            blockedReason: null,
            failureCount: 0,
            backoffUntil: null,
            lastReconciledAt: at,
            nextReconcileAt: new Date(this.now() + remediationLimits.reconcileMs).toISOString(),
            applicationSignature: digest(this.publications(tenant)),
          },
        );
        return this.status(tenant);
      }
      if (!(await this.permission(tenant, actor)))
        return this.saveFailure(tenant, context, { status: 403, permissionMissing: true });
      context.guard();
      if (context.settings.remediation.mode === 'off') await this.recoverCreation(tenant, context);
      const old = this.row(tenant);
      const off = context.settings.remediation.mode === 'off';
      if (old?.backoffUntil && this.now() < Date.parse(old.backoffUntil) && !off)
        return await this.reduceDuringBackoff(tenant, context);
      const script = off
        ? await this.recordedScript(tenant, context, true)
        : await this.ensureScript(tenant, context);
      context.guard();
      if (script && !off && !matchesPackage(script))
        fail('The recorded package identity no longer matches', {
          blockedReason: 'package-identity-changed',
        });
      const desired = await this.desiredAssignments(tenant, context.settings);
      const live = script
        ? await this.graph.list(tenant, `${base}/${encodeURIComponent(script.id)}/assignments`)
        : [];
      context.guard();
      // Persist the live set before assigning: an uncertain replacement must remain visible as an error.
      this.save(tenant, context, { assignmentSnapshot: live });
      const modeChanged =
        old?.assignmentMode !== context.settings.remediation.mode ||
        old?.assignmentScriptId !== script?.id;
      if (
        script &&
        (!sameAssignments(live, desired.assignments, this.row(tenant)?.contentVerified === true) ||
          modeChanged ||
          old?.assignmentPending)
      )
        await this.assign(tenant, context, script.id, desired.assignments);
      this.save(tenant, context, {
        state: off ? 'inactive' : 'active',
        detail:
          desired.note ||
          (off
            ? 'Update health scripts are off.'
            : 'Update health scripts are published and assignments are verified.'),
        blockedReason: null,
        failureCount: 0,
        backoffUntil: null,
        lastReconciledAt: at,
        nextReconcileAt: new Date(this.now() + remediationLimits.reconcileMs).toISOString(),
        assignmentSnapshot: desired.assignments,
        assignmentPending: false,
        assignmentMode: context.settings.remediation.mode,
        assignmentScriptId: script?.id || null,
        applicationIds: this.publications(tenant).slice(0, remediationLimits.applications),
        applicationSignature: digest(this.publications(tenant)),
        requiredSignature: desired.signature,
      });
      return this.status(tenant);
    } catch (error) {
      if (error.aborted) return this.status(tenant);
      return this.saveFailure(tenant, context, error);
    }
  }
  saveFailure(tenant, context, error) {
    const live = this.store.get('tenant', tenant.id);
    if (
      this.stopping ||
      live?.directoryId !== tenant.directoryId ||
      live?.connectionStatus !== 'connected' ||
      connectionFingerprint(live) !== connectionFingerprint(tenant) ||
      revision(effectiveUpdateHealthSettings(this.store, tenant)) !== context.settingsRevision
    )
      return this.status(tenant);
    const message = safeMessage(error),
      old = this.row(tenant),
      at = new Date(this.now()).toISOString();
    let state = 'error',
      blockedReason = error.blockedReason || null;
    if ([400, 403].includes(error.status) && /licen[cs]/i.test(message))
      blockedReason = 'license-required';
    else if (error.status === 400 && /approval/i.test(message)) blockedReason = 'approval-required';
    else if (error.status === 404) blockedReason = 'endpoint-unavailable';
    else if (error.status === 400) blockedReason = 'invalid-request';
    if (blockedReason) state = 'blocked';
    else if (error.status === 403) state = 'needs-permission';
    const failureCount = state === 'error' ? (old?.failureCount || 0) + 1 : 0;
    const next =
      this.now() +
      (state === 'error'
        ? Math.min(
            remediationLimits.maxBackoffMs,
            remediationLimits.backoffMs * 2 ** Math.min(failureCount - 1, 10),
          )
        : remediationLimits.reconcileMs);
    this.store.put('remediationState', {
      ...old,
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      settingsRevision: context.settingsRevision,
      applicationSignature: digest(this.publications(tenant)),
      state,
      detail:
        state === 'needs-permission'
          ? 'Grant the update health scripts permission to activate this package.'
          : message || 'Update health scripts could not be reconciled.',
      blockedReason,
      failureCount,
      statusChangedAt: state !== old?.state ? at : old.statusChangedAt,
      lastReconciledAt: at,
      nextReconcileAt: new Date(next).toISOString(),
      backoffUntil: state === 'error' ? new Date(next).toISOString() : null,
    });
    if (state !== old?.state)
      this.store.audit(context.actor, tenant.id, 'remediation.status.changed', {
        state,
        reason: blockedReason,
      });
    // A Graph refusal invalidates previously displayed consent until a fresh read verifies it.
    if (state === 'needs-permission' && !error.permissionMissing) {
      const checked = this.permissions.latest(tenant.id);
      if (checked)
        this.store.put('permissionCheck', {
          ...checked,
          error: 'Update health scripts permission needs a fresh check',
        });
    }
    return this.status(tenant);
  }
  collect(tenant) {
    if (this.collecting.has(tenant.id)) return this.collecting.get(tenant.id);
    const task = this.runCollect(tenant).finally(() => this.collecting.delete(tenant.id));
    this.collecting.set(tenant.id, task);
    return task;
  }
  async runCollect(tenant) {
    const row = this.row(tenant);
    if (
      this.status(tenant).state !== 'active' ||
      !row?.scriptId ||
      this.stopping ||
      this.now() - Date.parse(row.lastCollectionAttemptAt) < remediationLimits.collectMs
    )
      return this.status(tenant);
    const context = this.context(tenant),
      at = new Date(this.now()).toISOString();
    try {
      this.save(tenant, context, { lastCollectionAttemptAt: at });
      const runSummary = await this.graph.request(
        tenant,
        `${base}/${encodeURIComponent(row.scriptId)}/runSummary`,
      );
      const summary = Object.fromEntries(
        Object.entries(runSummary).filter(
          ([key, value]) =>
            /^[a-zA-Z]+Count$/.test(key) &&
            typeof value === 'number' &&
            Number.isSafeInteger(value) &&
            value >= 0,
        ),
      );
      let path = `${base}/${encodeURIComponent(row.scriptId)}/deviceRunStates?$expand=managedDevice($select=id,azureADDeviceId,deviceName)`;
      let identityAvailable = true,
        pages = 0,
        states = 0,
        parsed = 0,
        unparseable = 0,
        markerless = 0,
        failedMarkerDevices = 0,
        rejectedMarkers = 0,
        omittedMarkers = 0,
        badMarkers = 0,
        latestRunAt = null;
      const seenPages = new Set(),
        records = new Map();
      while (path && pages < remediationLimits.pages && states < remediationLimits.states) {
        if (seenPages.has(path)) fail('Graph returned a repeated device result page');
        let data;
        try {
          data = await this.graph.request(tenant, path);
        } catch (error) {
          if (pages !== 0 || !identityAvailable || error.status !== 400) throw error;
          identityAvailable = false;
          path = `${base}/${encodeURIComponent(row.scriptId)}/deviceRunStates`;
          data = await this.graph.request(tenant, path);
        }
        seenPages.add(path);
        context.guard();
        if (!Array.isArray(data.value)) fail('Graph returned an invalid device result collection');
        pages++;
        const room = remediationLimits.states - states;
        for (const state of data.value.slice(0, room)) {
          states++;
          const ranAt = state.lastStateUpdateDateTime;
          if (
            validRemediationTime(ranAt) &&
            Date.parse(ranAt) <= this.now() + 300000 &&
            !(Date.parse(latestRunAt) >= Date.parse(ranAt))
          )
            latestRunAt = ranAt;
          const pre = parseRemediationOutput(state.preRemediationDetectionScriptOutput);
          const post = state.postRemediationDetectionScriptOutput
            ? parseRemediationOutput(state.postRemediationDetectionScriptOutput)
            : null;
          if (!pre && !post) {
            unparseable++;
            const deviceId = identityAvailable && state.managedDevice?.id;
            const existing =
              typeof deviceId === 'string' &&
              this.store.get('remediationEvidence', tenant.id + ':' + deviceId, tenant.id);
            if (existing?.directoryId === tenant.directoryId)
              records.set(existing.id, {
                ...existing,
                collectedAt: at,
                // The device ran the script, even though its output cannot be read.
                ...(validRemediationTime(state.lastStateUpdateDateTime)
                  ? { lastContactAt: state.lastStateUpdateDateTime }
                  : {}),
              });
            continue;
          }
          if (state.postRemediationDetectionScriptOutput && !post) unparseable++;
          parsed++;
          const output = post || pre;
          rejectedMarkers += output.rejectedMarkers;
          omittedMarkers += output.omitted;
          badMarkers += output.bad;
          if (!output.markers.length) markerless++;
          if (
            [pre, post].some((o) => o?.markers.some((m) => m.state === 'failed' && !isWaiting(m)))
          )
            failedMarkerDevices++;
          const device = identityAvailable ? state.managedDevice : null;
          if (
            typeof device?.id !== 'string' ||
            !device.id ||
            device.id.length > 200 ||
            /[\x00-\x1f]/.test(device.id)
          )
            continue;
          const id = tenant.id + ':' + device.id;
          const saved = records.get(id) || this.store.get('remediationEvidence', id, tenant.id);
          const old = saved?.directoryId === tenant.directoryId ? saved : null;
          if (
            !old &&
            ![pre, post].some(
              (o) =>
                o?.waits.length || o?.markers.some((m) => m.state === 'failed' && !isWaiting(m)),
            )
          )
            continue;
          const stateAt = validRemediationTime(state.lastStateUpdateDateTime)
            ? state.lastStateUpdateDateTime
            : null;
          let evidence = old;
          for (const report of [pre, post].filter(Boolean)) {
            const observedAt = report.at || stateAt;
            if (observedAt && Date.parse(observedAt) <= this.now() + 300000)
              evidence = remediationObservation(evidence, report, observedAt);
          }
          if (!evidence) continue;
          records.set(id, {
            ...evidence,
            id,
            tenantId: tenant.id,
            directoryId: tenant.directoryId,
            managedDeviceId: device.id,
            azureADDeviceId:
              typeof device.azureADDeviceId === 'string'
                ? device.azureADDeviceId.slice(0, 200)
                : null,
            deviceName:
              typeof device.deviceName === 'string'
                ? device.deviceName.replace(/[\x00-\x1f]/g, '').slice(0, 200)
                : null,
            detectionState: [
              'unknown',
              'success',
              'fail',
              'scriptError',
              'pending',
              'notApplicable',
            ].includes(state.detectionState)
              ? state.detectionState
              : 'unknown',
            remediationState: [
              'unknown',
              'skipped',
              'success',
              'remediationFailed',
              'scriptError',
            ].includes(state.remediationState)
              ? state.remediationState
              : 'unknown',
            lastStateUpdateAt: stateAt,
            markersAt: evidence.history.at(-1)?.at || null,
            collectedAt: at,
          });
        }
        if (data.value.length > room) {
          path = 'truncated';
          break;
        }
        path = data['@odata.nextLink'];
      }
      context.guard();
      this.store.transaction(() => {
        for (const evidence of records.values()) this.store.put('remediationEvidence', evidence);
        for (const evidence of this.store.all('remediationEvidence', tenant.id))
          if (
            evidence.directoryId === tenant.directoryId &&
            this.now() - Date.parse(evidence.collectedAt) >
              remediationEvidenceLimits.retentionDays * 86400000
          )
            this.store.remove('remediationEvidence', evidence.id);
        // Anonymous outcome keys retain the 30-day counts beyond the 14-day device-record lifetime.
        const ledger = { ...this.row(tenant)?.effectivenessObservations };
        for (const evidence of records.values())
          for (const [markerId, outcome] of Object.entries(evidence.outcomes || {}))
            ledger[digest([evidence.managedDeviceId, markerId])] = outcome;
        const entries = Object.entries(ledger).filter(
          ([, o]) =>
            Date.parse(o.recoveredAt || o.attemptedAt) >=
            this.now() - remediationEvidenceLimits.windowDays * 86400000,
        );
        const effectivenessObservations = Object.fromEntries(
          entries.slice(-remediationLimits.effectivenessPairs),
        );
        this.save(tenant, context, {
          summary: {
            ...summary,
            states,
            pages,
            parsed,
            unparseable,
            markerless,
            failedMarkerDevices,
            rejectedMarkers,
            omittedMarkers,
            badMarkers,
            latestRunAt,
            collectedAt: at,
            truncated: !!path,
            identityAvailable,
          },
          effectivenessObservations,
          effectiveness: {
            ...remediationEffectiveness([{ outcomes: effectivenessObservations }], this.now()),
            truncated: entries.length > remediationLimits.effectivenessPairs,
          },
        });
      });
      this.updateHealth?.evaluate(tenant);
      return this.status(tenant);
    } catch (error) {
      if (error.aborted) return this.status(tenant);
      return this.saveFailure(tenant, context, error);
    }
  }
  async tick() {
    if (this.stopping || this.ticking) return;
    this.ticking = true;
    const audit = (tenantId, error) => {
      try {
        this.store.audit('scheduler', tenantId, 'remediation.tick.failed', {
          message: safeMessage(error),
        });
      } catch {
        /* Store closed during shutdown. */
      }
    };
    try {
      const tenants = this.store.all('tenant').filter((t) => t.directoryId);
      const ids = new Set(tenants.map((t) => t.id));
      for (const id of this.retentionChecks.keys())
        if (!ids.has(id)) this.retentionChecks.delete(id);
      let processed = 0;
      const start = this.cursor;
      for (let n = 0; n < tenants.length && processed < remediationLimits.customersPerTick; n++) {
        const index = (start + n) % tenants.length,
          tenant = tenants[index];
        if (this.pending.has(tenant.id) || this.collecting.has(tenant.id)) continue;
        const row = this.row(tenant),
          settings = effectiveUpdateHealthSettings(this.store, tenant);
        const delayed = row?.backoffUntil && Date.parse(row.backoffUntil) > this.now();
        const connected = tenant.connectionStatus === 'connected';
        const retentionDue =
          !this.retentionChecks.has(tenant.id) ||
          this.now() - this.retentionChecks.get(tenant.id) >= remediationLimits.retentionMs;
        let ids;
        try {
          ids = this.publications(tenant);
        } catch {
          ids = null;
        }
        // Missing mode metadata must not turn a refused assignment into a retry on every tick.
        const modeRetryDue =
          !['blocked', 'needs-permission', 'error'].includes(row?.state) ||
          this.now() >= Date.parse(row?.nextReconcileAt || 0);
        const changed =
          !row ||
          row.settingsRevision !== revision(settings) ||
          digest(ids) !== row.applicationSignature ||
          (modeRetryDue &&
            ((settings.remediation.mode !== 'off' &&
              row.scriptId &&
              (!row.executionMode ||
                !row.assignmentMode ||
                row.assignmentScriptId !== row.scriptId)) ||
              (settings.remediation.mode === 'report' && row.executionMode !== 'report'))) ||
          // A legacy Report-only row still gets one exposure reduction during error back-off.
          (delayed &&
            settings.remediation.mode === 'report' &&
            row.executionMode !== 'report' &&
            row.lastExposureReductionKey !==
              digest([
                revision(settings),
                ids,
                remediationScriptPackage(this.scriptFolder, settings.remediation.mode).contentHash,
              ])) ||
          (row.state === 'active' &&
            row.contentHash &&
            row.contentHash !==
              remediationScriptPackage(this.scriptFolder, settings.remediation.mode).contentHash);
        const due =
          connected &&
          (!delayed ||
            settings.remediation.mode === 'off' ||
            (changed &&
              row?.scriptId &&
              row.lastExposureReductionKey !==
                digest([
                  revision(settings),
                  ids,
                  remediationScriptPackage(this.scriptFolder, settings.remediation.mode)
                    .contentHash,
                ]))) &&
          (changed ||
            (settings.remediation.mode === 'off' &&
              (row.assignmentSnapshot?.length || row.assignmentPending)) ||
            this.now() >= Date.parse(row?.nextReconcileAt || 0));
        const check =
          connected &&
          !delayed &&
          this.status(tenant).state === 'active' &&
          this.now() -
            Date.parse(
              row?.lastTargetCheckAttemptAt || row?.lastTargetCheckAt || row?.lastReconciledAt,
            ) >=
            remediationLimits.collectMs;
        const collectDue =
          connected &&
          !delayed &&
          this.status(tenant).state === 'active' &&
          (!row?.lastCollectionAttemptAt ||
            this.now() - Date.parse(row.lastCollectionAttemptAt) >= remediationLimits.collectMs);
        if (!due && !check && !collectDue && !retentionDue) continue;
        processed++;
        try {
          if (retentionDue) {
            for (const evidence of this.store.all('remediationEvidence', tenant.id))
              if (
                this.now() - Date.parse(evidence.collectedAt) >
                remediationEvidenceLimits.retentionDays * 86400000
              )
                this.store.remove('remediationEvidence', evidence.id);
            this.retentionChecks.set(tenant.id, this.now());
          }
          if (due) await this.reconcile(tenant);
          else if (check) {
            const context = this.context(tenant);
            try {
              this.save(tenant, context, {
                lastTargetCheckAttemptAt: new Date(this.now()).toISOString(),
              });
              const desired = await this.desiredAssignments(tenant, settings);
              if (desired.signature !== row.requiredSignature) await this.reconcile(tenant);
              else
                this.save(tenant, context, {
                  lastTargetCheckAt: new Date(this.now()).toISOString(),
                });
            } catch (error) {
              if (!error.aborted) this.saveFailure(tenant, context, error);
              throw error;
            }
          }
          if (connected && !delayed) await this.collect(tenant);
        } catch (error) {
          audit(tenant.id, error);
        }
        this.cursor = (index + 1) % tenants.length;
      }
    } catch (error) {
      audit('', error);
    } finally {
      this.ticking = false;
    }
  }
  scripts(tenant = null) {
    const row = tenant && this.row(tenant);
    const mode =
      tenant &&
      (row?.executionMode ||
        (row?.scriptId
          ? row.contentHash === remediationScriptPackage(this.scriptFolder, 'report').contentHash
            ? 'report'
            : 'repair'
          : effectiveUpdateHealthSettings(this.store, tenant).remediation.mode));
    const pack = remediationScriptPackage(this.scriptFolder, mode);
    return pack.scripts.map(({ name, sha256, text }) => ({ name, sha256, text }));
  }
  async remove(tenant, name, { actor = 'scheduler' } = {}) {
    const live = this.store.get('tenant', tenant.id);
    if (typeof name !== 'string' || !name || name !== tenant.name || name !== live?.name)
      fail('Repeat the exact customer name to remove the package', { status: 400 });
    if (effectiveUpdateHealthSettings(this.store, tenant).remediation.mode !== 'off')
      fail('Turn Remediations off before removing the package', { status: 409 });
    // Share the customer lease with reconciliation; a delete cannot race publication or assignment.
    if (this.pending.has(tenant.id)) await this.pending.get(tenant.id);
    if (this.collecting.has(tenant.id)) await this.collecting.get(tenant.id);
    if (this.pending.has(tenant.id)) return this.remove(tenant, name, { actor });
    const task = this.runRemove(tenant, actor).finally(() => this.pending.delete(tenant.id));
    this.pending.set(tenant.id, task);
    return task;
  }
  async runRemove(tenant, actor) {
    const context = this.context(tenant, actor);
    if (context.settings.remediation.mode !== 'off')
      fail('Turn Remediations off before removing the package', { status: 409 });
    let row = this.row(tenant);
    if (!row?.scriptId && validCreationIntent(row, tenant.directoryId)) {
      if (!(await this.permission(tenant, actor)))
        return this.saveFailure(tenant, context, { status: 403, permissionMissing: true });
      await this.recoverCreation(tenant, context);
      row = this.row(tenant);
    }
    if (!row?.scriptId) return this.status(tenant);
    if (!row.platformCreated || (!row.creationIntent && !row.creationResponse))
      fail('Only a package created by this platform can be removed', { status: 409 });
    if (!(await this.permission(tenant, actor)))
      return this.saveFailure(tenant, context, { status: 403, permissionMissing: true });
    context.guard();
    const scriptId = row.scriptId;
    const guard = async () => {
      context.guard();
      const recorded = this.row(tenant);
      if (!recorded?.platformCreated || recorded.scriptId !== scriptId)
        fail('Package ownership changed', { aborted: true });
      const script = await this.graph.request(tenant, `${base}/${encodeURIComponent(scriptId)}`);
      context.guard();
      if (script.id !== scriptId || !matchesPackage(script))
        fail('The recorded package identity no longer matches', { status: 409, refused: true });
      if (!ownsPackage(recorded, script, tenant.directoryId))
        fail('Only a package created by this platform can be removed', {
          status: 409,
          refused: true,
        });
    };
    let deleteAttempted = false;
    try {
      await guard();
      const assignments = await this.graph.list(
        tenant,
        `${base}/${encodeURIComponent(scriptId)}/assignments`,
      );
      if (assignments.length) await this.assign(tenant, context, scriptId, [], guard);
      deleteAttempted = true;
      await this.graph.request(
        tenant,
        `${base}/${encodeURIComponent(scriptId)}`,
        'DELETE',
        undefined,
        { beforeWrite: guard },
      );
    } catch (error) {
      if (error.aborted || error.refused) throw error;
      let absent = false;
      if (deleteAttempted && error.status !== 403) {
        context.guard();
        try {
          await this.graph.request(tenant, `${base}/${encodeURIComponent(scriptId)}`);
        } catch (readError) {
          absent = readError.status === 404;
        }
      }
      if (!absent) return this.saveFailure(tenant, context, error);
    }
    context.guard();
    this.save(tenant, context, {
      scriptId: null,
      platformCreated: false,
      creationIntent: null,
      creationResponse: null,
      contentHash: null,
      contentVerified: null,
      executionMode: null,
      assignmentMode: null,
      assignmentScriptId: null,
      assignmentSnapshot: [],
      assignmentPending: false,
      state: 'inactive',
      detail: 'Update health scripts are off.',
      blockedReason: null,
      backoffUntil: null,
      failureCount: 0,
    });
    // The explicit removal also clears the console's device evidence and anonymous outcome ledger.
    for (const evidence of this.store.all('remediationEvidence', tenant.id))
      if (evidence.directoryId === tenant.directoryId)
        this.store.remove('remediationEvidence', evidence.id);
    this.save(tenant, context, {
      summary: null,
      effectiveness: null,
      effectivenessObservations: null,
    });
    this.store.audit(actor, tenant.id, 'remediation.removed', {
      scriptId,
      contentHash: row.contentHash?.slice(0, 16),
    });
    return this.status(tenant);
  }
}

export function registerRemediations(scoped, { remediations, adminOnly }) {
  scoped.get('/remediations/status', (req, res) => res.json(remediations.status(req.tenant)));
  scoped.post('/remediations/reconcile', adminOnly, async (req, res) => {
    remediations.store.audit(req.user.id, req.tenant.id, 'remediation.reconcile.requested');
    res.json(await remediations.reconcile(req.tenant, { actor: req.user.id }));
  });
  scoped.get('/remediations/scripts', (req, res) => {
    if (!['admin', 'operator'].includes(req.user.role))
      return res.status(403).json({ error: 'Only operators and administrators can view scripts' });
    res.json({ scripts: remediations.scripts(req.tenant) });
  });
  scoped.post('/remediations/remove', adminOnly, async (req, res) =>
    res.json(await remediations.remove(req.tenant, req.body?.customerName, { actor: req.user.id })),
  );
}
import { isWaiting } from './reporting-summary.js';
