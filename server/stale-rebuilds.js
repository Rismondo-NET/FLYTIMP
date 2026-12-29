import { buildMatchesPackageFormat } from './catalogue.js';
import { compareVersions } from './domain.js';
import { effectiveSettings } from './profiles.js';
import { isFinishedJob } from './job-dismissal.js';
import { buildKeyInputs, isCurrentBuild } from './reuse.js';
import { runningAppBuildPayload } from './running-app-settings.js';
import { activeFixStatuses } from './update-health-fixes.js';
import { effectiveUpdateHealthSettings } from './update-health-settings.js';
import { assignedPublications } from './write-gate.js';

// An outdated package is rebuilt by the scheduled update check of its application, when that check
// ends with nothing new. The job is an ordinary build; publishing it stays a reviewed decision.

/** Adds one fact to every outdated publication that reaches devices: the rebuilt package is `ready`,
 * its rebuild is `scheduled`, or a person has to queue it (`manual`). An app of another architecture
 * than its profile gets no fact, because no package of the profile can reach it. An update check passes the keys
 * of the release that it just read; the stored comparison can be older than that release. */
export function rebuildFacts(store, tenant, rows, requestKeys = undefined) {
  const settings = effectiveUpdateHealthSettings(store, tenant),
    open = new Set(rows.filter((row) => row.state === 'behind' && row.delivering));
  if (!open.size || settings.contentRefresh === 'off') return rows;
  // CROSS JOIN reads the wanted records by their key; the planner would read all of the customer's.
  const values = (field) => JSON.stringify([...open].map((row) => row[field]));
  const architectures = (table, kind, path, field) =>
    new Map(
      store
        .prepare(
          `SELECT r.id, json_extract(r.body,?) AS architecture
             FROM json_each(?) wanted CROSS JOIN ${table} r ON r.kind=? AND r.id=wanted.value
             WHERE r.tenant=?`,
        )
        .all(path, values(field), kind, tenant.id)
        .map(({ id, architecture }) => [id, architecture]),
    );
  const published = architectures(
      'record_overviews',
      'build',
      '$.recipe.architecture',
      'publishedBuildId',
    ),
    wanted = architectures('records', 'recipe', '$.architecture', 'recipeId');
  for (const row of open) {
    const [own, next] = [published.get(row.publishedBuildId), wanted.get(row.recipeId)];
    if (own && next && own !== next) open.delete(row);
  }
  const kept = new Set(
    store
      .prepare(
        `SELECT r.id FROM json_each(?) wanted
           CROSS JOIN record_overviews r ON r.kind='build' AND r.id=wanted.value
           WHERE r.tenant=? AND coalesce(json_extract(r.body,'$.artifactsDeletedAt'),'')=''`,
      )
      .all(values('expectedBuildId'), tenant.id)
      .map(({ id }) => id),
  );
  const jobs = store
    .prepare(
      `SELECT id, json_extract(body,'$.status') AS status, json_extract(body,'$.finishedAt') AS finishedAt,
         json_extract(body,'$.payload.recipeId') AS recipeId, json_extract(body,'$.payload.release.version') AS version,
         json_extract(body,'$.payload.buildKey') AS buildKey, json_extract(body,'$.payload.requestKey') AS requestKey
       FROM record_overviews WHERE kind='job' AND tenant=? AND json_extract(body,'$.kind')='build'
         AND json_extract(body,'$.payload.recipeId') IN (SELECT value FROM json_each(?))
       ORDER BY position DESC`,
    )
    .all(tenant.id, values('recipeId'));
  const checked = store
      .all('subscription', tenant.id)
      .filter(
        (sub) => sub.enabled && sub.autoBuild && !sub.paused && !sub.installationContextBlock,
      ),
    repairs = store
      .all('updateHealthFix', tenant.id)
      .filter(
        (fix) => fix.directoryId === tenant.directoryId && activeFixStatuses.includes(fix.status),
      );
  const fact = (row) => {
    if (!requestKeys && kept.has(row.expectedBuildId)) return { rebuild: 'ready' };
    const own = (record) => record.recipeId === row.recipeId,
      keys = requestKeys || row.requestKeys || [],
      tried = jobs.find(
        (job) => own(job) && (keys.includes(job.requestKey) || keys.includes(job.buildKey)),
      ),
      // A finished build waits for its comparison.
      building =
        jobs.find((job) => own(job) && job.version === row.version && !isFinishedJob(job)) ||
        (tried?.status === 'succeeded' && tried.finishedAt > row.checkedAt && tried),
      // A source that went back to this version belongs to the update check, not to a rebuild.
      newest = !rows.some((other) => own(other) && compareVersions(other.version, row.version) > 0);
    const scheduled =
        building ||
        (settings.staleRebuilds === 'automatic' &&
          keys.length &&
          !tried &&
          newest &&
          checked.some(own) &&
          !repairs.some(own)),
      failed = ['failed', 'interrupted'].includes(tried?.status) ? tried : undefined;
    return {
      rebuild: scheduled ? 'scheduled' : 'manual',
      rebuildJobId: (building || failed)?.id,
      filesRemoved: !scheduled && !!row.expectedBuildId,
      expectedBuildId: null,
    };
  };
  return rows.map((row) => (open.has(row) ? { ...row, ...fact(row) } : row));
}

/** The one Overview item about a customer's outdated packages. */
export function contentItem(rows) {
  const isRule = (reason) => ['detection', 'requirement'].includes(reason);
  const behind = rows.filter((row) => row.delivering && row.state === 'behind'),
    ready = behind.filter((row) => row.rebuild === 'ready'),
    packages = new Set(ready.map((row) => row.expectedBuildId)).size,
    waiting = behind.filter((row) => row.rebuild !== 'scheduled' && row.reasons.some(isRule)),
    // Without a fact, only the page can say what to do.
    queueable = waiting.filter((row) => row.rebuild),
    open = [ready, queueable, waiting].find((list) => list.length) || [];
  if (!open.length) return null;
  const [title, detail, dialog, label] = packages
    ? [
        `${packages} rebuilt package${packages === 1 ? ' is' : 's are'} ready for review`,
        'The applications stay at the same version and devices keep their app.',
        'publish-rebuilt',
        'Review and publish',
      ]
    : [
        'Published content behind the catalogue',
        `${open.length} publications across ${new Set(open.map((row) => row.recipeId)).size} applications have older detection or update eligibility logic.`,
        ...(open[0].rebuild ? ['stale-rebuilds', 'Queue rebuilds'] : [undefined, 'Review content']),
      ];
  return {
    id: 'content-refresh',
    kind: 'contentRefresh',
    severity: 'warning',
    title,
    detail,
    since: open.map((row) => row.since).sort()[0],
    action: { type: 'page', page: 'update-health', tab: 'content', dialog, label },
  };
}

/** Ends a scheduled update check that found nothing new: rebuilds the published version once if its
 * package is outdated. Every record is read here, in one synchronous step. */
export function rebuildAfterCheck(worker, { id, tenantId, payload: { recipeId } }) {
  const { store, contentRefresh: model } = worker;
  try {
    const tenant = store.get('tenant', tenantId),
      recipe = store.get('recipe', recipeId, tenantId),
      release = store.get('release', `${tenantId}:${recipeId}`, tenantId);
    if (
      !model ||
      // A person can have taken the check over while it ran.
      !store.get('job', id, tenantId)?.payload.scheduled ||
      release?.checkedBy !== id ||
      store.get('sourceIssue', release.id, tenantId) ||
      worker.deliveryHold(tenantId, recipeId) ||
      store
        .jobOverviewsForRecipe(tenantId, recipeId)
        .some((job) => job.id !== id && !isFinishedJob(job)) ||
      [...assignedPublications(store, tenant).values()].some(
        (line) => line.recipeId === recipeId && compareVersions(line.version, release.version) > 0,
      )
    )
      return;
    const request = {
        recipeId,
        recipe,
        release,
        settings: effectiveSettings(tenant, recipe),
        forceBuild: false,
        staleRebuild: true, // The update path ignores this job.
      },
      inputs = buildKeyInputs(worker.root),
      payload = runningAppBuildPayload(store, tenant, request),
      { requestKey, buildKey } = worker.currentBuildPayload(request, inputs, tenantId),
      wanted = model
        .deliveryRows(tenant, recipeId, undefined, [requestKey, buildKey])
        .some(
          (row) =>
            row.version === release.version && row.rebuild === 'scheduled' && !row.rebuildJobId,
        ),
      current = (build) =>
        !build.artifactsDeletedAt &&
        buildMatchesPackageFormat(payload.release, build) &&
        isCurrentBuild(worker.root, payload, build, inputs);
    if (wanted && !store.buildsForRecipe(tenantId, recipeId).some(current))
      return { buildJobId: worker.enqueue('build', tenantId, request, 'automatic', inputs).id };
  } catch (error) {
    // The check itself succeeded.
    worker.logTickFailure('contentRefresh.rebuild.failed', error, { tenantId, recipeId });
  }
}
