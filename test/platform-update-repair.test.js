import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tempDir } from './temp.js';

test(
  'legacy repair verifies both files, backs them up, is repeatable, and refuses active updates or enforced policies',
  { skip: process.platform !== 'win32' },
  () => {
    const script = resolve('powershell/Repair-PlatformUpdatePolicy.ps1');
    for (const scenario of ['valid', 'tampered', 'active', 'group-policy']) {
      const root = tempDir('flytimp repair '),
        files = ['server/platform-updates.js', 'tools/platform-update-worker.mjs'];
      const source = "const args=['-NoProfile','-NonInteractive','-File',file];\r\n",
        patched = source.replace("'-File'", "'-ExecutionPolicy','Bypass','-File'");
      for (const file of files) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), source);
      }
      mkdirSync(join(root, 'data/private/platform-updates'), { recursive: true });
      const manifest = JSON.stringify({
        version: '0.31.1',
        files: files.map((path) => ({
          path,
          sha256: createHash('sha256').update(source).digest('hex'),
        })),
      });
      writeFileSync(join(root, 'release-manifest.json'), manifest);
      if (scenario === 'tampered') writeFileSync(join(root, files[1]), source + '// changed');
      if (scenario === 'active') {
        mkdirSync(join(root, 'data/private/platform-updates/operation'));
        writeFileSync(
          join(root, 'data/private/platform-updates/operation/state.json'),
          '{"phase":"installing"}',
        );
      }
      const harness = join(root, 'harness.ps1');
      // Only the elevation requirement and policy lookup are replaced in this isolated fixture.
      writeFileSync(
        harness,
        `param($Repair,$Root)\nfunction Get-ExecutionPolicy {param($Scope) '${scenario === 'group-policy' ? 'AllSigned' : 'Undefined'}'}\n$source=[IO.File]::ReadAllText($Repair) -replace '(?m)^#requires -RunAsAdministrator\\r?\\n',''\n& ([ScriptBlock]::Create($source)) -Root $Root\n`,
      );
      const run = () =>
        spawnSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            harness,
            script,
            root,
          ],
          { encoding: 'utf8', windowsHide: true, timeout: 60000 },
        );
      const result = run();
      if (scenario !== 'valid') {
        assert.notEqual(result.status, 0, scenario);
        assert.equal(readFileSync(join(root, files[0]), 'utf8'), source, scenario);
        assert.equal(
          readdirSync(join(root, 'data/private')).filter((p) =>
            p.startsWith('updater-policy-repair-'),
          ).length,
          0,
          scenario,
        );
        continue;
      }
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const backups = readdirSync(join(root, 'data/private')).filter((p) =>
        p.startsWith('updater-policy-repair-'),
      );
      assert.equal(backups.length, 1);
      for (const file of files) {
        assert.equal(readFileSync(join(root, file), 'utf8'), patched);
        assert.equal(readFileSync(join(root, 'data/private', backups[0], file), 'utf8'), source);
      }
      assert.equal(readFileSync(join(root, 'release-manifest.json'), 'utf8'), manifest);
      const again = run();
      assert.equal(again.status, 0, again.stdout + again.stderr);
      assert.match(again.stdout, /already repaired/);
      assert.equal(
        readdirSync(join(root, 'data/private')).filter((p) =>
          p.startsWith('updater-policy-repair-'),
        ).length,
        1,
      );
    }
  },
);
