import test from 'node:test';
import { windowsTest } from './powershell.js';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Catalogue } from '../server/catalogue.js';
import { recipeSaveSchema as recipeSchema, defaults } from '../server/domain.js';
import { tempDir } from './temp.js';
const fixture = () =>
  new Catalogue(resolve('.'), tempDir('review-f-signers-'), async () => ({
    items: [
      { version: '1.2.3', type: 'exe', architecture: 'x64', uri: 'https://example.com/setup.exe' },
    ],
  }));
for (const [id, publisher] of [
  ['GoogleChrome', 'Google LLC'],
  ['MozillaFirefox', 'Mozilla Corporation'],
  ['MicrosoftVisualStudioCode', 'Microsoft Corporation'],
])
  windowsTest('F2 ' + id + ' catalogue draft builds against its fixture certificate', async () => {
    const c = fixture(),
      { draft } = await c.variants('evergreen', id),
      dir = tempDir('review-f-signature-'),
      file = join(dir, 'draft.json');
    assert.equal(recipeSchema.safeParse(draft).success, true);
    writeFileSync(
      file,
      JSON.stringify({
        draft: recipeSchema.parse({
          ...draft,
          iconBase64:
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
        }),
        publisher,
        settings: defaults,
      }),
    );
    const p = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/review-f-build-fixture.ps1'),
        resolve('.'),
        dir,
        file,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(p.status, 0, p.stdout + p.stderr);
    const result = JSON.parse(p.stdout.match(/BUILD_RESULT:(.*)/)[1]);
    assert.ok(existsSync(result.packagePath));
    assert.equal(result.signer, 'CN=' + publisher + ', O=' + publisher + ', C=US');
  });
test('F2 publisher-derived drafts explicitly label the CN/O proposal as unverified', async () => {
  const c = fixture();
  c.entries.push({
    provider: 'evergreen',
    id: 'ProposalFixture',
    name: 'Example',
    publisher: 'Example, Inc.',
  });
  const { draft, notes } = await c.variants('evergreen', 'ProposalFixture');
  assert.equal(draft.signerPattern, 'CN="Example, Inc.", O="Example, Inc."');
  assert.match(notes, /unverified.*proposal/i);
  assert.equal(recipeSchema.safeParse(draft).success, true);
  for (const signerPattern of [
    'Mozilla',
    'CN=Mozilla',
    'O=Mozilla',
    '*Mozilla*',
    'CN="broken, O=Mozilla',
  ])
    assert.equal(recipeSchema.safeParse({ ...draft, signerPattern }).success, false, signerPattern);
  assert.equal(
    recipeSchema.safeParse({ ...draft, signerPattern: '*', requireSignature: false }).success,
    true,
  );
});
