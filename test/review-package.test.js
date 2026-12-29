import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { npmScript, stageReleaseDependencies } from '../tools/release-dependencies.mjs';
import { tempDir } from './temp.js';
test('release dependencies ignore poisoned working files and fail corrupted lock integrity', async () => {
  const root = tempDir('review-package-'),
    stage = tempDir('review-stage-'),
    dependency = join(root, 'dependency');
  mkdirSync(dependency);
  writeFileSync(
    join(dependency, 'package.json'),
    JSON.stringify({ name: 'fixture-dependency', version: '1.0.0' }),
  );
  writeFileSync(join(dependency, 'index.js'), 'verified package');
  const npm = npmScript(),
    run = (...args) =>
      execFileSync(process.execPath, [npm, ...args], {
        env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
        cwd: root,
        encoding: 'utf8',
        windowsHide: true,
      });
  run('pack', dependency, '--json');
  const serve = join(root, 'serve.cjs');
  writeFileSync(
    serve,
    "const http=require('node:http'),fs=require('node:fs');const bytes=fs.readFileSync(process.argv[2]);http.createServer((q,s)=>s.end(bytes)).listen(0,'127.0.0.1',function(){process.send(this.address().port);});",
  );
  const child = fork(serve, [join(root, 'fixture-dependency-1.0.0.tgz')], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
  });
  try {
    const port = await new Promise((resolve, reject) => {
        child.once('message', resolve);
        child.once('error', reject);
      }),
      url = 'http://127.0.0.1:' + port + '/fixture.tgz',
      pkg = { name: 'fixture', version: '1.0.0', dependencies: { 'fixture-dependency': url } },
      integrity =
        'sha512-' +
        createHash('sha512')
          .update(readFileSync(join(root, 'fixture-dependency-1.0.0.tgz')))
          .digest('base64');
    writeFileSync(join(root, 'package.json'), JSON.stringify(pkg));
    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        lockfileVersion: 3,
        packages: {
          '': pkg,
          'node_modules/fixture-dependency': { version: '1.0.0', resolved: url, integrity },
        },
      }),
    );
    mkdirSync(join(root, 'node_modules/fixture-dependency'), { recursive: true });
    writeFileSync(join(root, 'node_modules/fixture-dependency/index.js'), 'poison');
    stageReleaseDependencies(root, stage);
    assert.equal(
      readFileSync(join(stage, 'node_modules/fixture-dependency/index.js'), 'utf8'),
      'verified package',
    );
    const lock = JSON.parse(readFileSync(join(root, 'package-lock.json')));
    lock.packages['node_modules/fixture-dependency'].integrity =
      'sha512-' + Buffer.alloc(64).toString('base64');
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify(lock));
    const rejected = tempDir('review-rejected-');
    assert.throws(() => stageReleaseDependencies(root, rejected), /Command failed/);
    assert.equal(existsSync(join(rejected, 'node_modules')), false);
  } finally {
    await new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill();
    });
  }
});
