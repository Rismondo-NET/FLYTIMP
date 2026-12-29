import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WINDOWS_SHARDS = 8;
const json = (path) => JSON.parse(readFileSync(path, 'utf8'));
// Compare membership and multiplicity, independently of worker completion order.
const same = (a, b) =>
  a.length === b.length &&
  new Set(a).size === a.length &&
  b.every((x) => a.includes(x)) &&
  new Set(b).size === b.length;

// Longest first. Durations influence placement only, never membership.
export function partition(files, times, shards = WINDOWS_SHARDS) {
  const values = Object.values(times)
    .filter((t) => Number.isFinite(t) && t > 0)
    .sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2 || 1;
  const weight = (f) => (Number.isFinite(times[f]) && times[f] > 0 ? times[f] : median);
  const bins = Array.from({ length: shards }, (_, i) => ({
    id: 'win' + (i + 1),
    load: 0,
    files: [],
  }));
  for (const file of [...files].sort((a, b) => weight(b) - weight(a))) {
    const bin = bins.reduce((a, b) => (a.load <= b.load ? a : b));
    bin.files.push(file);
    bin.load += weight(file);
  }
  const plan = Object.fromEntries(bins.filter((b) => b.files.length).map((b) => [b.id, b.files]));
  if (!files.length || !same(files, Object.values(plan).flat()))
    throw Error('Incomplete or duplicate partition');
  return plan;
}

export function account(plan, reports) {
  if (
    !same(
      Object.keys(plan),
      reports.map((r) => r.id),
    )
  )
    throw Error('Missing or duplicate shard');
  const total = { files: 0, tests: 0, skipped: 0 };
  for (const { id, files } of reports) {
    if (
      !same(
        plan[id],
        files.map((f) => f.file),
      )
    )
      throw Error('Missing, duplicate or unexpected file in ' + id);
    for (const { file, tests, skips, skippedSuites } of files) {
      if (
        !Number.isSafeInteger(tests) ||
        tests < 1 ||
        !Array.isArray(skips) ||
        skips.length > tests
      )
        throw Error('Invalid test count for ' + file);

      total.files++;
      total.tests += tests;
      total.skipped += skips.length + (skippedSuites?.length ?? 0);
    }
  }
  if (
    !same(
      Object.values(plan).flat(),
      reports.flatMap((r) => r.files.map((f) => f.file)),
    )
  )
    throw Error('Duplicate file across jobs');
  return total;
}

export function makePlan(selected) {
  const all = readdirSync('test')
    .filter((f) => f.endsWith('.test.js'))
    .sort()
    .map((f) => 'test/' + f);
  if (all.some((f) => !/^test\/[\w.-]+\.test\.js$/.test(f)))
    throw Error('Unsupported test filename');
  const full = selected.includes('test/*.test.js');
  const files = full ? all : selected;
  if (files.some((f) => !all.includes(f))) throw Error('Missing selected test');

  let times = {};
  try {
    times = json('tools/ci-times.json') ?? {};
  } catch {
    console.log('Timing data unavailable. Using equal weights.');
  }
  return partition(files, times, full ? WINDOWS_SHARDS : 1);
}

export function outputPlan(plan) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    'plan=' + JSON.stringify(plan) + '\nwindows=' + JSON.stringify(Object.keys(plan)) + '\n',
  );
}

function summary(report) {
  const { id, files } = report;
  const skips = files.flatMap((f) =>
    [...f.skips, ...(f.skippedSuites ?? [])].map((s) => f.file + ' / ' + s.name + ' — ' + s.reason),
  );
  const line =
    id +
    ' (Windows): ' +
    files.length +
    ' files, ' +
    files.reduce((sum, f) => sum + f.tests, 0) +
    ' tests, ' +
    skips.length +
    ' skipped tests or suites';
  console.log(line);
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [line, ...skips].map((s) => '    ' + s.replace(/[\r\n]/g, ' ')).join('\n') + '\n\n',
  );
}

function run(files, id) {
  if (!files?.length) throw Error('Missing test selection');
  const output = join(process.env.RUNNER_TEMP, id + '.json');
  const result = spawnSync(
    process.execPath,
    [
      'tools/check-test-temp.mjs',
      // More processes than cores stall each other: GitHub's machines have two cores in a private repository.
      '--test-concurrency=' + Math.min(3, availableParallelism()),
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      '--test-reporter=./tools/ci-reporter.mjs',
      '--test-reporter-destination=' + output,
      ...files,
    ],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  const report = json(output);
  summary(report);
  if (result.status !== 0) throw Error('Test run failed');
  account({ [id]: files }, [report]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode === 'release') outputPlan(makePlan(['test/*.test.js']));
  else {
    const plan = JSON.parse(process.env.TEST_PLAN);
    if (mode === 'run') run(plan, process.env.TEST_GROUP);
    else if (mode === 'check') {
      const reports = readdirSync('ci-reports').map((name) => json(join('ci-reports', name)));
      const total = account(plan, reports);
      if (process.env.COMPLETE === 'true') {
        const all = readdirSync('test')
          .filter((f) => f.endsWith('.test.js'))
          .map((f) => 'test/' + f);
        if (!same(all, Object.values(plan).flat())) throw Error('Full run omitted test files');
      }
      for (const report of reports) summary(report);
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        'Total: ' +
          total.files +
          ' files, ' +
          total.tests +
          ' tests, ' +
          total.skipped +
          ' skipped tests or suites.\n',
      );
    } else throw Error('Unknown CI mode');
  }
}
