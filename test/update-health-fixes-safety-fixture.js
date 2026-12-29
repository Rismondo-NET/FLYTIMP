import { packageRevisionFixture } from './package-revisions-fixture.js';
import { UpdateHealthFixes } from '../server/update-health-fixes.js';
import { UpdateHealth } from '../server/update-health.js';
import { DeviceReporting } from '../server/device-reporting.js';

export async function liveFixFixture(t) {
  let clock = Date.parse('2026-10-02T12:00:00Z');
  const now = () => clock;
  const f = await packageRevisionFixture({ now });
  t.after(() => f.store.close());
  f.store.put('build', { ...f.old, buildKey: 'previous-packaging-key' });
  const issue = f.store.put('updateHealthIssue', {
    id: 'fixture-issue',
    tenantId: f.tenant.id,
    directoryId: f.tenant.directoryId,
    recipeId: f.recipe.id,
    appId: f.app.id,
    publicationId: f.publication.id,
    version: f.publication.version,
    class: 'detection',
    fingerprint: 'fixture-fingerprint',
    status: 'open',
    evidenceAt: new Date(now()).toISOString(),
    deviceCount: 1,
  });
  f.store.put('subscription', {
    id: f.tenant.id + ':' + f.recipe.id,
    tenantId: f.tenant.id,
    recipeId: f.recipe.id,
    enabled: true,
    autoBuild: true,
    autoPublish: true,
    assignmentMode: 'inherit',
    inheritFromPublicationId: f.publication.id,
  });
  const reporting = new DeviceReporting(f.store, {}, { now });
  const health = new UpdateHealth(f.store, { deviceReporting: reporting, now });
  const fixes = new UpdateHealthFixes(f.store, {
    updateHealth: health,
    packageRevisions: f.service,
    worker: f.worker,
    now,
  });
  f.worker.updateHealthFixes = fixes;
  f.worker.packageRevisionBaseGuard = (
    tenantId,
    appId,
    recipeId,
    _operation,
    { verificationOnly = false } = {},
  ) => {
    if (!verificationOnly) fixes.assertPublishingAllowed(tenantId, appId, recipeId);
  };
  return {
    ...f,
    fixes,
    health,
    reporting,
    issue,
    now,
    advance: (ms) => {
      clock += ms;
    },
  };
}
