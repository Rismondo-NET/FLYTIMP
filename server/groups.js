import { connectionIdentity } from './connection-identity.js';
// A complete, short-lived directory snapshot keeps selectors responsive. Assignment checks remain live.
export class GroupDirectory {
  constructor(store, graph, { ttlMs = 900000, now = store.now } = {}) {
    this.store = store;
    this.graph = graph;
    this.ttlMs = ttlMs;
    this.now = now;
    this.pending = new Map();
  }
  status(tenantId) {
    const s = this.store.get('groupSync', tenantId) || {};
    return {
      ...s,
      syncing: this.pending.has(tenantId),
      stale: !s.syncedAt || this.now() - Date.parse(s.syncedAt) > this.ttlMs,
    };
  }
  items(tenantId) {
    return this.store
      .all('group', tenantId)
      .sort((a, b) => a.displayName.localeCompare(b.displayName));
  }
  async refresh(tenant, { force = false, actor = 'scheduler' } = {}) {
    if (!tenant.directoryId) return { groups: [], sync: this.status(tenant.id) };
    if (this.pending.has(tenant.id)) return this.pending.get(tenant.id);
    const old = this.status(tenant.id);
    if (!force && !old.stale && !old.error) return { groups: this.items(tenant.id), sync: old };
    if (!force && old.error && this.now() - Date.parse(old.attemptedAt) < 300000)
      return { groups: this.items(tenant.id), sync: old };
    const request = (async () => {
      const attemptedAt = new Date(this.now()).toISOString(),
        identity = connectionIdentity(tenant),
        persisted = !!this.store.get('tenant', tenant.id),
        current = () =>
          connectionIdentity(
            this.store.get('tenant', tenant.id) || (!persisted ? tenant : null),
          ) === identity;
      try {
        const result = this.graph.groupSnapshot
          ? await this.graph.groupSnapshot(tenant)
          : { items: await this.graph.groups(tenant), pages: null };
        const unique = [...new Map(result.items.map((g) => [g.id, g])).values()];
        if (unique.some((g) => !g.id || typeof g.displayName !== 'string'))
          throw Error('Group directory returned invalid records');
        const sync = {
          id: tenant.id,
          tenantId: tenant.id,
          attemptedAt,
          syncedAt: new Date(this.now()).toISOString(),
          count: unique.length,
          pages: result.pages,
          complete: true,
          directoryId: tenant.directoryId,
        };
        if (!current()) return { groups: [], sync: this.status(tenant.id) };
        this.store.transaction(() => {
          if (!current()) return;
          for (const g of this.store.all('group', tenant.id)) this.store.remove('group', g.id);
          for (const g of unique)
            this.store.put('group', {
              ...g,
              id: `${tenant.id}:${g.id}`,
              groupId: g.id,
              tenantId: tenant.id,
              directoryId: tenant.directoryId,
            });
          this.store.put('groupSync', sync);
        });
        this.store.audit(actor, tenant.id, 'groups.synced', {
          count: sync.count,
          pages: sync.pages,
        });
      } catch (error) {
        if (!current()) return { groups: [], sync: this.status(tenant.id) };
        this.store.put('groupSync', {
          ...this.store.get('groupSync', tenant.id),
          id: tenant.id,
          tenantId: tenant.id,
          attemptedAt,
          error: error.message,
        });
      }
      return { groups: this.items(tenant.id), sync: this.status(tenant.id) };
    })();
    this.pending.set(tenant.id, request);
    try {
      const result = await request;
      return { ...result, sync: { ...result.sync, syncing: false } };
    } finally {
      this.pending.delete(tenant.id);
    }
  }
}
