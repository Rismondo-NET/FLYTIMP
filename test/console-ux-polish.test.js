import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import vm from 'node:vm';
import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';

const read = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');

test('console button and link labels omit decorative text glyphs', () => {
  for (const name of readdirSync(new URL('../public/', import.meta.url)).filter(
    (name) =>
      (name.endsWith('.js') && !name.startsWith('customer-portal.')) || name === 'index.html',
  )) {
    const source = read(name);
    for (const label of source.matchAll(/<(button|a)\b[^>]*>[\s\S]*?<\/\1>/g)) {
      assert.doesNotMatch(label[0], /[＋↗→]/, name);
    }
  }
  assert.doesNotMatch(read('home-ui.js'), /＋ Add application/);
  for (const link of read('permissions-ui.js').matchAll(/<a\b[^>]*target="_blank"[^>]*>/g)) {
    assert.match(link[0], /aria-label="Grant admin consent \(opens in a new tab\)"/);
  }
});

test('installed software distinguishes no snapshot, singular, plural and stale snapshots', () => {
  const context = vm.createContext({
    tenantId: 'customer',
    state: { tenant: { directoryId: 'directory' } },
    currentUser: { role: 'viewer' },
    esc: (value) => String(value ?? ''),
    title: () => '',
    empty: () => '',
    date: (value) => value,
  });
  vm.runInContext(
    consoleBadgeSource + '\n' + consoleFormatSource + read('software-discovery-ui.js'),
    context,
  );
  const render = (count, sync) => {
    context.inventory = {
      directoryId: 'directory',
      apps: Array.from({ length: count }, (_, i) => ({
        id: String(i),
        name: 'Software',
        evidence: [],
        status: 'managed',
        deviceCount: 1,
      })),
      sync,
    };
    return vm
      .runInContext('softwareDiscoveryCache.set(tenantId, inventory); installedSoftware()', context)
      .match(/<p id="software-inventory-status" role="status">([\s\S]*?)<\/p>/)[1];
  };
  assert.equal(render(0, { stale: true }), 'No inventory snapshot yet');
  assert.equal(
    render(1, { checkedAt: '2026-11-15T10:00:00Z' }),
    '1 record · snapshot from 2026-11-15T10:00:00Z',
  );
  assert.equal(
    render(0, { checkedAt: '2026-11-15T10:00:00Z' }),
    '0 records · snapshot from 2026-11-15T10:00:00Z',
  );
  assert.match(
    render(2, { checkedAt: '2026-11-15T10:00:00Z', stale: true }),
    /^2 records · snapshot from .*<span class="status-chip stale">Stale<\/span>$/,
  );
  assert.match(render(0, { syncing: true }), /No inventory snapshot yet · refresh running/);
});

test('shared status chips meet normal text contrast in both themes and contrast preferences', () => {
  const [base, increased] = read('theme.css').split('@media (prefers-contrast: more)');
  const darkSelector = ':root';
  const lightSelector = ":root[data-theme='light']";
  const palette = (css, selector) =>
    Object.fromEntries(
      [
        ...css
          .split(selector + ' {')[1]
          .split('}')[0]
          .matchAll(/--([\w-]+): (#[0-9a-f]{6});/g),
      ].map(([, name, value]) => [name, value]),
    );
  const dark = palette(base, darkSelector);
  const light = palette(base, lightSelector);
  const roots = [
    { name: 'dark', tokens: dark },
    { name: 'light', tokens: light, light: true },
    {
      name: 'dark with increased contrast',
      tokens: { ...dark, ...palette(increased, ":root:not([data-theme='light'])") },
    },
    {
      name: 'light with increased contrast',
      tokens: { ...light, ...palette(increased, lightSelector) },
      light: true,
    },
  ];
  const rgb = (hex) => hex.match(/[a-f\d]{2}/gi).map((value) => parseInt(value, 16));
  const mix = (a, b, weight) => a.map((value, index) => value * weight + b[index] * (1 - weight));
  const luminance = (rgb) =>
    rgb
      .map((v) => v / 255)
      .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const chips = read('status-chips.css');
  const tint =
    Number(chips.match(/background: color-mix\(in srgb, var\(--chip-text\) (\d+)%/)[1]) / 100;
  const lightWeight =
    Number(chips.match(/--chip-text: color-mix\(in srgb, var\(--chip-tone\) (\d+)%/)[1]) / 100;
  for (const { name, tokens, light } of roots) {
    for (const tone of ['success', 'orange', 'red', 'info', 'muted']) {
      const text = light ? mix(rgb(tokens[tone]), rgb(tokens.ink), lightWeight) : rgb(tokens[tone]);
      const background = mix(text, rgb(tokens.surface), tint);
      const a = luminance(text),
        b = luminance(background);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      assert.ok(ratio >= 4.5, name + ' ' + tone + ': ' + ratio);
    }
  }
});

test('sign-in art is the shipped brand image, not placeholder console content', () => {
  const html = read('index.html'),
    css = read('workspace.css');
  assert.match(
    html,
    /<div class="login-art" aria-hidden="true"><div class="login-scene"><\/div><\/div/,
  );
  assert.doesNotMatch(html, /login-release|Example application|Pilot devices/);
  assert.match(css, /\.login-scene \{[^}]*url\('\/brand\/sign-in-art\.jpg'\)/);
  const image = readFileSync(new URL('../public/brand/sign-in-art.jpg', import.meta.url));
  assert.deepEqual([...image.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  assert.ok(image.length < 400_000, 'the sign-in image stays small enough for the sign-in page');
  // The crop rules in workspace.css count on the square master.
  let at = 2;
  while (![0xc0, 0xc2].includes(image[at + 1])) at += 2 + image.readUInt16BE(at + 2);
  assert.deepEqual([image.readUInt16BE(at + 7), image.readUInt16BE(at + 5)], [1254, 1254]);
  // The wall in the picture says this, so the page does not repeat it.
  assert.doesNotMatch(html, /Software delivers more/);
  // The theme choice stays in the sign-in column, clear of the picture.
  assert.match(css, /\.login-theme \{[^}]*grid-area: 1 \/ 1 \/ 2 \/ 2;/);
});

test('every live surface carries the current slogan and none the former one', () => {
  const root = new URL('../', import.meta.url),
    text = (path) => readFileSync(new URL(path, root), 'utf8'),
    flat = (path) =>
      text(path)
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, ' '),
    slogan = "Life's too short to repackage Chrome.";
  assert.ok(flat('public/index.html').includes(slogan), 'sign-in page');
  for (const path of [
    'README.md',
    'docs/README.md',
    'docs/BRAND-ASSETS.md',
    'docs/PLATFORM-GUIDE.md',
    'powershell/Start-PlatformInstaller.ps1',
    'public/brand/readme-banner.svg',
    'public/customer-portal.html',
    'public/index.html',
    'public/site.webmanifest',
  ])
    assert.ok(text(path).includes(slogan), path);
  // Release notes keep the wording of their time.
  const former = /software in\.[\s\S]{0,12}deployment out\./i;
  for (const folder of ['docs', 'powershell', 'public', 'public/brand', 'server'])
    for (const name of readdirSync(new URL(folder + '/', root)))
      if (/\.(html|js|mjs|css|svg|md|ps1|cmd|webmanifest)$/.test(name) && !/^RELEASE-/.test(name))
        assert.doesNotMatch(
          text(folder + '/' + name).replace(/<[^>]+>/g, ''),
          former,
          folder + '/' + name,
        );
  assert.match(text('README.md'), /src="public\/brand\/readme-banner\.png"/);
});

test('the fallback menu groups the same eight destinations, and the picker sits in the top bar', () => {
  const html = read('index.html');
  const menu = html.match(/<aside\b[^]*?<\/aside/)[0];
  assert.doesNotMatch(menu, /WORKSPACE|id="logout"/);
  assert.doesNotMatch(menu, /<select|<label|Find customer|Connect customer/);
  const bar = html.slice(html.indexOf('class="workspace"'), html.indexOf('<main'));
  assert.match(
    bar,
    /id="console-search"[^]*?id="customer-picker"[^]*?id="customer-name"[^]*?id="workspace-page-name"[^]*?<\/header/,
  );
  assert.match(
    bar,
    /id="customer-menu" popover[^]*?id="customer-options"[^]*?>Find by tag…<[^]*?>Connect customer</,
  );
  for (const [, key] of menu.matchAll(/data-section="([^"]+)"/g)) {
    assert.ok(menu.includes('href="#nav-icon-' + key + '"'), key);
    assert.ok(html.includes('id="nav-icon-' + key + '"'), key);
  }
  const groups = menu.split(/role="group" aria-label="([^"]+)"/);
  assert.deepEqual(
    groups.filter((_, i) => i % 2),
    ['Software', 'Operations', 'Administration'],
  );
  assert.deepEqual(
    groups
      .filter((_, i) => !(i % 2))
      .map((group) => [...group.matchAll(/data-section="([^"]+)"/g)].map((m) => m[1])),
    [
      ['home'],
      ['catalogue', 'applications'],
      ['rollouts', 'reports'],
      ['customers', 'automation', 'settings'],
    ],
  );
  assert.match(groups[0], /data-section="home"[^]*?>Overview</);
});

test('one account popover owns the workspace appearance inputs and sign out', () => {
  const html = read('index.html');
  assert.equal(html.match(/id="logout"/g)?.length, 1);
  const panel = html.slice(html.indexOf('id="account-menu"'), html.indexOf('</header'));
  assert.match(panel, /popover[^]*?class="operator"[^]*?id="operator-access"/);
  assert.equal(panel.match(/name="workspace-appearance"/g)?.length, 3);
  assert.match(
    panel,
    /href="#settings\/access\?focus=password"[^]*?Change password[^]*?id="logout"[^]*?>Sign out</,
  );
  assert.match(read('setup-ui.js'), /\$\('#logout'\)\.click\(\)/);
});
