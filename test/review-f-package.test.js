import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';
test('F7 packaging uses a user-writable default stage without a host ACL/elevation step', () => {
  const root = tempDir('review-f-package-'),
    pkg = { name: 'fixture', version: '1.0.0' };
  writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
  writeFileSync(
    join(root, 'package-lock.json'),
    JSON.stringify({
      name: pkg.name,
      version: pkg.version,
      lockfileVersion: 3,
      packages: { '': pkg },
    }),
  );
  mkdirSync(join(root, 'powershell'));
  writeFileSync(
    join(root, 'powershell/Protect-PlatformStage.ps1'),
    "throw 'Build machines must not require the host ACL helper'",
  );
  for (const args of [
    ['init'],
    ['add', '.'],
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-m',
      'fixture',
    ],
  ])
    execFileSync('git', args, { cwd: root, stdio: 'pipe', windowsHide: true });
  const result = spawnSync(process.execPath, [resolve('tools/package-release.mjs')], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ProgramData: join(root, 'host-only'), NODE_DISABLE_COMPILE_CACHE: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  const { stage } = JSON.parse(result.stdout);
  assert.ok(stage.startsWith(join(root, '.research')));
  assert.equal(JSON.parse(readFileSync(join(stage, 'release-manifest.json'))).version, '1.0.0');
});
