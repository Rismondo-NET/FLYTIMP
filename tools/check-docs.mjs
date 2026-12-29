import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  automationOpenApi,
  portableJsonSchema,
  portableDesiredJsonSchema,
} from '../server/automation-openapi.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const errors = [];
function markdownFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (/^(evidence|superpowers|implementation-prompts)$/i.test(entry.name))
        errors.push(`${relative(root, path)}: keep internal records outside the repository`);
      return markdownFiles(path);
    }
    if (
      /(^|[-_.])(plans?|proposals?|reviews?|research|validation|coverage)([-_.])/i.test(
        entry.name,
      ) &&
      entry.name !== 'VM-VALIDATION.md'
    )
      errors.push(`${relative(root, path)}: keep internal records outside the repository`);
    return /\.md$/i.test(entry.name) ? [path] : [];
  });
}

function prose(source) {
  return source.replace(/^\s*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\s*\1\s*$/gm, '');
}

function anchors(source) {
  const ids = new Set();
  const counts = new Map();
  for (const match of prose(source).matchAll(/^#{1,6}\s+(.+?)\s*#*\s*$/gm)) {
    const base = match[1]
      .replace(/<[^>]*>/g, '')
      .replace(/!?(\[([^\]]+)\])\([^)]*\)/g, '$2')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '')
      .replace(/\s/g, '-');
    const count = counts.get(base) || 0;
    counts.set(base, count + 1);
    ids.add(count ? `${base}-${count}` : base);
  }
  for (const match of source.matchAll(/\b(?:id|name)=["']([^"']+)["']/g)) ids.add(match[1]);
  return ids;
}

function destinations(source) {
  const content = prose(source);
  return [
    ...content.matchAll(/!?\[[^\]\n]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+["'][^\n]*?["'])?\s*\)/g),
    ...content.matchAll(/^\s*\[[^\]\n]+\]:\s*(?:<([^>]+)>|([^\s]+))/gm),
    ...content.matchAll(/<(?:img|a)\b[^>]*?\b(?:src|href)=["']([^"']+)["'][^>]*>/g),
  ].map((match) => match[1] || match[2]);
}

const files = [
  ...['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'SUPPORT.md'].map((file) => join(root, file)),
  ...markdownFiles(join(root, 'docs')),
];
let checked = 0;
for (const file of files) {
  const source = readFileSync(file, 'utf8');
  if (/\.research[\\/]/i.test(source))
    errors.push(`${relative(root, file)}: keep research paths outside the repository`);
  if (!/^#\s+\S/m.test(source)) errors.push(`${relative(root, file)}: missing page title`);
  if (source.includes('\uFFFD')) errors.push(`${relative(root, file)}: invalid text encoding`);
  for (const destination of destinations(source)) {
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(destination)) continue;
    checked++;
    let decoded;
    try {
      decoded = decodeURIComponent(destination);
    } catch {
      errors.push(`${relative(root, file)}: invalid URL encoding: ${destination}`);
      continue;
    }
    const [pathAndQuery, fragment] = decoded.split('#');
    const path = pathAndQuery.split('?')[0];
    const target = path
      ? resolve(path.startsWith('/') ? root : dirname(file), path.replace(/^\//, ''))
      : file;
    const label = `${relative(root, file)} -> ${destination}`;
    if (!existsSync(target)) {
      errors.push(`${label}: missing file`);
      continue;
    }
    if (
      fragment &&
      extname(target) === '.md' &&
      !anchors(readFileSync(target, 'utf8')).has(fragment)
    )
      errors.push(`${label}: missing heading or anchor`);
  }
}

const indexes = ['docs/README.md', 'docs/HISTORY.md'];
const indexed = new Set(indexes.map((file) => resolve(root, file)));
for (const index of indexes) {
  const file = resolve(root, index);
  if (!existsSync(file)) {
    errors.push(`${index}: missing documentation index`);
    continue;
  }
  for (const destination of destinations(readFileSync(file, 'utf8'))) {
    if (/^[a-z][a-z\d+.-]*:/i.test(destination) || destination.startsWith('#')) continue;
    const path = decodeURIComponent(destination.split(/[?#]/)[0]);
    if (path.endsWith('.md')) indexed.add(resolve(dirname(file), path));
  }
}
for (const file of files.filter((path) => relative(root, path).startsWith('docs')))
  if (!indexed.has(file)) errors.push(`${relative(root, file)}: absent from documentation indexes`);

for (const [file, contract] of [
  ['automation-openapi.json', automationOpenApi],
  ['portable-profile-v1.schema.json', portableJsonSchema],
  ['portable-desired-v1.schema.json', portableDesiredJsonSchema],
]) {
  const path = join(root, 'docs', file);
  if (!existsSync(path) || !isDeepStrictEqual(JSON.parse(readFileSync(path, 'utf8')), contract))
    errors.push(`docs/${file}: exported API/schema differs from the implementation`);
}

// Every place that states the version of the application, so a release cannot leave one behind.
const read = (file) => readFileSync(join(root, file), 'utf8'),
  { version } = JSON.parse(read('package.json')),
  lock = JSON.parse(read('package-lock.json')),
  release = `docs/RELEASE-${version}.md`;
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))
  errors.push(`package.json: ${version} is not a stable MAJOR.MINOR.PATCH version`);
for (const [place, found] of [
  ['package-lock.json: version', lock.version],
  ['package-lock.json: root package', lock.packages?.['']?.version],
  .../** @type {[string, RegExp][]} */ ([
    ['public/index.html', /name="factory-version" content="([^"]+)"/],
    ['public/index.html', /class="sidebar-version">([^<]+)</],
    ['README.md', /href="docs\/RELEASE-([\d.]+)\.md">Release notes</],
    ['README.md', /The repository declares \*\*([\d.]+)\*\*/],
    ['docs/README.md', /declares version \*\*([\d.]+)\*\*/],
    ['docs/README.md', /^\[FLYTIMP ([\d.]+) release notes\]/m],
    ['docs/PARITY-STATUS.md', /package version is (\d+\.\d+\.\d+)/],
    ['docs/HISTORY.md', /package currently declares (\d+\.\d+\.\d+)/],
    ['docs/HISTORY.md', /^- \[FLYTIMP ([\d.]+)\]/m],
    ['README.md', /\[Release notes\]\(docs\/RELEASE-([\d.]+)\.md\)/],
    ['docs/README.md', /^\[FLYTIMP [\d.]+ release notes\]\(RELEASE-([\d.]+)\.md\)/m],
    ['docs/PARITY-STATUS.md', /\[([\d.]+) release notes\]/],
    ['docs/PARITY-STATUS.md', /\[[\d.]+ release notes\]\(RELEASE-([\d.]+)\.md\)/],
    ['docs/HISTORY.md', /^- \[FLYTIMP [\d.]+\]\(RELEASE-([\d.]+)\.md\)/m],
  ]).map(([file, pattern]) => [`${file}: ${pattern.source}`, pattern.exec(read(file))?.[1]]),
])
  if (found !== version) errors.push(`${place}: states ${found || 'no version'}, not ${version}`);
if (!existsSync(join(root, release))) errors.push(`${release}: missing release notes`);

if (errors.length) {
  for (const error of errors) console.error(error);
  console.error(`Documentation check failed: ${errors.length} problem(s).`);
  process.exitCode = 1;
} else {
  console.log(`Documentation checked: ${files.length} Markdown files, ${checked} local links.`);
}
