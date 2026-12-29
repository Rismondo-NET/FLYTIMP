import test from 'node:test';
import assert from 'node:assert/strict';
import { ContentRefresh } from '../server/content-refresh.js';
import { ContentRefreshRevisions } from '../server/content-refresh-revisions.js';
import { ContentRefreshPolicy } from '../server/content-refresh-policy.js';
import { contentFingerprintNormalizationVersion } from '../server/content-artifacts.js';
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

/** An x86 Update-only app beside the x64 Installation app that a repair would change. */
async function mixedPublications(t) {
  const pair = await pairedPublications(t);
  const { f, update } = pair;
  const previous = f.store.get('build', update.buildId);
  f.store.put('build', {
    ...previous,
    recipe: { ...previous.recipe, architecture: 'x86' },
    release: { ...previous.release, architecture: 'x86' },
  });
  assert.equal(f.recipe.architecture, 'x64');
  return pair;
}

test('behind x86 Update-only detection defers automatic x64 Installation repair at the same version', async (t) => {
  const { f, model } = await mixedPublications(t);
  await model.tick();
  const eligibility = f.fixes.eligibility(f.tenant, f.issue);
  await f.fixes.tick();
  assert.deepEqual(
    [
      eligibility.reason,
      eligibility.autoEligible,
      f.store.all('updateHealthFix', f.tenant.id).length,
    ],
    ['published-detection-behind', false, 0],
  );
});

test('a queued x64 repair cannot activate after the x86 sibling shows obsolete detection', async (t) => {
  const { f, model, install } = await mixedPublications(t);
  await f.fixes.tick();
  const fix = f.store.all('updateHealthFix', f.tenant.id)[0];
  assert.ok(fix.autoApproved && fix.publishJobId);
  await model.tick();
  await f.worker.run(f.store.get('job', fix.publishJobId));
  const result = f.store.get('job', fix.publishJobId);
  assert.deepEqual(
    [
      result.status,
      f.graph.writes.length,
      f.store.get('publication', install.id).buildId === install.buildId,
    ],
    ['failed', 0, true],
  );
  assert.match(String(result.error), /Review the published content refresh/);
});
