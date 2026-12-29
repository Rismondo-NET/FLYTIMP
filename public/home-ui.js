// Home: what needs attention, how long it has waited and the one action that resolves it.
/** @type {BrowserAttentionData} */
let attentionData = {
  scope: null,
  items: [],
  summary: { total: 0, critical: 0, warning: 0, info: 0 },
  checkedAt: null,
};

const attentionRequests = new Map();
let customerAttentionError = { scope: '', message: '' };

async function readCustomerAttention(scope, options = undefined) {
  const generation = (attentionRequests.get(scope) || 0) + 1;
  attentionRequests.set(scope, generation);
  try {
    const data = await api(`/tenants/${scope}/attention`, undefined, undefined, options);
    return { scope, generation, data };
  } catch (caught) {
    return { scope, generation, error: /** @type {Error} */ (caught).message || 'Request failed.' };
  }
}

/** @param {Awaited<ReturnType<typeof readCustomerAttention>>} snapshot */
function applyCustomerAttention({ scope, generation, data, error }) {
  if (generation !== attentionRequests.get(scope)) return;
  if (data) {
    rememberCustomerAttention(scope, data);
    if (allAttention) allAttention = withCustomerAttention(allAttention, scope, data);
  }
  if (scope !== tenantId) return;
  customerAttentionError = { scope, message: error || '' };
  if (data) attentionData = { scope, ...data };
}
let pendingAllAttention =
  /** @type {{ overrides: Map<string, BrowserAttentionData>, hiddenJobs: Map<string, Set<string>> }} */ (
    null
  );
let homeScope = 'customer',
  allAttention = /** @type {BrowserAttentionData} */ (null),
  allAttentionLoading = false,
  allAttentionError = '';
const severityNames = { critical: 'Critical', warning: 'Needs review', info: 'Waiting' };
/** @param {BrowserAttentionData} data
 * @param {BrowserAttentionItem[]} items */
function withAttentionItems(data, items) {
  return {
    ...data,
    items,
    summary: {
      total: items.length,
      critical: items.filter((i) => i.severity === 'critical').length,
      warning: items.filter((i) => i.severity === 'warning').length,
      info: items.filter((i) => i.severity === 'info').length,
    },
  };
}
function withCustomerAttention(data, scope, fresh) {
  const rank = { critical: 0, warning: 1, info: 2 };
  const items = data.items
    .filter((item) => item.customerId !== scope)
    .concat(scope === 'local' ? [] : fresh.items)
    .sort(
      (a, b) =>
        rank[a.severity] - rank[b.severity] ||
        Number(!!a.evidenceStale) - Number(!!b.evidenceStale) ||
        (a.evidenceStale
          ? String(a.id).localeCompare(String(b.id))
          : String(a.since || '').localeCompare(String(b.since || ''))),
    );
  return withAttentionItems({ ...data, checkedAt: fresh.checkedAt }, items);
}
function rememberCustomerAttention(scope, data) {
  pendingAllAttention?.overrides.set(scope, data);
}
function hideDismissedJobAttention(ids) {
  if (pendingAllAttention) {
    const hidden = pendingAllAttention.hiddenJobs.get(tenantId) || new Set();
    for (const id of ids) hidden.add(id);
    pendingAllAttention.hiddenJobs.set(tenantId, hidden);
  }
  const keep = (item) =>
    item.customerId !== tenantId || item.action?.type !== 'job' || !ids.has(item.action.id);
  const remembered = pendingAllAttention?.overrides.get(tenantId);
  if (remembered)
    rememberCustomerAttention(
      tenantId,
      withAttentionItems(remembered, remembered.items.filter(keep)),
    );
  if (attentionData.scope === tenantId) {
    attentionData = withAttentionItems(attentionData, attentionData.items.filter(keep));
    rememberCustomerAttention(tenantId, attentionData);
  }
  if (allAttention)
    allAttention = withAttentionItems(allAttention, allAttention.items.filter(keep));
}
function sourceIssueDescription(issue) {
  return issue.summary || 'The last check for a new installer failed.';
}
// The kinds whose detail is a stored failure. The others hold evidence and reviews.
const attentionFailureKinds = new Set([
  'configuration',
  'connection',
  'desired-configuration',
  'flow',
  'job',
  'permissions',
  'retention',
  'rollout',
  'status',
  'transition',
  'vm-validation',
  'write-gate',
]);
// These name what waits, is locked or is retained, in words somebody typed.
const attentionFailure = (item) =>
  attentionFailureKinds.has(item.kind) &&
  !/-wait:|^application-lock:|^report-retention-hold$/.test(item.id);
const attentionDetail = (item) =>
  attentionFailure(item) ? failureText(item.detail, item.customerId) : item.detail;
function attentionDetailMarkup(item, className) {
  const shown = attentionDetail(item);
  return `<p class="${className}">${esc(shown)}</p>${attentionFailure(item) ? originalErrorMarkup(item.detail, shown) : ''}`;
}
function attentionShowsDetail(item) {
  return (
    [
      'source-issue',
      'update-stalled',
      'desired-configuration',
      'vm-validation',
      'transition',
      'updateHealth',
      'licensed-source',
      'credential-expiry',
      'company-portal-not-updated',
    ].includes(item.kind) || ['device-report', 'stopped-update'].includes(item.action?.type)
  );
}

function ago(value, now = Date.now()) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '';
  const minutes = Math.max(0, Math.round((now - time) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + ' min';
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours + ' h';
  return Math.round(hours / 24) + ' days';
}
function agoPhrase(value, now = Date.now()) {
  const age = ago(value, now);
  return age === 'just now' ? age : age ? age + ' ago' : '—';
}
/** Duration since a moment, for "Waiting …" labels: "under 1 min", "5 min", "3 h". */
function waitedFor(value, now = Date.now()) {
  const age = ago(value, now);
  return age === 'just now' ? 'under 1 min' : age;
}
function until(value, now = Date.now()) {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '';
  const minutes = Math.round((time - now) / 60000);
  if (minutes <= 1) return 'due now';
  if (minutes < 60) return 'in ' + minutes + ' min';
  const hours = Math.round(minutes / 60);
  return hours < 48 ? 'in ' + hours + ' h' : 'in ' + Math.round(hours / 24) + ' days';
}
// Latest vendor release compared with the newest published version of the same application.
function applicationVersionState(recipeId) {
  const release = state.release.find((r) => r.recipeId === recipeId),
    latest = new Map();
  for (const p of state.publication.filter((p) => p.recipeId === recipeId && !p.deletedAt)) {
    const old = latest.get(!!p.updatesOnly);
    if (!old || String(p.createdAt) > String(old.createdAt)) latest.set(!!p.updatesOnly, p);
  }
  const published = [...latest.values()];
  const current =
    published
      .map((p) => p.version)
      .sort(compareAppVersions)
      .at(-1) || null;
  if (!release?.version)
    return { vendor: null, current, state: current ? 'published' : 'unchecked' };
  if (!current) return { vendor: release.version, current: null, state: 'not-published' };
  return {
    vendor: release.version,
    current,
    state: published.some((p) => compareAppVersions(release.version, p.version) > 0)
      ? 'update'
      : 'current',
    lines: published.map((p) => ({ version: p.version, updatesOnly: !!p.updatesOnly })),
  };
}
// Mirrors compareVersions in server/domain.js so the console orders versions as the server does.
function compareAppVersionParts(x, y) {
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i] ?? '0',
      q = y[i] ?? '0';
    if (/^\d+$/.test(p) && /^\d+$/.test(q)) {
      const d = BigInt(p) - BigInt(q);
      if (d) return d > 0n ? 1 : -1;
    } else {
      const c = p.localeCompare(q, undefined, { numeric: true, sensitivity: 'base' });
      if (c) return c < 0 ? -1 : 1;
    }
  }
  return 0;
}
const appVersionTokens = (version) =>
  String(version || '')
    .split(/[^0-9A-Za-z]+/)
    .filter(Boolean);
const numericAppRelease = /^\s*v?(\d+(?:\.\d+)*)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?\s*$/i;
function compareAppVersions(a, b) {
  const x = String(a || '').match(numericAppRelease),
    y = String(b || '').match(numericAppRelease);
  const base = compareAppVersionParts(
    x ? x[1].split('.') : appVersionTokens(a),
    y ? y[1].split('.') : appVersionTokens(b),
  );
  const prereleaseA = x?.[2],
    prereleaseB = y?.[2];
  if (base || prereleaseA === prereleaseB) return base;
  if (!prereleaseA || !prereleaseB) return prereleaseA ? -1 : 1;
  const left = prereleaseA.split('.'),
    right = prereleaseB.split('.');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const numericLeft = /^\d+$/.test(left[i]),
      numericRight = /^\d+$/.test(right[i]);
    if (numericLeft !== numericRight) return numericLeft ? -1 : 1;
    const order = compareAppVersionParts([left[i]], [right[i]]);
    if (order) return order;
  }
  return Math.sign(left.length - right.length);
}
/** The installations of one application over its current deployments, every device once. */
function applicationDeviceStatus(recipeId) {
  const application = reportedApplications(state.deviceStatus).find(({ id }) => id === recipeId);
  return application?.figures
    ? {
        ...application.figures,
        collectedAt: application.collectedAt,
        deployments: application.appIds.length,
      }
    : null;
}
function statusLine() {
  if (tenantId === 'local') return '';
  if (!state.tenant.directoryId)
    return '<p class="information-note">You can build packages locally. Connect this customer to deploy to Intune.</p>';
  const s = state.statusAutomation,
    parts = [];
  if (!s?.enabled) parts.push('<span>Automatic status updates are off</span>');
  else
    parts.push(
      `<span>Device status ${ago(s.lastCollectedAt) ? 'updated ' + esc(agoPhrase(s.lastCollectedAt)) : 'not collected yet'}${s.nextRunAt ? ' · next ' + esc(until(s.nextRunAt)) : ''}</span>`,
    );
  parts.push(
    `<span>${s?.assignmentsCheckedAt ? 'Assignments checked ' + esc(agoPhrase(s.assignmentsCheckedAt)) : 'Assignments not checked yet'}</span>`,
  );
  parts.push(
    `<span>${state.permissions?.checkedAt ? 'Permissions checked ' + esc(agoPhrase(state.permissions.checkedAt)) : 'Permissions not checked yet'}</span>`,
  );
  return `<p class="status-line">${parts.join('')}<a href="#reporting">Status settings</a></p>`;
}
function attentionUploadState(item) {
  if (item.action?.type !== 'job' || typeof jobUploadState !== 'function') return null;
  const job =
    (!item.customerId || item.customerId === tenantId) &&
    state.job?.find((entry) => entry.id === item.action.id);
  if (job) return jobUploadState(job);
  if (!['Upload needs verification', 'Upload didn’t start'].includes(item.title)) return null;
  return jobUploadState({
    id: item.action.id,
    kind: 'publish',
    status: 'failed',
    error: item.detail,
    payload: { recipeId: item.recipeId },
    uploadAttempted: item.title === 'Upload needs verification',
  });
}
// A viewer sees the neutral route behind a write action (no query, no write label).
const viewerWriteAction = (action) =>
  currentUser.role === 'viewer' && typeof action?.href === 'string';
const replacesSecret = (item) =>
  item.credential?.type === 'entra-secret' && currentUser.role === 'admin';
function attentionActionLabel(item) {
  if (viewerWriteAction(item.action)) return 'Open application';
  if (currentUser.role === 'viewer' && item.action?.dialog) return 'Review content';
  if (replacesSecret(item)) return 'Enter new secret';
  return (
    (currentUser.role !== 'viewer' && attentionUploadState(item)?.action) || item.action?.label
  );
}
function attentionItemsMarkup(items, showCustomer) {
  if (!items.length)
    return `<div class="attention-empty"><strong>Nothing needs attention</strong><span>Failed work, waiting approvals, available updates and missing permissions appear here.</span></div>`;
  return `<ul class="attention-list">${items.map((item, index) => `<li class="attention-item ${esc(item.severity)}"><div class="attention-body"><div class="attention-head"><span class="status-chip ${esc(item.severity)}">${esc(severityNames[item.severity] || item.severity)}</span><strong>${esc(item.title)}</strong></div><p class="attention-context">${[item.application, showCustomer ? item.customerName : null].filter(Boolean).map(esc).join(' · ')}${item.since && item.action?.type !== 'device-report' ? `<span>Waiting ${esc(waitedFor(item.since))}</span>` : ''}</p>${attentionDetailMarkup(item, 'attention-detail')}</div>${canOpenAttentionAction(item.action) ? `<button type="button" data-attention-index="${index}" data-attention-id="${esc(item.id)}">${esc(attentionActionLabel(item))}</button>` : ''}</li>`).join('')}</ul>`;
}
const attentionApplicationRoute = (action) =>
  'application/' + action.id + (action.tab ? '/' + action.tab : '');
// A button that leads to the page it stands on does nothing, so that page does not offer it.
function attentionActionStaysHere(action) {
  if (action.type !== 'application') return false;
  const route =
      typeof action.href === 'string' && !viewerWriteAction(action)
        ? action.href.replace(/^\/?#/, '')
        : attentionApplicationRoute(action),
    withoutOverview = (path) => path.replace(/^(application\/[^/]+)\/overview$/, '$1');
  return withoutOverview(route) === withoutOverview(page);
}
function canOpenAttentionAction(action) {
  return (
    action &&
    !attentionActionStaysHere(action) &&
    (currentUser.role !== 'viewer' ||
      [
        'job',
        'flow',
        'page',
        'application',
        'permissions',
        'source-issue',
        'edit-profile',
        'device-report',
      ].includes(action.type))
  );
}
// Overview keeps the server's priority order and the original indices used by action binding.
function attentionWorklistMarkup(items, showCustomer) {
  if (!items.length) return attentionItemsMarkup(items, showCustomer);
  const list = (rows, offset) =>
    `<ul class="home-worklist">${rows
      .map((item, index) => {
        const application =
          item.application && !item.title.toLowerCase().includes(item.application.toLowerCase())
            ? item.application
            : '';
        const waiting =
          item.since && item.kind !== 'source-issue' && item.action?.type !== 'device-report'
            ? waitedFor(item.since)
            : '';
        const context = [
          application,
          showCustomer ? item.customerName : '',
          waiting && `Waiting ${waiting}`,
        ]
          .filter(Boolean)
          .map(esc)
          .join(' · ');
        const actionable = canOpenAttentionAction(item.action);
        return `<li class="home-worklist-row" data-overview-item="${esc(item.id)}" tabindex="-1"><span class="status-chip ${esc(item.severity)}">${esc(severityNames[item.severity] || item.severity)}</span><div class="home-worklist-body"><div class="home-worklist-line"><strong class="home-worklist-title">${esc(item.title)}</strong>${context ? ` <span class="home-worklist-context">· ${context}</span>` : ''}</div>${attentionShowsDetail(item) ? attentionDetailMarkup(item, 'home-worklist-context') : item.detail ? `<details class="home-worklist-detail"><summary>Details<span class="visually-hidden"> for ${esc(item.title)}</span></summary>${attentionDetailMarkup(item, '')}</details>` : ''}</div>${actionable ? `<button type="button" data-attention-index="${offset + index}">${esc(attentionActionLabel(item))}</button>` : ''}</li>`;
      })
      .join('')}</ul>`;
  return (
    list(items.slice(0, 5), 0) +
    (items.length > 5
      ? `<details class="home-worklist-more"><summary>Show ${items.length - 5} more</summary>${list(items.slice(5), 5)}</details>`
      : '')
  );
}
/** Render a row of figures. Pass a distinct idPrefix if a view renders multiple rows.
 * @param {[label: string, value: number | string, note: string, href?: string, tone?: 'warning'][]} figures
 * @param {string} idPrefix */
function consoleFigures(figures, idPrefix) {
  return `<div class="console-figures">${figures
    .map(([label, value, note, href, tone], index) => {
      const id = `${idPrefix}-figure-description-${index}`;
      const body = `<span class="console-figure-label">${esc(label)}</span><strong class="console-figure-value${tone && value ? ' ' + tone : ''}">${esc(value)}</strong><small id="${esc(id)}">${esc(note)}</small>`;
      return href
        ? `<a class="console-figure" href="${esc(href)}" aria-label="${esc(label + ': ' + value)}" aria-describedby="${esc(id)}">${body}</a>`
        : `<div class="console-figure">${body}</div>`;
    })
    .join('')}</div>`;
}
function homeFigures() {
  const recipes = state.recipe,
    versions = recipes.map((r) => applicationVersionState(r.id));
  const other = versions.filter((v) => !['current', 'update'].includes(v.state)).length;
  const reports = figuresTotal(reportedApplications(state.deviceStatus));
  return consoleFigures(
    [
      [
        'Applications',
        recipes.length,
        `${consoleCount(state.publication.filter((p) => !p.deletedAt).length, 'Intune app')} · ${consoleNumber(other)} unpublished or unchecked`,
        '#catalog?overview=all',
      ],
      [
        'Up to date',
        versions.filter((v) => v.state === 'current').length,
        'Newest vendor version in Intune',
        '#catalog?overview=current',
      ],
      [
        'Updates available',
        versions.filter((v) => v.state === 'update').length,
        'Vendor version newer than Intune',
        '#catalog?overview=update',
        'warning',
      ],
      [
        'Installations',
        // Rounded down: 100% means every one.
        reports.reporting ? `${Math.floor((reports.installed * 100) / reports.reporting)}%` : '—',
        reports.reporting
          ? [
              `${consoleNumber(reports.installed)} of ${consoleNumber(reports.reporting)} reported results installed`,
              ...figuresRest(reports).slice(0, 2),
              reports.unread ? `${consoleCount(reports.unread, 'app')} not counted` : '',
            ]
              .filter(Boolean)
              .join(' · ')
          : reports.unread
            ? 'The newest reports could not be read'
            : 'No device reports yet',
        '#reporting?overview=installations',
      ],
    ],
    'home',
  );
}
function homeAttentionScope() {
  const msp = isMsp() && tenants.filter((t) => t.id !== 'local').length > 1;
  return { msp, showAll: msp && homeScope === 'all' && !overviewAttentionTarget() };
}
const overviewAttentionTarget = () =>
  new URLSearchParams(location.hash.split('?')[1]).get('attention');
let focusedOverviewItem = null;
function homeView() {
  const { msp, showAll } = homeAttentionScope();
  const data = showAll ? allAttention : attentionData.scope === tenantId ? attentionData : null;
  const items = data?.items || [],
    summary = data?.summary,
    readError = showAll
      ? allAttentionError
      : customerAttentionError.scope === tenantId && customerAttentionError.message;
  const list = readError
    ? `<div class="notice"><p class="error-text" role="alert">Couldn’t load attention items. ${esc(readError)}</p>${data?.checkedAt ? `<p>Last successful check ${esc(agoPhrase(data.checkedAt))}.</p>` : ''}<button type="button" id="home-attention-retry">Retry</button></div>${items.length ? attentionWorklistMarkup(items, showAll) : ''}`
    : data
      ? attentionWorklistMarkup(items, showAll)
      : '<p role="status" class="muted">Checking attention items…</p>';
  const firstRun = !state.recipe.length;
  const jobs = showAll
    ? ''
    : '<div class="actions home-jobs-entry"><a class="button quiet-action" href="#builds/jobs" id="home-job-history">Job history</a></div>';
  return (
    title(
      '',
      showAll ? 'Attention across customers' : 'Overview',
      showAll
        ? 'What needs attention across every customer you manage.'
        : tenantId === 'local'
          ? 'Local packaging builds packages without a customer connection. Connect a customer to deploy to Intune.'
          : `What needs attention in ${state.tenant.name}.`,
      !showAll && currentUser.role !== 'viewer'
        ? button('Add application', 'add-app', '', 'primary')
        : '',
    ) +
    statusLine() +
    (!showAll && typeof setupOptionalMarkup === 'function' ? setupOptionalMarkup() : '') +
    (!showAll && typeof runningAppNoticeMarkup === 'function' ? runningAppNoticeMarkup() : '') +
    `<section class="attention-panel home-attention" aria-labelledby="attention-heading"><div class="attention-toolbar"><div class="home-attention-heading"><h2 id="attention-heading">Needs attention</h2>${summary && !readError ? `<p>${consoleNumber(summary.total)} total · ${consoleNumber(summary.critical)} critical · ${consoleNumber(summary.warning)} need review · ${consoleNumber(summary.info)} waiting</p>` : ''}</div><div class="actions home-attention-actions">${msp ? `<div class="segmented" role="group" aria-label="Customers shown"><button type="button" data-home-scope="customer" aria-pressed="${!showAll}">${esc(state.tenant.name)}</button><button type="button" data-home-scope="all" aria-pressed="${showAll}">All customers</button></div>` : ''}${jobs}</div></div>${list}</section>` +
    (showAll
      ? ''
      : homeFigures() +
        (firstRun
          ? `<section class="panel home-start"><h2>Get started</h2><ol><li><a href="#discover">Find an application in the catalogue</a></li><li>Deploy it to Intune with its assignments</li><li>Choose how new versions are updated</li></ol></section>`
          : ''))
  );
}
// The overview of all customers waits like a background refresh while a list or dialog is open.
let allAttentionUndrawn = false;
function drawAllAttention() {
  const shown = page === 'overview' && homeScope === 'all';
  allAttentionUndrawn = shown && !consoleCanReplaceView();
  if (shown && !allAttentionUndrawn) render();
}
async function loadAllAttention() {
  if (allAttentionLoading) return;
  allAttentionLoading = true;
  allAttentionError = '';
  const reading = { overrides: new Map(), hiddenJobs: new Map() };
  pendingAllAttention = reading;
  drawAllAttention();
  try {
    let data = await api('/attention');
    data = withAttentionItems(
      data,
      data.items.filter(
        (item) =>
          item.action?.type !== 'job' ||
          !reading.hiddenJobs.get(item.customerId)?.has(item.action.id),
      ),
    );
    // Retain every customer's local changes made while this global snapshot was in flight.
    for (const [scope, fresh] of reading.overrides)
      data = withCustomerAttention(data, scope, fresh);
    allAttention = data;
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    allAttentionError = error.message;
  } finally {
    pendingAllAttention = null;
    allAttentionLoading = false;
    drawAllAttention();
  }
}
// Keep this tab's workspace independent of the last selection shared by new tabs.
const rememberWorkspace = (id, storages = ['sessionStorage', 'localStorage']) => {
  for (const storage of storages) {
    try {
      if (id) globalThis[storage].setItem('factory-tenant', id);
      else globalThis[storage].removeItem('factory-tenant');
    } catch {
      // Storage can be blocked independently of the authenticated console.
    }
  }
};
/** @param {'sessionStorage' | 'localStorage'} storage */
function savedWorkspace(storage) {
  try {
    const id = globalThis[storage].getItem('factory-tenant');
    if (tenants.some((customer) => customer.id === id)) return id;
  } catch {}
  return null;
}
let pendingCustomerSwitch = null;
async function loadCustomerWorkspace(
  customerId,
  { destination = '', customerHome = false, fromPicker = false, previousHash = location.hash } = {},
) {
  const previous = pendingCustomerSwitch?.previous || {
    customerId: state.tenant?.id || tenantId,
    hash: previousHash,
    homeScope,
  };
  const request = { previous };
  pendingCustomerSwitch = request;
  const shell = $('#shell');
  shell.inert = true;
  try {
    if (fromPicker && customerId !== tenantId && page.startsWith('application/')) {
      page = 'catalog';
      history.replaceState(null, '', '#catalog');
    }
    tenantId = customerId;
    showPickerCustomer({ id: customerId });
    if (customerHome) homeScope = 'customer';
    if (destination) {
      location.hash = destination;
      syncConsoleRoute();
    }
    await refresh();
    if (request !== pendingCustomerSwitch || tenantId !== customerId) return false;
    if (state.tenant?.id !== customerId)
      throw Error('The selected workspace did not finish loading. Select the customer again.');
    rememberWorkspace(customerId);
    return true;
  } catch (error) {
    if (request !== pendingCustomerSwitch || tenantId !== customerId) return false;
    // Keep the selected customer, saved preference and route paired with the workspace on screen.
    if (state.tenant?.id !== customerId) {
      tenantId = previous.customerId;
      showPickerCustomer({ id: tenantId });
      homeScope = previous.homeScope;
      if (location.hash !== previous.hash)
        history.replaceState(null, '', previous.hash || '#overview');
      syncConsoleRoute();
      if (state.tenant?.id === tenantId) render();
    }
    if (!shell.hidden) rememberWorkspace(tenantId);
    // The failed switch concerns the customer who stays on screen.
    throw Object.assign(/** @type {Error} */ (error), { about: tenantId });
  } finally {
    if (request === pendingCustomerSwitch) {
      pendingCustomerSwitch = null;
      shell.inert = false;
    }
  }
}
async function switchToCustomer(customerId) {
  if (customerId === tenantId && !pendingCustomerSwitch) return true;
  if (!tenants.some((t) => t.id === customerId))
    throw Error('This customer is no longer available to you.');
  return loadCustomerWorkspace(customerId, { customerHome: true });
}
async function runAttentionAction(item) {
  // The button and the click share one predicate, so a hidden action cannot be run.
  if (!canOpenAttentionAction(item.action)) return;
  if (replacesSecret(item) && customerSecretForm(item.customerId || tenantId)) return;
  if (item.customerId && (item.customerId !== tenantId || pendingCustomerSwitch)) {
    // What follows is about the customer this action opens.
    if (await switchToCustomer(item.customerId)) await perform(() => runAttentionAction(item));
    return;
  }
  const action = item.action;
  if (action.type === 'edit-profile' && currentUser.role !== 'viewer') {
    if (!state.recipe?.some((recipe) => recipe.id === action.id))
      throw Error('This profile is no longer available. Refresh the page.');
    const customer = tenantId;
    await applicationForm(action.id);
    if (action.signer && customer === tenantId) showPublisherIdentityField(action.signer);
    return;
  }
  // An action that carries its own console route opens it, whatever its type (including kinds this console does not know).
  if (
    (action.type === 'edit-profile' || !viewerWriteAction(action)) &&
    typeof action.href === 'string' &&
    /^\/?#[a-z0-9-]+(\/[^?#\s]*)?(\?[^#\s]*)?$/i.test(action.href) &&
    ![
      'job',
      'flow',
      'source-issue',
      'device-report',
      'permissions',
      'update-policy',
      'stopped-update',
    ].includes(action.type)
  ) {
    location.hash = action.href.replace(/^\//, '');
    return;
  }
  if (action.type === 'stopped-update') return stoppedUpdateDialog(action.id);
  if (action.type === 'source-issue') return showSourceIssue(action.id, item.application);
  if (action.type === 'device-report')
    return deviceReportingForm(action.id, action.collect, 'overview', item.application);
  if (action.type === 'job') {
    if (currentUser.role !== 'viewer' && attentionUploadState(item))
      return openUploadRecovery(action.id);
    return showJobDetails(action.id, false, undefined, false, item.application);
  }
  if (action.type === 'flow') return showDeploymentProgress(action.id, item.application);
  if (action.type === 'permissions') return permissionsForm();
  if (action.type === 'update-policy') {
    location.hash = 'application/' + action.id + '/settings';
    return updatePolicyForm(action.id);
  }
  if (action.type === 'application') {
    location.hash = attentionApplicationRoute(action);
    return;
  }
  if (action.type === 'page') {
    const credential = item.credential?.type;
    if (credential === 'https' && currentUser.role === 'admin') {
      location.hash = 'https';
      return;
    }
    if (credential?.startsWith('saml-') && currentUser.role === 'admin') {
      location.hash = 'settings/access';
      return;
    }
    if (credential === 'entra-certificate' && currentUser.role === 'admin') {
      location.hash = 'customers';
      return customerConnectionForm(tenantId);
    }
    const separator = action.page.indexOf('?'),
      path = separator < 0 ? action.page : action.page.slice(0, separator),
      query = separator < 0 ? '' : action.page.slice(separator);
    location.hash = path + (action.tab ? '/' + action.tab : '') + query;
    if (action.dialog && currentUser.role !== 'viewer')
      return openContentRefreshDialog(action.dialog);
  }
}
function bindHome() {
  if (page !== 'overview') {
    focusedOverviewItem = null;
    return;
  }
  if (typeof bindRunningAppNotice === 'function') bindRunningAppNotice();
  const selected = overviewAttentionTarget();
  if (!selected) focusedOverviewItem = null;
  else if (selected !== focusedOverviewItem) {
    const item = /** @type {HTMLElement} */ (
      document.querySelector(`[data-overview-item="${CSS.escape(selected)}"]`)
    );
    const more = /** @type {HTMLDetailsElement} */ (item?.closest('.home-worklist-more'));
    if (more) more.open = true;
    if (item)
      queueMicrotask(() => {
        if (!item.isConnected || overviewAttentionTarget() !== selected) return;
        item.focus();
        focusedOverviewItem = selected;
      });
  }
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-home-scope]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        if (overviewAttentionTarget()) history.replaceState(null, '', '#overview');
        homeScope = b.dataset.homeScope;
        if (homeScope === 'all') loadAllAttention();
        render();
      }),
  );
  const showAll = homeAttentionScope().showAll;
  const retry = /** @type {HTMLButtonElement} */ ($('#home-attention-retry'));
  if (retry)
    retry.onclick = async () => {
      retry.disabled = true;
      if (showAll) await loadAllAttention();
      else await refreshAttention({ renderAfter: true });
    };
  bindAttentionActions(
    showAll
      ? allAttention?.items || []
      : attentionData.scope === tenantId
        ? attentionData.items
        : [],
  );
  // Same destination as the Jobs sidebar link: the history tab, unfiltered.
  const jobHistoryLink = $('#home-job-history');
  if (jobHistoryLink)
    jobHistoryLink.onclick = () => {
      packageSection = 2;
      jobView = { tenant: tenantId, query: '', status: 'all', limit: 50 };
    };
}
function bindAttentionActions(items, root = document) {
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    root.querySelectorAll('[data-attention-index]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(() => runAttentionAction(items[Number(b.dataset.attentionIndex)]))),
  );
}
function sourceIssueVariants(issue) {
  const alternatives = issue.details?.alternatives || [];
  const found =
    [issue.details?.rejectedVariants, issue.evidence?.variants, alternatives].find(
      (rows) => Array.isArray(rows) && rows.length,
    ) || [];
  return found.map((installer) => {
    if (installer.familyKey || installer.key || Array.isArray(installer.mismatches))
      return installer;
    // Older checks stored the reviewed choices separately, without their row IDs.
    const same = (other) =>
      (other.type || other.installerType) === (installer.type || installer.installerType) &&
      other.scope === installer.scope;
    const matches = alternatives.filter(same);
    return matches.length === 1 && found.filter(same).length === 1
      ? { ...installer, familyKey: matches[0].key }
      : installer;
  });
}
function sourceInstallerAudience(value) {
  if (value === 'user') return 'Current user';
  if (value === 'system' || value === 'machine') return 'All users';
  return 'Not stated by the publisher';
}
const sourceSettingLabels = {
  locale: 'language',
  installerType: 'installer type',
  installContext: 'who it installs for',
  architecture: 'architecture',
  packageFormat: 'package format',
};
function sourceMismatchText({ key, expected, actual }) {
  if (key === 'archiveInstaller')
    return 'The profile has no path to the installer inside this ZIP.';
  const label = Object.hasOwn(sourceSettingLabels, key) ? sourceSettingLabels[key] : key;
  if (key === 'installContext')
    return (
      'Profile expects ' +
      sourceInstallerAudience(expected) +
      '. This installer: ' +
      sourceInstallerAudience(actual) +
      '.'
    );
  return (
    'Profile expects ' +
    label +
    ' ' +
    expected +
    '. This installer ' +
    (actual == null || actual === '' ? 'does not state ' + label : 'has ' + actual) +
    '.'
  );
}
function sourceIssueEditorField(issue, installers) {
  const keys = new Set(
    installers.flatMap((installer) => (installer.mismatches || []).map(({ key }) => key)),
  );
  if (issue.code === 'INSTALL_CONTEXT_CONTRADICTION') return 'filters';
  if (['CUSTOM_DETECTION_REQUIRED', 'CUSTOM_SOURCE_SCRIPT_SETUP'].includes(issue.code))
    return 'detectionMode';
  if (issue.code === 'NO_NATIVE_ARM64') return 'architecture';
  if (issue.code === 'SOURCE_HOST_NOT_APPROVED') return 'allowedHosts';
  if (issue.code === 'GITHUB_SELECTION_REQUIRED') return 'githubAssetPattern';
  if (keys.size === 1)
    for (const name of ['installContext', 'architecture', 'archiveInstaller'])
      if (keys.has(name)) return name;
  return issue.code === 'NO_COMPATIBLE_VARIANT' ? 'filters' : 'source';
}
function sourceInstallerReason(installer, issue, switchKey, editable) {
  const mismatches = Array.isArray(installer.mismatches) ? installer.mismatches : [];
  const sentences = mismatches.map(sourceMismatchText);
  if (installer.unsupported && !mismatches.some((item) => item.key === 'archiveInstaller'))
    sentences.push('This download could not be verified for use. Review the source.');
  if (switchKey || !editable)
    return (
      sentences.join(' ') ||
      (switchKey ? 'Available after review.' : 'The earlier check did not record the exact reason.')
    );
  if (mismatches.length) {
    const settings = [
      ...new Set(
        mismatches.map(
          ({ key }) =>
            ({
              installContext: 'Installation context',
              architecture: 'Architecture',
              archiveInstaller: 'Installer inside ZIP',
            })[key] || 'Source filters',
        ),
      ),
    ];
    sentences.push('Review ' + settings.join(' and ') + ' in the profile.');
  }
  if (issue.code === 'PACKAGE_FORMAT_CHANGED') return 'Available in a new profile.';
  if (issue.code === 'INSTALL_CONTEXT_CONTRADICTION')
    return 'Review the saved installation settings.';
  return (
    sentences.join(' ') ||
    'The earlier check did not record the exact reason. Review Source filters in the profile.'
  );
}
function sourceVariantsMarkup(issue, installers, editable) {
  if (!installers.length) return '';
  return `<ul class="source-installers" aria-label="Installers found">${installers
    .map((installer) => {
      const type = [
        String(installer.type || installer.installerType || 'Unknown type').toUpperCase(),
        installer.packageFormat,
      ]
        .filter(Boolean)
        .join(' ');
      const key = installer.familyKey || installer.key;
      const action =
        editable && key
          ? `<button type="button" data-family-key="${esc(key)}" aria-label="Use this installer: ${esc(type)}, ${esc(installer.architecture || 'architecture not stated')}, ${esc(installer.scope && installer.scope !== 'unknown' ? sourceInstallerAudience(installer.scope) : 'install scope not stated')}">Use this installer</button>`
          : '';
      return `<li><div><strong>${esc(type)}</strong><span>${esc(installer.architecture || 'Architecture not stated')} · ${esc(installer.scope && installer.scope !== 'unknown' ? sourceInstallerAudience(installer.scope) : 'Install scope not stated')}</span></div><p>${esc(sourceInstallerReason(installer, issue, key, editable))}</p>${action}</li>`;
    })
    .join('')}</ul>`;
}
async function showSourceIssue(recipeId, applicationLabel = '') {
  const opening = modalCheckpoint(true);
  const scope = tenantId,
    editable = currentUser.role !== 'viewer';
  const issue =
    /** @type {BrowserSourceIssue & {application?: string, title?: string, summary?: string, guidance?: string}} */ (
      await scoped(`/recipes/${recipeId}/source-issue`)
    );
  if (!opening()) return;
  if (scope !== tenantId) return;
  if (!issue) throw Error('This source issue has cleared. Refresh the page.');
  const recipe = state.recipe?.find((row) => row.id === recipeId);
  const localName =
    recipe &&
    [recipe.name, recipe.profileName !== 'Default' && recipe.profileName]
      .filter(Boolean)
      .join(' · ');
  const name = issue.application || localName || applicationLabel || 'Application';
  const title = issue.title || 'Review the source check';
  const installers = sourceIssueVariants(issue);
  const editorField = sourceIssueEditorField(issue, installers);
  const review =
    issue.code === 'PACKAGE_FORMAT_CHANGED'
      ? sourcePackageFormatActions(issue, editable, true)
      : editable &&
          (['decision', 'configuration'].includes(issue.class) || installers.length > 0) &&
          !(installers.length && installers.every((row) => row.familyKey || row.key))
        ? '<button type="button" id="source-issue-profile" class="primary">Edit profile</button>'
        : '';
  const contextMismatches = /** @type {{expected: string, actual: string}[] | undefined} */ (
    issue.details?.mismatches
  );
  const context =
    issue.code === 'INSTALL_CONTEXT_CONTRADICTION' && Array.isArray(contextMismatches)
      ? contextMismatches
          .map(
            ({ expected, actual }) =>
              'Installation context is set to ' +
              sourceInstallerAudience(expected) +
              '. Source filters specify ' +
              sourceInstallerAudience(actual) +
              '.',
          )
          .join(' ')
      : '';
  const guidance = context || (!installers.length && !review ? issue.guidance : '');
  modal(
    `<h2 class="source-issue-heading" tabindex="-1" autofocus>${esc(name)}: ${esc(title.charAt(0).toLowerCase() + title.slice(1))}</h2><p>${esc(sourceIssueDescription(issue))}</p>${guidance ? `<p>${esc(guidance)}</p>` : ''}${sourceVariantsMarkup(issue, installers, editable)}<div class="dialog-footer">${review}${editable ? '<button type="button" id="source-issue-check">Check again</button><button type="button" id="source-issue-dismiss">Hide until something changes</button>' : ''}<button type="button" id="source-issue-done">Close</button></div>`,
    { wide: true },
  );
  $('#source-issue-done').onclick = closeModal;
  if (!editable) return;
  bindInstallationContextRecovery({ recipeId, scope });
  const edit = $('#source-issue-profile');
  if (edit)
    edit.onclick = () =>
      perform(async () => {
        await applicationForm(recipeId);
        if (scope !== tenantId) return;
        const field = `[name="${editorField}"]`;
        const control =
          $(`#application-form ${field}:not([type="hidden"])`) ||
          (editorField === 'installContext'
            ? $('#application-form [data-recipe-context] input[readonly]')
            : null);
        const panel = control?.closest('[role="tabpanel"]');
        if (panel) $('#' + panel.getAttribute('aria-labelledby'))?.click();
        for (
          let node = control?.parentElement;
          node && node.id !== 'application-form';
          node = node.parentElement
        )
          if (node instanceof HTMLDetailsElement) node.open = true;
        control?.scrollIntoView({ block: 'center' });
        control?.focus();
      });
  $('#source-issue-check').onclick = () =>
    perform(async () => {
      if (scope !== tenantId) return;
      const ownsDialog = modalCheckpoint();
      const job = /** @type {BrowserJob} */ (
        await scoped(`/recipes/${recipeId}/discover`, 'POST', {})
      );
      const message = sourceCheckMessage(job);
      if (message) toast(message, false, scope);
      if (ownsDialog()) closeModal();
      else if (!message) toast('Source check queued.', false, scope);
      await refresh();
    });
  $('#source-issue-dismiss').onclick = () =>
    perform(async () => {
      if (scope !== tenantId) return;
      const ownsDialog = modalCheckpoint();
      await scoped(`/recipes/${recipeId}/source-issue/dismiss`, 'POST', {
        fingerprint: issue.fingerprint,
      });
      if (ownsDialog()) closeModal();
      else toast('Source issue dismissed.', false, scope);
      await refresh();
    });
}
