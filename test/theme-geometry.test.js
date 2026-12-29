import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parsers } from 'prettier/plugins/postcss';

const themeScope = /\[\s*data-theme(?![\w-])|:has\([^{]*data-theme|prefers-color-scheme/i;
const paintProperty =
  /^(?:color|color-scheme|[\w-]+-color|background(?:-image)?|(?:box|text)-shadow|filter|opacity|fill|stroke)$/;
const paintValue =
  /^(?:#[\da-f]{3,8}$|white$|black$|transparent$|currentcolor$|(?:color|color-mix|rgba?|hsla?|oklch|linear-gradient)\(.*\)$)/i;

async function checkGeometry(files) {
  const tokens = [],
    themed = [];
  function visit(node, file, selector = '') {
    if (node.type === 'css-rule')
      selector = (selector + ' ' + node.raws.selector).trim().replace(/\s+/g, ' ');
    if (node.type === 'css-atrule' && themeScope.test(node.raws.params))
      selector += ' @' + node.name + ' ' + node.raws.params;
    if (node.name === 'import' && themeScope.test(selector))
      themed.push({ file, selector, prop: '@import', value: '' });
    if (node.type === 'css-decl') {
      const declaration = { file, selector, prop: node.prop, value: node.raws.value };
      if (node.prop.startsWith('--')) tokens.push(declaration);
      if (themeScope.test(selector)) themed.push(declaration);
    }
    for (const child of node.nodes || []) visit(child, file, selector);
  }
  for (const [file, css] of files) visit(await parsers.css.parse(css, {}), file);

  // Follow colour aliases across stylesheets. A var() can just as easily point to a size.
  const colours = new Set();
  const isColour = (value) => paintValue.test(value) || colours.has(value);
  let previous;
  do {
    previous = colours.size;
    for (const { prop, value } of tokens) if (isColour(value)) colours.add('var(' + prop + ')');
  } while (previous !== colours.size);

  const errors = [];
  for (const { file, selector, prop, value } of themed) {
    const rule = file + ' ' + selector.trim();
    const paint = prop.startsWith('--')
      ? isColour(value) || /-(shadow|opacity)$/.test(prop)
      : paintProperty.test(prop);
    if (!paint) errors.push(rule + ' → ' + prop);
  }
  const radii = tokens
    .filter(({ prop }) => prop === '--radius' || prop === '--card-radius')
    .map(({ file, selector, prop, value }) => `${file} ${selector} ${prop}: ${value}`);
  return { errors, radii };
}

test('theme selectors and system appearance change paint only', async () => {
  const root = new URL('../public/', import.meta.url);
  const files = readdirSync(root)
    .filter((file) => file.endsWith('.css'))
    .map((file) => [file, readFileSync(new URL(file, root), 'utf8')]);
  const { errors, radii } = await checkGeometry(files);
  assert.deepEqual(errors, []);
  assert.deepEqual(radii.sort(), [
    'theme.css :root --card-radius: var(--radius)',
    'theme.css :root --radius: 6px',
  ]);
});

test('theme guard follows nested rules, media queries and layout aliases', async () => {
  const css = `
    :root { --space: 8px; --ink: #fff; }
    @import url(dark.css) (prefers-color-scheme: dark);
    [data-theme-option] { padding: 4px; }
    :root:has([data-theme-option][value='dark']:checked) .panel { background-size: 4px; }
    @supports (display: grid) {
      @media (prefers-color-scheme: dark) {
        .panel { border-color: var(--ink); --gap: var(--space); }
      }
    }
    [data-theme="light"] { --text: var(--ink); --tint: transparent; &:hover { border: 1px solid red; } }
  `;
  const { errors } = await checkGeometry([['sample.css', css]]);
  assert.deepEqual(errors, [
    'sample.css @import url(dark.css) (prefers-color-scheme: dark) → @import',
    "sample.css :root:has([data-theme-option][value='dark']:checked) .panel → background-size",
    'sample.css @media (prefers-color-scheme: dark) .panel → --gap',
    'sample.css [data-theme="light"] &:hover → border',
  ]);
});
