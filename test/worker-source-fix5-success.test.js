import test from 'node:test';
import assert from 'node:assert/strict';
import { SourceFailureError } from '../server/source-failures.js';
import { recipeSchema } from '../server/domain.js';
import { fixture0451 } from './source-fix4-fixture.js';

for (const path of ['plain', 'alreadyUpToDate', 'buildAfterDiscovery', 'newVersionPublished'])
  test(`FIX5 F3 ${path} discover success moves an old error into retry history`, async (t) => {
    const f = fixture0451(t, 'uncoded', { jobs: false });
    f.store.put('recipe', {
      ...recipeSchema.parse({
        ...f.recipe,
        publisher: 'Greenshot',
        allowedHosts: ['example.test'],
        signerPattern: '*',
        installArgs: '/S',
        uninstallFile: 'uninstall.exe',
        iconSource: 'installer',
        detectionPath: 'C:\\Program Files\\Greenshot',
        detectionFile: 'Greenshot.exe',
      }),
      id: f.recipe.id,
      tenantId: 'customer',
    });
    if (['alreadyUpToDate', 'newVersionPublished'].includes(path)) {
      f.store.put('tenant', { ...f.store.get('tenant', 'customer'), directoryId: 'dir-1' });
      f.store.put('subscription', {
        ...f.store.get('subscription', 'customer:greenshot'),
        autoBuild: true,
        autoPublish: true,
      });
      f.worker.purposes = () => [false];
      f.worker.catchUpAssignments = () => [];
      f.worker.inventory = {
        publishedRelease: async (_tenant, _recipe, release, updatesOnly) =>
          path === 'alreadyUpToDate'
            ? { id: 'published', version: release.version, appId: 'app', updatesOnly }
            : null,
      };
    }
    const error = 'The underlying connection was closed: An unexpected error occurred on a send.';
    let job = f.worker.queueDiscovery('customer', f.recipe.id, {}, 'operator');
    f.fail(() => new SourceFailureError(error, { code: 'UPSTREAM_NETWORK' }));
    await f.worker.run(job);
    job = f.store.get('job', job.id);
    assert.equal(job.retry.state, 'waiting');
    f.advance(Date.parse(job.notBefore) - f.now() + 1);
    if (path === 'buildAfterDiscovery') {
      job = f.store.put('job', { ...job, payload: { ...job.payload, buildAfterDiscovery: true } });
    }
    // Exercise the missing-history fallback as well as preservation of existing lastError.
    if (path === 'plain' || path === 'buildAfterDiscovery')
      job = f.store.put('job', { ...job, retry: { ...job.retry, lastError: undefined } });
    f.fail(null);
    await f.worker.run(job);
    const completed = f.store.get('job', job.id);
    assert.equal(completed.status, 'succeeded', completed.error);
    assert.equal(completed.error, undefined);
    assert.equal(completed.retry.lastError, error);
    assert.equal(completed.retry.state, 'recovered');
    assert.equal(completed.retry.attempts, 1);
    if (path === 'alreadyUpToDate') assert.equal(completed.result.alreadyUpToDate, true);
    if (path === 'buildAfterDiscovery' || path === 'newVersionPublished') {
      const buildJob = completed.result.buildJobId
        ? f.store.get('job', completed.result.buildJobId)
        : f.store.all('job').find((row) => row.kind === 'build');
      assert.equal(buildJob.kind, 'build');
      if (path === 'newVersionPublished') {
        assert.equal(buildJob.payload.automatic, true);
        f.worker.installerDownloads.download = async () => null;
        f.worker.runner = async (_root, action) =>
          action === 'Publish' ? { appId: 'new-app' } : {};
        f.worker.graph = {
          credentials: () => ({}),
          request: async () => ({
            publishingState: 'published',
            committedContentVersion: '1',
            installExperience: { runAsAccount: 'system' },
            '@odata.type': '#microsoft.graph.win32LobApp',
          }),
        };
        f.worker.inventory.duplicates = async () => [];
        f.worker.inventory.publication = async () => null;
        await f.worker.run(buildJob);
        const built = f.store.get('job', buildJob.id);
        assert.equal(built.status, 'succeeded', built.error);
        const publishJob = f.store.get('job', built.result.publishJobIds[0]);
        await f.worker.run(publishJob);
        assert.equal(
          f.store.get('job', publishJob.id).status,
          'succeeded',
          f.store.get('job', publishJob.id).error,
        );
        assert.equal(f.store.all('publication')[0].version, completed.result.version);
      }
    }
  });
