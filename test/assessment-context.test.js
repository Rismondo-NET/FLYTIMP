import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERF_NOW,
  createPerfApplication,
  createPerfStore,
  pinPerformanceClock,
  performanceMeter,
  performanceFrame,
} from './perf-fixture.js';
import { runningAppSettings, runningAppBuildPayload } from '../server/running-app-settings.js';
import { runningAppCodeDefaults } from '../server/running-app-defaults.js';
import { buildKey, buildKeyInputs, hash } from '../server/reuse.js';
import { effectiveSettings } from '../server/profiles.js';
import { effectiveRunningApp } from '../server/running-app-defaults.js';
import { fileURLToPath } from 'node:url';
import { settingsSchema } from '../server/domain.js';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';

// Instrument the real pure computations, without substituting their results.
function profileWork(fn) {
  const parse = settingsSchema.parse,
    createHash = crypto.createHash;
  let profiles = 0,
    statusHashes = 0;
  settingsSchema.parse = function (...args) {
    if (performanceFrame(new Error().stack, 'effectiveSettings', 'server/profiles.js')) profiles++;
    return parse.apply(this, args);
  };
  crypto.createHash = function (...args) {
    // Exclude the other named hash computations under status, wherever wrappers
    // place their frames. Only the customer-profile comparison remains.
    const stack = new Error().stack;
    if (
      performanceFrame(stack, 'hash', 'server/reuse.js') &&
      performanceFrame(stack, 'Readiness.status', 'server/readiness.js') &&
      !performanceFrame(stack, 'buildIdentity', 'server/readiness.js') &&
      !performanceFrame(stack, 'recipeRevision', 'server/readiness.js') &&
      !performanceFrame(stack, 'buildKey', 'server/reuse.js')
    )
      statusHashes++;
    return createHash.apply(this, args);
  };
  syncBuiltinESMExports();
  try {
    return { value: fn(), profiles: () => profiles, statusHashes: () => statusHashes };
  } finally {
    settingsSchema.parse = parse;
    crypto.createHash = createHash;
    syncBuiltinESMExports();
  }
}

function assertWorkControls(f, build = f.builds[0]) {
  // No profile forces real settings parsing and the status profile comparison.
  const control = profileWork(() =>
    f.meter.run(() => {
      assert.ok(f.readiness.status(build).identity);
      f.store.get('build', build.id, build.tenantId);
    }),
  );
  assert.ok(control.profiles() > 0, 'control: effectiveSettings parsing must be counted');
  assert.ok(control.statusHashes() > 0, 'control: unprofiled status hash must be counted');
  const counters = control.value.counters;
  assert.ok(counters.tenantGetParses > 0, 'control: live tenant GET must be counted');
  assert.ok(counters.tenantParses > 0, 'control: full tenant parsing must be counted');
  assert.ok(counters.buildParses > 0, 'control: full build parsing must be counted');
}

test('running settings read the live directory and policy even when the tenant argument is stale', (t) => {
  const restore = pinPerformanceClock();
  const f = createPerfStore({ appCount: 1, recipeCount: 1, buildsPerRecipe: 1 });
  t.after(() => {
    f.close();
    restore();
  });
  const meter = performanceMeter(f.store);
  t.after(() => meter.restore());
  for (const directoryId of [undefined, null, '', f.tenant.directoryId, 'changed']) {
    const tenant = f.store.put('tenant', { ...f.tenant, directoryId });
    f.store.put('runningAppPolicy', {
      id: tenant.id,
      tenantId: tenant.id,
      directoryId: directoryId || '',
      revision: 1,
      setting: { ...runningAppCodeDefaults, mode: 'wait' },
    });
    const live = runningAppSettings(f.store, tenant);
    const supplied = meter.run(() => runningAppSettings(f.store, f.tenant));
    assert.deepEqual(supplied.value, live);
    assert.equal(supplied.counters.methods['get:tenant'], 1);
    assert.equal(supplied.value.setting.mode, 'wait');
    assert.equal(supplied.value.directoryId, directoryId || '');
    const payload = { recipe: f.recipes[0], settings: tenant.settings };
    assert.deepEqual(
      runningAppBuildPayload(f.store, tenant, payload),
      runningAppBuildPayload(f.store, tenant, payload, live.setting),
    );
  }
  f.store.remove('tenant', f.tenant.id);
  assert.equal(runningAppSettings(f.store, f.tenant).setting.mode, 'prompt');
});

test('readiness profiles equal independent live statuses for every build and policy variant', async (t) => {
  const explicit = effectiveRunningApp({}, { ...runningAppCodeDefaults, mode: 'wait' }).recipe
    .runningApp;
  const f = await createPerfApplication(t, {
    appCount: 4,
    recipeCount: 4,
    buildsPerRecipe: 3,
    recipeOverrides: [
      {},
      { runningApp: explicit },
      { runningAppDefault: 'off' },
      { installContext: 'user' },
    ],
  });
  try {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const inputs = buildKeyInputs(root);
    const recipes = f.recipes;
    // Snapshot each variant as built under prompt, then vary only live settings.
    const builds = new Map(
      recipes.map((recipe) => {
        const payload = runningAppBuildPayload(f.store, f.tenant, {
          recipe,
          release: f.store.get('release', `${f.tenant.id}:${recipe.id}`, f.tenant.id),
          settings: effectiveSettings(f.tenant, recipe),
        });
        return [
          recipe.id,
          f.builds
            .filter((b) => b.recipeId === recipe.id)
            .map((b) =>
              f.store.put('build', { ...b, ...payload, buildKey: buildKey(root, payload, inputs) }),
            )
            .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
        ];
      }),
    );
    const assessStatus = f.readiness.status;
    const check = (recipe, tenant, invalidation, migrated = false) => {
      assertWorkControls(f, builds.get(recipe.id)[0]);
      const context = {
        tenant,
        builds,
        evidence: new Map(),
        inputs,
        runningAppSetting: runningAppSettings(f.store, tenant).setting,
      };
      const assessments = new Map();
      f.readiness.status = function (build, assessment) {
        assessments.set(build.id, assessment);
        return assessStatus.call(this, build, assessment);
      };
      let work;
      try {
        work = profileWork(() => f.meter.run(() => f.readiness.recipeStatus(recipe, context)));
      } finally {
        f.readiness.status = assessStatus;
      }
      const supplied = work.value;
      assert.equal(supplied.counters.methods['get:tenant'] || 0, 0);
      assert.equal(work.profiles(), 1, 'parse effective settings once across all builds');
      if (!migrated) assert.equal(work.statusHashes(), 0, 'reuse the current profile hash');
      const current = invalidation.length === 0;
      const expectedBuilds = builds.get(recipe.id);
      assert.equal(assessments.size, 3, 'every retained build exercises the profiled branch');
      for (const build of expectedBuilds) {
        const assessment = assessments.get(build.id);
        assert.equal(assessment.profile.recipe, recipe);
        assert.ok(assessment.currentKey);
        assert.equal(
          assessment.currentKey === build.buildKey,
          current && !migrated,
          'changed live inputs must differ from the stored key',
        );
        // No context at all: this recomputes settings, policy, hash and build key
        // independently, including the ordinary comparison === recipe branch.
        const live = assessStatus.call(f.readiness, build);
        assert.deepEqual(assessStatus.call(f.readiness, build, assessment), live);
        assert.deepEqual(live.invalidation, invalidation);
        // A foreign profile must never be used, even if all other context fields match.
        const foreignRecipe = recipes.find((r) => r.id !== recipe.id);
        const settings = { ...tenant.settings, companyName: 'Foreign profile' };
        const resolved = runningAppBuildPayload(f.store, tenant, {
          recipe: foreignRecipe,
          settings,
        });
        assert.deepEqual(
          assessStatus.call(f.readiness, build, {
            ...assessment,
            profile: {
              recipe: foreignRecipe,
              settings,
              resolved,
              settingsHash: hash(resolved.settings),
            },
          }),
          live,
        );
      }
      // Keep recipeStatus's aggregate/selection logic, but replace EVERY build
      // assessment with status(build), not another route through the profile memo.
      f.readiness.status = function (build) {
        return assessStatus.call(this, build);
      };
      try {
        assert.deepEqual(supplied.value, f.readiness.recipeStatus(recipe, context));
      } finally {
        f.readiness.status = assessStatus;
      }
      assert.equal(supplied.value.buildId, current ? expectedBuilds[0].id : null, 'current build');
      assert.equal(supplied.value.staleBuilds, current ? 0 : 3);
      assert.deepEqual(supplied.value.packageSummary, {
        count: 3,
        state: current ? 'current' : 'outdated',
        buildId: expectedBuilds[0].id,
        version: '1.0.0',
      });
    };
    for (const mode of ['off', 'wait', 'prompt', 'prompt-close']) {
      f.store.put('runningAppPolicy', {
        id: f.tenant.id,
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        revision: 1,
        setting: { ...runningAppCodeDefaults, mode },
        ...(mode === 'prompt-close'
          ? { closeChosenBy: 'fixture', closeChosenAt: new Date(PERF_NOW).toISOString() }
          : {}),
      });
      for (const changed of [false, true]) {
        const tenant = f.store.put('tenant', {
          ...f.tenant,
          settings: { ...f.tenant.settings, ...(changed ? { companyName: 'Changed' } : {}) },
        });
        for (const [index, recipe] of recipes.entries()) {
          const recipeChanged = index === 0 && mode !== 'prompt';
          const profileChanged = changed || (index === 0 && ['off', 'wait'].includes(mode));
          const invalidation = [
            ...(recipeChanged ? ['Recipe revision changed'] : []),
            ...(profileChanged ? ['Customer profile or signing policy changed'] : []),
            ...(recipeChanged || profileChanged
              ? ['Source, runtime or build implementation changed']
              : []),
          ];
          await t.test(`${recipe.id}: ${mode}, settings ${changed ? 'changed' : 'unchanged'}`, () =>
            check(recipe, tenant, invalidation),
          );
        }
      }
    }
    f.store.put('tenant', f.tenant);
    f.store.remove('runningAppPolicy', f.tenant.id);
    const recipe = recipes[0];
    const changedRecipe = f.store.put('recipe', { ...recipe, signerPattern: 'CN=Changed' });
    f.store.put('migration', {
      id: 'signer-evidence-v1',
      changes: [
        {
          kind: 'recipe',
          id: recipe.id,
          tenantId: f.tenant.id,
          from: recipe.signerPattern,
          to: changedRecipe.signerPattern,
        },
      ],
    });
    await t.test('recorded signer migration preserves current exact evidence', () =>
      check(changedRecipe, f.tenant, [], true),
    );
    f.store.remove('tenant', f.tenant.id);
    for (const build of builds.get(recipe.id))
      assert.deepEqual(
        f.readiness.status(build, { tenant: null, recipe: changedRecipe }),
        f.readiness.status(build),
      );
    f.store.remove('recipe', recipe.id);
    for (const build of builds.get(recipe.id))
      assert.deepEqual(
        f.readiness.status(build, { tenant: null, recipe: null }),
        f.readiness.status(build),
      );
  } finally {
    await f.close();
  }
});

test('readiness resolves live running policy when a context holds a stale tenant', async (t) => {
  const f = await createPerfApplication(t, { appCount: 2, recipeCount: 1, buildsPerRecipe: 2 });
  try {
    f.store.put('tenant', { ...f.tenant, directoryId: 'replacement-directory' });
    f.store.put('runningAppPolicy', {
      id: f.tenant.id,
      tenantId: f.tenant.id,
      directoryId: 'replacement-directory',
      revision: 1,
      setting: { ...runningAppCodeDefaults, mode: 'wait' },
    });
    const context = { tenant: f.tenant };
    for (const build of f.builds)
      assert.ok(
        f.readiness.status(build, context).invalidation.includes('Recipe revision changed'),
      );
    const result = f.readiness.recipeStatus(f.recipes[0], context);
    assert.equal(result.staleBuilds, 2);
    assert.equal(result.packageSummary.state, 'outdated');
  } finally {
    await f.close();
  }
});

test('content rows use keyed build existence and share only an equivalent complete assessment with plans', async (t) => {
  const f = await createPerfApplication(t, { appCount: 4, recipeCount: 2, buildsPerRecipe: 1 });
  try {
    assertWorkControls(f);
    const model = f.contentRefresh;
    const behind = f.store
      .all('contentAssessment', f.tenant.id)
      .find((row) => row.recipeId === f.recipes[1].id);
    f.store.put('contentAssessment', { ...behind, state: 'behind', reasons: ['detection'] });
    f.store.put('contentRefreshPlan', {
      id: 'review-plan',
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      recipeId: behind.recipeId,
      version: behind.version,
      expectedBuildKey: behind.expectedBuildKey,
      status: 'review',
    });
    for (const recipeId of [undefined, f.recipes[0].id]) {
      const liveRows = model.rows(f.tenant, recipeId);
      const work = profileWork(() => f.meter.run(() => model.rows(f.tenant, recipeId)));
      const measured = work.value;
      assert.deepEqual(measured.value, liveRows);
      assert.equal(
        measured.counters.buildParses,
        0,
        'existence must not decode full historical builds',
      );
      assert.equal(measured.counters.tenantGetParses, 1);
      assert.equal(
        work.profiles(),
        recipeId ? 1 : 2,
        'each recipe profile is parsed once across publications',
      );
      const context = model.assessmentContext(f.tenant);
      assert.deepEqual(model.rows(f.tenant, recipeId, context), liveRows);
      assert.deepEqual(
        model.deliveryRows(f.tenant, recipeId, context),
        model.deliveryRows(f.tenant, recipeId),
      );
      assert.deepEqual(model.view(f.tenant, recipeId, context), model.view(f.tenant, recipeId));
      for (const wrong of [
        { ...context, tenantId: 'foreign' },
        { ...context, directoryId: 'changed' },
      ]) {
        assert.deepEqual(model.rows(f.tenant, recipeId, wrong), liveRows);
        assert.deepEqual(model.view(f.tenant, recipeId, wrong), model.view(f.tenant, recipeId));
      }
      const view = model.view(f.tenant, recipeId);
      assert.deepEqual(view.rows, model.deliveryRows(f.tenant, recipeId));
      assert.deepEqual(
        view.policy,
        f.contentRefreshPolicy.plans(f.tenant).filter((p) => !recipeId || p.recipeId === recipeId),
      );
    }
    const originalRows = model.rows.bind(model);
    let calls = 0;
    model.rows = (...args) => {
      calls++;
      return originalRows(...args);
    };
    model.view(f.tenant);
    assert.equal(calls, 1, 'full view and policy must share the same synchronous assessment');
    calls = 0;
    model.view(f.tenant, f.recipes[0].id);
    assert.equal(calls, 2, 'filtered rows cannot stand in for all customer policy rows');
    model.rows = originalRows;
    const complete = model.rows(f.tenant);
    const plans = f.contentRefreshPolicy.plans(f.tenant);
    assert.equal(plans.length, 1, 'eligible review plan survives a complete behind assessment');
    const planContext = {
      tenantId: f.tenant.id,
      directoryId: f.tenant.directoryId,
      rows: complete,
    };
    assert.deepEqual(f.contentRefreshPolicy.plans(f.tenant, planContext), plans);
    for (const wrong of [
      { ...planContext, tenantId: 'foreign', rows: [] },
      { ...planContext, directoryId: 'changed', rows: [] },
    ])
      assert.deepEqual(f.contentRefreshPolicy.plans(f.tenant, wrong), plans);
    const pub = f.publications[0];
    f.store.remove('build', pub.buildId);
    assert.ok(
      model
        .rows(f.tenant)
        .filter((r) => r.publishedBuildId === pub.buildId)
        .every((r) => r.unknown.includes('assessment')),
    );
    for (const change of [{ directoryId: null }, { directoryId: 'changed' }, { id: 'foreign' }])
      assert.deepEqual(model.rows({ ...f.tenant, ...change }), []);
  } finally {
    await f.close();
  }
});

// Replacing the live directory lookup with the caller's tenant snapshot must fail:
// the base calculation reads the current directory/policy but profiles the supplied tenant.
test('content rows and views resolve live policy when the supplied tenant directory is stale', async (t) => {
  const f = await createPerfApplication(t, { appCount: 4, recipeCount: 2, buildsPerRecipe: 1 });
  try {
    const stale = f.tenant;
    f.store.put('tenant', { ...stale, directoryId: 'replacement-directory' });
    f.store.put('runningAppPolicy', {
      id: stale.id,
      tenantId: stale.id,
      directoryId: 'replacement-directory',
      revision: 1,
      setting: { ...runningAppCodeDefaults, mode: 'wait' },
    });
    const retained = f.store
      .all('contentAssessment', stale.id)
      .sort((a, b) => a.recipeId.localeCompare(b.recipeId) || a.id.localeCompare(b.id));
    assert.equal(retained.length, 4);
    for (const mode of ['wait', 'prompt']) {
      f.store.put('runningAppPolicy', {
        ...f.store.get('runningAppPolicy', stale.id, stale.id),
        setting: { ...runningAppCodeDefaults, mode },
      });
      // Independent reference to the base per-row validity calculation: do not
      // call rows(), view(), runningAppSettings() or runningAppBuildPayload().
      const expected = retained.map((row) => {
        const live = f.store.get('tenant', stale.id);
        const saved = f.store.get('runningAppPolicy', stale.id, stale.id);
        const setting =
          saved.directoryId === live.directoryId ? saved.setting : runningAppCodeDefaults;
        const recipe = f.store.get('recipe', row.recipeId, stale.id);
        const publication = f.store.get('publication', row.publicationId, stale.id);
        const resolved = effectiveRunningApp(recipe, setting, effectiveSettings(stale, recipe));
        const inputs = hash({ recipe: resolved.recipe, settings: resolved.settings });
        const valid =
          row.epoch === f.contentRefresh.epoch &&
          row.publishedBuildId === publication.buildId &&
          f.store.get('build', row.publishedBuildId, stale.id) &&
          row.inputs === inputs;
        return valid
          ? row
          : {
              ...row,
              state: 'unknown',
              reasons: [],
              unknown: ['assessment'],
              changed: 'Content comparison is waiting for a fresh local assessment.',
            };
      });
      assert.equal(
        expected.filter((row) => row.state === 'unknown').length,
        mode === 'wait' ? 4 : 0,
      );
      await t.test(`${mode}: rows`, () => {
        assert.deepEqual(f.contentRefresh.rows(stale), expected);
      });
      const coverage = f.recipes.map((recipe) => ({
        recipeId: recipe.id,
        publications: 2,
        assessed: mode === 'wait' ? 0 : 2,
        awaitingAssessment: mode === 'wait' ? 2 : 0,
      }));
      await t.test(`${mode}: view`, () =>
        assert.deepEqual(f.contentRefresh.view(stale), {
          rows: expected.map((row) => ({ ...row, delivering: true })),
          coverage,
          policy: [],
          mode: 'approve-first',
          counts: {
            publications: 4,
            assessed: mode === 'wait' ? 0 : 4,
            awaitingAssessment: mode === 'wait' ? 4 : 0,
            behind: 0,
            applications: 0,
            attention: 0,
            unknown: mode === 'wait' ? 4 : 0,
          },
        }),
      );
    }
  } finally {
    await f.close();
  }
});

test('assessment routes preserve operator, viewer, portal and customer scope checks', async (t) => {
  const f = await createPerfApplication(t, { appCount: 2, recipeCount: 1, buildsPerRecipe: 1 });
  try {
    const admin = f.store.get('user', 'admin');
    for (const role of ['operator', 'viewer']) {
      f.store.put('user', { ...admin, role, tenantIds: [f.tenant.id] });
      for (const suffix of ['state', 'readiness', 'attention', 'content-refresh']) {
        assert.equal(
          (await f.request(`/tenants/${f.tenant.id}/${suffix}`)).status,
          200,
          `${role} ${suffix}`,
        );
        assert.equal(
          (await f.request(`/tenants/local/${suffix}`)).status,
          404,
          `${role} foreign ${suffix}`,
        );
      }
    }
    f.store.put('user', { ...admin, role: 'viewer', portalOnly: true, tenantIds: [f.tenant.id] });
    for (const suffix of ['state', 'readiness', 'attention', 'content-refresh'])
      assert.equal(
        (await f.request(`/tenants/${f.tenant.id}/${suffix}`)).status,
        403,
        `portal ${suffix}`,
      );
  } finally {
    await f.close();
  }
});
