import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { profileFixture } from './profile-fixture.js';
import { certificate } from './test-certificate.js';
import { passwordHash } from '../server/security.js';
import { tempDir } from './temp.js';

test('installation address is seeded once; HTTPS status is administrator-only and never returns private listener material', async () => {
  const dir = tempDir('flytimp-https-status-'),
    privateDir = join(dir, 'private');
  mkdirSync(privateDir);
  writeFileSync(
    join(privateDir, 'server.json'),
    JSON.stringify({
      publicUrl: 'https://console.example.com:8443',
      port: 8443,
      pfx: 'private-secret-path',
      passphrase: 'private-secret-password',
    }),
  );
  writeFileSync(join(privateDir, 'https-public.cer'), certificate);
  const f = await profileFixture(dir);
  try {
    assert.equal(
      f.store.get('authPolicy', 'console').publicUrl,
      'https://console.example.com:8443',
    );
    assert.equal((await fetch(f.base + '/api/https-settings')).status, 401);
    const response = await f.api('/https-settings');
    assert.equal(response.status, 200);
    assert.equal(response.data.configured, true);
    assert.ok(response.data.certificate.fingerprint);
    assert.doesNotMatch(JSON.stringify(response.data), /private-secret/);
    f.store.put('authPolicy', {
      ...f.store.get('authPolicy', 'console'),
      publicUrl: 'https://saved.example.com',
    });
    f.store.put('user', {
      id: 'viewer',
      role: 'viewer',
      name: 'Viewer',
      tenantIds: ['*'],
      passwordHash: passwordHash('Fixture viewer password'),
    });
    await f.login('viewer', 'Fixture viewer password');
    assert.equal((await f.api('/https-settings')).status, 403);
  } finally {
    await f.close();
  }
  const reopened = await profileFixture(dir);
  try {
    assert.equal(
      reopened.store.get('authPolicy', 'console').publicUrl,
      'https://saved.example.com',
    );
  } finally {
    await reopened.close();
  }
});

test('mail preview is authenticated, customer-scoped and sandboxed without sending', async () => {
  const f = await profileFixture();
  try {
    f.store.put('tenant', { id: 'mail-a', name: 'Allowed customer', settings: {} });
    f.store.put('tenant', { id: 'mail-b', name: 'Another customer', settings: {} });
    const path = '/tenants/mail-a/notifications/preview/html';
    assert.equal((await fetch(f.base + '/api' + path)).status, 401);
    const login = await fetch(f.base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'Isolated profiles fixture 2026' }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const response = await fetch(f.base + '/api' + path, { headers: { cookie } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /sandbox allow-same-origin/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(await response.text(), /href=|<script/i);
    f.store.put('user', {
      id: 'scoped',
      role: 'viewer',
      name: 'Scoped',
      tenantIds: ['mail-a'],
      passwordHash: passwordHash('Fixture scoped password'),
    });
    await f.login('scoped', 'Fixture scoped password');
    assert.equal((await f.api('/tenants/mail-b/notifications/preview')).status, 404);
    assert.equal((await f.api('/tenants/mail-a/notifications/preview')).status, 200);
    assert.equal(f.store.all('notificationOutbox').length, 0);
  } finally {
    await f.close();
  }
});

test('host certificate renewal refuses queued work and an independently running platform update', () => {
  const root = tempDir('flytimp-idle-');
  mkdirSync(join(root, 'data'), { recursive: true });
  const db = new DatabaseSync(join(root, 'data/factory.sqlite'));
  db.exec(
    "CREATE TABLE records(kind TEXT NOT NULL,id TEXT NOT NULL,tenant TEXT NOT NULL DEFAULT '',body TEXT NOT NULL,PRIMARY KEY(kind,id))",
  );
  const check = () =>
    spawnSync(
      process.execPath,
      ['--no-warnings', resolve('tools/verify-installation.mjs'), 'idle', root],
      { encoding: 'utf8' },
    );
  const put = (kind, row) =>
    db
      .prepare('INSERT INTO records(kind,id,body) VALUES (?,?,?)')
      .run(kind, row.id, JSON.stringify(row));
  try {
    assert.equal(check().status, 0);
    put('job', { id: 'queued-build', status: 'queued' });
    assert.equal(check().status, 1);
    db.exec('DELETE FROM records');
    put('platformUpdate', { id: 'current', operationId: 'fixture', phase: 'prepared' });
    const folder = join(root, 'data/private/platform-updates/fixture');
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, 'state.json'),
      JSON.stringify({ operationId: 'fixture', phase: 'installing' }),
    );
    assert.equal(check().status, 1);
    writeFileSync(
      join(folder, 'state.json'),
      JSON.stringify({ operationId: 'fixture', phase: 'completed' }),
    );
    assert.equal(check().status, 0);
  } finally {
    db.close();
  }
});
