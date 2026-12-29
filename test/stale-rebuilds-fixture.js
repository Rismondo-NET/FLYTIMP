import { randomUUID } from 'node:crypto';
import { ContentRefresh } from '../server/content-refresh.js';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';
import { ContentRefreshPolicy } from '../server/content-refresh-policy.js';
import { contentFingerprintNormalizationVersion } from '../server/content-artifacts.js';
import { Attention } from '../server/attention.js';
import { Inventory } from '../server/inventory.js';
import {
  effectiveUpdateHealthSettings,
  saveUpdateHealthSettings,
} from '../server/update-health-settings.js';
import { discoveryKey } from '../server/domain.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

export const facts = (detection) => ({
  schema: 1,
  normalizationVersion: contentFingerprintNormalizationVersion,
  detection,
  requirement: 'r',
  requirementProperties: 'rp',
  commands: 'c',
  updateCommands: 'uc',
  payload: 'p',
  payloadExceptDetection: 'p',
  cosmetic: 'i',
});

const day = 86400000;

/** One customer with one published package whose current build does not exist yet. Its application
 * is kept up to date, so a scheduled update check runs once a day. */
export async function staleFixture(t) {
  let clock = Date.parse('2026-12-01T12:00:00Z');
  const now = () => clock;
  const f = await packageRevisionFixture({ now });
  t?.after(() => f.store.close());
  f.store.remove('build', f.build.id);
  const oldBuilds = new Set([f.old.id]);
  // A source answers with a release, not with the stored record of one application.
  const { id, tenantId, recipeId, checkedAt, discoveryKey: key, ...found } = f.release;
  const runner = async (root, action, input) =>
    action === 'Discover' ? Object.freeze({ ...found }) : f.runner(root, action, input);
  f.worker.runner = /** @type {any} */ (runner);
  const notices = [];
  f.worker.notifications = /** @type {any} */ ({
    emit: (tenantId, type) => notices.push({ tenantId, type }),
  });
  const model = new ContentRefresh(f.store, f.worker, {
    now,
    measure: async (_root, input) =>
      facts(input.mode === 'measure' && oldBuilds.has(input.build.id) ? 'old' : 'current'),
  });
  const refresh = new ContentRefreshRevisions(f.store, f.worker, model, f.service);
  const policy = new ContentRefreshPolicy(f.store, f.worker, model, refresh);
  Object.assign(f.worker, {
    contentRefresh: model,
    contentRefreshRevisions: refresh,
    contentRefreshPolicy: policy,
    inventory: new Inventory(f.store, f.graph, f.worker.deployment),
  });
  const published = (app, version) =>
    Object.assign(app, {
      publishingState: 'published',
      committedContentVersion: '1',
      displayVersion: version,
    });
  published(f.graph.appsByTenant.get(f.tenant.id + ':' + f.publication.appId), f.release.version);
  const keepUpToDate = (recipe, patch = {}) =>
    f.store.put('subscription', {
      id: f.tenant.id + ':' + recipe.id,
      tenantId: f.tenant.id,
      recipeId: recipe.id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'none',
      ...patch,
    });
  keepUpToDate(f.recipe);
  const attention = new Attention(f.store, { contentRefresh: model, now });
  /** Another stale application. */
  const add = (name) => {
    const recipe = f.store.put('recipe', {
      ...f.recipe,
      id: randomUUID(),
      tenantId: f.tenant.id,
      name,
      evergreenName: name.replaceAll(' ', ''),
    });
    const release = f.store.put('release', {
      ...f.release,
      id: f.tenant.id + ':' + recipe.id,
      tenantId: f.tenant.id,
      recipeId: recipe.id,
      discoveryKey: discoveryKey(recipe),
    });
    const old = f.store.put('build', {
      ...f.old,
      id: randomUUID(),
      tenantId: f.tenant.id,
      recipeId: recipe.id,
      recipe,
      release,
    });
    oldBuilds.add(old.id);
    const app = published(f.graph.add(f.tenant.id, randomUUID(), name), release.version);
    const publication = f.store.put('publication', {
      ...f.publication,
      id: randomUUID(),
      tenantId: f.tenant.id,
      recipeId: recipe.id,
      buildId: old.id,
      appId: app.id,
    });
    keepUpToDate(recipe);
    return { recipe, release, old, publication };
  };
  const save = (tenant, patch) =>
    saveUpdateHealthSettings(
      f.store,
      tenant,
      {
        revision: tenant ? effectiveUpdateHealthSettings(f.store, tenant).revision : 0,
        ...(tenant ? { expectedDirectoryId: tenant.directoryId } : {}),
        ...patch,
      },
      'admin',
    );
  const builds = () => f.store.all('job').filter((job) => job.kind === 'build');
  /** Runs what waits, as the queue would. */
  const run = async (...kinds) => {
    for (const { id } of f.store.all('job').filter((job) => job.status === 'queued')) {
      const job = f.store.get('job', id);
      if (kinds.includes(job.kind)) await f.worker.run(job);
    }
  };
  const compare = async () => {
    clock += 300001;
    await model.tick();
  };
  await compare();
  const rows = () => model.view(f.store.get('tenant', f.tenant.id)).rows;
  return {
    ...f,
    runner,
    found,
    model,
    refresh,
    now,
    wait: (ms) => (clock += ms),
    notices,
    add,
    save,
    builds,
    run,
    compare,
    keepUpToDate: (patch) => keepUpToDate(f.recipe, patch),
    /** The scheduled update checks after some time, a day by default, and nothing else. */
    check: async (after = day) => {
      clock += after;
      f.worker.schedule();
      const checks = f.store
        .all('job')
        .filter((job) => job.kind === 'discover' && job.status === 'queued');
      await run('discover');
      // An application with an open source issue is checked without a stored job first.
      for (const probe of [...f.worker.sourceChecks]) await f.worker.run(probe);
      return checks.map((job) => f.store.get('job', job.id));
    },
    /** The package cannot be downloaded while this waits, two hours or longer. */
    busy: (blocked) => {
      f.worker.random = () => 0;
      const inner = f.worker.runner;
      f.worker.runner = async (root, action, input) => {
        if (action === 'Build' && blocked(input))
          throw Object.assign(Error('Installer HTTP 429'), {
            code: 'UPSTREAM_HTTP',
            httpStatus: 429,
            retryAfterMs: 2 * 3600000,
            host: 'packages.example.org',
          });
        return inner(root, action, input);
      };
    },
    build: async () => {
      await run('build');
      await compare();
    },
    rows,
    facts: () => rows().map((row) => row.rebuild),
    uploads: () => f.store.all('job').filter((job) => job.kind === 'publish'),
    item: () => attention.forTenant(f.tenant.id).find((row) => row.kind === 'contentRefresh'),
  };
}
