import { contentFingerprintNormalizationVersion } from '../server/content-artifacts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ContentRefresh } from '../server/content-refresh.js';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';
import { ContentRefreshPolicy } from '../server/content-refresh-policy.js';
import { liveFixFixture } from './update-health-fixes-safety-fixture.js';

const facts = (detection) => ({
  schema: 1,
  normalizationVersion: contentFingerprintNormalizationVersion,
  detection,
  requirement: 'r',
  requirementProperties: 'rp',
  commands: 'c',
  updateCommands: 'uc',
  payload: 'p',
  payloadExceptDetection: 'p',
  cosmetic: 'i',
});

async function wired(t) {
  const f = await liveFixFixture(t);
  const model = new ContentRefresh(f.store, f.worker, {
    now: f.now,
    measure: async (_root, payload) =>
      facts(payload.build.id === f.old.id ? 'old-detection' : 'new-detection'),
  });
  const refresh = new ContentRefreshRevisions(f.store, f.worker, model, f.service);
  const policy = new ContentRefreshPolicy(f.store, f.worker, model, refresh);
  f.worker.contentRefresh = model;
  f.worker.contentRefreshRevisions = refresh;
  f.worker.contentRefreshPolicy = policy;
  f.health.contentRefresh = model;
  return { f, model, policy };
}

async function pairedPublications(t, { behind = true, version, otherRecipe = false } = {}) {
  const { f, model, policy } = await wired(t);
  const recipe = otherRecipe
    ? f.store.put('recipe', {
        ...f.recipe,
        id: 'other-recipe',
        name: 'Other application',
        evergreenName: 'OtherFixtureApplication',
      })
    : f.recipe;
  const updateBuild = f.store.put('build', {
    ...f.store.get('build', f.old.id),
    id: 'update-only-build',
    recipeId: recipe.id,
    recipe,
    release: { ...f.release, version: version || f.publication.version },
  });
  const install = f.store.put('publication', { ...f.publication, updatesOnly: false });
  const updateApp = f.graph.add(f.tenant.id, 'update-only-app', recipe.name);
  const update = f.store.put('publication', {
    ...f.publication,
    id: 'update-only-publication',
    appId: updateApp.id,
    recipeId: recipe.id,
    buildId: updateBuild.id,
    version: updateBuild.release.version,
    updatesOnly: true,
  });
  model.measure = async (_root, input) =>
    facts(
      behind && input.mode === 'measure' && input.build.id === updateBuild.id
        ? 'old-detection'
        : 'new-detection',
    );
  return { f, model, policy, install, update };
}

test('current Install and behind Update-only defer proposals and attach the Update-only assessment', async (t) => {
  const { f, model, policy, install, update } = await pairedPublications(t);
  await model.tick();
  const rows = model.rows(f.tenant);
  assert.equal(rows.find((row) => row.publicationId === install.id).state, 'current');
  assert.equal(rows.find((row) => row.publicationId === update.id).state, 'behind');
  assert.equal(f.fixes.eligibility(f.tenant, f.issue).reason, 'published-detection-behind');
  assert.throws(
    () => f.fixes.propose(f.tenant, f.issue.id, 'operator'),
    /published-detection-behind/,
  );
  await f.fixes.tick();
  assert.equal(f.store.all('updateHealthFix', f.tenant.id).length, 0);
  const assessment = f.health.issues(f.tenant)[0].contentRefresh;
  assert.equal(assessment.publicationId, update.id);
  assert.equal(assessment.kind, 'Update-only');
  assert.equal(
    policy.issueNeedsRefresh(f.tenant, { ...f.issue, version: 'another-version' }),
    true,
  );
  assert.equal(policy.issueNeedsRefresh(f.tenant, { ...f.issue, class: 'installer' }), false);
});

test('a queued Install fix is refused and retired when the Update-only detection is behind', async (t) => {
  const { f, model } = await pairedPublications(t);
  await f.fixes.tick();
  const fix = f.store.all('updateHealthFix', f.tenant.id)[0];
  assert.equal(fix.autoApproved, true);
  assert.ok(fix.publishJobId);
  await model.tick();
  assert.deepEqual(f.fixes.executionGuard(f.tenant, fix, 'publishing'), {
    status: 'superseded',
    reason: 'published-detection-behind',
  });
  assert.throws(() => f.fixes.assertPublishingAllowed(f.tenant.id, f.issue.appId, f.recipe.id), {
    code: 'UPDATE_HEALTH_PUBLISHED_DETECTION_BEHIND',
    message: /Review the published content refresh/,
  });
  await f.worker.run(f.store.get('job', fix.publishJobId));
  const job = f.store.get('job', fix.publishJobId);
  assert.notEqual(job.status, 'succeeded');
  assert.match(String(job.error), /Review the published content refresh/);
  await f.fixes.tick();
  const stopped = f.store.get('updateHealthFix', fix.id, f.tenant.id);
  assert.ok(['superseded', 'failed'].includes(stopped.status), stopped.status);
  assert.equal(stopped.blockedReason, 'published-detection-behind');
  assert.equal(f.graph.writes.length, 0);
});

for (const [name, options] of [
  ['both publication kinds are current', { behind: false }],
  ['only another version of the recipe is behind', { version: '0.9.0' }],
  ['only another recipe is behind', { otherRecipe: true }],
]) {
  test(`the fix still proposes when ${name}`, async (t) => {
    const { f, model, policy, install, update } = await pairedPublications(t, options);
    await model.tick();
    const rows = model.rows(f.tenant);
    assert.equal(rows.find((row) => row.publicationId === install.id).state, 'current');
    assert.equal(
      rows.find((row) => row.publicationId === update.id).state,
      options.behind === false ? 'current' : 'behind',
    );
    assert.equal(policy.issueNeedsRefresh(f.tenant, f.issue), false);
    assert.equal(f.fixes.eligibility(f.tenant, f.issue).eligible, true);
    assert.equal(f.health.issues(f.tenant)[0].contentRefresh, null);
    const fix = f.fixes.propose(f.tenant, f.issue.id, 'operator');
    assert.equal(fix.kind, 'rebuild-republish');
    assert.equal(f.store.all('updateHealthFix', f.tenant.id).length, 1);
  });
}

test('a missing issue publication falls back to its version without widening the recipe scope', async (t) => {
  const { f, model, policy, update } = await pairedPublications(t);
  await model.tick();
  const missing = { ...f.issue, publicationId: 'missing-publication' };
  assert.equal(policy.issueNeedsRefresh(f.tenant, missing), true);
  f.store.put('updateHealthIssue', missing);
  assert.equal(f.health.issues(f.tenant)[0].contentRefresh.publicationId, update.id);
  assert.equal(policy.issueNeedsRefresh(f.tenant, { ...missing, version: undefined }), false);
  assert.equal(policy.issueNeedsRefresh(f.tenant, { ...missing, version: '0.9.0' }), false);
  assert.equal(
    policy.issueNeedsRefresh(f.tenant, { ...missing, recipeId: 'another-recipe' }),
    false,
  );
});

test('a fix queued before the content assessment cannot replace content once catalogue lag is confirmed', async (t) => {
  const { f, model } = await wired(t);
  // Same order as Worker.controlTick on startup: the fix is approved and its publish job queued
  // before the content assessment has looked at this publication.
  await f.fixes.tick();
  const fix = f.store.all('updateHealthFix', f.tenant.id)[0];
  assert.equal(fix.autoApproved, true);
  assert.ok(fix.publishJobId);
  await model.tick();
  assert.equal(f.fixes.eligibility(f.tenant, f.issue).reason, 'published-detection-behind');
  const job = f.store.get('job', fix.publishJobId);
  await f.worker.run(job);
  assert.equal(f.graph.writes.length, 0, 'no content write without the reviewed refresh');
  const after = f.store.get('job', job.id);
  assert.notEqual(after.status, 'succeeded');
  assert.match(String(after.error), /Review the published content refresh/);
  // The fix is retired with the same reason instead of staying active.
  await f.fixes.tick();
  const stopped = f.store.get('updateHealthFix', fix.id, f.tenant.id);
  assert.ok(['superseded', 'failed'].includes(stopped.status), stopped.status);
  assert.equal(f.graph.writes.length, 0);
});

test('without catalogue lag the same queued fix still publishes', async (t) => {
  const f = await liveFixFixture(t);
  await f.fixes.tick();
  const fix = f.store.all('updateHealthFix', f.tenant.id)[0];
  assert.ok(fix.publishJobId);
  await f.worker.run(f.store.get('job', fix.publishJobId));
  assert.equal(f.store.get('job', fix.publishJobId).status, 'succeeded');
  assert.ok(f.graph.writes.length > 0);
});
