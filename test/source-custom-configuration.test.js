import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { CustomSources } from '../server/custom-sources.js';
import { classifySourceFailure } from '../server/source-failures.js';
import { sourceIssueVisible } from '../server/source-issues.js';
import { tempDir } from './temp.js';

const epoch =
  Date.parse('2026-10-10T12:00:00Z') + Number(process.env.SOURCE_CLOCK_SHIFT_DAYS || 0) * 86400000;
function fixture(t) {
  const now = () => epoch,
    dir = tempDir('source-custom-configuration-');
  const store = new Store(join(dir, 'db.sqlite'), { now });
  t.after(() => store.close());
  store.put('tenant', { id: 'customer' });
  const recipe = store.put('recipe', {
    id: 'profile',
    tenantId: 'customer',
    source: 'custom',
    architecture: 'x64',
    filters: {},
  });
  const worker = new Worker(store, {}, resolve('.'), dir, async () => ({}), {
    now,
    random: () => 0,
  });
  return { store, worker, recipe, now, dir };
}

for (const [name, setup, code, entryId] of [
  [
    'missing source',
    () => ({ customSourceId: 'missing-source', customSourceVersionId: 'missing-version' }),
    'CUSTOM_SOURCE_NOT_FOUND',
    'custom-source-not-found',
  ],
  [
    'unverified version',
    (f) => {
      const s = f.store.put('customSource', {
        id: 'custom',
        tenantId: 'customer',
        mode: 'installer',
      });
      return { customSourceId: s.id, customSourceVersionId: 'missing-version' };
    },
    'CUSTOM_SOURCE_VERSION_REQUIRED',
    'custom-source-version-required',
  ],
  [
    'script setup',
    (f) => {
      f.store.put('customSource', { id: 'custom', tenantId: 'customer', mode: 'script' });
      f.store.put('customSourceVersion', {
        id: 'version',
        tenantId: 'customer',
        sourceId: 'custom',
        status: 'ready',
        mode: 'script',
      });
      return {
        customSourceId: 'custom',
        customSourceVersionId: 'version',
        detectionMode: 'msi',
        iconSource: 'installer',
      };
    },
    'CUSTOM_SOURCE_SCRIPT_SETUP',
    'custom-source-script-setup',
  ],
])
  test(`FIX2 F4 custom discovery ${name} is immediately visible configuration with matched catalogue entry`, async (t) => {
    const f = fixture(t),
      recipe = f.store.put('recipe', { ...f.recipe, source: 'custom', ...setup(f) });
    const sources = new CustomSources(f.store, '.', f.dir, { now: f.now });
    let error;
    try {
      sources.discover('customer', recipe);
    } catch (e) {
      error = e;
    }
    assert.ok(error);
    assert.equal(error.code, code);
    const failure = classifySourceFailure(error, { source: 'custom' });
    assert.equal(failure.entryId, entryId);
    assert.equal(failure.class, 'configuration');
    f.worker.customSources = sources;
    const job = f.worker.queueDiscovery('customer', 'profile', {}, 'operator');
    await f.worker.run(job);
    const issue = f.store.get('sourceIssue', 'customer:profile');
    assert.equal(issue.class, 'configuration');
    assert.equal(sourceIssueVisible(issue, f.now()), true);
    assert.equal(f.store.get('job', job.id).retry, undefined);
  });
