import { hostname } from 'node:os';
import { promises as fs } from 'node:fs';
import { retentionStatus } from './retention-status.js';
import { retentionSchema } from './storage.js';

const storageReasonCopy = new Map([
  ['Use this profile’s reviewed retention cleanup', 'Own rule applies'],
  [
    'Local cleanup disabled by this application’s policy',
    'Automatic cleanup is off for this application',
  ],
  ['Failed/orphan grace period', 'Output in grace period'],
]);

async function volume(path) {
  try {
    return (await fs.stat(path, { bigint: true })).dev || null;
  } catch {
    return null;
  }
}

async function maintenanceVolumeUsage(artifactRoot, { roots, lastScan }) {
  if (!lastScan) return undefined;
  const totals = new Map();
  for (const { kind, bytes } of lastScan.entries || [])
    totals.set(kind, (totals.get(kind) || 0) + bytes);
  const artifactVolume = await volume(artifactRoot);
  const rootVolumes = await Promise.all(
    [...totals].map(async ([kind, bytes]) => ({ device: await volume(roots[kind]), bytes })),
  );
  const usage = { sameVolumeBytes: 0, otherVolumeBytes: 0, unknownVolumeBytes: 0 };
  for (const { device, bytes } of rootVolumes) {
    if (!device || !artifactVolume) usage.unknownVolumeBytes += bytes;
    else if (device === artifactVolume) usage.sameVolumeBytes += bytes;
    else usage.otherVolumeBytes += bytes;
  }
  return usage;
}

export async function storageOverview(storage, maintenance, tenant) {
  const store = storage.store,
    r = storage.retentionRecovery,
    plan = await storage.plan();
  const applications = store.all('recipe', tenant.id).map((recipe) => ({
    id: recipe.id,
    name: recipe.name,
    profileName: recipe.profileName,
    policy: r.policy(tenant, recipe.id),
    automation: r.automatic.status(tenant, recipe.id),
    local: retentionStatus(store, tenant, recipe),
    intune: retentionStatus(store, tenant, recipe, { intune: true }),
  }));
  const entries = plan.entries.map((entry) => ({
    ...entry,
    reasons: entry.reasons.map((reason) => storageReasonCopy.get(reason) ?? reason),
    builds: (entry.buildIds || []).map((id) => {
      const b = store.get('build', id),
        recipe = store.get('recipe', b.recipeId, b.tenantId);
      return {
        id,
        name: recipe?.name || b.recipe?.name || 'Removed application',
        profileName: recipe?.profileName || b.recipe?.profileName,
        customer: store.get('tenant', b.tenantId)?.name || b.tenantId,
        version: b.release?.version,
        architecture: b.release?.architecture,
      };
    }),
  }));
  const lastRun = store.get('storageRun', 'last'),
    status = maintenance.status();
  return {
    host: hostname(),
    tenantId: tenant.id,
    directoryId: tenant.directoryId || '',
    customer: tenant.name,
    checkedAt: new Date(storage.now()).toISOString(),
    intuneDefault: r.customerIntune.state(tenant),
    local: {
      ...plan,
      entries,
      lastRun,
      nextRunAt: plan.policy.enabled
        ? new Date(Math.max(storage.now(), Date.parse(lastRun?.at || 0) + 3600000)).toISOString()
        : null,
    },
    applications,
    maintenance: {
      ...status,
      backupInformation: await maintenance.backupInformation(),
      volumeUsage: await maintenanceVolumeUsage(storage.root, status),
    },
  };
}
export function registerStorageOverview(app, { storage, maintenance, store, adminOnly }) {
  app.get('/api/storage/overview', adminOnly, async (req, res) => {
    const tenant = store.get('tenant', req.query.tenantId);
    if (!tenant) return res.status(404).json({ error: 'Customer not found' });
    res.json(await storageOverview(storage, maintenance, tenant));
  });
  app.post('/api/storage/policy/preview', adminOnly, async (req, res) =>
    res.json(await storage.plan(storage.now(), undefined, retentionSchema.parse(req.body))),
  );
  app.get('/api/storage/maintenance/legacy/preview', adminOnly, async (_req, res) =>
    res.json(await maintenance.legacyPreview()),
  );
  app.post('/api/storage/maintenance/legacy/confirm', adminOnly, async (req, res) =>
    res.json(await maintenance.acceptLegacy(req.body, req.user.id)),
  );
  app.post('/api/storage/maintenance/preview', adminOnly, async (req, res) =>
    res.json(await maintenance.plan(req.body.policy)),
  );
  app.put('/api/storage/maintenance/policy', adminOnly, async (req, res) =>
    res.json(await maintenance.save(req.body, req.user.id)),
  );
  app.post('/api/storage/maintenance/cleanup', adminOnly, async (req, res) =>
    res.json(await maintenance.clean(req.body, req.user.id)),
  );
}
