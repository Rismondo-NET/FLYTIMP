import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { DOMParser } from '@xmldom/xmldom';
import { sourceIssuePresentation } from '../server/source-issues.js';
import { consoleBadgeSource, consoleFormatSource } from './browser-source.js';

const read = (name) => readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const recipe = JSON.parse(readFileSync('catalog/recipes.json', 'utf8'))[0];
const checkedAt = '2026-10-23T12:00:00Z';
const message =
  'The source lists version 2.0, but its installer reports 1.0 (file name setup<old>.exe). FLYTIMP did not publish it. This clears when the source lists a matching installer.';
const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
const dom = (html) =>
  new DOMParser().parseFromString(
    `<root>${html.replaceAll(' autofocus', ' autofocus=""')}</root>`,
    'text/xml',
  ).documentElement;
const paragraphs = (document, className) =>
  Array.from(document.getElementsByTagName('p')).filter((node) =>
    (node.getAttribute('class') || '').split(/\s+/).includes(className),
  );

function fixture() {
  const nodes = new Map();
  const context = {
    tenantId: 'customer',
    currentUser: { role: 'viewer' },
    state: {
      tenant: { name: 'Customer' },
      recipe: [{ ...recipe, id: 'profile' }],
      release: [],
      build: [],
      publication: [],
      subscription: [],
    },
    date: (value) => value,
    esc,
    profileLabel: (value) => value.name,
    installationPlanMarkup: () => '',
    installationContextRecovery: () => '',
    bindInstallationContextRecovery() {},
    closeModal() {},
    $: (selector) => {
      if (!nodes.has(selector)) nodes.set(selector, {});
      return nodes.get(selector);
    },
    modalCheckpoint: () => () => true,
    modal: (html) => (context.html = html),
    scoped: async () => context.issue,
    applicationDeviceStatus: () => null,
    applicationContextInventory: () => '',
    applicationContentStatus: () => '',
    recipeReadiness: () => '',
  };
  runInNewContext(read('home-ui.js') + '\n' + read('app-library-ui.js'), context);
  runInNewContext(
    consoleBadgeSource + '\n' + consoleFormatSource + read('application-page-ui.js'),
    context,
  );
  runInNewContext(read('delivery-ui.js'), context);
  return context;
}

const issue = {
  class: 'upstream-content',
  code: 'INSTALLER_VERSION_MISMATCH',
  message,
  firstSeenAt: checkedAt,
  checksContinue: true,
};
const item = {
  kind: 'source-issue',
  recipeId: 'profile',
  severity: 'warning',
  title: 'Source content could not be verified',
  sourceIssue: issue,
  detail:
    'The installer reports a different version from the one the publisher lists, so it was blocked from publishing. A package built from a matching installer clears this alert.',
};

test('Home shows the plain installer mismatch explanation instead of source outage guidance', () => {
  const c = fixture();
  const document = dom(c.attentionWorklistMarkup([item], false));
  assert.ok(
    paragraphs(document, 'home-worklist-context').some((p) => p.textContent === item.detail),
  );
  assert.equal(document.getElementsByTagName('old').length, 0);
  assert.doesNotMatch(document.textContent, /keeps retrying|clears this when a check succeeds/);
});

test('Applications renders the same mismatch explanation in its attention panel', () => {
  const c = fixture();
  c.items = [item];
  runInNewContext('attentionData = { scope: tenantId, items }', c);
  const document = dom(c.applicationOverview(c.state.recipe[0], { mode: 'off' }));
  assert.deepEqual(
    paragraphs(document, 'attention-detail').map((p) => p.textContent),
    [item.detail],
  );
  assert.equal(document.getElementsByTagName('old').length, 0);
  assert.doesNotMatch(document.textContent, /keeps retrying|clears this when a check succeeds/);
});

test('source review explains the publishing block once without generic clearing guidance', async () => {
  const c = fixture();
  c.issue = { ...issue, ...sourceIssuePresentation(issue) };
  await c.showSourceIssue('profile');
  const document = dom(c.html);
  assert.equal(document.textContent.split(c.issue.summary).length - 1, 1);
  assert.equal(document.getElementsByTagName('old').length, 0);
  assert.doesNotMatch(document.textContent, /keeps retrying|clears this when a check succeeds/);
});

for (const verdict of ['suspect', 'mismatch'])
  test(`package details show escaped ${verdict} evidence without changing build actions`, () => {
    const c = fixture();
    const build = {
      id: 'build',
      recipe,
      release: { version: '2.0', type: 'exe', architecture: 'x64' },
      createdAt: checkedAt,
      installerVersionEvidence: {
        declared: '2.0<declared>',
        embedded: {
          FileVersion: '1.0<file>',
          ProductVersion: '1.1<product>',
          IdentityVersion: '1.2<identity>',
        },
        fileName: 'setup<old>.exe',
        verdict,
        checkedAt,
      },
    };
    const document = dom(c.buildDetailMarkup(build));
    const evidence = paragraphs(document, 'notice').find((p) =>
      p.textContent.startsWith('Installer version'),
    );
    assert.ok(evidence, 'Installer evidence is visible outside technical details');
    assert.equal(
      evidence.textContent,
      `Installer version ${verdict === 'suspect' ? 'warning' : 'mismatch'}: The source lists version 2.0<declared>. The installer reports version 1.0<file>, 1.1<product>, 1.2<identity> (file name setup<old>.exe).`,
    );
    assert.doesNotMatch(evidence.textContent, /FileVersion|ProductVersion|IdentityVersion/);
    assert.match(document.getElementsByTagName('pre')[0].textContent, /FileVersion/);
    assert.equal(evidence.getElementsByTagName('*').length, 0);
    // A package holds its scripts as they were entered, so a viewer gets no download.
    assert.doesNotMatch(document.textContent, /Download package/);
    c.currentUser.role = 'operator';
    assert.match(dom(c.buildDetailMarkup(build)).textContent, /Download package/);
    if (verdict === 'suspect')
      assert.doesNotMatch(document.textContent, /did not publish|blocked/i);
  });

test('historical, matching and unavailable packages do not show a warning', () => {
  const c = fixture();
  for (const verdict of [undefined, 'ok', 'unavailable']) {
    const html = c.buildDetailMarkup({
      id: 'build',
      recipe,
      release: { version: '2.0' },
      installerVersionEvidence: verdict
        ? { declared: '2.0', embedded: {}, fileName: 'setup.exe', verdict, checkedAt }
        : undefined,
    });
    assert.doesNotMatch(html, /Installer version warning|Installer version mismatch/);
  }
});

test('job error rendering preserves the mismatch sentence verbatim', () => {
  const job = { status: 'failed', code: 'INSTALLER_VERSION_MISMATCH', error: message };
  assert.equal(
    runInNewContext(consoleFormatSource + read('job-ui.js') + '\njobErrorMessage(job)', { job }),
    message,
  );
});
