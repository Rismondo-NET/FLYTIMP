import { windowsTest as test } from './powershell.js';
import assert from 'node:assert/strict';
import { tempDir } from './temp.js';
import { runUnavailableFixture } from './running-app-discovery-unavailable-run.js';

test(
  'an unavailable or incomplete process snapshot is never reported as no conflict',
  { timeout: 120000 },
  () => {
    const result = runUnavailableFixture(tempDir('running-unavailable-'));
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const summary = JSON.parse(result.stdout.trim());
    assert.equal(summary.valid, true);
    assert.equal(summary.scenarios, 38);
  },
);
