import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { Attention, jobNeedsAttention } from '../server/attention.js';
import { SourceFailureError } from '../server/source-failures.js';
import { healSourceFailures, plainDiscovery } from '../server/source-issues.js';
import { history0451 } from './source-fix4-0451-fixture.js';
import { tempDir } from './temp.js';

// Adapt review5/wide2.mjs: duplicate the frozen legacy histories into two customers.
// The copied profiles share source inputs; their customer/profile/job identities are independent.
test('FIX5 F1 F7 wide frozen history stays isolated and converges across three nightly checks', async (t) => {
  const day = 86400000;
  let time = Date.parse(history0451.zero.job[0].finishedAt) + day;
  const now = () => time;
  const dir = tempDir('source-fix5-history-');
  const store = new Store(join(dir, 'db.sqlite'), { now });
  t.after(() => store.close());
  const worker = new Worker(store, {}, resolve('.'), dir, async () => ({}), {
    now,
    random: () => 0,
  });
  const shapes = ['zero', 'decision', 'build', 'campaign', 'managedCampaign', 'mspBulk', 'guided'];
  const originals = new Map();
  for (const tenantId of ['customer', 'other']) {
    store.put('tenant', { id: tenantId });
    store.put('inventory', { id: tenantId, tenantId, catalogApps: [], apps: [] });
    for (const shape of shapes) {
      const history = history0451[shape],
        recipeId = `${tenantId}-greenshot-${shape === 'zero' ? 'zero' : 'decision'}`;
      store.put('recipe', { ...history.recipe[0], id: recipeId, tenantId });
      store.put('subscription', {
        id: `${tenantId}:${recipeId}`,
        tenantId,
        recipeId,
        enabled: true,
      });
      const job = {
        ...history.job[0],
        id: `${tenantId}-${shape}`,
        tenantId,
        payload: { ...history.job[0].payload, recipeId },
      };
      store.put('job', job);
      originals.set(job.id, store.get('job', job.id));
      store.put('sourceIssue', {
        ...history.sourceIssue[0],
        id: `${tenantId}:${recipeId}`,
        tenantId,
        recipeId,
      });
    }
  }
  const state = {};
  await healSourceFailures(store, { now, state });
  for (const tenantId of ['customer', 'other']) {
    for (const shape of shapes.slice(2)) {
      const id = `${tenantId}-${shape}`;
      const { sourceIssueFingerprint, ...expected } = originals.get(id);
      assert.ok(sourceIssueFingerprint);
      assert.deepEqual(store.get('job', id), expected);
      assert.equal(jobNeedsAttention(store.get('job', id)), true);
    }
  }
  worker.catalogue = {
    discover: async (recipe) => {
      const shape = recipe.id.endsWith('-zero') ? 'zero' : 'decision';
      const issue = history0451[shape].sourceIssue[0];
      throw new SourceFailureError(issue.message, {
        code: issue.code,
        sourceEvidence: issue.evidence,
        details: issue.details,
      });
    },
    sync: async () => {},
    sources: { winget: { updatedAt: new Date(time).toISOString() } },
  };
  for (let night = 0; night < 3; night++) {
    time += day;
    worker.sourceChecks.length = 0;
    for (const tenantId of ['customer', 'other'])
      for (const shape of ['zero', 'decision']) {
        let job = worker.queueDiscovery(
          tenantId,
          `${tenantId}-greenshot-${shape}`,
          {
            scheduled: true,
          },
          'automatic',
        );
        const id = job.id;
        for (let attempt = 0; job && attempt < 8; attempt++) {
          await worker.run(job);
          job = store.get('job', id);
          if (!job || job.status !== 'queued') break;
          time = Math.max(time, Date.parse(job.notBefore)) + 1;
        }
        assert.notEqual(job?.status, 'queued');
      }
    time += 6 * 60000;
    await healSourceFailures(store, { now, state });
    for (const tenantId of ['customer', 'other']) {
      const jobs = store.all('job', tenantId);
      assert.equal(jobs.filter(jobNeedsAttention).length, 5);
      for (const shape of ['zero', 'decision'])
        assert.equal(
          jobs.filter(
            (job) =>
              job.payload.recipeId === `${tenantId}-greenshot-${shape}` &&
              plainDiscovery(job) &&
              jobNeedsAttention(job),
          ).length,
          0,
        );
      const conditions = new Attention(store, { now })
        .forTenant(tenantId)
        .filter(
          (item) =>
            item.kind === 'source-issue' &&
            [`${tenantId}-greenshot-zero`, `${tenantId}-greenshot-decision`].includes(
              item.recipeId,
            ),
        );
      assert.equal(conditions.length, 2);
    }
  }
  const beforeOther = JSON.stringify(store.all('job', 'other'));
  worker.catalogue.discover = async () => ({
    version: '1.0.1',
    type: 'msi',
    architecture: 'x64',
    uri: 'https://example.test/setup.msi',
  });
  time += day;
  worker.sourceChecks.length = 0;
  for (const shape of ['zero', 'decision'])
    await worker.run(
      worker.queueDiscovery('customer', `customer-greenshot-${shape}`, {}, 'operator'),
    );
  assert.equal(JSON.stringify(store.all('job', 'other')), beforeOther);
  assert.equal(store.all('sourceIssue', 'customer').length, 0);
  for (const shape of shapes.slice(2))
    assert.equal(store.get('job', `customer-${shape}`).status, 'failed');
  time += 6 * 60000;
  await healSourceFailures(store, { now, state });
  const converged = JSON.stringify([store.all('job'), store.all('sourceIssue')]);
  for (let pass = 0; pass < 3; pass++) {
    time += 6 * 60000;
    await healSourceFailures(store, { now, state });
  }
  assert.equal(JSON.stringify([store.all('job'), store.all('sourceIssue')]), converged);
});
