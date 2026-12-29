import { consoleFormatSource } from './browser-source.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const code =
  consoleFormatSource +
  readFileSync(new URL('../public/home-ui.js', import.meta.url), 'utf8') +
  readFileSync(new URL('../public/lifecycle-ui.js', import.meta.url), 'utf8') +
  readFileSync(new URL('../public/retention-recovery-ui.js', import.meta.url), 'utf8') +
  readFileSync(new URL('../public/storage-retention-ui.js', import.meta.url), 'utf8');
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
function context(extra = {}) {
  return vm.createContext({
    console,
    Date,
    JSON,
    encodeURIComponent,
    esc,
    currentUser: { role: 'admin' },
    page: 'storage-retention',
    tenantId: 'a',
    state: { tenant: { directoryId: 'dir' }, build: [] },
    document: { addEventListener() {} },
    title: (_a, b, c, d) => `<h1>${b}</h1>${c}${d}`,
    button: (label, action, id) =>
      `<button data-action="${action}" data-id="${esc(id)}">${label}</button>`,
    consoleRowMenu: (_id, _name, actions) => `<div popover>${actions}</div>`,
    date: (n) => n || 'Not yet',
    empty: (h, t) => h + t,
    closeModal() {},
    ...extra,
  });
}
function seed(c) {
  vm.runInContext(code, c);
  vm.runInContext(
    `storageOverviewData={tenantId:'a',directoryId:'dir',host:'host',customer:'Customer <script>',checkedAt:'now',local:{policy:{enabled:true,keepVersions:2,maxAgeDays:7,failedDays:1,minFreeGiB:16},entries:[{id:'folder',bytes:10,reasons:['Pinned <img>'],builds:[{name:'App <script>',version:'1',customer:'Customer <script>'}]}],freeBytes:100,totalBytes:10,reclaimBytes:0},applications:[{id:'app',name:'App <script>',profileName:'Default',policy:{source:'application'},local:{source:'application',enabled:false,status:'automation-off',attention:true,detail:'Policy saved, automatic cleanup off.',keepVersions:2,minAgeDays:7},intune:{source:'intune',enabled:false,status:'off',attention:false,detail:'Automatic Intune retirement is off.',keepVersions:2,minAgeDays:7}}],maintenance:{policy:{enabled:false,keepBackups:3,backupDays:30,stagingDays:7},roots:{backup:'C:/backups'},lastScan:null}}`,
    c,
  );
}

test('Job history saves, reports server validation errors, and re-enables Submit', async () => {
  const submit = { disabled: false },
    error = { textContent: 'Old error' },
    form = { querySelector: (selector) => (selector === 'button' ? submit : error) },
    saves = [],
    messages = [];
  let days = '45',
    saveError,
    refreshError,
    refreshes = 0;
  const c = context({
    page: 'settings',
    $: (selector) => (selector === '#job-history-policy' ? form : null),
    FormData: class {
      get(name) {
        assert.equal(name, 'days');
        return days;
      }
    },
    async api(path, method, body) {
      assert.equal(submit.disabled, true);
      assert.equal(error.textContent, '');
      saves.push([path, method, body.days]);
      if (saveError) throw saveError;
      return { days: body.days };
    },
    async refresh() {
      refreshes++;
      if (refreshError) throw refreshError;
    },
    toast: (message) => messages.push(message),
  });
  vm.runInContext(code, c);
  vm.runInContext('bindStorageRetention()', c);
  const send = () => form.onsubmit({ preventDefault() {} });

  await send();
  assert.deepEqual(saves, [['/job-history/policy', 'PUT', 45]]);
  assert.equal(refreshes, 1);
  assert.equal(error.textContent, '');
  assert.equal(submit.disabled, false);
  assert.deepEqual(messages, ['Job history saved.']);

  days = '6';
  saveError = Error('Enter between 7 and 365 days.');
  await send();
  assert.equal(saves.at(-1)[2], 6);
  assert.equal(refreshes, 1);
  assert.equal(error.textContent, saveError.message);
  assert.equal(submit.disabled, false);
  assert.equal(messages.length, 1);

  days = '60';
  saveError = undefined;
  refreshError = Error('Workspace unavailable');
  await send();
  assert.equal(saves.at(-1)[2], 60);
  assert.equal(refreshes, 2);
  assert.equal(error.textContent, '');
  assert.equal(submit.disabled, false);
  assert.match(messages.at(-1), /Job history saved.*refresh/i);
});

test('the unified view distinguishes rule from authorization, names protections and escapes customer data', () => {
  const c = context();
  seed(c);
  const html = vm.runInContext('storageRetentionView()', c);
  assert.match(html, /Automatic cleanup off/i);
  assert.match(html, /Own rule/i);
  assert.match(html, /Follow server policy/);
  assert.match(html, /App &lt;script&gt;/);
  assert.match(html, /Pinned &lt;img&gt;/);
  assert.doesNotMatch(html, /<script>|<img>/);
  assert.match(html, /Needs a decision \(1\)/);
  assert.match(
    html,
    /class="storage-app-row storage-needs-decision" aria-label="App &lt;script&gt;\. Policy saved, automatic cleanup off\."/,
  );
  assert.match(html, /class="storage-app-detail" title="Policy saved, automatic cleanup off\."/);
  assert.match(html, /<th class="storage-folder-id">ID<\/th>/);
  assert.match(html, /class="retention-tabpanel"/);
  assert.match(html, /Nothing to clean up/);
  assert.doesNotMatch(html, /data-ledger-segment="other"/);
  assert.doesNotMatch(html, /<aside/);
  vm.runInContext("storageSection='intune'", c);
  assert.match(
    vm.runInContext('storageRetentionView()', c),
    /Check versions &amp; protections|Check versions & protections/,
  );
  vm.runInContext("storageSection='maintenance'", c);
  const maintenance = vm.runInContext('storageRetentionView()', c);
  assert.match(maintenance, /Daily cleanup off/);
  assert.match(maintenance, /Current rollback evidence is always kept/);
});

test('customer default review renders one row per app and removes repeated policy reasons', () => {
  const c = context();
  seed(c);
  const html = vm.runInContext(
    `customerIntuneReviewRows([{name:'Example', profileName:'Default', source:'customer', entries:[
      {version:'0.40.110', eligible:false, reasons:['Recent version retained','Manual retention: policy disabled']},
      {version:'0.40.10', eligible:false, reasons:['Existing Intune assignments','Existing Intune assignments']},
      {version:'0.40.100', eligible:false, reasons:['Intune retention disabled']}
    ]}])`,
    c,
  );
  assert.equal((html.match(/<tr>/g) || []).length, 2);
  assert.equal((html.match(/Existing Intune assignments/g) || []).length, 1);
  assert.match(html, /0\.40\.10 Install.*0\.40\.100 Install.*0\.40\.110 Install/);
  assert.match(html, /Automatic retirement is off/);
  assert.doesNotMatch(html, /policy disabled|Recent version retained|Intune retention disabled/);
});

test('disk capacity adds Other and selectable cleanup is visible only with eligible package folders', () => {
  const c = context();
  seed(c);
  vm.runInContext(
    `storageOverviewData.local.capacityBytes=1000;
     storageOverviewData.local.reclaimBytes=10;
     storageOverviewData.local.entries[0].selected=true;
     storageOverviewData.maintenance.lastScan={totalBytes:80,folders:3,review:3};
     storageOverviewData.maintenance.volumeUsage={sameVolumeBytes:30,otherVolumeBytes:50,unknownVolumeBytes:0}`,
    c,
  );
  const html = vm.runInContext('storageRetentionView()', c);
  assert.match(html, /data-ledger-segment="other"/);
  assert.match(
    html,
    /<div><span class="storage-ledger-key"><span class="storage-swatch" data-ledger-segment="other"><\/span><span>Other files<span class="storage-ledger-other-scope"> on this volume<\/span><\/span> <strong>860 B<\/strong><\/span><small>Not managed by FLYTIMP<\/small><\/div>/,
  );
  assert.match(html, /Backups &amp; staging <strong>30 B/);
  assert.match(html, /50 B on other volumes/);
  assert.match(html, />Server maintenance <span class="storage-warning">· 3 need a decision/);
  assert.match(html, /data-action="retention-local-delete"/);
  assert.match(html, /Below target/);
});

test('compact sizes preserve small measurements across retention screens', () => {
  const c = context({
    Intl: {
      NumberFormat: class extends Intl.NumberFormat {
        constructor(locale = 'de-AT', options) {
          super(locale, options);
        }
      },
    },
  });
  seed(c);
  for (const [bytes, display] of [
    [0, '0 B'],
    [40, '40 B'],
    [2048, '2 KiB'],
    [1.5 * 1024 ** 2, '1.5 MiB'],
    [1024 ** 3, '1 GiB'],
    [1024 ** 4, '1 TiB'],
  ])
    assert.equal(vm.runInContext(`storageSize(${bytes})`, c), display);
});

test('maintenance policy review asks for acknowledgement only when enabling automatic cleanup', () => {
  const c = context();
  seed(c);
  const calls = [];
  c.storageDecisionDialog = (params) => calls.push(params);
  vm.runInContext(
    'for (const enabled of [false,true]) maintenancePolicyReview({policy:{enabled},entries:[]});',
    c,
  );
  assert.equal(calls[0].acknowledgement, undefined);
  assert.match(calls[1].acknowledgement, /Authorize future automatic deletion/);
});

test('maintenance group lists numeric folder names and states each review reason once', () => {
  const c = context();
  seed(c);
  const html = vm.runInContext(
    `maintenanceGroups({entries:['0.40.110','0.40.10','0.40.100'].map(version => ({
      name:'before-'+version, bytes:1, modifiedAt:1, reasons:['Completion record missing']
    }))})`,
    c,
  );
  assert.match(html, /before-0\.40\.10<.*before-0\.40\.100<.*before-0\.40\.110</s);
  assert.equal((html.match(/Completion record missing/g) || []).length, 1);
});
test('cached customer details are hidden on customer or role changes', () => {
  const c = context();
  seed(c);
  vm.runInContext("tenantId='other'", c);
  assert.doesNotMatch(vm.runInContext('storageRetentionView()', c), /App &lt;script&gt;/);
  vm.runInContext("currentUser.role='operator'", c);
  assert.match(vm.runInContext('storageRetentionView()', c), /Administrator access required/);
});

test('Check versions and protections explicitly requests the full scan for separate and combined policies', async () => {
  for (const source of ['intune', 'combined']) {
    let html = '';
    const requests = [],
      marker = { isConnected: true },
      dialog = { open: true };
    const c = context({
      $: (selector) => (selector === '#modal' ? dialog : marker),
      modal: (value) => {
        html = value;
      },
      api: async (path, method, body) => {
        requests.push({ path, method, body });
        return {
          entries: [
            {
              kind: 'intune',
              version: '2.0',
              eligible: false,
              reasons: ['Recent version retained', 'Existing Intune assignments'],
            },
          ],
        };
      },
    });
    vm.runInContext(code, c);
    await c.intuneRetentionPreview(
      { id: 'app', name: 'App', intune: { source } },
      { tenantId: 'a', directoryId: 'dir' },
    );
    assert.equal(
      requests[0].path,
      `/tenants/a/recipes/app/${source === 'combined' ? 'retention' : 'intune-retention'}/preview`,
    );
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].body.fullScan, true);
    assert.equal(requests[0].body.automatic, source === 'combined' ? true : undefined);
    assert.match(html, /Existing Intune assignments/);
    assert.equal(requests.length, 1);
  }
});

test('checking protections from the rule editor renders and retries in the same form', async () => {
  const panel = { isConnected: true, innerHTML: '' };
  let reads = 0,
    replacements = 0;
  const c = context({
    $: () => ({ open: true }),
    modal: () => {
      replacements++;
    },
    api: async () => {
      if (++reads === 1) throw Error('Directory unavailable');
      return { entries: [] };
    },
  });
  vm.runInContext(code, c);
  const review = () =>
    c.intuneRetentionPreview(
      { id: 'app', name: 'App', intune: { source: 'intune' } },
      { tenantId: 'a', directoryId: 'dir' },
      panel,
    );
  await review();
  assert.match(panel.innerHTML, /Directory unavailable/);
  await review();
  assert.match(panel.innerHTML, /No managed Intune versions/);
  assert.equal(replacements, 0);
});

test('Intune view distinguishes the customer default from disabled and combined application overrides', () => {
  const c = context();
  seed(c);
  vm.runInContext(
    `storageSection='intune';storageOverviewData.intuneDefault={policy:{keepVersions:2,minAgeDays:7,intervalHours:24,maxDeletionsPerRun:20},automation:{enabled:true}};storageOverviewData.applications[0].intune.source='customer'`,
    c,
  );
  let html = vm.runInContext('storageRetentionView()', c);
  assert.match(html, /Customer default · Customer &lt;script&gt;/);
  assert.match(html, /existing and future applications/);
  assert.match(html, /Automatic retirement on/);
  assert.match(html, /Edit customer default/);
  assert.match(html, /Add an own rule/);
  assert.doesNotMatch(html, /data-action="retention-intune-inherit"/);
  vm.runInContext("storageOverviewData.applications[0].intune.source='intune'", c);
  html = vm.runInContext('storageRetentionView()', c);
  assert.match(html, /Own rule/);
  assert.match(html, /data-action="retention-intune-inherit"/);
  assert.match(html, /Follow customer default/);
  vm.runInContext("storageOverviewData.applications[0].intune.source='combined'", c);
  assert.match(vm.runInContext('storageRetentionView()', c), /Combined rule/);
});
test('a late response cannot replace a different page or customer; failed reads show a persistent retry message', async () => {
  let resolve,
    rendered = 0;
  const status = { textContent: '', setAttribute() {} };
  const c = context({
    api: () => new Promise((r) => (resolve = r)),
    assertRetentionScope() {},
    render: () => rendered++,
    $: () => status,
    toast() {},
  });
  vm.runInContext(code, c);
  const pending = vm.runInContext('loadStorageOverview()', c);
  vm.runInContext("page='overview'", c);
  resolve({ tenantId: 'a', directoryId: 'dir' });
  await pending;
  assert.equal(rendered, 0);
  assert.equal(vm.runInContext('storageOverviewData', c), null);
  vm.runInContext("page='storage-retention'", c);
  c.api = async () => {
    throw Error('Server unavailable');
  };
  await vm.runInContext('loadStorageOverview()', c);
  assert.match(status.textContent, /Unable to load retention status.*Server unavailable.*retry/);
});

test('Backup and recovery shows the paths, the last backups and what restores them', () => {
  const c = context();
  seed(c);
  vm.runInContext(
    "storageSection='maintenance';storageOverviewData.maintenance.backupInformation={dataDirectory:'D:/data',runtimeDirectory:'D:/<runtime>',lastPlatformBackupAt:'platform-date'}",
    c,
  );
  const html = c.storageRetentionView();
  assert.match(html, /Backup and recovery/);
  assert.match(html, /<code>D:\/&lt;runtime&gt;<\/code>/);
  assert.match(html, /No snapshot recorded/);
  assert.match(html, /Last verified platform backup<\/dt><dd>platform-date/);
  assert.match(html, /href="#platform-updates"/);
  assert.match(html, /href="\/api\/operations-guide/);
  assert.doesNotMatch(html, /undefined/);
});

test('the low storage notice names the target and says what it means for builds', () => {
  const c = context({ isMsp: () => false });
  vm.runInContext(code, c);
  const notice = (freeGiB, enabled) => {
    c.state.storageStatus = {
      freeBytes: freeGiB * 1024 ** 3,
      policy: { enabled, minFreeGiB: 16 },
    };
    return vm.runInContext('storageAlert()', c);
  };
  assert.match(
    notice(8, true),
    /8 GiB available, 8 GiB below the target of 16 GiB\. New packages may not/,
  );
  assert.match(notice(8, false), /8 GiB available, 8 GiB below the target of 16 GiB<\/span>/);
  assert.equal(notice(16, true), '');
});
