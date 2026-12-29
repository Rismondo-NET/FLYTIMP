import { storedAssignmentStatus } from './assignment-evidence.js';
import { newestPublicationFirst } from './assignment-inheritance.js';

function assignmentSummary(evidence) {
  const assigned = evidence.filter((item) => item.assigned === true);
  if (!assigned.length)
    return {
      status: evidence.every((item) => item.assigned === false) ? 'unassigned' : 'unknown',
    };

  const byIntent = new Map();
  for (const { targets } of assigned)
    for (const { intent, target } of targets || []) {
      const type = String(target?.['@odata.type'] || '').replace(/^#/, '');
      const category =
        {
          'microsoft.graph.groupAssignmentTarget': 'groups',
          'microsoft.graph.exclusionGroupAssignmentTarget': 'excluded',
          'microsoft.graph.allDevicesAssignmentTarget': 'allDevices',
          'microsoft.graph.allLicensedUsersAssignmentTarget': 'allUsers',
        }[type] || 'other';
      const groups = byIntent.get(intent) || new Map();
      const unique = groups.get(category) || new Set();
      unique.add(target?.groupId || target?.['@odata.type'] || category);
      groups.set(category, unique);
      byIntent.set(intent, groups);
    }
  if (!byIntent.size) return { status: 'assigned' };
  return {
    status: 'assigned',
    targets: Object.fromEntries(
      [...byIntent].map(([intent, groups]) => [
        intent,
        Object.fromEntries([...groups].map(([category, unique]) => [category, unique.size])),
      ]),
    ),
    ...(evidence.some((item) => item.assigned !== false && !item.targets?.length)
      ? { partial: true }
      : {}),
  };
}

const currentRecord = (item, tenant) =>
  !item.deletedAt && (!item.directoryId || item.directoryId === tenant.directoryId);
const needsConfiguration = (publication) =>
  ['pending', 'failed'].includes(publication.configurationStatus);
const sinceDirectoryChange = (timestamp, tenant) =>
  !tenant.directoryChangedAt || Date.parse(timestamp) >= Date.parse(tenant.directoryChangedAt);

function scopedUpload(job, tenant, publications, builds) {
  if (!tenant.directoryId) return false;
  const payload = job.payload,
    publication = [
      job.result?.publicationId,
      payload?.replacement?.publicationId,
      payload?.publicationId,
      payload?.publicationKey,
    ]
      .map((id) => publications.get(id))
      .find(Boolean),
    directoryIds = [
      job.directoryId,
      payload?.directoryId,
      payload?.replacement?.directoryId,
      publication?.directoryId,
    ].filter(Boolean);
  if (directoryIds.length) return directoryIds.every((id) => id === tenant.directoryId);
  const build = builds.get(payload?.buildId || job.result?.buildId || publication?.buildId);
  if (build?.directoryId) return build.directoryId === tenant.directoryId;
  // The worker resolves the connection when it runs the upload, which can be later than queueing.
  return sinceDirectoryChange(publication?.createdAt || job.startedAt || job.createdAt, tenant);
}

function collectJobs(jobs, tenant, publications, builds) {
  const byRecipe = new Map();
  for (const job of jobs) {
    const recipeId = job.payload?.recipeId;
    if (
      !recipeId ||
      job.dismissedAt ||
      !['build', 'publish'].includes(job.kind) ||
      (job.kind === 'publish' && !scopedUpload(job, tenant, publications, builds))
    )
      continue;
    const appJobs = byRecipe.get(recipeId) || new Map();
    const work = appJobs.get(job.kind) || { counts: new Map(), latest: undefined };
    if (['queued', 'running'].includes(job.status))
      work.counts.set(job.status, (work.counts.get(job.status) || 0) + 1);
    if (!work.latest || newestPublicationFirst(job, work.latest) < 0) work.latest = job;
    appJobs.set(job.kind, work);
    byRecipe.set(recipeId, appJobs);
  }
  return byRecipe;
}

function scopedRollout(item, tenant, publications, publicationsByApp, assignmentStatus) {
  if (!currentRecord(item, tenant)) return false;
  const publication =
    publications.get(item.publicationId || item.targetPublicationId) ||
    publicationsByApp.get(item.targetAppId || item.appId);
  if (!publication) return !!item.directoryId;
  if (!currentRecord(publication, tenant)) return false;
  return (
    !!(item.directoryId || publication.directoryId) ||
    (!assignmentStatus.missing(publication) && sinceDirectoryChange(publication.createdAt, tenant))
  );
}

function rolloutSummary(entries, lines, publications) {
  const rank = { active: 0, paused: 0, failed: 0, planned: 1, completed: 2 };
  let current;
  for (const entry of entries || []) {
    if (entry.status === 'completed') {
      const target =
        entry.appId ||
        entry.targetAppId ||
        publications.get(entry.publicationId || entry.targetPublicationId)?.appId;
      if (
        !lines.some(
          ({ assigned, uploaded }) =>
            target && (target === assigned?.appId || target === uploaded?.appId),
        )
      )
        continue;
    }
    if (
      !current ||
      rank[entry.status] < rank[current.status] ||
      (rank[entry.status] === rank[current.status] && newestPublicationFirst(entry, current) < 0)
    )
      current = entry;
  }
  if (!current) return undefined;
  const pendingRing = current.rings?.findIndex((ring) => ring.status !== 'assigned');
  return {
    status: current.status,
    ring: pendingRing >= 0 ? pendingRing + 1 : undefined,
    rings: current.rings?.length,
  };
}

export function applicationListFacts(
  store,
  tenant,
  {
    recipes,
    byRecipe,
    jobs,
    resolutions,
    rollouts,
    builds,
    transitions = store.all('versionTransition', tenant.id),
    observed = undefined,
    now = store.now(),
  },
) {
  const connected = !!tenant.directoryId,
    assignmentStatus = connected
      ? observed || storedAssignmentStatus(store, tenant, now, { includeTargets: true, jobs })
      : null,
    removed = new Set(
      connected ? store.all('appRemoval', tenant.id).map((item) => item.appId) : [],
    ),
    publications = new Map(),
    publicationsByApp = new Map(),
    rolloutsByRecipe = new Map();
  for (const list of byRecipe.values())
    for (const pub of list) {
      publications.set(pub.id, pub);
      const other = publicationsByApp.get(pub.appId);
      if (pub.appId && (!other || newestPublicationFirst(pub, other) < 0))
        publicationsByApp.set(pub.appId, pub);
    }
  if (connected)
    for (const item of [...rollouts, ...transitions]) {
      if (
        !scopedRollout(item, tenant, publications, publicationsByApp, assignmentStatus) ||
        !['active', 'paused', 'failed', 'planned', 'completed'].includes(item.status)
      )
        continue;
      const own = rolloutsByRecipe.get(item.recipeId) || [];
      own.push(item);
      rolloutsByRecipe.set(item.recipeId, own);
    }
  const jobsByRecipe = collectJobs(
    jobs,
    tenant,
    publications,
    new Map(builds.map((build) => [build.id, build])),
  );

  return Object.fromEntries(
    recipes.map((recipe) => {
      const published = (connected ? byRecipe.get(recipe.id) || [] : [])
        .filter((pub) => currentRecord(pub, tenant) && pub.appId && !removed.has(pub.appId))
        .sort(newestPublicationFirst);
      const candidates = published.filter((pub) => !assignmentStatus.missing(pub)),
        ready = candidates.filter((pub) => !needsConfiguration(pub)),
        evidence = new Map(ready.map((pub) => [pub, assignmentStatus.evidence(pub)])),
        lines = [];
      for (const updatesOnly of [false, true]) {
        const newest = candidates.find((pub) => !!pub.updatesOnly === updatesOnly);
        if (!newest) continue;
        const uploaded = ready.find((pub) => !!pub.updatesOnly === updatesOnly),
          assigned = ready.find(
            (pub) => !!pub.updatesOnly === updatesOnly && evidence.get(pub).assigned === true,
          );
        lines.push({
          purpose: updatesOnly ? 'update' : 'install',
          assigned,
          uploaded,
          configuration: needsConfiguration(newest) ? newest : undefined,
        });
      }
      // A fresh inventory that proves an earlier upload is gone also proves it has no assignments.
      const assignmentEvidence = published
        .filter((pub) => !needsConfiguration(pub))
        .map((pub) => evidence.get(pub) || { assigned: false });
      const appJobs = [];
      for (const [kind, { counts, latest }] of jobsByRecipe.get(recipe.id) || []) {
        for (const [status, count] of counts) appJobs.push({ kind, status, count });
        if (
          !counts.size &&
          ['failed', 'interrupted'].includes(latest.status) &&
          !resolutions.has(latest.id)
        )
          appJobs.push({ kind, status: latest.status, count: 1 });
      }
      return [
        recipe.id,
        {
          intune: lines.map(({ purpose, assigned, uploaded, configuration }) => ({
            purpose,
            assignedVersion: assigned?.version,
            uploadedVersion: uploaded?.version,
            configurationVersion: configuration?.version,
            configurationStatus: configuration?.configurationStatus,
          })),
          lastUploadAt: ready[0]?.createdAt,
          assignments: assignmentEvidence.length
            ? assignmentSummary(assignmentEvidence)
            : undefined,
          rollout: rolloutSummary(rolloutsByRecipe.get(recipe.id), lines, publications),
          jobs: appJobs,
        },
      ];
    }),
  );
}
