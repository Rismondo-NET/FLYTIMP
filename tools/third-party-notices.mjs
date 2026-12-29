import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NOTICES = 'public/legal/THIRD-PARTY-NOTICES.txt';

/** Licenses that the GNU AGPL, version 3, can be combined with. Anything else needs a decision. */
export const COMPATIBLE_LICENSES = [
  '0BSD',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'BlueOak-1.0.0',
  'ISC',
  'MIT',
  'MIT-0',
];

/** Packages whose metadata names no license. The text in the package is the evidence. */
const LICENSE_FROM_TEXT = new Map([['png-js', { license: 'MIT', text: /^MIT License\s/ }]]);

/** Only words count: line breaks, quotes, markup and case differ between copies of a license. */
const words = (value) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const APACHE_TERMS = words(
  readFileSync(new URL('../public/legal/Apache-2.0.txt', import.meta.url), 'utf8').split(
    'END OF TERMS AND CONDITIONS',
  )[0],
);
const ISC_CONDITION =
  'provided that the above copyright notice and this permission notice appear in all copies';
const ISC_TERMS = [
  'permission to use copy modify and',
  'distribute this software for any purpose with or without fee is hereby granted',
  'disclaims all warranties with regard to this software including all implied warranties of merchantability and fitness',
  'be liable for any special direct indirect or consequential damages',
  'arising out of or in connection with the use or performance of this software',
];
const BSD_TERMS = [
  'redistribution and use in source and binary forms with or without modification are permitted',
  'redistributions of source code must retain the above copyright notice',
  'redistributions in binary form must reproduce the above copyright notice',
];
const BSD_WARRANTY = [
  'any express or implied warranties',
  'be liable for any direct indirect incidental special exemplary or consequential damages',
  'even if advised of the possibility of such damage',
];
/** The passages, in order, that a complete copy of each license contains. */
const LICENSE_TERMS = {
  '0BSD': ISC_TERMS,
  // The whole text, word for word, up to its appendix.
  'Apache-2.0': [APACHE_TERMS, 'end of terms and conditions'],
  'BSD-2-Clause': [...BSD_TERMS, ...BSD_WARRANTY],
  'BSD-3-Clause': [...BSD_TERMS, 'neither the name', ...BSD_WARRANTY],
  'BlueOak-1.0.0': [
    'blue oak model license version 1 0 0',
    'purpose',
    'acceptance',
    'copyright each contributor licenses you',
    'notices you must ensure that everyone who gets a copy',
    'excuse',
    'patent each contributor licenses you',
    'reliability no contributor can revoke this license',
    'as far as the law allows this software comes as is without any warranty or condition',
    'will be liable to anyone for any damages related to this software or this license under any kind of legal claim',
  ],
  ISC: [...ISC_TERMS.slice(0, 2), ISC_CONDITION, ...ISC_TERMS.slice(2)],
  MIT: [
    'permission is hereby granted free of charge to any person obtaining a copy',
    'to deal in the software without restriction including without limitation the rights to use copy modify merge publish distribute sublicense and or sell',
    'subject to the following conditions',
    'shall be included in all copies or substantial portions of the software',
    'the software is provided as is without warranty of any kind',
    'be liable for any claim damages or other liability',
    'or the use or other dealings in the software',
  ],
};
/** Terms that no reviewed package has. A package can carry them next to an approved license. */
const RESTRICTED_TERMS =
  /commons clause|server side public license|business source license|elastic license|polyform|non ?commercial (?:use|purposes) only|gnu (?:lesser |affero )?general public license/;

/** @param {string} license @param {string} body */
export function completeLicense(license, body) {
  const value = words(body);
  if (RESTRICTED_TERMS.test(value)) return false;
  // One more condition makes it a different license.
  if (license === 'BSD-2-Clause' && value.includes('neither the name')) return false;
  if (license === '0BSD' && value.includes(ISC_CONDITION)) return false;
  let from = 0;
  const terms =
    license === 'MIT-0'
      ? LICENSE_TERMS.MIT.filter((passage) => !passage.startsWith('shall be included'))
      : LICENSE_TERMS[license];
  return terms.every((passage) => {
    const at = value.indexOf(passage, from);
    from = at + passage.length;
    return at >= 0;
  });
}

/** Packages without a license file, with the reviewed text to ship instead. */
const LICENSE_TEXT = new Set(['brotli', 'dfa', 'fontkit', 'strict-event-emitter-types']);

/** Software and data that no package metadata mentions. */
const COMPONENTS = [
  {
    name: 'Lucide icons and Feather derivatives',
    version: '1.48.0',
    use: 'Local SVG paths in public/index.html, public/app-library-ui.js and public/notifications-ui.js',
    source: 'https://lucide.dev/ (lucide-react 1.48.0)',
    license: 'ISC and MIT',
    text: 'public/legal/notices/lucide.txt',
  },
  {
    name: 'Feather icons',
    version: '4.29.2',
    use: 'Icon shapes in public/icons/jobs.svg',
    source: 'https://github.com/feathericons/feather',
    license: 'MIT',
    text: 'public/icons/feather-LICENSE.txt',
  },
  {
    name: 'Liberation Sans',
    version: '2.1.5',
    use: 'public/report-fonts/LiberationSans-Regular.ttf and public/report-fonts/LiberationSans-Bold.ttf',
    source: 'https://github.com/liberationfonts/liberation-fonts',
    license: 'OFL-1.1',
    text: 'public/report-fonts/LICENSE_LIBERATION',
  },
  {
    name: 'Evergreen application definitions',
    version: '2026-09-09',
    use: 'Application names and links in catalog/evergreen.json',
    source:
      'https://github.com/aaronparker/evergreen (snapshot) and https://github.com/EUCPilots/evergreen-apps (live)',
    license: 'MIT',
    text: 'public/legal/notices/evergreen-apps.txt',
  },
  {
    name: 'PSPackageFactory',
    version: 'unversioned',
    use: 'Application metadata in the catalogue',
    source: 'https://github.com/aaronparker/packagefactory',
    license: 'MIT',
    text: 'public/legal/notices/packagefactory.txt',
  },
  {
    name: 'Windows Package Manager community manifests',
    version: 'live',
    use: 'Live installer metadata retrieved at runtime.',
    source: 'https://github.com/microsoft/winget-pkgs',
    license: 'MIT',
    text: 'public/legal/notices/winget-pkgs.txt',
  },
  {
    name: 'PSAppDeployToolkit deployment template',
    version: '4.1.8',
    use: 'Expected generator output in test/golden',
    source: 'https://github.com/PSAppDeployToolkit/PSAppDeployToolkit',
    license: 'LGPL-3.0-or-later',
    text: 'public/legal/notices/psadt.txt',
  },
  {
    name: 'Adobe font metrics',
    version: 'AFM 4.1',
    use: 'Data in the npm package pdfkit',
    source: 'https://github.com/foliojs/pdfkit',
    license: 'Adobe AFM notice',
    text: 'public/legal/notices/adobe-afm.txt',
  },
  {
    name: 'Unicode Character Database',
    version: 'unspecified',
    use: 'Tables in the npm packages fontkit, linebreak and unicode-properties',
    source: 'https://www.unicode.org/',
    license: 'Unicode-3.0',
    text: 'public/legal/notices/unicode.txt',
  },
];

// Upstream notice revisions can differ from the code revisions cited by dependencies.
const upstream = [
  {
    name: 'HarfBuzz',
    license: 'Old MIT',
    use: 'Fontkit shaping, fallback layout, GSUB and GPOS. Port revision unspecified.',
    source: 'https://github.com/harfbuzz/harfbuzz/blob/2.0.0/COPYING',
    notice: 'public/legal/notices/upstream-harfbuzz.txt',
    sha256: '2a886915de4f296cdae5ed67064f86dba01d0c55286d86e8487f2a5caaf40216',
  },
  {
    name: 'ICU',
    license: 'ICU permission notice',
    use: 'unicode-trie port. Port revision unspecified.',
    source: 'https://github.com/unicode-org/icu/blob/release-62-1/icu4c/LICENSE',
    notice: 'public/legal/notices/upstream-icu.txt',
    sha256: '4eac19453ddf356478db3be6b101a6d872d0046cdc8222df1ff5c997dd4b9fbe',
  },
  {
    name: 'undici-fetch',
    license: 'MIT',
    use: 'undici-types/fetch.d.ts',
    source:
      'https://github.com/Ethan-Arrowood/undici-fetch/blob/249269714db874351589d2d364a0645d5160ae71/LICENSE',
    notice: 'public/legal/notices/upstream-undici-fetch.txt',
    sha256: 'a21d6c8d3fc631198b97e57584697f7f9c37805c71c6cf9a12e4442b40394b88',
  },
  {
    name: 'node-fetch',
    license: 'MIT',
    use: 'undici-types/fetch.d.ts',
    source:
      'https://github.com/node-fetch/node-fetch/blob/914ce6be5ec67a8bab63d68510aabf07cb818b6d/LICENSE.md',
    notice: 'public/legal/notices/upstream-node-fetch.txt',
    sha256: '84eaa985e1ef71b8c630e8aba73404c219ff425c6fdb45c62e998b58d4fbdc8e',
  },
  {
    name: 'form-data',
    license: 'MIT',
    use: 'undici-types/formdata.d.ts',
    source:
      'https://github.com/octet-stream/form-data/blob/2d0f0dc371517444ce1f22cdde13f51995d0953a/license',
    notice: 'public/legal/notices/upstream-form-data.txt',
    sha256: 'a1038921b5ad60cbad32c40b3fb1281b4715fa65961f4025cc6a1e72cde5f303',
  },
  {
    name: 'fontkit',
    license: 'MIT',
    use: 'PDF report fonts',
    source: 'https://github.com/foliojs/fontkit/blob/master/LICENSE',
    notice: 'public/legal/notices/fontkit.txt',
    sha256: 'cf22b8198f0886a8d4626121579114f23141070e1fceab02ab3c1c361e163440',
  },
  {
    name: 'unicode-trie',
    license: 'MIT',
    use: 'Unicode tables',
    source: 'https://github.com/foliojs/unicode-trie/blob/master/LICENSE',
    notice: 'public/legal/notices/upstream-unicode-trie.txt',
    sha256: '43439dbd4f43837aadab215cdbe5a422cc6323a50c4ea84d8d6bbc3671666a1d',
  },
  {
    name: 'base64-arraybuffer',
    license: 'MIT',
    use: 'fontkit/src/utils.js',
    source: 'https://github.com/niklasvh/base64-arraybuffer/blob/master/LICENSE',
    notice: 'public/legal/notices/upstream-base64-arraybuffer.txt',
    sha256: 'f3eca6ff762533fa5a77caf954a143e48afa204668cf97dce758c45a9e006be3',
  },
  {
    name: 'Lodash',
    license: 'MIT',
    use: 'get-intrinsic/index.js cites 4.17.15. License text from 4.17.21.',
    source: 'https://github.com/lodash/lodash/blob/4.17.21/LICENSE',
    notice: 'public/legal/notices/upstream-lodash.txt',
    sha256: 'f71e8ed126b46346494aad5486874cd8f0aafe95092ed67d2e3cb6110f939abc',
  },
  {
    name: 'Vercel ms',
    license: 'MIT',
    use: '@types/ms backport from ms 3',
    source: 'https://github.com/vercel/ms/blob/3.0.0-canary.1/license.md',
    notice: 'public/legal/notices/upstream-ms.txt',
    sha256: '1662fae9b5314d11cf51284e2dcd1f006a354f7343f08712a730fcff9a359801',
  },
  {
    name: 'saslprep',
    license: 'MIT',
    use: 'PDFKit 0.20.2 carries an adapted copy (lib/saslprep) for passwords of encrypted documents. Copied revision unspecified. FLYTIMP supplies an independent conversion of a string into code points at staging.',
    source: 'https://github.com/reklatsmasters/saslprep/blob/v1.0.3/LICENSE',
    notice: 'public/legal/notices/upstream-saslprep.txt',
    sha256: '70e547b4e42c592b98a311151dceb1836bd2273ef6832ff3c57d3167385a5d2b',
  },
  {
    name: 'react-fast-compare',
    license: 'MIT',
    use: 'fast-deep-equal React comparison',
    source: 'https://github.com/FormidableLabs/react-fast-compare/blob/v2.0.4/LICENSE',
    notice: 'public/legal/notices/upstream-react-fast-compare.txt',
    sha256: '1e187eec147d04bcbb3b7aef9f3b0ea82228961fa7d390d3efb9e57751dbe0cb',
  },
  {
    name: 'io.js',
    license: 'MIT',
    use: 'qs/lib/utils.js credits Brian White for the querystring encoder',
    source: 'https://github.com/nodejs/node/blob/v3.3.1/LICENSE',
    notice: 'public/legal/notices/upstream-iojs.txt',
    sha256: '77bc76e9ce6a9b79412fb64f6e5297526fa11dcbeabbf9a05d00685ccce5dded',
  },
  {
    name: 'Node.js',
    license: 'MIT',
    use: 'parseurl/index.js cites joyent/node pull request 7878. This notice covers the referenced code, not a bundled runtime.',
    source: 'https://github.com/nodejs/node/blob/v4.0.0/LICENSE',
    notice: 'public/legal/notices/upstream-node.txt',
    sha256: 'd2f1c30b18a79f24f5474ffb21251c9daed44edade6589951623e6dc4b8ead40',
  },
];

const credits = [
  {
    name: 'Punycode.js',
    version: 'ef3505c8abb5143a00d53ce59077c9f7f4b2ac47',
    license: 'MIT',
    use: 'Bundled in Nodemailer. See both module formats and the npm notice below.',
  },
  {
    name: 'Google Brotli decoder',
    version: 'brotli 1.3.3',
    license: 'Apache-2.0',
    use: 'See the Brotli npm notice and Apache-2.0.txt.',
  },
  {
    name: 'poly1305-donna',
    version: 'e6ad6e091d30d7f4ec2d4f978be1fcfcbce72781',
    license: 'Public domain per @noble/ciphers',
    use: 'Credited in @noble/ciphers/src/_poly1305.ts.',
  },
  {
    name: 'XPath AVL tree',
    version: 'revision 19',
    license: 'MIT (containing file)',
    use: 'Cameron McCormack states in xpath.js, "This work is licensed under the MIT License." Revision 19 records "AVL tree code adapted from Raimund Neumann <rnova (at) gmx.net>."',
  },
  {
    name: 'Zod emoji expression',
    version: '3.25.76',
    license: 'MIT (Zod)',
    use: 'Zod credits Kevin Scott, https://thekevinscott.com/emojis-in-javascript/#writing-a-regular-expression',
  },
  {
    name: 'Zod date and time builder',
    version: '3.25.76',
    license: 'MIT (Zod)',
    use: 'The Zod authors credit the contributor of Stack Overflow answer 3143231 for the date and time builder, https://stackoverflow.com/a/3143231. FLYTIMP removes an obsolete commented email example and supplies independent Base64 and multiple-of checks in the staged v3 ESM module.',
  },
];

export function releaseInventory(root) {
  const packages = productionPackages(root).map(({ name, version, path, license }) => ({
    scope: 'npm',
    name,
    version,
    path,
    license,
    notice: NOTICES,
    state: 'closed',
  }));
  return [
    ...packages,
    ...COMPONENTS.filter((c) => c.version !== 'live').map(({ name, version, license, text }) => ({
      scope: ['Adobe font metrics', 'Unicode Character Database'].includes(name)
        ? 'release'
        : 'repository and release',
      name,
      version,
      license,
      notice: text,
      state: 'closed',
    })),
    ...upstream
      .filter((item) => !['fontkit', 'unicode-trie'].includes(item.name))
      .map(({ name, source, notice, license, use }) => ({
        scope: 'release',
        name,
        version: use.includes('Port revision unspecified')
          ? 'unspecified'
          : name === 'Lodash'
            ? '4.17.15'
            : ['undici-fetch', 'node-fetch', 'form-data'].includes(name)
              ? source.split('/blob/')[1].split('/')[0]
              : 'unspecified',
        noticeRevision: source.split('/blob/')[1].split('/')[0],
        license,
        notice,
        source,
        use,
        state: 'closed',
      })),
    ...credits.map(({ name, version, license, state, use }) => ({
      scope: 'release',
      name,
      version,
      license,
      notice: NOTICES,
      use,
      state: state ?? 'closed',
    })),
  ];
}

const text = (path) =>
  readFileSync(path, 'utf8')
    .replace(/^\uFEFF/, '')
    .replaceAll('\r\n', '\n')
    .trim();

/**
 * Lists every npm package that a release contains, with its license and the license text to ship.
 * @param {string} root
 */
export function productionPackages(root) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  return Object.entries(lock.packages)
    .filter(([path, entry]) => path && !entry.dev)
    .map(([path, entry]) => {
      const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
      const label = `${name}@${entry.version}`;
      const directory = join(root, path);
      const installed = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
      if (installed.version !== entry.version)
        throw Error(`Installed ${label} does not match the lockfile. Run npm ci.`);
      const files = readdirSync(directory, { withFileTypes: true })
        .filter(
          (file) => file.isFile() && /^(?:licen[cs]e|copying|copyright|notice)/i.test(file.name),
        )
        .map((file) => file.name)
        .sort();
      const reviewed = join(root, 'public', 'legal', 'notices', name + '.txt');
      if (!files.length && !(LICENSE_TEXT.has(name) && existsSync(reviewed)))
        throw Error(
          `${label} contains no license file. Review it and add public/legal/notices/${name}.txt.`,
        );
      // A reviewed text can also add a notice that only a source file of the package carries.
      const body = files
        .map((file) => text(join(directory, file)))
        .concat(
          (LICENSE_TEXT.has(name) || name === 'png-js') && existsSync(reviewed)
            ? text(reviewed)
            : [],
        )
        .join('\n\n');
      const known = LICENSE_FROM_TEXT.get(name);
      const license = installed.license ?? (known?.text.test(body) ? known.license : undefined);
      if (!COMPATIBLE_LICENSES.includes(license))
        throw Error(
          `${label} declares the license ${JSON.stringify(license)}, which is not reviewed for use with AGPL-3.0-only.`,
        );
      if (!completeLicense(license, body))
        throw Error(`The license text of ${label} does not match ${license}. Review it.`);
      let bundled = '';
      if (name === 'nodemailer') {
        const notices = ['cjs', 'esm'].map((format) =>
          text(join(directory, 'dist', format, 'punycode/index.js'))
            .match(
              /\/\*\s*(Copied from https:\/\/github\.com\/mathiasbynens\/punycode\.js[^]*?)\*\//,
            )?.[1]
            ?.trim(),
        );
        if (!notices[0] || notices[0] !== notices[1] || !completeLicense('MIT', notices[0]))
          throw Error('Review the bundled Punycode.js license in Nodemailer.');
        bundled = '\n\nPunycode.js (MIT), bundled in Nodemailer\n' + notices[0];
      }
      return { name, path, version: entry.version, license, body: body + bundled };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
}

/** @param {string} root */
export function thirdPartyNotices(root) {
  const line = '='.repeat(80);
  const parts = [
    'FLYTIMP - third-party software and data\n\n' +
      'This file is generated by tools/third-party-notices.mjs. It covers what the repository and a\n' +
      'release contain. NOTICE.txt covers FLYTIMP itself.',
  ];
  const section = (heading, body) => parts.push(`${line}\n${heading}\n${line}\n\n${body}`);
  for (const { name, use, source, license, text: path } of COMPONENTS) {
    const body = text(join(root, path));
    if (body.length < 200) throw Error(`${path} does not hold the license text of ${name}.`);
    section(`${name}\n${use}\n${source}\nLicense: ${license}`, body);
  }
  for (const { name, version, license, use } of credits)
    section(name + ' (' + version + ') — ' + license, use);
  for (const { name, license, use, source, notice, sha256 } of upstream) {
    const original = readFileSync(join(root, notice));
    if (createHash('sha256').update(original).digest('hex') !== sha256)
      throw Error('Review changed upstream license ' + notice);
    section(
      name + ' — ' + license + '\n' + use + '\nLicense source: ' + source,
      original.toString('utf8'),
    );
  }
  section(
    'Other package credits',
    'The xmldom package retains the original jindw credits. The content-type and router histories credit media-typer and Express, whose package notices are included.',
  );
  // Packages that share one text, word for word, share one entry.
  const groups = new Map();
  for (const entry of productionPackages(root)) {
    const key = entry.license + '\n' + entry.body;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  for (const group of groups.values())
    section(
      group
        .map(({ name, version, path }) => `npm package ${name} ${version} (${path})`)
        .join('\n') + `\nLicense: ${group[0].license}`,
      group[0].body,
    );
  return parts.join('\n\n') + '\n';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve('.');
  const notices = thirdPartyNotices(root);
  if (process.argv[2] === '--inventory') {
    if (readFileSync(join(root, NOTICES), 'utf8') !== notices)
      throw Error('Refresh notices before signing the inventory.');
    console.log(JSON.stringify(releaseInventory(root), null, 2));
  } else if (process.argv[2] === '--check') {
    if (!existsSync(join(root, NOTICES)) || readFileSync(join(root, NOTICES), 'utf8') !== notices)
      throw Error(`${NOTICES} is out of date. Run npm run licenses.`);
    console.log(`${NOTICES} is up to date.`);
  } else {
    writeFileSync(join(root, NOTICES), notices);
    console.log(`Wrote ${NOTICES}.`);
  }
}
