import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createApplication } from '../server/index.js';
import { buildIdentity, lifecycleScenarios, Readiness } from '../server/readiness.js';
import { buildKey, fileHash, scopedBuildKeyVersion } from '../server/reuse.js';
import { effectiveSettings } from '../server/profiles.js';
import { passwordHash } from '../server/security.js';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import { readinessFixture } from './readiness-fixture.js';
import { tempDir } from './temp.js';

test('bulk readiness assesses each build once and notices source changes on the next request', async () => {
  const f = await readinessFixture(),
    root = tempDir('readiness-inputs-');
  mkdirSync(join(root, 'powershell'));
  writeFileSync(join(root, 'powershell/Factory.Core.ps1'), 'original build implementation');
  try {
    f.readiness.root = root;
    const key = buildKey(root, {
      recipe: f.build.recipe,
      release: f.build.release,
      settings: f.build.settings,
    });
    for (let i = 0; i < 12; i++)
      f.store.put('build', { ...f.build, id: 'bulk-' + i, buildKey: key });
    f.store.remove('build', f.build.id);
    const original = f.readiness.status.bind(f.readiness);
    let assessments = 0;
    f.readiness.status = (...args) => {
      assessments++;
      return original(...args);
    };
    let result = f.readiness.recipeStatus(f.recipe);
    assert.equal(assessments, 12);
    assert.equal(result.staleBuilds, 0);
    assert.equal(result.packageSummary.state, 'current');
    writeFileSync(join(root, 'powershell/Factory.Core.ps1'), 'changed build implementation');
    result = f.readiness.recipeStatus(f.recipe);
    assert.equal(assessments, 24);
    assert.equal(result.staleBuilds, 12);
    assert.equal(result.packageSummary.state, 'outdated');
  } finally {
    f.store.close();
  }
});

const evidence = (b, extra = {}) => ({
  identityDigest: buildIdentity(b).digest,
  scenario: 'clean-install',
  result: 'passed',
  level: 'endpoint',
  testedAt: new Date().toISOString(),
  environment: 'SIMULATED test fixture: no endpoint executed',
  notes: 'Test-only endpoint attestation to exercise policy, not real validation.',
  ...extra,
});

test('readiness separates discovery, recipe completeness, build and endpoint scenarios; simulated/local never qualify', async () => {
  const f = await readinessFixture();
  try {
    assert.equal(f.readiness.recipeStatus(f.recipe).level, 'package-built');
    assert.equal(f.readiness.status(f.build).endpointLifecycleTested, false);
    await f.readiness.attach(f.build, evidence(f.build, { level: 'local' }), 'operator');
    await f.readiness.attach(f.build, evidence(f.build, { level: 'simulated' }), 'operator');
    assert.equal(f.readiness.status(f.build).matrix[0].result, 'missing');
    for (const scenario of lifecycleScenarios)
      await f.readiness.attach(f.build, evidence(f.build, { scenario }), 'operator');
    assert.equal(f.readiness.status(f.build).endpointLifecycleTested, true);
    await f.readiness.attach(
      f.build,
      evidence(f.build, { scenario: 'uninstall', result: 'failed' }),
      'operator',
    );
    const s = f.readiness.status(f.build);
    assert.equal(s.endpointLifecycleTested, false);
    assert.equal(s.matrix.find((s) => s.scenario === 'uninstall').result, 'failed');
    assert.equal(s.matrix.find((s) => s.scenario === 'repair').result, 'missing');
    const exe = f.store.put('recipe', {
      ...f.recipe,
      profileName: 'Incomplete EXE',
      isDefaultProfile: false,
      id: 'exe',
    });
    f.store.put('release', {
      ...f.build.release,
      id: 'local:exe',
      tenantId: 'local',
      recipeId: 'exe',
      type: 'exe',
    });
    assert.equal(f.readiness.recipeStatus(exe).recipeComplete, false);
  } finally {
    f.store.close();
  }
});

test('every exact input binds evidence; changed package, recipe, architecture, scripts, runtime and signing reject stale evidence', async () => {
  const f = await readinessFixture();
  try {
    await f.readiness.attach(f.build, evidence(f.build), 'operator');
    f.readiness.savePolicy(
      'local',
      { revision: 0, enabled: true, requiredScenarios: ['clean-install'] },
      'admin',
    );
    assert.equal(f.readiness.decision(f.build).allowed, true);
    for (const changed of [
      { installerSha256: 'B'.repeat(64) },
      { packageSha256: 'B'.repeat(64) },
      { release: { ...f.build.release, architecture: 'arm64' } },
      { generatedScripts: [{ path: 'Invoke-AppDeployToolkit.ps1', sha256: 'B'.repeat(64) }] },
      { runtime: { psadt: 'new' } },
      { codeSigning: { enabled: true, thumbprint: 'new' } },
    ])
      assert.equal(f.readiness.decision({ ...f.build, ...changed }).allowed, false);
    const edit = f.store.put('recipe', { ...f.recipe, postInstallScript: 'Write-Output changed' });
    assert.equal(f.readiness.decision(f.build).allowed, false);
    assert.ok(f.readiness.status(f.build).evidence[0].stale);
    f.store.put('recipe', { ...edit, postInstallScript: f.recipe.postInstallScript });
    const tenant = f.store.get('tenant', 'local');
    f.store.put('tenant', { ...tenant, settings: { ...tenant.settings, companyName: 'Changed' } });
    assert.match(f.readiness.status(f.build).invalidation.join(';'), /profile/);
    f.store.put('tenant', tenant);
    f.store.put('recipe', { ...f.recipe, profileSettings: { logPath: 'C:\\Different\\Logs' } });
    assert.match(f.readiness.status(f.build).invalidation.join(';'), /profile/);
    await assert.rejects(
      () =>
        f.readiness.attach(
          f.build,
          evidence(f.build, { identityDigest: '0'.repeat(64) }),
          'operator',
        ),
      /identity/,
    );
    await assert.rejects(
      () =>
        f.readiness.attach(
          f.build,
          evidence(f.build, { scenario: 'signed-execution' }),
          'operator',
        ),
      /unsigned/,
    );
    assert.equal(buildIdentity({ ...f.build, release: { ...f.build.release, type: 'zip' } }), null);
    writeFileSync(f.build.packagePath, 'tampered');
    await assert.rejects(
      () => f.readiness.attach(f.build, evidence(f.build), 'operator'),
      /integrity/,
    );
  } finally {
    f.store.close();
  }
});

test('policy defaults off, rechecks queued automatic/campaign uploads, scopes overrides and preserves unresolved uploads', async () => {
  const f = await readinessFixture();
  try {
    f.store.put('tenant', { ...f.store.get('tenant', 'local'), directoryId: randomUUID() });
    f.store.put('subscription', {
      id: `local:${f.recipe.id}`,
      tenantId: 'local',
      recipeId: f.recipe.id,
      enabled: true,
      autoBuild: true,
      autoPublish: true,
      assignmentMode: 'none',
      updatePurpose: 'update',
    });
    assert.equal(f.readiness.decision(f.build).allowed, true);
    const p = {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      updatesOnly: true,
      automatic: true,
      publicationKey: 'publication-1',
    };
    const job = f.worker.enqueue('publish', 'local', p, 'operator');
    f.readiness.savePolicy(
      'local',
      { revision: 0, enabled: true, requiredScenarios: ['clean-install'] },
      'admin',
    );
    await f.worker.run(job);
    assert.equal(f.store.get('job', job.id).uploadAttempted, false);
    assert.match(f.store.get('job', job.id).error, /validation blocked/);
    const campaign = f.worker.enqueue(
      'publish',
      'local',
      {
        ...p,
        campaignId: 'campaign',
        stage: 'publish',
      },
      'operator',
    );
    await f.worker.run(campaign);
    assert.equal(f.store.get('job', campaign.id).uploadAttempted, false);
    const o = f.readiness.override(
      f.build,
      true,
      'Isolated pilot approved for troubleshooting',
      'admin',
    );
    f.readiness.claimOverride(f.build, { ...p, overrideId: o.id });
    assert.equal(f.readiness.assertPublish(f.build, { ...p, overrideId: o.id }).allowed, true);
    assert.throws(
      () => f.readiness.assertPublish(f.build, { ...p, updatesOnly: false, overrideId: o.id }),
      /blocked/,
    );
    assert.throws(
      () => f.readiness.assertPublish(f.build, { ...p, publicationKey: 'other', overrideId: o.id }),
      /blocked/,
    );
    f.readiness.savePolicy(
      'local',
      { revision: 1, enabled: true, requiredScenarios: ['uninstall'] },
      'admin',
    );
    assert.throws(() => f.readiness.assertPublish(f.build, { ...p, overrideId: o.id }), /blocked/);
    assert.equal(f.readiness.status(f.build).endpointLifecycleTested, false);
  } finally {
    f.store.close();
  }
});

test('migration is repeatable; curated reports reuse real catalogue records and preserve historical levels; legacy builds never promoted', async () => {
  const f = await readinessFixture();
  try {
    const entries = f.readiness.curated();
    assert.equal(entries.length, 5);
    assert.ok(entries.every((e) => e.records.length >= 1));
    assert.ok(entries.every((e) => !e.endpointLifecycleTested));
    assert.ok(
      entries
        .find((e) => e.id === 'firefox')
        .history.some((h) => h.level === 'endpoint-observation'),
    );
    new Readiness(f.store, resolve('.'), f.catalogue);
    assert.equal(f.store.all('curated').length, 5);
    assert.equal(f.store.all('validationEvidence').length, 0);
    const legacy = { ...f.build, runtime: undefined, generatedScripts: undefined };
    assert.equal(buildIdentity(legacy), null);
    assert.equal(f.readiness.status(legacy).level, 'package-built');
    await assert.rejects(
      () => f.readiness.attach(legacy, evidence(f.build), 'operator'),
      /provenance/,
    );
    const imported = await f.readiness.attach(
      f.build,
      evidence(f.build, { origin: 'historical', level: 'local', testedAt: '2026-01-02T00:00:00Z' }),
      'operator',
    );
    assert.equal(imported.level, 'local');
    assert.equal(f.readiness.status(f.build).endpointLifecycleTested, false);
    await f.readiness.attach(f.build, evidence(f.build, { result: 'failed' }), 'operator');
    await f.readiness.attach(
      f.build,
      evidence(f.build, { origin: 'historical', testedAt: '2026-01-02T00:00:00Z' }),
      'operator',
    );
    assert.equal(f.readiness.status(f.build).matrix[0].result, 'failed');
  } finally {
    f.store.close();
  }
});

test('authenticated evidence and future runner API enforce CSRF, roles, immutable identities, customer scope and explicit sharing', async () => {
  const f = await readinessFixture(),
    server = f.app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie = '',
    csrf = '';
  const api = async (path, method = 'GET', body, token = csrf) => {
    const r = await fetch(base + path, {
      method,
      headers: { cookie, 'x-csrf-token': token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, data: await r.json(), headers: r.headers };
  };
  const login = async (username = 'admin') => {
    const r = await api('/login', 'POST', {
      username,
      password: 'Readiness fixture password 2026',
    });
    cookie = r.headers.get('set-cookie').split(';')[0];
    csrf = r.data.csrf;
  };
  try {
    assert.equal((await api('/curated')).status, 401);
    await login();
    const path = '/tenants/local/builds/fixture';
    assert.equal((await api(path + '/evidence', 'POST', evidence(f.build), 'bad')).status, 403);
    const e = await api(
      path + '/evidence',
      'POST',
      evidence(f.build, {
        attachment: { name: '<img onerror=evil>.log', text: '<script>untrusted()</script>' },
      }),
    );
    assert.equal(e.status, 201);
    assert.equal(e.data.actor, 'admin');
    f.store.put('tenant', { id: 'other', name: 'Other fixture', settings: f.build.settings });
    f.store.put('recipe', { ...f.recipe, id: 'other-recipe', tenantId: 'other' });
    const other = f.store.put('build', {
      ...f.build,
      id: 'other-build',
      tenantId: 'other',
      recipeId: 'other-recipe',
    });
    assert.equal(f.readiness.status(other).evidence.length, 0);
    const shared = await api('/tenants/local/evidence/' + e.data.id + '/share', 'POST', {
      tenantId: 'other',
      buildId: other.id,
      reason: 'Explicitly share this fixture report',
    });
    assert.equal(shared.status, 201);
    assert.equal(shared.data.sharedFrom.evidenceId, e.data.id);
    assert.equal(f.readiness.status(other).evidence.length, 1);
    const run = await api(path + '/validation-runs', 'POST', {});
    assert.equal(run.status, 201);
    assert.equal(
      (
        await api(
          '/tenants/other/validation-runs/' + run.data.id + '/results',
          'POST',
          evidence(other),
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await api(
          '/tenants/local/validation-runs/' + run.data.id + '/results',
          'POST',
          evidence(f.build, { identityDigest: '0'.repeat(64) }),
        )
      ).status,
      409,
    );
    assert.equal(
      (
        await api(
          '/tenants/local/validation-runs/' + run.data.id + '/results',
          'POST',
          evidence(f.build, { level: 'simulated' }),
        )
      ).status,
      201,
    );
    for (const [role, user] of [
      ['operator', 'scoped'],
      ['viewer', 'viewer'],
    ])
      f.store.put('user', {
        id: user,
        name: user,
        role,
        tenantIds: ['local'],
        passwordHash: passwordHash('Readiness fixture password 2026'),
      });
    await login('scoped');
    assert.equal((await api('/tenants/other/builds/other-build/readiness')).status, 404);
    assert.equal(
      (
        await api('/tenants/local/evidence/' + e.data.id + '/share', 'POST', {
          tenantId: 'other',
          buildId: other.id,
          reason: 'Unauthorized sharing',
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await api('/tenants/local/readiness/policy', 'PUT', {
          revision: 0,
          enabled: true,
          requiredScenarios: ['uninstall'],
        })
      ).status,
      403,
    );
    await login('viewer');
    assert.equal((await api(path + '/readiness')).status, 200);
    assert.equal((await api(path + '/evidence', 'POST', evidence(f.build))).status, 403);
    assert.equal((await api(path + '/validation-runs', 'POST', {})).status, 403);
  } finally {
    await new Promise((r) => server.close(r));
    f.store.close();
  }
});

test('worker publication gate allows exact evidence, records its decision and blocks script tampering and mid-check policy changes', async () => {
  const f = await readinessFixture();
  let uploads = 0;
  try {
    f.store.put('tenant', { ...f.store.get('tenant', 'local'), directoryId: randomUUID() });
    f.worker.inventory = { publication: async () => null, duplicates: async () => [] };
    f.worker.graph = {
      credentials: () => ({ fixture: true }),
      request: async () => ({
        publishingState: 'published',
        installExperience: { runAsAccount: 'system' },
        committedContentVersion: '1',
      }),
    };
    f.worker.runner = async () => {
      uploads++;
      return { appId: 'fixture-only-app' };
    };
    f.readiness.savePolicy(
      'local',
      { revision: 0, enabled: true, requiredScenarios: ['clean-install'] },
      'admin',
    );
    await f.readiness.attach(f.build, evidence(f.build), 'operator');
    const payload = {
      recipeId: f.recipe.id,
      buildId: f.build.id,
      updatesOnly: false,
      publicationKey: 'policy-pass',
    };
    const good = f.worker.enqueue('publish', 'local', payload, 'operator');
    await f.worker.run(good);
    assert.equal(f.store.get('job', good.id).status, 'succeeded');
    assert.equal(uploads, 1);
    assert.equal(
      f.store.get('publication', 'policy-pass').validationDecision.scenarioEvidence[0].result,
      'passed',
    );
    f.worker.inventory.duplicates = async () => {
      f.readiness.savePolicy(
        'local',
        { revision: 1, enabled: true, requiredScenarios: ['uninstall'] },
        'admin',
      );
      return [];
    };
    const changed = f.worker.enqueue(
      'publish',
      'local',
      { ...payload, publicationKey: 'changed' },
      'operator',
    );
    await f.worker.run(changed);
    assert.equal(f.store.get('job', changed.id).uploadAttempted, false);
    assert.equal(uploads, 1);
    f.readiness.savePolicy(
      'local',
      { revision: 2, enabled: true, requiredScenarios: ['clean-install'] },
      'admin',
    );
    writeFileSync(join(f.build.sourcePath, 'Invoke-AppDeployToolkit.ps1'), 'tampered');
    const damaged = f.worker.enqueue(
      'publish',
      'local',
      { ...payload, publicationKey: 'damaged' },
      'operator',
    );
    await f.worker.run(damaged);
    assert.match(f.store.get('job', damaged.id).error, /integrity/);
    assert.equal(uploads, 1);
  } finally {
    f.store.close();
  }
});

test('reusing package bytes across customers does not copy private validation records', async () => {
  const now = () => Date.parse('2026-10-15T12:00:00Z');
  const f = await readinessFixture({ now });
  try {
    const installer = {
      installerFacts: { type: 'msi', modules: ['powershell/Detection.ps1'] },
      installerSha256: f.build.release.sha256,
      installerBytes: 10,
    };
    const source = f.store.put('build', {
      ...f.build,
      ...installer,
      buildKeyVersion: scopedBuildKeyVersion,
      buildKey: buildKey(resolve('.'), { ...f.build, ...installer }),
    });
    await f.readiness.attach(
      source,
      evidence(source, { testedAt: new Date(now()).toISOString() }),
      'operator',
    );
    assert.equal(f.readiness.status(source).evidence.length, 1);
    f.store.put('tenant', { id: 'copy', settings: f.build.settings });
    const recipe = f.store.put('recipe', { ...f.recipe, id: 'copy-recipe', tenantId: 'copy' });
    const j = f.worker.enqueue(
      'build',
      'copy',
      {
        recipeId: recipe.id,
        recipe,
        settings: f.build.settings,
        release: f.build.release,
      },
      'operator',
    );
    await f.worker.run(j);
    assert.equal(f.store.get('job', j.id).result.reused, true);
    assert.equal(f.store.get('job', j.id).result.reusedFromBuildId, source.id);
    const b = f.store.get('build', j.id, 'copy');
    assert.equal(b.updateResilience.markerId, f.build.updateResilience.markerId);
    assert.equal(buildIdentity(b).digest, buildIdentity(source).digest);
    assert.equal(f.readiness.status(b).evidence.length, 0);
    assert.equal(f.readiness.status(b).endpointLifecycleTested, false);
  } finally {
    f.store.close();
  }
});

test(
  'PowerShell evidence hashes final nested scripts and config without executing their contents',
  { skip: process.platform !== 'win32' },
  async () => {
    const dir = tempDir('factory-script-evidence-'),
      source = join(dir, 'Source');
    mkdirSync(join(source, 'SupportFiles'), { recursive: true });
    const marker = join(dir, 'must-not-exist.txt');
    writeFileSync(join(source, 'Invoke-AppDeployToolkit.ps1'), `Set-Content '${marker}' executed`);
    writeFileSync(join(source, 'SupportFiles', 'hook.ps1'), 'throw "do not execute"');
    writeFileSync(join(source, 'config.psd1'), '@{Enabled=$false}');
    writeFileSync(join(source, 'ignored.txt'), 'data');
    const script = join(dir, 'inspect.ps1');
    writeFileSync(
      script,
      `$ErrorActionPreference='Stop'\nforeach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management')){Import-Module (Join-Path $PSHOME ('Modules\\'+$builtin+'\\'+$builtin+'.psd1')) -Force}\n. '${resolve('powershell/Factory.Core.ps1').replaceAll("'", "''")}'\n@(Get-FactoryScriptEvidence '${source.replaceAll("'", "''")}') | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'evidence.json') -Encoding UTF8\n`,
    );
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stderr);
    const entries = JSON.parse(
      readFileSync(join(dir, 'evidence.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    assert.equal(entries.length, 3);
    assert.equal(
      entries.find((e) => e.path === 'SupportFiles/hook.ps1').sha256,
      await fileHash(join(source, 'SupportFiles', 'hook.ps1')),
    );
    assert.throws(() => readFileSync(marker), /ENOENT/);
  },
);

test('readiness returns a package format conflict without failing the other profiles', async (t) => {
  const f = await readinessFixture({ now: () => Date.UTC(2026, 10, 30) });
  t.after(() => f.store.close());
  const recipe = f.store.put('recipe', {
    ...f.recipe,
    filters: { ...f.recipe.filters, packageFormat: 'bundle' },
  });
  const release = { ...f.build.release, type: 'msix', uri: 'https://example.com/fixture.msix' };
  f.store.put('release', {
    ...release,
    id: 'local:' + recipe.id,
    tenantId: 'local',
    recipeId: recipe.id,
  });
  f.store.put('build', { ...f.build, recipe, release, msix: { isBundle: false } });
  f.store.put('publication', {
    tenantId: 'local',
    recipeId: recipe.id,
    appId: 'previous',
    buildId: f.build.id,
  });
  const statuses = f.store.all('recipe', 'local').map((r) => f.readiness.recipeStatus(r));
  const affected = statuses.find((s) => s.recipeId === recipe.id);
  assert.equal(affected.formatConflict?.code, 'PACKAGE_FORMAT_CHANGED');
  assert.equal(affected.recipeComplete, false);
  assert.ok(statuses.some((s) => s.recipeId !== recipe.id && !s.formatConflict));
});
