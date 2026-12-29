import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';
import { effectiveRunningApp, runningAppCodeDefaults } from '../server/running-app-defaults.js';
import { runningAppSchema } from '../server/running-app.js';
import { recipeSchema } from '../server/domain.js';
import { buildKey } from '../server/reuse.js';
import { evaluateHealth, healthPolicySchema } from '../server/health-gates.js';
import { isWaiting } from '../server/reporting-summary.js';
import { remediationObservation } from '../server/remediation-evidence.js';
import { classifyFailure } from '../server/update-failure-classes.js';

const recipe = () =>
  recipeSchema.parse(JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0]);
const settings = { deployMode: 'Silent' };
const key = (payload) =>
  buildKey(
    '.',
    { ...payload, release: { version: '2', type: 'msi' } },
    { runtime: {}, sources: [] },
  );

test('review 2: explicit prompt and close policies preserve every saved mode and build key', () => {
  for (const behavior of ['prompt', 'close']) {
    const input = {
      ...recipe(),
      runningApp: runningAppSchema.parse({
        enabled: true,
        discoverFromInstallLocation: true,
        install: { behavior, timeoutAction: 'close' },
        update: { behavior, timeoutAction: 'close' },
      }),
    };
    for (const mode of ['off', 'wait', 'prompt', 'prompt-close']) {
      const resolved = effectiveRunningApp(input, { mode }, settings);
      assert.equal(resolved.settings.deployMode, 'Silent', 'explicit Silent remains Silent');
      assert.deepEqual(resolved.recipe, input, 'explicit actions remain exactly authored');
      assert.equal(
        key(resolved),
        key({ recipe: input, settings }),
        'explicit build key is unchanged',
      );
    }
  }
});

test('review 4: each mode hashes only relevant tunables', () => {
  const changes = {
    deferTimes: 5,
    deferIntervalHours: 48,
    timeoutSeconds: 300,
    silentDays: 2,
    alertAfterDays: 9,
  };
  for (const mode of ['off', 'wait', 'prompt', 'prompt-close']) {
    const baseline = effectiveRunningApp(recipe(), { mode }, settings);
    for (const [field, value] of Object.entries(changes)) {
      const changed = effectiveRunningApp(recipe(), { mode, [field]: value }, settings);
      const relevant = ['prompt', 'prompt-close'].includes(mode) && field !== 'alertAfterDays';
      if (relevant)
        assert.notEqual(key(changed), key(baseline), `${mode}/${field} is behaviorally relevant`);
      else
        assert.equal(
          key(changed),
          key(baseline),
          `${mode}/${field} is irrelevant to package content`,
        );
    }
    assert.equal(
      baseline.settings.deployMode,
      ['prompt', 'prompt-close'].includes(mode) ? 'Auto' : 'Silent',
    );
    if (mode === 'wait') {
      assert.equal(
        baseline.recipe.runningApp.update.deferTimes,
        runningAppSchema.parse({}).update.deferTimes,
      );
      assert.equal(
        baseline.recipe.runningApp.update.timeoutSeconds,
        runningAppSchema.parse({}).update.timeoutSeconds,
      );
      assert.equal(baseline.recipe.runningApp.deferIntervalHours, undefined);
      assert.equal(baseline.recipe.runningApp.silentDays, undefined);
    }
  }
});

const hour = 3600000,
  now = Date.parse('2026-10-15T12:00:00Z');
const iso = (t) => new Date(t).toISOString();
function gate(rows, over = {}) {
  return evaluateHealth({
    policy: healthPolicySchema.parse({
      minimumDevices: 1,
      successPercent: 70,
      observationHours: 0,
      freshnessHours: 24,
      ...over,
    }),
    population: { deviceIds: Array.from({ length: 10 }, (_, i) => 'd' + i), revision: 'frozen' },
    telemetry: { appStatus: 'available', collectedAt: iso(now), devices: { complete: true, rows } },
    assignedAt: iso(now - 25 * hour),
    version: '2',
    now,
  });
}
const row = (i, state, errorCode = 0, reportedAt = iso(now)) => ({
  deviceId: 'd' + i,
  state,
  errorCode,
  installedVersion: '2',
  reportedAt,
});
test('review 1: ring gates count fresh unambiguous waiting as pending at failure boundaries', () => {
  const rows = Array.from({ length: 10 }, (_, i) =>
    i < 3 ? row(i, 'failed', i % 2 ? '0x80070642' : 1602) : row(i, 'installed'),
  );
  const result = gate(rows);
  assert.equal(result.counts.failed, 0, 'waiting must not enter the ring failure numerator');
  assert.equal(result.counts.pending, 3, 'waiting is pending ring work');
  assert.equal(
    result.status,
    'pass',
    '70 percent success equality can pass without a false failure',
  );
  assert.equal(
    gate(rows, { successPercent: 71 }).status,
    'wait',
    'waiting cannot become installed',
  );
  const mixed = [...rows, row(0, 'failed', 1603)];
  assert.equal(gate(mixed).counts.failed, 1, 'a genuine mixed failure wins');
  assert.equal(
    gate(mixed, { failurePercent: 10 }).status,
    'pass',
    'failure threshold equality permits progress',
  );
  assert.equal(
    gate(mixed, { failurePercent: 9 }).status,
    'pause',
    'genuine failures still pause above threshold',
  );
  const conflicting = structuredClone(rows);
  conflicting[0].conflicting = true;
  assert.equal(gate(conflicting).counts.failed, 1, 'ambiguous 1602 is not treated as waiting');
});
test('review 1: stale and mixed observations never turn waiting into success', () => {
  const installed = Array.from({ length: 10 }, (_, i) => row(i, 'installed'));
  assert.equal(
    gate([...installed, row(0, 'failed', 1602, iso(now - 24 * hour - 1))]).counts.failed,
    0,
  );
  assert.equal(
    gate([...installed, row(0, 'failed', 1602, iso(now - 24 * hour - 1))]).counts.unknown,
    1,
    'stale contradictory observation cannot become success',
  );
  const allWaiting = installed.map((r) => ({ ...r, state: 'failed', errorCode: 1602 }));
  const boundary = allWaiting.map((r) => ({ ...r, reportedAt: iso(now - 24 * hour) }));
  assert.equal(gate(boundary).counts.pending, 10, 'freshness equality includes waiting');
  assert.equal(
    gate(allWaiting.map((r) => ({ ...r, reportedAt: iso(now - 24 * hour - 1) }))).counts.stale,
    10,
    'older waiting stays stale',
  );
  assert.equal(
    gate([...installed, row(0, 'failed', 1602)]).counts.unknown,
    1,
    'installed and waiting cannot prove success',
  );
});

test('review 1: health-script waiting markers do not count as failed remediation attempts', () => {
  const marker = { markerId: 'marker', state: 'failed', exitCode: 1602 };
  assert.equal(isWaiting(marker), true, 'health markers use the shared waiting classifier');
  const observed = remediationObservation(
    null,
    { markers: [marker], re: { n: 1, rb: false } },
    iso(now),
  );
  assert.equal(observed.firstFailedAt, null, 'waiting marker raises no failure signal');
  assert.deepEqual(observed.outcomes, {}, 'waiting is not a failed remediation attempt');
  assert.equal(observed.history[0].states.marker, 'waiting');
});

test('review 3: catalogue distinguishes updated helper waiting codes from older package content', () => {
  const waiting = classifyFailure({ errorCode: 1602 });
  assert.equal(waiting.class, 'waiting', 'updated helper exit code classifies as waiting');
  assert.match(
    waiting.explanation,
    /updated waiting-outcome helpers/,
    'wording ties 1602 to updated helper content',
  );
  assert.match(
    waiting.explanation,
    /Older packages used 1618/,
    'legacy content wording is explicit',
  );
  assert.equal(
    classifyFailure({ errorCode: 1618 }).class,
    'transient',
    'legacy code remains transient',
  );
  for (const code of [1602, 1618, '0x80070652']) {
    const explanation = classifyFailure({ errorCode: code }).explanation;
    assert.match(explanation, /after its retries.*failed.*0x80070652/);
    assert.match(explanation, /transient.*immediately.*without the waiting threshold/);
    assert.doesNotMatch(explanation, /short-lived|appear briefly/);
  }
});

function serverFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? serverFiles(dir + '/' + entry.name)
      : entry.name.endsWith('.js')
        ? [dir + '/' + entry.name]
        : [],
  );
}
test('review 1 scan: raw telemetry failure predicates must use the shared waiting classifier', () => {
  let checked = 0;
  for (const path of serverFiles('server')) {
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const visits = (node, predicate) =>
      predicate(node) || ts.forEachChild(node, (child) => visits(child, predicate));
    function visit(node) {
      const comparison =
        ts.isBinaryExpression(node) &&
        ['===', '=='].includes(node.operatorToken.getText(source)) &&
        [node.left, node.right].some(
          (n) => ts.isPropertyAccessExpression(n) && n.name.text === 'state',
        ) &&
        [node.left, node.right].some((n) => ts.isStringLiteral(n) && n.text === 'failed');
      const includes =
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'includes' &&
        node.arguments.some((n) => ts.isPropertyAccessExpression(n) && n.name.text === 'state') &&
        ts.isArrayLiteralExpression(node.expression.expression) &&
        node.expression.expression.elements.some(
          (n) => ts.isStringLiteral(n) && n.text === 'failed',
        );
      if (comparison || includes) {
        let owner = node.parent;
        while (
          owner &&
          !ts.isArrowFunction(owner) &&
          !ts.isFunctionDeclaration(owner) &&
          !ts.isMethodDeclaration(owner)
        )
          owner = owner.parent;
        const definesPredicate =
          owner?.parent &&
          ts.isVariableDeclaration(owner.parent) &&
          owner.parent.name.getText(source) === 'isWaiting';
        const evidenceLookup =
          owner?.parent &&
          ts.isCallExpression(owner.parent) &&
          ts.isPropertyAccessExpression(owner.parent.expression) &&
          owner.parent.expression.name.text === 'find';
        if (!definesPredicate && !evidenceLookup) {
          checked++;
          assert.ok(
            owner &&
              visits(
                owner,
                (n) => ts.isCallExpression(n) && n.expression.getText(source) === 'isWaiting',
              ),
            `${path}: raw failure counter bypasses shared waiting predicate`,
          );
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.ok(checked >= 5, 'scan exercises ring, dependency and health-script failure consumers');
});
