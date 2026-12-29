import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { contentArtifacts } from '../server/content-artifacts.js';
import { compareContent } from '../server/content-refresh.js';
import { tempDir } from './temp.js';

test(
  'a complete PSADT template can be measured and replayed within the local assessment deadline',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const dir = tempDir('content-full-toolkit-');
    const generated = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        resolve('test/content-preview-fixture.ps1'),
        '-Workspace',
        resolve('.'),
        '-Scratch',
        dir,
        '-FullToolkit',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(generated.status, 0, generated.stdout + generated.stderr);
    const { root, build } = JSON.parse(
      readFileSync(join(dir, 'preview.json'), 'utf8').replace(/^\uFEFF/, ''),
    );
    assert.ok(
      build.sourceManifest.some(
        (entry) => entry.path === 'PSAppDeployToolkit/PSAppDeployToolkit.psm1',
      ),
    );
    const began = performance.now();
    const actual = await contentArtifacts(root, { mode: 'measure', build });
    const measuredMs = performance.now() - began;
    const scratch = join(dir, 'content-preview-full-toolkit');
    mkdirSync(scratch);
    const previewStart = performance.now();
    const expected = await contentArtifacts(root, {
      mode: 'preview',
      build,
      recipe: build.recipe,
      release: build.release,
      settings: build.settings,
      dataDir: dir,
      scratch,
    });
    assert.equal(compareContent(actual, expected, true).state, 'current');
    assert.equal(existsSync(scratch), false);
    t.diagnostic(
      JSON.stringify({
        measuredMs,
        previewMs: performance.now() - previewStart,
        sourceFiles: build.sourceManifest.length,
      }),
    );
  },
);
