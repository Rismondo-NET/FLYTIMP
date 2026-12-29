// Package generation and build-key calculation use these same selectors.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchUpdaterPolicy } from '../public/build-updater-policy.js';

const folded = (value) => String(value ?? '').toLowerCase();
const trimProductText = (value) => String(value ?? '').replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
export const normalizeProductName = (value) =>
  folded(
    trimProductText(
      trimProductText(value)
        .replace(
          /\p{White_Space}*\((?:(?:x86|x64|arm64|32-bit|64-bit)(?:\p{White_Space}+[a-z]{2}(?:-[a-z]{2})?)?|[a-z]{2}-[a-z]{2})\)\p{White_Space}*$/iu,
          '',
        )
        .replace(/(?<!\P{White_Space})v?\p{Decimal_Number}+(?:\.\p{Decimal_Number}+){1,3}(?!\P{White_Space})/giu, '')
        .replace(/\p{White_Space}+/gu, ' '),
    ),
  );
const desktopShortcut = (entries, { recipe, type }) => {
  const source = folded(recipe.source);
  const identity =
    source === 'winget'
      ? 'winget:' + (recipe.wingetId ?? '')
      : source === 'manual'
        ? 'manual:'
        : 'evergreen:' + (recipe.evergreenName ?? '');
  const entry = entries.find((item) => item.ids.some((id) => folded(id) === folded(identity)));
  return entry?.[type] ? entry : null;
};
const registeredProducts = (entries, { identities }) =>
  identities == null
    ? entries
    : entries.filter((entry) =>
        identities.some(
          (identity) =>
            (identity.name &&
              identity.publisher &&
              normalizeProductName(identity.name) === normalizeProductName(entry.name) &&
              folded(trimProductText(identity.publisher)) === folded(trimProductText(entry.publisher))) ||
            (identity.productCode && folded(identity.productCode) === folded(entry.registryKey)),
        ),
      );

export const buildCatalogueSelectors = {
  'desktop-shortcuts.json': desktopShortcut,
  'updater-policies.json': (entries, { recipe }) => matchUpdaterPolicy(recipe, entries),
  'registered-products.json': registeredProducts,
  'installer-failure-signatures.json': (data, { engine }) => ({
    schemaVersion: data.schemaVersion,
    engines: data.engines.filter((entry) => entry.engine === engine),
  }),
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { file, entries, context } = JSON.parse(
    Buffer.from(readFileSync(0, 'utf8').trim(), 'base64').toString('utf8'),
  );
  const response = { result: buildCatalogueSelectors[file](entries, context) };
  process.stdout.write(Buffer.from(JSON.stringify(response)).toString('base64') + '\n');
}
