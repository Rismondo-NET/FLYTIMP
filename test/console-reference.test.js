import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { closeAll, installedBrowser, startBrowser } from './browser-fixture.js';
import { startReferenceConsole } from './console-reference-fixture.js';

// The console in a real browser against the pinned reference that the related consoles share.
// A change to the reference is a decision: replace the file and this checksum together.
const file = readFileSync(new URL('../tools/console-reference.json', import.meta.url)),
  reference = JSON.parse(file.toString('utf8')),
  { navigation, type, icons } = reference,
  identity = reference.identity.FLYTIMP,
  executable = installedBrowser(),
  // A workstation may have no browser. The required run always checks.
  skip = !executable && !process.env.CI && 'No Chrome or Edge is installed.';

/** Lucide outlines (ISC licence) behind the names in the reference. */
const outlines = {
  'layout-dashboard': 'rect 3 3 7 9 1|rect 14 3 7 5 1|rect 14 12 7 9 1|rect 3 16 7 5 1',
  search: 'm21 21-4.34-4.34|circle 11 11 8',
  settings:
    'M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915|circle 12 12 3',
  sun: 'circle 12 12 4|M12 2v2|M12 20v2|m4.93 4.93 1.41 1.41|m17.66 17.66 1.41 1.41|M2 12h2|M20 12h2|m6.34 17.66-1.41 1.41|m19.07 4.93-1.41 1.41',
  moon: 'M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401',
  monitor: 'rect 2 3 20 14 2|line 8 21 16 21|line 12 17 12 21',
  menu: 'M4 5h16|M4 12h16|M4 19h16',
  x: 'M18 6 6 18|m6 6 12 12',
};
const theme = (value) => `[name="workspace-appearance"][value="${value}"] + .appearance-icon svg`;
/** Where the console shows each action of the reference. */
const actions = {
  overview: '#workspace-navigation [data-section="home"] svg',
  settings: '#workspace-navigation [data-section="settings"] svg',
  search: '#console-search svg',
  menu: '.ux-nav-toggle svg',
  close: '#nav-close svg',
  light: theme('light'),
  dark: theme('dark'),
  system: theme('system'),
};
// Jobs opens the job queue, not a history, and the header has no notification button.
const absent = ['activity', 'notifications'];
/** Further icons of the shell, which share the size and the stroke. */
const others = {
  catalogue: '#workspace-navigation [data-section="catalogue"] svg',
  applications: '#workspace-navigation [data-section="applications"] svg',
  rollouts: '#workspace-navigation [data-section="rollouts"] svg',
  reports: '#workspace-navigation [data-section="reports"] svg',
  customers: '#workspace-navigation [data-section="customers"] svg',
  automation: '#workspace-navigation [data-section="automation"] svg',
  sidebar: '#sidebar-toggle svg',
  jobs: '#activity-toggle svg',
  'dialog close': '#close-modal svg',
};
const text = {
  metadata: '.nav-heading',
  supporting: '.sidebar-footer',
  body: '#main .library-table td:nth-child(3)',
  section: '#modal-body h3',
  dialog: '#modal-body h2',
  page: '#main h1',
};
const controls = {
  'primary button': '#main button.primary',
  'page field': '#main input[type="search"]',
  'console search': '#console-search',
  'jobs button': '#activity-toggle',
  'account button': '#account',
  'customer picker': '#customer-picker',
  'sidebar control': '#sidebar-toggle',
  'navigation row': '#workspace-navigation a',
  button: '#modal-body .dialog-footer button',
  field: '#modal-body input[name="name"]',
  choice: '#modal-body select',
  'close button': '#close-modal',
};
const icon = { ...actions, ...others };
const some = (all, names) => Object.fromEntries(names.map((name) => [name, all[name]]));
const except = (all, names) =>
  some(
    all,
    Object.keys(all).filter((name) => !names.includes(name)),
  );
/** What is on the screen in each view, so that only things that a person can see are compared. */
const views = {
  page: {
    text: except(text, ['section', 'dialog']),
    controls: except(controls, ['button', 'field', 'choice', 'close button']),
    icons: except(icon, ['light', 'dark', 'system', 'menu', 'close', 'dialog close']),
  },
  account: { text: {}, controls: {}, icons: some(icon, ['light', 'dark', 'system']) },
  dialog: {
    text: some(text, ['dialog']),
    controls: some(controls, ['button', 'field', 'choice', 'close button']),
    icons: some(icon, ['dialog close']),
  },
  step: { text: some(text, ['section']), controls: {}, icons: {} },
  rail: {
    text: {},
    controls: some(controls, ['sidebar control', 'navigation row', 'console search']),
    icons: except(icon, ['light', 'dark', 'system', 'menu', 'close', 'dialog close']),
  },
  phone: { text: {}, controls: {}, icons: some(icon, ['menu', 'search', 'jobs']) },
  drawer: {
    text: {},
    controls: {},
    icons: except(icon, ['search', 'sidebar', 'jobs', 'dialog close', 'menu']),
  },
};

/** Reads the look of one view, and where its parts are on the screen. Runs in the page. */
function look({ name: view, text, controls, icons, spacing }) {
  const found = {},
    /** Areas in which something must be drawn, and points that must have a colour. */
    areas = {},
    points = {},
    pick = (selector) => {
      const element = document.querySelector(selector);
      if (!element) throw Error('Not on the page: ' + selector);
      return element;
    },
    hex = (colour) => {
      const [red, green, blue, alpha = 1] = (colour.match(/[\d.]+/g) || []).map(Number),
        value = [red, green, blue].map((part) => part.toString(16).padStart(2, '0')).join('');
      return '#' + value + (alpha < 1 ? ` at ${alpha}` : '');
    },
    /** The opacity of an element with all its parents. */
    opacity = (element) => {
      let value = 1;
      for (let e = element; e; e = e.parentElement) value *= Number(getComputedStyle(e).opacity);
      return Math.round(value * 1000) / 1000;
    },
    area = ({ left, top, width, height }) => ({ left, top, width, height }),
    words = (element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return area(range.getBoundingClientRect());
    },
    /** What a click in the middle of the element meets. */
    covered = (element) => {
      const { left, top, width, height } = element.getBoundingClientRect(),
        hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return !hit || !(element.contains(hit) || hit.closest('label')?.contains(element));
    };

  for (const [name, selector] of Object.entries(text)) {
    const element = pick(selector),
      { fontFamily, fontSize } = getComputedStyle(element);
    found['size ' + name] = parseFloat(fontSize);
    found['font ' + name] = fontFamily.replace(/["']/g, '');
    found['opacity ' + name] = opacity(element);
    areas[name] = words(element);
  }
  for (const [name, selector] of Object.entries(controls)) {
    const element = pick(selector),
      { fontFamily, borderRadius } = getComputedStyle(element);
    found['font ' + name] = fontFamily.replace(/["']/g, '');
    found['radius ' + name] = borderRadius;
    found['opacity ' + name] = opacity(element);
    found['covered ' + name] = covered(element);
    // The text of a choice is drawn by the browser and has no place of its own.
    areas[name] =
      element.innerText?.trim() && !element.matches('select')
        ? words(element)
        : area(element.getBoundingClientRect());
  }
  for (const [name, selector] of Object.entries(icons)) {
    const icon = pick(selector),
      { width, height } = icon.getBoundingClientRect(),
      { strokeWidth } = getComputedStyle(icon),
      use = icon.querySelector('use'),
      href = use?.getAttribute('href') || '',
      symbol = href.startsWith('#') ? pick(href) : use ? null : icon,
      shapes = symbol?.matches('path') ? [symbol] : [...(symbol?.querySelectorAll('*') || [])],
      px = (value) => Math.round(value * 100) / 100 + 'px';
    // The size on the screen, after every transform.
    found['icon ' + name] = `${px(width)} ${px(height)} ${icon.getAttribute('viewBox')}`;
    found['opacity icon ' + name] = opacity(icon);
    found['covered icon ' + name] = covered(icon.parentElement);
    areas['icon ' + name] = area(icon.getBoundingClientRect());
    // An attribute inside the drawing would win over the style of the icon.
    const own = [symbol, ...shapes]
      .filter((e) => e && e !== icon && e.hasAttribute('stroke-width'))
      .map((e) => getComputedStyle(e).strokeWidth);
    found['stroke ' + name] = [...new Set([strokeWidth, ...own])].join();
    found['drawing ' + name] = shapes
      // Parts for the other state of a control are not drawn.
      .filter((e) => symbol !== icon || getComputedStyle(e).display !== 'none')
      .map((e) => {
        const read = (...names) => names.map((key) => e.getAttribute(key)).join(' ');
        return {
          path: () => read('d'),
          rect: () => 'rect ' + read('x', 'y', 'width', 'height', 'rx'),
          circle: () => 'circle ' + read('cx', 'cy', 'r'),
          line: () => 'line ' + read('x1', 'y1', 'x2', 'y2'),
        }[e.tagName]?.();
      })
      .filter(Boolean)
      .join('|');
  }
  // The product name is a mark, not text.
  found.weights = [...document.querySelectorAll('#shell *, #modal *')]
    .filter((e) => e.checkVisibility() && !e.closest('.brand, option'))
    .map((e) => getComputedStyle(e).fontWeight)
    .filter((weight, i, all) => all.indexOf(weight) === i)
    .sort();
  const root = getComputedStyle(document.documentElement);
  found.spacing = spacing.map((px) => root.getPropertyValue('--space-' + px / 4).trim());

  if (view === 'page') {
    const body = getComputedStyle(document.body),
      primary = pick('#main button.primary'),
      header = pick('.workspace > header').getBoundingClientRect(),
      table = pick('#main .library-table tbody tr').getBoundingClientRect(),
      button = primary.getBoundingClientRect(),
      row = pick('#workspace-navigation [aria-current]').getBoundingClientRect(),
      other = pick('#workspace-navigation a:not([aria-current])').getBoundingClientRect(),
      middle = (box) => box.top + box.height / 2;
    found['colour text'] = hex(getComputedStyle(pick('#main h1')).color);
    found['colour secondary text'] = hex(getComputedStyle(pick('#main .page-title p')).color);
    found['colour on accent'] = hex(getComputedStyle(primary).color);
    found['line height'] = parseFloat(body.lineHeight) / parseFloat(body.fontSize);
    found['opacity secondary text'] = opacity(pick('#main .page-title p'));
    areas['secondary text'] = words(pick('#main .page-title p'));
    // Backgrounds are read from the picture, with everything that lies above and below them.
    points['colour canvas'] = [header.left + 8, header.bottom + 8];
    points['colour surface'] = [table.left + 6, middle(table)];
    points['colour accent'] = [button.left + 5, middle(button)];
    points['mark of the current page'] = [1, middle(row)];
    points['mark of another page'] = [1, middle(other)];
  }
  if (view === 'account')
    found['appearance order'] = [...document.querySelectorAll('[name="workspace-appearance"]')]
      .map((input) => [
        input.value,
        input.parentElement.querySelector('svg').getBoundingClientRect(),
      ])
      .sort(([, a], [, b]) => a.top - b.top || a.left - b.left)
      .map(([value]) => value)
      .join();
  return { found, areas, points };
}

/**
 * Looks at a picture of the page. In each area the lightest and the darkest pixel must differ
 * enough to read; the points are returned as colours. `ink` is where something other than the
 * background is drawn in an area. Runs in the page.
 */
async function inspect(picture, areas, points) {
  const bytes = Uint8Array.from(atob(picture), (letter) => letter.charCodeAt(0)),
    bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' })),
    canvas = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d'),
    scale = bitmap.width / innerWidth,
    seen = {},
    ink = {},
    colours = {};
  canvas.drawImage(bitmap, 0, 0);
  const light = (value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  };
  for (const [name, { left, top, width, height }] of Object.entries(areas)) {
    seen[name] = false;
    const from = [left, top].map((edge) => Math.max(0, Math.floor(edge * scale))),
      wide = Math.min(bitmap.width, Math.ceil((left + width) * scale)) - from[0],
      high = Math.min(bitmap.height, Math.ceil((top + height) * scale)) - from[1];
    if (width < 2 || height < 2 || wide < 1 || high < 1) continue;
    const { data } = canvas.getImageData(from[0], from[1], wide, high);
    const values = Array.from(
        { length: data.length / 4 },
        (_, i) =>
          0.2126 * light(data[i * 4]) +
          0.7152 * light(data[i * 4 + 1]) +
          0.0722 * light(data[i * 4 + 2]),
      ),
      sorted = [...values].sort((a, b) => a - b),
      contrast = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    seen[name] = contrast(sorted[0], sorted.at(-1)) >= 3;
    // The background fills more than half of an area with text.
    const background = sorted[sorted.length >> 1],
      box = { left: Infinity, top: Infinity, right: -Infinity };
    values.forEach((value, i) => {
      if (contrast(value, background) < 2) return;
      const x = (from[0] + (i % wide)) / scale,
        y = (from[1] + Math.floor(i / wide)) / scale;
      box.left = Math.min(box.left, x);
      box.top = Math.min(box.top, y);
      box.right = Math.max(box.right, x + 1 / scale);
    });
    if (seen[name]) ink[name] = box;
  }
  for (const [name, [x, y]] of Object.entries(points))
    colours[name] =
      '#' +
      [...canvas.getImageData(Math.floor(x * scale), Math.floor(y * scale), 1, 1).data.slice(0, 3)]
        .map((part) => part.toString(16).padStart(2, '0'))
        .join('');
  return { seen, ink, colours };
}
async function picture(p, areas, points = {}) {
  const { data } = await p.call('Page.captureScreenshot', { format: 'png' });
  return p.run(inspect, data, areas, points);
}
/** @param {any} p @param {keyof typeof views} name */
async function see(p, name) {
  const { found, areas, points } = await p.run(look, {
      name,
      ...views[name],
      spacing: reference.spacingPx,
    }),
    { seen, colours } = await picture(p, areas, points);
  for (const area in seen) found['visible ' + area] = seen[area];
  const { 'mark of the current page': mark, 'mark of another page': other, ...rest } = colours;
  if (mark) rest['current page is marked'] = mark === identity.accent && other !== mark;
  return { ...found, ...rest };
}

/** @param {keyof typeof views} name @param {'light' | 'dark'} appearance */
function expectedLook(name, appearance) {
  const stack = type.stack.join(', '),
    view = views[name],
    expected = {
      weights: null,
      spacing: reference.spacingPx.map((px) => px + 'px'),
    };
  if (name === 'page')
    Object.assign(expected, {
      'colour canvas': reference[appearance].canvas,
      'colour surface': reference[appearance].surface,
      'colour text': reference[appearance].text,
      'colour secondary text': reference[appearance].secondaryText,
      'colour accent': identity.accent,
      'colour on accent': identity.onAccent,
      'line height': type.bodyLineHeight,
      'opacity secondary text': 1,
      'visible secondary text': true,
      'current page is marked': true,
    });
  if (name === 'account') expected['appearance order'] = reference.appearance.order.join();
  for (const part in view.text) {
    expected['size ' + part] = type.referencePx[part];
    expected['font ' + part] = stack;
    expected['opacity ' + part] = 1;
    expected['visible ' + part] = true;
  }
  for (const part in view.controls) {
    expected['font ' + part] = stack;
    expected['radius ' + part] = reference.controlRadiusPx + 'px';
    expected['opacity ' + part] = 1;
    expected['covered ' + part] = false;
    expected['visible ' + part] = true;
  }
  for (const part in view.icons) {
    expected['icon ' + part] =
      `${icons.sizePx}px ${icons.sizePx}px 0 0 ${icons.viewBox} ${icons.viewBox}`;
    expected['stroke ' + part] = icons.stroke + 'px';
    expected['opacity icon ' + part] = 1;
    expected['covered icon ' + part] = false;
    expected['visible icon ' + part] = true;
    if (part in actions) expected['drawing ' + part] = outlines[icons.map[part]];
  }
  return expected;
}
/** @param {any} p @param {keyof typeof views} name @param {'light' | 'dark'} appearance */
async function lookDifferences(p, name, appearance) {
  const found = await see(p, name),
    expected = expectedLook(name, appearance),
    allowed = type.weights.map(String);
  // A view may use fewer weights than the reference has, but no other one.
  expected.weights = found.weights.filter((weight) => allowed.includes(weight));
  return differences(found, expected);
}

const sections = [
  'home',
  'catalogue',
  'applications',
  'rollouts',
  'reports',
  'customers',
  'automation',
  'settings',
];
/** Reads the geometry of the shell. Runs in the page. */
function layout() {
  const aside = document.querySelector('.shell > aside'),
    root = document.documentElement,
    strict = { opacityProperty: true, visibilityProperty: true },
    shown = (selector) =>
      [...document.querySelectorAll(selector)]
        .filter((e) => e.checkVisibility(strict) && e.getBoundingClientRect().height)
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top),
    rows = shown('.shell > aside > nav a, #sidebar-toggle'),
    scrolls = aside.scrollTop,
    // The last row can be scrolled into the window, however short the window is.
    reachable = (element) => {
      element.scrollIntoView({ block: 'nearest' });
      const { left, top, width, height } = element.getBoundingClientRect(),
        hit = document.elementFromPoint(left + width / 2, top + height / 2);
      return top >= 0 && top + height <= innerHeight + 0.5 && element.contains(hit);
    };
  const result = {
    sidebar: Math.round(aside.getBoundingClientRect().width),
    // Without the scrollbar, which hides the last pixels of content that is too wide.
    sideways: root.scrollWidth > root.clientWidth,
    'sidebar sideways': aside.scrollWidth > aside.clientWidth,
    'lowest row': rows.length
      ? Math.min(...rows.map((row) => row.getBoundingClientRect().height))
      : null,
    'clipped labels': rows
      .flatMap((row) => [row, ...row.querySelectorAll('.nav-label')])
      .filter((e) => {
        const { clipPath } = getComputedStyle(e);
        return clipPath === 'none' && e.scrollWidth > e.clientWidth + 1;
      }).length,
    'rows on the screen': rows.map((row) => row.dataset.section || 'sidebar control').join(),
    'every row reachable': rows.every(reachable),
  };
  aside.scrollTop = scrolls;
  return result;
}
/** The sidebar at a window width. @param {number} width @param {boolean} [collapsed] */
function expectedLayout(width, collapsed = false) {
  const { drawerMaxPx, railMaxPx, compactMaxPx, railPx, compactPx, desktopPx } = navigation;
  if (width <= drawerMaxPx) return { sidebar: null };
  if (width <= railMaxPx || collapsed) return { sidebar: railPx };
  return { sidebar: width <= compactMaxPx ? compactPx : desktopPx };
}

/** Every difference as a line, empty when all is equal. */
const differences = (found, expected) =>
  Object.keys(expected)
    .filter((key) => JSON.stringify(found[key]) !== JSON.stringify(expected[key]))
    .map((key) => `${key}: ${found[key]} instead of ${expected[key]}`);
/** @param {any} p @param {number} width @param {boolean} [collapsed] */
async function layoutDifferences(p, width, collapsed) {
  const found = await p.run(layout),
    { sidebar } = expectedLayout(width, collapsed),
    expected = {
      sidebar: sidebar ?? found.sidebar,
      sideways: false,
      'sidebar sideways': false,
      'clipped labels': 0,
      // On a phone the rows are in the drawer, which has its own check.
      'rows on the screen': sidebar ? [...sections, 'sidebar control'].join() : '',
      'every row reachable': true,
    },
    lines = differences(found, expected);
  if (sidebar && found['lowest row'] < navigation.rowMinPx)
    lines.push(`lowest row: ${found['lowest row']} instead of ${navigation.rowMinPx} or more`);
  lines.push(...(await navigationDifferences(p)));
  return lines.map((line) => `${width} px, ${line}`);
}

/** The rows of the navigation on the screen, in the sidebar, the rail or the menu. Runs in the page. */
function captions() {
  const nav = document.querySelector('#workspace-navigation'),
    rail = !!document.querySelector('.nav-rail') && !nav.closest('dialog'),
    box = (e) => e.getBoundingClientRect(),
    // With an open menu the sidebar control is behind it.
    rows = [...nav.querySelectorAll('a'), !nav.closest('dialog') && '#sidebar-toggle']
      .filter(Boolean)
      .map((row) => (typeof row === 'string' ? document.querySelector(row) : row))
      .filter(
        (row) => row.checkVisibility() && box(row).top >= 0 && box(row).bottom <= innerHeight,
      ),
    found = {};
  for (const row of rows) {
    const icon = box(row.querySelector('svg')),
      { left, right, top, bottom } = box(row),
      label = [...row.querySelectorAll('.nav-label, span.when-expanded, span.when-rail')].find(
        (e) => e.checkVisibility() && box(e).width > 1,
      ),
      count = row.querySelector('.nav-count');
    // A caption without an element is generated by its row.
    let opacity = label ? 1 : Number(getComputedStyle(row, '::after').opacity);
    for (let e = label || row; e; e = e.parentElement) opacity *= getComputedStyle(e).opacity;
    const end = !rail && count?.checkVisibility() ? box(count).left : right,
      // All of the row below the icon, or beside it.
      area = rail
        ? { left, top: icon.bottom + 1, width: end - left, height: bottom - icon.bottom - 1 }
        : { left: icon.right + 1, top, width: end - icon.right - 1, height: bottom - top };
    found[row.dataset.section || 'sidebar control'] = {
      opacity: Math.round(opacity * 1000) / 1000,
      area,
      icon: { middle: (icon.left + icon.right) / 2, right: icon.right, top: icon.top },
      iconBottom: icon.bottom,
    };
  }
  return { rail, found };
}
/**
 * Every caption must be drawn, and at the same place beside or below its icon as the others. The
 * place is read from the picture, so it does not matter how a caption is made or moved.
 */
async function captionDifferences(p) {
  const { rail, found } = await p.run(captions),
    { ink } = await picture(
      p,
      Object.fromEntries(Object.entries(found).map(([name, { area }]) => [name, area])),
    ),
    lines = [],
    places = Object.entries(ink).map(([name, { left, top, right }]) => {
      const { icon, iconBottom } = found[name];
      return {
        name,
        across: rail ? (left + right) / 2 - icon.middle : left - icon.right,
        down: top - (rail ? iconBottom : icon.top),
      };
    }),
    usual = (side) => places.map((place) => place[side]).sort((a, b) => a - b)[places.length >> 1];
  for (const [name, { opacity }] of Object.entries(found)) {
    if (opacity !== 1) lines.push(`caption ${name}: opacity ${opacity} instead of 1`);
    if (!ink[name]) lines.push(`caption ${name}: not visible`);
  }
  // Letters begin up to a pixel apart.
  for (const place of places)
    if (['across', 'down'].some((side) => Math.abs(place[side] - usual(side)) > 1.5))
      lines.push(`caption ${place.name}: not in line with the others`);
  return lines;
}
/** The same for the sidebar, the rail and the menu. */
const navigationDifferences = async (p) => [
  ...(await captionDifferences(p)),
  ...(await distanceDifferences(p)),
];

/**
 * Measures the distances on the screen, as gaps, margins and paddings together make them.
 * One entry for each kind of distance, with a value for each place. Runs in the page.
 */
function distances() {
  const kinds = {},
    note = (kind, place, value) => ((kinds[kind] ||= {})[place] = Math.round(value * 10) / 10),
    shown = (e) => e?.checkVisibility() && e.getBoundingClientRect().width > 1,
    box = (e) => e.getBoundingClientRect(),
    nav = document.querySelector('#workspace-navigation'),
    control = document.querySelector('#sidebar-toggle'),
    rows = [...nav.querySelectorAll('a')].filter(shown).sort((a, b) => box(a).top - box(b).top),
    nameOf = (row) => row.dataset.section || 'sidebar control',
    labelOf = (row) =>
      [...row.querySelectorAll('.nav-label, .when-expanded, .when-rail')].find(
        (e) => e.matches('span') && shown(e),
      ),
    rail = !!document.querySelector('.nav-rail') && !nav.closest('dialog'),
    // With an open menu the control is behind it, in the rail.
    labelled = nav.closest('dialog') ? rows : [...rows, control].filter(shown);
  for (const row of labelled) {
    const icon = box(row.querySelector('svg')),
      label = labelOf(row);
    if (!rail) {
      const text = document.createRange();
      text.selectNodeContents(label);
      note('icon to label', nameOf(row), box(text).left - icon.right);
    } else if (label) note('icon to caption', nameOf(row), box(label).top - icon.bottom);
    // A generated caption has no box. Its place is compared in the picture.
  }
  rows.forEach((row, i) => {
    const next = rows[i + 1];
    if (!next) return;
    const place = nameOf(row) + ' and ' + nameOf(next),
      heading = next.parentElement.querySelector('.nav-heading');
    if (row.parentElement === next.parentElement)
      note('between rows', place, box(next).top - box(row).bottom);
    else if (shown(heading)) {
      // The line of the heading without its padding.
      const { paddingTop, paddingBottom } = getComputedStyle(heading),
        top = box(heading).top + parseFloat(paddingTop),
        bottom = box(heading).bottom - parseFloat(paddingBottom);
      note('row to heading', nameOf(row), top - box(row).bottom);
      note('heading to row', nameOf(next), box(next).top - bottom);
    } else note('between groups', place, box(next).top - box(row).bottom);
  });
  for (const [name, icon, label] of [
    ['search', '#console-search svg', '#console-search-label'],
    ['jobs', '#activity-toggle svg', '#activity-toggle > span'],
    ['customer', '#customer-picker svg', '#customer-name'],
  ]) {
    const [a, b] = [icon, label].map((selector) => document.querySelector(selector));
    if (!shown(a) || !shown(b)) continue;
    const [first, second] = [box(a), box(b)].sort((x, y) => x.left - y.left);
    note('icon to label in the header', name, second.left - first.right);
  }
  return kinds;
}
/**
 * The reference has no value for these distances. All places of one kind must therefore have the
 * same one, and it must be a step of its spacing scale.
 */
async function distanceDifferences(p) {
  const lines = [];
  for (const [kind, places] of Object.entries(await p.run(distances))) {
    const values = Object.values(places),
      count = (value) => values.filter((other) => other === value).length,
      usual = values.reduce((best, value) => (count(value) > count(best) ? value : best));
    if (!reference.spacingPx.includes(usual))
      lines.push(`${kind}: ${usual} is not a step of the spacing scale`);
    for (const [place, value] of Object.entries(places))
      if (value !== usual) lines.push(`${kind}, ${place}: ${value} instead of ${usual}`);
  }
  return lines;
}

let browser, site, context, page;
before(async () => {
  if (skip) return;
  if (!executable)
    throw new Error('The required run compares the console in a browser. Install Chrome or Edge.');
  site = await startReferenceConsole();
  browser = await startBrowser(executable);
  context = await browser.context();
  page = await context.page();
  await page.system('light');
  await page.size(1440, 900);
  await site.signIn(page);
});
after(async () => {
  await closeAll(
    () => browser?.close(),
    () => site?.close(),
  );
});

/** Waits until the page has drawn a new size or appearance. */
const drawn = (p) =>
  p.run(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
async function resize(p, width, height, scale) {
  await p.size(width, height, scale);
  await p.until('the size ' + width, (w) => innerWidth === w, width);
  await drawn(p);
}
/**
 * Closes the menu with an action. The focus is only settled after the close event, which comes
 * later than the closed state, so the listener is there before the action.
 */
async function closeMenu(p, action) {
  await p.run(() => {
    window.menuClosed = false;
    document
      .querySelector('#nav-drawer')
      .addEventListener('close', () => (window.menuClosed = true), { once: true });
  });
  await action();
  await p.until('the closed menu', () => {
    const drawer = document.querySelector('#nav-drawer');
    return (
      window.menuClosed &&
      !drawer.open &&
      !drawer.matches(':modal') &&
      !drawer.checkVisibility() &&
      !drawer.getAnimations({ subtree: true }).length
    );
  });
  await drawn(p);
}
const sidebarWidth = (p) =>
  p.run(() => Math.round(document.querySelector('.shell > aside').getBoundingClientRect().width));
const click = (p, selector) => p.run((s) => document.querySelector(s).click(), selector);
const currentTheme = (p) => p.run(() => document.documentElement.dataset.theme);
async function choose(p, value) {
  await p.run(
    (v) => document.querySelector(`[name="workspace-appearance"][value="${v}"]`).click(),
    value,
  );
  await drawn(p);
}
/** Brings one view to the front of the page that all tests share. @param {keyof typeof views} name */
async function show(name) {
  await page.call('Page.bringToFront');
  const narrow = ['phone', 'drawer'].includes(name);
  // The dialog is taller than the usual window; all of its parts must be on the screen.
  const width = narrow ? 390 : name === 'rail' ? 800 : 1440;
  await resize(page, width, ['dialog', 'step'].includes(name) ? 1400 : 900);
  await site.open(page, 'catalog?workspace=north&view=' + name);
  await page.until('the applications', () => document.querySelector('.library-table td'));
  if (name === 'account') {
    await click(page, '#account');
    await page.until('the account menu', () =>
      document.querySelector('#account-menu:popover-open'),
    );
  }
  if (['dialog', 'step'].includes(name)) {
    await click(page, '[data-action="add-app"]');
    await page.until('the dialog', () => document.querySelector('#modal[open] input[name="name"]'));
  }
  if (name === 'step')
    await page.run(() =>
      [...document.querySelectorAll('#modal-body button')]
        .find((button) => button.textContent.includes('2. Installation'))
        .click(),
    );
  if (name === 'drawer') {
    await click(page, '.ux-nav-toggle');
    await page.until('the menu', () => document.querySelector('#nav-drawer').open);
  }
  await drawn(page);
}

/** All differences of a view, with those of its navigation. */
const viewDifferences = async (name, appearance) => [
  ...(await lookDifferences(page, name, appearance)),
  ...(name === 'page' ? await layoutDifferences(page, 1440) : []),
  ...(name === 'rail' ? await layoutDifferences(page, 800) : []),
  ...(name === 'drawer' ? await navigationDifferences(page) : []),
];

test('the pinned reference is unchanged and every action in it is accounted for', () => {
  assert.equal(
    createHash('sha256').update(file).digest('hex'),
    'fe5eb529b07b62d7394b08bfd65d634f409c98dbb5fe698620fd50ecbbc901c0',
  );
  assert.deepEqual(Object.keys(icons.map).sort(), [...Object.keys(actions), ...absent].sort());
});

test(
  'colours, type, corners and icons equal the reference in light and dark',
  { skip },
  async () => {
    const names = Object.values(views).flatMap((view) =>
      Object.values(view).flatMap((parts) => Object.keys(parts)),
    );
    for (const name of [text, controls, icon].flatMap(Object.keys))
      assert.ok(names.includes(name), name + ' is compared in a view');
    for (const name of Object.keys(views)) {
      await show(name);
      for (const appearance of ['light', 'dark']) {
        await choose(page, appearance);
        assert.deepEqual(await viewDifferences(name, appearance), [], `${name}, ${appearance}`);
      }
    }
  },
);

test(
  'appearance: order, default, system changes, a second tab and no flash',
  { skip },
  async () => {
    const { appearance } = reference,
      own = await browser.context();
    try {
      const first = await own.page();
      await first.system('dark');
      await first.size(1440, 900);
      await site.signIn(first);
      assert.deepEqual(
        await first.run(() =>
          [...document.querySelectorAll('[name="workspace-appearance"]')].map(
            (input) => input.value,
          ),
        ),
        appearance.order,
      );
      assert.equal(
        await first.run(
          () => document.querySelector('[name="workspace-appearance"]:checked').value,
        ),
        appearance.default,
      );
      assert.equal(await currentTheme(first), 'dark');
      await first.system('light');
      await drawn(first);
      assert.equal(await currentTheme(first), 'light', 'System follows the device');
      await choose(first, 'dark');
      await first.system('dark');
      await first.system('light');
      await drawn(first);
      assert.equal(await currentTheme(first), 'dark', 'a fixed choice does not');
      const second = await own.page();
      await second.system('light');
      await second.call('Page.navigate', { url: site.url + '/#overview' });
      await site.ready(second);
      assert.equal(await currentTheme(second), 'dark');
      await choose(second, 'light');
      await first.until('the choice of the other tab', () => {
        return document.documentElement.dataset.theme === 'light';
      });
      // The theme is set by a script that blocks, ahead of every stylesheet.
      assert.ok(
        await first.run(() => {
          const script = document.querySelector('script[src="/theme.js"]');
          return (
            !script.defer &&
            !script.async &&
            [...document.querySelectorAll('link[rel="stylesheet"]')].every(
              (sheet) => script.compareDocumentPosition(sheet) & Node.DOCUMENT_POSITION_FOLLOWING,
            )
          );
        }),
      );
      assert.deepEqual([...first.errors, ...second.errors], []);
    } finally {
      await own.close();
    }
  },
);

test('the shell keeps its widths, rows and labels at every size', { skip }, async () => {
  await site.open(page, 'overview?workspace=north&sizes');
  const { drawerMaxPx, railMaxPx, compactMaxPx } = navigation,
    problems = [];
  for (const width of [
    390,
    drawerMaxPx,
    drawerMaxPx + 1,
    800,
    railMaxPx,
    railMaxPx + 1,
    compactMaxPx,
    compactMaxPx + 1,
    1440,
  ])
    for (const height of [768, 900]) {
      await resize(page, width, height);
      problems.push(...(await layoutDifferences(page, width)));
    }
  // A window of 1440 by 900 at 200 % zoom.
  await resize(page, 720, 450, 2);
  problems.push(...(await layoutDifferences(page, 720)));
  assert.deepEqual(problems, []);

  await resize(page, 1440, 900);
  assert.deepEqual(
    await page.run(() =>
      [...document.querySelector('#workspace-navigation').children]
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
        .map((part) => {
          const heading = part.querySelector('.nav-heading');
          // The heading on the screen and the name for assistive technology are one and the same.
          return part.matches('a')
            ? part.querySelector('.nav-label').textContent
            : heading.textContent === part.getAttribute('aria-label') && heading.textContent;
        }),
    ),
    navigation.order.map((name) => (name === '{section}' ? identity.section : name)),
  );
  assert.deepEqual(
    await page.run(
      (attribute) =>
        [...document.querySelectorAll(`#workspace-navigation [${attribute}]`)].map((link) => [
          link.dataset.section,
          link.getAttribute(attribute),
        ]),
      navigation.activeAttribute,
    ),
    [['home', 'page']],
  );
});

test(
  'the desktop choice survives a reload, reaches other tabs and is safe from narrow windows',
  { skip },
  async () => {
    const own = await browser.context();
    try {
      const first = await own.page();
      await first.system('light');
      await first.size(1440, 900);
      await site.signIn(first);
      const control = () =>
          first.run(() => {
            const button = document.querySelector('#sidebar-toggle'),
              { top, bottom } = button.getBoundingClientRect();
            return {
              label: button.innerText.trim(),
              name: button.getAttribute('aria-label'),
              expanded: button.getAttribute('aria-expanded'),
              middle: (top + bottom) / 2,
              top,
              bottom,
            };
          }),
        firstRow = () =>
          first.run(
            () => document.querySelector('#workspace-navigation a').getBoundingClientRect().top,
          ),
        wide = await control(),
        row = await firstRow();
      assert.equal(wide.label, 'Collapse sidebar');
      assert.equal(wide.name, wide.label);
      await click(first, '#sidebar-toggle');
      await drawn(first);
      const rail = await control();
      assert.equal(await sidebarWidth(first), navigation.railPx);
      assert.deepEqual(await layoutDifferences(first, 1440, true), [], 'the rail keeps its labels');
      assert.equal(rail.label, 'Expand');
      assert.ok(rail.name.startsWith(rail.label));
      assert.deepEqual([wide.expanded, rail.expanded], ['true', 'false']);
      assert.ok(rail.top < wide.middle && rail.bottom > wide.middle, 'it stays under the pointer');
      assert.equal(await firstRow(), row, 'the first row stays where it was');

      await first.call('Page.reload');
      await first.until(
        'the reload',
        () => performance.getEntriesByType('navigation')[0].type === 'reload',
      );
      await site.ready(first);
      assert.equal(await sidebarWidth(first), navigation.railPx, 'after a reload');
      const second = await own.page();
      await second.system('light');
      await second.size(1440, 900);
      await second.call('Page.navigate', { url: site.url + '/#overview' });
      await site.ready(second);
      assert.equal(await sidebarWidth(second), navigation.railPx, 'in a second tab');
      await click(second, '#sidebar-toggle');
      await first.until('the choice of the other tab', () => {
        return !document.querySelector('#shell').classList.contains('nav-rail');
      });

      await first.call('Page.bringToFront');
      const stored = () => first.run(() => localStorage.getItem('flytimp-sidebar'));
      assert.equal(await stored(), 'expanded');
      await resize(first, navigation.desktopChoiceMinPx - 1, 768);
      await click(first, '#sidebar-toggle');
      await first.until('the menu', () => document.querySelector('#nav-drawer').open);
      await closeMenu(first, () => first.press('Escape'));
      assert.equal(await stored(), 'expanded');
      await resize(first, navigation.desktopChoiceMinPx, 768);
      assert.equal(await sidebarWidth(first), navigation.compactPx);
      assert.deepEqual([...first.errors, ...second.errors], []);
    } finally {
      await own.close();
    }
  },
);

test(
  'the drawer has touch rows, holds the keyboard and gives the focus back',
  { skip },
  async () => {
    const focus = () =>
      page.run(() => document.activeElement.id || document.activeElement.className);
    await page.call('Page.bringToFront');
    await resize(page, 390, 768);
    for (const [width, opener] of [
      [390, '.ux-nav-toggle'],
      [800, '#sidebar-toggle'],
    ]) {
      await resize(page, width, 768);
      await page.run((s) => document.querySelector(s).focus(), opener);
      await page.press('Enter');
      await page.until('the menu', () => document.querySelector('#nav-drawer').open);
      assert.equal(await focus(), 'nav-close');
      const { lowest, sections } = await page.run(() => {
        const rows = [
          ...document.querySelectorAll('#nav-drawer :is(#workspace-navigation a, #nav-close)'),
        ];
        rows.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        return {
          lowest: Math.min(...rows.map((row) => row.getBoundingClientRect().height)),
          sections: rows.map((row) => row.dataset.section || row.id),
        };
      });
      assert.ok(lowest >= navigation.touchMinPx, `${lowest} px at ${width} px`);
      assert.deepEqual(await navigationDifferences(page), [], `the menu at ${width} px`);
      const visited = [await focus()];
      for (let i = 1; i < sections.length; i++) {
        await page.press('Tab');
        const [section, outline] = await page.run(() => {
          const { outlineStyle, outlineWidth } = getComputedStyle(document.activeElement);
          return [
            document.activeElement.dataset.section,
            outlineStyle === 'none' ? 0 : parseFloat(outlineWidth),
          ];
        });
        assert.ok(outline >= 2, 'the focus shows on ' + section);
        visited.push(section);
      }
      assert.deepEqual(visited, sections, 'Tab follows the order on the screen');
      await page.run(() => document.querySelector('#nav-close').focus());
      await page.press('Tab', 8);
      assert.ok(await page.run(() => document.activeElement.closest('#nav-drawer')), 'no way out');
      await closeMenu(page, () => page.press('Escape'));
      assert.ok(await page.run((s) => document.activeElement.matches(s), opener), opener);
    }
  },
);

test('closing the menu brings the control with the focus back into view', { skip }, async () => {
  await site.open(page, 'overview?workspace=north&focus');
  const state = () =>
      page.run(() => {
        const { top, bottom } = document.activeElement.getBoundingClientRect(),
          aside = document.querySelector('.shell > aside');
        return {
          focus: document.activeElement.id,
          inside: top >= 0 && bottom <= innerHeight,
          sidebar: aside.scrollTop,
          page: scrollY,
        };
      }),
    ways = {
      Escape: () => page.press('Escape'),
      Close: () => page.press('Enter'),
      'a click beside it': () => page.click(500, 200),
    },
    problems = [];
  for (const [width, height] of [
    [720, 450],
    [800, 550],
    [800, 900],
  ]) {
    await resize(page, width, height);
    for (const [way, dismiss] of Object.entries(ways)) {
      await page.run(() => {
        scrollTo(0, 120);
        const control = document.querySelector('#sidebar-toggle');
        control.focus();
        control.scrollIntoView({ block: 'nearest' });
      });
      const before = await state();
      assert.ok(before.inside);
      await page.press('Enter');
      await page.until('the menu', () => document.querySelector('#nav-drawer').open);
      await closeMenu(page, dismiss);
      const after = await state();
      if (after.focus !== 'sidebar-toggle' || !after.inside)
        problems.push(`${width}x${height}, ${way}: ${after.focus} is outside the window`);
      if (after.page !== before.page) problems.push(`${width}x${height}, ${way}: the page moved`);
      if (height === 900) assert.equal(after.sidebar, 0, 'nothing moves when all rows fit');
    }
  }
  assert.deepEqual(problems, []);
});

test('a viewer and a browser without storage get the same shell', { skip }, async () => {
  const own = await browser.context();
  try {
    const viewer = await own.page();
    await viewer.system('light');
    await viewer.size(1000, 768);
    await viewer.call('Page.addScriptToEvaluateOnNewDocument', {
      source: `Object.defineProperty(window, 'localStorage', { get() { throw Error('blocked'); } })`,
    });
    await site.signIn(viewer, 'viewer');
    assert.deepEqual(await layoutDifferences(viewer, 1000), []);
    await choose(viewer, 'dark');
    assert.equal(await currentTheme(viewer), 'dark');
    await click(viewer, '#sidebar-toggle');
    await drawn(viewer);
    assert.equal(await sidebarWidth(viewer), navigation.railPx);
  } finally {
    await own.close();
  }
});

/** What a check reports while a rule applies to the page. */
async function drifted(css, check) {
  // The content policy of the console refuses style elements, not sheets made by a script.
  await page.run((rule) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(rule);
    document.adoptedStyleSheets = [sheet];
  }, css);
  await drawn(page);
  try {
    return await check();
  } finally {
    await page.run(() => {
      document.adoptedStyleSheets = [];
    });
    await drawn(page);
  }
}
test(
  'a drifted token is reported by name, and the console passes again without it',
  { skip },
  async () => {
    /** @param {keyof typeof views} name @param {[string, string[]][]} cases */
    const drift = async (name, cases) => {
      const report = (css) => drifted(css, () => viewDifferences(name, 'light'));
      await show(name);
      await choose(page, 'light');
      assert.deepEqual(await report(''), [], name + ' before');
      for (const [css, lines] of cases) assert.deepEqual(await report(css), lines, css);
      assert.deepEqual(await report(''), [], name + ' after');
    };
    const radius = (name) =>
        Object.keys(views[name].controls).map((part) => `radius ${part}: 8px instead of 6px`),
      stroke = (name) =>
        Object.keys(views[name].icons).map((part) => `stroke ${part}: 1.5px instead of 2px`);

    await drift('page', [
      [':root { --radius: 8px }', radius('page')],
      [':root { --icon-stroke: 1.5 }', stroke('page')],
      [
        '.shell { grid-template-columns: 230px minmax(0, 1fr) }',
        ['1440 px, sidebar: 230 instead of 232'],
      ],
      [
        ":root[data-theme='light'] { --paper: #e7ecf1 }",
        ['colour canvas: #e7ecf1 instead of #e7ecf0'],
      ],
      // A colour that is right on paper, and thinner on the screen.
      [
        'html { background: #fff !important } body { background: rgb(231 236 240 / 0) !important }',
        ['colour canvas: #ffffff instead of #e7ecf0'],
      ],
      [
        '#main h1 { font-family: Arial }',
        ['font page: Arial instead of Segoe UI Variable, Segoe UI, system-ui, sans-serif'],
      ],
      [
        '#main h1 { color: var(--paper) }',
        ['colour text: #e7ecf0 instead of #293540', 'visible page: false instead of true'],
      ],
      [
        '#console-search svg { opacity: 0 !important }',
        ['opacity icon search: 0 instead of 1', 'visible icon search: false instead of true'],
      ],
      ['#console-search svg { stroke: none }', ['visible icon search: false instead of true']],
      [
        '#console-search svg { transform: scale(0.8) }',
        [
          'icon search: 16px 16px 0 0 24 24 instead of 20px 20px 0 0 24 24',
          '1440 px, icon to label in the header, search: 10 instead of 8',
        ],
      ],
      [
        '.header-actions { opacity: 0.9 }',
        [
          'opacity jobs button: 0.9 instead of 1',
          'opacity account button: 0.9 instead of 1',
          'opacity icon jobs: 0.9 instead of 1',
        ],
      ],
      ['#account { pointer-events: none }', ['covered account button: true instead of false']],
      [
        "nav[aria-label='Main navigation'] a.active::before { background: none }",
        ['current page is marked: false instead of true'],
      ],
      [
        "nav [data-section='automation'] { order: 1 }",
        [
          '1440 px, rows on the screen: home,catalogue,applications,rollouts,reports,customers,settings,automation,sidebar control instead of home,catalogue,applications,rollouts,reports,customers,automation,settings,sidebar control',
        ],
      ],
      // The gap keeps its value, and the distance on the screen changes.
      [
        "nav [data-section='rollouts'] .nav-label { margin-inline-start: 4px }",
        [
          '1440 px, caption rollouts: not in line with the others',
          '1440 px, icon to label, rollouts: 12 instead of 8',
        ],
      ],
      [
        '#sidebar-toggle { column-gap: 12px }',
        [
          '1440 px, caption sidebar control: not in line with the others',
          '1440 px, icon to label, sidebar control: 12 instead of 8',
        ],
      ],
      [
        '#activity-toggle { column-gap: 12px }',
        ['1440 px, icon to label in the header, jobs: 12 instead of 8'],
      ],
      [
        "nav [data-section='reports'] { margin-block-start: 4px }",
        ['1440 px, between rows, rollouts and reports: 8 instead of 4'],
      ],
      [
        "nav [data-section='customers'] .nav-label { translate: 0 3px }",
        ['1440 px, caption customers: not in line with the others'],
      ],
      // Ten pixels disappear under the scrollbar.
      [
        '#main { min-height: 200vh } #main h1 { margin-right: -50px; width: calc(100vw - 262px) }',
        ['1440 px, sideways: true instead of false'],
      ],
    ]);
    await drift('dialog', [
      [':root { --radius: 8px }', radius('dialog')],
      [':root { --icon-stroke: 1.5 }', stroke('dialog')],
      [
        '#modal-body .dialog-footer { opacity: 0.5 }',
        ['opacity button: 0.5 instead of 1', 'visible button: false instead of true'],
      ],
    ]);
    const generated = (rule) =>
        `.nav-rail nav [data-section='applications']::after { ${rule} !important }`,
      caption = (what) => `800 px, caption applications: ${what}`;
    await drift('rail', [
      [generated('content: none'), [caption('not visible')]],
      [generated('color: transparent'), [caption('not visible')]],
      [generated('visibility: hidden'), [caption('not visible')]],
      [generated('opacity: 0'), [caption('opacity 0 instead of 1'), caption('not visible')]],
      [generated('margin-block-start: 4px'), [caption('not in line with the others')]],
      [generated('translate: 0 3px'), [caption('not in line with the others')]],
      [generated('translate: 3px'), [caption('not in line with the others')]],
      [
        ".nav-rail nav [data-section='customers'] .nav-label { opacity: 0 }",
        [
          '800 px, caption customers: opacity 0 instead of 1',
          '800 px, caption customers: not visible',
        ],
      ],
    ]);
    await drift('drawer', [
      [
        '#nav-drawer .nav-label { opacity: 0 !important }',
        sections.flatMap((name) => [
          `caption ${name}: opacity 0 instead of 1`,
          `caption ${name}: not visible`,
        ]),
      ],
    ]);
    await drift('account', [
      [
        '.appearance-option[title="Light"] { order: 4 }',
        ['appearance order: dark,system,light instead of light,dark,system'],
      ],
    ]);

    assert.deepEqual(page.errors, []);
  },
);
