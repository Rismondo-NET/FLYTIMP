import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApplication } from '../server/index.js';
import { Store } from '../server/store.js';
import { Graph } from '../server/graph.js';
import { recipeSchema } from '../server/domain.js';
import { passwordHash } from '../server/security.js';
import { Attention } from '../server/attention.js';
import { inheritedAssignments } from '../server/assignment-inheritance.js';
import { revisionHash } from '../server/package-revisions.js';
import {
  lifecycleBlockerIdentity,
  rolloutHasWritten,
  storedWaitSystemOwned,
} from '../server/lifecycle-conflicts.js';
import { tempDir } from './temp.js';
import { IntuneConfigurationGraph } from './intune-configuration-fixture.js';
import {
  seedVersionTransitions,
  transitionDependency,
  transitionIds,
} from './version-transitions-fixture.js';

// The lifecycle decision table, cell by cell. One store, one fake Graph and one pinned clock carry
// every kind of lifecycle work on one application: desired configuration plans, version
// transitions, rollouts, jobs, guided deployments, Intune configuration operations, retention
// plans and application locks. Each cell sets up its blocker, then runs the waiting work through
// its real entry point, and checks what the work does, how the wait is classified and shown, and
// how it ends.
const minute = 60_000,
  hour = 60 * minute,
  day = 24 * hour;
const start = Date.parse('2026-12-09T08:00:00Z');

// node:test keeps every hook until the file ends, and a closure keeps the whole scope it was made
// in. The hook is made here, outside the fixture's scope, and lets go of the application once it
// has closed it, so each cell releases its fixture instead of holding it to the end of the file.
function closeAfter(t, fixture) {
  t.after(async () => {
    const { c, cleanups } = fixture;
    delete fixture.c;
    delete fixture.cleanups;
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    c.store.close();
  });
}

// Only the derived hashes are shared. Each cell has its own database, users, files and sessions.
const adminHash = passwordHash('Decision table fixture password');
const operatorHash = passwordHash('Decision table operator');

function world(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const graph = new IntuneConfigurationGraph();
  const dataDir = tempDir('decision-table-');
  const now = () => Date.now();
  const store = new Store(':memory:', { now, dataDir });
  store.put('user', {
    id: 'admin',
    name: 'Administrator',
    role: 'admin',
    tenantIds: ['*'],
    passwordHash: adminHash,
  });
  const c = createApplication({ dataDir, store, graph, now });
  // Work a cell leaves open, such as an operator change holding the lock, ends before the store
  // closes.
  const cleanups = [];
  closeAfter(t, { c, cleanups });
  const f = seedVersionTransitions(c.store);
  const recipe = c.store.put('recipe', {
    ...recipeSchema.parse({
      name: 'Transition Fixture',
      publisher: 'Fixture',
      source: 'winget',
      wingetId: 'Example.Transition',
      architecture: 'x64',
      allowedHosts: ['example.com'],
      signerPattern: 'Fixture',
      iconSource: 'installer',
      installerPolicy: {},
    }),
    id: f.recipe.id,
    tenantId: f.tenant.id,
  });
  // The new version was published a day ago from its build, inside the automatic configuration
  // recovery period, so its configuration can run through the real retry paths.
  const build = c.store.put('build', {
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    release: { version: f.target.version },
    recipe,
  });
  f.target = c.store.put('publication', {
    ...f.target,
    buildId: build.id,
    createdAt: new Date(start - day).toISOString(),
    // Configured once already: a full configuration retry brings it back to this state.
    configurationStatus: 'completed',
    dependencyConfiguration: {
      directoryId: f.tenant.directoryId,
      enabled: false,
      revision: 0,
      dependencies: [],
    },
  });
  // The desired plan restores the restart behaviour of the transition's target app.
  graph.apps.get(transitionIds.target).installExperience.deviceRestartBehavior = 'force';
  // Campaign library integrity has its own tests; this fixture has no library.
  c.worker.mspManagement.jobGuard = () => {};
  t.mock.method(c.worker.mspManagement, 'assertTarget', () => f.tenant);
  // Assignment writes of jobs and rollouts are recorded and stopped at the first write, unless a
  // blocker is being finished through its real path: then they land in the fake Intune.
  const dispatched = [];
  const land = { writes: false };
  // The real assignment write, against the fake Intune's assignment lists.
  c.worker.graph.now ??= () => Date.now();
  const ensureAssignment = Graph.prototype.ensureAssignment.bind(c.worker.graph);
  c.worker.graph.ensureAssignment = async (...args) => {
    dispatched.push(args[1]);
    if (land.writes) return ensureAssignment(...args);
    throw Object.assign(Error('Fixture stopped at the first assignment write'), { status: 503 });
  };
  return {
    land,
    t,
    c,
    f,
    graph,
    store: c.store,
    tenant: f.tenant,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    appId: transitionIds.target,
    dispatched,
    cleanups,
  };
}

const iso = (at) => new Date(at).toISOString();
const later = (w, at) => w.t.mock.timers.setTime(Math.max(Date.now(), at));
const assignment = {
  target: 'groups',
  groupIds: [transitionIds.pilot],
  excludeGroupIds: [],
  intent: 'required',
};
const flowRevision = (w) => w.c.worker.guidedDeployment.context(w.tenantId, w.recipeId).revision;

async function reviewPlan(w) {
  const service = w.c.desiredConfiguration;
  const snapshot = await service.inspect(w.tenant, w.appId, 'operator');
  return service.preview(
    w.tenant,
    w.appId,
    {
      snapshotId: snapshot.id,
      expectedDesiredRevision: snapshot.desired.revision,
      choices: [{ key: 'app.restartBehavior', action: 'restore-desired' }],
      reason: 'Decision table fixture',
    },
    'operator',
  );
}
async function reviewTransition(w, { beforeThisRelease = false } = {}) {
  // Transitions and plans reviewed before this release can both be active on one application;
  // a new review is refused while a plan owns it.
  const bypass =
    beforeThisRelease &&
    w.t.mock.method(w.c.desiredConfiguration, 'assertTransitionAvailable', () => {});
  try {
    const plan = await w.c.transitions.preview(w.tenant, w.f.input);
    return w.c.transitions.control(w.tenant, plan.id, 'start', 'admin');
  } finally {
    if (bypass) bypass.mock.restore();
  }
}
// A transition that has written its first step, as the transition tests record it.
function markWriting(w, id) {
  const started = w.store.get('versionTransition', id, w.tenantId);
  w.store.put('versionTransition', {
    ...started,
    steps: started.steps.map((step, index) => (index ? step : { ...step, status: 'completed' })),
  });
}

// Blockers, each in a state where the platform ends it by itself and one where only a person can.
// `earlier` is the place in line of a blocker that appears after the work it holds back.
const operatorOwned = new Set([
  'operator',
  'approval',
  'ring-error',
  'paused-writing',
  'waiting-for-person',
  'package-update-held',
]);
const blockers = {
  job: {
    // An automatic assignment in progress: the platform finishes it, also after a restart.
    platform: (w, { earlier } = {}) => {
      w.store.put('subscription', {
        id: `${w.tenantId}:${w.recipeId}`,
        tenantId: w.tenantId,
        recipeId: w.recipeId,
        enabled: true,
        autoPublish: true,
        assignmentMode: 'direct',
        directAssignment: assignment,
      });
      const job = w.store.put('job', {
        id: randomUUID(),
        tenantId: w.tenantId,
        kind: 'assign',
        status: 'running',
        origin: 'automatic',
        createdAt: iso(earlier ?? Date.now()),
        startedAt: iso(Date.now()),
        payload: {
          recipeId: w.recipeId,
          publicationId: w.f.target.id,
          assignment,
          automatic: true,
          writePolicy: null,
        },
      });
      return () => w.store.put('job', { ...job, status: 'succeeded' });
    },
    // An automatic upload held while automatic updates are paused.
    operator: (w, { earlier } = {}) => {
      w.store.put('subscription', {
        id: `${w.tenantId}:${w.recipeId}`,
        tenantId: w.tenantId,
        recipeId: w.recipeId,
        enabled: true,
        autoPublish: true,
        paused: true,
      });
      const job = w.store.put('job', {
        id: randomUUID(),
        tenantId: w.tenantId,
        kind: 'publish',
        status: 'queued',
        origin: 'automatic',
        createdAt: iso(earlier ?? Date.now()),
        payload: { recipeId: w.recipeId, automatic: true },
        result: { publicationId: w.f.target.id },
      });
      return () => w.store.put('job', { ...job, status: 'cancelled' });
    },
    // Package updates are the jobs that hold a ring dispatch back by their record: one ahead in
    // line, writing or awaiting its activation. Other jobs meet a ring through the lock.
    'package-update': (w, { earlier } = {}) => {
      const job = w.store.put('job', {
        id: randomUUID(),
        tenantId: w.tenantId,
        kind: 'publish',
        status: 'running',
        origin: 'automatic',
        createdAt: iso(earlier ?? Date.now()),
        startedAt: iso(Date.now()),
        activationAttemptedAt: iso(Date.now()),
        payload: {
          recipeId: w.recipeId,
          replacement: { appId: w.appId, publicationId: w.f.target.id },
        },
      });
      return () => w.store.put('job', { ...job, status: 'succeeded' });
    },
    // A queued package update held for an operator: its update-health fix awaits approval.
    'package-update-held': (w, { earlier } = {}) => {
      const requestId = randomUUID();
      w.store.put('updateHealthFix', {
        id: randomUUID(),
        tenantId: w.tenantId,
        requestId,
        status: 'proposed',
      });
      const job = w.store.put('job', {
        id: randomUUID(),
        tenantId: w.tenantId,
        kind: 'publish',
        status: 'queued',
        origin: 'automatic',
        createdAt: iso(earlier ?? Date.now()),
        payload: {
          recipeId: w.recipeId,
          replacement: { appId: w.appId, publicationId: w.f.target.id, requestId },
        },
      });
      return () => w.store.put('job', { ...job, status: 'cancelled' });
    },
  },
  // A rollout needs a person when it is paused (operator), its next ring awaits approval, or its
  // next ring is in error.
  rollout: Object.fromEntries(
    ['platform', 'operator', 'approval', 'ring-error'].map((state) => [
      state,
      (w, { earlier } = {}) => {
        const rollout = w.store.put('rollout', {
          tenantId: w.tenantId,
          directoryId: w.tenant.directoryId,
          recipeId: w.recipeId,
          publicationId: w.f.target.id,
          appId: w.appId,
          status: state === 'operator' ? 'paused' : 'active',
          createdAt: iso(earlier ?? Date.now()),
          rings: [
            {
              name: 'Pilot',
              status: state === 'ring-error' ? 'error' : 'pending',
              target: 'allDevices',
              intent: 'required',
              groupIds: [],
              delayHours: 0,
              ...(state === 'approval' ? { requireApproval: true } : {}),
              ...(state === 'ring-error' ? { error: 'Intune rejected the assignment' } : {}),
            },
          ],
        });
        return () => w.store.put('rollout', { ...rollout, status: 'completed' });
      },
    ]),
  ),
  transition: Object.fromEntries(
    ['platform', 'operator', 'writing', 'paused-writing'].map((state) => [
      state,
      async (w, { beforeThisRelease } = {}) => {
        const transition = await reviewTransition(w, { beforeThisRelease });
        if (state.endsWith('writing')) markWriting(w, transition.id);
        if (['operator', 'paused-writing'].includes(state))
          w.c.transitions.control(w.tenant, transition.id, 'pause', 'admin');
        return () => w.c.transitions.control(w.tenant, transition.id, 'cancel', 'admin');
      },
    ]),
  ),
  plan: Object.fromEntries(
    ['platform', 'operator'].map((state) => [
      state,
      async (w) => {
        const reviewed = await reviewPlan(w);
        let plan = w.c.desiredConfiguration.start(
          w.tenant,
          reviewed.id,
          { revision: reviewed.revision },
          'operator',
        );
        // A plan stopped as partial waits for a person.
        if (state === 'operator') plan = w.store.put('desiredPlan', { ...plan, status: 'partial' });
        return () => w.c.desiredConfiguration.cancel(w.tenant, plan.id, 'operator');
      },
    ]),
  ),
  guided: {
    platform: (w, options) => flowBlocker(w, options, 'active'),
    operator: (w, options) => flowBlocker(w, options, 'attention'),
    // Active, but waiting for a version transition an operator paused: it follows its own wait.
    'waiting-for-person': async (w, options) => {
      // The transition is earlier in line, so the deployment waits for it.
      const transition = await reviewTransition(w);
      w.t.mock.timers.tick(minute);
      const clear = flowBlocker(w, options, 'active');
      await w.c.worker.guidedDeployment.tick();
      assert.ok(
        w.store.all('deploymentFlow', w.tenantId).some((flow) => flow.lifecycleWait),
        'the deployment waits for the transition',
      );
      w.c.transitions.control(w.tenant, transition.id, 'pause', 'admin');
      return () => {
        clear();
        w.c.transitions.control(w.tenant, transition.id, 'cancel', 'admin');
      };
    },
  },
  operation: {
    platform: (w, options) => operationBlocker(w, options, { status: 'running' }),
    transient: (w, options) =>
      operationBlocker(w, options, { status: 'partial', failureClass: 'transient' }),
    // Recovery handed the operation back: only a person can resume or cancel it.
    operator: (w, options) =>
      operationBlocker(w, options, {
        status: 'partial',
        failureClass: 'ownerless',
        handedBackAt: iso(Date.now()),
      }),
  },
  retention: {
    platform: (w, options) => retentionBlocker(w, options, { kind: 'cleanup', automatic: true }),
    operator: (w, options) => retentionBlocker(w, options, { kind: 'cleanup', automatic: false }),
  },
  // The new version's publication configuration: pending is the platform's to finish, failed waits
  // for an operator's retry.
  publication: Object.fromEntries(
    ['platform', 'operator'].map((state) => [
      state,
      (w) => {
        const publication = w.store.get('publication', w.f.target.id, w.tenantId);
        w.store.put('publication', {
          ...publication,
          configurationStatus: state === 'platform' ? 'pending' : 'failed',
        });
        return () =>
          w.store.put('publication', {
            ...w.store.get('publication', publication.id, w.tenantId),
            configurationStatus: 'completed',
          });
      },
    ]),
  ),
  // A campaign target holds automatic delivery while it runs; one that stopped (blocked) waits
  // for a person; one in its rollout step waits for that rollout.
  campaignTarget: {
    platform: (w, options) => targetBlocker(w, options),
    operator: (w, options) => targetBlocker(w, options, { status: 'blocked', error: 'Stopped' }),
    'rollout-step': (w, options) => {
      const clear = targetBlocker(w, options);
      const target = w.store.all('campaignTarget', w.tenantId).at(-1);
      const rollout = w.store.put('rollout', {
        tenantId: w.tenantId,
        directoryId: w.tenant.directoryId,
        recipeId: w.recipeId,
        publicationId: w.f.target.id,
        appId: w.appId,
        status: 'active',
        createdAt: target.createdAt,
        campaignId: target.campaignId,
        campaignTargetId: target.id,
        rings: [{ ...assignment, name: 'Pilot', status: 'pending', delayHours: 0 }],
      });
      w.store.put('campaignTarget', {
        ...target,
        checkpoints: {
          ...target.checkpoints,
          rollout: { status: 'running', rolloutId: rollout.id },
        },
      });
      return clear;
    },
  },
  // An operator's dependency change holds the application lock while it reads Intune.
  lock: {
    platform: async (w) => {
      const deployment = w.c.worker.deployment;
      const key = `${w.tenantId}:${w.appId}`;
      let release,
        held = true;
      const gate = new Promise((resolve) => (release = resolve));
      const read = deployment.app.bind(deployment);
      const app = w.t.mock.method(deployment, 'app', async (...args) => {
        if (held) {
          held = false;
          await gate;
        }
        return read(...args);
      });
      const saving = deployment
        .setDependencies(
          w.tenant,
          w.appId,
          { dependencies: [], revision: '0'.repeat(64) },
          'operator',
        )
        .catch((error) => error);
      for (let turn = 0; turn < 20 && !deployment.locks.has(key); turn++)
        await new Promise(setImmediate);
      assert.ok(deployment.locks.has(key), 'the operator change holds the lock');
      let released = false;
      const clear = async () => {
        if (released) return;
        released = true;
        release();
        await saving;
        app.mock.restore();
        assert.equal(deployment.locks.has(key), false);
      };
      w.cleanups.push(clear);
      return clear;
    },
  },
};
// Every kind of blocker after it has written: its first write landed or was dispatched. Jobs and
// transitions have theirs above (a package update awaiting its activation, a transition writing).
const writtenState = {
  job: 'package-update',
  rollout: 'written',
  transition: 'writing',
  plan: 'written',
  guided: 'written',
  operation: 'written',
  retention: 'written',
  publication: 'written',
  campaignTarget: 'written',
};
const now = () => iso(Date.now());
// A ring that landed, and a later ring that waits for its delay.
const landedRing = () => ({
  name: 'Pilot',
  status: 'assigned',
  target: 'allDevices',
  intent: 'required',
  groupIds: [],
  delayHours: 0,
  assignmentStartedAt: now(),
  assignmentFirstWrittenAt: now(),
});
const laterRing = { ...assignment, name: 'Broad', status: 'pending', delayHours: 24 };
blockers.rollout.written = (w, { earlier } = {}) => {
  const rollout = w.store.put('rollout', {
    tenantId: w.tenantId,
    directoryId: w.tenant.directoryId,
    recipeId: w.recipeId,
    publicationId: w.f.target.id,
    appId: w.appId,
    status: 'active',
    createdAt: iso(earlier ?? Date.now()),
    rings: [landedRing(), laterRing],
  });
  return () => w.store.put('rollout', { ...rollout, status: 'completed' });
};
// A started plan whose first step's write was dispatched.
blockers.plan.written = async (w) => {
  const clear = await blockers.plan.platform(w);
  const plan = w.store.all('desiredPlan', w.tenantId).find((row) => row.status === 'queued');
  w.store.put('desiredPlan', {
    ...plan,
    steps: plan.steps.map((step, index) =>
      index ? step : { ...step, status: 'running', attempts: 1, dispatchedAt: now() },
    ),
  });
  return clear;
};
// A started plan whose step restores a dependency in Intune (through the dependency write path):
// an earlier plan adopted the dependency, and Intune changed it since.
blockers.plan.dependency = async (w) => {
  const service = w.c.desiredConfiguration;
  const key = 'dependency:' + transitionIds.dependency;
  // The source has no dependency of its own here, so the transition copies none onto the target.
  w.graph.relations.set(transitionIds.source, []);
  w.graph.relations.set(w.appId, [transitionDependency(transitionIds.dependency, 'autoInstall')]);
  const review = async (action) => {
    const snapshot = await service.inspect(w.tenant, w.appId, 'operator');
    return service.preview(
      w.tenant,
      w.appId,
      {
        snapshotId: snapshot.id,
        expectedDesiredRevision: snapshot.desired.revision,
        choices: [{ key, action }],
        reason: 'Decision table dependency fixture',
      },
      'operator',
    );
  };
  const adopted = await review('adopt-live');
  service.start(w.tenant, adopted.id, { revision: adopted.revision }, 'operator');
  await service.tick();
  assert.equal(w.store.get('desiredPlan', adopted.id, w.tenantId).status, 'completed');
  w.graph.relations.set(w.appId, [transitionDependency(transitionIds.dependency, 'detect')]);
  const plan = await review('restore-desired');
  assert.deepEqual(
    plan.steps.map((step) => [step.key, step.action]),
    [[key, 'restore-desired']],
  );
  service.start(w.tenant, plan.id, { revision: plan.revision }, 'operator');
  return () => service.cancel(w.tenant, plan.id, 'operator');
};
// A guided deployment whose current job started its upload.
blockers.guided.written = (w, options = {}) => {
  const job = w.store.put('job', {
    id: randomUUID(),
    tenantId: w.tenantId,
    kind: 'publish',
    status: 'running',
    origin: 'operator',
    createdAt: iso(options.earlier ?? Date.now()),
    startedAt: now(),
    uploadAttempted: true,
    payload: { recipeId: w.recipeId },
  });
  const clear = flowBlocker(w, options, 'active');
  const flow = w.store.all('deploymentFlow', w.tenantId).at(-1);
  w.store.put('deploymentFlow', { ...flow, jobId: job.id, jobs: [job.id] });
  return () => {
    w.store.put('job', { ...job, status: 'succeeded' });
    clear();
  };
};
// An operation that completed its first step and runs the next.
const writtenSteps = () => [
  { id: '0', kind: 'tags', ids: ['7'], sourceIds: [], status: 'completed' },
  { id: '1', kind: 'tags', ids: ['8'], sourceIds: [], status: 'pending' },
];
blockers.operation.written = (w, options) =>
  operationBlocker(w, options, { status: 'running', steps: writtenSteps() });
// An automatic cleanup that is deleting.
blockers.retention.written = (w, options) =>
  retentionBlocker(w, options, { kind: 'cleanup', automatic: true, status: 'running' });
// A pending publication configuration whose operation already wrote its first step.
blockers.publication.written = (w, options) => {
  const clear = blockers.publication.platform(w);
  const operation = operationBlocker(w, options, { status: 'running', steps: writtenSteps() });
  return () => {
    operation();
    clear();
  };
};
// A campaign target whose rollout landed its first ring.
blockers.campaignTarget.written = (w, options) => {
  const clear = blockers.campaignTarget['rollout-step'](w, options);
  const target = w.store.all('campaignTarget', w.tenantId).at(-1);
  const rollout = w.store.get('rollout', target.checkpoints.rollout.rolloutId, w.tenantId);
  w.store.put('rollout', { ...rollout, rings: [landedRing(), laterRing] });
  return clear;
};
// A campaign target at its rollout step, with its earlier steps done.
function campaignTarget(w, { earlier, campaignStatus = 'active' } = {}) {
  const campaign = w.store.put('campaign', {
    status: campaignStatus,
    appSetName: 'Decision table campaign',
  });
  return w.store.put('campaignTarget', {
    tenantId: w.tenantId,
    recipeId: w.recipeId,
    campaignId: campaign.id,
    input: { stage: 'rollout' },
    status: 'running',
    publicationKey: w.f.target.id,
    createdAt: iso(earlier ?? Date.now()),
    checkpoints: Object.fromEntries(
      ['discover', 'build', 'publish', 'dependencies'].map((step) => [
        step,
        { status: 'completed' },
      ]),
    ),
    rings: [
      { ...assignment, name: 'Pilot', delayHours: 0, requireApproval: false, deadlineDays: 0 },
    ],
  });
}
function targetBlocker(w, { earlier } = {}, fields = {}) {
  const target = campaignTarget(w, { earlier });
  if (Object.keys(fields).length) w.store.put('campaignTarget', { ...target, ...fields });
  return () => finishCampaignTarget(w, target.id);
}
function finishCampaignTarget(w, id) {
  const target = w.store.get('campaignTarget', id, w.tenantId);
  const rolloutId = target.checkpoints.rollout?.rolloutId;
  if (rolloutId)
    w.store.put('rollout', {
      ...w.store.get('rollout', rolloutId, w.tenantId),
      status: 'completed',
    });
  w.store.put('campaignTarget', { ...target, status: 'completed', lifecycleWait: undefined });
}
async function tickCampaigns(w, id) {
  const current = w.store.get('campaignTarget', id, w.tenantId);
  if (current.operationRetryAt) later(w, Date.parse(current.operationRetryAt));
  await w.c.worker.mspManagement.tick();
  return w.store.get('campaignTarget', id, w.tenantId);
}
function flowBlocker(w, { earlier } = {}, status) {
  const flow = w.store.put('deploymentFlow', {
    id: randomUUID(),
    tenantId: w.tenantId,
    recipeId: w.recipeId,
    status,
    createdAt: iso(earlier ?? Date.now()),
    revision: flowRevision(w),
    jobs: [],
  });
  return () =>
    w.store.put('deploymentFlow', {
      ...w.store.get('deploymentFlow', flow.id, w.tenantId),
      status: 'cancelled',
    });
}
function operationBlocker(w, { earlier } = {}, fields) {
  const operation = w.store.put('intuneConfigurationOperation', {
    id: randomUUID(),
    tenantId: w.tenantId,
    directoryId: w.tenant.directoryId,
    recipeId: w.recipeId,
    targetAppId: w.appId,
    publicationId: w.f.target.id,
    origin: 'publication',
    createdAt: iso(earlier ?? Date.now()),
    // A real step: the scope tag the configuration adds to the new version's app.
    steps: [{ id: '0', kind: 'tags', ids: ['7'], sourceIds: [], status: 'pending' }],
    ...fields,
  });
  return () => w.store.put('intuneConfigurationOperation', { ...operation, status: 'cancelled' });
}
function retentionBlocker(w, { earlier } = {}, fields) {
  const plan = w.store.put('lifecycleJob', {
    id: randomUUID(),
    tenantId: w.tenantId,
    directoryId: w.tenant.directoryId,
    recipeId: w.recipeId,
    status: 'approved',
    createdAt: iso(earlier ?? Date.now()),
    entries: [],
    ...fields,
  });
  return () => w.store.put('lifecycleJob', { ...plan, status: 'cancelled' });
}

// Waiting work, run through its real entry point. `first: 'waiter'` is work a blocker refuses at
// review: it is reviewed first and the blocker takes an earlier place in line.
const rows = {
  // An operator's direct assignment.
  job: {
    first: 'blocker',
    create: (w) =>
      w.store.put('job', {
        id: randomUUID(),
        tenantId: w.tenantId,
        kind: 'assign',
        status: 'queued',
        origin: 'operator',
        createdAt: iso(Date.now()),
        payload: { recipeId: w.recipeId, publicationId: w.f.target.id, assignment },
      }).id,
    async run(w, id) {
      w.dispatched.length = 0;
      await w.c.worker.run(w.store.get('job', id, w.tenantId));
      return w.store.get('job', id, w.tenantId);
    },
    wait: (r) =>
      r.status === 'queued' && r.waitReason === 'deliveryDeferred'
        ? { code: r.code, details: r.details, startedAt: r.lifecycleWaitStartedAt }
        : undefined,
    proceeded: (w) => w.dispatched.includes(w.appId),
    closed: (r) => r.status === 'failed' && r.code === 'LIFECYCLE_WAIT_ENDED',
    attention: 'delivery-wait:',
  },
  // An automatic upload: automatic delivery is what an open guided deployment holds back.
  upload: {
    first: 'blocker',
    create(w) {
      // The build of the current release, so the upload is not superseded.
      const release = w.store.put('release', {
        id: `${w.tenantId}:${w.recipeId}`,
        tenantId: w.tenantId,
        recipeId: w.recipeId,
        version: '3.0',
      });
      const build = w.store.put('build', { tenantId: w.tenantId, recipeId: w.recipeId, release });
      return w.c.worker.enqueue(
        'publish',
        w.tenantId,
        { recipeId: w.recipeId, buildId: build.id, updatesOnly: true, automatic: true },
        'automatic',
      ).id;
    },
    async run(w, id) {
      await w.c.worker.run(w.store.get('job', id, w.tenantId));
      return w.store.get('job', id, w.tenantId);
    },
    wait: (r) => rows.job.wait(r),
    proceeded: (_w, r) => !rows.job.wait(r) && r.code !== 'DEPLOYMENT_WORKFLOW_PENDING',
    closed: (r) => rows.job.closed(r),
    attention: 'delivery-wait:',
  },
  rollout: {
    first: 'blocker',
    create: (w) =>
      w.store.put('rollout', {
        tenantId: w.tenantId,
        directoryId: w.tenant.directoryId,
        recipeId: w.recipeId,
        publicationId: w.f.target.id,
        appId: w.appId,
        status: 'active',
        createdAt: iso(Date.now()),
        rings: [
          {
            name: 'Pilot',
            status: 'pending',
            target: 'allDevices',
            intent: 'required',
            groupIds: [],
            delayHours: 0,
          },
        ],
      }).id,
    async run(w, id) {
      const current = w.store.get('rollout', id, w.tenantId);
      if (current.deliveryRetry?.notBefore) later(w, Date.parse(current.deliveryRetry.notBefore));
      w.dispatched.length = 0;
      await w.c.worker.rings();
      return w.store.get('rollout', id, w.tenantId);
    },
    wait: (r) => (r.status === 'active' ? r.lifecycleWait : undefined),
    proceeded: (w) => w.dispatched.includes(w.appId),
    closed: () => false,
    attention: 'rollout-wait:',
  },
  transition: {
    first: 'waiter',
    create: async (w) => (await reviewTransition(w)).id,
    async run(w, id) {
      const current = w.store.get('versionTransition', id, w.tenantId);
      if (current.writeNotBefore) later(w, Date.parse(current.writeNotBefore));
      return w.c.transitions.advance(w.tenant, id);
    },
    wait: (r) => (r.status === 'active' ? r.lifecycleWait : undefined),
    proceeded: (_w, r) => r.rings[0].status === 'assigned',
    closed: (r) => r.status === 'cancelled' && r.code === 'LIFECYCLE_WAIT_ENDED',
    attention: 'transition-wait:',
  },
  // A version transition that has written: its first ring landed, and an operator approved the
  // second, which lands once its 24-hour delay has passed.
  writtenTransition: {
    first: 'waiter',
    async create(w) {
      const { id } = await writtenTransition(w);
      w.c.transitions.control(w.tenant, id, 'approve', 'admin', 1);
      return id;
    },
    async run(w, id) {
      const current = w.store.get('versionTransition', id, w.tenantId);
      later(w, Date.parse(current.startedAt) + 25 * hour);
      if (current.writeNotBefore) later(w, Date.parse(current.writeNotBefore));
      return landing(w, () => w.c.transitions.advance(w.tenant, id));
    },
    wait: (r) => rows.transition.wait(r),
    proceeded: (_w, r) => r.status === 'completed',
    closed: (r) => rows.transition.closed(r),
    attention: 'transition-wait:',
  },
  plan: {
    first: 'waiter',
    create: async (w) => (await reviewPlan(w)).id,
    async run(w, id) {
      const service = w.c.desiredConfiguration;
      const current = w.store.get('desiredPlan', id, w.tenantId);
      if (current.status === 'planned') {
        const started = service.start(w.tenant, id, { revision: current.revision }, 'operator');
        if (started.lifecycleWait) return started;
      } else if (current.waitNotBefore) later(w, Date.parse(current.waitNotBefore));
      await service.tick();
      return w.store.get('desiredPlan', id, w.tenantId);
    },
    wait: (r) => (r.status === 'queued' ? r.lifecycleWait : undefined),
    proceeded: (_w, r) => r.status === 'completed',
    // A plan's exit is its two-hour execution lease: it then stops as partial, having written nothing.
    closed: (r) => r.status === 'partial' && r.steps.every((step) => step.status === 'pending'),
  },
  guided: {
    first: 'blocker',
    create: (w) =>
      w.store.put('deploymentFlow', {
        id: randomUUID(),
        tenantId: w.tenantId,
        recipeId: w.recipeId,
        status: 'active',
        createdAt: iso(Date.now()),
        revision: flowRevision(w),
        jobs: [],
      }).id,
    async run(w, id) {
      const current = w.store.get('deploymentFlow', id, w.tenantId);
      if (current.waitNotBefore) later(w, Date.parse(current.waitNotBefore));
      await w.c.worker.guidedDeployment.tick();
      return w.store.get('deploymentFlow', id, w.tenantId);
    },
    wait: (r) => (r.status === 'active' ? r.lifecycleWait : undefined),
    // It queued its first step.
    proceeded: (_w, r) => r.status === 'active' && r.jobs.length === 1 && !r.lifecycleWait,
    closed: (r) => r.status === 'attention' && r.code === 'LIFECYCLE_WAIT_ENDED',
    attention: 'deployment-wait:',
  },
  // A campaign target at its rollout step, run by the campaign tick.
  campaignTarget: {
    first: 'blocker',
    create: (w) => campaignTarget(w).id,
    run: (w, id) => tickCampaigns(w, id),
    wait: (r) => (r.status === 'waiting' ? r.lifecycleWait : undefined),
    // It started its own rollout.
    proceeded: (_w, r) => !!r.checkpoints.rollout?.rolloutId,
    // A campaign target has no 14-day close: it waits until its blocker ends.
    closed: () => false,
    attention: 'campaign-wait:',
  },
};

async function setUp(t, cell) {
  const w = world(t);
  const r = rows[cell.row];
  const make = blockers[cell.blocker][cell.state];
  let id, clear;
  // A transition that has written wrote before the lock was taken.
  const lockFirst = cell.blocker === 'lock' && cell.row !== 'writtenTransition';
  if (r.first === 'blocker' || cell.blocker === 'plan' || lockFirst) {
    clear = await make(w);
    t.mock.timers.tick(minute);
    id = await (cell.row === 'transition' && cell.beforeThisRelease
      ? reviewTransition(w, { beforeThisRelease: true }).then((p) => p.id)
      : r.create(w));
  } else {
    id = await r.create(w);
    t.mock.timers.tick(minute);
    clear = await make(w, {
      earlier: Date.now() - hour,
      beforeThisRelease: cell.beforeThisRelease,
    });
  }
  return { w, r, id, clear };
}

// An operator's request through the mounted API, signed in once per world.
async function operatorApi(w, method, path, body = { expectedDirectoryId: w.tenant.directoryId }) {
  if (!w.api) {
    w.store.put('user', {
      id: 'table-operator',
      name: 'operator',
      role: 'operator',
      tenantIds: [w.tenantId],
      passwordHash: operatorHash,
    });
    const server = w.c.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    w.cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api`;
    let cookie = '',
      csrf = '';
    const call = async (verb, url, payload) => {
      const response = await fetch(base + url, {
        method: verb,
        headers: { cookie, 'x-csrf-token': csrf, 'content-type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      return { status: response.status, data: await response.json(), headers: response.headers };
    };
    const login = await call('POST', '/login', {
      username: 'table-operator',
      password: 'Decision table operator',
    });
    assert.equal(login.status, 200);
    cookie = login.headers.get('set-cookie').split(';')[0];
    csrf = login.data.csrf;
    w.api = call;
  }
  return w.api(method, '/tenants/' + w.tenantId + path, body);
}
// Assignment writes land in the fake Intune while a blocker finishes through its real path.
async function landing(w, run) {
  w.land.writes = true;
  try {
    return await run();
  } finally {
    w.land.writes = false;
  }
}
const configurationOf = (w) => w.store.get('publication', w.f.target.id, w.tenantId);
// The new version's publication in the configuration state its real retry path picks up.
const configurable = (w, fields = {}) =>
  w.store.put('publication', { ...configurationOf(w), ...fields });
const operationOf = (w) =>
  w.store
    .all('intuneConfigurationOperation', w.tenantId)
    .find((operation) => operation.publicationId === w.f.target.id);
// Blockers finished through their real path while the waiting work exists. Each checks that the
// waiting work did not refuse it, and leaves the blocker finished or, where finishing takes more
// than one pass (a ring or a transition), past the step the waiting work could have refused.
// The plan's own tick writes its step and completes it.
async function finishPlan(w) {
  const plan = w.store
    .all('desiredPlan', w.tenantId)
    .find((row) => ['queued', 'running'].includes(row.status));
  if (plan.waitNotBefore) later(w, Date.parse(plan.waitNotBefore));
  await w.c.desiredConfiguration.tick();
  const done = w.store.get('desiredPlan', plan.id, w.tenantId);
  assert.equal(done.status, 'completed', done.error);
  return true;
}
const finishers = {
  plan: {
    platform: finishPlan,
    // Its dependency step writes through the dependency path, with the guards it meets there.
    dependency: finishPlan,
  },
  // The ring dispatch writes its ring to Intune and completes the rollout.
  rollout: {
    platform: async (w) => {
      const rollout = w.store
        .all('rollout', w.tenantId)
        .find((row) => row.status === 'active' && !row.campaignTargetId);
      await landing(w, () => w.c.worker.rings());
      const done = w.store.get('rollout', rollout.id, w.tenantId);
      assert.equal(done.status, 'completed', JSON.stringify(done.lifecycleWait || done.rings));
      return true;
    },
  },
  // The transition assigns its first ring; an operator approves the second, which then lands
  // after its delay, and the transition completes.
  transition: {
    platform: async (w) => {
      const { id } = w.store
        .all('versionTransition', w.tenantId)
        .find((row) => row.status === 'active');
      let advanced = await landing(w, () => w.c.transitions.advance(w.tenant, id));
      assert.equal(advanced.rings[0].status, 'assigned', JSON.stringify(advanced.lifecycleWait));
      w.c.transitions.control(w.tenant, id, 'approve', 'admin', 1);
      later(w, Date.now() + 25 * hour);
      advanced = await landing(w, () => w.c.transitions.advance(w.tenant, id));
      assert.equal(advanced.status, 'completed', advanced.error);
      return true;
    },
  },
  // The service restarted while the automatic assignment ran: restart recovery requeues it and
  // the worker runs it to the end.
  job: {
    platform: async (w) => {
      const { id } = w.store
        .all('job', w.tenantId)
        .find((row) => row.status === 'running' && row.origin === 'automatic');
      w.c.worker.recover();
      const requeued = w.store.get('job', id, w.tenantId);
      assert.equal(requeued.status, 'queued', JSON.stringify(requeued));
      if (requeued.notBefore) later(w, Date.parse(requeued.notBefore));
      await landing(w, () => w.c.worker.run(requeued));
      const done = w.store.get('job', id, w.tenantId);
      assert.equal(done.status, 'succeeded', done.error);
      return true;
    },
  },
  publication: {
    // The automatic configuration retry picks the pending configuration up and finishes it.
    platform: async (w) => {
      configurable(w, { configurationRetry: { attempts: 0, notBefore: iso(Date.now()) } });
      await w.c.worker.retryPublicationConfiguration();
      const publication = configurationOf(w);
      assert.equal(publication.configurationStatus, 'completed', publication.configurationError);
      return true;
    },
    // An operator's configuration retry.
    operator: async (w) => {
      configurable(w);
      const response = await operatorApi(
        w,
        'POST',
        `/publications/${w.f.target.id}/configuration/retry`,
      );
      assert.equal(response.status, 200, JSON.stringify(response.data));
      assert.equal(configurationOf(w).configurationStatus, 'completed');
      return true;
    },
  },
  operation: {
    // A temporary failure: the publication's configuration retry resumes the operation.
    transient: async (w) => {
      configurable(w, {
        configurationStatus: 'pending',
        configurationRetry: { attempts: 1, notBefore: iso(Date.now()) },
      });
      await w.c.worker.retryPublicationConfiguration();
      const operation = operationOf(w);
      assert.equal(
        operation.status,
        'completed',
        operation.error || configurationOf(w).configurationError,
      );
      return true;
    },
    // Handed back: the operator resumes it from the console.
    operator: async (w) => {
      configurable(w, { configurationStatus: 'failed' });
      const response = await operatorApi(
        w,
        'POST',
        `/intune-configuration/publications/${w.f.target.id}/apply`,
      );
      assert.equal(response.status, 200, JSON.stringify(response.data));
      assert.equal(operationOf(w).status, 'completed');
      return true;
    },
  },
};

const attentionItem = (w, id) =>
  new Attention(w.store, { now: () => Date.now() }).forTenant(w.tenantId).find((e) => e.id === id);

// Blockers whose real finish changes what the waiting work reviewed: the operation configures the
// app the plan reviewed, and a rollout's ring or a job's assignment adds an assignment to the
// transition's destination and to the app the plan reviewed.
const reviewStops = {
  'plan:operation': { status: 'partial', error: /Live configuration changed after review/ },
  'plan:rollout': { status: 'partial', error: /Desired configuration changed/ },
  'plan:job': { status: 'partial', error: /Desired configuration changed/ },
  'transition:rollout': { status: 'cancelled', error: /Destination assignment was added/ },
  'transition:job': { status: 'cancelled', error: /Destination assignment was added/ },
};
// The blocker finishes through its real path while the work waits, never through a synthetic
// clear; then a finishing pass of the waiting work proceeds.
async function finishesWhileWaiting(t, cell) {
  const { w, r, id } = await setUp(t, cell);
  assert.ok(r.wait(await r.run(w, id)));
  assert.equal(await finishers[cell.blocker][cell.state](w), true);
  const resumed = await r.run(w, id);
  assert.equal(r.wait(resumed), undefined, JSON.stringify(resumed));
  const stop = reviewStops[`${cell.row}:${cell.blocker}`];
  if (stop) {
    // The finished blocker changed what the waiting work reviewed: the waiting work, which wrote
    // nothing, stops for a new review instead of writing over it.
    assert.equal(resumed.status, stop.status, JSON.stringify(resumed));
    assert.match(resumed.error, stop.error);
    if (cell.row === 'plan') assert.ok(resumed.steps.every((step) => step.status === 'pending'));
    // The transition's scope check runs before its first ring: no ring was assigned.
    else assert.ok(resumed.rings.every((ring) => ring.status !== 'assigned'));
    return;
  }
  assert.ok(r.proceeded(w, resumed), JSON.stringify(resumed));
}

// The checks a cell makes, from what the table says it does.
async function runCell(t, cell) {
  const { w, r, id, clear } = await setUp(t, cell);
  if (cell.does === 'refused') {
    // What the work reviewed changed: it is refused for a new review and wrote nothing.
    await assert.rejects(r.run(w, id), cell.message);
    const plan = w.store.get('desiredPlan', id, w.tenantId);
    assert.equal(plan.status, 'planned');
    assert.ok(plan.steps.every((step) => step.status === 'pending'));
    return;
  }
  const first = await r.run(w, id);
  const wait = r.wait(first);
  if (cell.does === 'proceeds') {
    assert.equal(wait, undefined, JSON.stringify(wait));
    assert.ok(r.proceeded(w, first), JSON.stringify(first));
    return;
  }
  if (cell.does === 'fails') {
    assert.equal(first.status, 'failed');
    assert.match(first.error, cell.message);
    return;
  }
  if (cell.does === 'skips') {
    // Skips this pass without a wait record and runs on the next pass after the blocker clears.
    assert.equal(wait, undefined, JSON.stringify(wait));
    assert.ok(!r.proceeded(w, first), JSON.stringify(first));
    await clear();
    assert.ok(r.proceeded(w, await r.run(w, id)));
    return;
  }
  if (cell.does === 'stops') {
    // A guided deployment stops at once for what only a person can end; nothing was queued.
    assert.equal(first.status, 'attention');
    assert.equal(first.code, cell.code);
    assert.equal(first.lifecycleWait, undefined);
    assert.equal(first.jobs.length, 0);
    const item = attentionItem(w, 'flow:' + id);
    assert.equal(item.severity, 'warning');
    assert.equal(item.title, 'Deployment needs attention');
    return;
  }
  // The work waits with a clock and a reason, classified by the blocker's live owner.
  assert.ok(wait, JSON.stringify(first));
  if (cell.code) assert.equal(wait.code, cell.code);
  assert.equal(first.status === 'cancelled' || first.status === 'partial', false);
  const platform = !operatorOwned.has(cell.state);
  assert.equal(storedWaitSystemOwned(w.store, w.tenantId, wait), platform);
  const startedAt = wait.startedAt;
  if (r.attention) {
    later(w, startedAt + 6 * hour + minute);
    const item = attentionItem(w, r.attention + id);
    assert.equal(item?.severity, platform ? 'warning' : 'critical', JSON.stringify(item));
    if (!platform) assert.match(item.detail, /It does not continue on its own/);
  }
  if (cell.closes === 'lease') {
    // Still waiting inside the lease; once it ends, the plan stops as partial for review.
    assert.ok(Date.now() < startedAt + 2 * hour);
    later(w, startedAt + 2 * hour + minute);
    const ended = await r.run(w, id);
    assert.ok(r.closed(ended), JSON.stringify(ended));
    return;
  }
  later(w, startedAt + 14 * day + minute);
  const aged = await r.run(w, id);
  if (cell.closes) {
    assert.ok(r.closed(aged), JSON.stringify(aged));
    assert.equal(r.wait(aged), undefined);
    return;
  }
  // No 14-day close: still waiting on the same clock, then it proceeds once the blocker clears.
  assert.equal(r.wait(aged)?.startedAt, startedAt, JSON.stringify(aged));
  await clear();
  const resumed = await r.run(w, id);
  assert.equal(r.wait(resumed), undefined, JSON.stringify(resumed));
  assert.ok(r.proceeded(w, resumed), JSON.stringify(resumed));
}
// A wait that closes at its limit also proceeds when its blocker clears before then.
async function proceedsAfterClear(t, cell) {
  const { w, r, id, clear } = await setUp(t, cell);
  assert.ok(r.wait(await r.run(w, id)));
  await clear();
  const resumed = await r.run(w, id);
  assert.equal(r.wait(resumed), undefined, JSON.stringify(resumed));
  assert.ok(r.proceeded(w, resumed), JSON.stringify(resumed));
}

const waits = (closes, code) => ({ does: 'waits', closes, code });
const both = (platform, operator) => ({ platform, operator });
const rolloutStates = (platform, operator) => ({
  platform,
  operator,
  approval: operator,
  'ring-error': operator,
});
const directRollout = /An update-ring rollout is active for this application/;
// What each kind of waiting work does behind each blocker state (see docs/UPDATE-SELF-REPAIR.md).
const table = {
  job: {
    // Jobs do not hold each other back by their records; a writing job holds the application
    // lock, the lock column.
    job: both({ does: 'proceeds' }, { does: 'proceeds' }),
    // Unchanged on purpose since 0.54.2: an operator decides about a direct assignment while a
    // ring rollout is active.
    rollout: rolloutStates(
      { does: 'fails', message: directRollout },
      { does: 'fails', message: directRollout },
    ),
    transition: both(
      waits(true, 'VERSION_TRANSITION_PENDING'),
      waits(false, 'VERSION_TRANSITION_PENDING'),
    ),
    plan: both(
      waits(true, 'DESIRED_CONFIGURATION_PENDING'),
      waits(false, 'DESIRED_CONFIGURATION_PENDING'),
    ),
    // An open guided deployment holds automatic delivery only (the upload row).
    guided: both({ does: 'proceeds' }, { does: 'proceeds' }),
    operation: {
      platform: waits(true, 'CONFIGURATION_OPERATION_PENDING'),
      transient: waits(true, 'CONFIGURATION_OPERATION_PENDING'),
      operator: waits(false, 'CONFIGURATION_OPERATION_PENDING'),
    },
    retention: both(
      waits(true, 'RETENTION_PLAN_PROTECTED'),
      waits(false, 'RETENTION_PLAN_PROTECTED'),
    ),
    publication: both(
      waits(true, 'PUBLICATION_CONFIGURATION_PENDING'),
      waits(false, 'PUBLICATION_CONFIGURATION_PENDING'),
    ),
    lock: { platform: waits(true, 'DELIVERY_DEFERRED') },
    // A campaign target holds automatic delivery only (the upload row).
    campaignTarget: both({ does: 'proceeds' }, { does: 'proceeds' }),
  },
  upload: {
    guided: {
      platform: waits(true, 'DEPLOYMENT_WORKFLOW_PENDING'),
      operator: waits(false, 'DEPLOYMENT_WORKFLOW_PENDING'),
      'waiting-for-person': waits(false, 'DEPLOYMENT_WORKFLOW_PENDING'),
    },
    // No 14-day close behind a campaign target in its rollout step: the rollout is the exit.
    campaignTarget: {
      platform: waits(true, 'DEPLOYMENT_WORKFLOW_PENDING'),
      'rollout-step': waits(false, 'DEPLOYMENT_WORKFLOW_PENDING'),
      operator: waits(false, 'DEPLOYMENT_WORKFLOW_PENDING'),
    },
  },
  rollout: {
    // Package updates hold a ring back by their record; other jobs meet a ring through the lock
    // (the lock column).
    job: {
      'package-update': waits(false, 'PACKAGE_REVISION_PENDING'),
      'package-update-held': waits(false, 'PACKAGE_REVISION_PENDING'),
    },
    transition: both(
      waits(false, 'VERSION_TRANSITION_PENDING'),
      waits(false, 'VERSION_TRANSITION_PENDING'),
    ),
    plan: both(
      waits(false, 'DESIRED_CONFIGURATION_PENDING'),
      waits(false, 'DESIRED_CONFIGURATION_PENDING'),
    ),
    guided: both({ does: 'proceeds' }, { does: 'proceeds' }),
    operation: {
      platform: waits(false, 'CONFIGURATION_OPERATION_PENDING'),
      transient: waits(false, 'CONFIGURATION_OPERATION_PENDING'),
      operator: waits(false, 'CONFIGURATION_OPERATION_PENDING'),
    },
    // An automatic cleanup pauses ring dispatch while it runs; a manual plan waits for a person.
    retention: both({ does: 'skips' }, waits(false, 'RETENTION_PLAN_PROTECTED')),
    publication: both(
      waits(false, 'PUBLICATION_CONFIGURATION_PENDING'),
      waits(false, 'PUBLICATION_CONFIGURATION_PENDING'),
    ),
    lock: { platform: { does: 'skips' } },
    campaignTarget: both({ does: 'proceeds' }, { does: 'proceeds' }),
  },
  transition: {
    job: both(waits(true), waits(false)),
    // No 14-day close behind a rollout: the rollout is the exit.
    rollout: rolloutStates(waits(false), waits(false)),
    guided: both({ does: 'proceeds' }, { does: 'proceeds' }),
    operation: {
      platform: waits(true),
      transient: waits(true),
      operator: waits(false),
    },
    retention: both(
      waits(true, 'RETENTION_PLAN_PROTECTED'),
      waits(false, 'RETENTION_PLAN_PROTECTED'),
    ),
    // A reviewed transition waits for the new version's configuration.
    publication: both(waits(true), waits(false)),
    lock: { platform: { does: 'skips' } },
    campaignTarget: both({ does: 'proceeds' }, { does: 'proceeds' }),
  },
  // A transition that has written meets the same blockers; it waits only for work its own guard
  // lets through, so publication configuration of its own publications finishes and it proceeds.
  writtenTransition: {
    job: both(waits(true), waits(false)),
    // A transition that has written goes first past every rollout; the rollout waits for it.
    rollout: rolloutStates({ does: 'proceeds' }, { does: 'proceeds' }),
    guided: both({ does: 'proceeds' }, { does: 'proceeds' }),
    operation: {
      platform: waits(true),
      transient: waits(true),
      operator: waits(false),
    },
    retention: both(
      waits(true, 'RETENTION_PLAN_PROTECTED'),
      waits(false, 'RETENTION_PLAN_PROTECTED'),
    ),
    publication: both(waits(true), waits(false)),
    campaignTarget: both({ does: 'proceeds' }, { does: 'proceeds' }),
  },
  plan: {
    job: both(waits('lease'), waits('lease')),
    rollout: rolloutStates(waits('lease'), waits('lease')),
    guided: both({ does: 'proceeds' }, { does: 'proceeds' }),
    operation: {
      platform: waits('lease', 'CONFIGURATION_OPERATION_PENDING'),
      transient: waits('lease', 'CONFIGURATION_OPERATION_PENDING'),
      operator: waits('lease', 'CONFIGURATION_OPERATION_PENDING'),
    },
    retention: both(
      waits('lease', 'RETENTION_PLAN_PROTECTED'),
      waits('lease', 'RETENTION_PLAN_PROTECTED'),
    ),
    // A plan writes no step while another writer holds the application lock.
    lock: { platform: waits('lease', 'DELIVERY_DEFERRED') },
    campaignTarget: both({ does: 'proceeds' }, { does: 'proceeds' }),
  },
  guided: {
    job: both({ does: 'proceeds' }, { does: 'proceeds' }),
    rollout: rolloutStates({ does: 'proceeds' }, { does: 'proceeds' }),
    transition: both(waits(true, 'VERSION_TRANSITION_PENDING'), {
      does: 'stops',
      code: 'VERSION_TRANSITION_PENDING',
    }),
    plan: both(waits(true, 'DESIRED_CONFIGURATION_PENDING'), {
      does: 'stops',
      code: 'DESIRED_CONFIGURATION_PENDING',
    }),
    operation: {
      platform: waits(true, 'CONFIGURATION_OPERATION_PENDING'),
      transient: waits(true, 'CONFIGURATION_OPERATION_PENDING'),
      operator: { does: 'stops', code: 'CONFIGURATION_OPERATION_PENDING' },
    },
    // An automatic cleanup pauses the deployment while it runs; a manual plan stops it.
    retention: both({ does: 'skips' }, { does: 'stops', code: 'RETENTION_PLAN_PROTECTED' }),
    publication: both(waits(true, 'PUBLICATION_CONFIGURATION_PENDING'), {
      does: 'stops',
      code: 'PUBLICATION_CONFIGURATION_PENDING',
    }),
    // The deployment's own jobs meet the lock (the job row).
    lock: { platform: { does: 'proceeds' } },
    campaignTarget: both({ does: 'proceeds' }, { does: 'proceeds' }),
  },
  // A campaign target meets other work at its rollout step. It has no 14-day close.
  campaignTarget: {
    job: both({ does: 'proceeds' }, { does: 'proceeds' }),
    rollout: rolloutStates(
      waits(false, 'PACKAGE_REVISION_ROLLOUT_PENDING'),
      waits(false, 'PACKAGE_REVISION_ROLLOUT_PENDING'),
    ),
    transition: both(
      waits(false, 'VERSION_TRANSITION_PENDING'),
      waits(false, 'VERSION_TRANSITION_PENDING'),
    ),
    plan: both(
      waits(false, 'DESIRED_CONFIGURATION_PENDING'),
      waits(false, 'DESIRED_CONFIGURATION_PENDING'),
    ),
    guided: both({ does: 'proceeds' }, { does: 'proceeds' }),
    operation: {
      platform: waits(false, 'CONFIGURATION_OPERATION_PENDING'),
      transient: waits(false, 'CONFIGURATION_OPERATION_PENDING'),
      operator: waits(false, 'CONFIGURATION_OPERATION_PENDING'),
    },
    retention: both(
      waits(false, 'RETENTION_PLAN_PROTECTED'),
      waits(false, 'RETENTION_PLAN_PROTECTED'),
    ),
    publication: both(
      waits(false, 'PUBLICATION_CONFIGURATION_PENDING'),
      waits(false, 'PUBLICATION_CONFIGURATION_PENDING'),
    ),
    // Starting the rollout writes nothing to Intune; its ring dispatch meets the lock (rollout row).
    lock: { platform: { does: 'proceeds' } },
    // The campaign tick runs the other target too: the earlier one starts its rollout and this one
    // waits for that rollout. A stopped target holds no rollout.
    campaignTarget: both(waits(false, 'PACKAGE_REVISION_ROLLOUT_PENDING'), { does: 'proceeds' }),
  },
};

// Every column also meets its blocker after the blocker has written. Written work is platform work
// and goes first: each row meets it as it meets the column's platform state, unless listed here.
const writtenExpect = {
  // A package update holds other work back by its record once it writes (unlike other jobs).
  'job:job': waits(true, 'PACKAGE_REVISION_PENDING'),
  'guided:job': waits(true, 'PACKAGE_REVISION_PENDING'),
  'plan:job': waits('lease', 'PACKAGE_REVISION_PENDING'),
  'campaignTarget:job': waits(false, 'PACKAGE_REVISION_PENDING'),
  // A guided deployment that has written has a running job: work meets that job.
  'transition:guided': waits(true, 'DELIVERY_DEFERRED'),
  'writtenTransition:guided': waits(true, 'DELIVERY_DEFERRED'),
  'plan:guided': waits('lease', 'DELIVERY_DEFERRED'),
  // A campaign target that has written has an active rollout: work meets it as it meets a rollout.
  'job:campaignTarget': { does: 'fails', message: directRollout },
  'upload:campaignTarget': waits(false, 'DEPLOYMENT_WORKFLOW_PENDING'),
  'transition:campaignTarget': waits(false, 'DELIVERY_DEFERRED'),
  // A landed ring changed the configuration the plan reviewed: its start is refused for a new
  // review, and nothing was written.
  'plan:rollout': { does: 'refused', message: /Desired configuration changed/ },
  'plan:campaignTarget': { does: 'refused', message: /Desired configuration changed/ },
};
for (const [row, columns] of Object.entries(table))
  for (const [blocker, state] of Object.entries(writtenState))
    if (columns[blocker] && !columns[blocker][state])
      columns[blocker][state] =
        writtenExpect[`${row}:${blocker}`] ??
        columns[blocker].platform ??
        Object.values(columns[blocker])[0];

// Cells outside the generic setup: records from before this release, and transitions that have
// written. Reviewing a transition is refused while a desired plan owns the application, and a plan
// review is refused while a transition does, so both are active together only from before.
const extra = [
  {
    row: 'transition',
    blocker: 'plan',
    state: 'platform',
    beforeThisRelease: true,
    ...waits(true, 'DESIRED_CONFIGURATION_PENDING'),
  },
  {
    row: 'transition',
    blocker: 'plan',
    state: 'operator',
    beforeThisRelease: true,
    ...waits(false, 'DESIRED_CONFIGURATION_PENDING'),
  },
  // A plan whose step restores a dependency: the later transition waits for it, and the plan's
  // dependency write goes ahead (its finisher).
  {
    row: 'transition',
    blocker: 'plan',
    state: 'dependency',
    beforeThisRelease: true,
    ...waits(true, 'DESIRED_CONFIGURATION_PENDING'),
  },
  // A plan that has written goes first: the transition waits for it.
  {
    row: 'transition',
    blocker: 'plan',
    state: 'written',
    beforeThisRelease: true,
    ...waits(true, 'DESIRED_CONFIGURATION_PENDING'),
  },
  // A later transition that has not written waits for the plan; the plan goes first.
  {
    row: 'plan',
    blocker: 'transition',
    state: 'platform',
    beforeThisRelease: true,
    does: 'proceeds',
  },
  // A transition that has written goes first: the plan, which never wrote, waits for it.
  {
    row: 'plan',
    blocker: 'transition',
    state: 'writing',
    beforeThisRelease: true,
    ...waits('lease', 'VERSION_TRANSITION_PENDING'),
  },
  {
    row: 'plan',
    blocker: 'transition',
    state: 'paused-writing',
    beforeThisRelease: true,
    ...waits('lease', 'VERSION_TRANSITION_PENDING'),
  },
];

const cells = [
  ...Object.entries(table).flatMap(([row, columns]) =>
    Object.entries(columns).flatMap(([blocker, states]) =>
      Object.entries(states).map(([state, expect]) => ({ row, blocker, state, ...expect })),
    ),
  ),
  ...extra,
];

// Cells whose blocker, once its real path runs, waits for the waiting work instead: a transition
// that has written goes first past a job that has not written (its own test below).
const waiterGoesFirst = new Set(['writtenTransition:job']);

// Cells that cannot occur, with the reason.
const unreachable = [
  ['rollout', 'rollout', 'one active rollout per application: starting another is refused'],
  ['transition', 'transition', 'one transition per application: reviewing another is refused'],
  [
    'writtenTransition',
    'transition',
    'one transition per application: reviewing another is refused',
  ],
  ['plan', 'plan', 'one desired configuration plan per deployment: reviewing another is refused'],
  [
    'plan',
    'publication',
    'a plan does not meet a publication configuration as such: the configuration runs as an Intune configuration operation (the operation column), and a change to the publication changes the desired configuration, which stops the plan for a new review',
  ],
  ['guided', 'guided', 'one open guided deployment per application: starting another is refused'],
  [
    'writtenTransition',
    'plan',
    'a plan cannot be reviewed while a transition owns the application, and a transition from before this release meets a plan in the transition row',
  ],
  [
    'writtenTransition',
    'lock',
    'an operator change is refused while a transition protects the application, and a job that would take the lock meets the transition first (the job column)',
  ],
  ['upload', 'other blockers', 'an automatic upload meets them as the job row does'],
  [
    'operation',
    'every blocker',
    'an Intune configuration operation keeps no wait of its own: an apply that meets work which has written, or which waits for something else, is refused to its caller, and the publication configuration retry stays pending and retries. Work that has not written and waits for the operation lets its retry and an operator resume through; the operation-column real-path cells and the finding 2 test cover that',
  ],
];

for (const cell of cells) {
  const name = `${cell.row} behind ${cell.blocker} (${cell.state}${cell.beforeThisRelease ? ', before this release' : ''}): ${cell.does}${cell.does === 'waits' ? `, ${cell.closes === 'lease' ? 'ends with its lease' : cell.closes ? 'closes at 14 days' : 'no 14-day close'}` : ''}`;
  test(name, (t) => runCell(t, cell));
  if (cell.does === 'waits' && cell.closes)
    test(`${name}; proceeds once the blocker clears`, (t) => proceedsAfterClear(t, cell));
  if (
    cell.does === 'waits' &&
    finishers[cell.blocker]?.[cell.state] &&
    !waiterGoesFirst.has(cell.row + ':' + cell.blocker)
  )
    test(`${name}; the blocker finishes through its real path while it waits`, (t) =>
      finishesWhileWaiting(t, cell));
}

test('new reviews are refused while the other side owns the application', async (t) => {
  await t.test('a plan in review refuses a transition review', async (tt) => {
    const w = world(tt);
    await reviewPlan(w);
    await assert.rejects(
      reviewTransition(w),
      /Finish or cancel the desired configuration plan of this application before transitioning versions/,
    );
  });
  await t.test('a reviewed transition refuses a plan review', async (tt) => {
    const w = world(tt);
    await reviewTransition(w);
    await assert.rejects(
      reviewPlan(w),
      /Finish or cancel the active deployment lifecycle operation/,
    );
  });
});

test('decision 5: work waiting for a transition that waits for a rollout is not closed at 14 days', async (t) => {
  for (const row of ['job', 'guided'])
    await t.test(row, async (tt) => {
      const w = world(tt);
      const transition = await reviewTransition(w);
      tt.mock.timers.tick(minute);
      // An earlier rollout: the transition waits for it.
      const clearRollout = blockers.rollout.platform(w, { earlier: Date.now() - hour });
      const waiting = await w.c.transitions.advance(w.tenant, transition.id);
      assert.ok(waiting.lifecycleWait?.details.rolloutId, row);
      tt.mock.timers.tick(minute);
      const r = rows[row];
      const id = await r.create(w);
      const wait = r.wait(await r.run(w, id));
      assert.equal(wait?.details.transitionId, transition.id, row);
      later(w, wait.startedAt + 14 * day + minute);
      const aged = await r.run(w, id);
      assert.equal(r.wait(aged)?.startedAt, wait.startedAt, row);
      clearRollout();
    });
});

// Chain endings. Work waits for a record that itself waits; the end of the chain finishes, and the
// waiting work checks again before the record in the middle does (its back-off is up to 15
// minutes). In that window the finished blocker holds nothing: the middle record passes it on its
// own next check, so the work keeps waiting as platform work on the same clock, and nothing asks
// for a person. Once the middle record has retried, the work proceeds when the middle finishes.
async function keepsPlatformWait(w, row, id, wait) {
  const r = rows[row];
  const key = row === 'job' || row === 'upload' ? w.store.get('job', id, w.tenantId) : undefined;
  const again = r.wait(await r.run(w, id));
  assert.equal(again?.code, wait.code, JSON.stringify(again));
  assert.equal(lifecycleBlockerIdentity(again.details), lifecycleBlockerIdentity(wait.details));
  assert.equal(again.startedAt, wait.startedAt, 'the clock is kept');
  assert.equal(storedWaitSystemOwned(w.store, w.tenantId, again), true);
  if (key) assert.equal(w.store.get('job', id, w.tenantId).lifecycleWaitKey, key.lifecycleWaitKey);
  // Six hours on, still the same wait: shown as platform work, and nothing asks for a person.
  later(w, wait.startedAt + 6 * hour + minute);
  const aged = r.wait(await r.run(w, id));
  assert.equal(aged?.startedAt, wait.startedAt, JSON.stringify(aged));
  const items = new Attention(w.store, { now: () => Date.now() }).forTenant(w.tenantId);
  if (r.attention) assert.equal(attentionItem(w, r.attention + id)?.severity, 'warning');
  // No wait asks for a person. A failed job keeps its own item about the failure.
  assert.deepEqual(
    items
      .filter((item) => item.severity === 'critical' && /wait:/.test(item.id))
      .map((item) => item.title),
    [],
  );
}

test('chain ending: work behind a transition whose rollout finished keeps waiting as platform work', async (t) => {
  for (const row of ['job', 'guided'])
    await t.test(row, async (tt) => {
      const w = world(tt);
      const transition = await reviewTransition(w);
      tt.mock.timers.tick(minute);
      const finishRollout = blockers.rollout.platform(w, { earlier: Date.now() - hour });
      assert.ok((await w.c.transitions.advance(w.tenant, transition.id)).lifecycleWait);
      tt.mock.timers.tick(minute);
      const r = rows[row];
      const id = await r.create(w);
      const wait = r.wait(await r.run(w, id));
      assert.equal(wait?.details.transitionId, transition.id);
      finishRollout();
      await keepsPlatformWait(w, row, id, wait);
      // The transition re-checks, passes the finished rollout and writes its first ring.
      assert.ok(rows.transition.proceeded(w, await rows.transition.run(w, transition.id)));
      w.c.transitions.control(w.tenant, transition.id, 'cancel', 'admin');
      const resumed = await r.run(w, id);
      assert.equal(r.wait(resumed), undefined, JSON.stringify(resumed));
      assert.ok(r.proceeded(w, resumed), JSON.stringify(resumed));
    });
});

test('chain ending: a transition behind a job whose cleanup finished keeps waiting as platform work', async (t) => {
  const w = world(t);
  const transition = await reviewTransition(w);
  t.mock.timers.tick(minute);
  // An earlier direct assignment waits for an automatic cleanup that started after the review.
  const jobId = rows.job.create(w);
  w.store.put('job', { ...w.store.get('job', jobId, w.tenantId), createdAt: iso(start - hour) });
  const finishCleanup = blockers.retention.platform(w);
  const held = rows.job.wait(await rows.job.run(w, jobId));
  assert.equal(held?.code, 'RETENTION_PLAN_PROTECTED');
  t.mock.timers.tick(minute);
  const wait = rows.transition.wait(await rows.transition.run(w, transition.id));
  assert.equal(wait?.details.blockingJobId, jobId);
  finishCleanup();
  await keepsPlatformWait(w, 'transition', transition.id, wait);
  // The job re-checks, passes the finished cleanup and writes; the transition follows once it ends.
  assert.ok(rows.job.proceeded(w, await rows.job.run(w, jobId)));
  w.store.put('job', { ...w.store.get('job', jobId, w.tenantId), status: 'succeeded' });
  const resumed = await rows.transition.run(w, transition.id);
  assert.equal(rows.transition.wait(resumed), undefined, JSON.stringify(resumed));
  assert.ok(rows.transition.proceeded(w, resumed), JSON.stringify(resumed));
});

test('chain ending: an upload behind a campaign target whose rollout finished keeps waiting as platform work', async (t) => {
  const w = world(t);
  const finishRollout = blockers.rollout.platform(w);
  t.mock.timers.tick(minute);
  const target = campaignTarget(w);
  const held = await tickCampaigns(w, target.id);
  assert.equal(held.status, 'waiting');
  assert.ok(held.lifecycleWait?.details.rolloutId);
  t.mock.timers.tick(minute);
  const id = rows.upload.create(w);
  const wait = rows.upload.wait(await rows.upload.run(w, id));
  assert.equal(wait?.details.workflowId, target.id);
  finishRollout();
  await keepsPlatformWait(w, 'upload', id, wait);
  // The target re-checks, passes the finished rollout and starts its own; the upload follows it.
  assert.ok((await tickCampaigns(w, target.id)).checkpoints.rollout?.rolloutId);
  finishCampaignTarget(w, target.id);
  const resumed = await rows.upload.run(w, id);
  assert.ok(rows.upload.proceeded(w, resumed), JSON.stringify(resumed));
});

test('chain ending: an upload behind a campaign target behind a rollout whose operation finished keeps waiting as platform work', async (t) => {
  const w = world(t);
  blockers.operation.platform(w, { earlier: start - 2 * hour });
  const rolloutId = rows.rollout.create(w);
  const stopped = rows.rollout.wait(await rows.rollout.run(w, rolloutId));
  assert.equal(stopped?.code, 'CONFIGURATION_OPERATION_PENDING');
  t.mock.timers.tick(minute);
  const target = campaignTarget(w);
  const held = await tickCampaigns(w, target.id);
  assert.equal(held.lifecycleWait?.details.rolloutId, rolloutId);
  t.mock.timers.tick(minute);
  const id = rows.upload.create(w);
  const wait = rows.upload.wait(await rows.upload.run(w, id));
  assert.equal(wait?.details.workflowId, target.id);
  w.store.put('intuneConfigurationOperation', {
    ...w.store.all('intuneConfigurationOperation', w.tenantId)[0],
    status: 'completed',
  });
  await keepsPlatformWait(w, 'upload', id, wait);
  // The rollout re-checks, passes the finished operation and writes its ring.
  assert.ok(rows.rollout.proceeded(w, await rows.rollout.run(w, rolloutId)));
  w.store.put('rollout', { ...w.store.get('rollout', rolloutId, w.tenantId), status: 'completed' });
  finishCampaignTarget(w, target.id);
  const resumed = await rows.upload.run(w, id);
  assert.ok(rows.upload.proceeded(w, resumed), JSON.stringify(resumed));
});

test('an earlier rollout dispatches its ring past a later plan that never wrote', async (t) => {
  const w = world(t);
  // A plan review is refused while a rollout is active, so the plan is reviewed first and the
  // rollout, created after the review, takes an earlier place in line.
  const reviewed = await reviewPlan(w);
  t.mock.timers.tick(minute);
  const rolloutId = rows.rollout.create(w);
  w.store.put('rollout', {
    ...w.store.get('rollout', rolloutId, w.tenantId),
    createdAt: iso(start - hour),
  });
  const plan = w.c.desiredConfiguration.start(
    w.tenant,
    reviewed.id,
    { revision: reviewed.revision },
    'operator',
  );
  assert.equal(plan.lifecycleWait?.details.rolloutId, rolloutId, JSON.stringify(plan));
  const rollout = await rows.rollout.run(w, rolloutId);
  assert.equal(rows.rollout.wait(rollout), undefined, JSON.stringify(rollout.lifecycleWait));
  assert.ok(rows.rollout.proceeded(w, rollout));
  const waiting = w.store.get('desiredPlan', plan.id, w.tenantId);
  assert.equal(waiting.status, 'queued');
  assert.ok(waiting.steps.every((step) => step.status === 'pending'));
});

// Failed and interrupted endings: a job that failed and that no guard still counts has finished.
const endings = ['failed', 'interrupted'];
const endJob = (w, id, status) =>
  w.store.put('job', {
    ...w.store.get('job', id, w.tenantId),
    status,
    finishedAt: iso(Date.now()),
    error: 'Fixture job stopped',
  });

test('chain ending: work behind a transition whose job failed or was interrupted keeps waiting as platform work', async (t) => {
  for (const status of endings)
    for (const row of ['job', 'guided'])
      await t.test(`${row}, ${status}`, async (tt) => {
        const w = world(tt);
        const transition = await reviewTransition(w);
        tt.mock.timers.tick(minute);
        blockers.job.platform(w, { earlier: Date.now() - hour });
        const [jobId] = w.store
          .all('job', w.tenantId)
          .filter((job) => job.status === 'running')
          .map((job) => job.id);
        const held = rows.transition.wait(await rows.transition.run(w, transition.id));
        assert.equal(held?.details.blockingJobId, jobId);
        tt.mock.timers.tick(minute);
        const r = rows[row];
        const id = await r.create(w);
        const wait = r.wait(await r.run(w, id));
        assert.equal(wait?.details.transitionId, transition.id);
        endJob(w, jobId, status);
        await keepsPlatformWait(w, row, id, wait);
        assert.ok(rows.transition.proceeded(w, await rows.transition.run(w, transition.id)));
        w.c.transitions.control(w.tenant, transition.id, 'cancel', 'admin');
        const resumed = await r.run(w, id);
        assert.equal(r.wait(resumed), undefined, JSON.stringify(resumed));
        assert.ok(r.proceeded(w, resumed), JSON.stringify(resumed));
      });
});

test('chain ending: a transition behind an upload whose earlier upload settled keeps waiting as platform work', async (t) => {
  for (const status of endings)
    await t.test(status, async (tt) => {
      const w = world(tt);
      const transition = await reviewTransition(w);
      tt.mock.timers.tick(minute);
      // An earlier operator upload whose result Intune has not confirmed holds the line.
      const unconfirmed = w.store.put('job', {
        id: randomUUID(),
        tenantId: w.tenantId,
        kind: 'publish',
        status,
        origin: 'operator',
        createdAt: iso(start - 2 * hour),
        finishedAt: iso(start - day),
        uploadAttempted: true,
        uploadAttemptedAt: iso(start - day),
        uploadReconciliation: { attempts: 1, state: 'checking' },
        error: 'Upload result unknown',
        payload: { recipeId: w.recipeId, directoryId: w.tenant.directoryId, updatesOnly: true },
      });
      const uploadId = rows.upload.create(w);
      w.store.put('job', {
        ...w.store.get('job', uploadId, w.tenantId),
        createdAt: iso(start - hour),
      });
      const held = rows.upload.wait(await rows.upload.run(w, uploadId));
      assert.equal(held?.details.blockingJobId, unconfirmed.id, JSON.stringify(held));
      tt.mock.timers.tick(minute);
      const wait = rows.transition.wait(await rows.transition.run(w, transition.id));
      assert.equal(wait?.details.blockingJobId, uploadId);
      // Intune confirms there is no matching upload: the job stays ${status} and holds nothing.
      const settled = w.c.worker.markUploadNotStarted(unconfirmed);
      assert.equal(settled.status, status);
      assert.equal(settled.uploadAttempted, false);
      await keepsPlatformWait(w, 'transition', transition.id, wait);
      assert.ok(rows.upload.proceeded(w, await rows.upload.run(w, uploadId)));
      w.store.put('job', { ...w.store.get('job', uploadId, w.tenantId), status: 'succeeded' });
      const resumed = await rows.transition.run(w, transition.id);
      assert.equal(rows.transition.wait(resumed), undefined, JSON.stringify(resumed));
      assert.ok(rows.transition.proceeded(w, resumed), JSON.stringify(resumed));
    });
});

// A package update ahead in line that has not started activating: it holds a ring back while it
// runs, and nothing once it failed.
function runningPackageUpdate(w, earlier) {
  return w.store.put('job', {
    id: randomUUID(),
    tenantId: w.tenantId,
    kind: 'publish',
    status: 'running',
    origin: 'automatic',
    createdAt: iso(earlier),
    startedAt: iso(Date.now()),
    payload: {
      recipeId: w.recipeId,
      replacement: { appId: w.appId, publicationId: w.f.target.id },
    },
  });
}

test('chain ending: an upload behind a campaign target behind a rollout whose package update failed keeps waiting as platform work', async (t) => {
  for (const status of endings)
    await t.test(status, async (tt) => {
      const w = world(tt);
      const update = runningPackageUpdate(w, start - 2 * hour);
      const rolloutId = rows.rollout.create(w);
      const stopped = rows.rollout.wait(await rows.rollout.run(w, rolloutId));
      assert.equal(stopped?.details.blockingJobId, update.id, JSON.stringify(stopped));
      tt.mock.timers.tick(minute);
      const target = campaignTarget(w);
      assert.equal((await tickCampaigns(w, target.id)).lifecycleWait?.details.rolloutId, rolloutId);
      tt.mock.timers.tick(minute);
      const id = rows.upload.create(w);
      const wait = rows.upload.wait(await rows.upload.run(w, id));
      assert.equal(wait?.details.workflowId, target.id, JSON.stringify(wait));
      endJob(w, update.id, status);
      await keepsPlatformWait(w, 'upload', id, wait);
      assert.ok(rows.rollout.proceeded(w, await rows.rollout.run(w, rolloutId)));
      w.store.put('rollout', {
        ...w.store.get('rollout', rolloutId, w.tenantId),
        status: 'completed',
      });
      finishCampaignTarget(w, target.id);
      assert.ok(rows.upload.proceeded(w, await rows.upload.run(w, id)));
    });
});

test('chain ending: an upload behind a campaign target whose package update failed keeps waiting as platform work', async (t) => {
  for (const status of endings)
    await t.test(status, async (tt) => {
      const w = world(tt);
      const update = runningPackageUpdate(w, start - 2 * hour);
      const target = campaignTarget(w);
      const held = await tickCampaigns(w, target.id);
      assert.equal(held.lifecycleWait?.details.blockingJobId, update.id, JSON.stringify(held));
      tt.mock.timers.tick(minute);
      const id = rows.upload.create(w);
      const wait = rows.upload.wait(await rows.upload.run(w, id));
      assert.equal(wait?.details.workflowId, target.id, JSON.stringify(wait));
      endJob(w, update.id, status);
      await keepsPlatformWait(w, 'upload', id, wait);
      assert.ok((await tickCampaigns(w, target.id)).checkpoints.rollout?.rolloutId);
      finishCampaignTarget(w, target.id);
      assert.ok(rows.upload.proceeded(w, await rows.upload.run(w, id)));
    });
});

test('a campaign target whose own step job failed waits for a person unless it retries the step', (t) => {
  const w = world(t);
  const target = campaignTarget(w);
  const step = w.store.put('job', {
    id: randomUUID(),
    tenantId: w.tenantId,
    kind: 'publish',
    status: 'running',
    origin: 'automatic',
    createdAt: iso(Date.now()),
    uploadAttempted: false,
    payload: { recipeId: w.recipeId, campaignTargetId: target.id, managedCampaign: true },
  });
  const at = (fields, jobFields) => {
    w.store.put('campaignTarget', {
      ...target,
      status: 'waiting',
      step: 'publish',
      checkpoints: { ...target.checkpoints, publish: { status: 'running', jobId: step.id } },
      ...fields,
    });
    w.store.put('job', { ...step, ...jobFields });
    return storedWaitSystemOwned(w.store, w.tenantId, {
      code: 'DEPLOYMENT_WORKFLOW_PENDING',
      details: { workflowId: target.id, campaignId: target.campaignId, status: 'waiting' },
    });
  };
  assert.equal(at({}, {}), true, 'its step job runs');
  for (const status of ['failed', 'interrupted', 'cancelled'])
    assert.equal(at({}, { status }), false, status);
  const retry = { step: 'publish', jobId: step.id, attempts: 1, at: iso(Date.now() + minute) };
  assert.equal(at({ stageRetry: retry }, { status: 'failed' }), true, 'it retries the step');
  assert.equal(at({}, { status: 'succeeded' }), true, 'its step job succeeded');
});

test('a critical wait names and links the record at the end of the chain that needs a person', async (t) => {
  const w = world(t);
  const transition = await reviewTransition(w);
  t.mock.timers.tick(minute);
  // The rollout waits for the earlier transition, a campaign target for the rollout, and an
  // automatic upload for the campaign target. Then an operator pauses the transition.
  const rolloutId = rows.rollout.create(w);
  assert.equal(
    rows.rollout.wait(await rows.rollout.run(w, rolloutId))?.details.transitionId,
    transition.id,
  );
  t.mock.timers.tick(minute);
  const target = campaignTarget(w);
  assert.equal((await tickCampaigns(w, target.id)).lifecycleWait?.details.rolloutId, rolloutId);
  t.mock.timers.tick(minute);
  const id = rows.upload.create(w);
  assert.equal(rows.upload.wait(await rows.upload.run(w, id))?.details.workflowId, target.id);
  w.c.transitions.control(w.tenant, transition.id, 'pause', 'admin');
  later(w, Date.now() + 7 * hour);
  const link = '#transitions?transition=' + encodeURIComponent(transition.id);
  for (const itemId of ['campaign-wait:' + target.id, 'delivery-wait:' + id]) {
    const item = attentionItem(w, itemId);
    assert.equal(item?.severity, 'critical', itemId);
    assert.match(item.detail, /Resume or cancel the paused version transition\./, itemId);
    assert.equal(item.action?.href, link, itemId);
  }
});

test('a stopped guided deployment ends its wait, and a resume starts a new clock', async (t) => {
  const w = world(t);
  const transition = await reviewTransition(w);
  t.mock.timers.tick(minute);
  const id = rows.guided.create(w);
  const first = rows.guided.wait(await rows.guided.run(w, id));
  assert.equal(first?.details.transitionId, transition.id);
  // The operator pauses the transition: the deployment stops for attention and ends its wait.
  w.c.transitions.control(w.tenant, transition.id, 'pause', 'admin');
  const stopped = await rows.guided.run(w, id);
  assert.equal(stopped.status, 'attention');
  assert.equal(stopped.lifecycleWait, undefined);
  assert.equal(stopped.waitNotBefore, undefined);
  // A deployment an earlier release stopped still carries its wait.
  w.store.put('deploymentFlow', {
    ...stopped,
    lifecycleWait: first,
    waitNotBefore: iso(first.startedAt + minute),
  });
  // The operator cancels the transition and, fifteen days later, resumes the deployment. Another
  // transition, earlier in line, goes first, and the deployment waits for it on a new clock.
  w.c.transitions.control(w.tenant, transition.id, 'cancel', 'admin');
  later(w, first.startedAt + 15 * day);
  w.c.worker.guidedDeployment.resume(w.tenantId, id);
  const resumed = w.store.get('deploymentFlow', id, w.tenantId);
  assert.equal(resumed.lifecycleWait, undefined);
  assert.equal(resumed.waitNotBefore, undefined);
  assert.equal(attentionItem(w, 'deployment-wait:' + id), undefined);
  const next = await reviewTransition(w);
  const flowCreated = Date.parse(w.store.get('deploymentFlow', id, w.tenantId).createdAt);
  w.store.put('versionTransition', { ...next, createdAt: iso(flowCreated - minute) });
  const again = await rows.guided.run(w, id);
  assert.equal(again.status, 'active', again.error);
  assert.equal(again.lifecycleWait?.details.transitionId, next.id);
  assert.equal(again.lifecycleWait?.startedAt, Date.now());
});

test('a plan that meets a package update before its write is dispatched waits instead of stopping', async (t) => {
  const w = world(t);
  const service = w.c.desiredConfiguration;
  const reviewed = await reviewPlan(w);
  const plan = service.start(w.tenant, reviewed.id, { revision: reviewed.revision }, 'operator');
  // While the step is running, before its write, a package update starts activating.
  const request = service.graph.request.bind(service.graph);
  let started = false,
    patches = 0;
  t.mock.method(service.graph, 'request', async (...args) => {
    const running = w.store
      .get('desiredPlan', plan.id, w.tenantId)
      .steps.some((step) => step.status === 'running');
    if (running && !started && (args[2] ?? 'GET') === 'GET') {
      started = true;
      blockers.job['package-update'](w);
    }
    const result = await request(...args);
    if (args[2] === 'PATCH') patches++;
    return result;
  });
  await service.tick();
  const waiting = w.store.get('desiredPlan', plan.id, w.tenantId);
  assert.ok(started);
  assert.equal(waiting.status, 'queued', waiting.error);
  assert.equal(waiting.lifecycleWait?.code, 'PACKAGE_REVISION_PENDING');
  assert.ok(waiting.steps.every((step) => step.status === 'pending'));
  assert.equal(patches, 0);
  // The package update finishes; the plan writes and completes.
  for (const job of w.store.all('job', w.tenantId))
    w.store.put('job', { ...job, status: 'succeeded' });
  later(w, Date.parse(waiting.waitNotBefore));
  await service.tick();
  assert.equal(w.store.get('desiredPlan', plan.id, w.tenantId).status, 'completed');
});

test('a plan, a transition and a rollout on one application go in line', async (t) => {
  const w = world(t);
  const service = w.c.desiredConfiguration;
  // Reviewed before this release: the plan first, then the transition. The rollout is earlier
  // than both.
  const reviewed = await reviewPlan(w);
  t.mock.timers.tick(minute);
  const transition = await reviewTransition(w, { beforeThisRelease: true });
  t.mock.timers.tick(minute);
  const rolloutId = rows.rollout.create(w);
  w.store.put('rollout', {
    ...w.store.get('rollout', rolloutId, w.tenantId),
    createdAt: iso(start - 2 * hour),
  });
  // The plan waits for the rollout; the transition waits for the earlier of the two it meets
  // first, the plan, which itself waits for the rollout.
  const plan = service.start(w.tenant, reviewed.id, { revision: reviewed.revision }, 'operator');
  assert.equal(plan.lifecycleWait?.details.rolloutId, rolloutId);
  const behindPlan = rows.transition.wait(await rows.transition.run(w, transition.id));
  assert.equal(behindPlan?.details.planId, plan.id);
  // The rollout goes first past both, which have not written.
  assert.ok(rows.rollout.proceeded(w, await rows.rollout.run(w, rolloutId)));
  w.store.put('rollout', { ...w.store.get('rollout', rolloutId, w.tenantId), status: 'completed' });
  // Then the plan, earlier than the transition: the transition still waits for it.
  assert.equal(
    rows.transition.wait(await rows.transition.run(w, transition.id))?.details.planId,
    plan.id,
  );
  const done = await rows.plan.run(w, plan.id);
  assert.equal(done.status, 'completed', done.error);
  // Then the transition.
  assert.ok(rows.transition.proceeded(w, await rows.transition.run(w, transition.id)));
});

test('finding 2: a plan waiting for a handed-back configuration operation lets the operator resume it, then proceeds', async (t) => {
  const w = world(t);
  const service = w.c.desiredConfiguration;
  const reviewed = await reviewPlan(w);
  t.mock.timers.tick(minute);
  // An earlier configuration operation, handed back to an operator after its scope tag write had
  // landed in Intune. The plan waits for it.
  operationBlocker(
    w,
    { earlier: Date.now() - hour },
    {
      status: 'partial',
      failureClass: 'ownerless',
      handedBackAt: iso(Date.now()),
      steps: [{ id: '0', kind: 'tags', ids: ['0'], sourceIds: [], status: 'running' }],
    },
  );
  const plan = service.start(w.tenant, reviewed.id, { revision: reviewed.revision }, 'operator');
  assert.equal(plan.lifecycleWait?.code, 'CONFIGURATION_OPERATION_PENDING');
  // The operator resumes it from the console; the waiting plan does not refuse the resume.
  const response = await operatorApi(
    w,
    'POST',
    `/intune-configuration/publications/${w.f.target.id}/apply`,
  );
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(operationOf(w).status, 'completed');
  // Then the plan proceeds and completes.
  const done = await rows.plan.run(w, plan.id);
  assert.equal(done.status, 'completed', done.error);
});

test('a job behind a queued plan that waits for a paused rollout names the rollout as the step', async (t) => {
  const w = world(t);
  const service = w.c.desiredConfiguration;
  const reviewed = await reviewPlan(w);
  // An earlier rollout; the plan waits for it.
  const rolloutId = rows.rollout.create(w);
  w.store.put('rollout', {
    ...w.store.get('rollout', rolloutId, w.tenantId),
    createdAt: iso(start - 2 * hour),
  });
  const plan = service.start(w.tenant, reviewed.id, { revision: reviewed.revision }, 'operator');
  assert.equal(plan.lifecycleWait?.details.rolloutId, rolloutId);
  // An operator pauses the rollout; a direct assignment waits for the plan.
  w.store.put('rollout', { ...w.store.get('rollout', rolloutId, w.tenantId), status: 'paused' });
  t.mock.timers.tick(minute);
  const id = rows.job.create(w);
  const wait = rows.job.wait(await rows.job.run(w, id));
  assert.equal(wait?.details.planId, plan.id);
  // The plan is followed through its own wait: only a person can end the chain.
  assert.equal(storedWaitSystemOwned(w.store, w.tenantId, wait), false);
  later(w, Date.now() + 7 * hour);
  const item = attentionItem(w, 'delivery-wait:' + id);
  assert.equal(item?.severity, 'critical', JSON.stringify(item));
  assert.match(item.detail, /Resume or cancel the paused rollout\./);
  assert.equal(item.action?.href, '#rings?rollout=' + encodeURIComponent(rolloutId));
});

test('a plan whose step was dispatched keeps it on a re-attempt and never yields or resets it', async (t) => {
  const w = world(t);
  const service = w.c.desiredConfiguration;
  const reviewed = await reviewPlan(w);
  const plan = service.start(w.tenant, reviewed.id, { revision: reviewed.revision }, 'operator');
  // The step was dispatched, then left running with an uncertain outcome.
  const dispatchedAt = iso(Date.now());
  w.store.put('desiredPlan', {
    ...w.store.get('desiredPlan', plan.id, w.tenantId),
    status: 'queued',
    steps: plan.steps.map((step) => ({ ...step, status: 'running', attempts: 1, dispatchedAt })),
  });
  // On the re-attempt, a package update starts activating before the write is sent again.
  const request = service.graph.request.bind(service.graph);
  let started = false;
  t.mock.method(service.graph, 'request', async (...args) => {
    const running = w.store
      .get('desiredPlan', plan.id, w.tenantId)
      .steps.some((step) => step.status === 'running' && step.attempts === 2);
    if (running && !started && (args[2] ?? 'GET') === 'GET') {
      started = true;
      blockers.job['package-update'](w);
    }
    return request(...args);
  });
  t.mock.timers.tick(minute);
  await service.tick();
  const after = w.store.get('desiredPlan', plan.id, w.tenantId);
  assert.ok(started);
  // The plan has written: it neither waits in line nor runs the step again from pending.
  assert.equal(after.lifecycleWait, undefined, JSON.stringify(after.lifecycleWait));
  assert.equal(after.steps[0].dispatchedAt, dispatchedAt);
  assert.notEqual(after.steps[0].status, 'pending');
  assert.equal(after.status, 'partial');
});

// A transition that has written: its first ring landed in Intune.
async function writtenTransition(w) {
  const transition = await reviewTransition(w);
  const advanced = await landing(w, () => w.c.transitions.advance(w.tenant, transition.id));
  assert.equal(advanced.rings[0].status, 'assigned', advanced.error);
  return advanced;
}
// The transition completes: an operator approves its second ring, which lands after its delay.
async function completeTransition(w, id) {
  w.c.transitions.control(w.tenant, id, 'approve', 'admin', 1);
  later(w, Date.now() + 25 * hour);
  return landing(w, () => w.c.transitions.advance(w.tenant, id));
}

test('round 11 finding 1: an operator retry of a completed publication behind a written transition never forms a mutual wait', async (t) => {
  const w = world(t);
  const transition = await writtenTransition(w);
  // The operator retries the configuration of the transition's own target publication: it goes
  // ahead past the transition that has written.
  const response = await operatorApi(
    w,
    'POST',
    `/publications/${w.f.target.id}/configuration/retry`,
  );
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(configurationOf(w).configurationStatus, 'completed');
  // The transition then completes instead of waiting for a configuration it refuses.
  const done = await completeTransition(w, transition.id);
  assert.equal(done.status, 'completed', done.error);
  assert.equal(done.lifecycleWait, undefined);
});

test('round 11 finding 1: other publication configuration waits for a written transition, which never waits for it', async (t) => {
  const w = world(t);
  const transition = await writtenTransition(w);
  // Another publication of the destination app, not the transition's own.
  const other = w.store.put('publication', {
    ...configurationOf(w),
    id: 'decision-table-other-publication',
    createdAt: iso(Date.now()),
  });
  const response = await operatorApi(w, 'POST', `/publications/${other.id}/configuration/retry`);
  assert.equal(response.status, 409, JSON.stringify(response.data));
  assert.equal(response.data.code, 'VERSION_TRANSITION_PENDING');
  // Refused before it started: the completed publication is unchanged, so nothing waits for it.
  assert.deepEqual(w.store.get('publication', other.id, w.tenantId), other);
  // Even a pending configuration of that publication never holds back the written transition.
  w.store.put('publication', { ...other, configurationStatus: 'pending' });
  const done = await completeTransition(w, transition.id);
  assert.equal(done.status, 'completed', done.error);
  // The configuration then goes ahead (the operator signs in again after a day).
  w.api = undefined;
  const retried = await operatorApi(w, 'POST', `/publications/${other.id}/configuration/retry`);
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
});

// An automatic inheritance assignment of the transition's destination whose write was sent and
// now awaits its read-back: re-queued after the transition wrote, earlier in line than it.
async function settlingAssignment(w, transition, { landed = true } = {}) {
  const policyId = randomUUID();
  // The confirmation read checks the customer's credentials; the fake Intune has none to check.
  w.c.worker.assignmentInheritance.graph.credentials ??= () => {};
  // Inheritance names its publications by UUID: copies of the transition's source and destination,
  // for the same Intune apps.
  const source = w.store.put('publication', { ...w.f.source, id: randomUUID() });
  const destination = w.store.put('publication', { ...configurationOf(w), id: randomUUID() });
  w.store.put('subscription', {
    id: `${w.tenantId}:${w.recipeId}`,
    tenantId: w.tenantId,
    recipeId: w.recipeId,
    enabled: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    inheritancePolicyId: policyId,
    inheritFromPublicationId: source.id,
  });
  // The write landed: the destination holds exactly what the plan sent. Otherwise the plan sent
  // other targets than Intune shows.
  const live = await w.c.worker.graph.list(
    w.tenant,
    `https://graph.microsoft.com/beta/deviceAppManagement/mobileApps/${w.appId}/assignments`,
  );
  const assignments = inheritedAssignments(
    landed
      ? live
      : live.map((row) => ({
          ...row,
          target: { ...row.target, groupId: transitionIds.broad },
        })),
  );
  const writtenAt = iso(Date.now() - minute);
  return w.store.put('job', {
    id: randomUUID(),
    tenantId: w.tenantId,
    kind: 'assign',
    status: 'queued',
    origin: 'automatic',
    createdAt: iso(Date.parse(transition.createdAt) - hour),
    payload: {
      recipeId: w.recipeId,
      publicationId: destination.id,
      automatic: true,
      directoryId: w.tenant.directoryId,
      inheritance: {
        sourcePublicationId: source.id,
        policyId,
        directoryId: w.tenant.directoryId,
        updatesOnly: false,
        behavior: 'preserve',
      },
      inheritancePlan: {
        assignments,
        digest: revisionHash(assignments),
        sourceAppId: transitionIds.source,
        sourceRows: [],
        capturedAt: writtenAt,
        writeAttempted: true,
        writeAttemptedAt: writtenAt,
        verificationDeadline: iso(Date.now() + 90 * minute),
      },
    },
    verification: { state: 'waiting', attempts: 1, deadline: iso(Date.now() + 90 * minute) },
  });
}

test('round 12 item 4: an assignment job settling its earlier write and a transition that has written never wait for each other', async (t) => {
  const w = world(t);
  const transition = await writtenTransition(w);
  w.c.transitions.control(w.tenant, transition.id, 'approve', 'admin', 1);
  later(w, Date.parse(transition.startedAt) + 25 * hour);
  const job = await settlingAssignment(w, transition);
  // The transition waits for the earlier job's write to settle.
  const waiting = await landing(w, () => w.c.transitions.advance(w.tenant, transition.id));
  assert.equal(waiting.lifecycleWait?.details.blockingJobId, job.id, JSON.stringify(waiting));
  // The job's read-back confirms its write and settles it; the transition does not refuse that.
  await w.c.worker.run(w.store.get('job', job.id, w.tenantId));
  const settled = w.store.get('job', job.id, w.tenantId);
  assert.equal(settled.status, 'succeeded', `${settled.code}: ${settled.error}`);
  assert.equal(settled.verification.state, 'confirmed');
  // No new assignment write was sent for it.
  assert.deepEqual(w.dispatched, []);
  // The transition re-checks after its back-off and completes.
  const done = await rows.writtenTransition.run(w, transition.id);
  assert.equal(done.status, 'completed', done.error);
});

test('round 12 item 4: a write that did not land is settled, and the transition then proceeds', async (t) => {
  const w = world(t);
  const transition = await writtenTransition(w);
  w.c.transitions.control(w.tenant, transition.id, 'approve', 'admin', 1);
  later(w, Date.parse(transition.startedAt) + 25 * hour);
  const job = await settlingAssignment(w, transition, { landed: false });
  // Before its deadline the read-back finds no confirmation: the job keeps checking, it does not
  // wait for the transition.
  await w.c.worker.run(w.store.get('job', job.id, w.tenantId));
  let current = w.store.get('job', job.id, w.tenantId);
  assert.equal(current.status, 'queued', current.error);
  assert.equal(current.verification.state, 'waiting');
  assert.notEqual(current.code, 'VERSION_TRANSITION_PENDING');
  // At the deadline Intune shows other assignments than the plan: the write is settled without a
  // new write, and the transition stops waiting.
  later(w, Date.parse(current.verification.deadline) + minute);
  await w.c.worker.run(w.store.get('job', job.id, w.tenantId));
  current = w.store.get('job', job.id, w.tenantId);
  assert.equal(current.status, 'failed', JSON.stringify(current.verification));
  assert.equal(current.verification.settled, true);
  assert.deepEqual(w.dispatched, []);
  // The transition re-checks after its back-off and completes.
  const done = await rows.writtenTransition.run(w, transition.id);
  assert.equal(done.status, 'completed', done.error);
});

test('round 12 item 5: a refused retry of a publication handed to an operator leaves it exactly as it was', async (t) => {
  const w = world(t);
  await writtenTransition(w);
  // Another publication of the destination app, failed and handed to an operator.
  const other = w.store.put('publication', {
    ...configurationOf(w),
    id: 'decision-table-operator-publication',
    createdAt: iso(Date.now()),
    configurationStatus: 'failed',
    configurationError: 'Review this publication before retrying configuration.',
    configurationRetry: { attempts: 3, state: 'operator' },
  });
  const response = await operatorApi(w, 'POST', `/publications/${other.id}/configuration/retry`);
  assert.equal(response.status, 409, JSON.stringify(response.data));
  assert.equal(response.data.code, 'VERSION_TRANSITION_PENDING');
  assert.deepEqual(w.store.get('publication', other.id, w.tenantId), other);
  // The retry loop never picks up a record only the operator can retry.
  later(w, Date.now() + day);
  await w.c.worker.retryPublicationConfiguration();
  assert.deepEqual(w.store.get('publication', other.id, w.tenantId), other);
});

test('round 11 finding 1: the publication configuration retry loop finishes the own publication of a written transition', async (t) => {
  const w = world(t);
  const transition = await writtenTransition(w);
  // A configuration started before the transition wrote is still pending.
  configurable(w, {
    configurationStatus: 'pending',
    configurationRetry: { attempts: 0, notBefore: iso(Date.now()) },
  });
  const waiting = await rows.transition.run(w, transition.id);
  assert.equal(waiting.lifecycleWait?.details.publicationId, w.f.target.id);
  await w.c.worker.retryPublicationConfiguration();
  assert.equal(
    configurationOf(w).configurationStatus,
    'completed',
    configurationOf(w).configurationError,
  );
  const done = await completeTransition(w, transition.id);
  assert.equal(done.status, 'completed', done.error);
});

test('round 11: a job restarted behind a transition that has written waits for it, and both finish', async (t) => {
  const cell = { row: 'writtenTransition', blocker: 'job', state: 'platform' };
  const { w, r, id } = await setUp(t, cell);
  assert.ok(r.wait(await r.run(w, id)), 'the transition waits for the running job');
  // The service restarted: recovery requeues the automatic assignment, which now meets the
  // transition that has written and waits for it.
  const { id: jobId } = w.store
    .all('job', w.tenantId)
    .find((row) => row.status === 'running' && row.origin === 'automatic');
  w.c.worker.recover();
  const requeued = w.store.get('job', jobId, w.tenantId);
  if (requeued.notBefore) later(w, Date.parse(requeued.notBefore));
  await landing(w, () => w.c.worker.run(requeued));
  const waiting = w.store.get('job', jobId, w.tenantId);
  assert.equal(waiting.code, 'VERSION_TRANSITION_PENDING', JSON.stringify(waiting));
  assert.equal(lifecycleBlockerIdentity(waiting.details), id);
  // The transition does not wait for a job that waits for it: it completes, then the job runs to
  // its assignment write, where the fake Intune reports the transition's own assignment.
  const done = await r.run(w, id);
  assert.equal(done.status, 'completed', done.error);
  const job = w.store.get('job', jobId, w.tenantId);
  if (job.notBefore) later(w, Date.parse(job.notBefore));
  await landing(w, () => w.c.worker.run(job));
  const finished = w.store.get('job', jobId, w.tenantId);
  assert.ok(['succeeded', 'failed'].includes(finished.status), JSON.stringify(finished));
  assert.equal(rows.job.wait(finished), undefined);
  assert.ok(w.dispatched.includes(w.appId), 'the job reached its assignment write');
});

test('round 11 finding 4: starting or resuming a transition behind a retention plan waits with the standard clock', async (t) => {
  const w = world(t);
  const reviewed = await w.c.transitions.preview(w.tenant, w.f.input);
  const clear = retentionBlocker(w, {}, { kind: 'cleanup', automatic: false });
  const started = w.c.transitions.control(w.tenant, reviewed.id, 'start', 'admin');
  assert.equal(started.status, 'active');
  assert.equal(started.code, 'RETENTION_PLAN_PROTECTED');
  assert.equal(started.lifecycleWait?.code, 'RETENTION_PLAN_PROTECTED');
  assert.equal(started.lifecycleWait.startedAt, Date.now());
  assert.equal(Date.parse(started.writeNotBefore), Date.now() + minute);
  w.c.transitions.control(w.tenant, reviewed.id, 'pause', 'admin');
  t.mock.timers.tick(minute);
  const resumed = w.c.transitions.control(w.tenant, reviewed.id, 'resume', 'admin');
  assert.equal(resumed.status, 'active');
  assert.equal(resumed.lifecycleWait?.code, 'RETENTION_PLAN_PROTECTED');
  // Once the retention plan is gone, the transition proceeds without a second decision.
  clear();
  const advanced = await rows.transition.run(w, reviewed.id);
  assert.equal(advanced.lifecycleWait, undefined, JSON.stringify(advanced.lifecycleWait));
  assert.equal(advanced.rings[0].status, 'assigned', advanced.error);
});

test('round 11 item 2: every guard counts a rollout as written by the same rule', async (t) => {
  // A ring that stopped partway, or whose first write or start was recorded, has written; a ring
  // that is only pending has not.
  const variants = {
    partial: { status: 'partial' },
    'first write recorded': { status: 'pending', assignmentFirstWrittenAt: iso(start) },
    'write started': { status: 'pending', assignmentStartedAt: iso(start) },
    'pending only': { status: 'pending' },
  };
  const rolloutWith = (w, ring, { createdAt, waitsFor } = {}) =>
    w.store.put('rollout', {
      tenantId: w.tenantId,
      directoryId: w.tenant.directoryId,
      recipeId: w.recipeId,
      publicationId: w.f.target.id,
      appId: w.appId,
      status: 'active',
      createdAt: iso(createdAt),
      rings: [{ ...assignment, name: 'Pilot', delayHours: 0, ...ring }],
      // The rollout waits for the requester: only one that has not written yields to it.
      ...(waitsFor
        ? {
            lifecycleWait: {
              key: 'round-11-item-2',
              startedAt: Date.now(),
              code: 'DELIVERY_DEFERRED',
              details: waitsFor,
            },
          }
        : {}),
    });
  for (const [name, ring] of Object.entries(variants)) {
    const written = name !== 'pending only';
    await t.test(name, async (tt) => {
      assert.equal(rolloutHasWritten({ rings: [ring] }), written);
      // A package update: a later rollout that has written goes first.
      await tt.test('package update', (ttt) => {
        const w = world(ttt);
        const requester = { id: 'round-11-update', createdAt: iso(Date.now() - hour) };
        rolloutWith(w, ring, { createdAt: Date.now() });
        const pub = w.store.get('publication', w.f.target.id, w.tenantId);
        let code;
        try {
          w.c.worker.packageRevisions.guard(w.tenant, pub, undefined, { requester });
        } catch (error) {
          code = error.code;
        }
        assert.equal(code === 'PACKAGE_REVISION_ROLLOUT_PENDING', written, String(code));
      });
      // A desired configuration plan: an earlier rollout waiting for it holds it if it has written.
      await tt.test('desired configuration plan', async (ttt) => {
        const w = world(ttt);
        const plan = await reviewPlan(w);
        rolloutWith(w, ring, { createdAt: Date.now() - hour, waitsFor: { planId: plan.id } });
        let wait;
        try {
          w.c.desiredConfiguration.available(w.tenant, w.appId, plan.id, plan);
        } catch (error) {
          wait = error;
        }
        assert.equal(!!wait?.details?.rolloutId, written, String(wait?.message));
      });
      // A version transition: the same.
      await tt.test('version transition', async (ttt) => {
        const w = world(ttt);
        const transition = await reviewTransition(w);
        rolloutWith(w, ring, {
          createdAt: Date.now() - hour,
          waitsFor: { transitionId: transition.id },
        });
        const advanced = await w.c.transitions.advance(w.tenant, transition.id);
        assert.equal(
          !!advanced.lifecycleWait?.details?.rolloutId,
          written,
          JSON.stringify(advanced.lifecycleWait),
        );
      });
    });
  }
});

// A plan whose first step is local (adopt the live value) and whose second writes to Intune.
async function reviewLocalFirstPlan(w) {
  w.graph.apps.get(transitionIds.target).allowAvailableUninstall = true;
  const service = w.c.desiredConfiguration;
  const snapshot = await service.inspect(w.tenant, w.appId, 'operator');
  const plan = await service.preview(
    w.tenant,
    w.appId,
    {
      snapshotId: snapshot.id,
      expectedDesiredRevision: snapshot.desired.revision,
      choices: [
        { key: 'app.allowAvailableUninstall', action: 'adopt-live' },
        { key: 'app.restartBehavior', action: 'restore-desired' },
      ],
      reason: 'Decision table fixture',
    },
    'operator',
  );
  assert.deepEqual(
    plan.steps.map((step) => step.action),
    ['adopt-live', 'restore-desired'],
  );
  return plan;
}

test('round 12 item 3: a completed local step is not a write; the plan waits behind the lock as unwritten', async (t) => {
  const w = world(t);
  const service = w.c.desiredConfiguration;
  const reviewed = await reviewLocalFirstPlan(w);
  // Once the local step is done, another writer (a running job) takes the application lock before
  // the plan reaches its remote step.
  const locks = w.c.worker.deployment.locks,
    key = `${w.tenantId}:${w.appId}`;
  let taken = false;
  const collect = service.collect.bind(service);
  t.mock.method(service, 'collect', (...args) => {
    const plan = w.store.get('desiredPlan', reviewed.id, w.tenantId);
    if (!taken && plan.steps[0].status === 'completed') {
      taken = true;
      locks.add(key, { type: 'job', id: 'round-12-writer', kind: 'publish' });
    }
    return collect(...args);
  });
  service.start(w.tenant, reviewed.id, { revision: reviewed.revision }, 'operator');
  await service.tick();
  let plan = w.store.get('desiredPlan', reviewed.id, w.tenantId);
  assert.ok(locks.has(key), 'the writer holds the lock');
  assert.deepEqual(
    plan.steps.map((step) => step.status),
    ['completed', 'pending'],
  );
  assert.equal(plan.status, 'queued');
  assert.equal(plan.lifecycleWait?.code, 'DELIVERY_DEFERRED');
  locks.delete(key);
  // A plan that has not written waits for a retention plan; one that has written would stop for
  // review instead.
  const clearRetention = retentionBlocker(w, {}, { kind: 'cleanup', automatic: true });
  later(w, Date.parse(plan.waitNotBefore));
  await service.tick();
  plan = w.store.get('desiredPlan', reviewed.id, w.tenantId);
  assert.equal(plan.status, 'queued', plan.error);
  assert.equal(plan.lifecycleWait?.code, 'RETENTION_PLAN_PROTECTED');
  // Once the retention plan is gone, the plan writes its remote step and completes.
  clearRetention();
  later(w, Date.parse(plan.waitNotBefore));
  await service.tick();
  plan = w.store.get('desiredPlan', reviewed.id, w.tenantId);
  assert.equal(plan.status, 'completed', plan.error);
  assert.ok(plan.steps[1].dispatchedAt);
});

test('round 12 item 3: a remote step completed before this release counts as written, a local one never does', async (t) => {
  for (const [name, index, written] of [
    ['completed remote step without a dispatch marker', 1, true],
    ['completed local step without a dispatch marker', 0, false],
  ])
    await t.test(name, async (tt) => {
      const w = world(tt);
      const service = w.c.desiredConfiguration;
      const reviewed = await reviewLocalFirstPlan(w);
      service.start(w.tenant, reviewed.id, { revision: reviewed.revision }, 'operator');
      const started = w.store.get('desiredPlan', reviewed.id, w.tenantId);
      // The record from before this release: one step completed, no dispatch marker at all.
      w.store.put('desiredPlan', {
        ...started,
        steps: started.steps.map((step, at) =>
          at === index ? { ...step, status: 'completed', completedAt: iso(Date.now()) } : step,
        ),
      });
      retentionBlocker(w, {}, { kind: 'cleanup', automatic: true });
      await service.tick();
      const plan = w.store.get('desiredPlan', reviewed.id, w.tenantId);
      if (written) {
        assert.equal(plan.status, 'partial');
        assert.match(plan.error, /Finish or cancel the active deployment lifecycle operation/);
      } else {
        assert.equal(plan.status, 'queued', plan.error);
        assert.equal(plan.lifecycleWait?.code, 'RETENTION_PLAN_PROTECTED');
      }
    });
});

test('the decision table covers every reachable cell and names the rest', () => {
  const kinds = [
    'job',
    'rollout',
    'transition',
    'plan',
    'guided',
    'operation',
    'retention',
    'publication',
    'lock',
    'campaignTarget',
  ];
  const rowsCovered = [
    'job',
    'rollout',
    'transition',
    'writtenTransition',
    'plan',
    'guided',
    'campaignTarget',
  ];
  for (const row of rowsCovered)
    for (const kind of kinds) {
      const named = unreachable.some(([r, k]) => r === row && k === kind);
      assert.ok(
        cells.some((c) => c.row === row && c.blocker === kind) || named,
        `${row} behind ${kind}`,
      );
      // Every column is also met after its blocker has written (the lock holds no record).
      if (!named && kind !== 'lock')
        assert.ok(
          cells.some((c) => c.row === row && c.blocker === kind && c.state === writtenState[kind]),
          `${row} behind ${kind} that has written`,
        );
    }
  // The upload row meets the blockers that hold automatic delivery, written ones included.
  for (const kind of Object.keys(table.upload))
    assert.ok(cells.some((c) => c.row === 'upload' && c.blocker === kind && c.state === 'written'));
});
