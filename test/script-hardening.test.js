import { tempDir } from './temp.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../server/store.js';
import {
  exactSignerPattern,
  signerMigrationPlan,
  applySignerMigration,
} from '../server/signer-trust.js';
import { recipeSaveSchema as recipeSchema } from '../server/domain.js';

for (const scenario of [
  'signers',
  'addresses',
  'uninstall',
  'unversioned',
  'markers',
  'runtime',
  'initialize',
  'generators',
])
  test('PowerShell 5.1 hardening: ' + scenario, { skip: process.platform !== 'win32' }, () => {
    const scratch = tempDir('factory-script-hardening-');
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/script-hardening-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        scratch,
        '-Case',
        scenario,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 120000 },
    );
    assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
    assert.match(result.stdout, new RegExp('SCRIPT_HARDENING_PASSED:' + scenario));
    assert.equal(existsSync(scratch), false);
  });

test('signer migration previews exact identities, audits changes, preserves unrelated fields and refuses stale plans', (t) => {
  const store = new Store(join(tempDir('factory-signer-migration-'), 'factory.sqlite'));
  t.after(() => store.close());
  store.put('recipe', {
    id: 'google',
    tenantId: 'local',
    name: 'Chrome',
    requireSignature: true,
    signerPattern: '*Google LLC*',
    installArgs: 'preserve',
  });
  store.put('recipe', {
    id: 'broad',
    evergreenName: 'Broad',
    requireSignature: true,
    signerPattern: '*',
  });
  store.put('recipe', {
    id: 'complex',
    evergreenName: 'Complex',
    requireSignature: true,
    signerPattern: '*Google?*',
  });
  store.put('recipe', {
    id: 'prefix',
    evergreenName: 'Prefix',
    requireSignature: true,
    signerPattern: 'Google LLC*',
  });
  store.put('library', {
    id: 'nextcloud',
    revision: 3,
    recipe: { requireSignature: true, signerPattern: 'CN=Nextcloud GmbH, O=Nextcloud GmbH,*' },
  });
  store.put('build', {
    id: 'google-evidence',
    tenantId: 'local',
    recipeId: 'google',
    signer: 'CN=Google LLC, O=Google LLC, C=US',
  });
  store.put('build', {
    id: 'nextcloud-evidence',
    libraryId: 'nextcloud',
    signer: 'CN=Nextcloud GmbH, O=Nextcloud GmbH, C=DE',
  });
  const plan = signerMigrationPlan(store);
  assert.equal(plan.changes.length, 2);
  assert.equal(plan.review.length, 3);
  assert.equal(store.get('recipe', 'google').signerPattern, '*Google LLC*');
  applySignerMigration(store, plan);
  assert.equal(store.get('recipe', 'google').signerPattern, 'CN="Google LLC", O="Google LLC"');
  assert.equal(store.get('recipe', 'google').installArgs, 'preserve');
  assert.equal(store.get('library', 'nextcloud').revision, 4);
  assert.equal(store.events('local')[0].action, 'signer.migrated');
  assert.equal(signerMigrationPlan(store).changes.length, 0);
  assert.throws(() => applySignerMigration(store, plan), /changed/);
  assert.equal(
    exactSignerPattern('CN="Example, Inc.", O="Example, Inc."'),
    'CN="Example, Inc.", O="Example, Inc."',
  );
});

test('required signatures reject an unrestricted signer and issuer pins survive schema parsing', () => {
  const recipe = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0];
  assert.equal(recipeSchema.safeParse({ ...recipe, signerPattern: '*' }).success, false);
  assert.equal(
    recipeSchema.parse({ ...recipe, signerIssuer: 'CN=Reviewed Issuer' }).signerIssuer,
    'CN=Reviewed Issuer',
  );
  assert.equal(
    recipeSchema.parse({ ...recipe, requireSignature: false, signerPattern: '*' }).requireSignature,
    false,
  );
});
