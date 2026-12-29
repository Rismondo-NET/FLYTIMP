import { orderedDeploymentLine } from './assignment-inheritance.js';
import { compareVersions } from './domain.js';
import { uploadInCurrentDirectory } from './upload-state.js';
import { deliveryLineKey } from './write-gate.js';

const byId = (rows) => new Map(rows.map((row) => [row.id, row]));

function publicationsByRecipe(publications) {
  const grouped = new Map();
  for (const publication of publications) {
    const rows = grouped.get(publication.recipeId) || [];
    rows.push(publication);
    grouped.set(publication.recipeId, rows);
  }
  return grouped;
}

/** Reuse the records already read for workspace state. Activity reads them on demand per request. */
export function deploymentJobOutcomeReader(store, tenant, collections = {}) {
  const tenantId = tenant.id;
  const lines = new Map();
  let flows, builds, recipes, removals, publications;
  const lookups = {
    flow: (id) =>
      (flows ??= byId(collections.deploymentFlows ?? store.all('deploymentFlow', tenantId))).get(
        id,
      ),
    build: (id) =>
      (builds ??= byId(collections.builds ?? store.overviews('build', tenantId))).get(id),
    recipe: (id) =>
      (recipes ??= byId(collections.recipes ?? store.all('recipe', tenantId))).get(id),
    removed: (appId) =>
      (removals ??= byId(store.all('appRemoval', tenantId))).has(tenantId + ':' + appId),
    line(recipeId, updatesOnly) {
      const key = deliveryLineKey(recipeId, updatesOnly);
      if (!lines.has(key)) {
        publications ??=
          collections.publicationsByRecipe ??
          publicationsByRecipe(store.all('publication', tenantId));
        lines.set(key, orderedDeploymentLine(publications.get(recipeId) || [], updatesOnly));
      }
      return lines.get(key);
    },
  };
  return (job) => deploymentJobOutcome(store, tenant, job, lookups);
}

function laterWorkflowDelivery(store, tenant, job, flow, lookups) {
  if (
    !['cancelled', 'completed'].includes(flow?.status) ||
    !['failed', 'interrupted'].includes(job.status) ||
    job.kind !== 'publish' ||
    job.uploadAttempted !== false ||
    job.result?.publicationId ||
    job.payload.replacement ||
    !tenant.directoryId ||
    (flow.directoryId && flow.directoryId !== tenant.directoryId) ||
    !uploadInCurrentDirectory(job, tenant)
  )
    return undefined;
  const { buildId, recipeId, updatesOnly } = job.payload;
  const build =
    buildId && (lookups ? lookups.build(buildId) : store.get('build', buildId, tenant.id));
  const version = build?.recipeId === recipeId ? build?.release?.version : undefined;
  const finished = Date.parse(job.finishedAt || job.startedAt || job.createdAt);
  if (!version || !Number.isFinite(finished)) return undefined;
  const line = lookups
    ? lookups.line(recipeId, !!updatesOnly)
    : orderedDeploymentLine(
        store
          .all('publication', tenant.id)
          .filter((publication) => publication.recipeId === recipeId),
        !!updatesOnly,
      );
  const delivered = line.find(
    (p) =>
      (!p.directoryId || p.directoryId === tenant.directoryId) &&
      (!p.configurationStatus || p.configurationStatus === 'completed') &&
      Date.parse(p.createdAt) > finished &&
      p.version &&
      compareVersions(p.version, version) >= 0 &&
      !(lookups
        ? lookups.removed(p.appId)
        : store.get('appRemoval', `${tenant.id}:${p.appId}`, tenant.id)),
  );
  if (!delivered) return undefined;
  const recipe = lookups ? lookups.recipe(recipeId) : store.get('recipe', recipeId, tenant.id);
  return {
    application: recipe?.name || build.recipe?.name || 'The application',
    version: delivered.version,
  };
}

export function deploymentJobOutcome(store, tenant, job, lookups = undefined) {
  const guidedId = job.payload?.guidedId;
  if (!guidedId) return {};
  const flow = lookups ? lookups.flow(guidedId) : store.get('deploymentFlow', guidedId, tenant.id);
  const laterDelivery = laterWorkflowDelivery(store, tenant, job, flow, lookups);
  return {
    deploymentWorkflow: {
      status: flow?.status || 'unavailable',
      stoppedError: flow?.stoppedError || (flow?.status === 'attention' ? flow.error : undefined),
      stoppedCode: flow?.stoppedCode || (flow?.status === 'attention' ? flow.code : undefined),
    },
    ...(laterDelivery ? { laterDelivery } : {}),
  };
}
