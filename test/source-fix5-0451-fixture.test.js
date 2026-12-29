import test from 'node:test';
import assert from 'node:assert/strict';
import { history0451 } from './source-fix4-0451-fixture.js';

test('FIX5 F7 frozen 0.45.1 catalogue errors contain only real legacy details and WinGet evidence', () => {
  for (const history of Object.values(history0451)) {
    for (const row of [...history.job, ...history.sourceIssue]) {
      if (row.code !== 'NO_COMPATIBLE_VARIANT') continue;
      assert.deepEqual(Object.keys(row.details), ['alternatives']);
      for (const alternative of row.details.alternatives)
        assert.deepEqual(Object.keys(alternative), ['key', 'type', 'installerType', 'scope']);
    }
    for (const issue of history.sourceIssue) assert.equal(issue.evidence.manifestVersion, '1.0.0');
  }
  assert.ok(history0451.decision.sourceIssue[0].details.alternatives.length);
  assert.equal(history0451.zero.sourceIssue[0].evidence.variants.length, 0);
});
