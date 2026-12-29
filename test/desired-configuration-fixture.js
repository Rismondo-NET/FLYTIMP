import { randomUUID } from 'node:crypto';
import { Store } from '../server/store.js';
import { Graph } from '../server/graph.js';
import { Deployment } from '../server/deployment.js';
import { DesiredConfiguration } from '../server/desired-configuration.js';
import { IntuneConfiguration } from '../server/intune-configuration.js';
import { AssignmentControls, defaultReturnCodes } from '../server/assignment-controls.js';
import { recipeSchema, defaults } from '../server/domain.js';
import { fakeGraphWrite } from './fake-graph-write.js';

export class DesiredFixtureGraph extends Graph {
  constructor() {
    super('.', null);
    this.apps = new Map();
    this.assignments = new Map();
    this.relationships = new Map();
    this.categories = new Map([
      ['category-one', { id: 'category-one', displayName: 'Category one' }],
      ['category-other', { id: 'category-other', displayName: 'Unrelated category' }],
    ]);
    this.tags = new Map([
      ['0', { id: '0', displayName: 'Default' }],
      ['7', { id: '7', displayName: 'Engineering' }],
      ['8', { id: '8', displayName: 'External tag' }],
    ]);
    this.profiles = new Map([
      [
        'esp-one',
        {
          id: 'esp-one',
          displayName: 'Engineering ESP',
          '@odata.type': '#microsoft.graph.windows10EnrollmentCompletionPageConfiguration',
          showInstallationProgress: true,
          selectedMobileAppIds: ['unrelated-app'],
          version: 1,
        },
      ],
    ]);
    this.appCategories = new Map();
    this.writes = [];
    this.failAfterWrite = 0;
    this.permissions = new Set();
    this.beforeMutation = null;
    this.afterRead = null;
  }
  async validateGroups(_tenant, ids) {
    for (const id of ids) if (!/^[a-f0-9-]{36}$/i.test(id)) throw Error('Unknown fixture group');
  }
  async request(tenant, path, method = 'GET', body, options = {}) {
    const bits = new URL(
      path.startsWith('https:') ? path : 'https://graph.microsoft.com/v1.0' + path,
    ).pathname
      .replace(/^\/(beta|v1.0)\//, '')
      .split('/')
      .map(decodeURIComponent);
    if (this.permissions.has(bits[1]) || this.permissions.has(bits[3]))
      throw Object.assign(Error('Permission denied'), { status: 403 });
    if (method === 'GET') return this.serve(tenant, path, method, body, options);
    await this.beforeMutation?.({ tenant, path, method, body });
    return fakeGraphWrite(this, tenant, path, method, options, () =>
      this.serve(tenant, path, method, body, options),
    );
  }
  async serve(tenant, path, method, body, options) {
    const url = new URL(
        path.startsWith('https:') ? path : 'https://graph.microsoft.com/v1.0' + path,
      ),
      bits = url.pathname
        .replace(/^\/(beta|v1.0)\//, '')
        .split('/')
        .map(decodeURIComponent),
      collection = bits[1],
      id = bits[2],
      action = bits[3];
    const missing = () => {
      throw Object.assign(Error('Resource missing'), { status: 404 });
    };
    let result;
    if (bits[0] === 'groups') result = { value: [] };
    else if (collection === 'mobileApps' && !id)
      result = {
        value: [...this.apps.entries()]
          .filter(([key]) => key.startsWith(tenant.id + ':'))
          .map(([, app]) => app),
      };
    else if (collection === 'roleScopeTags')
      result = id ? this.tags.get(id) : { value: [...this.tags.values()] };
    else if (collection === 'assignmentFilters')
      result = { id, platform: 'windows10AndLater', assignmentFilterManagementType: 'devices' };
    else if (collection === 'mobileAppCategories')
      result = id ? this.categories.get(id) : { value: [...this.categories.values()] };
    else if (collection === 'deviceEnrollmentConfigurations') {
      const row = this.profiles.get(id);
      if (method === 'PATCH') {
        if (!row) missing();
        if (body['@odata.type'] !== row['@odata.type'])
          throw Object.assign(
            Error(
              'Graph 400: ModelValidationFailure - Exception has been thrown by the target of an invocation.',
            ),
            { status: 400 },
          );
        Object.assign(row, structuredClone(body), { version: row.version + 1 });
      }
      result = id ? row : { value: [...this.profiles.values()] };
    } else if (collection === 'mobileApps') {
      const key = tenant.id + ':' + id,
        app = this.apps.get(key);
      if (!app) missing();
      if (!action) {
        if (method === 'PATCH') {
          if (
            ['installExperience', 'returnCodes', 'allowAvailableUninstall'].some(
              (k) => k in body,
            ) &&
            body['@odata.type'] !== app['@odata.type']
          )
            throw Object.assign(
              Error(
                'Graph 400: ModelValidationFailure - Exception has been thrown by the target of an invocation.',
              ),
              { status: 400 },
            );
          Object.assign(app, structuredClone(body));
        }
        result = app;
      } else if (action === 'assignments') {
        const rows = this.assignments.get(key) || [],
          assignmentId = bits[4];
        if (method === 'GET') result = { value: rows };
        else if (method === 'POST') {
          result = { id: randomUUID(), ...structuredClone(body) };
          rows.push(result);
          this.assignments.set(key, rows);
        } else if (method === 'PATCH') {
          result = rows.find((r) => r.id === assignmentId);
          if (!result) missing();
          Object.assign(result, structuredClone(body));
        } else if (method === 'DELETE') {
          this.assignments.set(
            key,
            rows.filter((r) => r.id !== assignmentId),
          );
          result = {};
        }
      } else if (action === 'relationships') result = { value: this.relationships.get(key) || [] };
      else if (action === 'updateRelationships') {
        this.relationships.set(
          key,
          body.relationships.map((r) => ({ ...r, sourceId: id, targetType: 'child' })),
        );
        result = {};
      } else if (action === 'categories') {
        let rows = this.appCategories.get(key) || [];
        if (method === 'POST') {
          rows = [...new Set([...rows, body['@odata.id'].split('/').at(-1)])];
          this.appCategories.set(key, rows);
        }
        if (method === 'DELETE') {
          rows = rows.filter((v) => v !== bits[4]);
          this.appCategories.set(key, rows);
        }
        result = method === 'GET' ? { value: rows.map((v) => this.categories.get(v)) } : {};
      }
    }
    if (!result) missing();
    if (method === 'GET') {
      const copy = structuredClone(result);
      await this.afterRead?.({ tenant, path, result });
      return copy;
    }
    this.writes.push({ tenantId: tenant.id, path, method, body: structuredClone(body), options });
    if (this.failAfterWrite === this.writes.length)
      throw Error('Lost response after accepted write');
    return structuredClone(result);
  }
}

// Capture persisted snapshots through the real writer, including collection failures.
// inspect() returns a sanitized view; the content reader consumes the stored record.
export function desiredSnapshotFixture(t, { store, tenant }, { now, isolated = false }) {
  const graph = new DesiredFixtureGraph();
  // Large retention fixtures accumulate the emitted records in the reader's store.
  // Keep inspection's unrelated desired-state scans in a small real writer store.
  const writerStore = isolated ? new Store(':memory:', { now }) : store;
  if (isolated) {
    writerStore.put('tenant', tenant);
    t.after(() => writerStore.close());
  }
  let previousApp;
  const worker = { storage: { locked: false }, deployment: new Deployment(writerStore, graph) };
  const service = new DesiredConfiguration(writerStore, graph, worker);
  t.mock.timers.enable({ apis: ['Date'], now: now() });
  return async (appId, relationships, { time = now(), unavailable = false } = {}) => {
    t.mock.timers.setTime(time);
    if (isolated && previousApp !== appId) {
      for (const snapshot of writerStore.all('desiredSnapshot'))
        writerStore.remove('desiredSnapshot', snapshot.id);
      for (const publication of writerStore.all('publication'))
        writerStore.remove('publication', publication.id);
      const publication = store.all('publication', tenant.id).find((p) => p.appId === appId);
      writerStore.put('recipe', store.get('recipe', publication.recipeId, tenant.id));
      writerStore.put('publication', publication);
      previousApp = appId;
    }
    graph.apps.set(tenant.id + ':' + appId, {
      id: appId,
      '@odata.type': '#microsoft.graph.win32LobApp',
      displayName: 'Snapshot fixture',
      publishingState: 'published',
      committedContentVersion: '1',
      installExperience: { deviceRestartBehavior: 'basedOnReturnCode', runAsAccount: 'system' },
      returnCodes: defaultReturnCodes,
      allowAvailableUninstall: false,
      roleScopeTagIds: ['0'],
      privateUnownedProperty: 'x'.repeat(4096),
    });
    graph.relationships.set(
      tenant.id + ':' + appId,
      relationships.map((row) => ({ sourceId: appId, targetType: 'child', ...row })),
    );
    if (unavailable) graph.permissions.add('relationships');
    else graph.permissions.delete('relationships');
    const previousNow = writerStore.now;
    const previousTargetNow = store.now;
    writerStore.now = store.now = () => time;
    try {
      const snapshot = await service.inspect(tenant, appId, 'operator');
      const persisted = writerStore.get('desiredSnapshot', snapshot.id, tenant.id);
      return isolated ? store.put('desiredSnapshot', persisted) : persisted;
    } finally {
      writerStore.now = previousNow;
      store.now = previousTargetNow;
    }
  };
}

export function desiredFixture() {
  const store = new Store(':memory:'),
    graph = new DesiredFixtureGraph(),
    tenant = store.put('tenant', {
      id: 'alpha',
      name: 'Alpha',
      directoryId: randomUUID(),
      settings: defaults,
      connectionStatus: 'connected',
    }),
    recipe = store.put('recipe', {
      ...recipeSchema.parse({
        name: 'Fixture app',
        publisher: 'Fixture',
        source: 'evergreen',
        evergreenName: 'FixtureApp',
        architecture: 'x64',
        allowedHosts: ['example.com'],
        signerPattern: 'Fixture',
        iconSource: 'installer',
        installerPolicy: {},
      }),
      id: 'profile-one',
      tenantId: tenant.id,
    }),
    appId = randomUUID(),
    publication = store.put('publication', {
      id: 'publication-one',
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId: recipe.id,
      appId,
      configurationStatus: 'completed',
      updatesOnly: false,
    }),
    app = {
      id: appId,
      '@odata.type': '#microsoft.graph.win32LobApp',
      displayName: 'Fixture app',
      publishingState: 'published',
      committedContentVersion: '1',
      installExperience: { deviceRestartBehavior: 'basedOnReturnCode', runAsAccount: 'system' },
      returnCodes: defaultReturnCodes,
      allowAvailableUninstall: false,
      roleScopeTagIds: ['0'],
      privateUnownedProperty: 'retain',
    };
  graph.apps.set(tenant.id + ':' + appId, app);
  graph.assignments.set(tenant.id + ':' + appId, []);
  graph.relationships.set(tenant.id + ':' + appId, []);
  const worker = { storage: { locked: false }, deployment: new Deployment(store, graph) };
  worker.intuneConfiguration = new IntuneConfiguration(store, graph);
  worker.assignmentControls = new AssignmentControls(store, graph, worker.deployment, {
    binding: () => publication,
  });
  const service = new DesiredConfiguration(store, graph, worker);
  worker.desiredConfiguration = service;
  worker.deployment.assertLifecycleAvailable = (tenantId, appId, recipeId) =>
    service.assertAvailable(tenantId, appId, recipeId);
  return {
    store,
    graph,
    tenant,
    recipe,
    appId,
    publication,
    app,
    worker,
    service,
    async plan(choices) {
      const snapshot = await service.inspect(tenant, appId, 'operator');
      return service.preview(
        tenant,
        appId,
        {
          snapshotId: snapshot.id,
          expectedDesiredRevision: snapshot.desired.revision,
          choices,
          reason: 'Reviewed fixture reconciliation',
        },
        'operator',
      );
    },
    async run(plan) {
      service.start(tenant, plan.id, { revision: plan.revision }, 'operator');
      await service.tick();
      return store.get('desiredPlan', plan.id);
    },
  };
}
