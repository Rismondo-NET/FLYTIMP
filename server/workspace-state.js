import { jobAttentionResolutions } from './attention.js';
import { deploymentJobOutcomeReader } from './deployment-job-outcome.js';
import { storedAssignmentStatus } from './assignment-evidence.js';
import { applicationListFacts } from './application-list.js';
import { readLineStatuses } from './line-status.js';
import { approvalDue, currentResults, shownRollout } from './stage-check.js';
import { runningAppSettings } from './running-app-settings.js';
import { describePolicy } from './update-policy.js';
export function registerWorkspaceState(
  scoped,
  {
    store,
    jobSummary,
    stateSummary,
    platformUpdates,
    contentRefresh,
    contentRefreshRevisions,
    safeTenant,
    storage,
    groups,
    softwareDiscovery,
    statusAutomation,
    permissions,
    retentionRecovery,
  },
) {
  scoped.get('/state', (req, res) => {
    const jobs = store.overviews('job', req.tenant.id),
      now = store.now(),
      assignmentStatus = req.tenant.directoryId
        ? storedAssignmentStatus(store, req.tenant, now, {
            jobs,
            includeTargets: req.query?.applicationFacts === '1',
          })
        : undefined,
      publications = store.all('publication', req.tenant.id),
      recipes = store.all('recipe', req.tenant.id),
      removedRecipes = store.all('removedRecipe', req.tenant.id),
      activeRecipeIds = new Set(recipes.map((r) => r.id)),
      removedRecipeIds = new Set(removedRecipes.map((r) => r.id)),
      resolutions = jobAttentionResolutions(
        jobs,
        store,
        (_tenant, id) => removedRecipeIds.has(id) && !activeRecipeIds.has(id),
      ),
      storedRollouts = store.all('rollout', req.tenant.id),
      rollouts = storedRollouts.map((stored) => {
        const rollout = shownRollout(stored, req.tenant.directoryId);
        // Whether an approval is due depends on the device lists, which the shown rollout leaves out.
        const due = approvalDue(currentResults(stored, req.tenant.directoryId), now);
        return { ...rollout, approvalDue: due ?? undefined };
      }),
      deploymentFlow = store.all('deploymentFlow', req.tenant.id),
      transitions = store.all('versionTransition', req.tenant.id),
      subscriptions = store.all('subscription', req.tenant.id),
      releases = store.all('release', req.tenant.id),
      permissionView = req.tenant.directoryId ? permissions.view(req.tenant.id) : null,
      subscriptionsById = new Map(subscriptions.map((s) => [s.id, s])),
      deviceStatus = statusAutomation.summaries(req.tenant.id, {
        includeInactive: true,
        publications,
        recipes,
        observed: assignmentStatus,
      }),
      builds = stateSummary.build
        ? store.overviews('build', req.tenant.id)
        : store.all('build', req.tenant.id),
      cached = {
        build: stateSummary.build ? builds.map(stateSummary.build) : builds,
        publication: publications,
        recipe: recipes,
        release: releases,
        removedRecipe: removedRecipes,
        rollout: rollouts,
        subscription: subscriptions,
        deploymentFlow,
      },
      byRecipe = new Map();
    for (const publication of publications) {
      const own = byRecipe.get(publication.recipeId);
      if (own) own.push(publication);
      else byRecipe.set(publication.recipeId, [publication]);
    }
    const readJobOutcome = deploymentJobOutcomeReader(store, req.tenant, {
      publicationsByRecipe: byRecipe,
      deploymentFlows: deploymentFlow,
      recipes,
      builds,
    });
    res.json(
      Object.fromEntries(
        [
          'recipe',
          'removedRecipe',
          'release',
          'build',
          'job',
          'publication',
          'rollout',
          'subscription',
          'group',
          'deploymentFlow',
        ]
          .map((k) => [
            k,
            cached[k] ??
              (k === 'job'
                ? jobs
                    .map((job) => jobSummary(job, resolutions, req.tenant, readJobOutcome))
                    .concat(req.user.role === 'admin' ? platformUpdates.jobs(req.tenant.id) : [])
                : stateSummary[k]
                  ? store.overviews(k, req.tenant.id).map(stateSummary[k])
                  : store.all(k, req.tenant.id)),
          ])
          .concat([
            ['contentRefresh', contentRefresh.view(req.tenant)],
            ['contentRefreshOperations', contentRefreshRevisions.view(req.tenant)],
            ['tenant', safeTenant(req.tenant)],
            [
              'validationPolicyEnabled',
              store.get('validationPolicy', req.tenant.id)?.enabled === true,
            ],
            ['runningAppSettings', runningAppSettings(store, req.tenant)],
            ['inventory', store.get('inventory', req.tenant.id)],
            ['storageStatus', req.user.role === 'admin' ? storage.status() : null],
            ['groupSync', groups.status(req.tenant.id)],
            ['softwareDiscoverySync', softwareDiscovery.status(req.tenant.id)],
            [
              'audit',
              // What an entry says about device results belongs to the directory it was made in.
              store
                .events(req.tenant.id)
                .filter(
                  ({ action, detail }) =>
                    !(detail?.message || ['ring.breaker.paused', 'ring.failed'].includes(action)) ||
                    (detail?.directoryId ?? req.tenant.directoryId) === req.tenant.directoryId,
                ),
            ],
            ['ringTemplate', store.get('ringTemplate', req.tenant.id)?.rings || []],
            [
              'updatePolicies',
              Object.fromEntries(
                recipes.map((r) => [
                  r.id,
                  describePolicy(subscriptionsById.get(`${req.tenant.id}:${r.id}`), {
                    publications: byRecipe.get(r.id) || [],
                  }),
                ]),
              ),
            ],
            ['deviceStatus', deviceStatus],
            [
              'lineStatuses',
              readLineStatuses(store, req.tenant, {
                recipes,
                publications,
                jobs,
                rollouts: storedRollouts,
                subscriptions,
                releases,
                builds,
                workflows: { deploymentFlow, versionTransition: transitions },
                permissionError: permissionView?.error,
                assignmentStatus,
                now,
              }),
            ],
            ...(req.query?.applicationFacts === '1'
              ? [
                  [
                    'applicationFacts',
                    applicationListFacts(store, req.tenant, {
                      recipes,
                      byRecipe,
                      jobs,
                      resolutions,
                      rollouts,
                      builds,
                      observed: assignmentStatus,
                      transitions,
                      now,
                    }),
                  ],
                ]
              : []),
            ['permissions', permissionView],
            [
              'statusAutomation',
              req.tenant.directoryId ? statusAutomation.view(req.tenant.id) : null,
            ],
            [
              'retention',
              {
                defaults: retentionRecovery.defaults(),
                applications: Object.fromEntries(
                  store.all('profileRetention', req.tenant.id).map((p) => [
                    p.recipeId,
                    {
                      enabled: !!p.enabled,
                      keepVersions: p.keepVersions,
                      minAgeDays: p.minAgeDays,
                      intuneApps: !!p.intuneApps,
                      localArtifacts: p.localArtifacts !== false,
                    },
                  ]),
                ),
              },
            ],
          ]),
      ),
    );
  });
}
