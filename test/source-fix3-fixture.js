import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { discoveryKey } from '../server/domain.js';
import { SourceFailureError } from '../server/source-failures.js';
import { discoveryEvidence, healSourceFailures } from '../server/source-issues.js';
import { tempDir } from './temp.js';

export const day = 86400000;
export const epoch =
  Date.parse('2026-10-10T12:00:00Z') + Number(process.env.SOURCE_CLOCK_SHIFT_DAYS || 0) * day;
export const at = (ms = 0) => new Date(epoch + ms).toISOString();
export const stopped =
  'Service stopped during this job. Inspect artifacts/Intune and explicitly retry.';
export const closed =
  'The underlying connection was closed: An unexpected error occurred on a send.';
export const limited =
  'Manifest source returned HTTP 429. Refresh the catalogue if this version moved.';

export function fixture(t) {
  let time = epoch,
    error;
  const now = () => time;
  const dir = tempDir('source-fix3-');
  const store = new Store(join(dir, 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'customer' });
  const recipe = store.put('recipe', {
    id: 'profile',
    tenantId: tenant.id,
    source: 'winget',
    wingetId: 'Fixture.Source',
    architecture: 'x64',
    filters: {},
  });
  const key = discoveryKey(recipe);
  const result = {
    version: '2.0',
    type: 'msi',
    architecture: 'x64',
    uri: 'https://example.test/setup.msi',
  };
  const worker = new Worker(store, {}, resolve('.'), dir, async () => /** @type {any} */ ({}), {
    now,
    random: () => 0,
  });
  worker.catalogue = /** @type {any} */ ({
    discover: async () => {
      if (error) throw error;
      return result;
    },
    sync: async () => {},
    sources: { winget: { updatedAt: at() } },
  });
  // 0.45.1 worker failure/recover persistence: no invented codes, source facts or finishedAt on interruptions.
  const legacy = (id, extra = {}) =>
    store.put('job', {
      id,
      tenantId: tenant.id,
      kind: 'discover',
      status: 'failed',
      payload: { recipeId: recipe.id, discoveryKey: key, scheduled: true },
      createdAt: at(-3 * day - 1000),
      startedAt: at(-3 * day),
      finishedAt: at(-3 * day + 30),
      error: closed,
      ...extra,
    });
  // 0.45.1 writes checkedAt before hashing/Graph and result+finishedAt at job completion.
  const success = (extra = {}, releaseExtra = {}) => {
    const job = legacy('success', {
      status: 'succeeded',
      error: undefined,
      startedAt: at(-1000),
      finishedAt: at(21),
      result,
      ...extra,
    });
    const release = store.put('release', {
      id: 'customer:profile',
      tenantId: tenant.id,
      recipeId: recipe.id,
      ...result,
      discoveryKey: key,
      checkedAt: at(),
      ...releaseExtra,
    });
    return { job, release };
  };
  const decision = () =>
    new SourceFailureError('No machine-compatible installer variant', {
      code: 'NO_COMPATIBLE_VARIANT',
      sourceEvidence: discoveryEvidence(recipe, '2.0', [
        { type: 'msi', scope: 'user', architecture: 'x64' },
      ]),
    });
  const heal = async () => {
    for (let i = 0; i < 3; i++) await healSourceFailures(store, { state: {} });
  };
  return {
    store,
    tenant,
    recipe,
    key,
    worker,
    legacy,
    success,
    decision,
    heal,
    now,
    advance: (ms) => {
      time += ms;
    },
    fail: (value) => {
      error = value;
    },
  };
}
