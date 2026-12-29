import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fixture0451 } from './source-fix4-fixture.js';

test('FIX6 s6 legacy uncoded failures need a successful check, not nightly decision evidence', async (t) => {
  const f = fixture0451(t, 'uncoded');
  const legacy = f.store.all('job')[0];
  f.fail(() => f.failure());
  for (let night = 0; night < 3; night++) {
    f.advance(86400000);
    await f.run();
    await f.heal();
    assert.equal(f.store.get('job', legacy.id).status, 'failed');
  }
  f.fail(undefined);
  await f.run();
  assert.equal(f.store.get('job', legacy.id).recoveryReason, 'laterSuccess');
  // The review specifically requires a failing-first regression for the documentation correction.
  const guide = readFileSync(new URL('../docs/APPLICATION-SOURCES.md', import.meta.url), 'utf8');
  assert.match(
    guide,
    /without a source code remain separate failed jobs until the next successful check of that profile clears them/,
  );
  assert.match(guide, /deferrals never replace.*real failure facts/i);
  assert.match(guide, /window ends while the host is paused.*one exhausted check/i);
});
