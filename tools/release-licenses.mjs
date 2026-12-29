import { createHash } from 'node:crypto';
import {
  readdirSync,
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import {
  verifyReviewedCopies,
  prepareFontNotices,
  sourceLink,
  unusedDependencyFiles,
} from './release-dependencies.mjs';
import { NOTICES, thirdPartyNotices } from './third-party-notices.mjs';

export const LICENSE = 'AGPL-3.0-only';

const BRAND = new Set(
  [
    'apple-touch-icon.png',
    'favicon-32.png',
    'favicon.svg',
    'icon-192.png',
    'icon-512.png',
    'imp.svg',
    'readme-banner.png',
    'readme-banner.svg',
    'sign-in-art.jpg',
    'social-preview.png',
  ].map((file) => 'public/brand/' + file),
);

// Reviewed third-party material embedded in otherwise local console files.
const PUBLIC_SOURCES = new Map([
  ['public/index.html', 'Lucide icons and Feather derivatives'],
  ['public/app-library-ui.js', 'Lucide icons and Feather derivatives'],
  ['public/notifications-ui.js', 'Lucide icons and Feather derivatives'],
  ['public/icons/jobs.svg', 'Feather icons'],
  ['public/report-fonts/LiberationSans-Regular.ttf', 'Liberation Sans'],
  ['public/report-fonts/LiberationSans-Bold.ttf', 'Liberation Sans'],
]);

/** The published license texts, unchanged. */
const LICENSE_TEXTS = {
  'public/legal/LICENSE.txt': '0d96a4ff68ad6d4b6f1f30f713b18d5184912ba8dd389f86aa7710db079abcb0',
  'public/legal/LGPL-3.0.txt': 'e3a994d82e644b03a792a930f574002658412f62407f5fee083f2555c5f23118',
  'public/legal/GPL-3.0.txt': '3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986',
  'public/legal/Apache-2.0.txt': 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
};

/**
 * Requires the license, the notice and an exact third-party list for the packages below root.
 * @param {string} root
 */
export function verifyLicenses(root, commit = '') {
  if (commit) {
    for (const file of [
      'powershell/LICENSE-NOTICE.txt',
      'docs/LICENSING.md',
      'docs/THIRD-PARTY.md',
      'public/legal/legal.css',
      'public/legal/ORIGINS.txt',
    ])
      if (!existsSync(join(root, file))) throw Error('Missing release file: ' + file);
    if (
      JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages[''].license !==
      LICENSE
    )
      throw Error('Incorrect root license in package-lock.json.');
    const offer = readFileSync(join(root, 'public/legal/index.html'), 'utf8').match(
      /<a\s+id="legal-source"[^>]*>/,
    )?.[0];
    if (!offer?.includes(sourceLink(root, commit)))
      throw Error('Missing or incorrect release source offer.');
  }
  for (const [path, sha256] of Object.entries(LICENSE_TEXTS))
    if (
      !existsSync(join(root, path)) ||
      createHash('sha256')
        .update(readFileSync(join(root, path)))
        .digest('hex') !== sha256
    )
      throw Error(`${path} must be the unchanged license text.`);
  const notice = 'public/legal/NOTICE.txt';
  if (
    !existsSync(join(root, notice)) ||
    !/^Copyright \(C\) \d{4}.* Alexander Rismondo/m.test(readFileSync(join(root, notice), 'utf8'))
  )
    throw Error(`${notice} must name the copyright holder.`);
  if (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).license !== LICENSE)
    throw Error(`package.json must declare ${LICENSE}.`);
  const notices = existsSync(join(root, NOTICES)) ? readFileSync(join(root, NOTICES), 'utf8') : '';
  if (notices !== thirdPartyNotices(root))
    throw Error(`${NOTICES} does not match the packages. Run npm run licenses.`);

  for (const entry of readdirSync(join(root, 'public'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = join(entry.parentPath, entry.name);
    const path = relative(root, file).replaceAll('\\', '/');
    if (
      /^public\/legal\/(?:notices\/)?[^/]+\.txt$/.test(path) ||
      path === 'public/legal/index.html' ||
      path === 'public/legal/legal.css' ||
      BRAND.has(path) ||
      path === 'public/site.webmanifest' ||
      path === 'public/icons/feather-LICENSE.txt' ||
      path === 'public/report-fonts/LICENSE_LIBERATION'
    )
      continue;
    const reviewed = PUBLIC_SOURCES.get(path);
    if (reviewed && (!notices.includes(reviewed) || !notices.includes(path)))
      throw Error('Missing third-party notice for ' + path);
    if (/\.(?:html|css|js)$/.test(path) && !/(?:^|\/)vendor\/|\.min\./i.test(path)) {
      const code = readFileSync(file, 'utf8');
      if (
        !/copyright\s|©|SPDX-License-Identifier|@license|adapted from|copied from https?:|\b(?:MIT|BSD) licen[cs]e/i.test(
          code,
        ) &&
        !/(?:\/\/|\/\*|<!--|^\s*\*)[^\n]*https?:\/\//im.test(code)
      )
        continue;
    }
    if (!reviewed) throw Error('Missing third-party notice for ' + path);
  }
}

const BINARY_NAME =
  /\.(?:7z|appx|appxbundle|bin|br|bz2|cab|com|deb|dll|dylib|exe|gz|intunewin|iso|jar|lz4|lzma|msi|msix|msixbundle|msp|mst|node|nupkg|ocx|psmsi|rar|rpm|scr|so|sys|tar|tgz|wasm|wim|xz|zip|zst)$/i;
const BINARY_START = [
  [0x4d, 0x5a], // Windows program or library
  [0x7f, 0x45, 0x4c, 0x46], // Linux program or library
  [0x00, 0x61, 0x73, 0x6d], // WebAssembly
  [0x50, 0x4b, 0x03, 0x04], // ZIP, NuGet, MSIX, IntuneWin
  [0xd0, 0xcf, 0x11, 0xe0], // Windows Installer
  [0x4d, 0x53, 0x43, 0x46], // Cabinet
  [0x37, 0x7a, 0xbc, 0xaf], // 7-Zip
  [0x1f, 0x8b], // gzip
  [0x42, 0x5a, 0x68], // bzip2
  [0xfd, 0x37, 0x7a, 0x58], // xz
  [0x28, 0xb5, 0x2f, 0xfd], // Zstandard
  [0x52, 0x61, 0x72, 0x21], // RAR
];

/** @param {string} file */
function startOf(file) {
  const bytes = Buffer.alloc(64);
  const handle = openSync(file, 'r');
  try {
    return bytes.subarray(0, readSync(handle, bytes, 0, bytes.length, 0));
  } finally {
    closeSync(handle);
  }
}

/** @param {string} root @param {string[]} paths @returns {string[]} programs, libraries and archives */
export const binaryFiles = (root, paths) =>
  paths.filter((path) => {
    if (BINARY_NAME.test(path)) return true;
    const start = startOf(join(root, path));
    // Text can begin with the same letters, but it has no zero or control bytes.
    if (!start.some((byte) => byte < 9)) return false;
    return BINARY_START.some((magic) => magic.every((byte, index) => start[index] === byte));
  });

// A file of this size is usually a bundle, and a bundle can hold code that no package metadata
// mentions. These were reviewed. A new file, or a new version of the package, fails the release
// until someone looks inside.
const LARGE_FILE = 150_000;
const REVIEWED_LARGE_FILES = {
  '@types/node@24.13.0': ['crypto.d.ts', 'fs.d.ts', 'inspector.generated.d.ts'],
  'brotli@1.3.3': ['dec/dictionary-data.js'],
  'fontkit@2.0.4': [
    'dist/browser-module.mjs',
    'dist/browser-module.mjs.map',
    'dist/browser.cjs',
    'dist/browser.cjs.map',
    'dist/main.cjs',
    'dist/main.cjs.map',
    'dist/module.mjs',
    'dist/module.mjs.map',
  ],
  'mime-db@1.54.0': ['db.json'],
  'pako@0.2.9': ['dist/pako.js'],
  'pdfkit@0.20.2': [
    'js/pdfkit.js',
    'js/pdfkit.js.map',
    'js/pdfkit.node.mjs',
    'js/pdfkit.node.mjs.map',
  ],
  'xpath@0.0.32': ['xpath.js'],
  'xpath@0.0.33': ['xpath.js'],
  'xpath@0.0.34': ['xpath.js'],
  'zod@3.25.76': ['src/v3/types.ts'],
};
const OWN_LARGE_FILES = new Set([
  'docs/images/sign-in-dark.png',
  'docs/images/sign-in-light.png',
  NOTICES,
  'docs/automation-openapi.json',
  'public/brand/sign-in-art.jpg',
  'public/report-fonts/LiberationSans-Bold.ttf',
  'public/report-fonts/LiberationSans-Regular.ttf',
  'server/worker.js',
  'test/assignment-inheritance.test.js',
]);

/** @param {string} root @param {string[]} paths @returns {string[]} */
export function unreviewedLargeFiles(root, paths) {
  const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  return paths.filter((path) => {
    if (statSync(join(root, path)).size <= LARGE_FILE || OWN_LARGE_FILES.has(path)) return false;
    const marker = path.lastIndexOf('node_modules/') + 'node_modules/'.length;
    const name = path.startsWith('node_modules/')
      ? path.slice(marker).match(/^(?:@[^/]+\/)?[^/]+/)[0]
      : '';
    const version = packages[path.slice(0, marker) + name]?.version;
    const file = path.slice(marker + name.length + 1);
    return !name || !REVIEWED_LARGE_FILES[`${name}@${version}`]?.includes(file);
  });
}

/** @param {string} root @param {string[]} paths */
export function verifyReleaseContents(root, paths) {
  if (existsSync(join(root, 'node_modules/pdfkit'))) prepareFontNotices(root, true);
  verifyReviewedCopies(root);
  const binaries = binaryFiles(root, paths);
  if (binaries.length) throw Error('Program or archive in release: ' + binaries.join(', '));
  const unused = unusedDependencyFiles(root);
  const bundled = paths.filter((path) =>
    unused.some((file) => path === file || path.startsWith(file + '/')),
  );
  if (bundled.length) throw Error('Unused third-party bundle in release: ' + bundled.join(', '));
  const large = unreviewedLargeFiles(root, paths);
  if (large.length)
    throw Error('Review the content and licenses of these package files: ' + large.join(', '));
}
