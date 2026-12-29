import test from 'node:test';
import assert from 'node:assert/strict';
import { updateMarkerId } from '../server/reuse.js';
import { fixture, at } from './update-code-fixture.js';

for (const missing of ['publicationId', 'buildId', 'recipeId', 'appId', 'sampleDevices'])
  for (const status of ['open', 'dismissed', 'resolved'])
    test(`R0 ${status} detail is readable without ${missing}`, (t) => {
      const f = fixture(t);
      const issue = { ...f.original, status };
      if (missing === 'buildId') {
        const pub = { ...f.publication };
        delete pub.buildId;
        f.store.put('publication', pub);
      } else delete issue[missing];
      f.store.put('updateHealthIssue', issue);
      f.store.put('remediationEvidence', {
        id: 'customer:a',
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        markersAt: at,
        markers: [
          { markerId: updateMarkerId(f.recipe), state: 'failed', version: '2', exitCode: 5 },
        ],
      });
      const detail = f.health.issue(f.tenant, issue.id);
      assert.equal(detail.status, status);
      assert.equal(detail.installContext, 'unknown');
      assert.deepEqual(detail.packageMarkerExitCodes, []);
      assert.ok(Array.isArray(detail.samples));
    });
