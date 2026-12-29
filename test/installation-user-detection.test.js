import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tempDir } from './temp.js';
import { generationFixture, powershell } from './installation-generation-fixture.js';

test(
  'generated user detection and requirements isolate scope, versions, registry views and service identities',
  { skip: process.platform !== 'win32' },
  () => {
    const scratch = tempDir('user-detection-'),
      setup = powershell('test/installation-user-detection-fixture.ps1', [
        '-Workspace',
        resolve('.'),
        '-Scratch',
        scratch,
      ]);
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    const cases = JSON.parse(
      readFileSync(join(scratch, 'cases.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    for (const c of cases)
      for (const kind of ['detection', 'requirement']) {
        const path = join(scratch, `${c.name}-${kind}.ps1`),
          result = powershell(path),
          status = kind === 'detection' && !c.detected ? 1 : 0,
          expected =
            kind === 'detection' ? (c.detected ? 'Installed' : '') : c.eligible ? 'True' : 'False';
        assert.equal(result.status, status, c.name + ' ' + kind + result.stdout + result.stderr);
        assert.equal(result.stdout.trim(), expected, c.name + ' ' + kind);
        if (c.service) assert.match(result.stderr, /service identity refused/);
        else if (c.error && kind === 'detection') {
          assert.match(result.stderr, /Detection query failed:/);
          assert.ok(result.stderr.includes(c.error), result.stderr);
        } else assert.equal(result.stderr, '', c.name);
        if (c.error && kind === 'requirement') {
          const explained = powershell(path, ['-Explain']);
          assert.equal(explained.status, 0);
          assert.match(explained.stdout, /Requirement query failed:/);
          assert.ok(explained.stdout.includes(c.error), explained.stdout);
          assert.equal(explained.stdout.trim().split(/\r?\n/).at(-1), 'False');
          assert.equal(explained.stderr, '');
        }
      }
  },
);

test(
  'user builds reject machine file detection paths with a structured error',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const f = await generationFixture(t);
    for (const variable of [
      'ProgramFiles',
      'ProgramW6432',
      'ProgramFiles(x86)',
      'ProgramData',
      'WinDir',
    ]) {
      const result = await f.build('Machine probe', {
        recipe: {
          installContext: 'user',
          detectionPath: `%${variable}%\\Fixture`,
          detectionFile: 'app.exe',
        },
      });
      assert.equal(
        result.failure?.code,
        'USER_CONTEXT_UNSUPPORTED_OPTION',
        result.process.stdout + result.process.stderr,
      );
      assert.match(result.failure.error, /user detection must point at the user's profile/);
    }
  },
);
