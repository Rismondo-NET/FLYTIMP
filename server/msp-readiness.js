import { z } from 'zod';
import { connectionFingerprint } from './connection-identity.js';

const fail = (message, status) => {
  throw Object.assign(Error(message), { status });
};
const id = z.string().min(1).max(200);
const querySchema = z
  .object({
    tenantIds: z.union([id, z.array(id).min(1).max(200)]).optional(),
  })
  .strict();
const normalized = (name) =>
  String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

function options(key, candidates) {
  const pattern = normalized(key);
  if (!pattern) return [];
  return candidates
    .filter((c) => (' ' + normalized(c.name) + ' ').includes(' ' + pattern + ' '))
    .sort(
      (a, b) =>
        Number(normalized(b.name) === pattern) - Number(normalized(a.name) === pattern) ||
        a.name.localeCompare(b.name) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, 10);
}

function mapping(key, ids, candidates, complete) {
  return {
    key,
    status:
      ids.length && (!complete || ids.every((id) => candidates.some((c) => c.id === id)))
        ? 'ready'
        : 'missing',
    ids,
    suggestions: options(key, candidates),
  };
}

export function enrollmentDrift(enrollment, pinnedRevision) {
  const appliedRevision = enrollment?.appliedConfigurationRevision ?? null;
  return !enrollment
    ? 'not-enrolled'
    : appliedRevision === null
      ? 'unknown'
      : appliedRevision !== pinnedRevision
        ? 'drifted'
        : 'current';
}

export function baselineDrift(rows, revision) {
  if (
    rows.some(
      (r) =>
        r.drift === 'drifted' ||
        (r.appliedAppSetRevision !== null && r.appliedAppSetRevision !== revision),
    )
  )
    return 'drifted';
  if (rows.every((r) => r.drift === 'not-enrolled')) return 'not-enrolled';
  if (rows.every((r) => r.drift === 'current')) return 'current';
  return 'unknown';
}

async function matrix(store, worker, setId, tenants, authorize) {
  const service = worker.mspManagement;
  const set = service.find('appSet', setId);
  const entries = service.revision('appSet', set.id, set.revision).entries.map((entry) => ({
    entry,
    library: service.revision('library', entry.libraryId, entry.libraryRevision),
    headRevision: service.find('library', entry.libraryId).revision,
  }));
  const needsFilters = entries.some(({ library }) => library.mappingIntent?.filterKeys?.length);
  const customers = [];
  for (const tenant of tenants) {
    authorize(tenant.id);
    const groupSync = store.get('groupSync', tenant.id, tenant.id);
    const complete =
      !!tenant.directoryId &&
      groupSync?.directoryId === tenant.directoryId &&
      !!groupSync.complete &&
      !groupSync.error;
    const groups = tenant.directoryId
      ? store
          .all('group', tenant.id)
          .filter((g) => g.directoryId === tenant.directoryId)
          .map((g) => ({ id: g.groupId, name: g.displayName }))
      : [];
    let filters = [],
      filterStatus = 'not-needed';
    if (needsFilters) {
      filterStatus = 'unavailable';
      if (tenant.directoryId) {
        try {
          const result = await worker.assignmentControls.filters(tenant);
          filters = result.filters
            .filter((f) => f.supported)
            .map((f) => ({ id: f.id, name: f.name }));
          filterStatus = 'ready';
        } catch {
          // The saved directory binding can still be shown when the selector is unavailable.
        }
      }
    }
    authorize(tenant.id);
    if (connectionFingerprint(store.get('tenant', tenant.id)) !== connectionFingerprint(tenant))
      fail('Customer directory changed. Reload binding readiness.', 409);
    const rows = entries.map(({ entry, library, headRevision }) => {
      const saved = service.binding(tenant, entry.entryId);
      const binding =
        tenant.directoryId && saved?.directoryId === tenant.directoryId ? saved : null;
      const enrollment = store.get(
        'enrollment',
        `${tenant.id}:${set.id}:${entry.entryId}`,
        tenant.id,
      );
      const appliedRevision = enrollment?.appliedConfigurationRevision ?? null;
      const appliedAppSetRevision = enrollment?.appSetRevision ?? null;
      const groupMappings = (library.mappingIntent?.groupKeys || []).map((key) =>
        mapping(
          key,
          Object.hasOwn(binding?.groups || {}, key) ? binding.groups[key] : [],
          groups,
          complete,
        ),
      );
      const filterMappings = (library.mappingIntent?.filterKeys || []).map((key) =>
        mapping(
          key,
          Object.hasOwn(binding?.filters || {}, key) ? [binding.filters[key]] : [],
          filters,
          filterStatus === 'ready',
        ),
      );
      return {
        entryId: entry.entryId,
        libraryId: entry.libraryId,
        name: library.name,
        pinnedRevision: entry.libraryRevision,
        libraryHeadRevision: headRevision,
        libraryUpdateAvailable: headRevision > entry.libraryRevision,
        appliedRevision,
        appliedAppSetRevision,
        bindingRevision: saved?.revision || 0,
        ready: [...groupMappings, ...filterMappings].every((m) => m.status === 'ready'),
        drift: enrollmentDrift(enrollment, entry.libraryRevision),
        groups: groupMappings,
        filters: filterMappings,
      };
    });
    customers.push({
      tenantId: tenant.id,
      customerName: tenant.name,
      directoryId: tenant.directoryId || null,
      groupSnapshotComplete: complete,
      filterStatus,
      libraryUpdateAvailable: rows.some((r) => r.libraryUpdateAvailable),
      ready: rows.every((r) => r.ready),
      drift: baselineDrift(rows, set.revision),
      entries: rows,
    });
  }
  for (const tenant of tenants) {
    authorize(tenant.id);
    if (connectionFingerprint(store.get('tenant', tenant.id)) !== connectionFingerprint(tenant))
      fail('Customer directory changed. Reload binding readiness.', 409);
  }
  if (service.find('appSet', setId).revision !== set.revision)
    fail('Application set changed. Reload binding readiness.', 409);
  return { appSetId: set.id, appSetName: set.name, appSetRevision: set.revision, customers };
}

export function registerMspPhase3b(app, { store, worker, mspOnly, canAccess, buildResponses }) {
  const authorize = (req, tenantId) => {
    const user = store.get('user', req.user.id);
    if (
      !user ||
      user.disabled ||
      user.portalOnly ||
      !['admin', 'operator'].includes(user.role) ||
      !canAccess(user, tenantId)
    )
      fail('Customer outside your operator access scope', 403);
  };
  app.get('/api/app-sets/:id/binding-readiness', async (req, res) => {
    if (!['admin', 'operator'].includes(req.user.role)) fail('Operator access is required', 403);
    const { tenantIds } = querySchema.parse(req.query);
    const check = (tenantId) => authorize(req, tenantId);
    const tenantList =
      tenantIds === undefined
        ? store.all('tenant').filter((tenant) => canAccess(req.user, tenant.id))
        : [...new Set([tenantIds].flat())].map((tenantId) => {
            check(tenantId);
            return worker.mspManagement.find('tenant', tenantId);
          });
    res.json(await matrix(store, worker, req.params.id, tenantList, check));
  });
  app.post('/api/campaigns/:id/retry-preview', mspOnly, (req, res) =>
    res.json(
      worker.mspManagement.retryAllPreview(req.params.id, req.user.id, (tenantId) =>
        authorize(req, tenantId),
      ),
    ),
  );
  app.post('/api/campaigns/:id/resume', mspOnly, async (req, res) =>
    res.json({
      targets: (
        await worker.mspManagement.retryAll(req.params.id, req.body, req.user.id, (tenantId) =>
          authorize(req, tenantId),
        )
      ).map(buildResponses.campaignTarget),
    }),
  );
  app.post('/api/msp/bulk/:id/retry-preview', mspOnly, async (req, res) =>
    res.json(
      await worker.mspBulk.retryAllPreview(req.params.id, req.user.id, (tenantId) =>
        authorize(req, tenantId),
      ),
    ),
  );
  app.post('/api/msp/bulk/:id/resume', mspOnly, async (req, res) =>
    res.json({
      targets: await worker.mspBulk.retryAll(req.params.id, req.body, req.user.id, (tenantId) =>
        authorize(req, tenantId),
      ),
    }),
  );
}
