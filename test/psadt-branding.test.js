import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { validBrandingPng, psadtBrandingSchema } from '../server/psadt-branding.js';
import { defaults, recipeSchema } from '../server/domain.js';
import { effectiveSettings } from '../server/profiles.js';
import { buildKey } from '../server/reuse.js';
import { profileFixture } from './profile-fixture.js';
import { exportProfile } from '../server/portable-profiles.js';

function crc(bytes) {
  let value = 0xffffffff;
  for (const b of bytes) {
    value ^= b;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return (value ^ 0xffffffff) >>> 0;
}
function png(red = 255, width = 1) {
  const chunk = (type, data) => {
    const b = Buffer.alloc(data.length + 12);
    b.writeUInt32BE(data.length);
    b.write(type, 4);
    data.copy(b, 8);
    b.writeUInt32BE(crc(b.subarray(4, -4)), b.length - 4);
    return b;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.from([0, red, 80, 20, 255]))),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

test('branding accepts bounded real PNG rasters and rejects corrupt, disguised, oversized and truncated images', () => {
  const image = png();
  assert.equal(validBrandingPng(image), true);
  assert.equal(validBrandingPng(''), true);
  for (const invalid of [
    image.slice(0, -4),
    'data:image/png;base64,' + image,
    Buffer.from('<svg/>').toString('base64'),
    png(1, 2049),
    png(1, 2),
    image + 'AAAA',
  ])
    assert.equal(validBrandingPng(invalid), false);
  const corrupt = Buffer.from(image, 'base64');
  corrupt[40] ^= 1;
  assert.equal(validBrandingPng(corrupt.toString('base64')), false);
  assert.equal(
    psadtBrandingSchema.safeParse({
      accentColor: '#12aBCD',
      dialogStyle: 'Classic',
      logoBase64: image,
    }).success,
    true,
  );
  assert.equal(psadtBrandingSchema.safeParse({ accentColor: "';Get-Process" }).success, false);
  assert.equal(psadtBrandingSchema.safeParse({ logoPath: 'C:\\private.png' }).success, false);
});

test('customer branding survives older settings clients, is tenant scoped, and audits hashes instead of image payloads', async () => {
  const f = await profileFixture();
  try {
    const image = png(),
      settings = {
        ...defaults,
        psadtBranding: {
          logoBase64: image,
          logoDarkBase64: png(40),
          dialogStyle: 'Fluent',
          accentColor: '#123456',
        },
        uninstallDeployMode: 'Interactive',
      };
    assert.equal((await f.api('/tenants/local/settings', 'PUT', settings)).status, 200);
    assert.equal(
      (await f.api('/tenants/local/settings', 'PUT', { ...defaults, companyName: 'New name' })).data
        .psadtBranding.logoBase64,
      image,
    );
    assert.equal(f.store.get('tenant', 'local').settings.uninstallDeployMode, 'Interactive');
    const event = f.store.events('local').find((e) => e.action === 'settings.updated');
    assert.equal(JSON.stringify(event).includes(image), false);
    assert.match(JSON.stringify(event), /sha256/);
    const before = f.store.get('tenant', 'local');
    assert.equal(
      (
        await f.api('/tenants/local/settings', 'PUT', {
          ...settings,
          psadtBranding: { logoBase64: 'bad' },
        })
      ).status,
      400,
    );
    assert.deepEqual(f.store.get('tenant', 'local'), before);
    await f.api('/users', 'POST', {
      username: 'branding-viewer',
      name: 'Branding viewer',
      role: 'viewer',
      tenantIds: ['local'],
      password: 'Branding viewer fixture 2026',
    });
    await f.login('branding-viewer', 'Branding viewer fixture 2026');
    assert.equal((await f.api('/tenants/local/settings', 'PUT', defaults)).status, 403);
    await f.login();
    await f.api('/users', 'POST', {
      username: 'branding-operator',
      name: 'Branding operator',
      role: 'operator',
      tenantIds: ['local'],
      password: 'Branding operator fixture 2026',
    });
    await f.login('branding-operator', 'Branding operator fixture 2026');
    assert.equal((await f.api('/tenants/foreign/settings', 'PUT', settings)).status, 404);
    const cleared = await f.api('/tenants/local/settings', 'PUT', {
      ...defaults,
      psadtBranding: {},
      uninstallDeployMode: null,
    });
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.data.psadtBranding, {});
    assert.equal(cleared.data.uninstallDeployMode, undefined);
  } finally {
    await f.close();
  }
});

test('application modes inherit independently and customer branding affects build identity without entering portable profiles', async () => {
  const f = await profileFixture();
  try {
    const recipe = f.store.all('recipe', 'local')[0],
      tenant = {
        ...f.store.get('tenant', 'local'),
        settings: {
          ...defaults,
          deployMode: 'Interactive',
          uninstallDeployMode: 'Auto',
          psadtBranding: { logoBase64: png() },
        },
      };
    const parsed = recipeSchema.parse({ ...recipe, profileSettings: { deployMode: 'Silent' } }),
      settings = effectiveSettings(tenant, parsed);
    assert.equal(settings.deployMode, 'Silent');
    assert.equal(settings.uninstallDeployMode, 'Auto');
    assert.deepEqual(settings.psadtBranding, tenant.settings.psadtBranding);
    assert.equal(
      effectiveSettings(tenant, { ...parsed, profileSettings: null }).deployMode,
      'Interactive',
    );
    assert.equal(
      recipeSchema.safeParse({
        ...recipe,
        profileSettings: { psadtBranding: tenant.settings.psadtBranding },
      }).success,
      false,
    );
    assert.equal(JSON.stringify(exportProfile(parsed)).includes('logoBase64'), false);
    const payload = {
      recipe: parsed,
      settings,
      release: { version: '1.0', type: 'msi', uri: 'https://example.invalid/app.msi' },
    };
    assert.notEqual(
      buildKey(process.cwd(), payload),
      buildKey(process.cwd(), {
        ...payload,
        settings: { ...settings, psadtBranding: { logoBase64: png(10) } },
      }),
    );
    const saved = await f.api(`/tenants/local/recipes/${recipe.id}`, 'PUT', {
      ...recipe,
      profileSettings: { deployMode: 'Interactive', uninstallDeployMode: 'Silent' },
    });
    assert.equal(saved.status, 200);
    const clone = await f.api(`/tenants/local/recipes/${recipe.id}/clone`, 'POST', {
      profileName: 'Mode clone',
    });
    assert.equal(clone.status, 201);
    assert.deepEqual(clone.data.profileSettings, {
      deployMode: 'Interactive',
      uninstallDeployMode: 'Silent',
    });
  } finally {
    await f.close();
  }
});
