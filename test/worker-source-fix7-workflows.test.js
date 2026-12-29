import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createApplication } from '../server/index.js';
import { discoveryKey } from '../server/domain.js';
import { lifecycleFixture } from './source-fix6-fixture.js';

test('FIX7 x3 all 16 held discovery kinds promise Jobs retry iff the real endpoint accepts it', async (t) => {
  const f = lifecycleFixture(t);
  const { app } = createApplication({
    store: f.store,
    dataDir: f.dir,
    now: f.now,
    upstream: f.upstream,
    random: () => 0,
    password: 'FIX7 workflow password',
    runner: async () => ({}),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const login = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'FIX7 workflow password' }),
  });
  const auth = await login.json();
  const headers = {
    'Content-Type': 'application/json',
    cookie: login.headers.get('set-cookie').split(';')[0],
    'x-csrf-token': auth.csrf,
  };
  f.worker.guidedDeployment = { guard() {} };
  f.store.put('deploymentFlow', { id: 'flow', tenantId: 'customer', status: 'active' });
  const source = readFileSync(new URL('../public/job-ui.js', import.meta.url), 'utf8');
  /** @type {[string, Record<string, unknown>, boolean, string][]} */
  const cases = [
    ['campaign', { campaignId: 'campaign', targetId: 'target' }, true, 'Jobs'],
    [
      'managed',
      { campaignId: 'managed', managedCampaign: true, campaignTargetId: 'target' },
      false,
      'Application sets',
    ],
    ['msp', { mspBulkTargetId: 'target' }, false, 'Application sets'],
    ['bulk', { bulkId: 'bulk', bulkTargetId: 'target' }, true, 'Jobs'],
    ['guided', { guidedId: 'flow' }, false, 'deployment workflow'],
    ['build', { buildAfterDiscovery: true }, true, 'Jobs'],
    ['force', { forceBuild: true, buildAfterDiscovery: true }, true, 'Jobs'],
    ['rebuild', { rebuildRevision: 'revision', buildAfterDiscovery: true }, true, 'Jobs'],
  ];
  for (const known of [false, true])
    for (const [name, payload, accepts, target] of cases) {
      await t.test(`${name} host ${known ? 'known' : 'unknown'}`, async () => {
        const recipe = f.add(name + '-' + known);
        if (known)
          f.store.put('job', {
            tenantId: 'customer',
            kind: 'discover',
            status: 'recovered',
            payload: { recipeId: recipe.id },
            retry: { state: 'recovered', host: 'raw.githubusercontent.com' },
          });
        f.upstream.hold('raw.githubusercontent.com', 3600000, {
          code: 'UPSTREAM_HTTP',
          httpStatus: 429,
        });
        const job = f.worker.enqueue(
          'discover',
          'customer',
          {
            recipeId: recipe.id,
            discoveryKey: discoveryKey(recipe),
            ...payload,
          },
          'operator',
        );
        await f.worker.run(job);
        const failed = f.store.get('job', job.id);
        assert.equal(failed.status, 'failed', name);
        const response = await fetch(base + `/tenants/customer/jobs/${job.id}/retry`, {
          method: 'POST',
          headers,
          body: '{}',
        });
        const body = await response.json();
        assert.equal(response.status, accepts ? 202 : 400, JSON.stringify(body));
        if (accepts) f.store.put('job', { ...f.store.get('job', body.id), status: 'cancelled' });
        assert.equal(/Retry from Jobs/.test(failed.error), response.status === 202, name);
        assert.ok(failed.error.includes(target), failed.error);
        if (!accepts) assert.match(failed.error, /run that step again.*once it has passed/i);
        const rendered = runInNewContext(source + '\njobErrorMessage(job)', {
          job: failed,
          date: () => 'today, 14:00',
        });
        assert.equal(/Retry from Jobs/.test(rendered), accepts, rendered);
        assert.match(rendered, /paused until today, 14:00/);
        assert.ok(rendered.includes(target));
        assert.doesNotMatch(rendered, /\d{4}-\d{2}-\d{2}T|Waiting to retry/);
        assert.equal(failed.sourceIssueId, undefined);
      });
    }
  assert.equal(f.calls.length, 0);
});

test('FIX7 x6 no-history Check now meets origin holds only when the client reports the host', async (t) => {
  const f = lifecycleFixture(t);
  f.add('no-history');
  f.upstream.hold('raw.githubusercontent.com', 3600000, { code: 'UPSTREAM_HTTP', httpStatus: 429 });
  const job = f.worker.queueDiscovery('customer', 'no-history', {}, 'operator');
  assert.equal(job.message, undefined);
  assert.equal(job.notBefore, undefined);
  await f.worker.run(job);
  const waiting = f.store.get('job', job.id);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.retry.state, 'waiting');
  assert.equal(f.calls.length, 0);
  const guide = readFileSync(new URL('../docs/APPLICATION-SOURCES.md', import.meta.url), 'utf8');
  assert.match(guide, /host is known from.*earlier jobs or.*source issue/i);
  assert.match(guide, /Without that history.*first.*source client/i);
  assert.match(guide, /Evergreen.*until.*host has been reported for.*profile/i);
  assert.doesNotMatch(
    guide,
    /Either guard keeps the check waiting and reports the next allowed time|Discovery jobs apply reported host holds before making another source request/,
  );
});
