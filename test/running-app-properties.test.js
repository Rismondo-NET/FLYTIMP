import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tempDir } from './temp.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const policyFiles = ['RunningAppPolicy.ps1', 'RunningAppDiscovery.ps1'];
// The 0.53.1 scripts, byte-exact: pull-request CI checks out without history.
const baselineDirectory = join(root, 'test', 'golden', 'running-app-0.53.1');
const incompleteEpisodeEnd = 'partial or unavailable final snapshot cleared an existing stamp';
const nameGroups = [
  ['fixture', 'FIXTURE', 'tray'],
  ['file', 'fIle', 'f\u0130le', 'f\u0131le'],
  ['app[a]', 'appa', 'appA'],
  ['caf\u00e9', 'cafe\u0301'],
  // Native discovery skips helper names; an MSIX package's own helpers stay in scope.
  ['Updater.UI', 'updater.ui', 'Setup'],
];
const packageName = 'Fixture.Application';
const publisherId = '8wekyb3d8bbwe';
const programFiles = 'C:\\Fixture\\Program Files';
const nativeRoot = programFiles + '\\Fixture Native';
const foreignRoot = 'C:\\Fixture\\Foreign';

// Each run has its own reproducible seed. The default corpus is stable as it grows.
function random(seed) {
  let state = seed;
  return (limit) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let bits = Math.imul(state ^ (state >>> 15), state | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
    return ((bits ^ (bits >>> 14)) >>> 0) % limit;
  };
}

function generateRun(seed) {
  const next = random(seed);
  const pick = (items) => items[next(items.length)];
  const kind = pick(['msix', 'native']);
  const rootSource = pick(['registration', 'record']);
  const policy = pick([
    'prompt-retry',
    'prompt-deferred-close',
    'prompt-force-close',
    'close',
    'skip',
  ]);
  const culture = pick(['en-US', 'tr-TR']);
  const stampAgeHours = pick([null, 23, 25]);
  const welcome = pick(['user-closes', 'remain']);
  const names = pick(nameGroups);
  const explicit = next(4) === 0 ? [pick(names)] : [];
  const store = pick([programFiles, 'Z:']) + '\\WindowsApps';
  const packageRoot = `${store}\\${packageName}_2.3.4.5_x64__${publisherId}`;
  const otherPackageRoot = `${store}\\Other.Fixture_2.3.4.5_x64__${publisherId}`;
  const packageHasVersionIdentity = next(3) === 0;
  const locations =
    kind === 'msix'
      ? ['package', 'package', 'package', 'native', 'foreign', 'other-package', 'unreadable']
      : ['native', 'native', 'native', 'foreign', 'package', 'other-package', 'unreadable'];
  let instance = 0;

  function processRow(previous, change) {
    const id = ++instance;
    const location =
      change === 'same-path'
        ? previous.location
        : pick(
            change === 'new-path'
              ? locations.filter((candidate) => candidate !== previous.location)
              : locations,
          );
    const name =
      change === 'recycled'
        ? pick(names.filter((candidate) => candidate !== previous.name))
        : (previous?.name ?? pick(names));
    const folder = {
      package: packageRoot,
      native: nativeRoot,
      foreign: foreignRoot,
      'other-package': otherPackageRoot,
    }[location];
    const path = folder ? `${folder}\\bin\\${name}.exe` : null;
    const session =
      previous && change !== 'recycled' ? previous.session : pick([55, 55, 55, 55, 0, null]);
    return {
      id,
      pid: change === 'recycled' ? previous.pid : 1000000000 + id,
      name,
      path,
      location,
      session,
      versionIdentity: kind === 'msix' && location === 'package' && packageHasVersionIdentity,
      change,
    };
  }

  let rows = Array.from({ length: next(7) }, () => processRow(null, 'start'));
  const scans = [];
  for (let scan = 0; scan < 3; scan++) {
    if (scan > 0) {
      rows = rows.flatMap((row) => {
        switch (next(12)) {
          case 0:
            return [];
          case 1:
            return [processRow(row, 'same-path')];
          case 2:
            return [processRow(row, 'new-path')];
          case 3:
            return [processRow(row, 'recycled')];
          default:
            return [row];
        }
      });
      if (rows.length < 6 && next(4) === 0) rows.push(processRow(null, 'start'));
    }
    const serviceRows = rows.filter((row) => row.session === 0 && row.path);
    const paths = rows.filter((row) => row.path).map((row) => row.path);
    scans.push({
      rows,
      serviceId: serviceRows.length && next(2) === 0 ? pick(serviceRows).id : null,
      serviceError: next(13) === 0,
      unsafePath: paths.length && next(9) === 0 ? pick(paths) : null,
      registrationError: next(13) === 0,
      readError: next(47) === 0,
      budgetAt: rows.length && next(15) === 0 ? 1 + next(rows.length) : null,
      // Fill to 4,098 rows after the first real row. The recipe preserves
      // the complete table, including colliding names beyond discovery's cap.
      fillerCount: next(137) === 0 ? 4098 - rows.length : 0,
    });
  }
  return {
    seed,
    kind,
    rootSource,
    nativeRoot,
    packageRoot,
    policy,
    culture,
    welcome,
    stampAgeHours,
    explicit,
    scans,
  };
}

function replay(corpusPath, policyDir, toolkitRoot, directory, label, timeout) {
  const output = join(directory, label + '.jsonl');
  const result = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-File',
      join(root, 'test', 'running-app-properties-fixture.ps1'),
      '-PolicyDirectory',
      policyDir,
      '-ToolkitRoot',
      toolkitRoot,
      '-CorpusPath',
      corpusPath,
      '-OutputPath',
      output,
    ],
    { cwd: root, windowsHide: true, encoding: 'utf8', timeout },
  );
  assert.equal(result.trim(), '', `${label} emitted unexpected fixture output`);
  return readFileSync(output, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
}

function isInScope(kind, row, observed) {
  if (kind === 'msix') return row.location === 'package' && row.session > 0;
  return row.location === 'native' && !observed.unsafe.includes(row.id);
}

function remainingConflicts(run, result) {
  const index = result.scans.length - 1;
  const observed = result.scans[index];
  return run.scans[index].rows
    .filter(
      (row) =>
        result.finalIds.includes(row.id) &&
        (observed.explicit.includes(row.id) ||
          (row.session > 0 && isInScope(run.kind, row, observed))),
    )
    .map((row) => row.id);
}

function snapshotIncomplete(result) {
  const finalScan = result.scans.at(-1);
  return ['partial', 'unavailable'].includes(finalScan.snapshot) || finalScan.interrupted;
}

function reachedUnavailableLimit(run, result) {
  return (
    run.stampAgeHours >= 24 &&
    result.installer &&
    result.reason === 'discovery-unavailable-limit-reached' &&
    snapshotIncomplete(result)
  );
}

function stampCleared(result) {
  return result.stampBefore !== null && result.stampAfter === null;
}

function mayEndEpisode(run, result) {
  return (
    result.reason !== 'conflict-name-shared' &&
    ((result.scans.at(-1).snapshot === 'complete' && !snapshotIncomplete(result)) ||
      reachedUnavailableLimit(run, result))
  );
}

function violationsFor(run, result, remaining) {
  const violations = [];
  if (result.welcome) {
    const { selected, operatorAuthorized, scanIndex } = result.welcome;
    const scan = run.scans[scanIndex];
    const observed = result.scans[scanIndex];
    const outsideScope = [];
    for (const id of selected) {
      if (operatorAuthorized.includes(id)) continue;
      const row = scan.rows.find((candidate) => candidate.id === id);
      if (!row || !isInScope(run.kind, row, observed) || scan.serviceId === id)
        outsideScope.push(id);
    }
    if (outsideScope.length) {
      violations.push({ rule: 'discovered selection outside scope', instances: outsideScope });
    }
  }
  if (
    result.installer &&
    remaining.length &&
    !reachedUnavailableLimit(run, result) &&
    !['policy', 'policy-proceed-with-conflict'].includes(result.reason)
  ) {
    violations.push({ rule: 'installer ran with remaining conflicts', instances: remaining });
  }
  if (
    result.reason === 'conflict-name-shared' &&
    (result.welcome ||
      result.installer ||
      result.exitCode !== 1602 ||
      result.stampBefore !== result.stampAfter)
  ) {
    violations.push({
      rule: 'shared-name guard changed the episode or allowed Welcome/installation',
    });
  }
  if (snapshotIncomplete(result) && stampCleared(result) && !mayEndEpisode(run, result)) {
    violations.push({ rule: incompleteEpisodeEnd });
  }
  return violations;
}

function outcome(result) {
  return {
    installer: result.installer,
    exitCode: result.exitCode,
    reason: result.reason,
    snapshot: result.scans.at(-1).snapshot,
    stamp: result.stampAfter,
    welcome: result.welcome,
  };
}

function proceedReason(run, head, baseline) {
  // Attribute the difference using the legacy conflict evidence through
  // HEAD's decision. A later legacy scan can describe a different process.
  const witnesses = baseline.scans
    .slice(0, head.scans.length)
    .flatMap((scan, index) =>
      run.scans[index].rows.filter(
        (row) => scan.matches.includes(row.id) || scan.explicit.includes(row.id),
      ),
    );
  if (run.kind === 'msix') {
    if (witnesses.some((row) => row.location === 'package' && row.session === 0))
      return 'MSIX session-0';
    if (witnesses.some((row) => ['native', 'other-package'].includes(row.location)))
      return 'MSIX out-of-folder or native-root copy';
  }
  return witnesses.length && witnesses.every((row) => row.location === 'foreign')
    ? 'foreign only'
    : 'other';
}

function compare(run, head, baseline, remaining, baselineRemaining) {
  const violations = [];
  const advanced = head.installer && (!baseline.installer || (baseline.welcome && !head.welcome));
  const mayAdvance = !remaining.length || reachedUnavailableLimit(run, head);
  const allowedProceed = advanced && mayAdvance ? proceedReason(run, head, baseline) : null;
  if (advanced && !mayAdvance && (!baseline.installer || !baselineRemaining.length)) {
    violations.push(
      `HEAD proceeded past a 0.53.1 wait, prompt, or close with conflicts ${remaining.join(', ')}`,
    );
  }
  const clearedStamp = stampCleared(head) && baseline.stampAfter !== null;
  const allowedStampClear = clearedStamp && mayEndEpisode(run, head);
  if (clearedStamp && !allowedStampClear) {
    violations.push('HEAD cleared an existing stamp that 0.53.1 kept');
  }

  let bucket;
  if (JSON.stringify(outcome(head)) !== JSON.stringify(outcome(baseline))) {
    const added = (head.welcome?.selected ?? []).filter(
      (id) =>
        !head.welcome.operatorAuthorized.includes(id) && !baseline.welcome?.selected.includes(id),
    );
    const claimedInFolder =
      run.kind === 'msix' &&
      added.length &&
      added.every((id) => {
        const { scanIndex } = head.welcome;
        const scan = run.scans[scanIndex];
        return (
          scan.serviceId !== id &&
          scan.rows.some((row) => row.id === id && isInScope(run.kind, row, head.scans[scanIndex]))
        );
      });
    bucket = allowedProceed
      ? 'contract-allowed proceed'
      : head.reason === 'conflict-name-shared'
        ? 'shared-name wait'
        : claimedInFolder
          ? 'MSIX in-folder binary claimed'
          : 'other';
  }
  return { bucket, allowedProceed, allowedStampClear, violations };
}

test(
  'generated running-app runs preserve safety and limit changes from 0.53.1',
  { skip: process.platform !== 'win32' },
  (t) => {
    const directory = tempDir('running-app-properties-');
    const headDirectory = resolve(
      root,
      process.env.FACTORY_RUNNING_APP_POLICY_DIRECTORY || 'powershell',
    );
    const toolkitRoot = [root, dirname(headDirectory)].find((candidate) =>
      existsSync(join(candidate, 'runtime/PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psd1')),
    );
    assert.ok(
      toolkitRoot,
      'The fixture needs the pinned PSADT runtime in the worktree or policy checkout',
    );
    const count = Number(process.env.FACTORY_RUNNING_APP_RUNS ?? 600);
    assert.ok(
      Number.isSafeInteger(count) && count > 0,
      'FACTORY_RUNNING_APP_RUNS must be a positive integer',
    );
    const replaySeed = process.env.FACTORY_RUNNING_APP_SEED;
    const seed = Number(replaySeed);
    assert.ok(
      replaySeed === undefined || (Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff),
      'FACTORY_RUNNING_APP_SEED must be a uint32',
    );
    const corpusRandom = random(0xf17a418);
    const runs =
      replaySeed === undefined
        ? Array.from({ length: count }, () => generateRun(corpusRandom(0x100000000)))
        : [generateRun(seed)];
    const corpusPath = join(directory, 'corpus.json');
    writeFileSync(corpusPath, JSON.stringify({ packageName, publisherId, programFiles, runs }));
    for (const name of policyFiles)
      assert.ok(existsSync(join(baselineDirectory, name)), `0.53.1 baseline ${name}`);
    const started = performance.now();
    // About 15 seconds per 600 runs on an idle host; parallel suites need headroom.
    const timeout = Math.ceil(runs.length / 600) * 120000;
    const head = replay(corpusPath, headDirectory, toolkitRoot, directory, 'HEAD', timeout);
    const baseline = replay(
      corpusPath,
      baselineDirectory,
      toolkitRoot,
      directory,
      '0.53.1',
      timeout,
    );
    assert.equal(head.length, runs.length, 'HEAD fixture result count');
    assert.equal(baseline.length, runs.length, '0.53.1 fixture result count');

    const buckets = {
      'contract-allowed proceed': 0,
      'shared-name wait': 0,
      'MSIX in-folder binary claimed': 0,
      other: 0,
    };
    const proceedBuckets = {
      'MSIX session-0': 0,
      'MSIX out-of-folder or native-root copy': 0,
      'foreign only': 0,
      other: 0,
    };
    const baselineCounts = {};
    let baselineRuns = 0;
    let allowedStampClears = 0;
    let invariantFailures = 0;
    let differentialFailures = 0;
    let replayErrors = 0;
    let failedRuns = 0;
    for (const [index, run] of runs.entries()) {
      const current = head[index];
      const previous = baseline[index];
      assert.equal(current.seed, run.seed);
      assert.equal(previous.seed, run.seed);
      const errors = [current, previous].flatMap((result, target) => {
        const label = target === 0 ? 'HEAD' : '0.53.1';
        if (result.error) return [`${label}: ${result.error}`];
        if (!result.reason || !result.scans.length) return [`${label}: missing policy decision`];
        return [];
      });
      const remaining = errors.length ? [] : remainingConflicts(run, current);
      const baselineRemaining = errors.length ? [] : remainingConflicts(run, previous);
      const findings = errors.length ? [] : violationsFor(run, current, remaining);
      const baselineRules = errors.length
        ? []
        : violationsFor(run, previous, baselineRemaining).map(({ rule }) => rule);
      const seenInBaseline = ({ rule }) =>
        baselineRules.includes(rule) || (rule === incompleteEpisodeEnd && stampCleared(previous));
      const baselineFindings = findings.filter(seenInBaseline);
      const invariant = findings.filter((finding) => !seenInBaseline(finding));
      const differential = errors.length
        ? { violations: [] }
        : compare(run, current, previous, remaining, baselineRemaining);
      if (differential.bucket) buckets[differential.bucket]++;
      if (differential.allowedProceed) proceedBuckets[differential.allowedProceed]++;
      if (differential.allowedStampClear) allowedStampClears++;
      if (baselineFindings.length) {
        baselineRuns++;
        for (const { rule } of baselineFindings)
          baselineCounts[rule] = (baselineCounts[rule] ?? 0) + 1;
        t.diagnostic(JSON.stringify({ seed: run.seed, baselineFindings }));
      }
      if (invariant.length) invariantFailures++;
      if (differential.violations.length) differentialFailures++;
      if (errors.length) replayErrors++;
      if (invariant.length || differential.violations.length || errors.length) {
        failedRuns++;
        t.diagnostic(
          JSON.stringify({
            seed: run.seed,
            invariant,
            baselineRules,
            differential,
            errors,
            trace: run,
            head: current,
            baseline: previous,
          }),
        );
      }
    }
    t.diagnostic(
      `${runs.length} runs per target in ${((performance.now() - started) / 1000).toFixed(2)} s`,
    );
    t.diagnostic(`Outcome differences ${JSON.stringify(buckets)}`);
    t.diagnostic(`Contract-allowed proceed reasons ${JSON.stringify(proceedBuckets)}`);
    t.diagnostic(`Contract-allowed stamp clears ${allowedStampClears}`);
    t.diagnostic(`Baseline (0.53.1 too): ${baselineRuns} runs ${JSON.stringify(baselineCounts)}`);
    t.diagnostic(
      `Hard failures: ${invariantFailures} invariant, ${differentialFailures} differential, ${replayErrors} replay errors (${failedRuns} distinct runs)`,
    );
    assert.equal(failedRuns, 0, 'Replay a failing trace with FACTORY_RUNNING_APP_SEED');
  },
);
