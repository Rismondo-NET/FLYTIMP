import {
  readdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  mkdtempSync,
  copyFileSync,
  cpSync,
  rmSync,
} from 'node:fs';
import { join, resolve, relative, isAbsolute, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

/** @param {string} stage @param {string} commit */
export function sourceLink(stage, commit) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit))
    throw Error('Expected the full release commit.');
  const { repository } = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'));
  const url = String(repository?.url ?? repository ?? '')
    .replace(/^git\+/, '')
    .replace(/\/$/, '')
    .replace(/\.git$/, '');
  if (!/^https:\/\/[\w.-]+(?::\d+)?(?:\/[\w.-]+)+$/.test(url))
    throw Error('Expected an HTTPS source repository.');
  return 'href="' + url + '/tree/' + commit + '"';
}

/** @param {string} stage @param {string} commit */
export function stampSourceOffer(stage, commit) {
  const file = join(stage, 'public/legal/index.html');
  const html = readFileSync(file, 'utf8');
  const link = sourceLink(stage, commit);
  const marker = /(id="legal-source"[^>]*?)href="[^"]+"/;
  if (!marker.test(html)) throw Error('Missing source offer.');
  writeFileSync(file, html.replace(marker, '$1' + link));
}

// Exclude unused bundles and the PDF/A-only profile from production releases.
export const UNUSED_DEPENDENCY_FILES = {
  // The compiled Brotli encoder. fontkit loads only the decoder.
  brotli: ['build', 'compress.js', 'enc'],
  // Browser and legacy builds, and the package manager of the pdfkit project.
  pdfkit: [
    'js/data/sRGB_IEC61966_2_1.icc',
    // Their embedded sources no longer match the staged code, see preparePdfkit.
    'js/pdfkit.js.map',
    'js/pdfkit.node.mjs.map',
    '.yarn',
    'js/pdfkit.browser.js',
    'js/pdfkit.browser.js.map',
    'js/pdfkit.browser.mjs',
    'js/pdfkit.browser.mjs.map',
    'js/pdfkit.browser.old.js',
    'js/pdfkit.browser.old.mjs',
    'js/pdfkit.old.js',
    'js/pdfkit.standalone.js',
    'tools',
  ],
  // A compiled OCaml program with its runtime.
  xml2js: ['lib/xml2js.bc.js'],
};

/** @param {string} root @returns {string[]} paths of the unused files below root */
export function unusedDependencyFiles(root) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  return Object.entries(lock.packages).flatMap(([path, entry]) => {
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const files = path && !entry.dev && UNUSED_DEPENDENCY_FILES[name];
    return files ? files.map((file) => path + '/' + file) : [];
  });
}

/** npm's own script beside the running Node.js: next to node.exe on Windows, below lib elsewhere. */
export function npmScript(node = process.execPath) {
  if (process.env.npm_execpath) return process.env.npm_execpath;
  const folder = dirname(node),
    windows = join(folder, 'node_modules/npm/bin/npm-cli.js'),
    other = join(folder, '../lib/node_modules/npm/bin/npm-cli.js');
  return !existsSync(windows) && existsSync(other) ? other : windows;
}

// PDFKit 0.20.2 converts fourteen Adobe metric files to CommonJS and ESM.
// Validate the complete unmodified set, including shared chunks, before writing any file.
// The caller supplies only the temporary npm install, or a read-only release stage.
export function prepareFontNotices(root, verifyOnly = false) {
  const js = join(root, 'node_modules/pdfkit/js');
  const sources = readdirSync(join(js, 'data'))
    .filter((name) => name.endsWith('.afm'))
    .map((name) => 'data/' + name);
  const modules = readdirSync(join(js, 'standard-fonts'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(js, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
  const hash = createHash('sha256');
  const pending = [];
  const headers = new Map();
  for (const path of [...sources, ...modules].sort()) {
    const file = join(js, path);
    let body = readFileSync(file, 'utf8');
    if (path.startsWith('data/')) {
      const name = path.slice(5);
      const notices = body.match(/^(?:Comment Copyright|Notice ).+/gm);
      if (!notices?.length) throw Error('Review Adobe notices in ' + path);
      headers.set(
        name.slice(0, -4).replaceAll('-', ''),
        '/* PDFKit converted font metrics from ' +
          name +
          ' into JavaScript glyph and kerning tables.\n' +
          notices.join('\n') +
          '\n*/\n',
      );
    } else if (!path.startsWith('standard-fonts/chunks/')) {
      const header = headers.get(path.slice('standard-fonts/'.length, -4));
      if (!header) throw Error('Review PDFKit font source for ' + path);
      if (body.startsWith(header)) body = body.slice(header.length);
      else pending.push({ file, content: header + body });
    }
    hash.update(path + ' ' + createHash('sha256').update(body).digest('hex') + '\n');
  }
  if (hash.digest('hex') !== '67c113ea7cbc9fef7c87d5fe544361f876b28e8e86887f2e878746e98c6b193f')
    throw Error('Review changed PDFKit font files before release.');
  if (verifyOnly && pending.length) throw Error('Missing Adobe font module notice.');
  for (const { file, content } of pending) writeFileSync(file, content);
}

// The reviewed Zod package is reduced to the ESM graph actually loaded by Node.
// Hash sorted relative paths and raw file hashes before loading any dependency code.
function packageFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .flatMap((entry) => {
      if (entry.isDirectory()) return [];
      if (!entry.isFile()) throw Error('Review non-file in Zod package.');
      return [relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/')];
    })
    .sort();
}
function packageDigest(dir, files, types) {
  return digest(
    files
      .map(
        (path) =>
          path +
          ' ' +
          digest(
            path === 'v3/types.js' && types !== undefined ? types : readFileSync(join(dir, path)),
          ) +
          '\n',
      )
      .join(''),
  );
}
function loadedZodFiles(dir) {
  const probe = `
 import {registerHooks} from 'node:module';
 import {relative} from 'node:path';
 import {fileURLToPath} from 'node:url';
 const loaded=['package.json','LICENSE','README.md'];
 registerHooks({load(url,ctx,next){loaded.push(relative(process.cwd(),fileURLToPath(url)).split('\\\\').join('/'));return next(url,ctx);}});
 await import('./index.js');
 console.log(JSON.stringify(loaded.sort()));`;
  return JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 10000,
      windowsHide: true,
    }),
  );
}

// Independent RFC 4648 section 4 recognizer. Validate length, terminal padding and alphabet.
const base64Check = String.raw`// FLYTIMP replaced the referenced Base64 expression with an RFC 4648 section 4 check.
const base64Regex = {
    test(input) {
        if (input.length % 4 !== 0) return false;
        const padding = input.endsWith("==") ? 2 : input.endsWith("=") ? 1 : 0;
        return !/[^A-Za-z0-9+/]/.test(input.slice(0, input.length - padding));
    }
};`;

// Preserve v3's observable decimal formatting, including its treatment of exponent notation.
// The caller only tests for zero, so the result can stay in integer units.
const multipleCheck = String.raw`// FLYTIMP replaced the referenced remainder helper for release redistribution.
function floatSafeRemainder(value, divisor) {
    const pair = [value, divisor];
    if (!pair.every(Number.isFinite)) return NaN;
    const precision = Math.max(...pair.map(n => {
        const printed = String(n);
        const point = printed.indexOf(".");
        return point < 0 ? 0 : printed.length - point - 1;
    }));
    const units = pair.map(n => {
        const coefficient = Math.abs(n).toFixed(precision).split("e")[0];
        return Number(coefficient.split(".").join(""));
    });
    return units[0] % units[1];
}`;

function releaseTypes(source) {
  const lines = source.split('\n');
  // Line numbers refer only to the exact package digest below. Work backwards.
  lines.splice(1053, 9, multipleCheck);
  lines.splice(396, 2, base64Check);
  lines.splice(
    371,
    3,
    '// FLYTIMP removed an obsolete commented email example for redistribution.',
  );
  return lines.join('\n');
}

function checkZod(stage, write) {
  const dir = join(stage, 'node_modules/zod');
  if (!existsSync(dir)) return;
  const files = packageFiles(dir);
  const hash = packageDigest(dir, files, undefined);
  const finalHash = '5ba15dcba849fd2276fabd9c3557284c9983ed466eb7d9d29aacb27dc5adb970';
  if (hash === finalHash) return;
  if (
    !write ||
    hash !== '63dfa6162b3edf341d423baac179ab60e76a4f3297e8825fb5753ee1fb76b8fe' ||
    JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version !== '3.25.76'
  )
    throw Error('Review changed Zod package before release.');
  const keep = loadedZodFiles(dir);
  const file = join(dir, 'v3/types.js');
  const types = releaseTypes(readFileSync(file, 'utf8'));
  if (packageDigest(dir, keep, types) !== finalHash)
    throw Error('Review changed Zod import graph or implementation.');
  for (const path of files) if (!keep.includes(path)) rmSync(join(dir, path));
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true }).reverse()) {
    const path = join(entry.parentPath, entry.name);
    if (entry.isDirectory() && !readdirSync(path).length) rmSync(path, { recursive: true });
  }
  writeFileSync(file, types);
}

// Unicode code points of a string. The string iterator keeps unpaired surrogates as they are.
const codePoints = `// FLYTIMP replaced the referenced code point helper for release redistribution.
const toCodePoints = input => Array.from(input, character => character.codePointAt(0));
`;

// Four quarter arcs from the leftmost point. Every point lies on a grid of five stops per axis:
// both edges, the center and the handles beside it. The center is taken from the edge, which
// keeps the rounding of PDFKit and therefore the bytes of the document.
const ellipse = `  // FLYTIMP replaced the referenced ellipse helper for release redistribution.
  ellipse(centerX, centerY, radiusX, radiusY) {
    const grid = (center, radius) => {
      const edge = center - radius;
      const middle = edge + radius;
      const handle = radius * KAPPA;
      return [edge, middle - handle, middle, middle + handle, edge + radius * 2];
    };
    const across = grid(centerX, radiusX);
    const down = grid(centerY, radiusY ?? radiusX);
    this.moveTo(across[0], down[2]);
    for (const quarter of ['011020', '304142', '433424', '140302']) {
      const stops = Array.from(quarter, Number);
      this.bezierCurveTo(...stops.map((stop, i) => (i % 2 ? down : across)[stop]));
    }
    return this.closePath();
  },
`;

/** @param {string} source @param {string} start @param {string} end @param {string} text */
function replaceBlock(source, start, end, text) {
  const from = source.indexOf(start),
    to = source.indexOf(end, from);
  if (from < 0 || to < 0 || source.indexOf(start, from + 1) >= 0)
    throw Error('Review changed PDFKit code: ' + start);
  return source.slice(0, from) + text + source.slice(to);
}

function preparePdfkit(source) {
  let result = source.replace(
    'initSubset(options) {',
    "initSubset(options) { if (String(options.subset).toUpperCase().startsWith('PDF/A')) throw new Error('PDF/A is not supported in this release. Use ordinary PDF output.');",
  );
  result = replaceBlock(
    result,
    'function toCodePoints(input) {',
    'function saslprep(input',
    codePoints,
  );
  result = replaceBlock(result, '  ellipse(x, y, r1, r2) {', '  circle(x, y, radius) {', ellipse);
  return result.replace(/\/\/# sourceMappingURL=.*\n?$/, '');
}

const reviewedCopies = {
  'pdfkit/js/pdfkit.js': [
    '182339ebd26398bda2fb689383a24a260648b8ca72e3576cdcede0736c4b3b57',
    '1c4673c89b58567e011fc68fb6966f2ccd70e9072097c6904e91a7aae65d4b5e',
  ],
  'pdfkit/js/pdfkit.node.mjs': [
    'f714efc70213fd5ba460ee847808d6ee849d87b14e7600d908aae3c40352187e',
    '67cef20dca77b88282b61c6b319a0eeeb29d48a8b4a6d878835accdf3f0637b9',
  ],
};
const digest = (value) => createHash('sha256').update(value).digest('hex');
function checkCopies(stage, write) {
  const pending = [];
  for (const [path, [before, after]] of Object.entries(reviewedCopies)) {
    const dir = join(stage, 'node_modules', path.split('/')[0]);
    if (!existsSync(dir)) continue;
    const file = join(stage, 'node_modules', path);
    const bytes = readFileSync(file);
    const hash = digest(bytes);
    if (hash === after) continue;
    if (!write || hash !== before) throw Error('Review release dependency ' + path);
    const source = bytes.toString('utf8');
    const result = preparePdfkit(source);
    if (digest(result) !== after) throw Error('Unexpected release transformation for ' + path);
    pending.push({ file, result });
  }
  for (const { file, result } of pending) writeFileSync(file, result);
}

export function prepareReviewedCopies(stage) {
  checkZod(stage, true);
  checkCopies(stage, true);
}

export function verifyReviewedCopies(stage) {
  checkZod(stage, false);
  checkCopies(stage, false);
  if (!existsSync(join(stage, 'node_modules/zod'))) {
    const lock = join(stage, 'package-lock.json');
    if (existsSync(lock) && JSON.parse(readFileSync(lock, 'utf8')).packages['node_modules/zod'])
      throw Error('Missing staged Zod package.');
    return;
  }
  // Check the whole stage, including any embedded sources, without shipping the example here.
  const reference = ['stackoverflow.com/a', '46181'].join('/');
  const obsolete = (body) =>
    body.includes(reference) ||
    body
      .split(/\r?\n/)
      .some(
        (line) =>
          line.length === 928 &&
          digest(line) === 'bb9a13151252b6996c51ded2be84f4b8ceb5a2d784d7faff4f1e026343673ff2',
      );
  for (const entry of readdirSync(stage, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const body = readFileSync(file, 'utf8');
    if (
      /\.[cm]?[jt]sx?$/.test(file) &&
      /(?:\b(?:from|import)\s*|\bimport\s*\(\s*)["'`]zod\/|\brequire(?:\.resolve)?\s*\(\s*["'`]zod(?:\/|["'`])/.test(
        body,
      )
    )
      throw Error('Unsupported Zod import in ' + relative(stage, file));
    if (
      obsolete(body) ||
      (entry.name.endsWith('.map') &&
        JSON.parse(body).sourcesContent?.some((source) => source && obsolete(source)))
    )
      throw Error('Obsolete email example in ' + relative(stage, file));
  }
}

export function prepareStagedDependencies(stage, lockRoot = stage) {
  if (existsSync(join(stage, 'node_modules/pdfkit'))) prepareFontNotices(stage);
  prepareReviewedCopies(stage);
  const omitted = unusedDependencyFiles(lockRoot);
  if (omitted.some((path) => existsSync(join(stage, path))))
    for (const path of omitted) {
      if (!existsSync(join(stage, path)))
        throw Error(path + ' no longer exists. Review the package and UNUSED_DEPENDENCY_FILES.');
      rmSync(join(stage, path), { recursive: true });
    }
  // Last check after staging and before package-release hashes the manifest.
  verifyReviewedCopies(stage);
  if (existsSync(join(stage, 'node_modules/pdfkit'))) prepareFontNotices(stage, true);
  for (const path of omitted)
    if (existsSync(join(stage, path))) throw Error('Unused dependency in stage: ' + path);
}

export function stageReleaseDependencies(root, stage) {
  const temporary = mkdtempSync(join(tmpdir(), 'flytimp-release-dependencies-'));
  try {
    for (const name of ['package.json', 'package-lock.json'])
      copyFileSync(join(root, name), join(temporary, name));
    const npm = npmScript();
    execFileSync(
      process.execPath,
      [
        npm,
        'ci',
        '--omit=dev',
        '--no-fund',
        '--no-audit',
        '--fetch-retries=0',
        '--cache',
        join(temporary, 'npm-cache'),
      ],
      {
        env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: '1' },
        timeout: 900000,
        cwd: temporary,
        stdio: 'pipe',
        windowsHide: true,
      },
    );
    verifyReleaseDependencies(temporary);
    // Stamp the staged copy before package-release hashes it. Dirty local previews keep the generic link.
    if (existsSync(join(stage, 'public/legal/index.html'))) {
      const git = (...args) =>
        execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
      if (!git('status', '--porcelain')) stampSourceOffer(stage, git('rev-parse', 'HEAD'));
    }
    if (existsSync(join(temporary, 'node_modules')))
      cpSync(join(temporary, 'node_modules'), join(stage, 'node_modules'), { recursive: true });
    prepareStagedDependencies(stage, temporary);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// A tested node_modules tree is not evidence that its lockfile can reproduce it.
export function verifyReleaseDependencies(root) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  if (lock.lockfileVersion !== 3 || !lock.packages)
    throw Error('Release requires an npm v3 lockfile.');
  let checked = 0;
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path) continue;
    const file = resolve(root, path, 'package.json'),
      rel = relative(resolve(root, 'node_modules'), file);
    if (isAbsolute(rel) || rel.startsWith('..'))
      throw Error('Dependency path escaped node_modules.');
    if (entry.dev && !existsSync(file)) continue;
    const installed = JSON.parse(readFileSync(file, 'utf8'));
    if (installed.version !== entry.version)
      throw Error(
        `Dependency version mismatch: ${path}; lockfile ${entry.version}, installed ${installed.version}. Reinstall from a verified lockfile before packaging.`,
      );
    for (const field of ['dependencies', 'optionalDependencies']) {
      const actual = installed[field] || {},
        locked = entry[field] || {};
      const names = new Set([...Object.keys(actual), ...Object.keys(locked)]);
      for (const name of names)
        if (actual[name] !== locked[name])
          throw Error(
            `Dependency metadata mismatch: ${path} ${field}.${name}. Reinstall from a verified lockfile before packaging.`,
          );
    }
    checked++;
  }
  return checked;
}
