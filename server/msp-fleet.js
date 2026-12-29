import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { customerTagsSchema, matchesCustomerTags } from './customer-tags.js';
import { enrollmentDrift, baselineDrift } from './msp-readiness.js';
import { cachedRiskFindings } from './cached-risk-findings.js';
import { CustomerObservationCache } from './customer-observation-cache.js';

const limit = z.coerce.number().int().min(1).max(100).default(50);
const offset = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0);
const pageSchema = z.object({ limit, offset }).strict();
const search = z.string().trim().max(150).optional();
const customerQuery = pageSchema.extend({
  search,
  tag: z
    .union([z.string(), z.array(z.string())])
    .transform((values) => [values].flat())
    .pipe(customerTagsSchema)
    .optional(),
});
const boardQuery = pageSchema
  .extend({
    search,
    key: z.string().min(1).max(2200).optional(),
    customerOffset: offset,
  })
  .refine((query) => query.key || !query.customerOffset, 'Choose a row key to page its customers');
const baselineQuery = pageSchema.extend({
  revision: z.coerce.number().int().positive().safe().optional(),
});
const maximumObservations = 5000;
const maximumBoardRows = 5000;
const customerPageSize = 20;
const severity = { critical: 3, warning: 2, info: 1 };
const byName = (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
const maxCount = (a, b) => (Number.isSafeInteger(b) && b >= 0 ? Math.max(a ?? 0, b) : a);
const matches = (phrase, fields) =>
  !phrase || fields.some((field) => field?.toLowerCase().includes(phrase));
const page = (rows, { limit = 50, offset = 0 }) => ({
  items: rows.slice(offset, offset + limit),
  total: rows.length,
  limit,
  offset,
  nextOffset: offset + limit < rows.length ? offset + limit : null,
});

function memo(cache, key, build, maxEntries) {
  if (cache.has(key)) {
    const hit = cache.get(key);
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const value = build();
  if (cache.size >= maxEntries) cache.delete(cache.keys().next().value);
  cache.set(key, value);
  return value;
}

function riskObservations(riskInsight, tenant, key, scopeSize) {
  const rows = cachedRiskFindings(riskInsight, tenant.id, scopeSize).filter((row) => row.severity);
  return {
    truncated: rows.length > maximumObservations,
    observations: rows.slice(0, maximumObservations).flatMap((row) => {
      const eol = row.eol;
      const exploited = new Set(row.exploited);
      // Include version-applicable KEVs even when the per-finding CVE display is capped.
      const ids = [...new Set([...row.cves, ...exploited])];
      const kinds = ids.map((cve) => ({ key: cve, cve, kev: exploited.has(cve) }));
      if (!ids.length || eol) kinds.push({ key: `product:${row.key}`, cve: null, kev: false });
      return kinds
        .filter((item) => !key || item.key === key)
        .map((item) => ({
          ...item,
          name: item.cve || row.product || row.application,
          severity: row.severity,
          deviceCount: row.deviceCount,
          incomplete: !!row.incomplete,
          eol,
        }));
    }),
  };
}

function combine(row, observation, add) {
  row.deviceCount = add
    ? observation.deviceCount === null
      ? row.deviceCount
      : (row.deviceCount ?? 0) + observation.deviceCount
    : maxCount(row.deviceCount, observation.deviceCount);
  row.observationCount += observation.observationCount ?? 1;
  if (observation.severity) {
    if (severity[observation.severity] > (severity[row.severity] || 0))
      row.severity = observation.severity;
    row.kev ||= observation.kev;
    row.eol ||= observation.eol;
    row.incomplete ||= observation.incomplete;
  }
  if (observation.managed) {
    if (add) row.managedCustomerCount++;
    else row.managed = true;
  }
}

function aggregate(customers, read, { key = undefined, customerOffset = 0 }, board) {
  const rows = new Map();
  let truncated = false;
  for (const tenant of customers) {
    const local = new Map();
    const input = read(tenant);
    truncated ||= input.truncated;
    for (const item of input.observations) {
      if (key && item.key !== key) continue;
      if (!rows.has(item.key)) {
        if (rows.size >= maximumBoardRows) {
          truncated = true;
          continue;
        }
        const { name, publisher, platform, architecture, cve } = item;
        rows.set(item.key, {
          key: item.key,
          name,
          ...(board === 'software'
            ? { publisher, platform, architecture, managedCustomerCount: 0 }
            : { cve, severity: null, kev: false, eol: false, incomplete: false }),
          customerCount: 0,
          countedCustomers: 0,
          deviceCount: null,
          observationCount: 0,
          customers: [],
        });
      }
      if (!local.has(item.key))
        local.set(item.key, {
          tenantId: tenant.id,
          customerName: tenant.name,
          deviceCount: null,
          observationCount: 0,
          ...(board === 'software'
            ? { managed: false }
            : { severity: null, kev: false, eol: false, incomplete: false }),
        });
      combine(local.get(item.key), item, false);
    }
    for (const [key, customer] of local) {
      const row = rows.get(key);
      if (row.customerCount >= customerOffset && row.customers.length < customerPageSize)
        row.customers.push(customer);
      row.customerCount++;
      if (customer.deviceCount !== null) row.countedCustomers++;
      combine(row, customer, true);
    }
  }
  return {
    truncated,
    rows: [...rows.values()]
      .map((row) => ({
        ...row,
        customerOffset,
        nextCustomerOffset:
          row.customerCount > customerOffset + customerPageSize
            ? customerOffset + customerPageSize
            : null,
      }))
      .sort(
        (a, b) =>
          (severity[b.severity] || 0) - (severity[a.severity] || 0) ||
          b.customerCount - a.customerCount ||
          a.name.localeCompare(b.name) ||
          a.key.localeCompare(b.key),
      ),
  };
}

/** @param {import('express').Express} app */
export function registerMspFleet(app, { store, worker, canAccess }) {
  const nonce = randomBytes(9).toString('base64url');
  const boards = new Map(),
    software = new CustomerObservationCache(),
    baselines = new Map(),
    baselinePages = new Map(),
    enrollmentCache = new Map();
  const tenantCache = new Map(),
    setCache = new Map();

  const visible = (user) =>
    memo(
      tenantCache,
      store.revisions(['tenant']),
      () =>
        store
          .prepare(
            `SELECT id, json_extract(body,'$.name') AS name,
        json_extract(body,'$.tags') AS tags, json_extract(body,'$.directoryId') AS directoryId,
        json_extract(body,'$.directoryChangedAt') AS directoryChangedAt,
        json_extract(body,'$.connectionStatus') AS connectionStatus,
        json_extract(body,'$.defaultAppSetId') AS defaultAppSetId,
        json_extract(body,'$.defaultAppSetRevision') AS defaultAppSetRevision
        FROM records WHERE kind='tenant'`,
          )
          .all()
          .map((tenant) => ({
            ...tenant,
            tags: JSON.parse(tenant.tags || '[]'),
          }))
          .sort(byName),
      1,
    ).filter((tenant) => canAccess(user, tenant.id));

  const scope = (user) => {
    const tenants = visible(user);
    let change = store.globalConsoleRevision;
    for (const tenant of tenants)
      change = Math.max(change, store.tenantConsoleRevisions.get(tenant.id) || 0);
    return {
      tenants,
      revision: `${nonce}.${change}`,
      key: JSON.stringify([change, tenants.map((tenant) => tenant.id)]),
    };
  };
  const operator = (req, res, next) => {
    if (req.user.portalOnly || !['admin', 'operator'].includes(req.user.role))
      return res.status(403).json({ error: 'Operator access is required' });
    next();
  };

  app.get('/api/msp/customers', (req, res) => {
    const query = customerQuery.parse(req.query);
    const { tenants, revision } = scope(req.user);
    const filtered = tenants.filter(
      (t) =>
        matches(query.search?.toLowerCase(), [t.name, t.id]) && matchesCustomerTags(t, query.tag),
    );
    const result = page(filtered, query);
    res.json({
      ...result,
      revision,
      items: result.items.map(({ id, name, tags, directoryId, connectionStatus }) => ({
        id,
        name,
        tags,
        directoryId,
        connectionStatus,
      })),
    });
  });

  let lastCatalogue = worker.softwareDiscovery.catalogue?.entries;
  let catalogueRevision = 0;
  for (const board of ['software', 'risk']) {
    app.get(`/api/msp/fleet/${board}`, operator, (req, res) => {
      const query = boardQuery.parse(req.query);
      const { tenants, revision, key } = scope(req.user);
      const tick = board === 'risk' ? Math.floor(worker.riskInsight.now() / 60000) : null;
      const catalogue = worker.softwareDiscovery.catalogue?.entries;
      // Catalogue refresh can replace its in-memory entries without writing a store record.
      if (board === 'software' && catalogue !== lastCatalogue) {
        lastCatalogue = catalogue;
        catalogueRevision++;
      }
      const dataRevision = board === 'risk' ? tick : catalogueRevision;
      const enabled = board === 'risk' ? worker.riskInsight.config().enabled : true;
      const result = enabled
        ? memo(
            boards,
            JSON.stringify([key, board, dataRevision, query.key, query.customerOffset]),
            () =>
              aggregate(
                tenants,
                (tenant) =>
                  board === 'risk'
                    ? riskObservations(worker.riskInsight, tenant, query.key, tenants.length)
                    : software.read(
                        tenant.id,
                        `${store.tenantConsoleRevisions.get(tenant.id) || 0}.${catalogueRevision}`,
                        tenants.length,
                        () =>
                          worker.softwareDiscovery.fleetObservations(tenant, maximumObservations),
                      ),
                query,
                board,
              ),
            6,
          )
        : { rows: [], truncated: false };
      const filtered = result.rows.filter((r) =>
        matches(query.search?.toLowerCase(), [r.name, r.publisher, r.cve]),
      );
      res.json({
        ...page(filtered, query),
        revision: `${revision}.${dataRevision}`,
        enabled,
        truncated: result.truncated,
      });
    });
  }

  function loadEnrollments(tenantId) {
    return memo(
      enrollmentCache,
      JSON.stringify([tenantId, store.tenantConsoleRevisions.get(tenantId) || 0]),
      () =>
        new Map(
          store
            .prepare(
              `SELECT id, json_extract(body,'$.directoryId') AS directoryId,
        json_extract(body,'$.updatedAt') AS updatedAt,
        json_extract(body,'$.appSetRevision') AS appSetRevision,
        json_extract(body,'$.appliedConfigurationRevision') AS appliedConfigurationRevision
        FROM records WHERE kind='enrollment' AND tenant=?`,
            )
            .all(tenantId)
            .map((row) => [row.id, row]),
        ),
      200,
    );
  }

  function baseline(set, revision, currentScope, enrollments = loadEnrollments) {
    return memo(
      baselines,
      JSON.stringify([currentScope.key, set.id, revision]),
      () => {
        const pinned = worker.mspManagement.revision('appSet', set.id, revision);
        const counts = { current: 0, drifted: 0, missing: 0, unknown: 0 };
        const customers = currentScope.tenants.map((tenant) => {
          const saved = enrollments(tenant.id);
          const rows = pinned.entries.map((entry) => {
            const row = saved.get(`${tenant.id}:${set.id}:${entry.entryId}`);
            const enrollment =
              row &&
              (row.directoryId
                ? row.directoryId === tenant.directoryId
                : !tenant.directoryChangedAt || row.updatedAt > tenant.directoryChangedAt)
                ? row
                : null;
            return {
              drift: enrollmentDrift(enrollment, entry.libraryRevision),
              appliedAppSetRevision: enrollment?.appSetRevision ?? null,
            };
          });
          const ready = baselineDrift(rows, revision);
          const missingEntries = rows.filter((r) => r.drift === 'not-enrolled').length;
          const status =
            ready === 'not-enrolled' || (ready === 'unknown' && missingEntries) ? 'missing' : ready;
          counts[status]++;
          return {
            tenantId: tenant.id,
            customerName: tenant.name,
            status,
            entryCount: rows.length,
            missingEntries,
            defaultRevision:
              tenant.defaultAppSetId === set.id ? tenant.defaultAppSetRevision : null,
          };
        });
        return { customers, counts, name: pinned.name };
      },
      16,
    );
  }

  app.get('/api/msp/fleet/baselines', operator, (req, res) => {
    const query = pageSchema.parse(req.query);
    const current = scope(req.user);
    const sets = memo(
      setCache,
      store.revisions(['appSet']),
      () => store.all('appSet').sort(byName),
      1,
    );
    const older = new Map();
    for (const tenant of current.tenants)
      if (tenant.defaultAppSetId && tenant.defaultAppSetRevision) {
        if (!older.has(tenant.defaultAppSetId)) older.set(tenant.defaultAppSetId, new Set());
        older.get(tenant.defaultAppSetId).add(tenant.defaultAppSetRevision);
      }
    const refs = sets.flatMap((set) => [
      [set, set.revision],
      ...[...(older.get(set.id) || [])]
        .filter((r) => r < set.revision)
        .sort((a, b) => b - a)
        .map((r) => [set, r]),
    ]);
    const result = page(refs, query);
    const items = memo(
      baselinePages,
      JSON.stringify([current.key, query.offset, query.limit]),
      () => {
        // This page can visit the same customer for many sets. Decode its enrollment projection once.
        const projections = new Map();
        const enrollments = (id) => {
          if (!projections.has(id)) projections.set(id, loadEnrollments(id));
          return projections.get(id);
        };
        return result.items.map(([set, revision]) => {
          const { counts, name } = baseline(set, revision, current, enrollments);
          return {
            appSetId: set.id,
            name,
            appSetRevision: revision,
            headRevision: set.revision,
            counts,
          };
        });
      },
      8,
    );
    res.json({ ...result, revision: current.revision, items });
  });
  app.get('/api/msp/fleet/baselines/:id', operator, (req, res) => {
    const query = baselineQuery.parse(req.query);
    const current = scope(req.user);
    const set = worker.mspManagement.find('appSet', req.params.id);
    const revision = query.revision ?? set.revision;
    const { customers, counts, name } = baseline(set, revision, current);
    res.json({
      ...page(customers, query),
      revision: current.revision,
      appSetId: set.id,
      name,
      appSetRevision: revision,
      headRevision: set.revision,
      counts,
    });
  });
}
