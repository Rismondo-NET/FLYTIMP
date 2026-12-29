import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { discoveryKey } from '../server/domain.js';
import { discoveryEvidence, healSourceFailures } from '../server/source-issues.js';
import { SourceFailureError } from '../server/source-failures.js';
import { history0451 } from './source-fix4-0451-fixture.js';
import { tempDir } from './temp.js';

export const day = 86400000;
export function fixture0451(t, shape, { jobs = true } = {}) {
  const history = structuredClone(history0451[shape]);
  let time = Date.parse(history.job[0].createdAt) + 2 * day;
  const now = () => time;
  const dir = tempDir('source-fix4-');
  const store = new Store(join(dir, 'db.sqlite'), { now });
  t.after(() => store.close());
  for (const [kind, rows] of Object.entries(history)) {
    if (kind === 'job' && !jobs) continue;
    for (const row of rows)
      store.db
        .prepare('INSERT INTO records(kind,id,tenant,body) VALUES(?,?,?,?)')
        .run(kind, row.id, row.tenantId || '', JSON.stringify(row));
  }
  store.put('inventory', { id: 'customer', tenantId: 'customer', catalogApps: [], apps: [] });
  store.put('subscription', {
    id: 'customer:greenshot',
    tenantId: 'customer',
    recipeId: 'greenshot',
    enabled: true,
  });
  const recipe = store.get('recipe', 'greenshot');
  const worker = new Worker(store, {}, resolve('.'), dir, async () => /** @type {any} */ ({}), {
    now,
    random: () => 0,
  });
  let error;
  worker.catalogue = /** @type {any} */ ({
    discover: async () => {
      if (error) throw error();
      return {
        version: '1.3.324',
        type: 'exe',
        architecture: 'x64',
        uri: 'https://example.test/g.exe',
      };
    },
    sync: async () => {},
    sources: { winget: { updatedAt: new Date(time).toISOString() } },
  });
  const failure = () => {
    const issue = history.sourceIssue[0];
    return new SourceFailureError(issue.message, {
      code: issue.code,
      status: 409,
      details: issue.details,
      sourceEvidence: discoveryEvidence(
        recipe,
        issue.evidence.manifestVersion,
        issue.evidence.variants,
      ),
    });
  };
  const run = async (options = { scheduled: true }) => {
    worker.sourceChecks.length = 0;
    let job = worker.queueDiscovery(
      'customer',
      recipe.id,
      options,
      options.scheduled ? 'automatic' : 'operator',
    );
    const id = job.id;
    for (let i = 0; i < 8; i++) {
      await worker.run(job);
      job = store.get('job', id);
      if (!job || job.status !== 'queued') return job;
      time = Math.max(time, Date.parse(job.notBefore)) + 1;
    }
    throw Error('Discovery did not terminate');
  };
  const state = {};
  return {
    store,
    worker,
    recipe,
    history,
    now,
    failure,
    run,
    key: discoveryKey(recipe),
    advance: (ms) => {
      time += ms;
    },
    fail: (value) => {
      error = value;
    },
    heal: (extra = {}) => healSourceFailures(store, { now, state, ...extra }),
  };
}
