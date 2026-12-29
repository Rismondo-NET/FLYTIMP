import { relative } from 'node:path';

// Node reports helper locations on individual tests. Its per-worker summaries identify
// the actual entry files, including those whose tests are all declared in a helper.
export default async function* report(events) {
  const files = [];
  let skips = [],
    skippedSuites = [];
  for await (const { type, data } of events) {
    if (type === 'test:pass' && data.skip)
      (data.details?.type === 'suite' ? skippedSuites : skips).push({
        name: data.name,
        reason: data.skip === true ? 'no reason supplied' : data.skip,
      });
    if (type === 'test:summary' && data.file) {
      if (data.counts.skipped !== skips.length)
        throw Error('Incomplete skip report for ' + data.file);
      files.push({
        file: relative('.', data.file).replaceAll('\\', '/'),
        tests: data.counts.tests,
        ms: data.duration_ms,
        skips,
        skippedSuites,
      });
      skips = [];
      skippedSuites = [];
    }
  }
  yield JSON.stringify({ id: process.env.TEST_GROUP, files });
}
