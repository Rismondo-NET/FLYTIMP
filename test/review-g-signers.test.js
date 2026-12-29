import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { readinessFixture } from './readiness-fixture.js';
import { buildIdentity } from '../server/readiness.js';
import { buildKey } from '../server/reuse.js';
import {
  migrateSignerTrust,
  applySignerMigration,
  signerMigrationPlan,
  validSignerPattern,
} from '../server/signer-trust.js';
import { recipeSchema } from '../server/domain.js';
import { runningAppBuildPayload } from '../server/running-app-settings.js';

test('G1 a legacy signer snapshot still returns readiness and accepts evidence', async (t) => {
  const f = await readinessFixture();
  t.after(() => f.store.close());
  const recipe = f.store.put('recipe', { ...f.recipe, signerPattern: '*Vendor*' }),
    build = {
      ...f.build,
      ...runningAppBuildPayload(f.store, { id: 'local' }, { recipe, settings: f.build.settings }),
    };
  assert.ok(f.readiness.status(build).identity);
  build.buildKey = buildKey(resolve('.'), {
    recipe: build.recipe,
    release: build.release,
    settings: build.settings,
  });
  f.store.put('build', build);
  await f.readiness.attach(
    build,
    {
      identityDigest: buildIdentity(build).digest,
      scenario: 'clean-install',
      result: 'passed',
      level: 'endpoint',
      testedAt: new Date().toISOString(),
      environment: 'Isolated fixture; no endpoint executed',
      notes: 'Recorded fixture evidence',
    },
    'test',
  );
  assert.deepEqual(f.readiness.status(build).invalidation, []);
  assert.equal(f.readiness.status(build).evidence[0].stale, false);
});
test('G2 evidence-backed signer migration preserves build identity and existing evidence', async (t) => {
  const f = await readinessFixture();
  t.after(() => f.store.close());
  const recipe = f.store.put('recipe', { ...f.recipe, signerPattern: '*Vendor*' }),
    build = f.store.put('build', {
      ...f.build,
      ...runningAppBuildPayload(f.store, { id: 'local' }, { recipe, settings: f.build.settings }),
      signer: 'CN=Vendor, O=Vendor, C=US',
      buildKey: buildKey(
        resolve('.'),
        runningAppBuildPayload(
          f.store,
          { id: 'local' },
          {
            recipe,
            release: f.build.release,
            settings: f.build.settings,
          },
        ),
      ),
    }),
    identity = buildIdentity(build);
  await f.readiness.attach(
    build,
    {
      identityDigest: identity.digest,
      scenario: 'clean-install',
      result: 'passed',
      level: 'endpoint',
      testedAt: new Date().toISOString(),
      environment: 'Isolated fixture; no endpoint executed',
      notes: 'Existing validation evidence',
    },
    'test',
  );
  f.readiness.savePolicy(
    'local',
    { revision: 0, enabled: true, requiredScenarios: ['clean-install'] },
    'admin',
  );
  f.store.remove('migration', 'signer-evidence-v1');
  migrateSignerTrust(f.store);
  assert.equal(f.store.get('recipe', recipe.id).signerPattern, 'CN="Vendor", O="Vendor"');
  const status = f.readiness.status(build);
  assert.deepEqual(status.invalidation, []);
  assert.equal(status.identity.digest, identity.digest);
  assert.equal(status.evidence[0].stale, false);
  assert.equal(f.readiness.decision(build).allowed, true);
  assert.ok(
    f.store
      .get('migration', 'signer-evidence-v1')
      .changes.some(
        (c) => c.id === recipe.id && c.from === '*Vendor*' && c.to === 'CN="Vendor", O="Vendor"',
      ),
  );
  assert.equal(
    f.readiness.recipeStatus(f.store.get('recipe', recipe.id)).packageSummary.state,
    'current',
  );
  const migrated = f.store.get('recipe', recipe.id);
  for (const change of [
    { postInstallScript: 'Write-Output changed' },
    { signerPattern: 'CN="Other", O="Other"' },
    { signerIssuer: 'CN=Different CA' },
  ]) {
    f.store.put('recipe', { ...migrated, ...change });
    assert.ok(f.readiness.status(build).invalidation.includes('Recipe revision changed'));
  }
  f.store.put('recipe', migrated);
  f.store.put('migration', { id: 'signer-evidence-v1', review: [] });
  for (let i = 0; i < 160; i++) f.store.audit('test', 'local', 'fixture.noise', {});
  migrateSignerTrust(f.store);
  assert.deepEqual(
    f.readiness.status(build).invalidation,
    [],
    'older migration evidence is recovered beyond the recent audit page',
  );
  const revision = f.store.revision;
  migrateSignerTrust(f.store);
  assert.equal(f.store.revision, revision, 'backfill is idempotent');
  const recorded = f.store.get('migration', 'signer-evidence-v1');
  for (const scope of [{ tenantId: 'other' }, { id: 'other' }]) {
    f.store.put('migration', {
      ...recorded,
      changes: recorded.changes.map((c) => ({ ...c, ...scope })),
    });
    assert.ok(f.readiness.status(build).invalidation.includes('Recipe revision changed'));
  }
  f.store.put('migration', { id: 'signer-evidence-v1', changes: [] });
  assert.ok(
    f.readiness.status(build).invalidation.includes('Recipe revision changed'),
    'unrecorded edits must not be treated as migrations',
  );
});
test('G6 signer validation rejects attributes that the build does not compare', () => {
  for (const attribute of ['OU=Finance', 'C=US', 'L=Seattle', 'S=WA', 'EMAILADDRESS=x@example.com'])
    assert.equal(validSignerPattern('CN=Vendor, O=Vendor, ' + attribute), false, attribute);
  assert.equal(validSignerPattern('CN="Vendor, Inc.", O="Vendor, Inc."'), true);
});

test('G2 manually applied signer migrations also preserve evidence through their recorded change', async (t) => {
  const f = await readinessFixture();
  t.after(() => f.store.close());
  const recipe = f.store.put('recipe', { ...f.recipe, signerPattern: '*Vendor*' }),
    build = f.store.put('build', {
      ...f.build,
      ...runningAppBuildPayload(f.store, { id: 'local' }, { recipe, settings: f.build.settings }),
      signer: 'CN=Vendor, O=Vendor, C=US',
      buildKey: buildKey(
        resolve('.'),
        runningAppBuildPayload(
          f.store,
          { id: 'local' },
          {
            recipe,
            release: f.build.release,
            settings: f.build.settings,
          },
        ),
      ),
    }),
    identity = buildIdentity(build);
  await f.readiness.attach(
    build,
    {
      identityDigest: identity.digest,
      scenario: 'clean-install',
      result: 'passed',
      level: 'endpoint',
      testedAt: new Date().toISOString(),
      environment: 'Fixture, no endpoint executed',
      notes: 'Existing fixture validation',
    },
    'test',
  );
  applySignerMigration(f.store, signerMigrationPlan(f.store));
  const status = f.readiness.status(build);
  assert.deepEqual(status.invalidation, []);
  assert.equal(status.identity.digest, identity.digest);
  assert.equal(status.evidence[0].stale, false);
});
