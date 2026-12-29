import { contentFingerprintNormalizationVersion } from '../server/content-artifacts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { effectiveRunningApp, runningAppCodeDefaults } from '../server/running-app-defaults.js';
import {
  runningAppBuildPayload,
  saveRunningAppSettings,
  dismissRunningAppNotice,
} from '../server/running-app-settings.js';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { PackageRevisions } from '../server/package-revisions.js';
import { ContentRefresh } from '../server/content-refresh.js';
import { defaults, recipeSchema, discoveryKey } from '../server/domain.js';
import {
  buildKey,
  buildKeyInputs,
  buildKeySourceFiles,
  hash,
  fileHash,
  scopedBuildKeyVersion,
  updateMarkerId,
} from '../server/reuse.js';
import { tempDir } from './temp.js';
import { Readiness } from '../server/readiness.js';
import { fixEligibility, UpdateHealthFixes } from '../server/update-health-fixes.js';
import { effectiveUpdateHealthSettings } from '../server/update-health-settings.js';
const now = () => Date.parse('2026-10-15T12:00:00Z');
const catalogue = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'));
function fixture(t) {
  const dataDir = tempDir('running-build-');
  const store = new Store(join(dataDir, 'db.sqlite'), { now });
  t.after(() => store.close());
  const tenant = store.put('tenant', { id: 'customer', settings: defaults });
  const recipe = store.put('recipe', {
    ...recipeSchema.parse(catalogue[0]),
    id: 'recipe',
    tenantId: tenant.id,
  });
  const release = store.put('release', {
    id: tenant.id + ':recipe',
    tenantId: tenant.id,
    recipeId: recipe.id,
    version: '2',
    type: 'msi',
    architecture: recipe.architecture,
    discoveryKey: discoveryKey(recipe),
    uri: 'https://example.invalid/setup.exe',
  });
  const worker = new Worker(
    store,
    {
      request: () => {
        throw Error('No network');
      },
    },
    resolve('.'),
    dataDir,
    undefined,
    { now },
  );
  return {
    store,
    tenant,
    recipe,
    release,
    worker,
    payload: { recipe, release, settings: defaults, recipeId: recipe.id },
  };
}
test('every catalogue recipe resolves install/update policy, exclusions and explicit policy without broadening names', () => {
  assert.ok(catalogue.length > 0);
  for (const raw of catalogue) {
    const recipe = recipeSchema.parse(raw),
      before = structuredClone(recipe);
    const resolved = effectiveRunningApp(recipe, undefined, defaults);
    if (
      !recipe.runningApp.enabled &&
      recipe.installContext !== 'user' &&
      recipe.runningAppDefault !== 'off'
    ) {
      for (const action of ['install', 'update']) {
        assert.equal(resolved.recipe.runningApp[action].behavior, 'prompt', recipe.name);
        assert.equal(resolved.recipe.runningApp[action].timeoutAction, 'retry', recipe.name);
      }
      assert.equal(resolved.recipe.runningApp.discoverFromInstallLocation, true, recipe.name);
      assert.deepEqual(
        resolved.recipe.runningApp.processes,
        [],
        'default must not activate dormant names',
      );
      assert.equal(
        resolved.recipe.runningApp.uninstall.behavior,
        'proceed',
        'uninstall is not gated',
      );
    }
    const user = { ...recipe, installContext: 'user' };
    assert.deepEqual(
      effectiveRunningApp(user, undefined, defaults).recipe,
      user,
      'Current user unchanged',
    );
    const explicit = {
      ...recipe,
      runningApp: {
        ...resolved.recipe.runningApp,
        enabled: true,
        discoverFromInstallLocation: true,
      },
    };
    assert.deepEqual(
      effectiveRunningApp(explicit, { mode: 'wait' }, defaults).recipe,
      explicit,
      'explicit policy unchanged',
    );
    assert.deepEqual(recipe, before, 'catalogue recipe not rewritten');
  }
});
test('build keys, rebuilt revisions and expected fingerprints follow resolved policy, excluding irrelevant settings', async (t) => {
  const f = fixture(t),
    inputs = { runtime: {}, sources: [] };
  const first = f.worker.currentBuildPayload(f.payload, inputs, f.tenant.id);
  const revisions = new PackageRevisions(f.store, f.worker);
  const before = revisions.rebuildPreview(f.tenant, f.recipe.id);
  const save = (mode, extra = {}) =>
    saveRunningAppSettings(
      f.store,
      f.tenant,
      {
        revision: f.store.get('runningAppPolicy', f.tenant.id)?.revision || 0,
        expectedDirectoryId: '',
        setting: { ...runningAppCodeDefaults, mode, ...extra },
      },
      'admin',
    );
  save('wait');
  const wait = f.worker.currentBuildPayload(first, inputs, f.tenant.id);
  assert.notEqual(
    first.buildKey,
    wait.buildKey,
    'resolved policy changes build key, including queued jobs',
  );
  assert.equal(wait.recipe.runningApp.update.behavior, 'skip', 'queued policy re-resolves');
  assert.equal(wait.settings.deployMode, 'Silent', 'queued UI re-resolves');
  assert.notEqual(
    before.revision,
    revisions.rebuildPreview(f.tenant, f.recipe.id).revision,
    'setting invalidates rebuild review',
  );
  save('wait', { alertAfterDays: 30 });
  assert.equal(
    f.worker.currentBuildPayload(f.payload, inputs, f.tenant.id).buildKey,
    wait.buildKey,
    'alert threshold is irrelevant to payload',
  );
  f.store.put('updateHealthPolicy', { id: f.tenant.id, tenantId: f.tenant.id, fixWorkflow: 'off' });
  assert.equal(
    f.worker.currentBuildPayload(f.payload, inputs, f.tenant.id).buildKey,
    wait.buildKey,
    'fix workflow is irrelevant to payload',
  );
  assert.deepEqual(f.store.get('recipe', f.recipe.id), f.recipe, 'saved recipe remains authored');
  const published = f.store.put('build', {
    id: 'old',
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    recipe: f.recipe,
    settings: defaults,
    release: f.release,
    contentFingerprints: {
      schema: 1,
      normalizationVersion: contentFingerprintNormalizationVersion,
      detection: 'd',
      requirement: 'r',
      requirementProperties: 'rp',
      commands: 'c',
      updateCommands: 'uc',
      payload: 'old',
      cosmetic: 'cosmetic',
    },
  });
  let measured;
  const model = new ContentRefresh(f.store, f.worker, {
    now,
    measure: async (_root, input) => {
      measured = input;
      return {
        ...published.contentFingerprints,
        payload: hash({ recipe: input.recipe, settings: input.settings }),
      };
    },
  });
  const pub = f.store.put('publication', {
    id: 'pub',
    tenantId: f.tenant.id,
    appId: 'app',
    recipeId: f.recipe.id,
    buildId: published.id,
    version: '2',
  });
  const assessment = await model.assess(f.tenant, pub, inputs);
  assert.equal(
    assessment.inputs,
    hash({ recipe: wait.recipe, settings: wait.settings }),
    'assessment input hash uses resolved recipe and settings',
  );
  assert.deepEqual(measured.recipe, wait.recipe, 'expected content equals build recipe');
  assert.deepEqual(measured.settings, wait.settings, 'expected content equals build settings');
  assert.equal(
    assessment.expectedBuildKey,
    wait.buildKey,
    'fingerprint assessment key includes resolved policy',
  );
  assert.ok(
    assessment.reasons.includes('payload'),
    'resolved policy changes expected payload fingerprint',
  );
  assert.equal(
    buildKey(resolve('.'), runningAppBuildPayload(f.store, f.tenant, f.payload), inputs),
    wait.buildKey,
  );
  let output;
  f.worker.runner = async (_root, action, payload) => {
    assert.equal(action, 'Build');
    output = payload;
    return { updatesSupported: true };
  };
  const job = f.worker.enqueue('build', f.tenant.id, f.payload, 'operator');
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'succeeded', 'resolved package build completes');
  assert.ok(
    f.store.get('build', job.id).runningAppDefaultInputs,
    'build retains inherited-policy provenance for transfer',
  );
  assert.deepEqual(output.recipe, measured.recipe, 'actual Build receives expected-content recipe');
  assert.deepEqual(
    output.settings,
    measured.settings,
    'actual Build receives expected-content settings',
  );
});

test('review 5: an unconfigured upgrade invalidates old content and readiness, rebuilds subscriptions and enables existing detection-fix policy', async (t) => {
  const f = fixture(t),
    tenant = f.store.put('tenant', { ...f.tenant, directoryId: 'directory' });
  const digest = 'A'.repeat(64);
  const old = f.store.put('build', {
    ...f.payload,
    id: 'old-wave',
    tenantId: tenant.id,
    recipeId: f.recipe.id,
    buildKey: buildKey(f.worker.root, f.payload),
    runtime: { psadt: '4.1.8' },
    installerSha256: digest,
    packageSha256: digest,
    detectionSha256: digest,
    requirementSha256: digest,
    generatedScripts: [{ path: 'Invoke-AppDeployToolkit.ps1', sha256: digest }],
  });
  const revisions = new PackageRevisions(f.store, f.worker);
  saveRunningAppSettings(
    f.store,
    tenant,
    {
      revision: 0,
      expectedDirectoryId: tenant.directoryId,
      setting: { ...runningAppCodeDefaults, mode: 'off' },
    },
    'admin',
  );
  const before = revisions.rebuildPreview(tenant, f.recipe.id);
  assert.equal(before.current, true, 'legacy unchanged package is current with default off');
  const publication = {
    id: 'pub',
    tenantId: tenant.id,
    appId: 'app',
    buildId: old.id,
    recipeId: f.recipe.id,
    version: '2',
  };
  const issue = {
    status: 'open',
    directoryId: tenant.directoryId,
    appId: 'app',
    recipeId: f.recipe.id,
    version: '2',
    class: 'detection',
    deviceCount: 1,
    evidenceAt: new Date(now()).toISOString(),
  };
  const fixes = new UpdateHealthFixes(f.store, {
    worker: f.worker,
    packageRevisions: revisions,
    updateHealth: {},
    now,
  });
  const eligibility = (preview) =>
    fixEligibility(tenant, issue, {
      settings: effectiveUpdateHealthSettings(f.store, tenant),
      publication,
      recipe: f.recipe,
      latestBuild: old,
      publishedBuild: old,
      rebuildPreview: preview,
      runningAppNoticeHold: fixes.runningAppNoticeHold(tenant, f.recipe, old),
      policy: { mode: 'current', targetInScope: true },
      now: now(),
      appliedFixes: [],
    });
  assert.equal(eligibility(before).reason, 'package-current');
  assert.equal(effectiveUpdateHealthSettings(f.store, tenant).fixWorkflow, 'auto-apply');
  f.store.remove('runningAppPolicy', tenant.id);
  const after = revisions.rebuildPreview(tenant, f.recipe.id);
  assert.equal(after.current, false, 'code default alone marks legacy package stale');
  assert.equal(
    eligibility(after).autoEligible,
    false,
    'unacknowledged default-only change requires manual approval',
  );
  assert.equal(eligibility(after).eligible, true, 'manual approval remains available');
  assert.match(eligibility(after).autoReason, /Running applications.*notice/i);
  assert.deepEqual(eligibility(after).plan.steps, ['rebuild', 'publish']);
  const historicalInputs = buildKeyInputs(f.worker.root);
  historicalInputs.sources[buildKeySourceFiles.indexOf('powershell/Detection.ps1')] +=
    '\n# historical detection generator';
  assert.equal(
    fixes.runningAppNoticeHold(tenant, f.recipe, {
      ...old,
      buildKey: buildKey(f.worker.root, f.payload, historicalInputs),
    }),
    false,
    'real historical generator inputs prevent default-only classification',
  );
  assert.equal(
    fixes.runningAppNoticeHold(tenant, { ...f.recipe, runningAppDefault: 'off' }, old),
    false,
    'recipe opt-out never holds',
  );
  assert.equal(
    fixes.runningAppNoticeHold(
      tenant,
      {
        ...f.recipe,
        runningApp: effectiveRunningApp(f.recipe, undefined, defaults).recipe.runningApp,
      },
      old,
    ),
    false,
    'explicit recipe policy never holds',
  );
  assert.equal(
    fixes.runningAppNoticeHold(tenant, { ...f.recipe, installArgs: '/changed' }, old),
    false,
    'other recipe changes are never treated as default-only',
  );
  dismissRunningAppNotice(f.store, tenant, 'admin');
  assert.equal(eligibility(after).autoEligible, true, 'dismissal restores normal automation');
  f.store.remove('runningAppPolicy', tenant.id);
  saveRunningAppSettings(
    f.store,
    tenant,
    {
      revision: 0,
      expectedDirectoryId: tenant.directoryId,
      setting: { ...runningAppCodeDefaults },
    },
    'admin',
  );
  assert.equal(
    eligibility(after).autoEligible,
    true,
    'saved customer setting restores normal automation',
  );
  assert.ok(
    new Readiness(f.store, f.worker.root, {})
      .status(old)
      .invalidation.includes('Recipe revision changed'),
    'old validation evidence is invalidated',
  );
  f.store.put('subscription', {
    id: 'auto-build',
    tenantId: tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: false,
  });
  f.worker.runner = async () => f.release;
  const discovery = f.worker.enqueue(
    'discover',
    tenant.id,
    {
      recipeId: f.recipe.id,
      recipe: f.recipe,
    },
    'operator',
  );
  await f.worker.run(discovery);
  assert.equal(f.store.get('job', discovery.id).status, 'succeeded');
  const queued = f.store
    .all('job', tenant.id)
    .find((j) => j.kind === 'build' && j.payload.automatic);
  assert.ok(queued, 'autoBuild-only subscription queues a same-version rebuild after discovery');
  assert.equal(queued.payload.release.version, old.release.version);
});

test('review 8 reuse: explicit build authority is independent of reused inherited artifact metadata', async (t) => {
  {
    const f = fixture(t);
    const inherited = f.worker.currentBuildPayload(f.payload, undefined, f.tenant.id);
    const explicit = f.store.put('recipe', {
      ...f.recipe,
      runningApp: inherited.recipe.runningApp,
    });
    const release = { ...f.release, sha256: 'A'.repeat(64) };
    const payload = { ...f.payload, release, recipe: explicit, settings: inherited.settings };
    const installer = {
      installerFacts: { type: release.type, modules: ['powershell/RunningAppPolicy.ps1'] },
      installerSha256: release.sha256,
      installerBytes: 1,
    };
    const source = {
      id: 'reused',
      tenantId: f.tenant.id,
      recipeId: f.recipe.id,
      recipe: inherited.recipe,
      settings: inherited.settings,
      release,
      ...installer,
      buildKeyVersion: scopedBuildKeyVersion,
      buildKey: buildKey(f.worker.root, { ...payload, ...installer }),
      runningAppDefaultInputs: inherited.runningAppDefaultInputs,
      updateResilience: { enabled: true, markerId: updateMarkerId(inherited.recipe) },
    };
    const dir = tempDir('running-reuse-');
    for (const part of ['package', 'detection', 'requirement', 'icon']) {
      const path = join(dir, part);
      writeFileSync(path, part);
      source[part + 'Path'] = path;
      source[part + 'Sha256'] = await fileHash(path);
    }
    f.store.put('build', source);
    f.worker.runner = async () => {
      throw Error('Expected reuse without packaging');
    };
    const job = f.worker.enqueue('build', f.tenant.id, payload, 'operator');
    await f.worker.run(job);
    const done = f.store.get('job', job.id);
    assert.equal(done.status, 'succeeded', 'valid artifact is reused');
    assert.equal(done.result.reused, true);
    const built = f.store.get('build', done.result.buildId);
    assert.equal(
      built.runningAppDefaultInputs,
      undefined,
      'explicit build does not inherit platform authority metadata',
    );
    assert.equal(
      built.runningAppPolicySource,
      'recipe',
      'new build snapshots its own explicit authority',
    );
  }
});

// Discover callers by behavior rather than freezing a hand-maintained filename list.
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.js') ? [join(dir, e.name)] : [],
  );
}

function resolvedInput(node, where, source, seen = new Set()) {
  if (!node) return false;
  if (
    ts.isCallExpression(node) &&
    ['runningAppBuildPayload', 'this.currentBuildPayload'].includes(node.expression.getText(source))
  )
    return true;
  if (ts.isBinaryExpression(node)) return resolvedInput(node.right, where, source, seen);
  if (ts.isPropertyAccessExpression(node) && ['recipe', 'settings'].includes(node.name.text))
    return resolvedInput(node.expression, where, source, seen);
  if (ts.isIdentifier(node) && !seen.has(node.text)) {
    seen = new Set([...seen, node.text]);
    let scope = where;
    while (scope && !ts.isMethodDeclaration(scope) && !ts.isFunctionDeclaration(scope))
      scope = scope.parent;
    let initializer;
    function find(n) {
      if (ts.isVariableDeclaration(n) && n.name.getText(source) === node.text)
        initializer = n.initializer;
      ts.forEachChild(n, find);
    }
    if (scope) find(scope);
    return resolvedInput(initializer, scope, source, seen);
  }
  if (ts.isObjectLiteralExpression(node)) {
    const spread = node.properties.find(ts.isSpreadAssignment);
    if (
      spread &&
      !node.properties.some((p) => ['recipe', 'settings'].includes(p.name?.getText(source)))
    )
      return resolvedInput(spread.expression, where, source, seen);
    return ['recipe', 'settings'].every((key) => {
      const field = node.properties.find((p) => p.name?.getText(source) === key);
      return (
        field &&
        resolvedInput(
          ts.isShorthandPropertyAssignment(field) ? field.name : field.initializer,
          where,
          source,
          new Set(seen),
        )
      );
    });
  }
  return false;
}
test('all production build-key and preview generation sites resolve running-application defaults', () => {
  let keys = 0,
    previews = 0,
    validity = 0,
    readiness = 0;
  for (const path of files('server')) {
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    function visit(node) {
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'hash') {
        const argument = node.arguments[0];
        const pair =
          ts.isObjectLiteralExpression(argument) &&
          ['recipe', 'settings'].every((key) =>
            argument.properties.some((p) => p.name?.getText(source) === key),
          );
        const wrapped =
          ts.isCallExpression(argument) &&
          argument.expression.getText(source) === 'runningAppBuildPayload';
        let owner = node.parent;
        while (owner && !ts.isFunctionDeclaration(owner) && !ts.isMethodDeclaration(owner))
          owner = owner.parent;
        // buildKey itself hashes its supplied payload; its callers are checked below.
        const coreKey = owner && ts.isFunctionDeclaration(owner) && owner.name?.text === 'buildKey';
        if ((pair || wrapped) && !coreKey) {
          validity++;
          assert.ok(
            resolvedInput(argument, node, source),
            `${path}: content validity hash bypasses resolver`,
          );
        }
      }
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'recipeRevision') {
        // Snapshot identities describe the stored build; live comparison calls must resolve.
        const snapshot =
          ts.isPropertyAssignment(node.parent) &&
          node.parent.name.getText(source) === 'recipeRevision';
        if (!snapshot) {
          readiness++;
          assert.ok(
            resolvedInput(node.arguments[0], node, source),
            `${path}: readiness recipe revision bypasses resolver`,
          );
        }
      }
      if (
        ts.isCallExpression(node) &&
        !path.endsWith('reuse.js') &&
        ['buildKey', 'packageRequestKey', 'currentBuildKey', 'isCurrentBuild'].includes(
          node.expression.getText(source),
        )
      ) {
        keys++;
        assert.ok(
          resolvedInput(node.arguments[1], node, source),
          `${path}: buildKey payload bypasses resolver`,
        );
      }
      if (ts.isCallExpression(node) && node.expression.getText(source) === 'revisionHash') {
        let owner = node.parent;
        while (owner && !ts.isIfStatement(owner) && !ts.isPropertyAssignment(owner))
          owner = owner.parent;
        const argument = node.arguments[0];
        const pair =
          ts.isObjectLiteralExpression(argument) &&
          ['recipe', 'settings'].every((key) =>
            argument.properties.some((property) => property.name?.getText(source) === key),
          );
        if (
          pair &&
          owner &&
          ((ts.isIfStatement(owner) &&
            owner.expression.getText(source).includes('.rebuildRevision')) ||
            (ts.isPropertyAssignment(owner) && owner.name.getText(source) === 'rebuildRevision'))
        )
          assert.ok(
            node.arguments[0].getText(source).startsWith('runningAppBuildPayload('),
            `${path}: rebuild review bypasses resolver`,
          );
      }
      if (
        ts.isPropertyAssignment(node) &&
        node.name.getText(source) === 'mode' &&
        node.initializer.getText(source) === "'preview'"
      ) {
        previews++;
        let scope = node.parent;
        while (scope && !ts.isMethodDeclaration(scope) && !ts.isFunctionDeclaration(scope))
          scope = scope.parent;
        assert.match(
          scope?.getText(source) || '',
          /runningAppBuildPayload\(/,
          `${path}: expected content bypasses resolver`,
        );
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.ok(keys >= 8, 'build-key behavior scan exercised');
  assert.ok(previews >= 1, 'expected-content behavior scan exercised');
  assert.ok(validity >= 2, 'content validity behavior scan exercised');
  assert.ok(readiness >= 1, 'readiness comparison behavior scan exercised');
});

test('review validity: resolved assessment cache stays valid until effective policy changes', async (t) => {
  const f = fixture(t),
    tenant = f.store.put('tenant', { ...f.tenant, directoryId: 'directory' });
  const fingerprints = {
    schema: 1,
    normalizationVersion: contentFingerprintNormalizationVersion,
    detection: 'd',
    requirement: 'r',
    requirementProperties: 'rp',
    commands: 'c',
    updateCommands: 'uc',
    payload: 'old',
    cosmetic: 'cosmetic',
  };
  const built = f.store.put('build', {
    ...f.payload,
    id: 'old-cache',
    tenantId: tenant.id,
    recipeId: f.recipe.id,
    contentFingerprints: fingerprints,
  });
  const pub = f.store.put('publication', {
    id: 'cache-pub',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: 'app',
    recipeId: f.recipe.id,
    buildId: built.id,
    version: '2',
  });
  const model = new ContentRefresh(f.store, f.worker, {
    now,
    measure: async () => ({ ...fingerprints, payload: 'new' }),
  });
  model.epoch = 'fixed';
  const assessment = await model.assess(tenant, pub, { runtime: {}, sources: [] });
  assert.equal(
    model.rows(tenant)[0].state,
    assessment.state,
    'resolved validity hash accepts cached assessment',
  );
  saveRunningAppSettings(
    f.store,
    tenant,
    {
      revision: 0,
      expectedDirectoryId: tenant.directoryId,
      setting: { ...runningAppCodeDefaults, mode: 'wait' },
    },
    'admin',
  );
  assert.deepEqual(
    model.rows(tenant)[0].unknown,
    ['assessment'],
    'changed effective policy invalidates cached assessment',
  );
});

test('resolved builds remain current in readiness provenance', async (t) => {
  const f = fixture(t);
  const payload = f.worker.currentBuildPayload(f.payload, undefined, f.tenant.id);
  const digest = 'A'.repeat(64);
  const build = {
    ...payload,
    id: 'built',
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    runtime: { psadt: '4.1.8' },
    installerSha256: digest,
    packageSha256: digest,
    detectionSha256: digest,
    requirementSha256: digest,
    generatedScripts: [{ path: 'Invoke-AppDeployToolkit.ps1', sha256: digest }],
  };
  const readiness = new Readiness(f.store, resolve('.'), {});
  assert.deepEqual(
    readiness.status(build).invalidation,
    [],
    'unchanged resolved build has current provenance',
  );
});
test('discovery-required rebuild keeps the resolved review after discovery', async (t) => {
  const f = fixture(t);
  f.store.remove('release', f.release.id);
  const revisions = new PackageRevisions(f.store, f.worker);
  const preview = revisions.rebuildPreview(f.tenant, f.recipe.id);
  assert.equal(preview.requiresDiscovery, true);
  const discovery = revisions.rebuild(
    f.tenant,
    f.recipe.id,
    { revision: preview.revision },
    'admin',
    'operator',
  );
  f.worker.runner = async (_root, action) => {
    assert.equal(action, 'Discover');
    return f.release;
  };
  await f.worker.run(discovery);
  const done = f.store.get('job', discovery.id);
  assert.equal(
    done.status,
    'succeeded',
    'unchanged resolved review survives discovery: ' + done.error,
  );
  assert.equal(
    f.store.get('job', done.result.buildJobId).payload.recipe.runningApp.enabled,
    true,
    'discovery queues resolved build',
  );
});

test('all catalogue source identities inherit safe defaults without saved process guesses', () => {
  let count = 0;
  // The WinGet list is not part of the source. One entry stands for its shape.
  const lists = {
    evergreen: JSON.parse(readFileSync('catalog/evergreen.json', 'utf8')).items,
    winget: [{ id: 'Fixture.Editor', name: 'Fixture Editor', publisher: 'Fixture' }],
  };
  for (const [source, entries] of Object.entries(lists)) {
    for (const entry of entries) {
      const recipe = {
        name: entry.name,
        publisher: entry.publisher,
        source,
        [source === 'evergreen' ? 'evergreenName' : 'wingetId']: entry.id,
        architecture: 'x64',
      };
      const before = structuredClone(recipe);
      const result = effectiveRunningApp(recipe, undefined, defaults);
      for (const action of ['install', 'update']) {
        assert.equal(result.recipe.runningApp[action].behavior, 'prompt', entry.id);
        assert.equal(result.recipe.runningApp[action].noUserBehavior, 'skip', entry.id);
        assert.equal(result.recipe.runningApp[action].timeoutAction, 'retry', entry.id);
      }
      assert.equal(result.recipe.runningApp.uninstall.behavior, 'proceed', entry.id);
      assert.deepEqual(result.recipe.runningApp.processes, [], entry.id);
      assert.deepEqual(
        effectiveRunningApp(result.recipe, { mode: 'wait' }, result.settings).recipe,
        result.recipe,
        'explicit policy unchanged for ' + entry.id,
      );
      assert.deepEqual(
        effectiveRunningApp({ ...recipe, runningAppDefault: 'off' }, undefined, defaults).recipe,
        { ...recipe, runningAppDefault: 'off' },
        'opt-out unchanged for ' + entry.id,
      );
      assert.deepEqual(
        effectiveRunningApp({ ...recipe, installContext: 'user' }, undefined, defaults).recipe,
        { ...recipe, installContext: 'user' },
        entry.id,
      );
      assert.deepEqual(recipe, before, entry.id);
      count++;
    }
  }
  assert.ok(count > lists.winget.length, 'source catalogue conformance covers every entry');
});

test('retained inherited jobs clear platform provenance when policy turns off', async (t) => {
  const f = fixture(t),
    inputs = { runtime: {}, sources: [] };
  const inherited = f.worker.currentBuildPayload(f.payload, inputs, f.tenant.id);
  assert.ok(inherited.runningAppDefaultInputs);
  saveRunningAppSettings(
    f.store,
    f.tenant,
    {
      revision: 0,
      expectedDirectoryId: '',
      setting: { ...runningAppCodeDefaults, mode: 'off' },
    },
    'admin',
  );
  const off = f.worker.currentBuildPayload(inherited, inputs, f.tenant.id);
  assert.equal(off.runningAppDefaultInputs, undefined);
  assert.equal(off.recipe.runningApp.enabled, false);
  assert.equal(off.settings.deployMode, f.payload.settings.deployMode);
  assert.equal(off.buildKey, buildKey(f.worker.root, f.payload, inputs));
  assert.deepEqual(f.worker.currentBuildPayload(off, inputs, f.tenant.id), off);
  assert.equal(Object.hasOwn(off, 'runningAppDefaultInputs'), false);
  f.worker.runner = async () => ({ updatesSupported: true });
  const job = f.worker.enqueue('build', f.tenant.id, inherited, 'operator');
  await f.worker.run(job);
  assert.equal(f.store.get('job', job.id).status, 'succeeded');
  const built = f.store.get('build', job.id);
  assert.equal(built.runningAppDefaultInputs, undefined);
  assert.equal(built.runningAppPolicySource, 'none');
});

test('saved inactive intervals remain saved while build keys stay stable', (t) => {
  const f = fixture(t),
    inputs = { runtime: {}, sources: [] };
  for (const mode of ['off', 'wait', 'prompt', 'prompt-close']) {
    const keys = [];
    for (const deferIntervalHours of [12, 72]) {
      saveRunningAppSettings(
        f.store,
        f.tenant,
        {
          revision: f.store.get('runningAppPolicy', f.tenant.id)?.revision || 0,
          expectedDirectoryId: '',
          setting: { ...runningAppCodeDefaults, mode, deferTimes: 0, deferIntervalHours },
          ...(mode === 'prompt-close' ? { confirmClose: true } : {}),
        },
        'admin',
      );
      assert.equal(
        f.store.get('runningAppPolicy', f.tenant.id).setting.deferIntervalHours,
        deferIntervalHours,
      );
      keys.push(f.worker.currentBuildPayload(f.payload, inputs, f.tenant.id).buildKey);
    }
    assert.equal(keys[0], keys[1], mode);
  }
});
