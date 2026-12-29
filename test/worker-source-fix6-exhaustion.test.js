import test from 'node:test';
import assert from 'node:assert/strict';
import { Attention, jobNeedsAttention } from '../server/attention.js';
import { recordSourceIssue, sourceIssueVisible } from '../server/source-issues.js';
import { SourceFailureError } from '../server/source-failures.js';
import { discoveryKey } from '../server/domain.js';
import { GitHubReleases } from '../server/github-releases.js';
import { encrypt } from '../server/security.js';
import { fixture0451 } from './source-fix4-fixture.js';
import { day, lifecycleFixture, drain, pick } from './source-fix6-fixture.js';

for (const scheduled of [true, false])
  test(`FIX6 s3 ${scheduled ? 'scheduled execution' : 'manual preflight'} deferral-only window is owned once and recovers by worker and heal`, async (t) => {
    const f = lifecycleFixture(t);
    f.add('corsair');
    f.setMode('corsair', 'limited');
    const history = f.worker.queueDiscovery(
      'customer',
      'corsair',
      { scheduled: true },
      'automatic',
    );
    await f.worker.run(history);
    f.setMode('corsair', 'ok');
    await drain(f);
    assert.equal(f.store.get('job', history.id).status, 'succeeded');
    f.advance(20 * 3600000);
    const host = f.store.get('job', history.id).retry.host;
    f.upstream.hold(host, 3600000, { code: 'UPSTREAM_HTTP', httpStatus: 429 });
    const job = f.worker.queueDiscovery('customer', 'corsair', { scheduled }, 'operator');
    const start = f.now();
    f.calls.length = 0;
    await drain(f, () =>
      f.upstream.hold(host, 3600000, { code: 'UPSTREAM_HTTP', httpStatus: 429 }),
    );
    const failed = f.store.get('job', job.id);
    assert.equal(
      f.now() - start,
      5 * (3600000 + 1),
      'the fifth pickup sees a hold beyond the deadline and exhausts immediately',
    );
    assert.equal(f.calls.length, 0);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.retry.state, 'exhausted');
    assert.equal(failed.retry.attempts, 0, 'pickup holds and R2 do not spend attempts');
    assert.equal(failed.sourceReadFailed, false);
    assert.equal(failed.sourceDeferred, true);
    assert.equal(failed.sourceIssueId, 'customer:corsair');
    assert.equal(failed.sourceFailure.class, 'rate-limited');
    assert.equal(failed.sourceFailure.host, host);
    assert.equal(jobNeedsAttention(failed), false);
    assert.doesNotMatch(failed.error, /Waiting to retry/);
    assert.match(failed.error, /stayed paused.*whole retry window.*Check now/i);
    const issue = f.store.get('sourceIssue', failed.sourceIssueId);
    assert.equal(issue.occurrences, 1);
    assert.equal(issue.scheduledOccurrences, scheduled ? 1 : 0);
    assert.equal(sourceIssueVisible(issue, f.now()), false);
    assert.equal(sourceIssueVisible(issue, Date.parse(issue.lastSuccessAt) + 72 * 3600000), true);
    for (let i = 0; i < 3; i++) await f.heal();
    assert.equal(f.store.get('sourceIssue', issue.id).occurrences, 1);
    f.advance(day);
    f.upstream.origins.clear();
    const ok = f.worker.queueDiscovery('customer', 'corsair', { scheduled: true }, 'automatic');
    await f.worker.run(pick(f));
    assert.equal(f.store.get('job', ok.id).status, 'succeeded');
    assert.equal(f.store.get('job', job.id).recoveryReason, 'laterSuccess');
    // Re-open the terminal snapshot to exercise heal independently of the worker transition.
    f.store.put('job', failed);
    await f.heal();
    assert.equal(f.store.get('job', job.id).status, 'recovered');
    assert.equal(f.store.get('job', job.id).recoveryReason, 'laterSuccess');
    assert.equal(f.store.get('sourceIssue', issue.id), null);
  });

test('FIX6 s5 shared eight-hour connection outage recovers all four profiles, including the deferred-only fourth', async (t) => {
  const f = lifecycleFixture(t);
  for (const id of ['a', 'b', 'c', 'd']) {
    f.add(id);
    f.setMode(id, 'limited');
    const history = f.worker.queueDiscovery('customer', id, { scheduled: true }, 'automatic');
    await f.worker.run(history);
    f.setMode(id, 'ok');
    await drain(f);
  }
  f.advance(20 * 3600000);
  f.upstream.origins.clear();
  const jobs = ['a', 'b', 'c', 'd'].map((id) => {
    f.setMode(id, 'network');
    return f.worker.queueDiscovery('customer', id, { scheduled: true }, 'automatic');
  });
  await drain(f);
  for (const job of jobs) {
    const failed = f.store.get('job', job.id);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.sourceIssueId, 'customer:' + job.payload.recipeId);
    assert.equal(jobNeedsAttention(failed), false);
    assert.equal(f.store.get('sourceIssue', failed.sourceIssueId).occurrences, 1);
  }
  assert.equal(f.store.get('job', jobs[3].id).sourceReadFailed, false);
  f.advance(day);
  f.upstream.origins.clear();
  for (const id of ['a', 'b', 'c', 'd']) {
    f.setMode(id, 'ok');
    f.worker.queueDiscovery('customer', id, { scheduled: true }, 'automatic');
  }
  await drain(f);
  for (let i = 0; i < 3; i++) await f.heal();
  for (const job of jobs) {
    assert.equal(f.store.get('job', job.id).status, 'recovered');
    assert.equal(f.store.get('job', job.id).recoveryReason, 'laterSuccess');
  }
});

for (const precheck of [false, true])
  test(`FIX6 s7 trailing ${precheck ? 'worker' : 'client'} deferrals preserve the last real GitHub 403 and count one exhausted check`, async (t) => {
    const f = lifecycleFixture(t),
      key = Buffer.alloc(32, 6);
    const github = new GitHubReleases(f.store, key, f.dir, { upstream: f.upstream, now: f.now });
    f.worker.github = github;
    let limited = true;
    f.upstream.fetch = async () =>
      limited
        ? new Response('{}', {
            status: 403,
            headers: {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(Math.ceil((f.now() + 1) / 3600000) * 3600),
            },
          })
        : new Response('{}');
    const recipe = f.store.put('recipe', {
      id: 'r1',
      tenantId: 'customer',
      name: 'GitHub',
      source: 'github',
      githubRepository: 'vendor/app',
      githubConnectionId: 'connection',
      architecture: 'x64',
      filters: {},
    });
    f.store.put('githubConnection', {
      id: 'connection',
      tenantId: 'customer',
      repository: 'vendor/app',
      tokenEncrypted: encrypt('fixture_token', key),
    });
    github.discover = async (tenantId, recipe) => {
      await github.json(
        'https://api.github.com/repos/vendor/app/releases/latest',
        github.credentials(tenantId, recipe),
        `${tenantId}:${recipe.githubConnectionId}`,
      );
      return {
        source: 'github',
        version: '1.0.0',
        type: 'exe',
        architecture: 'x64',
        uri: 'https://example.test/setup.exe',
      };
    };
    if (!precheck) f.worker.github = { discover: github.discover.bind(github) };
    const job = f.worker.queueDiscovery('customer', recipe.id, { scheduled: true }, 'automatic');
    await f.worker.run(job);
    const real = f.store.get('job', job.id).sourceFailure;
    assert.equal(real.httpStatus, 403);
    // A second profile refreshes this credential's reset window just before each due attempt.
    await drain(f, () => {
      const state = f.upstream.state('api.github.com');
      for (const hold of state.holds.values()) hold.until = f.now() + 3600000;
    });
    const failed = f.store.get('job', job.id);
    assert.deepEqual(failed.sourceFailure, real);
    assert.equal(failed.sourceReadFailed, true);
    assert.equal(failed.sourceIssueId, 'customer:r1');
    assert.equal(f.store.get('sourceIssue', 'customer:r1').occurrences, 1);
    assert.equal(failed.retry.attempts, precheck ? 1 : 4);
    assert.doesNotMatch(failed.error, /Waiting to retry/);
    limited = false;
    f.advance(day);
    f.upstream.origins.clear();
    f.worker.queueDiscovery('customer', recipe.id, { scheduled: true }, 'automatic');
    await drain(f);
    await f.heal();
    assert.equal(f.store.get('job', job.id).recoveryReason, 'laterSuccess');
  });

for (const dismissed of [false, true])
  test(`FIX6 standing ${dismissed ? 'dismissed' : 'open'} decision clears an unowned deferred exhaustion by laterRead in worker and heal`, async (t) => {
    const f = fixture0451(t, 'decision', { jobs: false });
    if (dismissed)
      f.store.put('sourceIssue', {
        ...f.store.get('sourceIssue', 'customer:greenshot'),
        dismissedAt: new Date(f.now()).toISOString(),
      });
    const decision = f.store.get('sourceIssue', 'customer:greenshot');
    f.worker.upstream.hold('metadata.example.test', 3600000, {
      code: 'UPSTREAM_HTTP',
      httpStatus: 429,
    });
    f.worker.catalogue.discover = () =>
      f.worker.upstream.read('https://metadata.example.test/manifest');
    const job = f.worker.queueDiscovery('customer', f.recipe.id, {}, 'operator');
    await f.worker.run(pick(f));
    f.advance(6 * 3600000 + 1);
    // The no-read exhaustion fixture requires a hold still active at pickup.
    f.worker.upstream.hold('metadata.example.test', 3600000, {
      code: 'UPSTREAM_HTTP',
      httpStatus: 429,
    });
    await f.worker.run(pick(f));
    const failed = f.store.get('job', job.id);
    assert.equal(failed.sourceDeferred, true);
    assert.equal(failed.sourceIssueId, undefined);
    assert.equal(jobNeedsAttention(failed), true);
    f.worker.catalogue.discover = async () => {
      throw f.failure();
    };
    f.advance(day);
    f.worker.queueDiscovery('customer', f.recipe.id, { scheduled: true }, 'automatic');
    await f.worker.run(pick(f));
    assert.equal(f.store.get('job', job.id).recoveryReason, 'laterRead');
    // Unchanged scheduled decisions are removed; a manual decision read retains heal's proof.
    f.worker.queueDiscovery('customer', f.recipe.id, {}, 'operator');
    await f.worker.run(pick(f));
    f.store.put('job', failed);
    await f.heal();
    assert.equal(f.store.get('job', job.id).recoveryReason, 'laterRead');
    const after = f.store.get('sourceIssue', decision.id);
    assert.equal(after.fingerprint, decision.fingerprint);
    assert.equal(after.dismissedAt, decision.dismissedAt);
  });

test('FIX6 deferred exhaustion is superseded by an obsolete discovery key in real heal', async (t) => {
  const f = lifecycleFixture(t),
    recipe = f.add('obsolete');
  f.upstream.hold('metadata.example.test', 3600000, { code: 'UPSTREAM_HTTP', httpStatus: 429 });
  f.worker.catalogue.discover = () => f.upstream.read('https://metadata.example.test/manifest');
  const job = f.worker.queueDiscovery('customer', recipe.id, {}, 'operator');
  await f.worker.run(pick(f));
  f.advance(6 * 3600000 + 1);
  f.upstream.hold('metadata.example.test', 3600000, { code: 'UPSTREAM_HTTP', httpStatus: 429 });
  await f.worker.run(pick(f));
  assert.equal(f.store.get('job', job.id).sourceDeferred, true);
  const changed = f.store.put('recipe', { ...recipe, filters: { installerType: 'msi' } });
  assert.notEqual(discoveryKey(changed), discoveryKey(recipe));
  await f.heal();
  assert.equal(f.store.get('job', job.id).recoveryReason, 'configurationChanged');
  assert.equal(
    new Attention(f.store, { now: f.now })
      .forTenant('customer')
      .some((item) => item.kind === 'job'),
    false,
  );
});

for (const standing of [false, true])
  test(`FIX6 scoped 403 deferral-only deadline retains rate-limit facts ${standing ? 'and a dismissed decision' : 'and delayed visibility'}`, async (t) => {
    const f = lifecycleFixture(t),
      key = Buffer.alloc(32, 8);
    const github = new GitHubReleases(f.store, key, f.dir, { upstream: f.upstream, now: f.now });
    f.worker.github = github;
    const recipe = f.store.put('recipe', {
      id: 'quota',
      tenantId: 'customer',
      name: 'GitHub',
      source: 'github',
      githubRepository: 'vendor/app',
      githubConnectionId: 'quota-connection',
      architecture: 'x64',
      filters: {},
    });
    f.store.put('githubConnection', {
      id: recipe.githubConnectionId,
      tenantId: 'customer',
      repository: 'vendor/app',
      tokenEncrypted: encrypt('quota_fixture_token', key),
    });
    f.store.put('job', {
      id: 'quota-history',
      tenantId: 'customer',
      kind: 'discover',
      status: 'succeeded',
      payload: { recipeId: recipe.id, discoveryKey: discoveryKey(recipe) },
      retry: { state: 'recovered', host: 'api.github.com' },
    });
    const decisionError = () =>
      new SourceFailureError('Choose an installer', {
        code: 'NO_COMPATIBLE_VARIANT',
        sourceEvidence: { variants: [{ type: 'exe', architecture: 'x64' }] },
      });
    if (standing) {
      recordSourceIssue(f.store, 'customer', recipe.id, decisionError());
      f.store.put('sourceIssue', {
        ...f.store.get('sourceIssue', 'customer:quota'),
        dismissedAt: new Date(f.now()).toISOString(),
      });
    }
    const decision = f.store.get('sourceIssue', 'customer:quota');
    f.upstream.fetch = async () =>
      new Response('{}', {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String((f.now() + 3600000) / 1000),
        },
      });
    await assert.rejects(
      github.json(
        'https://api.github.com/repos/vendor/app',
        github.credentials('customer', recipe),
        `customer:${recipe.githubConnectionId}`,
      ),
      { httpStatus: 403 },
    );
    const job = f.worker.queueDiscovery('customer', recipe.id, {}, 'operator');
    assert.equal(job.retry.class, 'rate-limited');
    f.advance(6 * 3600000 + 1);
    // Renew the credential's quota hold rather than treating an expired hold as active.
    await assert.rejects(
      github.json(
        'https://api.github.com/repos/vendor/app',
        github.credentials('customer', recipe),
        `customer:${recipe.githubConnectionId}`,
      ),
      { httpStatus: 403 },
    );
    await f.worker.run(pick(f));
    const failed = f.store.get('job', job.id);
    assert.equal(failed.sourceFailure.class, 'rate-limited');
    assert.equal(failed.retry.class, 'rate-limited');
    assert.equal(failed.sourceReadFailed, false);
    assert.equal(failed.sourceIssueId, standing ? undefined : 'customer:quota');
    if (standing) assert.deepEqual(f.store.get('sourceIssue', decision.id), decision);
    else
      assert.equal(
        sourceIssueVisible(f.store.get('sourceIssue', 'customer:quota'), f.now()),
        false,
      );
    await f.heal();
    assert.equal(f.store.get('job', job.id).sourceFailure.class, 'rate-limited');
    github.discover = async () => {
      throw decisionError();
    };
    f.advance(day);
    f.worker.queueDiscovery('customer', recipe.id, {}, 'operator');
    await f.worker.run(pick(f));
    assert.equal(f.store.get('job', job.id).recoveryReason, 'laterRead');
    if (standing) {
      f.store.put('job', failed);
      await f.heal();
      assert.equal(f.store.get('job', job.id).recoveryReason, 'laterRead');
    }
  });
