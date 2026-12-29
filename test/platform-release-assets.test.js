import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:https';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { certificate, privateKey } from './test-certificate.js';
import { tempDir } from './temp.js';

function verify(root, port) {
  return new Promise((fulfill, reject) => {
    const child = spawn(
      process.execPath,
      [
        resolve('tools/verify-release-assets.mjs'),
        root,
        '0.42.0',
        ...(port === undefined ? [] : [String(port)]),
      ],
      { windowsHide: true },
    );
    let stdout = '',
      stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (status) => fulfill({ status, stdout, stderr }));
  });
}

async function fixture(t, tls = { cert: certificate, key: privateKey }) {
  const root = tempDir('flytimp-release-assets-'),
    html = '<meta name="factory-version" content="0.42.0">',
    server = createServer(tls, (request, response) => {
      if (request.url !== '/index.html') {
        response.writeHead(404).end();
        return;
      }
      response.end(html);
    });
  server.on('tlsClientError', () => {});
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(
    () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(done);
      }),
  );
  mkdirSync(join(root, 'data/private'), { recursive: true });
  writeFileSync(join(root, 'data/private/https-public.cer'), certificate);
  writeFileSync(
    join(root, 'data/private/server.json'),
    JSON.stringify({ port: server.address().port }),
  );
  writeFileSync(
    join(root, 'release-manifest.json'),
    JSON.stringify({
      version: '0.42.0',
      files: [
        { path: 'public/index.html', sha256: createHash('sha256').update(html).digest('hex') },
      ],
    }),
  );
  return { root, port: server.address().port };
}

test('release assets verify with the installed HTTPS port or an explicit private validation port', async (t) => {
  const { root, port } = await fixture(t);
  const normal = await verify(root);
  assert.equal(normal.status, 0, normal.stderr);
  // The production port stays owned by the maintenance listener during private validation.
  writeFileSync(join(root, 'data/private/server.json'), JSON.stringify({ port: 1 }));
  const isolated = await verify(root, port);
  assert.equal(isolated.status, 0, isolated.stderr);
  const evidence = JSON.parse(readFileSync(join(root, 'data/release-0420-assets.json'), 'utf8'));
  assert.equal(evidence.tlsVerified, true);
  assert.equal(evidence.status, 'passed');
  assert.deepEqual(evidence.checks, [{ path: 'index.html', status: 'passed' }]);
});

test('private release validation rejects a different HTTPS certificate', async (t) => {
  const untrusted = await import('./test-certificate.js?private-validation-untrusted'),
    { root, port } = await fixture(t, { cert: untrusted.certificate, key: untrusted.privateKey }),
    result = await verify(root, port);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /self-signed certificate|certificate verify|CERT_/i);
  assert.equal(existsSync(join(root, 'data/release-0420-assets.json')), false);
});

test('release validation rejects invalid explicit ports before making a request', async (t) => {
  const { root } = await fixture(t);
  for (const port of [0, 65536, '127.0.0.1:1234', '-1']) {
    const result = await verify(root, port);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /valid private validation port/);
  }
});
