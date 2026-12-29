import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import {
  customSourcesFixture,
  customManifest,
  fillCustomUpload,
} from './custom-sources-fixture.js';
import { generationFixture } from './installation-generation-fixture.js';

test('normal source fixture stages verified bytes when the physical volume reports one byte free', async (t) => {
  const physicalDisk = t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 1 }));
  syncBuiltinESMExports();
  t.after(() => {
    physicalDisk.mock.restore();
    syncBuiltinESMExports();
  });
  const f = customSourcesFixture();
  t.after(f.close);
  const source = f.sources.save('lab', { name: 'Capacity fixture', mode: 'installer' }, 'tester'),
    files = { 'setup.msi': 'fixture MSI' },
    upload = await f.sources.begin(
      'lab',
      source.id,
      customManifest(files, { primaryPath: 'setup.msi' }),
      'tester',
    ),
    version = await fillCustomUpload(f.sources, upload, files);
  assert.equal(version.status, 'ready');
  assert.equal(fs.readFileSync(f.sources.path(upload, 0), 'utf8'), 'fixture MSI');
});

test('explicit source fixture capacity still enforces the default storage policy', async (t) => {
  const f = customSourcesFixture({ disk: () => ({ bavail: 1, bsize: 1 }) });
  t.after(f.close);
  const source = f.sources.save(
    'lab',
    { name: 'Low capacity fixture', mode: 'installer' },
    'tester',
  );
  await assert.rejects(
    f.sources.begin(
      'lab',
      source.id,
      customManifest({ 'setup.msi': 'fixture MSI' }, { primaryPath: 'setup.msi' }),
      'tester',
    ),
    (error) => error.status === 507 && /20 GiB/.test(error.message),
  );
  assert.equal(f.store.all('customUpload').length, 0);
});

test(
  'normal packaging fixture builds on a low-capacity drive and explicit capacity still rejects before output',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    // Keep this regression focused on the PowerShell boundary.
    f.sources.storage.disk = () => ({ bavail: 64 * 1024 ** 3, bsize: 1 });
    const fixtureScript = 'test/low-drive-build-fixture.ps1',
      good = await f.build('Capacity fixture', { fixtureScript });
    assert.equal(good.process.status, 0, good.process.stdout + good.process.stderr);
    assert.match(fs.readFileSync(good.result.packagePath, 'utf8'), /simulated package/);
    const low = await f.build('Low capacity fixture', {
      fixtureScript,
      payload: { testFreeBytes: 1 },
    });
    assert.notEqual(low.process.status, 0);
    assert.match(low.failure.error, /At least 10 GiB free space/);
    assert.equal(fs.existsSync(low.outputRoot), false);
  },
);
