import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Graph } from '../server/graph.js';
import { fakeGraphWrite } from './fake-graph-write.js';

export class FakeRemediationsGraph extends Graph {
  constructor() {
    super('.', null);
    this.scripts = new Map();
    this.assignments = new Map();
    this.appAssignments = new Map();
    this.writes = [];
    this.reads = [];
    this.validatedGroups = [];
    this.hook = null;
    this.failure = null;
    this.lostCreate = false;
    this.assignmentMismatch = false;
    this.summary = {};
    this.states = [];
    this.expandUnsupported = false;
    this.omitListContent = false;
    this.omitItemContent = false;
  }
  scriptView(script, omitContent) {
    const view = structuredClone(script);
    if (omitContent) {
      delete view.detectionScriptContent;
      delete view.remediationScriptContent;
    }
    return view;
  }
  add(tenant, fields = {}) {
    const script = {
      id: randomUUID(),
      displayName: 'FLYTIMP update health',
      publisher: 'FLYTIMP',
      isGlobalScript: false,
      runAsAccount: 'system',
      runAs32Bit: false,
      enforceSignatureCheck: false,
      roleScopeTagIds: ['0'],
      ...fields,
    };
    this.scripts.set(tenant.id + ':' + script.id, script);
    return script;
  }
  async validateGroups(_tenant, ids) {
    this.validatedGroups.push(...ids);
  }
  async request(tenant, path, method = 'GET', body, options = {}) {
    if (this.hook) await this.hook({ tenant, path, method, body, options });
    if (method === 'GET') {
      this.reads.push(path);
      return this.serve(tenant, path, method, body);
    }
    assert.equal(typeof options.beforeWrite, 'function', 'Every Graph write must carry a guard');
    return fakeGraphWrite(this, tenant, path, method, options, () => {
      this.writes.push({ tenant: tenant.id, path, method, body, beforeWrite: options.beforeWrite });
      return this.serve(tenant, path, method, body);
    });
  }
  async serve(tenant, path, method, body) {
    const url = new URL(
      path.startsWith('https:') ? path : 'https://graph.microsoft.com/v1.0' + path,
    );
    if (this.failure) throw this.failure;
    if (url.pathname.includes('/mobileApps/'))
      return {
        value: this.appAssignments.get(decodeURIComponent(url.pathname.split('/')[4])) || [],
      };
    assert.ok(url.pathname.startsWith('/beta/deviceManagement/deviceHealthScripts'));
    const [, id, action] = url.pathname.split('/deviceHealthScripts')[1].split('/');
    const key = tenant.id + ':' + id;
    if (!id) {
      if (method === 'GET')
        return {
          value: [...this.scripts.entries()]
            .filter(([k]) => k.startsWith(tenant.id + ':'))
            .map(([, v]) => this.scriptView(v, this.omitListContent)),
        };
      const script = this.add(tenant, body);
      if (this.lostCreate) {
        this.lostCreate = false;
        throw Error('Connection lost after create');
      }
      return script;
    }
    if (!this.scripts.has(key)) throw Object.assign(Error('Script not found'), { status: 404 });
    if (!action) {
      if (method === 'PATCH') Object.assign(this.scripts.get(key), body);
      if (method === 'DELETE') {
        this.scripts.delete(key);
        return {};
      }
      return this.scriptView(this.scripts.get(key), method === 'GET' && this.omitItemContent);
    }
    if (action === 'assignments')
      return { value: structuredClone(this.assignments.get(key) || []) };
    if (action === 'assign') {
      if (!this.assignmentMismatch)
        this.assignments.set(key, structuredClone(body.deviceHealthScriptAssignments));
      return {};
    }
    if (action === 'runSummary') return this.summary;
    if (action === 'deviceRunStates') {
      if (this.expandUnsupported && url.searchParams.has('$expand'))
        throw Object.assign(Error('Expand unsupported'), { status: 400 });
      return { value: this.states };
    }
    throw Error('Unexpected fake Graph path: ' + path);
  }
}
