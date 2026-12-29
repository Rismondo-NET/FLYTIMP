import { randomUUID } from 'node:crypto';
export const transitionIds = {
  source: '10000000-0000-4000-8000-000000000001',
  target: '10000000-0000-4000-8000-000000000002',
  dependency: '10000000-0000-4000-8000-000000000003',
  parent: '10000000-0000-4000-8000-000000000004',
  secondParent: '10000000-0000-4000-8000-000000000005',
  pilot: '10000000-0000-4000-8000-000000000006',
  broad: '10000000-0000-4000-8000-000000000007',
  exclude: '10000000-0000-4000-8000-000000000008',
};
export const transitionDependency = (targetId, dependencyType = 'autoInstall') => ({
  '@odata.type': '#microsoft.graph.mobileAppDependency',
  targetId,
  dependencyType,
});
export const transitionAssignment = (groupId, intent = 'required', exclude = false) => ({
  id: randomUUID(),
  '@odata.type': '#microsoft.graph.mobileAppAssignment',
  intent,
  target: {
    '@odata.type': exclude
      ? '#microsoft.graph.exclusionGroupAssignmentTarget'
      : '#microsoft.graph.groupAssignmentTarget',
    groupId,
    deviceAndAppManagementAssignmentFilterId: '10000000-0000-4000-8000-000000000009',
    deviceAndAppManagementAssignmentFilterType: 'include',
  },
  settings: {
    '@odata.type': '#microsoft.graph.win32LobAppAssignmentSettings',
    notifications: 'hideAll',
    installTimeSettings: { useLocalTime: true, deadlineDateTime: '2027-01-01T10:00:00Z' },
    restartSettings: { gracePeriodInMinutes: 120 },
  },
});
export class FakeTransitionGraph {
  constructor() {
    this.apps = new Map();
    this.assignments = new Map();
    this.relations = new Map();
    this.writes = [];
    this.failAfterWrite = 0;
    this.afterWrite = null;
    for (const [name, id] of Object.entries(transitionIds).filter(([name]) =>
      ['source', 'target', 'dependency', 'parent', 'secondParent'].includes(name),
    )) {
      this.apps.set(id, {
        id,
        '@odata.etag': 'W/"1"',
        '@odata.type': '#microsoft.graph.win32LobApp',
        displayName: 'Transition ' + name,
        displayVersion: name === 'source' ? '1.0' : '2.0',
        publishingState: 'published',
        requirementRules: [],
        installExperience: { runAsAccount: 'system' },
        committedContentVersion: '1',
        description: name === 'source' ? 'Source <script>alert(1)</script>' : 'Target',
        publisher: 'Fixture',
        roleScopeTagIds: ['0'],
      });
      this.assignments.set(id, []);
      this.relations.set(id, []);
    }
    this.assignments.set(transitionIds.source, [
      transitionAssignment(transitionIds.pilot),
      transitionAssignment(transitionIds.broad, 'available'),
      transitionAssignment(transitionIds.exclude, 'required', true),
    ]);
    this.relations.set(transitionIds.source, [transitionDependency(transitionIds.dependency)]);
    this.relations.set(transitionIds.parent, [transitionDependency(transitionIds.source)]);
    this.relations.set(transitionIds.secondParent, [
      transitionDependency(transitionIds.source, 'detect'),
    ]);
  }
  async list(tenant, path) {
    return (await this.request(tenant, path)).value;
  }
  async validateGroups() {}
  async request(tenant, path, method = 'GET', body, options = {}) {
    if (method !== 'GET') {
      await options.beforeWrite?.();
      if (options.afterAssignmentGuard) await options.afterAssignmentGuard();
    }
    if (tenant.directoryId === 'disconnected') throw Error('Tenant disconnected');
    const url = new URL(
        path.startsWith('https:') ? path : 'https://graph.microsoft.com/v1.0' + path,
      ),
      clean = url.pathname.replace(/^\/(v1.0|beta)/, ''),
      match = clean.match(/^\/deviceAppManagement\/mobileApps(?:\/([^/]+))?(?:\/(.*))?$/);
    if (!match) throw Error('Unhandled transition fixture route ' + path);
    const [, id, tail] = match;
    let result = {};
    if (!id) {
      if (method !== 'GET') throw Error('Unexpected app creation');
      return { value: [...this.apps.values()] };
    }
    if (!this.apps.has(id)) throw Object.assign(Error('App not found'), { status: 404 });
    if (!tail) {
      if (method === 'GET') return structuredClone(this.apps.get(id));
      if (method === 'PATCH') {
        if (!body['@odata.type']) throw Error('PATCH requires @odata.type');
        if (options.headers?.['If-Match'] !== this.apps.get(id)['@odata.etag'])
          throw Object.assign(Error('ETag changed'), { status: 412 });
        options.onDispatch?.();
        this.apps.set(id, {
          ...this.apps.get(id),
          ...structuredClone(body),
          '@odata.etag': 'W/"' + randomUUID() + '"',
        });
      } else throw Error('Unexpected fixture method');
    } else if (tail === 'assignments') {
      if (method === 'GET') return { value: structuredClone(this.assignments.get(id)) };
      if (method !== 'POST') throw Error('Unexpected assignment method');
      options.onDispatch?.();
      result = { id: randomUUID(), ...structuredClone(body) };
      this.assignments.get(id).push(result);
    } else if (tail.startsWith('assignments/') && method === 'DELETE') {
      options.onDispatch?.();
      this.assignments.set(
        id,
        this.assignments.get(id).filter((a) => a.id !== decodeURIComponent(tail.slice(12))),
      );
    } else if (tail === 'relationships' && method === 'GET')
      return {
        value: structuredClone(this.relations.get(id)).map((r) => ({
          ...r,
          sourceId: id,
          targetType: 'child',
        })),
      };
    else if (tail === 'updateRelationships' && method === 'POST') {
      options.onDispatch?.();
      this.relations.set(id, structuredClone(body.relationships));
    } else throw Error('Unhandled transition fixture route ' + path);
    this.writes.push({ id, tail, method, body: structuredClone(body) });
    await this.afterWrite?.({ id, tail, method, body });
    if (this.failAfterWrite === this.writes.length)
      throw Object.assign(Error('Simulated connection lost after accepted write'), {
        code: 'ECONNRESET',
      });
    return result;
  }
}
export function seedVersionTransitions(store, tenantId = 'transition-lab') {
  const tenant = store.put('tenant', {
    id: tenantId,
    name: 'Transition lab',
    directoryId: '10000000-0000-4000-8000-000000000099',
    connectionStatus: 'connected',
  });
  const recipe = store.put('recipe', {
    id: tenantId + '-profile',
    tenantId,
    name: 'Transition Fixture',
    source: 'winget',
    wingetId: 'Example.Transition',
    architecture: 'x64',
  });
  const source = store.put('publication', {
      id: tenantId + '-source',
      tenantId,
      recipeId: recipe.id,
      appId: transitionIds.source,
      version: '1.0',
      updatesOnly: false,
      createdAt: '2026-01-01T00:00:00Z',
    }),
    target = store.put('publication', {
      id: tenantId + '-target',
      tenantId,
      recipeId: recipe.id,
      appId: transitionIds.target,
      version: '2.0',
      updatesOnly: false,
      createdAt: '2026-02-01T00:00:00Z',
    });
  const rings = [
    {
      name: 'Pilot',
      delayHours: 0,
      requireApproval: false,
      target: 'groups',
      groupIds: [transitionIds.pilot],
      excludeGroupIds: [],
      intent: 'required',
      deadlineDays: 0,
    },
    {
      name: 'Broad',
      delayHours: 24,
      requireApproval: true,
      target: 'groups',
      groupIds: [transitionIds.broad],
      excludeGroupIds: [],
      intent: 'required',
      deadlineDays: 0,
    },
  ];
  for (const [name, id] of Object.entries(transitionIds).filter(([name]) =>
    ['pilot', 'broad', 'exclude'].includes(name),
  ))
    store.put('group', {
      id: tenantId + ':' + id,
      groupId: id,
      tenantId,
      displayName: 'Transition ' + name,
      securityEnabled: true,
    });
  return {
    tenant,
    recipe,
    source,
    target,
    rings,
    input: { sourcePublicationId: source.id, targetPublicationId: target.id, rings },
  };
}
