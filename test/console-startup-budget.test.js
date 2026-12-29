import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createPerfApplication,
  createPerfStore,
  performanceMeter,
  pinPerformanceClock,
  PERF_TENANT_ID,
  performanceStartupPaths,
  performancePng,
} from './perf-fixture.js';
import { validBrandingPng } from '../server/psadt-branding.js';
import { createProductionConsole } from './console-production-fixture.js';

// Measured on both fixture sizes: [tenant GET parses, all tenant parses,
// legitimate record passes]. Structural counts are the primary regression gates.
const budgets = {
  '/session': [0, 0, {}],
  '/tenants': [0, 2, { tenant: 1 }],
  '/setup': [1, 1, { tenant: 1, platformSetup: 1, user: 3 }],
  '/setup/optional': [0, 0, { platformSetup: 1 }],
  [`/tenants/${PERF_TENANT_ID}/state`]: [
    11,
    11,
    {
      tenant: 11,
      jobOverview: 1,
      buildOverview: 1,
      recipe: 12,
      release: 1,
      subscription: 5,
      publication: 5,
      contentAssessment: 1,
      deploymentReportSchedule: 3,
      deploymentTelemetry: 2,
      deploymentTelemetryHistory: 1,
      deploymentReportRun: 1,
      permissionCheck: 3,
    },
  ],
  '/msp': [
    0,
    2,
    { tenant: 1, jobOverview: 1, buildOverview: 1, recipe: 4, publication: 1, subscription: 1 },
  ],
  [`/tenants/${PERF_TENANT_ID}/readiness`]: [2, 2, { tenant: 2, build: 1, recipe: 1, release: 1 }],
  '/curated': [0, 0, { curated: 1 }],
  '/library': [0, 0, {}],
  '/app-sets': [0, 0, {}],
  '/users': [0, 0, { user: 3 }],
  '/auth/settings': [0, 0, {}],
  [`/tenants/${PERF_TENANT_ID}/attention`]: [
    14,
    14,
    {
      tenant: 14,
      jobOverview: 1,
      buildOverview: 1,
      recipe: 18,
      release: 3,
      subscription: 6,
      publication: 7,
      contentAssessment: 1,
      deploymentReportSchedule: 4,
      deploymentTelemetry: 2,
      deploymentTelemetryHistory: 1,
      deploymentReportRun: 1,
      permissionCheck: 3,
    },
  ],
};

test('production-shaped endpoints reuse warm image assets and MSP projects recipe names', async (t) => {
  const fixture = await createProductionConsole(t);
  const scope = `/tenants/${fixture.tenant.id}`;
  const paths = [
    '/session',
    '/tenants',
    '/setup',
    `${scope}/console-revision`,
    `${scope}/state`,
    `${scope}/attention`,
    '/msp',
    `${scope}/readiness`,
  ];
  fixture.store.images.clear();
  const prepare = fixture.store.images.prepare;
  let misses = 0;
  t.mock.method(fixture.store.images, 'prepare', (sql) => {
    if (sql.startsWith('SELECT encoded FROM image_assets')) misses++;
    return prepare(sql);
  });
  for (const path of paths) assert.equal((await fixture.request(path)).status, 200);
  assert.ok(misses > 25, 'the cold pass exercises distinct branding and icon assets');
  for (const path of paths) {
    misses = 0;
    const response = await fixture.request(path);
    assert.equal(response.status, 200, path);
    assert.equal(misses, 0, `${path} image-asset reads on warm cache`);
    if (path === '/msp') {
      assert.equal(response.body.customers.find(({ id }) => id === fixture.tenant.id).apps, 25);
      const job = response.body.jobs.find(({ tenantId }) => tenantId === fixture.tenant.id);
      assert.equal(job.application, fixture.recipes.find(({ id }) => id === job.recipeId).name);
      assert.equal(fixture.requestCounters(path).methods['get:recipe'] || 0, 0);
      assert.equal(fixture.requestCounters(path).methods['all:recipe'] || 0, 0);
    }
    if (path.endsWith('/state')) {
      assert.equal(response.body.validationPolicyEnabled, true);
      assert.equal(fixture.requestCounters(path).methods['get:validationPolicy'], 1);
    }
  }
  assert.deepEqual(fixture.denied, []);
});

test('API times the complete handler and logs slow requests with only a route pattern', async (t) => {
  const fixture = await createPerfApplication(t, {
    appCount: 1,
    recipeCount: 1,
    buildsPerRecipe: 1,
  });
  const scope = `/tenants/${fixture.tenant.id}`;
  const log = t.mock.method(console, 'warn', () => {});
  const clock = t.mock.method(process.hrtime, 'bigint', () => 10_000_000n);
  const fast = await fixture.request('/session', { 'If-None-Match': '"old-api-response"' });
  assert.equal(fast.status, 200);
  assert.equal(fast.headers.etag, undefined);
  assert.equal(fast.headers['server-timing'], 'total;dur=0.00');
  assert.equal(log.mock.callCount(), 0);

  const all = fixture.store.all.bind(fixture.store);
  t.mock.method(fixture.store, 'all', (...args) => {
    clock.mock.mockImplementation(() => 1_260_000_000n);
    return all(...args);
  });
  const slow = await fixture.request(`${scope}/state?fixture=private-value`);
  assert.equal(slow.headers['server-timing'], 'total;dur=1250.00');
  const [[message, record]] = log.mock.calls.map(({ arguments: args }) => args);
  assert.equal(log.mock.callCount(), 1);
  assert.equal(message, 'Slow API request');
  assert.deepEqual(record, {
    method: 'GET',
    route: '/state',
    status: 200,
    durationMs: 1250,
    eventLoopDelayMs: record.eventLoopDelayMs,
  });
  assert.ok(Number.isFinite(record.eventLoopDelayMs));
});

function fixtureBytes(store) {
  return Object.fromEntries([
    ...store.db
      .prepare('SELECT kind, sum(length(cast(body AS blob))) AS bytes FROM records GROUP BY kind')
      .all()
      .map(({ kind, bytes }) => [kind, bytes]),
    ...store.db
      .prepare(
        'SELECT kind, sum(length(cast(body AS blob))) AS bytes FROM record_overviews GROUP BY kind',
      )
      .all()
      .map(({ kind, bytes }) => [kind + 'Overview', bytes]),
  ]);
}

function byteBudget(bytes, reads) {
  // Two times the stored bytes of legitimate reads leaves 100% room for JSON
  // projections/metadata and unrelated shape growth. Recipe passes cover the
  // existing per-publication comparisons (12/18 bound both fixture ratios).
  // Auth reads one session and two users. These weights never grow with tenant
  // GETs; exact structural gates still reject per-app tenant/profile regressions.
  return (
    2 *
    Object.entries({ session: 1, user: 2, ...reads }).reduce(
      (sum, [kind, passes]) => sum + (bytes[kind] || 0) * passes,
      0,
    )
  );
}

test('the meter counts inserted and rewritten full rows at read time by kind and id', (t) => {
  const restore = pinPerformanceClock();
  const f = createPerfStore({ appCount: 1, recipeCount: 1, buildsPerRecipe: 1 });
  const meter = performanceMeter(f.store);
  t.after(() => {
    meter.restore();
    f.close();
    restore();
  });
  for (const [kind, original] of [
    ['tenant', f.tenant],
    ['job', f.store.get('job', 'job-0-0')],
    ['build', f.builds[0]],
  ]) {
    for (const id of [`inserted-${kind}`, original.id]) {
      const saved = f.store.put(kind, {
        ...original,
        id,
        unrelated: 'written after meter creation',
      });
      const body = f.store.db
        .prepare('SELECT body FROM records WHERE kind=? AND id=?')
        .get(kind, id).body;
      const result = meter.run(() => {
        assert.deepEqual(f.store.get(kind, id), saved);
        // Direct SQL readers hydrate through the codec and still count the stored
        // row parse independently of Store method scopes.
        assert.deepEqual(f.store.decode(kind, { body, tenant: saved.tenantId || '' }), saved);
        // Same id in a projection is not a full stored record.
        JSON.parse(JSON.stringify({ id }));
      });
      assert.equal(result.counters[`${kind}Parses`], 2, `${kind}: ${id}`);
      assert.equal(result.counters.tenantGetParses, kind === 'tenant' ? 1 : 0);
      assert.equal(
        result.counters.jsonBytes,
        2 * Buffer.byteLength(body) + Buffer.byteLength(JSON.stringify({ id })),
      );
    }
  }
});

test('administrator startup keeps tenant parsing and PNG work independent of application counts', async (t) => {
  const pages = [];
  for (const options of [
    { appCount: 20, recipeCount: 4, buildsPerRecipe: 2 },
    { appCount: 28, recipeCount: 6, buildsPerRecipe: 3 },
  ]) {
    const fixture = await createPerfApplication(t, options);
    try {
      const control = fixture.meter.run(() => {
        fixture.store.get('tenant', fixture.tenant.id);
        fixture.store.get('job', 'job-0-0');
        fixture.store.get('build', fixture.builds[0].id);
        assert.equal(validBrandingPng(performancePng(2048, options.appCount)), true);
      }).counters;
      for (const name of [
        'tenantGetParses',
        'tenantParses',
        'jobParses',
        'buildParses',
        'inflateSyncCalls',
      ])
        assert.ok(control[name] > 0, `control: ${name} must count forced cold work`);
      // Setup validates the images. Evict those entries with distinct real PNGs
      // so this also budgets the first cold page, without a production test hook.
      for (let i = 0; i < 16; i++)
        assert.equal(validBrandingPng(performancePng(2048, 100 + i)), true);
      const bytes = fixtureBytes(fixture.store);
      // Exercise both dispatch orders without assigning shared memo work to a route.
      const concurrentPaths = performanceStartupPaths.slice(4);
      if (options.appCount === 28) concurrentPaths.reverse();
      for (const batch of ['cold', 'warm']) {
        const page = await fixture.startup({ concurrentPaths });
        if (batch === 'cold') pages.push(page);
        assert.equal(Object.keys(page).length, performanceStartupPaths.length);
        const inflations = Object.values(page).reduce(
          (sum, route) => sum + route.counters.inflateSyncCalls,
          0,
        );
        assert.equal(
          inflations,
          batch === 'cold' ? 3 : 0,
          `${batch}: batch PNG validations (three distinct cold images, none warm)`,
        );
        for (const path of performanceStartupPaths) {
          const counters = page[path].counters;
          const [tenantGets, tenantParses, reads] = budgets[path];
          const parsedByteBudget = byteBudget(bytes, reads);
          const fullRows = options.recipeCount * options.buildsPerRecipe;
          const builds = /\/readiness$/.test(path);
          t.diagnostic(
            `${options.appCount} apps ${batch} ${path}: ${JSON.stringify({ tenant: counters.tenantGetParses, png: counters.inflateSyncCalls, jobs: counters.jobParses, builds: counters.buildParses, bytes: counters.jsonBytes })}`,
          );
          assert.equal(counters.tenantGetParses, tenantGets, `${path}: tenant GET parsing budget`);
          assert.equal(counters.tenantParses, tenantParses, `${path}: full tenant parsing budget`);
          assert.ok(
            counters.inflateSyncCalls <= (batch === 'cold' ? 3 : 0),
            `${batch} ${path}: PNG validations cannot exceed the distinct cold images`,
          );
          assert.equal(counters.jobParses, 0, `${path}: full job parsing budget`);
          assert.equal(
            counters.buildParses,
            builds ? fullRows : 0,
            `${path}: full build parsing budget`,
          );
          assert.ok(
            counters.jsonBytes <= parsedByteBudget,
            `${path}: parsed JSON bytes ${counters.jsonBytes} exceed fixture-derived budget ${parsedByteBudget}`,
          );
        }
        assert.ok(page[`/tenants/${PERF_TENANT_ID}/state`].body.contentRefresh.rows.length >= 20);
        // Successful permission evidence lets attention reach the connected-tenant
        // watchdog; this compact build read distinguishes it from an early return.
        assert.ok(
          page[`/tenants/${PERF_TENANT_ID}/attention`].counters.methods['overviews:build'] >= 1,
        );
      }
    } finally {
      await fixture.close();
    }
  }
  for (const path of performanceStartupPaths)
    assert.equal(
      pages[1][path].counters.tenantGetParses,
      pages[0][path].counters.tenantGetParses,
      `${path}: tenant parsing grows with fixture size`,
    );
});
