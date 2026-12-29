import { matchesPublication } from '../server/brand.js';
// Confirm the known neutral-architecture preparation failure without creating or assigning apps.
// Usage: node tools/repair-neutral-upload.mjs <root> <tenant-id> <job-id> [--apply]
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const [target, tenantId, jobId, apply] = process.argv.slice(2);
if (!target || !tenantId || !jobId || (apply && apply !== '--apply'))
  throw Error('Supply root, tenant ID, failed job ID and optional --apply');
const root = resolve(target),
  load = (path) => import(pathToFileURL(join(root, path)).href);
const { Store } = await load('server/store.js'),
  { Graph } = await load('server/graph.js'),
  { effectiveSettings } = await load('server/profiles.js');
const store = new Store(join(root, 'data/factory.sqlite'));
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
try {
  const job = store.get('job', jobId, tenantId),
    tenant = store.get('tenant', tenantId);
  if (!job || job.kind !== 'publish' || job.status !== 'failed' || !job.payload.publicationKey)
    throw Error('Expected the failed publish job');
  if (
    !/^Cannot validate argument on parameter 'Architecture'\. The argument "neutral" does not belong to the set /.test(
      job.error || '',
    )
  )
    throw Error(
      'This utility only handles the known pre-upload neutral-architecture validation failure',
    );
  const build = store.get('build', job.payload.buildId, tenantId),
    recipe = store.get('recipe', job.payload.recipeId, tenantId);
  if (
    !tenant ||
    !recipe ||
    build?.release?.architecture !== 'neutral' ||
    !['x64', 'x86', 'arm64'].includes(build.recipe?.architecture) ||
    build.architectureEvidence?.applicationArchitecture !== build.recipe.architecture
  )
    throw Error('Packaged application architecture is not verified');
  const plan = job.payload.guidedId
    ? store.get('deploymentFlow', job.payload.guidedId, tenantId)
    : null;
  if (plan && (plan.status !== 'attention' || plan.jobId !== job.id))
    throw Error('Deployment is no longer paused on this job');
  if (
    store
      .all('job', tenantId)
      .some(
        (j) =>
          j.payload?.publicationKey === job.payload.publicationKey &&
          ['queued', 'running'].includes(j.status),
      )
  )
    throw Error('Another attempt is active');
  const graph = new Graph(root, readFileSync(join(root, 'data/private/master.key')));
  const apps = await graph.list(
    tenant,
    "https://graph.microsoft.com/beta/deviceAppManagement/mobileApps?$filter=isof('microsoft.graph.win32LobApp')&$top=100",
  );
  const matches = apps.filter((a) => matchesPublication(a.notes, job.payload.publicationKey));
  if (matches.length)
    throw Error('An app with this publication marker exists; use normal upload reconciliation');
  const subscription = store.get('subscription', `${tenantId}:${recipe.id}`),
    revision = digest({
      directoryId: tenant.directoryId,
      recipe,
      settings: effectiveSettings(tenant, recipe),
      subscription,
    });
  const result = {
    jobId,
    buildId: build.id,
    architecture: build.recipe.architecture,
    matchingIntuneApps: 0,
    requiresNewReview: !!plan && plan.revision !== revision,
    applied: false,
    checkedAt: new Date().toISOString(),
  };
  if (apply) {
    store.transaction(() => {
      if (
        store
          .all('job', tenantId)
          .some(
            (j) =>
              j.payload?.publicationKey === job.payload.publicationKey &&
              ['queued', 'running'].includes(j.status),
          )
      )
        throw Error('Another attempt started during verification');
      if (
        digest(store.get('job', job.id, tenantId)) !== digest(job) ||
        digest(store.get('tenant', tenantId)) !== digest(tenant) ||
        digest(store.get('recipe', recipe.id, tenantId)) !== digest(recipe) ||
        digest(store.get('subscription', `${tenantId}:${recipe.id}`)) !== digest(subscription) ||
        (plan && digest(store.get('deploymentFlow', plan.id, tenantId)) !== digest(plan))
      )
        throw Error('State changed during verification; no repair applied');
      writeFileSync(
        join(root, 'data', `neutral-upload-${job.id}-before.json`),
        JSON.stringify({ job, plan }, null, 2),
        { flag: 'wx' },
      );
      store.put('job', {
        ...job,
        uploadAttempted: false,
        uploadVerifiedAbsentAt: result.checkedAt,
        recoveryNote:
          'Architecture preparation failed before app creation; exact publication marker verified absent in Intune.',
      });
      if (plan)
        store.put('deploymentFlow', {
          ...plan,
          error: result.requiresNewReview
            ? 'Customer or application settings changed since review. Cancel remaining steps and review a new deployment. Completed work is retained.'
            : 'Upload did not start. The architecture mapping is fixed; continue deployment to retry.',
        });
      store.audit('maintenance', tenantId, 'publication.confirmed-not-started', result);
    });
    result.applied = true;
  }
  writeFileSync(
    join(root, 'data', `neutral-upload-${job.id}-verification.json`),
    JSON.stringify(result, null, 2),
  );
  console.log(JSON.stringify(result));
} finally {
  store.close();
}
