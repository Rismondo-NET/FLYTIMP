import { ringsSchema } from './domain.js';
import { readLineStatuses, unexplainedLine } from './line-status.js';
import { policyDeployments } from './update-policy.js';

// Allow two normal daily source checks for an automatic line to catch up.
export const UPDATE_STALL_AFTER_MS = 48 * 3600000;
const day = 24 * 3600000;

/** Select overdue automatic lines from the same facts shown in the application. */
export function updateStalls(
  store,
  tenant,
  {
    recipes = store.all('recipe', tenant.id),
    publications = store.all('publication', tenant.id),
    jobs = store.overviews('job', tenant.id),
    subscriptions = store.all('subscription', tenant.id),
    rollouts = store.all('rollout', tenant.id),
    workflows = {},
    releases = undefined,
    sourceIssues = undefined,
    signals = undefined,
    permissionError = undefined,
    assignmentStatus = undefined,
    now = store.now(),
  } = {},
) {
  const stalls = [],
    evaluated = new Set();
  if (!tenant.directoryId || !Number.isFinite(now)) return { stalls, evaluated };
  const facts = readLineStatuses(store, tenant, {
    recipes,
    publications,
    jobs,
    subscriptions,
    rollouts,
    workflows,
    releases,
    sourceIssues,
    signals,
    permissionError,
    assignmentStatus,
    now,
  });
  const byRecipe = new Map();
  for (const pub of publications) {
    if (pub.tenantId !== tenant.id || (pub.directoryId && pub.directoryId !== tenant.directoryId))
      continue;
    if (!byRecipe.has(pub.recipeId)) byRecipe.set(pub.recipeId, []);
    byRecipe.get(pub.recipeId).push(pub);
  }
  const template = store.get('ringTemplate', tenant.id)?.rings;
  const counts = new Map();
  for (const sub of subscriptions) counts.set(sub.recipeId, (counts.get(sub.recipeId) || 0) + 1);
  for (const sub of subscriptions) {
    if (counts.get(sub.recipeId) !== 1 || !sub.enabled || !sub.autoBuild || !sub.autoPublish)
      continue;
    const mode = sub.assignmentMode || 'rings';
    if (!['none', 'rings', 'direct', 'inherit'].includes(mode)) continue;
    if (mode === 'rings') {
      const parsed = ringsSchema.safeParse(sub.rings || template);
      if (parsed.success && parsed.data.some((ring) => ring.intent !== 'required')) continue;
    }
    const hasCoverage = new Set(
      policyDeployments(sub, byRecipe.get(sub.recipeId))
        .filter((line) => line.covered)
        .map((line) => (line.updatesOnly ? 'update' : 'install')),
    );
    const behind = (facts[sub.recipeId] || [])
      .map((line) => ({
        ...line,
        since: mode === 'none' ? line.uploadBehindSince : line.behindSince,
      }))
      .filter((line) => line.since && hasCoverage.has(line.purpose));
    if (!behind.length) continue;
    const overdue = behind.filter((line) => now - Date.parse(line.since) > UPDATE_STALL_AFTER_MS),
      lines = overdue.filter((line) => line.action?.type !== 'stopped-update');
    // The decision about a stopped update has its own alert. Until then it is not on its way.
    if (lines.length || !overdue.length) evaluated.add(sub.recipeId);
    if (!lines.length) continue;
    const oldest = lines.reduce((first, line) => (line.since < first.since ? line : first));
    const explanation = lines.find((line) => line.reason !== unexplainedLine);
    stalls.push({
      recipeId: sub.recipeId,
      version: oldest.vendorVersion,
      since: oldest.since,
      days: Math.floor((now - Date.parse(oldest.since)) / day),
      delivery: mode !== 'none',
      ...(explanation ? { cause: { detail: explanation.reason, action: explanation.action } } : {}),
      lines: lines.map((line) => ({
        updatesOnly: line.purpose === 'update',
        label: line.purpose === 'update' ? 'Update-only app' : 'Installation app',
        version: mode === 'none' ? line.intuneVersion : line.assignedVersion,
      })),
    });
  }
  return { stalls, evaluated };
}
