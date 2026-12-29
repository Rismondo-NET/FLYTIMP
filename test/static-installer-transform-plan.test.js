import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { generationFixture, powershell } from './installation-generation-fixture.js';
import { tempDir } from './temp.js';

test(
  'source and public MSI transforms deploy as the single inspected ordered list',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const scratch = tempDir('factory-transform-plan-');
    const inspection = powershell('test/static-installer-transform-plan-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(inspection.status, 0, inspection.stdout + inspection.stderr);
    const facts = JSON.parse(inspection.stdout);
    assert.deepEqual(facts.plan.names, ['recipe.mst', 'argument.mst']);
    assert.equal(facts.combined.scope, 'user');
    assert.equal(facts.argumentOnly.scope, 'machine');
    const f = await generationFixture(t),
      options = {
        installerBytes: await readFile(join(scratch, 'base.msi')),
        files: {
          'recipe.mst': await readFile(join(scratch, 'recipe.mst')),
          'argument.mst': await readFile(join(scratch, 'argument.mst')),
        },
        transforms: ['recipe.mst'],
        msi: { ALLUSERS: '2', MSIINSTALLPERUSER: '' },
      };
    const rejected = await f.build('Combined scope refusal', {
      ...options,
      recipe: { installArgs: 'ALLUSERS=2 TRANSFORMS=argument.mst' },
    });
    assert.equal(rejected.failure?.code, 'MSI_SCOPE_MISMATCH');
    for (const [name, installArgs, names] of [
      ['source-only', 'ALLUSERS=1', ['recipe.mst']],
      ['source-public', 'ALLUSERS=1 TRANSFORMS=argument.mst', ['recipe.mst', 'argument.mst']],
      [
        'duplicate-public',
        'ALLUSERS=1 TRANSFORMS=missing.mst TRANSFORMS=argument.mst',
        ['recipe.mst', 'argument.mst'],
      ],
      [
        'private-public',
        'ALLUSERS=1 transforms=private.mst TRANSFORMS=argument.mst',
        ['recipe.mst', 'argument.mst'],
      ],
    ]) {
      const built = await f.build(name, { ...options, recipe: { installArgs } });
      assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
      const script = (await built.files())['Invoke-AppDeployToolkit.ps1'].toString('utf8'),
        command = script
          .split(/\r?\n/)
          .find((s) => /^\s+Start-ADTMsiProcess -Action Install /.test(s));
      const encoded = command.match(/-Transforms .*FromBase64String\('([^']+)'\)/)[1];
      assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')), names, name);
      assert.equal((command.match(/-Transforms /g) || []).length, 1);
      assert.doesNotMatch(command, /TRANSFORMS=/);
      assert.equal(
        built.result.installationPlan.evidence.find((e) => e.kind === 'msiInspection').scope,
        'machine',
      );
      if (name === 'private-public') assert.match(command, /transforms=private\.mst/);
      assert.ok(!script.includes(f.dataDir));
    }
  },
);
