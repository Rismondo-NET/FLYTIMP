import test from 'node:test';
import './powershell.js';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { Store } from '../server/store.js';
import { signerMigrationPlan } from '../server/signer-trust.js';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

test('Mozilla migration uses recorded certificate identity and startup runs once', (t) => {
  const dataDir = tempDir('review-signers-'),
    store = new Store(join(dataDir, 'factory.sqlite'));
  t.after(() => store.close());
  store.put('recipe', {
    id: 'mozilla',
    tenantId: 'local',
    evergreenName: 'MozillaFirefox',
    requireSignature: true,
    signerPattern: '*Mozilla*',
  });
  store.put('build', {
    id: 'evidence',
    tenantId: 'local',
    recipeId: 'mozilla',
    signer: 'CN=Mozilla Corporation, O=Mozilla Corporation, L=San Francisco, S=California, C=US',
    createdAt: '2026-01-01',
  });
  const plan = signerMigrationPlan(store);
  assert.equal(plan.changes[0].to, 'CN="Mozilla Corporation", O="Mozilla Corporation"');
  createApplication({ store, dataDir, password: 'Review signer test password' });
  assert.equal(store.get('recipe', 'mozilla').signerPattern, plan.changes[0].to);
  assert.equal(
    store.events('local').find((e) => e.action === 'signer.migrated').detail.buildId,
    'evidence',
  );
  const revision = store.revision;
  createApplication({ store, dataDir });
  assert.equal(store.events('local').filter((e) => e.action === 'signer.migrated').length, 1);
  assert.equal(store.revision, revision);
});
test('missing or conflicting signer evidence is review only', (t) => {
  const store = new Store(join(tempDir('review-signers-'), 'db.sqlite'));
  t.after(() => store.close());
  store.put('recipe', {
    id: 'r',
    tenantId: 't',
    evergreenName: 'Fixture',
    requireSignature: true,
    signerPattern: '*Mozilla*',
  });
  assert.equal(signerMigrationPlan(store).review.length, 1);
  for (const [id, name] of [
    ['a', 'Mozilla Corporation'],
    ['b', 'Mozilla Foundation'],
  ])
    store.put('build', {
      id,
      tenantId: 't',
      recipeId: 'r',
      signer: `CN=${name}, O=${name}`,
      createdAt: '2026-01-01',
    });
  const plan = signerMigrationPlan(store);
  assert.equal(plan.changes.length, 0);
  assert.match(plan.review[0].reason, /conflicting/i);
});
test('signer DN evidence preserves quoted commas and escaped quotes', (t) => {
  const store = new Store(join(tempDir('review-signers-'), 'db.sqlite'));
  t.after(() => store.close());
  store.put('recipe', {
    id: 'r',
    tenantId: 't',
    evergreenName: 'Fixture',
    requireSignature: true,
    signerPattern: '*Example*',
  });
  store.put('build', {
    id: 'b',
    tenantId: 't',
    recipeId: 'r',
    signer: 'CN="Example, Inc.", O="Example \\"Tools\\"", C=US',
  });
  assert.equal(
    signerMigrationPlan(store).changes[0].to,
    'CN="Example, Inc.", O="Example ""Tools"""',
  );
});
test('JavaScript and PowerShell share the exact signer pattern case table', async () => {
  const { exactSignerPattern } = await import('../server/signer-trust.js'),
    cases = JSON.parse(readFileSync('test/signer-pattern-cases.json', 'utf8'));
  for (const row of cases) {
    if (row.error) assert.throws(() => exactSignerPattern(row.input), /exact CN\/O/);
    else assert.equal(exactSignerPattern(row.input), row.output);
  }
  const script = `. '${resolve('powershell/SignerTrust.ps1').replaceAll("'", "''")}';$cases=Get-Content -LiteralPath '${resolve('test/signer-pattern-cases.json')}' -Raw|ConvertFrom-Json;foreach($case in $cases){$failed=$false;$result=$null;try{$result=Convert-FactorySignerPattern $case.input}catch{$failed=$true};if($failed -ne [bool]$case.error -or (-not $failed -and $result -cne $case.output)){throw ('Case failed: '+$case.input)}}`;
  const result = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(result.status, 0, result.stderr);
});
