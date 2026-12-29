import { seedWinget } from './winget-fixture.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Catalogue } from '../server/catalogue.js';
import { tempDir } from './temp.js';

test('catalogue product pagination groups source IDs before slicing and keeps variant choices', () => {
  const now = () => Date.parse('2026-11-12T12:00:00Z');
  const catalogue = new Catalogue(
    process.cwd(),
    seedWinget(tempDir('flytimp-catalogue-'), now, 'Google.Chrome', 'Google Chrome'),
    undefined,
    { now },
  );
  const result = catalogue.search({ q: 'GoogleChrome', grouped: true, limit: 1 });
  assert.equal(result.items.length, 1);
  assert.deepEqual(
    result.items[0].variants.map(({ id }) => id),
    ['GoogleChrome', 'Google.Chrome'],
  );
  assert.ok(
    !catalogue
      .search({ q: 'GoogleChrome', grouped: true, offset: 1 })
      .items.some((item) => item.productKey === result.items[0].productKey),
  );
  const winget = catalogue
    .search({ q: 'Google.Chrome', provider: 'winget', grouped: true })
    .items.find(({ id }) => id === 'Google.Chrome');
  assert.equal(winget.productKey, result.items[0].productKey);
  assert.deepEqual(
    winget.variants.map(({ id }) => id),
    ['Google.Chrome'],
  );
  assert.equal(catalogue.search({ q: 'GoogleChrome' }).items[0].variants, undefined);
});
