import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import reporter from '../tools/ci-reporter.mjs';
import { makePlan, partition, account } from '../tools/ci-partition.mjs';

test('the full plan assigns every file to one of eight shards', () => {
  const all = readdirSync('test')
    .filter((f) => f.endsWith('.test.js'))
    .map((f) => 'test/' + f)
    .sort();
  const jobs = makePlan(['test/*.test.js']);
  assert.deepEqual(Object.values(jobs).flat().sort(), all);
  assert.equal(Object.keys(jobs).length, 8);
});
test('missing runtime files are optional locally and required in CI', async (t) => {
  const { runtimeSkip } = await import('./runtime.js');
  const key = 'FACTORY_REQUIRE_RUNTIME',
    before = process.env[key];
  t.after(() => {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  });
  delete process.env[key];
  assert.match(runtimeSkip('missing-runtime-file'), /missing-runtime-file/);
  process.env[key] = '1';
  assert.throws(() => runtimeSkip('missing-runtime-file'), /missing-runtime-file/);
  assert.equal(runtimeSkip('package.json'), false);
});
test('unknown durations use the median and accounting rejects omissions and duplicates', () => {
  const jobs = partition(['a', 'b', 'c', 'd'], { a: 1, b: 20, c: 3 }, 2);
  assert.deepEqual(jobs.win1, ['b']);
  assert.deepEqual(jobs.win2, ['c', 'd', 'a']);
  const reports = Object.entries(jobs).map(([id, list]) => ({
    id,
    files: list.map((file) => ({ file, tests: 1, skips: [] })),
  }));
  assert.equal(account(jobs, reports).tests, 4);
  assert.throws(() => account(jobs, reports.slice(1)), /shard/);
  reports[1].files.pop();
  assert.throws(() => account(jobs, reports), /file/);
  reports[1].files.push(reports[0].files[0]);
  assert.throws(() => account(jobs, reports), /file/);
});
test('skipped suites contribute to the skip total and retain their reason', async () => {
  const events = [
    { type: 'test:pass', data: { name: 'suite', details: { type: 'suite' }, skip: 'platform' } },
    {
      type: 'test:summary',
      data: { file: 'test/a.test.js', counts: { tests: 1, skipped: 0, suites: 1 }, duration_ms: 4 },
    },
  ];
  const [output] = await Array.fromAsync(reporter(events));
  assert.equal(JSON.parse(output).files[0].skippedSuites[0].reason, 'platform');
  assert.equal(
    account({ win1: ['test/a.test.js'] }, [{ ...JSON.parse(output), id: 'win1' }]).skipped,
    1,
  );
  events[1].data.counts.skipped = 1;
  await assert.rejects(Array.fromAsync(reporter(events)), /Incomplete skip/);
});
