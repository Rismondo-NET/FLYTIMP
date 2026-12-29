import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { resolve, join } from 'node:path';
import { contentArtifacts } from '../server/content-artifacts.js';
import { githubSelection } from '../server/github-releases.js';

function unfinishedChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    setImmediate(() => child.emit('close', null, 'SIGTERM'));
    return true;
  };
  return child;
}

test('GitHub previews reject changed source selection and replaced assets before replaying retained media', async () => {
  const recipe = {
    source: 'github',
    githubRepository: 'fixture/application',
    githubChannel: 'stable',
    githubTagPattern: '*',
    githubAssetPattern: '*.exe',
    githubInstallerType: 'exe',
    requireSignature: true,
  };
  const release = {
    type: 'exe',
    uri: 'https://api.github.com/repos/fixture/application/releases/assets/1',
    sourceFingerprint: 'retained-asset-identity',
    sha256: null,
    github: {
      repository: recipe.githubRepository,
      selectionHash: createHash('sha256')
        .update(JSON.stringify(githubSelection(recipe)))
        .digest('hex')
        .toUpperCase(),
    },
  };
  for (const changed of [
    { recipe: { ...recipe, githubRepository: 'fixture/replacement' } },
    { recipe: { ...recipe, githubAssetPattern: 'different.exe' } },
    { recipe: { ...recipe, githubChannel: 'prerelease' } },
    { release: { ...release, sourceFingerprint: 'replacement-asset-identity' } },
    { release: { ...release, uri: release.uri.replace('/1', '/2') } },
    { release: { ...release, github: null } },
  ]) {
    await assert.rejects(
      contentArtifacts(
        resolve('.'),
        { mode: 'preview', recipe, release, build: { release }, ...changed },
        1000,
        {
          spawnProcess: () => {
            throw Error('Incompatible retained media reached the PowerShell replay');
          },
        },
      ),
      /GitHub source selection or asset changed.*current build/,
    );
  }
});

test('a helper deadline is reported as a timeout rather than an unexplained assessment failure', async () => {
  const child = unfinishedChild();
  await assert.rejects(
    contentArtifacts(resolve('.'), { mode: 'measure', build: {} }, 20, {
      spawnProcess: () => child,
    }),
    (error) => error.code === 'CONTENT_ASSESSMENT_TIMEOUT' && /20 ms/.test(error.message),
  );
});

test(
  'a completed helper survives delayed parent delivery of its exit and output',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    const started = Date.now();
    const timeoutMs = 2000;
    const killResults = [];
    const result = await contentArtifacts(resolve('.'), { mode: 'measure', build: {} }, timeoutMs, {
      spawnProcess: () => {
        const child = spawn(
          process.execPath,
          [
            '-e',
            `process.stdin.resume();
          process.stdin.once('end', () => {
            process.stderr.write('ready');
            setTimeout(() => process.stdout.write(JSON.stringify({
              schema: 1, detection: 'completed', completedAt: Date.now()
            })), 80);
          });`,
          ],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        const kill = child.kill.bind(child);
        child.kill = (...args) => {
          const result = kill(...args);
          killResults.push(result);
          return result;
        };
        child.stderr.once('data', () => {
          setImmediate(() => {
            // The child finishes independently while Node cannot deliver its exit callback.
            const until = performance.now() + timeoutMs + 200;
            while (performance.now() < until) {}
          });
        });
        return child;
      },
    });
    assert.equal(result.detection, 'completed');
    assert.ok(result.completedAt - started < timeoutMs, 'The child completed before its deadline');
    assert.deepEqual(
      killResults,
      [false],
      'The deadline could not terminate the already-exited child',
    );
  },
);

test('a real helper still running at its deadline is terminated and reported as a timeout', async () => {
  let child;
  await assert.rejects(
    contentArtifacts(resolve('.'), { mode: 'measure', build: {} }, 100, {
      spawnProcess: () =>
        (child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        })),
    }),
    (error) => error.code === 'CONTENT_ASSESSMENT_TIMEOUT',
  );
  assert.ok(child.killed);
});

test('a helper exceeding its output limit has a distinct failure cause', async () => {
  const child = unfinishedChild();
  child.stdin.on('finish', () => {
    child.stdout.write('x'.repeat(1024 * 1024 + 1));
  });
  await assert.rejects(
    contentArtifacts(resolve('.'), { mode: 'measure', build: {} }, 1000, {
      spawnProcess: () => child,
    }),
    (error) => error.code === 'CONTENT_ASSESSMENT_OUTPUT_LIMIT',
  );
});

test('oversized buffered output is rejected even when the helper has already exited', async () => {
  const child = unfinishedChild();
  child.kill = () => false;
  child.stdin.on('finish', () => {
    setImmediate(() => {
      child.emit('exit', 0);
      child.stdout.write('x'.repeat(1024 * 1024 + 1));
      child.emit('close', 0);
    });
  });
  await assert.rejects(
    contentArtifacts(resolve('.'), { mode: 'measure', build: {} }, 1000, {
      spawnProcess: () => child,
    }),
    (error) => error.code === 'CONTENT_ASSESSMENT_OUTPUT_LIMIT',
  );
});

test('artifact PowerShell launch uses the server runtime, execution-policy bypass and JSON stdin', async () => {
  const root = resolve('.');
  const payload = { mode: 'measure', build: { id: 'reviewed-build' } };
  let request;
  let input = '';
  const result = await contentArtifacts(root, payload, 1000, {
    spawnProcess: (command, args, options) => {
      request = { command, args, options };
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {
        throw Error('The local fixture must complete without a timeout');
      };
      child.stdin.on('data', (chunk) => {
        input += chunk;
      });
      child.stdin.on('finish', () => {
        setImmediate(() => {
          child.stdout.end(JSON.stringify({ schema: 1, detection: 'semantic-hash' }));
          child.emit('close', 0);
        });
      });
      return child;
    },
  });
  assert.equal(request.command, process.env.FACTORY_POWERSHELL || 'powershell.exe');
  assert.deepEqual(request.args, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    join(root, 'tools/content-artifacts.ps1'),
  ]);
  const { env, ...options } = request.options;
  assert.equal(env.FACTORY_NODE_EXECUTABLE, process.execPath);
  assert.deepEqual(options, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  assert.deepEqual(JSON.parse(input), { root, ...payload });
  assert.deepEqual(result, { schema: 1, detection: 'semantic-hash' });
});

test(
  'requirement fingerprints reflect effective Intune x86 targeting',
  { skip: process.platform !== 'win32' },
  async () => {
    const measure = (targetArchitectures) =>
      contentArtifacts(resolve('.'), {
        mode: 'measure',
        build: {
          recipe: { architecture: 'x86' },
          settings: {},
          architectureEvidence: { targetArchitectures },
        },
      });
    const legacy = await measure(undefined),
      both = await measure(['x86', 'x64']),
      restricted = await measure(['x86']);
    assert.ok(legacy.requirementProperties);
    assert.equal(legacy.requirementProperties, both.requirementProperties);
    assert.notEqual(restricted.requirementProperties, both.requirementProperties);
  },
);
