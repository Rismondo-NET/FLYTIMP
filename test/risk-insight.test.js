import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Store } from '../server/store.js';
import {
  RiskInsight,
  kevIndex,
  eolStatus,
  applicableCves,
  parseNvd,
  productKey,
} from '../server/risk-insight.js';
import { tempDir } from './temp.js';
import { Notifications } from '../server/notifications.js';
import { cachedRiskFindings } from '../server/cached-risk-findings.js';
import { reportRiskSummary } from '../server/customer-report-risk.js';

const now = Date.parse('2026-09-14T12:00:00Z');
const kevFeed = {
  dateReleased: '2026-09-13',
  vulnerabilities: [
    {
      cveID: 'CVE-2026-111',
      vendorProject: 'Google',
      product: 'Chrome',
      vulnerabilityName: 'Sandbox escape',
      dateAdded: '2026-09-01',
      dueDate: '2026-09-22',
      knownRansomwareCampaignUse: 'Known',
    },
  ],
};
const nvdFeed = {
  vulnerabilities: [
    {
      cve: {
        id: 'CVE-2026-222',
        published: '2026-08-01',
        metrics: { cvssMetricV31: [{ cvssData: { baseScore: 9.8, baseSeverity: 'CRITICAL' } }] },
        descriptions: [{ lang: 'en', value: 'Heap overflow' }],
        configurations: [
          {
            nodes: [
              {
                cpeMatch: [
                  {
                    vulnerable: true,
                    criteria: 'cpe:2.3:a:google:chrome:*:*:*:*:*:*:*:*',
                    versionEndExcluding: '141.0',
                  },
                ],
              },
            ],
          },
        ],
      },
    },
    {
      cve: {
        id: 'CVE-2026-333',
        published: '2026-08-02',
        metrics: { cvssMetricV31: [{ cvssData: { baseScore: 5.4, baseSeverity: 'MEDIUM' } }] },
        descriptions: [{ lang: 'en', value: 'Spoofing' }],
        configurations: [
          {
            nodes: [
              {
                cpeMatch: [
                  {
                    vulnerable: true,
                    criteria: 'cpe:2.3:a:google:chrome:*:*:*:*:*:*:*:*',
                    versionStartIncluding: '200.0',
                  },
                ],
              },
            ],
          },
        ],
      },
    },
  ],
};
const eolFeed = {
  result: {
    releases: [
      { name: '140', eolFrom: '2026-08-01' },
      { name: '141', eolFrom: '2026-12-01' },
    ],
  },
};

test('explicitly clearing the NVD key reports none and stops sending its header', async () => {
  const f = fixture();
  try {
    f.risk.save({ enabled: true, nvdApiKey: 'saved-key' }, 'admin');
    const headers = [];
    f.risk.fetch = async (url, options) => {
      if (url.includes('services.nvd')) headers.push(options.headers);
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            totalResults: 0,
            startIndex: 0,
            resultsPerPage: 0,
            vulnerabilities: [],
          }),
      };
    };
    await f.risk.refresh({ force: true });
    assert.equal(headers[0].apiKey, 'saved-key');
    assert.equal(f.risk.save({ enabled: true, nvdApiKey: '' }, 'admin').nvdApiKey, 'none');
    await f.risk.refresh({ force: true });
    assert.equal(headers[1].apiKey, undefined);
  } finally {
    f.store.close();
  }
});

function fixture({ responses = {} } = {}) {
  let clock = now;
  const sleeps = [];
  const store = new Store(join(tempDir('factory-risk-'), 'db.sqlite'), { now: () => clock });
  store.put('tenant', { id: 'a', name: 'Customer A', directoryId: 'dir' });
  const recipe = store.put('recipe', {
    id: 'chrome',
    tenantId: 'a',
    evergreenName: 'GoogleChrome',
    name: 'Google Chrome (x64)',
    publisher: 'Google',
    profileName: 'Default',
  });
  store.put('recipe', {
    id: 'inhouse',
    tenantId: 'a',
    evergreenName: 'OrderTool',
    name: 'Order tool',
    publisher: 'Contoso',
    profileName: 'Default',
  });
  store.put('publication', {
    id: 'p1',
    tenantId: 'a',
    recipeId: 'chrome',
    appId: 'app-1',
    version: '140.0.5',
    createdAt: '2026-09-01T00:00:00Z',
  });
  store.put('release', {
    id: 'a:chrome',
    tenantId: 'a',
    recipeId: 'chrome',
    version: '141.0.9',
    checkedAt: '2026-09-14T00:00:00Z',
  });
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const body = Object.entries(responses).find(([part]) => url.includes(part))?.[1];
    if (!body)
      return {
        ok: false,
        status: 404,
        async text() {
          return '';
        },
      };
    if (body instanceof Error) throw body;
    const value = url.includes('services.nvd.nist.gov')
      ? {
          startIndex: 0,
          resultsPerPage: body.vulnerabilities.length,
          totalResults: body.vulnerabilities.length,
          ...body,
        }
      : body;
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify(value);
      },
    };
  };
  const map = {
    'google|chrome': {
      label: 'Google Chrome',
      eol: 'chrome',
      cpe: 'cpe:2.3:a:google:chrome',
      kev: [['Google', 'Chrome']],
    },
  };
  return {
    store,
    recipe,
    calls,
    sleeps,
    risk: new RiskInsight(store, {
      fetch,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      map,
    }),
  };
}

test('global mappings yield to customer overrides and findings preserve observed device counts', async (t) => {
  const f = fixture({
    responses: { known_exploited: kevFeed, 'services.nvd': nvdFeed, endoflife: eolFeed },
  });
  t.after(() => f.store.close());
  const tenant = f.store.get('tenant', 'a');
  const key = productKey(f.recipe.publisher, f.recipe.name);
  f.risk.saveGlobalMapping(
    {
      key,
      expectedUpdatedAt: null,
      identity: { label: 'MSP identity', eol: 'chrome' },
      confirm: true,
    },
    'admin',
  );
  assert.equal(f.risk.identity(f.recipe).mappingSource, 'global');
  f.risk.saveMapping(
    tenant,
    {
      key,
      expectedDirectoryId: tenant.directoryId,
      expectedUpdatedAt: null,
      identity: { label: 'Customer identity', eol: 'chrome' },
      confirm: true,
    },
    'admin',
  );
  assert.equal(f.risk.identity(f.recipe).mappingSource, 'customer');
  f.store.put('softwareDiscoverySnapshot', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    checkedAt: new Date(now).toISOString(),
    apps: [
      { name: f.recipe.name, publisher: f.recipe.publisher, version: '140.0.5', deviceCount: 42 },
    ],
  });
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();
  const finding = f.risk.findings(tenant.id).find((row) => row.version === '140.0.5');
  assert.equal(finding.deviceCount, 42);
  assert.equal(finding.severity, 'critical');
  const reconnected = { ...tenant, directoryId: 'new-directory' };
  f.store.put('tenant', reconnected);
  assert.notEqual(
    f.risk.findings(tenant.id).find((row) => row.version === finding.version).id,
    finding.id,
  );
  assert.throws(() => f.risk.remediationFinding(reconnected, finding.id), { status: 404 });
  f.store.put('tenant', tenant);
  const notifications = new Notifications(f.store, {}, Buffer.alloc(32), { now: f.store.now });
  notifications.riskInsight = f.risk;
  notifications.config = () => ({
    enabled: true,
    events: ['risk.finding'],
    digest: { enabled: false },
    destinations: [],
  });
  notifications.observeRisk(tenant, notifications.config());
  notifications.riskObservations.clear();
  notifications.observeRisk(tenant, notifications.config());
  assert.equal(
    f.store.all('notificationEvent', tenant.id).filter((row) => row.type === 'risk.finding').length,
    1,
  );
});

test('remediation links an installed version to the customer profile of a different packaged version', async (t) => {
  const f = fixture({ responses: { 'services.nvd': nvdFeed } });
  t.after(() => f.store.close());
  const tenant = f.store.get('tenant', 'a');
  const publication = f.store.put('publication', {
    ...f.store.get('publication', 'p1', tenant.id),
    directoryId: tenant.directoryId,
    version: '140.0.7',
  });
  f.store.put('softwareDiscoverySnapshot', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    checkedAt: new Date(now).toISOString(),
    apps: [{ name: 'Chrome 140.0.5', publisher: 'Google', version: '140.0.5' }],
  });
  const rollout = f.store.put('rollout', {
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: f.recipe.id,
    publicationId: publication.id,
    appId: publication.appId,
    version: publication.version,
    status: 'active',
    createdAt: new Date(now).toISOString(),
    rings: [{ status: 'pending', delayHours: 0, requireApproval: true }],
  });
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();
  const observed = f.risk.findings(tenant.id).find((row) => row.version === '140.0.5');
  assert.equal(observed.recipeId, f.recipe.id);
  assert.equal(observed.vendorVersion, '141.0.9');
  assert.equal(observed.behind, true);
  const finding = f.risk.remediationFinding(tenant, observed.id);
  assert.equal(f.risk.ringChoices(tenant, finding)[0].rolloutId, rollout.id);
});

test('ring approvals exclude publications and rollouts from before reconnection', (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  const tenant = f.store.put('tenant', {
    ...f.store.get('tenant', 'a'),
    directoryChangedAt: '2026-09-10T00:00:00Z',
  });
  const matching = { tenantId: tenant.id, recipeId: f.recipe.id, version: '141.0' };
  const scope = (before) => (before ? '2026-09-09T00:00:00Z' : '2026-09-11T00:00:00Z');
  for (const [id, oldPub, oldRollout] of [
    ['old-publication', true, false],
    ['old-rollout', false, true],
    ['current-directory', false, false],
  ]) {
    const pub = f.store.put('publication', { ...matching, appId: id, createdAt: scope(oldPub) });
    f.store.put('rollout', {
      ...matching,
      id,
      appId: pub.appId,
      publicationId: pub.id,
      status: 'active',
      createdAt: scope(oldRollout),
      rings: [{ status: 'pending', delayHours: 0, requireApproval: true }],
    });
  }
  const choices = f.risk.ringChoices(tenant, { recipeId: f.recipe.id, version: '140.0' });
  assert.deepEqual(
    choices.map((row) => row.rolloutId),
    ['current-directory'],
  );
});

test('risk links use the default product profile and reject foreign or different product links', (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  const tenant = f.store.get('tenant', 'a');
  const pilot = f.store.put('recipe', {
    ...f.recipe,
    id: 'chrome-pilot',
    profileName: 'Pilot',
    isDefaultProfile: false,
  });
  const foreign = f.store.put('tenant', { id: 'b', directoryId: 'other-directory' });
  f.store.put('recipe', {
    ...f.recipe,
    tenantId: foreign.id,
    id: 'foreign-chrome',
    isDefaultProfile: true,
  });
  f.store.put('recipe', {
    tenantId: foreign.id,
    id: 'foreign-only',
    name: 'Foreign product',
    publisher: 'Vendor',
    evergreenName: 'ForeignFixture',
  });
  f.store.put('softwareDiscoverySnapshot', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    checkedAt: new Date(now).toISOString(),
    apps: [
      { name: f.recipe.name, publisher: 'Google', version: '140.0.6' },
      { name: 'Chrome', publisher: 'Google', version: '140.0.7', recipeId: 'foreign-chrome' },
      { name: 'Chrome', publisher: 'Google', version: '140.0.8', recipeId: pilot.id },
      { name: 'Foreign product', publisher: 'Vendor', version: '1.0', recipeId: 'foreign-only' },
      { name: 'Unrelated product', publisher: 'Contoso', version: '2.0', recipeId: 'inhouse' },
    ],
  });
  const rows = f.risk.findings(tenant.id);
  const linked = (version) => rows.find((row) => row.version === version).recipeId;
  assert.equal(linked('140.0.6'), f.recipe.id, 'exact name prefers the default profile');
  assert.equal(linked('140.0.7'), f.recipe.id, 'catalogue alias chooses an owned profile');
  assert.equal(linked('140.0.8'), pilot.id, 'a valid explicitly linked profile takes precedence');
  assert.equal(linked('1.0'), null, 'a profile belonging to another customer is not linked');
  assert.equal(linked('2.0'), null, 'a profile for a different product is not linked');
});

test('Intune findings keep customer bindings for renamed apps and named profiles', async (t) => {
  const f = fixture({ responses: { 'services.nvd': nvdFeed } });
  t.after(() => f.store.close());
  const tenant = f.store.get('tenant', 'a');
  const pilot = f.store.put('recipe', {
    ...f.recipe,
    id: 'chrome-pilot',
    profileName: 'Pilot',
    isDefaultProfile: false,
  });
  f.store.put('release', {
    ...f.store.get('release', `${tenant.id}:${f.recipe.id}`, tenant.id),
    id: `${tenant.id}:${pilot.id}`,
    recipeId: pilot.id,
  });
  const foreign = f.store.put('tenant', { id: 'b', directoryId: 'other-directory' });
  f.store.put('recipe', { ...f.recipe, id: 'foreign-chrome', tenantId: foreign.id });
  f.store.put('inventory', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    checkedAt: new Date(f.store.now()).toISOString(),
    apps: [
      {
        name: 'Corp Browser',
        publisher: 'Google',
        version: '138.0.1',
        origin: 'Linked existing app',
        recipeId: f.recipe.id,
      },
      {
        name: 'Pilot',
        publisher: 'Google',
        version: '139.0.1',
        origin: 'Packaged here',
        recipeId: pilot.id,
      },
      { name: 'Foreign browser', publisher: 'Google', version: '1.0', recipeId: 'foreign-chrome' },
    ],
  });
  f.risk.saveMapping(
    tenant,
    {
      key: productKey(f.recipe.publisher, f.recipe.name),
      expectedDirectoryId: tenant.directoryId,
      expectedUpdatedAt: null,
      identity: { label: 'Reviewed browser', cpe: 'cpe:2.3:a:google:chrome' },
      confirm: true,
    },
    'admin',
  );
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();
  for (const options of [{}, { recipeLinked: true, current: true }]) {
    const findings = f.risk.findings(tenant.id, options);
    for (const [name, version, recipeId] of [
      ['Corp Browser', '138.0.1', f.recipe.id],
      ['Pilot', '139.0.1', pilot.id],
    ]) {
      const finding = findings.find((row) => row.application === name && row.version === version);
      assert.equal(finding?.recipeId, recipeId, name);
      assert.equal(finding.product, 'Reviewed browser', name);
      assert.equal(finding.mappingSource, 'profile', name);
      assert.equal(finding.severity, 'warning', name);
      assert.equal(finding.behind, true, name);
      assert.equal(f.risk.remediationFinding(tenant, finding.id).recipeId, recipeId);
    }
    const unowned = findings.find((row) => row.application === 'Foreign browser');
    assert.equal(unowned?.recipeId, options.recipeLinked ? undefined : null);
  }
  const alias = f.risk.view(tenant.id).products.find((row) => row.name === 'Corp Browser');
  assert.deepEqual([alias.mappingSource, alias.mappingUpdatedAt], [null, null]);
  const view = f.risk.saveMapping(
    tenant,
    {
      key: alias.key,
      expectedDirectoryId: tenant.directoryId,
      expectedUpdatedAt: alias.mappingUpdatedAt,
      identity: { ...alias.identity, label: 'Reviewed alias' },
      confirm: true,
    },
    'admin',
  );
  assert.equal(view.products.find((row) => row.key === alias.key).label, 'Reviewed alias');
});

test('public feeds are parsed into product, version and support facts', () => {
  assert.deepEqual(Object.keys(kevIndex(kevFeed).products), ['google|chrome']);
  assert.equal(kevIndex(kevFeed).products['google|chrome'][0].ransomware, true);
  assert.equal(productKey(' Google ', 'Chrome'), 'google|chrome');
  const cves = parseNvd(nvdFeed, 'cpe:2.3:a:google:chrome');
  assert.deepEqual(
    cves.map((c) => c.id),
    ['CVE-2026-222', 'CVE-2026-333'],
    'highest score first',
  );
  assert.deepEqual(
    applicableCves(cves, '140.0.5').map((c) => c.id),
    ['CVE-2026-222'],
    'only version ranges that cover the deployed version',
  );
  assert.deepEqual(
    applicableCves(cves, '141.0.9').map((c) => c.id),
    [],
  );
  assert.deepEqual(applicableCves(cves, null), [], 'without a version nothing is claimed');
  const ended = eolStatus(
    [
      { cycle: '140', eol: '2026-08-01' },
      { cycle: '141', eol: '2026-12-01' },
    ],
    '140.0.5',
    now,
  );
  assert.deepEqual([ended.cycle, ended.ended], ['140', true]);
  const supported = eolStatus([{ cycle: '141', eol: '2026-12-01' }], '141.0.9', now);
  assert.deepEqual([supported.ended, supported.endingWithin], [false, '2026-12-01']);
  assert.equal(
    eolStatus([{ cycle: '9' }], '141.0.9', now),
    null,
    'an unrelated cycle is not claimed',
  );
});

test('CISA distinguishes confirmed ransomware use from Unknown and missing values', () => {
  const rows = ['Known', 'Unknown', '', undefined, ' known '].map((value, i) => ({
    ...kevFeed.vulnerabilities[0],
    cveID: String(i),
    knownRansomwareCampaignUse: value,
  }));
  assert.deepEqual(
    kevIndex({ vulnerabilities: rows }).products['google|chrome'].map((c) => c.ransomware),
    [true, false, false, false, true],
  );
});

test('NVD ranges belong to the requested product, including exact, wildcard and escaped CPE names', () => {
  const cpe = 'cpe:2.3:a:google:chrome';
  const record = (id, matches, extra = {}) => ({
    cve: { id, configurations: [{ nodes: [{ cpeMatch: matches, ...extra }] }] },
  });
  const match = (product, version = '*', extra = {}) => ({
    vulnerable: true,
    criteria: product + ':' + version + ':*:*:*:*:*:*:*',
    ...extra,
  });
  const feed = {
    vulnerabilities: [
      record('mixed', [
        match(cpe, '*', { versionEndExcluding: '100' }),
        match('cpe:2.3:a:other:product', '*', { versionEndExcluding: '200' }),
      ]),
      record('other-only', [match('cpe:2.3:a:other:product')]),
      record('exact', [match(cpe, '140')]),
      record('all', [match(cpe)]),
      record('environment', [match(cpe, '*', { vulnerable: false })]),
      record('negated', [match(cpe)], { negate: true }),
      {
        cve: {
          id: 'nested',
          configurations: [
            {
              nodes: [
                {
                  children: [
                    {
                      cpeMatch: [
                        match(cpe, '*', {
                          versionStartIncluding: '139',
                          versionEndExcluding: '141',
                        }),
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  };
  assert.deepEqual(
    applicableCves(parseNvd(feed, cpe), '140').map((c) => c.id),
    ['exact', 'all', 'nested'],
  );
  assert.deepEqual(
    applicableCves(parseNvd(feed, cpe), '141').map((c) => c.id),
    ['all'],
  );
  const escaped = 'cpe:2.3:a:vendor:product\\:edition';
  assert.equal(
    parseNvd({ vulnerabilities: [record('escaped', [match(escaped, '2.0')])] }, escaped)[0]
      .ranges[0].exact,
    '2.0',
  );
  assert.throws(() => parseNvd(feed), /product CPE/);
});

test('NVD retrieves every page without truncating the cache and paces pages and products', async () => {
  const f = fixture();
  try {
    const calls = [],
      cpe = 'cpe:2.3:a:google:chrome';
    const record = (i) => ({
      cve: {
        id: 'CVE-page-' + i,
        configurations: [
          {
            nodes: [
              {
                cpeMatch: [
                  {
                    vulnerable: true,
                    criteria: cpe + ':*:*:*:*:*:*:*:*',
                    versionStartIncluding: i === 204 ? '140' : '900',
                  },
                ],
              },
            ],
          },
        ],
      },
    });
    f.risk.fetch = async (url) => {
      const u = new URL(url),
        start = Number(u.searchParams.get('startIndex'));
      calls.push({ url, at: f.risk.now() });
      const rows = Array.from({ length: Math.min(100, 205 - start) }, (_, i) => record(start + i));
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            totalResults: 205,
            startIndex: start,
            resultsPerPage: 100,
            vulnerabilities: rows,
          }),
      };
    };
    const feed = await f.risk.refreshFeed('nvd:' + cpe, () => f.risk.nvdFeed(cpe));
    assert.deepEqual(
      [feed.cves.length, feed.totalResults, feed.pages, feed.complete],
      [205, 205, 3, true],
    );
    assert.deepEqual(
      calls.map((c) => Number(new URL(c.url).searchParams.get('startIndex'))),
      [0, 100, 200],
    );
    assert.deepEqual(
      applicableCves(feed.cves, '140').map((c) => c.id),
      ['CVE-page-204'],
    );
    await f.risk.nvdPage('cpe:2.3:a:other:product', 0);
    assert.ok(calls.slice(1).every((c, i) => c.at - calls[i].at >= 6500));
  } finally {
    f.store.close();
  }
});

test('NVD honors Retry-After, bounds retries and retains the last complete feed when a later page fails', async () => {
  const f = fixture();
  try {
    let calls = 0;
    const cpe = 'cpe:2.3:a:google:chrome';
    f.risk.fetch = async () =>
      ++calls === 1
        ? { ok: false, status: 429, headers: new Headers({ 'Retry-After': '45' }) }
        : {
            ok: true,
            text: async () =>
              JSON.stringify({
                totalResults: 0,
                startIndex: 0,
                resultsPerPage: 0,
                vulnerabilities: [],
              }),
          };
    await f.risk.refreshFeed('nvd:' + cpe, () => f.risk.nvdFeed(cpe));
    assert.equal(calls, 2);
    assert.deepEqual(f.sleeps, [45000]);
    const prior = f.risk.feed('nvd:' + cpe);
    calls = 0;
    f.risk.fetch = async (url) => {
      calls++;
      if (new URL(url).searchParams.get('startIndex') === '0')
        return {
          ok: true,
          text: async () =>
            JSON.stringify({
              totalResults: 3,
              startIndex: 0,
              resultsPerPage: 2,
              vulnerabilities: nvdFeed.vulnerabilities,
            }),
        };
      return {
        ok: false,
        status: 429,
        headers: new Headers({ 'Retry-After': new Date(f.risk.now() + 30000).toUTCString() }),
      };
    };
    await assert.rejects(
      f.risk.refreshFeed('nvd:' + cpe, () => f.risk.nvdFeed(cpe)),
      /HTTP 429/,
    );
    const after = f.risk.feed('nvd:' + cpe);
    assert.equal(calls, 4);
    assert.deepEqual(after.cves, prior.cves);
    assert.equal(after.fetchedAt, prior.fetchedAt);
    assert.equal(after.complete, true);
    assert.match(after.error, /429/);
  } finally {
    f.store.close();
  }
});

test('NVD rejects empty, repeated and changing pages without publishing partial results', async () => {
  for (const kind of ['empty', 'repeated', 'changed-total', 'wrong-index']) {
    const f = fixture();
    try {
      let count = 0;
      f.risk.fetch = async () => {
        count++;
        const first = count === 1;
        return {
          ok: true,
          text: async () =>
            JSON.stringify({
              totalResults: kind === 'changed-total' && !first ? 4 : 3,
              startIndex: first ? 0 : kind === 'wrong-index' ? 0 : 2,
              resultsPerPage: 2,
              vulnerabilities: first
                ? nvdFeed.vulnerabilities
                : kind === 'empty'
                  ? []
                  : [nvdFeed.vulnerabilities[0]],
            }),
        };
      };
      await assert.rejects(
        f.risk.refreshFeed('nvd:cpe:2.3:a:google:chrome', () =>
          f.risk.nvdFeed('cpe:2.3:a:google:chrome'),
        ),
        /incomplete|repeated|changed|invalid/,
      );
      assert.equal(f.risk.feed('nvd:cpe:2.3:a:google:chrome').cves, undefined, kind);
    } finally {
      f.store.close();
    }
  }
});

test('risk responses scope products, feed errors and run metadata to their customer', async () => {
  const f = fixture();
  try {
    f.store.put('tenant', { id: 'b', name: 'Other customer', directoryId: 'other-dir' });
    f.store.put('recipe', {
      id: 'secret',
      tenantId: 'b',
      evergreenName: 'SecretTool',
      name: 'Confidential payroll',
      publisher: 'Private vendor',
    });
    f.store.put('recipe', {
      id: 'firefox',
      tenantId: 'b',
      evergreenName: 'MozillaFirefox',
      name: 'Firefox',
      publisher: 'Mozilla',
    });
    f.risk.map['mozilla|firefox'] = {
      label: 'Mozilla Firefox',
      cpe: 'cpe:2.3:a:mozilla:firefox',
      eol: 'firefox',
    };
    f.store.put('riskFeed', {
      id: 'nvd:cpe:2.3:a:mozilla:firefox',
      error: 'Private product failure',
    });
    f.store.put('riskRun', {
      id: 'last',
      at: new Date(now).toISOString(),
      nvd: 77,
      errors: ['NVD Mozilla Firefox: Private product failure'],
    });
    const scoped = f.risk.view('a'),
      admin = f.risk.view();
    assert.doesNotMatch(JSON.stringify(scoped), /Confidential|Private|Mozilla|firefox|77/);
    assert.equal(scoped.products.length, 2);
    assert.equal(scoped.unmapped, 1);
    assert.equal(scoped.nvdApiKey, undefined);
    assert.match(JSON.stringify(admin), /Confidential payroll/);
    assert.equal(admin.lastRun.nvd, 77);
  } finally {
    f.store.close();
  }
});

test('old risk caches are refreshed before assessment and settings retain an omitted API key', async () => {
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'endoflife.date': eolFeed,
      'services.nvd.nist.gov': nvdFeed,
    },
  });
  try {
    f.risk.save({ enabled: true, nvdApiKey: 'fixture-key' }, 'admin');
    f.risk.save({ enabled: true, intervalHours: 48 }, 'admin');
    assert.equal(f.risk.config().nvdApiKey, 'fixture-key');
    f.store.put('riskFeed', { id: 'run', fetchedAt: new Date(now).toISOString() });
    f.store.put('riskFeed', {
      id: 'kev',
      fetchedAt: new Date(now).toISOString(),
      ...kevIndex(kevFeed),
    });
    f.store.put('riskFeed', {
      id: 'nvd:cpe:2.3:a:google:chrome',
      fetchedAt: new Date(now).toISOString(),
      cves: parseNvd(nvdFeed, 'cpe:2.3:a:google:chrome'),
    });
    const before = f.risk.findings('a').find((f) => f.recipeId === 'chrome');
    assert.deepEqual(
      [before.cves.length, before.exploited.length, before.incomplete],
      [0, 0, true],
    );
    await f.risk.tick();
    const after = f.risk.findings('a').find((f) => f.recipeId === 'chrome');
    assert.deepEqual(
      [after.cves.length, after.kevContext.length, after.exploited.length, after.incomplete],
      [1, 1, 0, false],
    );
  } finally {
    f.store.close();
  }
});

test('force refresh deduplicates shared feed identities and keyed requests still have spacing', async () => {
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'endoflife.date': eolFeed,
      'services.nvd.nist.gov': nvdFeed,
    },
  });
  try {
    f.store.put('tenant', { id: 'b', name: 'Other customer', directoryId: 'other-dir' });
    f.store.put('recipe', { id: 'alias', tenantId: 'b', name: 'Chrome', publisher: 'Google' });
    f.store.put('recipe', {
      id: 'alias-a',
      tenantId: 'a',
      name: 'Google Chrome',
      publisher: 'Google',
    });
    f.risk.save({ enabled: true, nvdApiKey: 'fixture-key' }, 'admin');
    await f.risk.refresh({ force: true });
    assert.equal(f.calls.filter((url) => url.includes('nist.gov')).length, 1);
    assert.equal(f.calls.filter((url) => url.includes('endoflife.date')).length, 1);
    assert.equal(f.risk.view('a').feeds.filter((f) => f.id.startsWith('nvd:')).length, 1);
    await f.risk.nvdPage('cpe:2.3:a:google:chrome', 0, 'fixture-key');
    assert.deepEqual(f.sleeps, [650]);
  } finally {
    f.store.close();
  }
});

test('feeds are read only when enabled, and only for products in use', async () => {
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'endoflife.date': eolFeed,
      'services.nvd.nist.gov': nvdFeed,
    },
  });
  try {
    assert.deepEqual(await f.risk.refresh(), { skipped: 'Risk feeds are off' });
    assert.equal(f.calls.length, 0, 'nothing is fetched while the feeds are off');
    f.risk.save({ enabled: true, intervalHours: 24 }, 'admin');
    const result = await f.risk.refresh();
    assert.deepEqual([result.kev, result.eol, result.nvd, result.errors], [1, 1, 1, []]);
    assert.equal(f.calls.length, 3, 'only the one mapped product is looked up');
    await f.risk.refresh();
    assert.equal(f.calls.length, 3, 'feeds are not read again inside the interval');
    const view = f.risk.view('a');
    assert.equal(view.unmapped, 1);
    assert.ok(view.feeds.every((feed) => feed.fetchedAt));
  } finally {
    f.store.close();
  }
});

test('a high CVSS score alone calls for review while the version line is supported', async (t) => {
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'services.nvd': nvdFeed,
      endoflife: { result: { releases: [{ name: '140', eolFrom: '2026-12-01' }] } },
    },
  });
  t.after(() => f.store.close());
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();
  const finding = f.risk.findings('a').find((row) => row.recipeId === 'chrome');
  assert.equal(finding.cves[0].score, 9.8);
  assert.deepEqual(finding.exploited, []);
  assert.equal(finding.support.ended, false);
  assert.equal(finding.severity, 'warning');
});

test('a version-matched exploited CVE calls for immediate action only when behind', async (t) => {
  const matching = structuredClone(nvdFeed);
  matching.vulnerabilities[0].cve.id = kevFeed.vulnerabilities[0].cveID;
  const f = fixture({ responses: { known_exploited: kevFeed, 'services.nvd': matching } });
  t.after(() => f.store.close());
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();
  const find = () => f.risk.findings('a').find((row) => row.recipeId === 'chrome');
  const behind = find();
  assert.deepEqual(
    behind.exploited.map(({ cve }) => cve),
    ['CVE-2026-111'],
  );
  assert.equal(behind.behind, true);
  assert.equal(behind.severity, 'critical');
  const release = f.store.get('release', 'a:chrome', 'a');
  f.store.put('release', { ...release, version: behind.version });
  const current = find();
  assert.equal(current.behind, false);
  assert.equal(current.severity, 'warning');
});

test('findings describe only what a feed actually matched, per deployed version', async () => {
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'endoflife.date': eolFeed,
      'services.nvd.nist.gov': nvdFeed,
    },
  });
  try {
    f.risk.save({ enabled: true, intervalHours: 24 }, 'admin');
    await f.risk.refresh();
    const findings = f.risk.findings('a'),
      chrome = findings.find((x) => x.recipeId === 'chrome'),
      own = findings.find((x) => x.recipeId === 'inhouse');
    assert.deepEqual(
      [chrome.version, chrome.vendorVersion, chrome.behind],
      ['140.0.5', '141.0.9', true],
    );
    assert.deepEqual(
      chrome.kevContext.map((e) => e.cve),
      ['CVE-2026-111'],
    );
    assert.deepEqual(
      chrome.exploited,
      [],
      'NVD has no matching range for this product-context CVE',
    );
    assert.deepEqual(
      chrome.cves.map((c) => c.id),
      ['CVE-2026-222'],
    );
    assert.deepEqual(
      [chrome.support.cycle, chrome.support.ended, chrome.severity],
      ['140', true, 'critical'],
    );
    assert.deepEqual([own.assessed, own.severity], [false, null]);
    assert.match(own.reason, /no risk identity/);
    f.risk.now = () => now + 25 * 3600000;
    assert.equal(
      f.risk.findings('a').find((x) => x.recipeId === 'chrome').incomplete,
      true,
      'expired feeds do not appear current',
    );
  } finally {
    f.store.close();
  }
});

test('a feed that fails keeps the last good data and reports the failure', async () => {
  const f = fixture({ responses: { known_exploited: kevFeed } });
  try {
    f.risk.save({ enabled: true, intervalHours: 24 }, 'admin');
    const result = await f.risk.refresh();
    assert.equal(result.kev, 1);
    assert.equal(result.errors.length, 2, 'endoflife.date and NVD are reported, not thrown');
    assert.ok(result.errors.every((e) => /HTTP 404/.test(e)));
    const before = f.risk.feed('kev').fetchedAt;
    f.risk.fetch = async () => {
      throw Error('Network unreachable');
    };
    await f.risk.refresh({ force: true });
    assert.equal(f.risk.feed('kev').fetchedAt, before, 'the previous catalogue is kept');
    assert.match(f.risk.feed('kev').error, /Network unreachable/);
    assert.deepEqual(
      f.risk
        .findings('a')
        .find((x) => x.recipeId === 'chrome')
        .kevContext.map((e) => e.cve),
      ['CVE-2026-111'],
    );
    assert.deepEqual(
      f.risk.findings('a').find((x) => x.recipeId === 'chrome').exploited,
      [],
      'An unavailable NVD feed cannot assess exploitation of this version',
    );
  } finally {
    f.store.close();
  }
});

test('risk includes all observed Intune and installed versions, and excludes snapshots from another directory', async () => {
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'endoflife.date': eolFeed,
      'services.nvd.nist.gov': nvdFeed,
    },
  });
  try {
    f.store.put('inventory', {
      id: 'a',
      tenantId: 'a',
      directoryId: 'dir',
      apps: [{ id: 'external', name: 'Chrome', publisher: 'Google', version: '141.0.9' }],
      catalogApps: [{ id: 'catalog', name: 'Chrome', publisher: 'Google', version: '139.0' }],
    });
    f.store.put('softwareDiscoverySnapshot', {
      id: 'a',
      tenantId: 'a',
      directoryId: 'dir',
      checkedAt: new Date(now).toISOString(),
      apps: [
        { id: 'installed', name: 'Chrome 140.0.1', publisher: 'Google', version: '140.0.1' },
        { id: 'old', name: 'Chrome', publisher: 'Google', version: '138.0' },
      ],
    });
    f.risk.save({ enabled: true }, 'admin');
    await f.risk.refresh();
    const findings = f.risk.findings('a');
    assert.equal(findings.filter((f) => f.sources.includes('Intune apps')).length, 2);
    assert.equal(findings.filter((f) => f.sources.includes('Installed software')).length, 2);
    assert.equal(
      findings.find((f) => f.version === '140.0.1').cves.length,
      1,
      'an externally installed version is assessed',
    );
    assert.equal(
      findings.find((f) => f.version === '138.0').cves.length,
      1,
      'the newer publication does not hide an old installation',
    );
    assert.equal(findings.find((f) => f.version === '141.0.9').cves.length, 0);
    assert.equal(
      findings.find((f) => f.version === '140.0.1').recipeId,
      'chrome',
      'installed software links to the matching customer profile',
    );
    f.store.put('tenant', { ...f.store.get('tenant', 'a'), directoryId: 'replacement' });
    assert.equal(
      f.risk
        .findings('a')
        .some((f) => f.sources.includes('Installed software') || f.sources.includes('Intune apps')),
      false,
    );
  } finally {
    f.store.close();
  }
});

test('customer mappings are reviewed, version independent, isolated and invalidated by a directory change', () => {
  const f = fixture();
  try {
    f.store.put('tenant', { id: 'b', directoryId: 'dir-b' });
    for (const id of ['a', 'b'])
      f.store.put('softwareDiscoverySnapshot', {
        id,
        tenantId: id,
        directoryId: id === 'a' ? 'dir' : 'dir-b',
        apps: [
          { id: 'external', name: 'Unknown app 1.0', publisher: 'Vendor', version: '1.0' },
          { id: 'older', name: 'Unknown app 0.9', publisher: 'Vendor', version: '0.9' },
        ],
      });
    const key = productKey('Vendor', 'Unknown app'),
      identity = { label: 'Reviewed product', cpe: 'cpe:2.3:a:vendor:product' };
    const request = {
        key,
        identity,
        expectedDirectoryId: 'dir',
        expectedUpdatedAt: null,
        confirm: true,
      },
      tenant = f.store.get('tenant', 'a');
    f.risk.saveMapping(tenant, request, 'operator');
    assert.equal(f.risk.products('a').find((p) => p.key === key).mappingSource, 'customer');
    assert.equal(f.risk.products('b').find((p) => p.key === key).unmapped, true);
    assert.equal(f.risk.observations('a').filter((o) => o.key === key).length, 2);
    assert.throws(() => f.risk.saveMapping(tenant, request, 'operator'), /changed/);
    assert.throws(
      () => f.risk.saveMapping(tenant, { ...request, key: 'missing' }, 'operator'),
      /not found/,
    );
    assert.throws(
      () =>
        f.risk.saveMapping(
          tenant,
          { ...request, identity: { ...identity, cpe: 'https://private-host/' } },
          'operator',
        ),
      /product CPE/,
    );
    assert.throws(() => f.risk.saveMapping(tenant, { ...request, confirm: false }, 'operator'));
    const current = f.risk.products('a').find((p) => p.key === key);
    f.risk.saveMapping(
      tenant,
      { ...request, identity: null, expectedUpdatedAt: current.mappingUpdatedAt },
      'operator',
    );
    assert.equal(f.risk.products('a').find((p) => p.key === key).unmapped, true);
    f.risk.saveMapping(tenant, request, 'operator');
    f.store.put('tenant', { ...tenant, directoryId: 'new-directory' });
    assert.equal(
      f.risk.identity({ tenantId: 'a', name: 'Unknown app', publisher: 'Vendor' }).unmapped,
      true,
    );
    assert.ok(f.store.events('a').some((e) => e.action === 'risk.mapping.saved'));
  } finally {
    f.store.close();
  }
});

test('known publisher and product aliases recognize common display names without guessing a different application', () => {
  const f = fixture();
  try {
    const risk = new RiskInsight(f.store);
    const cases = [
      ['Adobe', 'Adobe Acrobat Reader DC', 'cpe:2.3:a:adobe:acrobat_reader_dc'],
      ['Brave Software Inc', 'Brave', 'cpe:2.3:a:brave:browser'],
      ['JGraph', 'draw\\.io', 'cpe:2.3:a:jgraph:drawio'],
      ['Microsoft', 'Microsoft PowerToys', 'cpe:2.3:a:microsoft:powertoys'],
      ['MicrosoftTeams', 'Microsoft Teams', 'cpe:2.3:a:microsoft:teams'],
      ['Mozilla', 'Mozilla Thunderbird ESR (en-US)', 'cpe:2.3:a:mozilla:thunderbird'],
      ['Nextcloud GmbH', 'Nextcloud Desktop', 'cpe:2.3:a:nextcloud:desktop'],
      [
        'Devolutions inc.',
        'Remote Desktop Manager',
        'cpe:2.3:a:devolutions:remote_desktop_manager',
      ],
      ['Purslane Tech Pte. Ltd.', 'Rustdesk', 'cpe:2.3:a:rustdesk:rustdesk'],
    ];
    for (const [publisher, name, cpe] of cases)
      assert.equal(risk.identity({ name, publisher }).cpe, cpe, name);
    assert.equal(
      risk.identity({ name: 'Microsoft Teams', publisher: 'Unrelated vendor' }).unmapped,
      true,
    );
    assert.equal(
      risk.identity({ name: 'Nextcloud Desktop', publisher: 'Nextcloud GmbH' }).eol,
      undefined,
      'server support dates do not apply to the desktop client',
    );
    const choices = risk.mappingChoices().map((p) => JSON.stringify([p.cpe, p.eol, p.kev]));
    assert.equal(
      new Set(choices).size,
      choices.length,
      'the picker does not repeat identical feed identities',
    );
  } finally {
    f.store.close();
  }
});

test('current versions follow the newest assigned app per deployment line, hide superseded by default, and never show cleaned-up apps', async (t) => {
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'endoflife.date': eolFeed,
      'services.nvd.nist.gov': nvdFeed,
    },
  });
  t.after(() => f.store.close());
  const tenant = f.store.get('tenant', 'a');
  // Replace default fixture publication with a full install line + update line.
  f.store.remove('publication', 'p1');
  const putPub = (id, appId, version, createdAt, extra = {}) =>
    f.store.put('publication', {
      id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId: 'chrome',
      appId,
      version,
      createdAt,
      ...extra,
    });
  // Install line (updatesOnly: false):
  // - 138.0 cleaned up by policy (deletedAt + appRemoval)
  // - 139.0 superseded previous version still in Intune (unassigned)
  // - 140.0 newest app holding assignments (CURRENT)
  // - 141.0 newer staged upload without assignments yet (NOT deployed)
  putPub('p-clean', 'app-clean', '138.0', '2026-07-01T00:00:00Z', {
    deletedAt: '2026-08-01T00:00:00Z',
  });
  f.store.put('appRemoval', {
    id: `${tenant.id}:app-clean`,
    tenantId: tenant.id,
    appId: 'app-clean',
    status: 'deleted',
  });
  putPub('p-old', 'app-old', '139.0', '2026-08-01T00:00:00Z');
  putPub('p-cur', 'app-cur', '140.0', '2026-09-01T00:00:00Z');
  putPub('p-staged', 'app-staged', '141.0', '2026-09-10T00:00:00Z');
  // Update line (updatesOnly: true):
  // - 139.5 superseded previous version still in Intune
  // - 140.5 current assigned update copy
  putPub('u-old', 'app-u-old', '139.5', '2026-08-15T00:00:00Z', { updatesOnly: true });
  putPub('u-cur', 'app-u-cur', '140.5', '2026-09-05T00:00:00Z', { updatesOnly: true });
  // Fresh complete Intune inventory (even containing a stale entry for app-clean).
  f.store.put('inventory', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    complete: true,
    startedAt: new Date(now - 60000).toISOString(),
    checkedAt: new Date(now).toISOString(),
    apps: [
      {
        id: 'app-clean',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '138.0',
        recipeId: 'chrome',
        assigned: false,
        assignmentKnown: true,
      },
      {
        id: 'app-old',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '139.0',
        recipeId: 'chrome',
        assigned: false,
        assignmentKnown: true,
      },
      {
        id: 'app-cur',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '140.0',
        recipeId: 'chrome',
        assigned: true,
        assignmentKnown: true,
      },
      {
        id: 'app-staged',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '141.0',
        recipeId: 'chrome',
        assigned: false,
        assignmentKnown: true,
      },
      {
        id: 'app-u-old',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '139.5',
        recipeId: 'chrome',
        updatesOnly: true,
        assigned: false,
        assignmentKnown: true,
      },
      {
        id: 'app-u-cur',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '140.5',
        recipeId: 'chrome',
        updatesOnly: true,
        assigned: true,
        assignmentKnown: true,
      },
    ],
  });
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();

  const view = f.risk.view(tenant.id);
  const currentChrome = view.findings
    .filter((r) => r.recipeId === 'chrome')
    .map((r) => r.version)
    .sort();
  assert.deepEqual(
    currentChrome,
    ['140.0', '140.5'],
    'default view shows only the newest assigned copy on each deployment line',
  );
  const previousChrome = view.previousFindings
    .filter((r) => r.recipeId === 'chrome')
    .map((r) => r.version)
    .sort();
  assert.deepEqual(
    previousChrome,
    ['139.0', '139.5'],
    'previousFindings holds superseded versions still in Intune, never cleaned-up or staged copies',
  );
  assert.equal(view.previousCount, 2);
  assert.ok(view.previousFindings.every((r) => r.superseded === true && r.current === false));
  assert.ok(view.findings.every((r) => r.superseded === false && r.current === true));
  assert.equal(
    f.risk.findings(tenant.id, { includePrevious: true }).some((r) => r.version === '138.0'),
    false,
    'cleaned-up version never appears even when previous versions are requested',
  );
  // Superseded versions cannot be targeted for remediation.
  const prevRow = view.previousFindings.find((r) => r.version === '139.0');
  assert.throws(() => f.risk.remediationFinding(tenant, prevRow.id), { status: 404 });
  // Cached risk findings, customer report summary and notifications only count current versions.
  const cached = cachedRiskFindings(f.risk, tenant.id);
  assert.deepEqual(
    cached
      .filter((r) => r.product === 'Google Chrome')
      .map((r) => r.version)
      .sort(),
    ['140.0', '140.5'],
  );
  assert.equal(reportRiskSummary(cached).totalFindings, 2);
  assert.equal(
    reportRiskSummary([...cached, { ...cached[0], superseded: true }]).totalFindings,
    2,
    'reportRiskSummary ignores superseded rows defensively',
  );
  assert.deepEqual(
    f.risk
      .notificationFindings(tenant.id)
      .map((r) => r.version)
      .sort(),
    ['140.0', '140.5'],
  );
});

test('obsolete, failed-configuration and roster-absent publications never appear, while installed software keeps superseded versions current', async (t) => {
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'endoflife.date': eolFeed,
      'services.nvd.nist.gov': nvdFeed,
    },
  });
  t.after(() => f.store.close());
  const tenant = f.store.get('tenant', 'a');
  f.store.remove('publication', 'p1');
  const putPub = (id, appId, version, createdAt, extra = {}) =>
    f.store.put('publication', {
      id,
      tenantId: tenant.id,
      directoryId: tenant.directoryId,
      recipeId: 'chrome',
      appId,
      version,
      createdAt,
      ...extra,
    });
  putPub('p-missing', 'app-missing', '136.0', '2026-06-01T00:00:00Z');
  f.store.put('deploymentReportRetention', {
    id: JSON.stringify([tenant.id, 'app-missing']),
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    appId: 'app-missing',
    source: 'inventory',
    firstCheckedAt: new Date(now - 86400000).toISOString(),
    goneAt: new Date(now - 86400000).toISOString(),
    confirmedAt: new Date(now).toISOString(),
  });
  putPub('p-obsolete', 'app-obsolete', '137.0', '2026-07-01T00:00:00Z', { obsoleteCopy: true });
  putPub('p-failed', 'app-failed', '137.5', '2026-07-15T00:00:00Z', {
    configurationStatus: 'failed',
  });
  putPub('p-superseded', 'app-superseded', '139.0', '2026-08-01T00:00:00Z');
  putPub('p-current', 'app-current', '141.0.9', '2026-09-01T00:00:00Z');
  f.store.put('inventory', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    complete: true,
    startedAt: new Date(now - 60000).toISOString(),
    checkedAt: new Date(now).toISOString(),
    apps: [
      {
        id: 'app-obsolete',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '137.0',
        recipeId: 'chrome',
        assigned: false,
        assignmentKnown: true,
      },
      {
        id: 'app-superseded',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '139.0',
        recipeId: 'chrome',
        assigned: false,
        assignmentKnown: true,
      },
      {
        id: 'app-current',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '141.0.9',
        recipeId: 'chrome',
        assigned: true,
        assignmentKnown: true,
      },
    ],
  });
  // Endpoints still report 139.0 installed even though its Intune package was superseded.
  f.store.put('softwareDiscoverySnapshot', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    checkedAt: new Date(now).toISOString(),
    apps: [
      {
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '139.0',
        deviceCount: 12,
      },
    ],
  });
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();

  const view = f.risk.view(tenant.id);
  const allVersions = f.risk
    .findings(tenant.id, { includePrevious: true })
    .filter((r) => r.recipeId === 'chrome')
    .map((r) => r.version);
  assert.equal(allVersions.includes('136.0'), false, 'roster-absent publication is excluded');
  assert.equal(allVersions.includes('137.0'), false, 'obsolete copy is excluded');
  assert.equal(
    allVersions.includes('137.5'),
    false,
    'failed configuration publication is excluded',
  );
  const installedOld = view.findings.find((r) => r.version === '139.0');
  assert.ok(installedOld, 'installed version remains current despite superseded Intune package');
  assert.equal(installedOld.superseded, false);
  assert.equal(installedOld.deviceCount, 12);
  assert.deepEqual(installedOld.sources, ['Installed software']);
  assert.equal(
    view.previousFindings.some((r) => r.version === '139.0'),
    false,
    'current installed version is not duplicated in previousFindings',
  );
});

test('recorded assignments and dual-assigned phased rollouts keep actively assigned copies current', async (t) => {
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'endoflife.date': eolFeed,
      'services.nvd.nist.gov': nvdFeed,
    },
  });
  t.after(() => f.store.close());
  const tenant = f.store.get('tenant', 'a');
  f.store.remove('publication', 'p1');
  f.store.put('publication', {
    id: 'p-prod',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: 'chrome',
    appId: 'app-prod',
    version: '140.0',
    createdAt: '2026-09-01T00:00:00Z',
    assignmentsInheritedAt: '2026-09-01T00:05:00Z',
    inheritedAssignmentCount: 1,
  });
  f.store.put('publication', {
    id: 'p-draft',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: 'chrome',
    appId: 'app-draft',
    version: '141.0',
    createdAt: '2026-09-10T00:00:00Z',
  });
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();

  // Without inventory yet, local assignment records keep 140.0 current over unassigned 141.0.
  assert.deepEqual(
    f.risk
      .findings(tenant.id)
      .filter((r) => r.recipeId === 'chrome')
      .map((r) => r.version),
    ['140.0'],
  );

  // When both Pilot (141.0) and Production (140.0) hold live Intune assignments, both are current.
  f.store.put('inventory', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    complete: true,
    startedAt: new Date(now - 60000).toISOString(),
    checkedAt: new Date(now).toISOString(),
    apps: [
      {
        id: 'app-prod',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '140.0',
        recipeId: 'chrome',
        assigned: true,
        assignmentKnown: true,
      },
      {
        id: 'app-draft',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '141.0',
        recipeId: 'chrome',
        assigned: true,
        assignmentKnown: true,
      },
    ],
  });
  assert.deepEqual(
    f.risk
      .findings(tenant.id)
      .filter((r) => r.recipeId === 'chrome')
      .map((r) => r.version)
      .sort(),
    ['140.0', '141.0'],
  );
});

test('risk findings use the installed software snapshot date, even after newer Intune evidence', async (t) => {
  const f = fixture();
  t.after(() => f.store.close());
  const softwareAt = '2026-09-12T12:00:00Z';
  f.store.put('softwareDiscoverySnapshot', {
    id: 'a',
    tenantId: 'a',
    directoryId: 'dir',
    checkedAt: softwareAt,
    apps: [{ name: f.recipe.name, publisher: 'Google', version: '140.0.5', deviceCount: 12 }],
  });
  f.store.put('inventory', {
    id: 'a',
    tenantId: 'a',
    directoryId: 'dir',
    checkedAt: '2026-09-14T11:00:00Z',
    apps: [{ id: 'app-1', name: f.recipe.name, publisher: 'Google', version: '140.0.5' }],
  });
  const finding = f.risk.findings('a').find((row) => row.version === '140.0.5');
  assert.equal(finding.observedAt, '2026-09-14T11:00:00Z');
  assert.equal(finding.softwareObservedAt, softwareAt);
  assert.equal(finding.softwareInventoryStale, true);
});

test('CISA due status uses the earliest matched federal date and keeps the due day inclusive', async (t) => {
  const cve = nvdFeed.vulnerabilities[0];
  const records = [
    ['CVE-2026-222', '2026-09-22', 'Known'],
    ['CVE-2026-223', '2026-09-14', 'Unknown'],
    ['CVE-2026-224', '2026-09-13', 'Unknown'],
  ];
  const f = fixture({
    responses: {
      known_exploited: {
        ...kevFeed,
        vulnerabilities: records.map(([cveID, dueDate, knownRansomwareCampaignUse]) => ({
          ...kevFeed.vulnerabilities[0],
          cveID,
          dueDate,
          knownRansomwareCampaignUse,
        })),
      },
      'services.nvd.nist.gov': {
        vulnerabilities: records.map(([id]) => ({ cve: { ...cve.cve, id } })),
      },
    },
  });
  t.after(() => f.store.close());
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();
  const row = f.risk.findings('a').find((finding) => finding.version === '140.0.5');
  assert.deepEqual(row.kevFederalDue, { date: '2026-09-13', overdue: true });
  assert.equal(row.exploited.find((item) => item.cve === 'CVE-2026-223').dueOverdue, false);
  assert.equal(row.exploited.find((item) => item.cve === 'CVE-2026-224').dueOverdue, true);
});

test('NVD upper bound hints require one exclusive boundary across all applicable ranges', async (t) => {
  const bounded = nvdFeed.vulnerabilities[0].cve.configurations[0].nodes[0].cpeMatch[0];
  const item = (id, matches) => ({
    cve: {
      id,
      configurations: [{ nodes: [{ cpeMatch: matches }] }],
    },
  });
  const f = fixture({
    responses: {
      'services.nvd.nist.gov': {
        vulnerabilities: [
          item('CVE-2026-222', [
            bounded,
            { ...bounded, versionStartIncluding: '150', versionEndExcluding: '151' },
          ]),
          item('CVE-2026-223', [bounded, { ...bounded, versionEndExcluding: '142.0' }]),
          item('CVE-2026-224', [
            bounded,
            { ...bounded, versionStartIncluding: '100', versionEndExcluding: undefined },
          ]),
        ],
      },
    },
  });
  t.after(() => f.store.close());
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();
  const row = f.risk.findings('a').find((finding) => finding.version === '140.0.5');
  assert.deepEqual(
    row.cves.map((cve) => [cve.id, cve.affectedBefore]),
    [
      ['CVE-2026-222', '141.0'],
      ['CVE-2026-223', undefined],
      ['CVE-2026-224', undefined],
    ],
  );
});

test('findings expose true cveCount, maxCvss, incompleteReasons, pendingRingApprovals and product exposure summary', async (t) => {
  const manyNvd = {
    vulnerabilities: Array.from({ length: 25 }, (_, i) => ({
      cve: {
        id: `CVE-2026-${String(1000 + i)}`,
        published: '2026-08-01',
        metrics: {
          cvssMetricV31: [{ cvssData: { baseScore: i === 0 ? 9.8 : 6.1, baseSeverity: 'HIGH' } }],
        },
        descriptions: [{ lang: 'en', value: `Issue ${i}` }],
        configurations: [
          {
            nodes: [
              {
                cpeMatch: [
                  {
                    vulnerable: true,
                    criteria: 'cpe:2.3:a:google:chrome:*:*:*:*:*:*:*:*',
                    versionEndExcluding: '141.0',
                  },
                ],
              },
            ],
          },
        ],
      },
    })),
  };
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'endoflife.date': eolFeed,
      'services.nvd.nist.gov': manyNvd,
    },
  });
  t.after(() => f.store.close());
  const tenant = f.store.get('tenant', 'a');
  // Add a mapped recipe without any publication to verify missing-version incompleteReason.
  f.store.put('recipe', {
    id: 'chrome-unpub',
    tenantId: tenant.id,
    name: 'Google Chrome',
    publisher: 'Google',
  });
  // Add an unmapped product with two installed versions so product exposure uses max, not sum.
  f.store.put('softwareDiscoverySnapshot', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    checkedAt: new Date(now).toISOString(),
    apps: [
      { name: 'Custom ERP', publisher: 'Contoso', version: '1.0', deviceCount: 30 },
      { name: 'Custom ERP', publisher: 'Contoso', version: '2.0', deviceCount: 85 },
    ],
  });
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();

  const view = f.risk.view(tenant.id);
  const chrome = view.findings.find((r) => r.version === '140.0.5');
  assert.equal(chrome.cves.length, 20, 'cves array stays bounded at 20 for backward compatibility');
  assert.equal(chrome.cveCount, 25, 'cveCount reports the true total applicable CVE count');
  assert.equal(chrome.maxCvss, 9.8);
  assert.equal(chrome.pendingRingApprovals, 0);
  assert.equal(chrome.mappingSource, 'catalogue');
  assert.deepEqual(chrome.incompleteReasons, []);

  const cached = cachedRiskFindings(f.risk, tenant.id).find((r) => r.version === '140.0.5');
  assert.equal(cached.cveCount, 25);
  assert.equal(cached.maxCvss, 9.8);

  const unpub = view.findings.find((r) => r.recipeId === 'chrome-unpub' && r.version === null);
  assert.equal(unpub.incomplete, true);
  assert.deepEqual(unpub.incompleteReasons, ['missing-version']);

  const erp = view.products.find((p) => p.name === 'Custom ERP');
  assert.equal(erp.mapped, false);
  assert.equal(erp.deviceCount, 85, 'per-version counts use max, never summed');
  assert.deepEqual(erp.versions.sort(), ['1.0', '2.0']);
  assert.equal(view.summary.critical, 1);
  assert.equal(view.summary.incomplete, 1);
  assert.equal(view.summary.unmapped, 2);

  // Add a due pending ring approval for a newer publication and verify pendingRingApprovals increments.
  const newerPub = f.store.put('publication', {
    id: 'p-newer',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: 'chrome',
    appId: 'app-newer',
    version: '141.0.9',
    createdAt: '2026-09-12T00:00:00Z',
  });
  // Keep p1 assigned so 140.0.5 stays current while p-newer awaits ring approval.
  f.store.put('inventory', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    complete: true,
    startedAt: new Date(now - 60000).toISOString(),
    checkedAt: new Date(now).toISOString(),
    apps: [
      {
        id: 'app-1',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '140.0.5',
        recipeId: 'chrome',
        assigned: true,
        assignmentKnown: true,
      },
      {
        id: 'app-newer',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '141.0.9',
        recipeId: 'chrome',
        assigned: false,
        assignmentKnown: true,
      },
    ],
  });
  f.store.put('rollout', {
    id: 'r1',
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    recipeId: 'chrome',
    publicationId: newerPub.id,
    appId: newerPub.appId,
    version: newerPub.version,
    status: 'active',
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    rings: [{ name: 'Production', status: 'pending', delayHours: 0, requireApproval: true }],
  });
  const withRing = f.risk.findings(tenant.id).find((r) => r.version === '140.0.5');
  assert.equal(withRing.pendingRingApprovals, 1);
});

test('superseded linked existing apps move to previousFindings and view supports includePrevious', async (t) => {
  const f = fixture({
    responses: {
      known_exploited: kevFeed,
      'endoflife.date': eolFeed,
      'services.nvd.nist.gov': nvdFeed,
    },
  });
  t.after(() => f.store.close());
  const tenant = f.store.get('tenant', 'a');
  f.store.put('inventory', {
    id: tenant.id,
    tenantId: tenant.id,
    directoryId: tenant.directoryId,
    complete: true,
    startedAt: new Date(now - 60000).toISOString(),
    checkedAt: new Date(now).toISOString(),
    apps: [
      {
        id: 'app-1',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '140.0.5',
        recipeId: 'chrome',
        origin: 'Packaged here',
        assigned: true,
        assignmentKnown: true,
      },
      {
        id: 'ext-old',
        name: 'Google Chrome (x64)',
        publisher: 'Google',
        version: '138.0.0',
        recipeId: 'chrome',
        origin: 'Linked existing app',
        updatesOnly: false,
        assigned: false,
        assignmentKnown: true,
      },
    ],
  });
  f.risk.save({ enabled: true }, 'admin');
  await f.risk.refresh();

  const defaultView = f.risk.view(tenant.id);
  assert.equal(
    defaultView.findings.some((r) => r.version === '138.0.0'),
    false,
    'unassigned linked existing app superseded by assigned publication is hidden by default',
  );
  assert.equal(
    defaultView.previousFindings.some((r) => r.version === '138.0.0' && r.superseded),
    true,
  );
  const combinedView = f.risk.view(tenant.id, { includePrevious: true });
  assert.equal(
    combinedView.findings.some((r) => r.version === '138.0.0' && r.superseded),
    true,
  );
});
