import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';
import { powershell, generationFixture } from './installation-generation-fixture.js';

test(
  'failed-marker requirement truth tables preserve version and context guards for machine, user, MSIX and MSP',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const scratch = tempDir('factory-resilience-requirements-');
    const setup = powershell('test/update-resilience-requirements-fixture.ps1', [
      '-Workspace',
      resolve('.'),
      '-Scratch',
      scratch,
    ]);
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    const cases = JSON.parse(
      (await readFile(join(scratch, 'cases.json'), 'utf8')).replace(/^\uFEFF/, ''),
    );
    assert.equal(cases.length, 126);
    for (const item of cases) {
      await t.test(item.name, () => {
        const result = powershell(item.path, ['-Explain']);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.equal(
          result.stdout.trim().split(/\r?\n/).at(-1),
          String(item.expected).replace(/^./, (c) => c.toUpperCase()),
        );
        assert.equal(
          result.stdout.includes('A failed update marker exists for this application'),
          item.explain,
        );
      });
    }
  },
);

test(
  'verification ships exactly the generated detection bytes before package signing, and opt-out ships neither helper',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    for (const updateResilience of [undefined, 'off']) {
      const built = await f.build('Resilience verification copy', {
        recipe: { updateResilience },
        payload: { markerId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301' },
      });
      assert.equal(built.process.status, 0, built.process.stdout + built.process.stderr);
      const entries = built.result.sourceManifest.filter((x) =>
        x.path.includes('/FactoryDetect.ps1'),
      );
      if (updateResilience === 'off') assert.equal(entries.length, 0);
      else {
        assert.equal(entries.length, 1);
        assert.deepEqual(
          await readFile(join(built.outputRoot, 'Detect.ps1')),
          await readFile(
            join(built.result.sourcePath, 'SupportFiles/FactoryScripts/FactoryDetect.ps1'),
          ),
        );
        assert.equal(
          built.result.generatedScripts.filter((x) => x.path.endsWith('/FactoryDetect.ps1')).length,
          1,
        );
        const requirement = (await built.files())['Require-Installed.ps1'].toString('utf8');
        assert.match(requirement, /factoryFailedUpdate/);
        assert.match(requirement, /RegistryView\]::Registry64/);
      }
    }
  },
);
