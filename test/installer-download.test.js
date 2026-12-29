import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { readFile, readdir, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempDir } from './temp.js';
import { classifySourceFailure } from '../server/source-failures.js';

const bytes = Buffer.from('verified installer media');
const digest = createHash('sha256').update(bytes).digest('hex');
async function fixture(options = {}) {
  const module = await import('../server/installer-download.js').catch((error) => {
    if (error.code === 'ERR_MODULE_NOT_FOUND') return {};
    throw error;
  });
  assert.equal(
    typeof module.InstallerDownloads,
    'function',
    'Verified installer transport is missing',
  );
  const dir = tempDir('installer-download-');
  const calls = [],
    reservations = new Set();
  const responses = options.responses || [{ status: 200, body: bytes }];
  const storage = {
    check() {},
    reserve(id) {
      reservations.add(id);
    },
    written() {},
    release(id) {
      reservations.delete(id);
    },
  };
  const request = (url, config, callback) => {
    const req = new EventEmitter();
    req.destroy = (error) => {
      if (error) req.emit('error', error);
    };
    req.end = () =>
      queueMicrotask(() => {
        config.lookup(url.hostname, { all: true }, (error, answers) => {
          if (error) return req.destroy(error);
          calls.push({ host: url.hostname, addresses: answers, headers: config.headers });
          const next = responses.shift();
          if (next.error) return req.destroy(next.error);
          if (next.timeout) return req.emit('timeout');
          const res = next.stream || Readable.from(next.body === undefined ? [] : [next.body]);
          res.statusCode = next.status;
          res.headers = next.headers || {};
          callback(res);
        });
      });
    return req;
  };
  const download = new module.InstallerDownloads(null, dir, {
    request,
    storage,
    resolve: async () => [{ address: '8.8.8.8', family: 4 }],
    now: () => Date.parse('2026-10-23T12:00:00.000Z'),
    ...options,
  });
  const recipe = {
    source: 'winget',
    wingetId: 'Vendor.App',
    architecture: 'x64',
    allowedHosts: ['vendor.example'],
  };
  const release = {
    source: 'winget',
    version: '1.2.3',
    architecture: 'x64',
    type: 'exe',
    uri: 'https://vendor.example/setup.exe',
    sha256: digest,
  };
  return {
    download,
    recipe,
    release,
    calls,
    reservations,
    dir,
    run: (onProgress) => download.download('customer', recipe, release, randomUUID(), onProgress),
  };
}

test('a connection failure tries the next pinned address from the same DNS result', async () => {
  const first = { address: '8.8.8.8', family: 4 };
  const second = { address: '1.1.1.1', family: 4 };
  let lookups = 0;
  const f = await fixture({
    resolve: async () => {
      lookups++;
      return [first, second];
    },
    responses: [
      { error: Object.assign(new Error('Connection refused'), { code: 'ECONNREFUSED' }) },
      { status: 200, body: bytes },
    ],
  });
  const result = await f.run();
  try {
    assert.equal(lookups, 1);
    assert.deepEqual(
      f.calls.map((call) => call.addresses),
      [[first], [second]],
    );
  } finally {
    await result.cleanup();
  }
});

test('streaming checks free space at reservation, byte and time thresholds, and completion', async () => {
  const started = Date.parse('2026-10-23T12:00:00.000Z'),
    chunk = Buffer.alloc(1024 ** 2, 1),
    hash = createHash('sha256'),
    checkpoints = [];
  let now = started,
    written = 0;
  const storage = {
    reserve() {
      this.check();
    },
    check() {
      checkpoints.push(written / chunk.length);
    },
    written(_id, count) {
      written += count;
      if (written === 17 * chunk.length) now += 2000;
    },
    release() {},
  };
  const f = await fixture({
    now: () => now,
    storage,
    responses: [{ status: 200, stream: Readable.from(Array(20).fill(chunk)) }],
  });
  for (let i = 0; i < 20; i++) hash.update(chunk);
  f.release.sha256 = hash.digest('hex');
  const result = await f.run();
  try {
    assert.equal(result.evidence.bytes, 20 * chunk.length);
    assert.deepEqual(checkpoints, [0, 15, 17, 20]);
  } finally {
    await result.cleanup();
  }
});

test('a final free-space check rejects staging if the reserve was consumed on the last write', async () => {
  let written = false,
    released = false;
  const f = await fixture({
    storage: {
      reserve() {},
      check() {
        if (written) throw Error('Insufficient free disk space');
      },
      written() {
        written = true;
      },
      release() {
        released = true;
      },
    },
  });
  await assert.rejects(f.run(), /Insufficient free disk space/);
  assert.equal(released, true);
  assert.deepEqual(await readdir(join(f.dir, 'private', 'installer-downloads')), []);
});

test('manifest checksum permits CDN redirects and pins each socket to validated DNS answers', async () => {
  const f = await fixture({
    responses: [
      { status: 302, headers: { location: 'https://cdn.example/setup.exe?secret=token' } },
      { status: 307, headers: { location: '/final.exe?signature=private' } },
      { status: 200, body: bytes, headers: { 'content-length': String(bytes.length) } },
    ],
  });
  const result = await f.run();
  assert.deepEqual(await readFile(join(result.plan.root, '0.exe')), bytes);
  assert.deepEqual(
    f.calls.map((c) => c.host),
    ['vendor.example', 'cdn.example', 'cdn.example'],
  );
  assert.ok(f.calls.every((c) => c.addresses[0].address === '8.8.8.8'));
  assert.equal(result.plan.fingerprint, digest.toUpperCase());
  assert.equal(result.evidence.policy, 'source-verified');
  assert.ok(!JSON.stringify(result.evidence).includes('secret'));
  assert.ok(!JSON.stringify(result.evidence).includes('signature'));
  assert.equal(f.reservations.size, 1);
  await result.cleanup();
  assert.equal(f.reservations.size, 0);
  assert.deepEqual(await readdir(join(f.dir, 'private', 'installer-downloads')), []);
});

test('strict host policy rejects an unapproved CDN before requesting it', async () => {
  const f = await fixture({
    responses: [{ status: 302, headers: { location: 'https://cdn.example/setup.exe' } }],
  });
  f.recipe.downloadPolicy = 'approved-hosts';
  await assert.rejects(f.run(), /host is not approved/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.reservations.size, 0);
});

test('private or mixed DNS answers are rejected before any socket is opened', async () => {
  for (const answers of [
    [{ address: '127.0.0.1', family: 4 }],
    [{ address: '10.0.0.1', family: 4 }],
    [
      { address: '8.8.8.8', family: 4 },
      { address: '192.168.1.1', family: 4 },
    ],
    [{ address: '::ffff:127.0.0.1', family: 6 }],
    [{ address: '2001:db8::1', family: 6 }],
  ]) {
    const f = await fixture({ resolve: async () => answers });
    await assert.rejects(f.run(), /public/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.reservations.size, 0);
  }
});

test('every redirect rejects insecure protocols, unusual ports, credentials and private IPs', async () => {
  for (const location of [
    'http://cdn.example/setup.exe',
    'https://cdn.example:8443/setup.exe',
    'https://user:pass@cdn.example/setup.exe',
    'https://127.0.0.1/setup.exe',
    'file:///setup.exe',
  ]) {
    const f = await fixture({ responses: [{ status: 302, headers: { location } }] });
    await assert.rejects(f.run(), /HTTPS|public|credentials/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.reservations.size, 0);
  }
});

test('media mismatch, empty/truncated/oversized responses and network failure remove partial files', async () => {
  for (const response of [
    { status: 200, body: Buffer.from('wrong installer') },
    { status: 200, body: Buffer.alloc(0) },
    { status: 200, body: bytes, headers: { 'content-length': String(bytes.length + 1) } },
    { status: 200, body: bytes, headers: { 'content-length': '500' } },
    { status: 200, body: Buffer.alloc(100) },
    { status: 404 },
    { error: Error('connection failed') },
  ]) {
    const f = await fixture({ responses: [response], maxBytes: 50 });
    await assert.rejects(f.run());
    assert.equal(f.reservations.size, 0);
    assert.deepEqual(await readdir(join(f.dir, 'private', 'installer-downloads')), []);
  }
});

test('malformed checksums and non-WinGet sources never trigger network access', async () => {
  for (const change of [{ sha256: null }, { sha256: 'abc' }, { source: 'manual' }]) {
    const f = await fixture();
    Object.assign(f.release, change);
    await assert.rejects(f.run(), /WinGet|SHA256/);
    assert.equal(f.calls.length, 0);
    assert.equal(f.reservations.size, 0);
  }
});

test('redirect loops and DNS timeout fail within bounded transport limits', async () => {
  const f = await fixture({
    responses: Array.from({ length: 10 }, () => ({
      status: 302,
      headers: { location: '/again.exe' },
    })),
  });
  await assert.rejects(f.run(), /redirect/);
  assert.equal(f.calls.length, 9);
  const slow = await fixture({ timeoutMs: 20, resolve: () => new Promise(() => {}) });
  await assert.rejects(slow.run(), /timed out|abort/i);
  assert.equal(slow.calls.length, 0);
  assert.equal(slow.reservations.size, 0);
});

test('transient HTTP retries validate DNS again and stop before a private rebound socket', async () => {
  let resolutions = 0;
  const f = await fixture({
    retryDelayMs: 1,
    responses: [{ status: 503 }, { status: 200, body: bytes }],
    resolve: async () => [{ address: ++resolutions === 1 ? '8.8.8.8' : '127.0.0.1', family: 4 }],
  });
  await assert.rejects(f.run(), /public/);
  assert.equal(resolutions, 2);
  assert.equal(f.calls.length, 1);
  assert.equal(f.reservations.size, 0);
  const retry = await fixture({
    retryDelayMs: 1,
    responses: [{ status: 429 }, { status: 200, body: bytes }],
  });
  const result = await retry.run();
  assert.equal(retry.calls.length, 2);
  await result.cleanup();
});

test('an existing staging directory is refused without deleting its content', async () => {
  const f = await fixture(),
    id = randomUUID(),
    root = join(f.dir, 'private', 'installer-downloads', id);
  await mkdir(root, { recursive: true });
  await writeFile(join(root, '0.exe'), 'existing content');
  await assert.rejects(f.download.download('customer', f.recipe, f.release, id), /EEXIST/);
  assert.equal(await readFile(join(root, '0.exe'), 'utf8'), 'existing content');
  assert.equal(f.calls.length, 0);
});

for (const [status, retryAfter, delay, expectedClass] of [
  [429, '120', 120000, 'rate-limited'],
  [429, '25200', 25200000, 'rate-limited'],
  [503, 'Fri, 23 Oct 2026 12:03:00 GMT', 180000, 'rate-limited'],
])
  test(`installer HTTP ${status} defers ${delay}ms to the actual CDN Retry-After without immediate retries`, async () => {
    const f = await fixture({
      retryDelayMs: 1,
      responses: [
        { status: 302, headers: { location: 'https://cdn.example/setup.exe?private=token' } },
        { status, headers: { 'retry-after': retryAfter } },
        { status: 200, body: bytes },
      ],
    });
    await assert.rejects(f.run(), (error) => {
      const failure = classifySourceFailure(error);
      assert.equal(failure.code, 'UPSTREAM_HTTP');
      assert.equal(failure.httpStatus, status);
      assert.equal(failure.class, expectedClass);
      assert.equal(failure.retryable, true);
      assert.equal(failure.retryAfterMs, delay);
      assert.equal(failure.host, 'cdn.example');
      assert.doesNotMatch(JSON.stringify(error), /private=token/);
      return true;
    });
    assert.equal(f.calls.length, 2);
    assert.equal(f.reservations.size, 0);
    assert.deepEqual(await readdir(join(f.dir, 'private', 'installer-downloads')), []);
  });

test('exhausted short installer retries retain upstream HTTP facts for durable retries', async () => {
  const f = await fixture({
    retryDelayMs: 1,
    responses: Array.from({ length: 3 }, () => ({ status: 503 })),
  });
  await assert.rejects(f.run(), (error) => {
    const failure = classifySourceFailure(error);
    assert.equal(failure.code, 'UPSTREAM_HTTP');
    assert.equal(failure.httpStatus, 503);
    assert.equal(failure.class, 'transient');
    assert.equal(failure.host, 'vendor.example');
    return true;
  });
  assert.equal(f.calls.length, 3);
});

for (const [code, expectedClass, retryable] of [
  ['ECONNRESET', 'transient', true],
  ['CERT_HAS_EXPIRED', 'configuration', false],
])
  test(`installer socket ${code} retains typed facts and the current redirect host`, async () => {
    const f = await fixture({
      responses: [
        { status: 302, headers: { location: 'https://cdn.example/setup.exe' } },
        { error: Object.assign(Error('localized transport failure'), { code, syscall: 'read' }) },
      ],
    });
    await assert.rejects(f.run(), (error) => {
      const failure = classifySourceFailure(error);
      assert.equal(failure.code, code);
      assert.equal(failure.class, expectedClass);
      assert.equal(failure.retryable, retryable);
      assert.equal(failure.host, 'cdn.example');
      return true;
    });
    assert.equal(f.reservations.size, 0);
  });

test('installer DNS and request timeout failures expose bounded transport facts', async () => {
  for (const [options, expectedCode] of [
    [
      {
        resolve: async () => {
          throw Object.assign(Error('localized DNS failure'), { code: 'EAI_AGAIN' });
        },
      },
      'EAI_AGAIN',
    ],
    [{ responses: [{ timeout: true }] }, 'UPSTREAM_TIMEOUT'],
    [{ timeoutMs: 20, resolve: () => new Promise(() => {}) }, 'UPSTREAM_TIMEOUT'],
  ]) {
    const f = await fixture(options);
    await assert.rejects(f.run(), (error) => {
      const failure = classifySourceFailure(error);
      assert.equal(failure.code, expectedCode);
      assert.equal(failure.class, 'transient');
      assert.equal(failure.retryable, true);
      assert.equal(failure.host, 'vendor.example');
      return true;
    });
    assert.equal(f.reservations.size, 0);
  }
});

test('installer body interruptions keep transport facts while checksum and storage failures stay terminal', async () => {
  const stream = Readable.from(
    (async function* () {
      yield bytes.subarray(0, 3);
      throw Object.assign(Error('localized body failure'), { code: 'ECONNRESET' });
    })(),
  );
  const f = await fixture({ responses: [{ status: 200, stream }] });
  await assert.rejects(f.run(), (error) => {
    const failure = classifySourceFailure(error);
    assert.equal(failure.code, 'ECONNRESET');
    assert.equal(failure.retryable, true);
    assert.equal(failure.host, 'vendor.example');
    return true;
  });
  assert.equal(f.reservations.size, 0);
  assert.deepEqual(await readdir(join(f.dir, 'private', 'installer-downloads')), []);
  const checksum = await fixture({ responses: [{ status: 200, body: Buffer.from('wrong') }] });
  await assert.rejects(checksum.run(), (error) => {
    assert.match(error.message, /SHA256/);
    assert.equal(classifySourceFailure(error).retryable, false);
    return true;
  });
  const storageError = Object.assign(Error('localized disk failure'), { code: 'ENOSPC' });
  const disk = await fixture({
    storage: {
      reserve() {
        throw storageError;
      },
      release() {},
    },
  });
  await assert.rejects(disk.run(), (error) => {
    assert.equal(error, storageError);
    assert.equal(classifySourceFailure(error).retryable, false);
    return true;
  });
});

test('a download reports the received bytes, and a total only when the server gives one', async () => {
  for (const headers of [{ 'content-length': String(bytes.length) }, {}]) {
    const f = await fixture({ responses: [{ status: 200, body: bytes, headers }] }),
      seen = [];
    // What the listener does with a report is not the download's concern.
    const result = await f.run((...sizes) => {
      seen.push(sizes);
      throw Error('listener');
    });
    try {
      assert.deepEqual(seen.at(-1), [
        bytes.length,
        headers['content-length'] ? bytes.length : undefined,
      ]);
    } finally {
      await result.cleanup();
    }
  }
});
