import { connectionIdentity, assertConnection } from './connection-identity.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';

const permission = 'DeviceManagementManagedDevices.Read.All';
const base = '/deviceManagement/detectedApps';
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normal = (value) =>
  String(value || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const fail = (message, status = 400) => {
  throw Object.assign(Error(message), { status });
};
const text = (value) => (typeof value === 'string' ? value.slice(0, 1024) : '');
const architecture = (name) =>
  /\b(arm64|aarch64)\b/i.test(name)
    ? 'arm64'
    : /\b(x64|amd64|64[ -]bit)\b/i.test(name)
      ? 'x64'
      : /\b(x86|32[ -]bit)\b/i.test(name)
        ? 'x86'
        : null;
// The observation fingerprint guards actions against a changed inventory row.
const observationFingerprint = (app) =>
  digest([app.name, app.publisher, app.version, app.platform, app.architecture]);
const resolutionFingerprint = (app) =>
  digest([normal(app.name), normal(app.publisher), normal(app.platform), app.architecture]);
const targetSchema = z
  .object({
    kind: z.enum(['recipe', 'catalogue']),
    id: z.string().min(1).max(250),
    provider: z.enum(['evergreen', 'winget']).optional(),
  })
  .strict();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const softwareDiscoveryCoverage =
  'Intune discovered apps is delayed inventory, not deployment success or a complete endpoint census. Personal devices omit unmanaged apps. Typical collection is seven days, or 24 hours for eligible Windows Win32 apps via IME; new or co-managed devices can lag. Architecture is unavailable from this API and is inferred only when explicitly present in the app name. Version device counts must not be added together as unique devices.';

function productName(app) {
  let stripped = String(app.name || '');
  for (let i = 0; i < 2; i++) {
    if (app.version) {
      const escaped = app.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      stripped = stripped.replace(new RegExp('(?:\\s+|\\s*[-(]\\s*)' + escaped + '\\)?$', 'i'), '');
    }
    stripped = stripped.replace(
      /\s*\(?\b(?:x64|x86|arm64|amd64|aarch64|32[ -]bit|64[ -]bit)\)?\s*$/i,
      '',
    );
  }
  return stripped.trim() || app.name;
}

export function softwareNames(app) {
  return [...new Set([normal(app.name), normal(productName(app))])].filter(Boolean);
}

export class SoftwareDiscovery {
  constructor(
    store,
    graph,
    catalogue,
    { now = store.now, ttlMs = 86400000, retryMs = 300000, maxPages = 1000 } = {},
  ) {
    this.store = store;
    this.graph = graph;
    this.catalogue = catalogue;
    this.now = now;
    this.ttlMs = ttlMs;
    this.retryMs = retryMs;
    this.maxPages = maxPages;
    this.pending = new Map();
    this.devicePending = new Map();
  }
  previous(tenant) {
    const sync = this.store.get('softwareDiscoverySync', tenant.id, tenant.id);
    return sync?.directoryId === tenant.directoryId ? sync : {};
  }
  status(tenantId) {
    let sync = this.store.get('softwareDiscoverySync', tenantId, tenantId) || {};
    if (sync.directoryId && sync.directoryId !== this.store.get('tenant', tenantId)?.directoryId)
      sync = {};
    return {
      ...sync,
      permission,
      syncing: this.pending.has(tenantId),
      stale: !sync.checkedAt || this.now() - Date.parse(sync.checkedAt) > this.ttlMs,
      config: this.store.get('softwareDiscoveryConfig', tenantId, tenantId) || {
        enabled: false,
        intervalHours: 24,
      },
      coverage: softwareDiscoveryCoverage,
    };
  }
  async pages(tenant, path) {
    const items = [],
      seen = new Set();
    let pages = 0;
    while (path) {
      const url = new URL(path, 'https://graph.microsoft.com/v1.0/');
      // Initial relative paths are resolved by Graph; next links must stay on the inventory API.
      if (
        url.origin !== 'https://graph.microsoft.com' ||
        !/^\/(?:v1\.0\/)?deviceManagement\/detectedApps(?:\/|$)/i.test(url.pathname)
      )
        fail('Inventory pagination returned an unexpected endpoint', 502);
      if (seen.has(url.href) || pages >= this.maxPages)
        fail('Inventory pagination was incomplete or repeated a page', 502);
      seen.add(url.href);
      const data = await this.graph.request(tenant, path);
      if (!Array.isArray(data.value)) fail('Intune returned an invalid inventory collection', 502);
      items.push(...data.value);
      pages++;
      path = data['@odata.nextLink'];
      if (path && typeof path !== 'string')
        fail('Intune returned an invalid inventory next link', 502);
    }
    return { items, pages };
  }
  candidates(tenantId) {
    const all = [
      ...this.store.all('recipe', tenantId).map((r) => ({
        kind: 'recipe',
        id: r.id,
        name: r.name,
        publisher: r.publisher,
        architecture: r.architecture,
        source: r.source,
        profileName: r.profileName,
        version: r.manualVersion,
        aliases: r.discoveryAliases || [],
      })),
      ...(this.catalogue?.entries || [])
        .filter((e) => ['evergreen', 'winget'].includes(e.provider))
        .map((e) => ({
          kind: 'catalogue',
          id: e.id,
          provider: e.provider,
          name: e.name,
          publisher: e.publisher,
          architecture: e.architecture,
          version: e.version,
          aliases: e.aliases || [],
        })),
    ];
    const index = new Map();
    for (const c of all)
      for (const alias of [c.name, ...c.aliases].filter((v) => typeof v === 'string')) {
        const key = normal(alias);
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(c);
      }
    return { all, index };
  }
  match(app, catalogue, tenantId, directoryId, storedReviews = undefined) {
    if (
      app.platform &&
      !['windows', 'windows32', 'windows64', 'windowsRT'].map(normal).includes(normal(app.platform))
    )
      return {
        ...app,
        status: 'unsupported',
        confidence: 'none',
        evidence: ['This factory packages Windows applications only.'],
        candidates: [],
      };
    const found = new Map();
    for (const n of softwareNames(app))
      for (const c of catalogue.index.get(n) || []) {
        if (c.architecture && app.architecture && c.architecture !== app.architecture) continue;
        const publisherKnown = !!normal(app.publisher) && !!normal(c.publisher),
          publisherEqual = publisherKnown && normal(app.publisher) === normal(c.publisher);
        if (publisherKnown && !publisherEqual) continue;
        const evidence = [
          normal(c.name) === normal(app.name)
            ? 'Exact normalized name'
            : 'Known alias or explicit version/architecture suffix',
          publisherEqual
            ? 'Exact normalized publisher'
            : 'Publisher unavailable; manual review required',
          app.architecture
            ? `Name reports architecture ${app.architecture}`
            : 'Architecture not reported by Intune',
        ];
        if (c.version && app.version)
          evidence.push(
            c.version === app.version
              ? 'Version matches candidate metadata'
              : 'Installed version differs from candidate metadata; this is not an update eligibility check',
          );
        if (c.architecture === 'arm64' && !app.architecture)
          evidence.push(
            'ARM64 identity is unverified; name and version cannot establish the installed architecture',
          );
        const match = {
          ...c,
          confidence:
            publisherEqual && (c.architecture !== 'arm64' || app.architecture === 'arm64')
              ? 'high'
              : 'low',
          evidence,
        };
        delete match.aliases;
        found.set([c.kind, c.provider, c.id].join(':'), match);
      }
    const candidates = [...found.values()];
    const review = (fingerprint) => {
      const id = `${tenantId}:${fingerprint}`;
      const row = storedReviews
        ? storedReviews.get(id)
        : this.store.get('softwareDiscoveryResolution', id, tenantId);
      return row?.directoryId === directoryId ? row : null;
    };
    const decision = review(resolutionFingerprint(app)) || review(app.fingerprint);
    const chosen =
      decision &&
      catalogue.all.find(
        (c) =>
          c.kind === decision.target?.kind &&
          c.id === decision.target?.id &&
          c.provider === decision.target?.provider,
      );
    if (decision?.target?.provider === 'winget' && this.catalogue?.wingetPending)
      return {
        ...app,
        status: 'ambiguous',
        waitingForWinget: true,
        confidence: 'none',
        evidence: [
          'The WinGet list has not loaded yet. The reviewed match will be checked when it is available.',
        ],
        candidates,
        resolution: decision,
        selected: null,
      };
    if (decision?.unsupported)
      return {
        ...app,
        status: 'unsupported',
        confidence: 'manual',
        evidence: [decision.reason],
        candidates,
        resolution: decision,
      };
    if (
      chosen &&
      ((chosen.architecture === 'arm64' && app.architecture !== 'arm64') ||
        (chosen.architecture && app.architecture && chosen.architecture !== app.architecture))
    )
      return {
        ...app,
        status: 'ambiguous',
        confidence: 'none',
        evidence: [
          'Architecture evidence does not establish the selected variant; review the source observation',
        ],
        candidates,
        resolution: decision,
        selected: null,
      };
    if (chosen)
      return {
        ...app,
        status: chosen.kind === 'recipe' ? 'managed' : 'unmanaged',
        confidence: 'manual',
        evidence: ['Operator verified this identity', decision.reason],
        candidates,
        resolution: decision,
        selected: chosen,
      };
    const recipes = candidates.filter((c) => c.kind === 'recipe' && c.confidence === 'high');
    // A review whose target disappeared leaves the match open, just like an unreviewed app.
    if (recipes.length !== 1 && this.catalogue?.wingetPending)
      return {
        ...app,
        status: 'waiting',
        waitingForWinget: true,
        confidence: 'none',
        evidence: ['Waiting for the WinGet list.'],
        candidates: [],
        selected: null,
      };
    const selected =
      recipes.length === 1
        ? recipes[0]
        : candidates.length === 1 && candidates[0].confidence === 'high'
          ? candidates[0]
          : null;
    return {
      ...app,
      status: selected
        ? selected.kind === 'recipe'
          ? 'managed'
          : 'unmanaged'
        : candidates.length
          ? 'ambiguous'
          : 'unsupported',
      confidence: selected?.confidence || 'none',
      evidence: selected?.evidence || [
        candidates.length
          ? 'Several identities or missing publisher evidence require manual resolution'
          : 'No safe catalogue or customer recipe match',
      ],
      candidates,
      selected,
    };
  }
  view(tenantId) {
    const directoryId = this.store.get('tenant', tenantId)?.directoryId;
    let snapshot = this.store.get('softwareDiscoverySnapshot', tenantId, tenantId);
    if (snapshot?.directoryId !== directoryId) snapshot = null;
    const catalogue = this.candidates(tenantId);
    return {
      directoryId,
      sync: this.status(tenantId),
      snapshotRevision: snapshot?.revision || null,
      apps: (snapshot?.apps || []).map((a) => this.match(a, catalogue, tenantId, directoryId)),
    };
  }
  fleetObservations(tenant, limit) {
    const snapshot = this.store.get('softwareDiscoverySnapshot', tenant.id, tenant.id);
    if (!tenant.directoryId || snapshot?.directoryId !== tenant.directoryId)
      return { observations: [], truncated: false };
    const apps = snapshot.apps || [];
    const catalogue = this.candidates(tenant.id);
    const reviews = new Map(
      this.store.all('softwareDiscoveryResolution', tenant.id).map((r) => [r.id, r]),
    );
    return {
      truncated: apps.length > limit,
      observations: apps.slice(0, limit).map((app) => {
        const name = productName(app);
        const key = resolutionFingerprint({ ...app, name });
        const { status } = this.match(app, catalogue, tenant.id, tenant.directoryId, reviews);
        return {
          key,
          name,
          publisher: app.publisher || '',
          platform: app.platform || '',
          architecture: app.architecture || null,
          deviceCount: app.deviceCount,
          managed: status === 'managed',
        };
      }),
    };
  }
  refreshResolutions(tenant, apps) {
    const kind = 'softwareDiscoveryResolution';
    const reviews = new Map(
      this.store
        .all(kind, tenant.id)
        .filter((review) => review.directoryId === tenant.directoryId)
        .map((review) => [review.id, review]),
    );
    if (!reviews.size) return;
    const snapshot = this.store.get('softwareDiscoverySnapshot', tenant.id, tenant.id);
    const previousApps = snapshot?.directoryId === tenant.directoryId ? snapshot.apps : [];
    const migrated = new Map();
    // The old key is a one-way hash. Match it before replacing the last snapshot that contains it.
    for (const app of [...previousApps, ...apps]) {
      const old = reviews.get(`${tenant.id}:${app.fingerprint}`);
      if (!old) continue;
      const fingerprint = resolutionFingerprint(app),
        id = `${tenant.id}:${fingerprint}`;
      if (reviews.has(id)) continue;
      const existing = migrated.get(id);
      if (!existing || String(old.at).localeCompare(String(existing.at)) > 0)
        migrated.set(id, { ...old, id, fingerprint, lastSeenVersion: app.version });
    }
    const seen = new Map();
    for (const app of apps) {
      const id = `${tenant.id}:${resolutionFingerprint(app)}`,
        review = reviews.get(id) || migrated.get(id);
      if (review && (!seen.has(id) || review.lastSeenVersion === app.version))
        seen.set(id, app.version);
    }
    for (const [id, version] of seen) {
      const review = reviews.get(id) || migrated.get(id);
      if (migrated.has(id)) migrated.set(id, { ...review, lastSeenVersion: version });
      else if (review.lastSeenVersion !== version)
        this.store.put(kind, { ...review, lastSeenVersion: version });
    }
    for (const review of migrated.values()) this.store.put(kind, review);
  }
  async refresh(tenant, { force = false, actor = 'scheduler' } = {}) {
    if (!tenant.directoryId) fail('Connect a customer tenant to collect installed software');
    if (this.pending.has(tenant.id)) return this.pending.get(tenant.id);
    const old = this.status(tenant.id),
      age = this.now() - Date.parse(old.attemptedAt || '2000-01-01');
    if (
      (!force && !old.stale && !old.error) ||
      (!force && old.error && age < this.retryDelay(old)) ||
      age < 1000
    )
      return this.view(tenant.id);
    const task = (async () => {
      const attemptedAt = new Date(this.now()).toISOString();
      try {
        const { items, pages } = await this.pages(
          tenant,
          base + '?$select=id,displayName,publisher,version,deviceCount,platform&$top=100',
        );
        const apps = [
          ...new Map(
            items.map((a) => {
              if (typeof a.id !== 'string' || !a.id || typeof a.displayName !== 'string')
                fail('Intune returned an invalid discovered app', 502);
              const app = {
                id: a.id,
                name: text(a.displayName),
                publisher: text(a.publisher),
                version: text(a.version),
                platform: text(a.platform),
                deviceCount:
                  Number.isInteger(a.deviceCount) && a.deviceCount >= 0 ? a.deviceCount : null,
                architecture: architecture(a.displayName),
              };
              app.fingerprint = observationFingerprint(app);
              return [a.id, app];
            }),
          ).values(),
        ].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        const checkedAt = new Date(this.now()).toISOString();
        if (this.store.get('tenant', tenant.id)?.directoryId !== tenant.directoryId)
          fail('Customer connection changed during collection; refresh again', 409);
        this.store.transaction(() => {
          this.refreshResolutions(tenant, apps);
          this.store.put('softwareDiscoverySnapshot', {
            id: tenant.id,
            tenantId: tenant.id,
            directoryId: tenant.directoryId,
            apps,
            revision: digest(apps),
            checkedAt,
          });
          this.store.put('softwareDiscoverySync', {
            id: tenant.id,
            tenantId: tenant.id,
            directoryId: tenant.directoryId,
            attemptedAt,
            checkedAt,
            count: apps.length,
            pages,
            complete: true,
            permissionStatus: 'granted',
            failureCount: 0,
          });
        });
        this.store.audit(actor, tenant.id, 'software.discovery.completed', {
          count: apps.length,
          pages,
        });
      } catch (error) {
        this.store.put('softwareDiscoverySync', {
          ...this.previous(tenant),
          id: tenant.id,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          attemptedAt,
          failureCount: (old.failureCount || 0) + 1,
          error: text(error.message),
          lastAttemptComplete: false,
          permissionStatus: [401, 403].includes(error.status) ? 'denied' : 'unknown',
        });
        this.store.audit(actor, tenant.id, 'software.discovery.failed', {
          error: text(error.message),
        });
      }
      return this.view(tenant.id);
    })();
    this.pending.set(tenant.id, task);
    try {
      const result = await task;
      return { ...result, sync: { ...result.sync, syncing: false } };
    } finally {
      this.pending.delete(tenant.id);
    }
  }
  configure(tenant, input, actor) {
    const config = z
      .object({ enabled: z.boolean(), intervalHours: z.number().int().min(1).max(168) })
      .strict()
      .parse(input);
    const result = this.store.put('softwareDiscoveryConfig', {
      ...config,
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
    });
    this.store.audit(actor, tenant.id, 'software.discovery.configured', config);
    return result;
  }
  /** @param {any} tenant @param {any} [signIn] The identity that asks Microsoft. */
  async checkPermission(tenant, signIn = tenant) {
    const old = this.status(tenant.id);
    let permissionStatus = 'granted',
      permissionError;
    try {
      await this.graph.request(signIn, base + '?$select=id&$top=1');
    } catch (error) {
      if (connectionIdentity(this.store.get('tenant', tenant.id)) !== connectionIdentity(tenant))
        throw error;
      permissionStatus = [401, 403].includes(error.status) ? 'denied' : 'unknown';
      permissionError = text(error.message);
    }
    assertConnection(this.store, tenant);
    this.store.put('softwareDiscoverySync', {
      ...this.previous(tenant),
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      permissionStatus,
      permissionError,
      permissionCheckedAt: new Date(this.now()).toISOString(),
    });
    return { ...old, permissionStatus, permissionError };
  }
  retryDelay(sync) {
    return Math.min(
      6 * 3600000,
      this.retryMs * 2 ** Math.min(Math.max(0, (sync.failureCount || 1) - 1), 8),
    );
  }
  due(tenant, config = this.status(tenant.id).config) {
    const sync = this.previous(tenant);
    return !!(
      config.enabled &&
      tenant.directoryId &&
      tenant.connectionStatus !== 'disconnected' &&
      !this.pending.has(tenant.id) &&
      (!config.directoryId || config.directoryId === tenant.directoryId) &&
      this.now() - Date.parse(sync.checkedAt || '2000-01-01') >= config.intervalHours * 3600000 &&
      (!sync.error ||
        this.now() - Date.parse(sync.attemptedAt || '2000-01-01') >= this.retryDelay(sync))
    );
  }
  schedule() {
    for (const tenant of this.store.all('tenant'))
      if (this.due(tenant))
        this.refresh(tenant, { force: !this.previous(tenant).error }).catch(() => {});
  }
  app(tenant, id) {
    const snapshot = this.store.get('softwareDiscoverySnapshot', tenant.id, tenant.id),
      app = snapshot?.directoryId === tenant.directoryId && snapshot?.apps.find((a) => a.id === id);
    if (!app) fail('Discovered app not found in this customer', 404);
    return app;
  }
  target(tenant, input) {
    const target = targetSchema.parse(input);
    let value;
    if (target.kind === 'recipe') {
      if (target.provider) fail('Recipe targets do not use a provider');
      value = this.store.get('recipe', target.id, tenant.id);
    } else {
      if (!target.provider) fail('Select a catalogue provider');
      if (target.provider === 'winget' && this.catalogue?.wingetPending)
        fail('The WinGet list has not loaded yet. Try again later.', 503);
      value = this.catalogue?.entries.find(
        (e) => e.provider === target.provider && e.id === target.id,
      );
    }
    if (!value) fail('Match target not found in this customer or catalogue', 404);
    return { target, value };
  }
  resolve(tenant, id, input, actor) {
    const data = z
        .object({
          fingerprint: revision,
          target: targetSchema.optional(),
          unsupported: z.boolean().default(false),
          reason: z.string().trim().min(5).max(1000),
        })
        .strict()
        .parse(input),
      app = this.app(tenant, id);
    if (data.fingerprint !== app.fingerprint)
      fail('Inventory identity changed; reload before resolving', 409);
    if (data.unsupported === !!data.target) fail('Choose a match or mark unsupported');
    if (data.target) this.target(tenant, data.target);
    const fingerprint = resolutionFingerprint(app);
    const result = this.store.put('softwareDiscoveryResolution', {
      ...data,
      id: `${tenant.id}:${fingerprint}`,
      fingerprint,
      lastSeenVersion: app.version,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      actor,
      at: new Date(this.now()).toISOString(),
    });
    this.store.audit(actor, tenant.id, 'software.discovery.resolved', { appId: id, ...data });
    return result;
  }
  preview(tenant, id, input) {
    const data = z.object({ fingerprint: revision, target: targetSchema }).strict().parse(input),
      app = this.app(tenant, id);
    if (data.fingerprint !== app.fingerprint)
      fail('Inventory identity changed; reload the preview', 409);
    if (app.platform && !normal(app.platform).startsWith('windows'))
      fail('This factory currently enrolls Windows apps only');
    const { target, value } = this.target(tenant, data.target);
    return {
      app,
      target,
      existingRecipeId: target.kind === 'recipe' ? value.id : null,
      catalogueKey: target.kind === 'catalogue' ? target.provider + ':' + target.id : null,
      architecture: app.architecture || 'auto',
      effect:
        target.kind === 'recipe'
          ? 'Review the existing customer recipe. Inventory matching does not prove it has been deployed.'
          : 'Open the existing source inspection and recipe editor. Saving creates a customer recipe and checks vendor releases; it does not build, publish or assign the application.',
      requiresInstallerReview: true,
    };
  }
  async devices(tenant, id) {
    const app = this.app(tenant, id),
      key = `${tenant.id}:${id}`,
      old = this.store.get('softwareDiscoveryDevices', key, tenant.id);
    if (
      old?.directoryId === tenant.directoryId &&
      old?.fingerprint === app.fingerprint &&
      this.now() - Date.parse(old.checkedAt) < 900000
    )
      return old;
    if (this.devicePending.has(key)) return this.devicePending.get(key);
    const task = (async () => {
      try {
        const result = await this.pages(
          tenant,
          `${base}/${encodeURIComponent(id)}/managedDevices?$select=id,deviceName,operatingSystem,managedDeviceOwnerType,lastSyncDateTime&$top=100`,
        );
        const devices = [
          ...new Map(
            result.items.map((d) => {
              if (typeof d.id !== 'string' || !d.id)
                fail('Intune returned an invalid managed device', 502);
              return [
                d.id,
                {
                  id: d.id,
                  name: text(d.deviceName),
                  operatingSystem: text(d.operatingSystem),
                  ownership: text(d.managedDeviceOwnerType),
                  lastSyncDateTime: text(d.lastSyncDateTime),
                },
              ];
            }),
          ).values(),
        ];
        if (this.store.get('tenant', tenant.id)?.directoryId !== tenant.directoryId)
          fail('Customer connection changed during collection', 409);
        return this.store.put('softwareDiscoveryDevices', {
          id: key,
          tenantId: tenant.id,
          directoryId: tenant.directoryId,
          appId: id,
          fingerprint: app.fingerprint,
          devices,
          pages: result.pages,
          checkedAt: new Date(this.now()).toISOString(),
          complete: true,
        });
      } catch (error) {
        if (old?.directoryId === tenant.directoryId && old?.fingerprint === app.fingerprint)
          return { ...old, stale: true, error: text(error.message) };
        throw error;
      }
    })();
    this.devicePending.set(key, task);
    try {
      return await task;
    } finally {
      this.devicePending.delete(key);
    }
  }
}

export function registerSoftwareDiscovery(scoped, { softwareDiscovery }) {
  const write = (req, res, next) =>
    req.user.role === 'viewer'
      ? res.status(403).json({ error: 'Viewers cannot change installed software discovery' })
      : next();
  scoped.get('/software-discovery', (req, res) => res.json(softwareDiscovery.view(req.tenant.id)));
  scoped.post('/software-discovery/refresh', write, async (req, res) =>
    res.json(await softwareDiscovery.refresh(req.tenant, { force: true, actor: req.user.id })),
  );
  scoped.put('/software-discovery/config', write, (req, res) =>
    res.json(softwareDiscovery.configure(req.tenant, req.body, req.user.id)),
  );
  scoped.post('/software-discovery/:id/resolve', write, (req, res) =>
    res.json(softwareDiscovery.resolve(req.tenant, req.params.id, req.body, req.user.id)),
  );
  scoped.post('/software-discovery/:id/preview', write, (req, res) =>
    res.json(softwareDiscovery.preview(req.tenant, req.params.id, req.body)),
  );
  scoped.get('/software-discovery/:id/devices', async (req, res) =>
    res.json(await softwareDiscovery.devices(req.tenant, req.params.id)),
  );
}
