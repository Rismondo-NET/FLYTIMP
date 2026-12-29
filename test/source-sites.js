// Read-only source scanning for conformance tests: name the enclosing route, function or class
// method of each match, so a moved call changes the pinned site even within the same file.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const headers = [
  /^\s*(?:scoped|app|router)\.(get|post|put|patch|delete)\(\s*'([^']+)'/,
  /^\s*(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/,
  /^ {2}(?:static\s+)?(?:async\s+)?\*?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/,
  /^(?:export\s+)?(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=/,
];
const keywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return']);

/** Enclosing named context of a source offset: the nearest header line above it. */
export function enclosingSite(source, index) {
  const before = source.slice(0, index),
    opened = before.lastIndexOf('import {');
  if (opened >= 0 && !before.slice(opened).includes(' from ')) return '(import)';
  const lines = before.split('\n');
  if (/^import\b/.test(lines.at(-1))) return '(import)';
  for (let i = lines.length - 1; i >= 0; i--)
    for (const pattern of headers) {
      const match = lines[i].match(pattern);
      if (!match) continue;
      if (match.length === 3) return match[1] + ' ' + match[2];
      if (keywords.has(match[1])) continue;
      return match[1];
    }
  return '(module)';
}

/** Every match of pattern in the JavaScript files of a directory, labelled file:site. */
export function sourceSites(directory, pattern) {
  const sites = [];
  for (const name of readdirSync(resolve(directory)).filter((n) => /\.(?:js|mjs)$/.test(n))) {
    const source = readFileSync(join(resolve(directory), name), 'utf8');
    for (const match of source.matchAll(pattern))
      sites.push(name + ':' + enclosingSite(source, match.index));
  }
  return sites.sort();
}
