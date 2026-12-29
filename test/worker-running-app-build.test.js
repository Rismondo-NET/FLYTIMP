import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../server/store.js';
import { Worker } from '../server/worker.js';
import { recipeSchema } from '../server/domain.js';
import { tempDir } from './temp.js';

for (const settings of [{}, { companyName: 'Fixture customer' }])
  test(
    'an omitted deploy mode survives inherited-policy queue execution: ' + JSON.stringify(settings),
    async (t) => {
      const now = () => Date.parse('2026-10-16T12:00:00Z');
      const store = new Store(':memory:', { now });
      t.after(() => store.close());
      const root = tempDir('worker-running-app-build-');
      store.put('tenant', { id: 'customer', settings });
      const recipe = store.put('recipe', {
        id: 'recipe',
        tenantId: 'customer',
        ...recipeSchema.parse({
          name: 'Fixture',
          publisher: 'Fixture',
          evergreenName: 'Fixture',
          architecture: 'x64',
          allowedHosts: ['example.com'],
          signerPattern: 'CN=Fixture',
          iconSource: 'installer',
        }),
      });
      const received = [];
      const worker = new Worker(
        store,
        {},
        root,
        root,
        async (_root, action, input) => {
          assert.equal(action, 'Build');
          received.push(input);
          return { packageBytes: 10 };
        },
        { now },
      );
      const job = worker.enqueue(
        'build',
        'customer',
        {
          recipeId: recipe.id,
          recipe,
          release: {
            version: '1.0',
            architecture: 'x64',
            type: 'msi',
            uri: 'https://example.com/app.msi',
          },
          settings,
        },
        'operator',
      );
      assert.equal(
        job.payload.settings.deployMode,
        'Auto',
        'default Silent becomes Auto for inherited prompts',
      );
      await worker.run(job);
      const done = store.get('job', job.id);
      assert.equal(done.status, 'succeeded', done.error);
      assert.equal(
        done.payload.buildKey,
        job.payload.buildKey,
        'resolving again preserves build identity',
      );
      assert.equal(received.length, 1);
      assert.equal(received[0].settings.deployMode, 'Auto');
      assert.equal(store.get('build', done.result.buildId).settings.deployMode, 'Auto');
      assert.throws(
        () =>
          worker.enqueue(
            'build',
            'customer',
            {
              ...job.payload,
              recipe,
              runningAppDefaultInputs: undefined,
              settings: { ...settings, deployMode: null },
            },
            'operator',
          ),
        /deployMode/,
        'an explicit invalid mode is rejected instead of treated as omitted',
      );
    },
  );
