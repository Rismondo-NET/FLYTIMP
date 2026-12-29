import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { consoleFormatSource } from './browser-source.js';
import { Attention } from '../server/attention.js';
import { fixture, clock, now, at } from './content-delivery-fixture.js';
import { desiredSnapshotFixture } from './desired-configuration-fixture.js';

for (const source of [
  'profile',
  'publication',
  'transition',
  'supersedence',
  'snapshot',
  'unknown-type',
])
  test(`F3 superseded unassigned target stays delivering through local ${source} evidence`, async (t) => {
    const f = fixture(t);
    f.recipe('r');
    f.recipe('r1');
    const target = f.pub('target', 'r', 1);
    const plain = f.pub('plain', 'r', 2);
    f.pub('head', 'r', 3);
    const dependent = f.pub('dependent', 'r1', 1);
    f.inventory(
      f.store
        .all('publication')
        .map((p) => ({ id: p.appId, assignmentKnown: true, assigned: false })),
    );
    const rows = () => f.model.view(f.tenant).rows;
    assert.equal(rows().find((r) => r.publicationId === target.id).delivering, false);
    const dependencies = [{ appId: target.appId, mode: 'autoInstall' }];
    if (source === 'profile')
      f.store.put('profileDependencies', {
        id: 'customer:r1',
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        recipeId: 'r1',
        enabled: true,
        dependencies,
      });
    if (source === 'publication')
      f.store.put('publication', {
        ...dependent,
        dependencyConfiguration: { directoryId: f.tenant.directoryId, enabled: true, dependencies },
      });
    if (source === 'supersedence')
      f.store.put('publication', { ...dependent, handover: { supersedes: target.appId } });
    const relationship = {
      targetId: target.appId,
      '@odata.type':
        source === 'unknown-type'
          ? '#unknown.relationship'
          : '#microsoft.graph.mobileAppDependency',
      dependencyType: 'autoInstall',
    };
    if (['transition', 'unknown-type'].includes(source))
      f.store.put('versionTransition', {
        id: 'transition',
        tenantId: f.tenant.id,
        directoryId: f.tenant.directoryId,
        sourceAppId: dependent.appId,
        targetAppId: 'successor',
        status: 'completed',
        steps: [
          {
            kind: 'relationships',
            appId: dependent.appId,
            status: 'completed',
            before: [],
            desired: [relationship],
          },
        ],
      });
    if (source === 'snapshot')
      await desiredSnapshotFixture(t, f, { now })(dependent.appId, [relationship]);
    assert.equal(rows().find((r) => r.publicationId === target.id).delivering, true);
    assert.equal(rows().find((r) => r.publicationId === plain.id).delivering, false);
    assert.equal(f.model.view(f.tenant).counts.attention, 3);
    // Recipe-scoped reads must still see relationships from another profile.
    assert.equal(
      f.model.view(f.tenant, 'r').rows.find((r) => r.publicationId === target.id).delivering,
      true,
    );
  });

test('F8 assignment snapshot uses the existing 24-hour reporting freshness boundary', (t) => {
  const f = fixture(t);
  f.recipe('r');
  const old = f.pub('old', 'r', 1);
  f.pub('head', 'r', 2);
  for (const [age, delivering] of [
    [86400000 - 1, false],
    [86400000, false],
    [86400000 + 1, true],
  ]) {
    f.inventory([{ id: old.appId, assignmentKnown: true, assigned: false }], {
      checkedAt: new Date(clock - age).toISOString(),
    });
    assert.equal(
      f.model.view(f.tenant).rows.find((r) => r.publicationId === old.id).delivering,
      delivering,
    );
  }
  for (const checkedAt of [undefined, 'invalid', new Date(clock + 300001).toISOString()]) {
    f.inventory([{ id: old.appId, assignmentKnown: true, assigned: false }], { checkedAt });
    assert.equal(
      f.model.view(f.tenant).rows.find((r) => r.publicationId === old.id).delivering,
      true,
    );
  }
});

test('91 assessments with handovers retain all refresh-plan rows and count only one-hop delivering changes', (t) => {
  const f = fixture(t),
    apps = [];
  let supersededBehind = 23;
  for (let r = 0; r < 13; r++) {
    f.recipe('r' + r);
    for (let v = 0; v < 7; v++) {
      const pub = f.pub(
        `${r}-${v}`,
        'r' + r,
        v,
        v ? { handover: { supersedes: `app-${r}-${v - 1}` } } : {},
      );
      apps.push({ id: pub.appId, assigned: v === 6, assignmentKnown: true });
      if (v < 6 && supersededBehind-- <= 0) {
        const row = f.store.get('contentAssessment', pub.id);
        f.store.put('contentAssessment', { ...row, state: 'current', reasons: [] });
      }
    }
  }
  f.inventory(apps);
  const rows = f.model.rows(f.tenant),
    view = f.model.view(f.tenant);
  assert.equal(rows.length, 91);
  assert.equal(rows.filter((r) => r.state === 'behind').length, 36);
  assert.equal(
    rows.some((r) => 'delivering' in r),
    false,
  );
  assert.equal(view.rows.filter((r) => r.delivering).length, 26);
  assert.equal(view.rows.filter((r) => r.state === 'behind' && r.delivering).length, 16);
  assert.equal(view.counts.attention, 16);
  const attention = new Attention(f.store, { contentRefresh: f.model, now });
  const items = attention.forTenant(f.tenant.id);
  assert.equal(items.filter((item) => item.kind === 'contentRefresh').length, 1);
  assert.equal(
    items.find((item) => item.kind === 'contentRefresh').detail,
    '16 publications across 13 applications have older detection or update eligibility logic.',
  );
  assert.equal(attention.summary(items).total, items.length);
  assert.equal(
    attention.forUser({ role: 'admin' }).items.find((item) => item.kind === 'contentRefresh')
      .detail,
    '16 publications across 13 applications have older detection or update eligibility logic.',
  );
});

test('delivery scope keeps separate heads, reviewed assignment sources, assigned and unknown inventory', (t) => {
  const f = fixture(t);
  f.recipe('r');
  const pubs = [
    f.pub('empty', 'r', 1),
    f.pub('source', 'r', 2),
    f.pub('assigned', 'r', 3),
    f.pub('unknown', 'r', 4),
    f.pub('missing', 'r', 5),
    f.pub('legacy', 'r', 6),
    f.pub('install-head', 'r', 7),
    f.pub('update-source', 'r', 8, { updatesOnly: true }),
    f.pub('update-head', 'r', 9, { updatesOnly: true }),
  ];
  f.store.put('subscription', {
    id: 'customer:r',
    tenantId: f.tenant.id,
    recipeId: 'r',
    inheritanceSources: { install: 'source', update: 'update-source' },
  });
  f.inventory(
    pubs
      .filter((p) => p.id !== 'missing')
      .map((p) => ({
        id: p.appId,
        assigned: p.id === 'assigned',
        ...(p.id === 'legacy' ? {} : { assignmentKnown: p.id !== 'unknown' }),
      })),
  );
  const delivering = () =>
    Object.fromEntries(f.model.view(f.tenant).rows.map((r) => [r.publicationId, r.delivering]));
  assert.deepEqual(delivering(), {
    empty: false,
    source: true,
    assigned: true,
    unknown: true,
    missing: true,
    legacy: true,
    'install-head': true,
    'update-source': true,
    'update-head': true,
  });
  f.store.put('subscription', {
    id: 'customer:r',
    tenantId: f.tenant.id,
    recipeId: 'r',
    inheritFromPublicationId: 'source',
  });
  assert.equal(delivering().source, true);
  for (const extra of [{ directoryId: 'other' }, { complete: false }]) {
    f.inventory([], extra);
    assert.ok(Object.values(delivering()).every(Boolean));
  }
  f.store.remove('inventory', f.tenant.id);
  assert.ok(Object.values(delivering()).every(Boolean));
  f.inventory(pubs.map((p) => ({ id: p.appId, assignmentKnown: true, assigned: false })));
  f.pub('unassessed-head', 'r', 10);
  f.store.remove('contentAssessment', 'unassessed-head');
  assert.equal(delivering()['install-head'], false);
  assert.equal(delivering()['update-head'], true);
  assert.equal(f.model.view(f.tenant).counts.awaitingAssessment, 1);
});

const ui = readFileSync('public/update-health-ui.js', 'utf8');
const revisionsUi = readFileSync('public/package-revisions-ui.js', 'utf8');
const escape = (v) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('"', '&quot;');
test('inactive behind rows are collapsed and absent from default bulk actions and mixed preview submission', async () => {
  const rows = ['active', 'inactive', 'second'].map((id) => ({
    publicationId: id,
    recipeId: id,
    application: id,
    version: '2',
    kind: 'Install',
    state: 'behind',
    reasons: ['detection'],
    unknown: [],
    changed: 'Detection changed.',
    since: at,
    expectedBuildId: 'build-' + id,
    delivering: id !== 'inactive',
  }));
  const nodes = new Map(),
    calls = [];
  const node = (id) => {
    if (!nodes.has(id)) nodes.set(id, { isConnected: true, disabled: false });
    return nodes.get(id);
  };
  const c = vm.createContext({
    state: { contentRefresh: { rows, mode: 'approve-first' } },
    currentUser: { role: 'operator' },
    tenantId: 'customer',
    esc: escape,
    applicationHref: (id) => '#application/' + id,
    date: (v) => v,
    $: node,
    perform: (fn) => fn(),
    modalCheckpoint: () => () => true,
    closeModal() {},
    refresh: async () => {},
    crypto: { randomUUID: () => 'request' },
    document: {
      querySelectorAll: (selector) =>
        selector === '[data-content-refresh-build]'
          ? [{ checked: true, dataset: { contentRefreshBuild: 'build-active' } }]
          : [],
    },
    modal: (html) => {
      c.html = html;
    },
    api: async (path, method, body) => {
      calls.push({ path, body });
      if (path.endsWith('bulk-preview'))
        return {
          results: [
            {
              buildId: 'build-active',
              preview: {
                application: 'active',
                version: '2',
                fingerprint: 'review',
                publications: ['active', 'inactive'].map((id) => ({
                  publicationId: id,
                  kind: 'Install',
                  reasons: ['detection'],
                  delivering: id === 'active',
                  error: null,
                })),
              },
            },
          ],
        };
      return { results: [] };
    },
  });
  vm.runInContext(consoleFormatSource + ui + '\n' + revisionsUi, c);
  const html = c.contentRefreshMarkup();
  assert.match(html, /2 publications across 2 applications/);
  assert.match(
    html,
    /<details[^>]*><summary>Not delivered to devices; no refresh needed\.<\/summary>/,
  );
  assert.doesNotMatch(html, /data-content-refresh-build="build-inactive"/);
  c.bindContentRefresh();
  await node('#content-refresh-bulk').onclick();
  assert.deepEqual(Array.from(calls[0].body.buildIds), ['build-active', 'build-second']);
  assert.match(c.html, /Packages.*Publish rebuilt package/);
  await node('#content-bulk-submit').onclick();
  assert.deepEqual(Array.from(calls[1].body.reviews[0].decision.publicationIds), ['active']);
  rows[1].state = 'unknown';
  rows[1].reasons = [];
  const unknownHtml = c.contentRefreshMarkup();
  assert.match(unknownHtml, /2 publications across 2 applications behind<\/p>/);
  assert.match(
    unknownHtml,
    /<summary>Not delivered to devices; no refresh needed\.<\/summary>.*inactive/s,
  );
});
