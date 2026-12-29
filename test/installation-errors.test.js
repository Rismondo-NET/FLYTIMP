import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, copyFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { bridge } from '../server/bridge.js';
import { Worker } from '../server/worker.js';
import { Store } from '../server/store.js';
import { defaults } from '../server/domain.js';
import { tempDir } from './temp.js';

test(
  'structured and uncoded PowerShell Build failures pass through the real bridge into job codes',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const root = tempDir('factory-errors-'),
      ps = join(root, 'powershell');
    await mkdir(ps);
    await copyFile('powershell/Invoke-Factory.ps1', join(ps, 'Invoke-Factory.ps1'));
    await writeFile(join(ps, 'IntuneCulture.ps1'), '');
    await writeFile(
      join(ps, 'Factory.Core.ps1'),
      `. '${resolve('powershell/Factory.Core.ps1').replaceAll("'", "''")}'\nfunction New-FactoryBuild($Job){ if($Job.testCode){New-FactoryError -Code $Job.testCode -Message 'Fixture build failed'};throw 'Fixture build failed' }`,
    );
    const seed = JSON.parse(await readFile('catalog/recipes.json', 'utf8'))[0];
    for (const code of ['MSI_SCOPE_MISMATCH', undefined, 'lowercase', 'A'.repeat(81), 'BAD\n']) {
      const store = new Store(':memory:');
      t.after(() => store.close());
      store.put('tenant', { id: 'local' });
      const recipe = store.put('recipe', { ...seed, tenantId: 'local' });
      const worker = new Worker(store, {}, resolve('.'), root, (_root, action, payload) =>
        bridge(root, action, { ...payload, testCode: code }),
      );
      const job = worker.enqueue(
        'build',
        'local',
        {
          recipeId: recipe.id,
          recipe,
          release: { type: 'msi', version: '1.0', architecture: 'x64' },
          settings: defaults,
        },
        'operator',
      );
      await worker.run(job);
      const failed = store.get('job', job.id);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.error, 'Fixture build failed');
      assert.equal(failed.code, code === 'MSI_SCOPE_MISMATCH' ? code : undefined);
    }
    // Independently verify Node rejects malformed codes even if a worker sends them verbatim.
    for (const code of ['VALID_CODE', 'bad-code', 'BAD\n', 42]) {
      await writeFile(
        join(ps, 'Invoke-Factory.ps1'),
        `[Console]::Out.WriteLine('${('FACTORY_RESULT:' + JSON.stringify({ ok: false, error: 'Fixture error', code })).replaceAll("'", "''")}');exit 1`,
      );
      await assert.rejects(
        bridge(root, 'Build', {}),
        (error) =>
          error.message === 'Fixture error' &&
          error.code === (code === 'VALID_CODE' ? code : undefined),
      );
    }
  },
);
