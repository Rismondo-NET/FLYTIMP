import { contentFingerprintNormalizationVersion } from '../server/content-artifacts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ContentRefresh } from '../server/content-refresh.js';
import { packageRevisionFixture } from './package-revisions-fixture.js';

const now = () => Date.parse('2026-10-02T12:00:00Z');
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

// A stale publication of 1.2.3 while 2.0.0 is the newest discovered version.
async function olderPublication() {
  const f = await packageRevisionFixture({ now });
  f.store.remove('build', f.build.id);
  f.store.put('release', { ...f.release, version: '2.0.0' });
  const model = new ContentRefresh(f.store, f.worker, {
    now,
    measure: async (_root, payload) =>
      facts(payload.mode === 'measure' ? 'old-detection' : 'new-detection'),
  });
  await model.tick();
  const row = model.rows(f.tenant)[0];
  assert.equal(row.state, 'behind');
  assert.equal(row.version, '1.2.3');
  assert.equal(row.expectedBuildId, null);
  return { f, row };
}

test('refreshing a stale older publication rebuilds that publication version', async () => {
  const { f, row } = await olderPublication();
  try {
    const preview = f.service.rebuildPreview(f.tenant, f.recipe.id, { version: row.version });
    assert.equal(preview.version, '1.2.3');
    assert.equal(preview.requiresDiscovery, false);
    const job = f.service.rebuild(
      f.tenant,
      f.recipe.id,
      { revision: preview.revision, version: row.version },
      'operator',
      'operator',
    );
    assert.equal(job.payload.release.version, row.version);
    assert.equal(job.payload.release.discoveryKey, f.release.discoveryKey);
    // A review of the newest version cannot be applied to the older one, or the reverse.
    const latest = f.service.rebuildPreview(f.tenant, f.recipe.id);
    assert.equal(latest.version, '2.0.0');
    assert.notEqual(latest.revision, preview.revision);
    assert.throws(
      () =>
        f.service.rebuild(
          f.tenant,
          f.recipe.id,
          { revision: latest.revision, version: row.version },
          'operator',
          'operator',
        ),
      /Review the rebuild again/,
    );
  } finally {
    f.store.close();
  }
});

test('the default rebuild still builds the newest version', async () => {
  const { f } = await olderPublication();
  try {
    const preview = f.service.rebuildPreview(f.tenant, f.recipe.id);
    const job = f.service.rebuild(
      f.tenant,
      f.recipe.id,
      { revision: preview.revision },
      'operator',
      'operator',
    );
    assert.equal(job.payload.release.version, '2.0.0');
  } finally {
    f.store.close();
  }
});

test('a version without a retained package, or with changed source settings, is refused', async () => {
  const { f } = await olderPublication();
  try {
    assert.throws(
      () => f.service.rebuildPreview(f.tenant, f.recipe.id, { version: '0.9.0' }),
      (error) =>
        error.status === 409 &&
        /No retained package exists for version 0\.9\.0/.test(error.message),
    );
    const recipe = f.store.get('recipe', f.recipe.id, f.tenant.id);
    f.store.put('recipe', {
      ...recipe,
      architecture: recipe.architecture === 'x86' ? 'x64' : 'x86',
    });
    assert.throws(
      () => f.service.rebuildPreview(f.tenant, f.recipe.id, { version: '1.2.3' }),
      (error) =>
        error.status === 409 && /source settings changed after version 1\.2\.3/.test(error.message),
    );
  } finally {
    f.store.close();
  }
});
