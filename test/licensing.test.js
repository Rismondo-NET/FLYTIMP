import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  stampSourceOffer,
  UNUSED_DEPENDENCY_FILES,
  unusedDependencyFiles,
} from '../tools/release-dependencies.mjs';
import {
  LICENSE,
  binaryFiles,
  unreviewedLargeFiles,
  verifyLicenses,
} from '../tools/release-licenses.mjs';
import { completeLicense, productionPackages } from '../tools/third-party-notices.mjs';
import { tempDir } from './temp.js';

const root = resolve('.');
const read = (path) => readFileSync(join(root, path));
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);

test('the license, notice and third-party list match the installed packages', () => {
  verifyLicenses(root);
  assert.deepEqual(read('LICENSE'), read('public/legal/LICENSE.txt'));
  assert.equal(JSON.parse(read('package-lock.json')).packages[''].license, LICENSE);
});

test('the notice permits generated packages under other terms', () => {
  const notice = read('public/legal/NOTICE.txt').toString();
  assert.match(notice, /section 7 of the GNU Affero General Public License/);
  assert.match(
    notice,
    /You may use, copy, modify and convey Generated Output under terms of your choice, and you may do\s+so without providing its source code\./,
  );
  assert.match(read('powershell/LICENSE-NOTICE.txt').toString(), /public\/legal\/NOTICE\.txt/);
  assert.match(notice, /"Generated Output"[^.]*every part of\s+FLYTIMP that FLYTIMP itself copies/);
});

test('the repository contains no program, library, archive or unreviewed bundle', () => {
  assert.deepEqual(binaryFiles(root, tracked), []);
  assert.deepEqual(unreviewedLargeFiles(root, tracked), []);
});

test('a license text counts only when it is complete and fits the declared license', () => {
  const packages = productionPackages(root);
  for (const license of new Set(packages.map((entry) => entry.license))) {
    const { name, body } = packages.find((entry) => entry.license === license);
    const parts = body.trim().split(/\n\s*\n/);
    assert.ok(completeLicense(license, body), name);
    // A copy that lost its end, and one that lost everything but its end.
    // tslib carries its text twice, so the cut is at the first copy.
    const end = body.toLowerCase().indexOf(license === 'Apache-2.0' ? 'end of terms' : 'liab');
    assert.ok(!completeLicense(license, body.slice(0, end)), `${name} without its end`);
    assert.ok(!completeLicense(license, parts.at(-1)), `${name} without its start`);
    assert.ok(!completeLicense(license, body + '\nCommons\nClause'), `${name} with a restriction`);
  }
  const bsd = packages.find((entry) => entry.license === 'BSD-3-Clause').body;
  assert.ok(!completeLicense('BSD-2-Clause', bsd));
  const isc = packages.find((entry) => entry.license === 'ISC').body;
  assert.ok(!completeLicense('0BSD', isc));
  assert.ok(!completeLicense('ISC', isc.slice(isc.indexOf('distribute this software'))));
  const apache = packages.find((entry) => entry.license === 'Apache-2.0').body;
  const cut = apache.slice(
    apache.indexOf('4. Redistribution') + 17,
    apache.indexOf('7. Disclaimer'),
  );
  assert.ok(cut.length > 1000);
  assert.ok(!completeLicense('Apache-2.0', apache.replace(cut, '')));
});

test('programs and archives are found by content, and text is not', () => {
  const folder = tempDir('flytimp-binary-');
  const found = (name, value) => {
    writeFileSync(join(folder, name), value);
    return binaryFiles(folder, [name]).length === 1;
  };
  const start = (...bytes) => Buffer.from([...bytes, 0, 1, 0, 0]);
  assert.ok(found('a.txt', start(0x4d, 0x5a, 0x90)));
  assert.ok(found('b.js', start(0x50, 0x4b, 3, 4)));
  assert.ok(found('c.md', start(0x42, 0x5a, 0x68, 0x39)));
  assert.ok(found('d.json', start(0x28, 0xb5, 0x2f, 0xfd)));
  assert.ok(found('notes.zst', 'text'));
  for (const text of ['MZ is the start of a program.\n', 'BZhang wrote this.\n', '', 'PK'])
    assert.ok(!found('e.md', text), text);
});

test('every large package file was reviewed, and nothing loads the files a release leaves out', () => {
  const lock = JSON.parse(read('package-lock.json'));
  const unused = unusedDependencyFiles(root);
  assert.ok(unused.length >= Object.values(UNUSED_DEPENDENCY_FILES).flat().length);
  const files = [];
  const walk = (directory) => {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = directory + '/' + entry.name;
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !unused.includes(path)) walk(path);
      } else if (!unused.includes(path)) files.push(path);
    }
  };
  for (const [path, entry] of Object.entries(lock.packages)) if (path && !entry.dev) walk(path);
  assert.deepEqual(unreviewedLargeFiles(root, files), []);
  assert.deepEqual(binaryFiles(root, files), []);

  // A release leaves out the Brotli encoder, which the main file of the package needs.
  for (const path of files)
    if (/\.[cm]?js$/.test(path) && !path.startsWith('node_modules/brotli/'))
      assert.doesNotMatch(
        readFileSync(join(root, path), 'utf8'),
        /(?:require\(|from |import |import\()\s*["']brotli(?:\/compress(?:\.js)?)?["']/,
        path,
      );

  // Import what the server imports, embed a font and parse XML, then list every loaded file.
  const script = `
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({ load(url, context, next) { loaded.push(url); return next(url, context); } });
    const { default: PDFDocument } = await import('pdfkit');
    await import('@node-saml/node-saml');
    await import('fontkit');
    const { default: xml2js } = await import('xml2js');
    await xml2js.parseStringPromise('<a/>');
    const document = new PDFDocument();
    document.registerFont('report', 'public/report-fonts/LiberationSans-Regular.ttf');
    document.font('Helvetica').text('A').font('report').text('B').end();
    let size = 0;
    for await (const chunk of document) size += chunk.length;
    console.log(JSON.stringify({ loaded, size }));`;
  const { loaded, size } = JSON.parse(
    execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    }),
  );
  assert.ok(size > 1000);
  for (const name of ['pdfkit', 'fontkit', 'brotli', 'xml2js'])
    assert.ok(
      loaded.some((url) => url.includes(`/node_modules/${name}/`)),
      name,
    );
  for (const path of unused)
    assert.ok(!loaded.some((url) => url.includes('/' + path)), `${path} is in use`);
});

test('the report fonts carry the version and license that the notices name', async () => {
  const fontkit = await import('fontkit');
  const listed = JSON.parse(
    execFileSync(process.execPath, ['tools/third-party-notices.mjs', '--inventory'], {
      cwd: root,
      encoding: 'utf8',
      windowsHide: true,
    }),
  ).find((entry) => entry.name === 'Liberation Sans');
  assert.equal(listed.license, 'OFL-1.1');
  for (const weight of ['Regular', 'Bold']) {
    const { name } = fontkit.create(read(`public/report-fonts/LiberationSans-${weight}.ttf`));
    const version = name.records.version.en.match(/Version ([\d.]+)/)[1];
    assert.match(name.records.license.en, /SIL Open Font License, Version 1\.1/, weight);
    assert.equal(version, listed.version, weight);
  }
});

test('the offline source offer links to the exact release commit without scripts', () => {
  const folder = tempDir('flytimp-source-offer-');
  cpSync(join(root, 'public/legal'), join(folder, 'public/legal'), { recursive: true });
  const commit = 'a'.repeat(40);
  const pkg = (url) =>
    writeFileSync(join(folder, 'package.json'), JSON.stringify({ repository: { url } }));
  pkg('javascript:alert(1)');
  assert.throws(() => stampSourceOffer(folder, commit), /HTTPS/);
  pkg('git+https://example.invalid/fork/console.git');
  assert.throws(() => stampSourceOffer(folder, 'main'), /commit/);
  stampSourceOffer(folder, commit);
  const html = readFileSync(join(folder, 'public/legal/index.html'), 'utf8');
  assert.ok(html.includes('href="https://example.invalid/fork/console/tree/' + commit + '"'));
  assert.doesNotMatch(html, /<script|(?:src|href)="https?:\/\/(?!example\.invalid)/);
  for (const path of ['public/index.html', 'public/customer-portal.html'])
    assert.ok(read(path).toString().includes('href="/legal/index.html"'));
});

function noticeFixture() {
  const folder = tempDir('flytimp-notice-');
  for (const path of ['public', 'package.json', 'package-lock.json'])
    cpSync(join(root, path), join(folder, path), { recursive: true });
  const { packages } = JSON.parse(read('package-lock.json'));
  for (const [path, entry] of Object.entries(packages)) {
    if (!path || entry.dev) continue;
    mkdirSync(join(folder, path), { recursive: true });
    for (const file of readdirSync(join(root, path)))
      if (/^(?:package\.json|licen[cs]e|copying|copyright|notice)/i.test(file))
        cpSync(join(root, path, file), join(folder, path, file));
  }
  cpSync(join(root, 'node_modules/nodemailer/dist'), join(folder, 'node_modules/nodemailer/dist'), {
    recursive: true,
  });
  verifyLicenses(folder);
  return folder;
}
test('a production package cannot disappear from the notices', () => {
  const folder = noticeFixture();
  const file = join(folder, 'public/legal/THIRD-PARTY-NOTICES.txt');
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^npm package express .*\n/m, ''));
  assert.throws(() => verifyLicenses(folder), /THIRD-PARTY-NOTICES/);
});
test('a changed package copyright invalidates the notices', () => {
  const folder = noticeFixture();
  const file = join(folder, 'node_modules/express/LICENSE');
  writeFileSync(file, 'Copyright Example\n' + readFileSync(file, 'utf8'));
  assert.throws(() => verifyLicenses(folder), /THIRD-PARTY-NOTICES/);
});
test('a bundled foreign asset needs an entry', () => {
  const folder = noticeFixture();
  writeFileSync(join(folder, 'public/icons/foreign.svg'), '<svg><!-- Copyright Example --></svg>');
  assert.throws(() => verifyLicenses(folder), /foreign\.svg/);
});

test('copied JavaScript needs a reviewed notice even without a copyright word', () => {
  const folder = noticeFixture();
  const file = join(folder, 'public/foreign.js');
  for (const code of [
    read('node_modules/fontkit/src/utils.js'),
    '/*! © Vendor - MIT License */',
    '// https://github.com/example/project/blob/main/src/file.js',
    'const settings = { https:// Source: https://example.org/utils.js\n  (value) => value.trim() };',
  ]) {
    writeFileSync(file, code);
    assert.throws(() => verifyLicenses(folder), /foreign\.js/);
  }
});

test('release conversion preserves all PDFKit metrics and rejects unreviewed inputs', async () => {
  const { prepareFontNotices } = await import('../tools/release-dependencies.mjs');
  const { pathToFileURL } = await import('node:url');
  const { rmSync } = await import('node:fs');
  const converter = read('node_modules/pdfkit/tools/afm-converter.js').toString();
  const paragraph = converter
    .split('const ADOBE_DISTRIBUTION_NOTICE =')[1]
    .split('function parseAFM')[0];
  const condition = Array.from(paragraph.matchAll(/'([^']*)'/g), (match) => match[1]).join('');
  assert.ok(condition.length > 300);
  assert.ok(
    read('public/legal/notices/adobe-afm.txt').toString().replace(/\s+/g, ' ').includes(condition),
  );
  const folder = tempDir('flytimp-fonts-');
  const js = 'node_modules/pdfkit/js';
  for (const dir of ['standard-fonts', 'data'])
    cpSync(join(root, js, dir), join(folder, js, dir), { recursive: true });
  const modules = join(folder, js, 'standard-fonts');
  const files = readdirSync(modules).filter((name) => name.endsWith('js'));
  assert.equal(files.length, 28);
  assert.throws(() => prepareFontNotices(folder, true), /missing/i);
  prepareFontNotices(folder);
  const first = files.map((name) => readFileSync(join(modules, name), 'utf8'));
  prepareFontNotices(folder);
  prepareFontNotices(folder, true);
  for (const [i, name] of files.entries()) {
    const file = join(modules, name);
    const original = join(root, js, 'standard-fonts', name);
    assert.equal(readFileSync(file, 'utf8'), first[i]);
    const afm = first[i].match(/from ([\w-]+\.afm)/)[1];
    const input = read(js + '/data/' + afm).toString();
    for (const notice of input.match(/^(?:Comment Copyright|Notice ).+/gm))
      assert.ok(first[i].includes(notice));
    const metrics = async (file) => (await import(pathToFileURL(file).href)).default;
    const before = await metrics(original);
    assert.ok(before.glyphWidths.length > 0);
    assert.deepEqual(await metrics(file), before);
  }
  const extra = join(modules, 'Unknown.mjs');
  writeFileSync(extra, '');
  assert.throws(() => prepareFontNotices(folder), /review/i);
  rmSync(extra);
  const file = join(modules, files[0]);
  writeFileSync(file, first[0] + ' ');
  assert.throws(() => prepareFontNotices(folder), /review/i);
  writeFileSync(file, first[0]);
  rmSync(join(folder, js, 'data/ZapfDingbats.afm'));
  assert.throws(() => prepareFontNotices(folder), /review/i);
});

test('release inventory groups upstream decisions and verifies notice files', () => {
  const rows = JSON.parse(
    execFileSync(process.execPath, ['tools/third-party-notices.mjs', '--inventory'], {
      cwd: root,
      encoding: 'utf8',
    }),
  );
  assert.equal(rows.filter((row) => row.scope === 'npm').length, productionPackages(root).length);
  for (const row of rows) {
    assert.ok(
      row.name &&
        row.version &&
        row.license &&
        row.notice &&
        ['closed', 'for decision'].includes(row.state),
    );
    assert.ok(read(row.notice).length);
  }
  assert.equal(
    rows.filter((row) => row.name === 'Zod date and time builder' && row.state === 'closed').length,
    1,
  );
  for (const name of [
    'saslprep',
    'HarfBuzz',
    'ICU',
    'undici-fetch',
    'node-fetch',
    'form-data',
    'Lodash',
    'io.js',
    'Node.js',
  ])
    assert.ok(
      rows.some((row) => row.name === name && row.state === 'closed'),
      name,
    );
  const folder = noticeFixture();
  writeFileSync(join(folder, 'public/legal/notices/upstream-icu.txt'), 'wrong');
  assert.throws(() => verifyLicenses(folder), /upstream-icu/);
});

test('customer reports match without the PDF/A profile and unused standard font modules', async () => {
  const { prepareStagedDependencies } = await import('../tools/release-dependencies.mjs');
  const { rmSync } = await import('node:fs');
  const { pathToFileURL } = await import('node:url');
  const stage = tempDir('flytimp-report-stage-');
  const unused = unusedDependencyFiles(root);
  assert.ok(unused.includes('node_modules/pdfkit/js/data/sRGB_IEC61966_2_1.icc'));
  const copy = (path) => cpSync(join(root, path), join(stage, path), { recursive: true });
  for (const path of [
    'server/customer-report-artifacts.js',
    'public/report-fonts',
    'package.json',
    'package-lock.json',
  ])
    copy(path);
  const { packages } = JSON.parse(read('package-lock.json'));
  for (const [path, entry] of Object.entries(packages))
    if (path && !entry.dev && !path.slice(13).includes('node_modules/')) copy(path);
  prepareStagedDependencies(stage);
  prepareStagedDependencies(stage);
  for (const file of ['pdfkit.js', 'pdfkit.node.mjs']) {
    const { default: PDF } = await import(
      pathToFileURL(join(stage, 'node_modules/pdfkit/js', file)).href
    );
    assert.throws(() => new PDF({ subset: 'PDF/A-1' }), /PDF\/A is not supported/);
  }
  assert.ok(
    !readdirSync(join(stage, 'node_modules/pdfkit/js/data')).some((name) => name.endsWith('.icc')),
  );
  // Probe the minimum in this copy only. Retain the complete Adobe set in actual releases.
  const fonts = join(stage, 'node_modules/pdfkit/js/standard-fonts');
  for (const name of readdirSync(fonts))
    if (name.endsWith('js') && name !== 'Helvetica.cjs') rmSync(join(fonts, name));
  const report = {
    customer: { name: 'Example' },
    brand: 'Example',
    accent: '#234567',
    generatedAt: '2026-07-16T12:00:00Z',
    period: {},
    totals: {},
    semantics: {},
    apps: [],
    devices: [],
    exclusions: [],
    completedChanges: [],
    completed: [],
    inventory: {},
  };
  const original = await import('../server/customer-report-artifacts.js');
  const staged = await import(
    pathToFileURL(join(stage, 'server/customer-report-artifacts.js')).href
  );
  const pdf = await staged.renderCustomerPdf(report);
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.deepEqual(pdf, await original.renderCustomerPdf(report));
});

test('staged PDFKit replaces two helpers without changing any output and rejects drift', async () => {
  const { prepareReviewedCopies, verifyReviewedCopies } =
    await import('../tools/release-dependencies.mjs');
  const { pathToFileURL } = await import('node:url');
  const stage = tempDir('flytimp-pdfkit-');
  // Every dependency of PDFKit, so that the staged copy loads on its own.
  const { packages } = JSON.parse(read('package-lock.json'));
  for (const [path, entry] of Object.entries(packages))
    if (path && !entry.dev && path !== 'node_modules/zod' && !path.slice(13).includes('/node_mod'))
      cpSync(join(root, path), join(stage, path), { recursive: true });
  const folder = (base) => join(base, 'node_modules/pdfkit/js');
  const names = ['pdfkit.js', 'pdfkit.node.mjs'];
  for (const name of names) {
    const file = join(folder(stage), name);
    const before = readFileSync(file, 'utf8');
    writeFileSync(file, before.replace('ellipse(x, y, r1, r2)', 'ellipse(x, y, r1, r3)'));
    assert.throws(() => prepareReviewedCopies(stage), /Review release dependency pdfkit/);
    writeFileSync(file, before);
  }
  prepareReviewedCopies(stage);
  verifyReviewedCopies(stage);
  // The shared maps would still carry the replaced sources.
  for (const name of names)
    assert.ok(unusedDependencyFiles(root).includes(`node_modules/pdfkit/js/${name}.map`), name);

  const pieces = ['\ud800', '\udbff', '\udc00', '\udfff', 'a', '\u00a0', '\u05d0', '😀', '𐀀'];
  const strings = ['', '\u{10ffff}', 'a\ud83d', '\ude00\ud83d'];
  for (const a of pieces) for (const b of pieces) for (const c of pieces) strings.push(a + b + c);
  const helper = (source) =>
    Function(
      source.slice(
        source.search(/^(?:function toCodePoints|const toCodePoints)/m),
        source.indexOf('function saslprep('),
      ) + ';return toCodePoints',
    )();
  const outcome = (run) => {
    try {
      return run();
    } catch (error) {
      return error.name + ': ' + error.message;
    }
  };
  const render = async (PDF, draw) => {
    const doc = new PDF({ compress: false, info: { CreationDate: new Date(0) } });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    const ended = new Promise((resolve) => doc.on('end', resolve));
    draw(doc);
    doc.end();
    await ended;
    return Buffer.concat(chunks).toString('latin1');
  };
  for (const name of names) {
    const source = (base) => readFileSync(join(folder(base), name), 'utf8');
    assert.ok(!source(stage).includes('sourceMappingURL'), name);
    const load = async (base) =>
      (await import(pathToFileURL(join(folder(base), name)).href)).default;
    const Original = await load(root),
      Staged = await load(stage);
    const before = helper(source(root)),
      after = helper(source(stage));
    for (const text of strings) {
      assert.deepEqual(after(text), before(text), JSON.stringify(text));
      const open = (PDF) => outcome(() => !!new PDF({ pdfVersion: '1.7ext3', userPassword: text }));
      if (text.length < 5) assert.equal(open(Staged), open(Original), JSON.stringify(text));
    }
    const shapes = [
      (doc) => doc.ellipse(100, 100, 40, 20).stroke(),
      (doc) => doc.ellipse(100, 100, 40).stroke(),
      (doc) => doc.ellipse(100, 100, 40, null).stroke(),
      (doc) => doc.ellipse(100, 100, 40, 0).stroke(),
      (doc) => doc.ellipse(0, 0, 0, 0).stroke(),
      (doc) => doc.ellipse(-12.345, 67.891, 0.333, 1234.5678).fill('#234567'),
      // The order of the additions decides the last printed digit.
      (doc) => doc.ellipse(10.0000005, 20, 50, 25).stroke(),
      (doc) => doc.circle(10.0000005, 20, 50).stroke(),
      (doc) => {
        for (let i = 1; i <= 2000; i++)
          doc.ellipse(i * 0.3700005, i / 7, i * 0.0100005, (i % 90) / 3).stroke();
      },
      (doc) => doc.circle(72.5, 310.25, 2).fill('#234567'),
      (doc) => doc.circle(100, 100, 30).dash(3).stroke(),
      (doc) => doc.circle(100, 100, 30).clip().rect(80, 80, 40, 40).fill(),
      (doc) => assert.equal(doc.ellipse(1, 2, 3, 4), doc),
    ];
    for (const [index, draw] of shapes.entries())
      assert.equal(await render(Staged, draw), await render(Original, draw), `${name} ${index}`);
    assert.match(await render(Staged, shapes[0]), /\bc\n/);
  }
});

test('staged Zod entry point matches the installed validators and rejects drift', async () => {
  const { prepareReviewedCopies, verifyReviewedCopies } =
    await import('../tools/release-dependencies.mjs');
  const { pathToFileURL } = await import('node:url');
  const { rmSync } = await import('node:fs');
  const stage = tempDir('flytimp-zod-');
  const dir = join(stage, 'node_modules/zod');
  cpSync(join(root, 'node_modules/zod'), dir, { recursive: true });
  const source = join(dir, 'v3/types.js');
  const before = readFileSync(source, 'utf8');
  writeFileSync(source, before + ' ');
  assert.throws(() => prepareReviewedCopies(stage), /review/i);
  writeFileSync(source, before);
  prepareReviewedCopies(stage);
  const first = readFileSync(source);
  prepareReviewedCopies(stage);
  assert.deepEqual(readFileSync(source), first);
  verifyReviewedCopies(stage);
  assert.deepEqual(readdirSync(dir).sort(), [
    'LICENSE',
    'README.md',
    'index.js',
    'package.json',
    'v3',
  ]);
  assert.ok(
    first.includes('thekevinscott.com') && first.includes('3143231') && first.includes('FLYTIMP'),
  );
  const { z: original } = await import('zod');
  const { z: shipped } = await import(pathToFileURL(join(dir, 'index.js')).href);
  const outcome = (schema, value) => {
    const result = schema.safeParse(value);
    return result.success
      ? result.data
      : { name: result.error.name, message: result.error.message, issues: result.error.issues };
  };
  for (const value of [
    'a@example.org',
    'user+tag@example.com',
    'A.B@sub.example.net',
    'bad',
    'a@',
    '@example.org',
    'a..b@example.org',
    ' a@example.org',
  ])
    assert.deepEqual(
      outcome(shipped.string().email(), value),
      outcome(original.string().email(), value),
    );
  const inputs = [
    '+//A',
    'A+==',
    'Zm8=',
    'Zm9v',
    'AA=A',
    '====',
    'AA-_',
    'AA😀',
    'A A=',
    'AA\t=',
    'AA\r\n',
    'AAA\n',
    'AA==\n',
    'ÆAAA',
  ];
  for (let size = 0; size <= 12; size++)
    for (let pad = 0; pad <= size; pad++) inputs.push('A'.repeat(size - pad) + '='.repeat(pad));
  for (const value of inputs)
    assert.deepEqual(
      outcome(shipped.string().base64(), value),
      outcome(original.string().base64(), value),
      JSON.stringify(value),
    );
  const probe = `import {z} from 'zod'; const check=z.string().base64();console.log(JSON.stringify(['A'.repeat(65536),'A'.repeat(65535)+'!'].map(x=>check.safeParse(x).success)))`;
  const long = (base) =>
    execFileSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: base,
      timeout: 60000,
      encoding: 'utf8',
    });
  assert.equal(long(stage), long(root));
  const numbers = [
    0,
    -0,
    1,
    -1,
    2,
    -3,
    0.1,
    0.3,
    0.30000000000000004,
    1e-7,
    3e-7,
    1.2e-8,
    1e21,
    1.234e25,
    Number.MIN_VALUE,
    Number.MAX_VALUE,
    Infinity,
    -Infinity,
    NaN,
  ];
  let seed = 32791;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const pairs = numbers.flatMap((x) => numbers.map((y) => [x, y]));
  for (let i = 0; i < 1000; i++)
    pairs.push([
      (random() - 0.5) * 10 ** (Math.floor(random() * 60) - 30),
      (random() - 0.5) * 10 ** (Math.floor(random() * 60) - 30),
    ]);
  for (const [x, y] of pairs)
    assert.deepEqual(
      outcome(shipped.number().multipleOf(y), x),
      outcome(original.number().multipleOf(y), x),
      String(x) + ' step ' + y,
    );
  for (const [x, y] of [
    [1e-7, 1e-7],
    [3e-7, 1e-7],
    [0.30000000000000004, 0.1],
  ])
    assert.equal(shipped.number().step(y).safeParse(x).success, false);
  const extra = join(stage, 'extra.js');
  for (const code of ["import '", "require('", "export * from '", "import('"]) {
    writeFileSync(extra, code + 'zod/v4' + "'");
    assert.throws(() => verifyReviewedCopies(stage), /zod/i);
  }
  rmSync(extra);
  writeFileSync(join(stage, 'extra.map'), JSON.stringify({ sourcesContent: [before] }));
  assert.throws(() => verifyReviewedCopies(stage), /obsolete/i);
});
