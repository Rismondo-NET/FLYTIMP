import { Graph } from '../server/graph.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
// The Intune staging and publication cmdlets upload the exact applicability script bytes.
export const fixtureUpdateRequirement = (scriptBytes, runAsAccount = 'system') => ({
  '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptRequirement',
  displayName: 'Older application version installed',
  enforceSignatureCheck: false,
  operator: 'equal',
  detectionType: 'boolean',
  detectionValue: 'true',
  runAsAccount,
  runAs32Bit: false,
  scriptContent: scriptBytes.toString('base64'),
});

export function fixturePublicationScripts(build = {}, updatesOnly = false) {
  const detection = build.detectionPath
    ? readFileSync(build.detectionPath)
    : Buffer.from('detection');
  const requirement = build.requirementPath
    ? readFileSync(build.requirementPath)
    : Buffer.from('requirement');
  const signed = !!build.codeSigning?.enabled;
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  return {
    hashes: { detectionSha256: digest(detection), requirementSha256: digest(requirement) },
    rules: {
      detectionRules: [
        {
          '@odata.type': '#microsoft.graph.win32LobAppPowerShellScriptDetection',
          runAs32Bit: false,
          enforceSignatureCheck: signed,
          scriptContent: detection.toString('base64'),
        },
      ],
      requirementRules: updatesOnly
        ? [
            {
              ...fixtureUpdateRequirement(requirement, build.installationPlan?.context),
              enforceSignatureCheck: signed,
            },
          ]
        : [],
    },
  };
}

export class FakeDeploymentGraph extends Graph {
  constructor() {
    super('.', null);
    this.appsByTenant = new Map();
    this.relations = new Map();
    this.assignments = new Map();
    this.writes = [];
    this.failGroup = null;
  }
  add(tenant, id = randomUUID(), name = 'Test app') {
    const app = {
      id,
      displayName: name,
      publisher: 'Test publisher',
      displayVersion: '1.0',
      '@odata.type': '#microsoft.graph.win32LobApp',
      publishingState: 'published',
      requirementRules: [],
      installExperience: { runAsAccount: 'system' },
    };
    this.appsByTenant.set(tenant + ':' + id, app);
    return app;
  }
  async validateGroups(_tenant, ids) {
    if (ids.includes('bad')) throw Error('Group not found');
  }
  async request(tenant, path, method = 'GET', body, options = {}) {
    if (method !== 'GET') await options.beforeWrite?.();
    const url = new URL(
        path.startsWith('https:') ? path : 'https://graph.microsoft.com/v1.0' + path,
      ),
      parts = url.pathname.split('/'),
      index = parts.indexOf('mobileApps'),
      id = parts[index + 1],
      action = parts[index + 2],
      key = tenant.id + ':' + id;
    const assignmentCheck = this.guardAssignmentWrite(tenant, url.pathname, method);
    if (assignmentCheck) await assignmentCheck;
    if (method !== 'GET') await options.afterAssignmentGuard?.();
    if (!id)
      return {
        value: [...this.appsByTenant.entries()]
          .filter(([k]) => k.startsWith(tenant.id + ':'))
          .map(([, a]) => a),
      };
    if (!this.appsByTenant.has(key))
      throw Object.assign(Error('App not found in this tenant'), { status: 404 });
    if (!action) {
      if (method === 'PATCH') {
        if (
          ['installExperience', 'returnCodes', 'allowAvailableUninstall'].some((k) => k in body) &&
          body['@odata.type'] !== this.appsByTenant.get(key)['@odata.type']
        )
          throw Object.assign(
            Error(
              'Graph 400: ModelValidationFailure - Exception has been thrown by the target of an invocation.',
            ),
            { status: 400 },
          );
        Object.assign(this.appsByTenant.get(key), body);
        this.writes.push({ tenant: tenant.id, id, method, body });
      }
      return this.appsByTenant.get(key);
    }
    if (action === 'relationships') return { value: this.relations.get(key) || [] };
    if (action === 'updateRelationships') {
      this.writes.push({ tenant: tenant.id, id, body });
      this.relations.set(
        key,
        body.relationships.map((r) => ({ ...r, sourceId: id, targetType: 'child' })),
      );
      return {};
    }
    if (action === 'assignments') {
      const rows = this.assignments.get(key) || [];
      const assignmentId = decodeURIComponent(parts[index + 3] || '');
      if (assignmentId) {
        const old = rows.find((a) => a.id === assignmentId);
        if (!old) throw Object.assign(Error('Assignment not found'), { status: 404 });
        if (method === 'PATCH') Object.assign(old, body);
        if (method === 'DELETE')
          this.assignments.set(
            key,
            rows.filter((a) => a.id !== assignmentId),
          );
        this.writes.push({ tenant: tenant.id, id, assignmentId, method, body });
        return method === 'DELETE' ? {} : old;
      }
      if (method === 'GET') return { value: rows };
      if (body.target.groupId === this.failGroup) throw Error('Transient assignment failure');
      options.onDispatch?.();
      const result = { ...body, id: randomUUID() };
      rows.push(result);
      this.assignments.set(key, rows);
      this.writes.push({ tenant: tenant.id, id, body });
      return result;
    }
    throw Error('Unexpected Graph path ' + path);
  }
}
