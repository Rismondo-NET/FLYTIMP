import test from 'node:test';
import assert from 'node:assert/strict';
import { generationFixture } from './installation-generation-fixture.js';
import { installationPlan, savePolicy, readPolicy } from '../server/installation-context.js';
import { buildKey, hash } from '../server/reuse.js';
import { Worker } from '../server/worker.js';

for (const context of ['system', 'user'])
  test(
    `${context} installation descriptors survive worker builds without changing fixed-input keys`,
    { skip: process.platform !== 'win32' },
    async (t) => {
      const f = await generationFixture(t),
        built = await f.build('Plan fixture', { recipe: { installContext: context } });
      assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
      const { recipe, release, settings } = built.payload,
        plan = installationPlan(recipe, release),
        inputs = { runtime: {}, sources: [] };
      assert.equal(
        buildKey('.', { recipe, release, settings }, inputs),
        buildKey(
          '.',
          { recipe, release, settings, installationPlan: { arbitrary: 'not hashed' } },
          inputs,
        ),
      );
      assert.equal(plan.context, context);
      assert.equal(plan.variant.sourceIdentity, recipe.customSourceId);
      assert.equal(plan.variant.artifactSha256, release.sha256);
      const evidence = built.result.installationPlan.evidence.find(
        (e) => e.kind === 'msiInspection',
      );
      assert.equal(evidence.scope, context === 'user' ? 'user' : 'machine');
      assert.equal(evidence.effectiveArguments, context === 'user' ? '' : 'ALLUSERS=1');
      assert.equal(evidence.authored.ALLUSERS.provenance, 'confirmed-absent');
      if (context === 'user') {
        const tenant = f.store.put('tenant', {
          ...f.store.get('tenant', 'lab'),
          directoryId: 'd4ac1732-4d64-43ce-95c2-c3f7d5d0e814',
        });
        savePolicy(
          f.store,
          {
            ...readPolicy(f.store).policy,
            userInstallationsEnabled: true,
            enabledCustomers: [{ tenantId: tenant.id, directoryId: tenant.directoryId }],
          },
          'tester',
        );
      }
      const saved = f.store.put('recipe', { ...recipe, tenantId: 'lab' });
      let received;
      const worker = new Worker(f.store, {}, '.', f.dataDir, async (_root, _action, payload) => {
        received = payload.installationPlan;
        return built.result;
      });
      worker.customSources = f.sources;
      const job = worker.enqueue(
        'build',
        'lab',
        {
          recipeId: saved.id,
          recipe: saved,
          release,
          settings,
        },
        'operator',
      );
      await worker.run(job);
      assert.equal(
        f.store.get('job', job.id).status,
        'succeeded',
        f.store.get('job', job.id).error,
      );
      assert.deepEqual(received, plan);
      const record = f.store.get('build', job.id),
        snapshot = structuredClone(record.installationPlan);
      assert.equal(record.installationPlanHash, hash(snapshot));
      received.evidence.push({ kind: 'later' });
      built.result.installationPlan.evidence.push({ kind: 'later' });
      assert.deepEqual(f.store.get('build', job.id).installationPlan, snapshot);
    },
  );
