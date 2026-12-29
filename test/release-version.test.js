import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { createApplication } from '../server/index.js';
import { tempDir } from './temp.js';

test('HTML version and visible sidebar version match the packaged release', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(
    html.includes(`name="factory-version" content="${version}"`),
    'HTML version must match the server',
  );
  const footer = html.match(/<footer class="sidebar-footer"[^]*?<\/footer\s*>/)?.[0];
  assert.match(footer, /class="status-dot"[^]*?Self-hosted console/);
  assert.doesNotMatch(footer, /id="logout"/);
  assert.equal(footer?.match(/<span class="sidebar-version">([^<]+)<\/span\s*>/)?.[1], version);
});

test('console and portal serve canonical public assets with content-based cache validation', async (t) => {
  const now = () => Date.parse('2026-11-25T12:00:00Z');
  const { app, store } = createApplication({ dataDir: tempDir('public-assets-'), now });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const pending = ['/index.html', '/customer-portal.html'];
  const visited = new Set();
  for (const path of pending) {
    if (visited.has(path)) continue;
    visited.add(path);
    const expected = readFileSync(new URL(`../public${path}`, import.meta.url));
    const etag = `"${createHash('sha256').update(expected).digest('hex')}"`;
    const response = await fetch(origin + path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('cache-control'), 'no-cache', path);
    assert.equal(response.headers.get('etag'), etag, path);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), expected, path);

    // An explicit header check uses the HTTP client cache mode that permits a 304.
    const cached = await fetch(origin + path, {
      cache: 'force-cache',
      headers: { 'If-None-Match': etag },
    });
    assert.equal(cached.status, 304, path);

    const source = expected.toString('utf8');
    const references = path.endsWith('.html')
      ? source.matchAll(/\b(?:src|href)="([^"#][^"]*)"/g)
      : path.endsWith('.css')
        ? source.matchAll(/(?:url\(\s*["']?|@import\s+["'])([^\s)"']+)/g)
        : [];
    for (const [, reference] of references) {
      const url = new URL(reference, origin + path);
      if (url.origin !== origin) continue;
      assert.equal(url.search, '', reference);
      pending.push(url.pathname);
    }
  }
  for (const path of ['/app.js', '/customer-portal.js', '/theme.css', '/brand/sign-in-art.jpg'])
    assert.ok(visited.has(path), path);

  const home = await fetch(origin + '/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('cache-control'), 'no-cache');
  assert.equal(
    home.headers.get('content-security-policy'),
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https://raw.githubusercontent.com https://github.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  assert.deepEqual(
    Buffer.from(await home.arrayBuffer()),
    readFileSync(new URL('../public/index.html', import.meta.url)),
  );

  const legacy = await fetch(origin + '/style.css?v=0.43.0', {
    cache: 'force-cache',
    headers: { 'If-None-Match': '"old-release"' },
  });
  assert.equal(legacy.status, 200);
  assert.deepEqual(
    Buffer.from(await legacy.arrayBuffer()),
    readFileSync(new URL('../public/style.css', import.meta.url)),
  );
});

test('public assets change ETag after a same-size rewrite with the original mtime', async (t) => {
  const now = () => Date.parse('2026-11-25T12:00:00Z'),
    root = tempDir('asset-rewrite-'),
    publicDir = join(root, 'public'),
    file = join(publicDir, 'fixture.js'),
    original = 'const version = 1;\n',
    replacement = 'const version = 2;\n',
    timestamp = now() / 1000;
  mkdirSync(publicDir);
  writeFileSync(file, original);
  utimesSync(file, timestamp, timestamp);
  const before = statSync(file);

  const { app, store } = createApplication({ dataDir: join(root, 'data'), publicDir, now });
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/fixture.js`;
  const first = await fetch(url);
  assert.equal(first.status, 200);
  assert.equal(await first.text(), original);
  const oldETag = first.headers.get('etag');
  assert.equal(oldETag, `"${createHash('sha256').update(original).digest('hex')}"`);

  writeFileSync(file, replacement);
  utimesSync(file, timestamp, timestamp);
  const after = statSync(file);
  assert.equal(after.ino, before.ino);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);

  const response = await fetch(url, {
    cache: 'force-cache',
    headers: { 'If-None-Match': oldETag },
  });
  assert.equal(response.status, 200);
  const newETag = response.headers.get('etag');
  assert.notEqual(newETag, oldETag);
  assert.equal(newETag, `"${createHash('sha256').update(replacement).digest('hex')}"`);
  assert.equal(await response.text(), replacement);
});
