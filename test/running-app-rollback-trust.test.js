import test from 'node:test';
import { windowsTest } from './powershell.js';
import { requireRollbackPremises } from './running-app-rollback-premises.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { rollbackTempDir as tempDir } from './running-app-rollback-temp.js';
import { generationFixture } from './installation-generation-fixture.js';

for (const scenario of ['seam', 'boundary', 'full', 'cached', 'negative'])
  test('real rollback trust and pins: ' + scenario, (t) => {
    if (!requireRollbackPremises(t)) return;
    const r = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-File',
        resolve('test/running-app-rollback-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        tempDir('rollback-trust-'),
        '-Case',
        'trust-' + scenario,
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 45000 },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(r.stdout.includes('ROLLBACK_TRUST_' + scenario.toUpperCase() + '_PASSED'));
  });

windowsTest(
  'real generated packages contain only the documented seam reader and no setter',
  async (t) => {
    const f = await generationFixture(t);
    const build = await f.build('Rollback trust shipping boundary', { type: 'exe' });
    assert.equal(build.process.status, 0, build.process.stdout + build.process.stderr);
    const names = ['FactoryRollbackTestTrustedOwnerSids', 'FactoryRollbackTestTrustBoundary'];
    const helper = join(
      build.outputRoot,
      'Source/SupportFiles/FactoryScripts/RunningAppRollback.ps1',
    );
    const bytes = await readFile(helper);
    assert.deepEqual(bytes, await readFile('powershell/RunningAppRollback.ps1'));
    const text = bytes.toString('utf8');
    const executableText = text
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    for (const name of names) {
      assert.equal(text.split(name).length - 1, 2, 'SHIPPED_SEAM_READER_COUNT: ' + name);
      assert.ok(text.split(/\r?\n/).some((line) => line.startsWith('#') && line.includes(name)));
      assert.equal(
        executableText.split(name).length - 1,
        1,
        'SHIPPED_SEAM_ADDITIONAL_REFERENCE: ' + name,
      );
      assert.ok(
        executableText.includes(
          "Get-Variable -Scope Script -Name '" + name + "' -ErrorAction SilentlyContinue",
        ),
      );
      assert.doesNotMatch(
        executableText,
        new RegExp('\\$(?:script:|env:)?' + name, 'i'),
        'SHIPPED_SEAM_SETTER',
      );
    }
    async function inspect(folder) {
      for (const entry of await readdir(folder, { withFileTypes: true })) {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) await inspect(path);
        else if (/\.(?:ps1|psm1|psd1|json)$/i.test(entry.name) && path !== helper) {
          const other = await readFile(path, 'utf8');
          assert.ok(
            !names.some((name) => other.includes(name)),
            'SHIPPED_SEAM_OUTSIDE_READER: ' + entry.name,
          );
        }
      }
    }
    await inspect(build.outputRoot);
  },
);
