import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

test(
  'Intune vendor helper sends Unicode JSON as UTF-8 over HTTP for creation and edits',
  { skip: process.platform !== 'win32', timeout: 90000 },
  async () => {
    const requests = [],
      server = http.createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        requests.push({
          type: req.headers['content-type'],
          method: req.method,
          bytes: Buffer.concat(chunks),
        });
        res.setHeader('content-type', 'application/json');
        res.end('{}');
      });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    let child;
    try {
      child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          resolve('test/intune-encoding-fixture.ps1'),
          '-Workspace',
          resolve('.'),
          '-Endpoint',
          `http://127.0.0.1:${server.address().port}/`,
        ],
        { windowsHide: true },
      );
      let output = '';
      child.stdout.on('data', (b) => (output += b));
      child.stderr.on('data', (b) => (output += b));
      const timer = setTimeout(() => child.kill(), 60000);
      let code;
      try {
        code = await new Promise((r, j) => {
          child.on('exit', r);
          child.on('error', j);
        });
      } finally {
        clearTimeout(timer);
      }
      assert.equal(code, 0, output);
      assert.equal(requests.length, 3, output);
      assert.deepEqual(
        requests.map((r) => r.method),
        ['POST', 'PATCH', 'PUT'],
      );
      for (const request of requests) {
        assert.match(request.type, /application\/json; charset=utf-8/i);
        const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(request.bytes));
        for (const key of ['description', 'displayName', 'publisher', 'notes'])
          assert.equal(data[key], 'Windows® ™ ü 中 😀');
      }
    } finally {
      child?.kill();
      await new Promise((r) => server.close(r));
    }
  },
);
