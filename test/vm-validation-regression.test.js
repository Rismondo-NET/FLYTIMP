import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { vmValidationFixture, finishVmRun } from './vm-validation-fixture.js';
import { fileHash } from '../server/reuse.js';
import { tempDir } from './temp.js';

const request = (c) => ({
  buildId: c.build.id,
  templateId: c.template.id,
  scenarios: ['clean-install'],
  confirmDisposable: true,
});

test('two concurrent preparations can queue only one run and configuration changes invalidate the other', async () => {
  const c = await vmValidationFixture();
  try {
    const results = await Promise.allSettled(
      [1, 2].map(() =>
        c.service.requestRun(c.store.get('tenant', 'local'), request(c), 'operator'),
      ),
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(c.store.all('vmValidationRun').length, 1);
    c.service.cancel(
      c.store.get('tenant', 'local'),
      c.store.all('vmValidationRun')[0].id,
      'operator',
    );
    await c.service.tick();
    let changed = false;
    c.transport.afterRequest = async ({ path }) => {
      if (path.endsWith('/status/current') && !changed) {
        changed = true;
        await c.service.configure(
          {
            enabled: false,
            url: 'https://other.invalid:8006',
            tokenId: 'lab@pve!validation',
            protectedVmIds: [7000],
          },
          'admin',
        );
      }
    };
    await assert.rejects(
      () => c.service.requestRun(c.store.get('tenant', 'local'), request(c), 'operator'),
      /state changed/,
    );
    assert.equal(c.store.all('vmValidationRun').length, 1);
    assert.equal(c.transport.calls.filter((r) => r.path.endsWith('/clone')).length, 0);
  } finally {
    c.store.close();
  }
});

test('cancellation during result read or asynchronous evidence verification cannot record a pass', async () => {
  for (const point of ['file-read', 'evidence']) {
    const c = await vmValidationFixture();
    try {
      const run = await c.service.requestRun(
        c.store.get('tenant', 'local'),
        request(c),
        'operator',
      );
      if (point === 'file-read')
        c.transport.afterRequest = ({ path }) => {
          if (path.includes('/file-read?'))
            c.service.cancel(c.store.get('tenant', 'local'), run.id, 'operator');
        };
      else {
        const attach = c.readiness.attach.bind(c.readiness);
        c.readiness.attach = async (...args) => {
          await new Promise((resolve) => setImmediate(resolve));
          c.service.cancel(c.store.get('tenant', 'local'), run.id, 'operator');
          return attach(...args);
        };
      }
      assert.equal((await finishVmRun(c, run.id)).status, 'cancelled');
      assert.equal(c.store.all('validationEvidence').length, 0);
      assert.deepEqual([...c.transport.vms.keys()], [8000]);
    } finally {
      c.store.close();
    }
  }
});

test('Proxmox missing-config HTTP 500 is reconciled by inventory after owned deletion', async () => {
  const c = await vmValidationFixture();
  try {
    const original = c.transport.request.bind(c.transport);
    c.transport.request = async (...args) => {
      try {
        return await original(...args);
      } catch (error) {
        if (error.status === 404) error.status = 500;
        throw error;
      }
    };
    const run = await c.service.requestRun(c.store.get('tenant', 'local'), request(c), 'operator');
    const result = await finishVmRun(c, run.id);
    assert.equal(result.status, 'completed', result.error);
    assert.equal(c.transport.calls.filter((r) => r.method === 'DELETE').length, 1);
  } finally {
    c.store.close();
  }
});

test('nonzero guest runner completion cannot attach its stale passing result file', async () => {
  const c = await vmValidationFixture();
  try {
    c.transport.afterRequest = ({ path, body, result }) => {
      if (path.endsWith('/exec') && body.command.includes('-ManifestPath'))
        c.transport.processes.get(result.pid).exitcode = 1;
    };
    const run = await c.service.requestRun(c.store.get('tenant', 'local'), request(c), 'operator');
    const result = await finishVmRun(c, run.id);
    assert.equal(result.status, 'failed');
    assert.match(result.error, /did not exit successfully/);
    assert.equal(c.store.all('validationEvidence').length, 0);
  } finally {
    c.store.close();
  }
});

test('large real-sized source manifests transfer in bounded API chunks', async () => {
  const c = await vmValidationFixture();
  try {
    const sourceManifest = [...c.build.sourceManifest];
    await mkdir(join(c.build.sourcePath, 'SupportFiles'), { recursive: true });
    for (let i = 0; i < 300; i++) {
      const path =
          'SupportFiles/' +
          String(i).padStart(4, '0') +
          '-runtime-file-with-a-realistic-module-path-length.txt',
        full = join(c.build.sourcePath, path);
      await writeFile(full, 'fixture payload');
      sourceManifest.push({ path, bytes: 15, sha256: await fileHash(full) });
    }
    c.store.put('build', { ...c.build, sourceManifest });
    const run = await c.service.requestRun(c.store.get('tenant', 'local'), request(c), 'operator');
    const result = await finishVmRun(c, run.id, 200);
    assert.equal(result.status, 'completed', result.error);
    const manifestWrites = c.transport.calls.filter(
      (r) => r.path.endsWith('/file-write') && r.body.file.includes('manifest-part-'),
    );
    assert.ok(manifestWrites.length > 1);
    assert.ok(
      c.transport.calls
        .filter((r) => r.path.endsWith('/file-write'))
        .every((r) => Buffer.byteLength(JSON.stringify(r.body)) < 64 * 1024),
    );
    assert.equal(c.store.all('validationEvidence')[0].level, 'simulated');
  } finally {
    c.store.close();
  }
});

test('source manifest rejects omitted generated scripts and Windows path collisions before cloning', async () => {
  for (const change of [
    (manifest) => manifest.filter((f) => f.path !== 'Invoke-AppDeployToolkit.ps1'),
    (manifest) => [...manifest, { ...manifest[0], path: manifest[0].path.toUpperCase() }],
  ]) {
    const c = await vmValidationFixture();
    try {
      c.store.put('build', { ...c.build, sourceManifest: change(c.build.sourceManifest) });
      await assert.rejects(
        () => c.service.requestRun(c.store.get('tenant', 'local'), request(c), 'operator'),
        /manifest/,
      );
      assert.equal(c.transport.calls.filter((r) => r.path.endsWith('/clone')).length, 0);
    } finally {
      c.store.close();
    }
  }
});

test(
  'guest scenario definitions verify comparison installations and reject malformed detection output without running installers',
  { skip: process.platform !== 'win32' },
  () => {
    const dir = tempDir('factory-vm-runner-unit-'),
      script = join(dir, 'verify.ps1'),
      target = resolve('powershell/Invoke-VMValidation.ps1').replaceAll("'", "''");
    writeFileSync(
      script,
      `$ErrorActionPreference='Stop'\n$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile('${target}',[ref]$tokens,[ref]$errors);if($errors.Count){throw ($errors|Out-String)}\nforeach($name in @('Actions','Test-GeneratedValidationResult')){$function=$ast.Find({param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name},$true);Invoke-Expression $function.Extent.Text}\n$newer=@(Actions 'update-newer');if($newer[2].package -ne 'newer' -or $newer[2].kind -ne 'detect' -or -not $newer[2].expect -or $newer[3].kind -ne 'detect' -or -not $newer[3].expect){throw 'Newer installation was not verified'}\nforeach($scenario in @('upgrade','update-older')){$actions=@(Actions $scenario);if($actions[2].package -ne 'previous' -or $actions[2].kind -ne 'detect'){throw 'Previous installation was not verified'}}\nforeach($bad in @(@{exitCode=2;output=''},@{exitCode=0;output=''},@{exitCode=1;output='unexpected'})){$rejected=$false;try{Test-GeneratedValidationResult 'detect' $bad|Out-Null}catch{$rejected=$true};if(-not $rejected){throw 'Malformed detection accepted'}}\nif((Test-GeneratedValidationResult 'detect' @{exitCode=1;output=''}) -ne $false){throw 'Valid absence rejected'}\nif((Test-GeneratedValidationResult 'detect' @{exitCode=0;output='1.2.3'}) -ne $true){throw 'Valid detection rejected'}\n`,
    );
    const result = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
      { encoding: 'utf8', windowsHide: true, timeout: 60000 },
    );
    assert.equal(result.status, 0, result.stderr + result.stdout);
  },
);

test('new lab configuration requires explicitly selected protected VM IDs', async () => {
  const c = await vmValidationFixture();
  try {
    const config = {
      enabled: false,
      url: 'https://pve.invalid:8006',
      tokenId: 'lab@pve!validation',
    };
    c.store.remove('vmValidationConfig', 'proxmox');
    await assert.rejects(
      () => c.service.configure({ ...config, tokenSecret: 'fixture-secret-only' }, 'admin'),
      /protectedVmIds/,
    );
    await assert.rejects(
      () =>
        c.service.configure(
          { ...config, tokenSecret: 'fixture-secret-only', protectedVmIds: [] },
          'admin',
        ),
      /protectedVmIds/,
    );
    await c.service.configure(
      { ...config, tokenSecret: 'fixture-secret-only', protectedVmIds: [7000] },
      'admin',
    );
    assert.deepEqual(c.service.configView().protectedVmIds, [7000]);
  } finally {
    c.store.close();
  }
});
