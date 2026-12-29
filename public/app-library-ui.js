// Application controls are shown only for the selected profile.
const applicationViews =
  /** @type {Map<string, {query: string; source: string; automation: string; sort: string; page: number; pageSize: number | 'all'; overview?: string | null}>} */ (
    new Map()
  );

let applicationDetail = null;
const assignmentRefreshes = /** @type {Map<string, {busy: boolean; at: number}>} */ (new Map()),
  assignmentErrors = /** @type {Map<string, string>} */ (new Map());
const assignmentScope = () => tenantId + ':' + (state.tenant.directoryId || '');
// lastKnown: the caller shows the check time next to the result, so a complete snapshot older
// than five minutes is shown as it was read instead of as "Refresh needed".
function observedAssignments(recipeIds, appIds, lastKnown = false) {
  if (!state.tenant.directoryId) return { label: 'Local only', kind: 'neutral' };
  const inv = state.inventory,
    recent = Date.now() - Date.parse(inv?.checkedAt) < 300000,
    fresh = inv?.directoryId === state.tenant.directoryId && inv.complete && (lastKnown || recent);
  if (!fresh)
    return {
      label: inv?.directoryId === state.tenant.directoryId ? 'Refresh needed' : 'Not checked',
      kind: 'unknown',
    };
  const apps = inv.apps.filter((a) =>
    appIds ? appIds.includes(a.id) : recipeIds.includes(a.recipeId),
  );
  const pending = inv.pending?.some((p) =>
    appIds ? appIds.includes(p.appId) : recipeIds.includes(p.recipeId),
  );
  if (pending && !apps.some((a) => a.assignmentKnown !== false && a.assigned))
    return { label: 'Checking Intune', kind: 'unknown' };
  // An older snapshot can predate a version published since; it cannot prove absence.
  if (!apps.length && lastKnown && !recent) return { label: 'Refresh needed', kind: 'unknown' };
  if (!apps.length) {
    const publishedSince = state.publication?.some(
      (p) =>
        !p.deletedAt &&
        (!p.directoryId || p.directoryId === state.tenant.directoryId) &&
        Date.parse(p.createdAt) > Date.parse(inv.checkedAt) &&
        (appIds ? appIds.includes(p.appId) : recipeIds.includes(p.recipeId)),
    );
    if (publishedSince) return { label: 'Refresh needed', kind: 'unknown' };
    return { label: appIds?.length ? 'Not found in Intune' : 'Not published', kind: 'neutral' };
  }
  if (apps.some((a) => a.assignmentKnown !== false && a.assigned))
    return { label: 'Assigned', kind: 'assigned' };
  if (apps.some((a) => a.assignmentKnown === false))
    return { label: 'Not checked', kind: 'unknown' };
  return { label: 'Unassigned', kind: 'neutral' };
}
function assignmentBadge(recipeIds, appIds, lastKnown = false) {
  const s = observedAssignments(recipeIds, appIds, lastKnown);
  return `<span class="delivery-indicator ${s.kind}" title="${esc(state.inventory?.checkedAt ? 'Intune assignment status checked ' + date(state.inventory.checkedAt) + '. Assignments do not confirm installation.' : 'Refresh status to check Intune assignments.')}">${esc(s.label)}</span>`;
}
function packageIndicator(recipeId) {
  if (!consoleDetailReady('readiness'))
    return `<small role="status">${readinessLoadingText()}</small>`;
  const s = recipeReadinessCheck(recipeId)?.packageSummary;
  return s
    ? `<span class="delivery-indicator ${s.state === 'current' ? 'built' : s.state === 'outdated' ? 'outdated' : 'neutral'}">${{ current: 'Built · current', outdated: 'Built · earlier inputs', none: 'Not built' }[s.state]}</span>${s.version ? `<small>${esc(s.version)}</small>` : ''}`
    : '<span class="delivery-indicator neutral">Not checked</span>';
}
function packagePublicationIndicator(record, isBuild) {
  const publications = isBuild
    ? state.publication.filter((p) => !p.deletedAt && p.buildId === record.id)
    : [record].filter((p) => !p.deletedAt);
  return `<div class="package-delivery">${isBuild ? `<span class="delivery-indicator neutral">${publications.length ? 'Published' : 'Not published'}</span>` : ''}${
    publications.length
      ? assignmentBadge(
          [],
          publications.map((p) => p.appId),
        )
      : ''
  }</div>`;
}
function automationDescription(sub) {
  return !sub?.enabled
    ? 'Manual checks'
    : sub.autoPublish
      ? sub.assignmentMode === 'none'
        ? 'Publish · upload only'
        : sub.assignmentMode === 'inherit'
          ? 'Publish · live Intune assignments'
          : sub.assignmentMode === 'direct'
            ? 'Publish · saved targets'
            : 'Publish · update rings'
      : sub.autoBuild
        ? 'Build new versions'
        : 'Check for updates';
}
function workspaceRelativeTime(value) {
  return Number.isFinite(Date.parse(value)) ? agoPhrase(value) : '';
}
function assignmentStatusToolbar() {
  return state.tenant.directoryId && ['discover', 'builds'].includes(page)
    ? `<div class="assignment-status-toolbar"><span role="status">${assignmentErrors.get(assignmentScope()) || (state.inventory?.directoryId === state.tenant.directoryId ? `Assignments checked ${page === 'discover' ? `<time datetime="${esc(state.inventory.checkedAt)}" title="${esc(date(state.inventory.checkedAt))} · across published versions">${esc(state.inventory.checkedAt && new Date(state.inventory.checkedAt).toDateString() === new Date().toDateString() ? new Date(state.inventory.checkedAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : date(state.inventory.checkedAt))}</time>` : esc(date(state.inventory.checkedAt)) + ' · across published versions'}` : 'Assignment status has not been checked')}</span>${page === 'discover' ? '<button type="button" id="assignment-status-refresh" data-refresh-assignment-status aria-label="Refresh assignment status">Refresh assignments</button>' : ''}</div>`
    : '';
}
function bindWorkspaceStatus() {
  if (!['catalog', 'discover', 'builds'].includes(page) || !state.tenant.directoryId) return;
  const scope = assignmentScope(),
    customer = tenantId;
  const update = async () => {
    const attempt = assignmentRefreshes.get(scope);
    if (attempt?.busy) return;
    assignmentRefreshes.set(scope, { busy: true, at: Date.now() });
    /** @type {NodeListOf<HTMLButtonElement>} */ (
      document.querySelectorAll('[data-refresh-assignment-status]')
    ).forEach((b) => (b.disabled = true));
    try {
      const result = /** @type {BrowserInventory} */ (
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/deployments`>>} */ (
          api('/tenants/' + encodeURIComponent(customer) + '/deployments')
        )
      );
      if (scope !== assignmentScope()) return;
      state.inventory = result;
      assignmentErrors.delete(scope);
    } catch {
      assignmentErrors.set(scope, 'Could not refresh assignments');
    } finally {
      assignmentRefreshes.set(scope, { busy: false, at: Date.now() });
      if (scope === assignmentScope() && page === 'catalog') applicationDrawer?.update();
      if (
        scope === assignmentScope() &&
        ['catalog', 'discover', 'builds'].includes(page) &&
        !(/** @type {HTMLDialogElement} */ (document.querySelector('dialog[open]')))
      ) {
        const focused = document.activeElement,
          focusId = focused?.id,
          start = /** @type {HTMLInputElement} */ (focused)?.selectionStart,
          end = /** @type {HTMLInputElement} */ (focused)?.selectionEnd;
        render();
        if (focusId) {
          const target = document.getElementById(focusId);
          target?.focus();
          if (typeof start === 'number')
            /** @type {HTMLInputElement} */ (target)?.setSelectionRange?.(start, end);
        }
      }
    }
  };
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-refresh-assignment-status]')
  ).forEach((b) => {
    b.onclick = update;
    b.disabled = !!assignmentRefreshes.get(scope)?.busy;
  });
  const fresh =
    state.inventory?.directoryId === state.tenant.directoryId &&
    Date.now() - Date.parse(state.inventory.checkedAt) < 300000;
  document.querySelector('#main [data-action="refresh"]')?.addEventListener('click', () => {
    if (page === 'builds') update();
  });
  if (!fresh && Date.now() - (assignmentRefreshes.get(scope)?.at || 0) > 60000)
    queueMicrotask(update);
}
let applicationScope = '',
  applicationList,
  applicationReturn;
function syncApplicationScope() {
  const key = JSON.stringify([
    typeof currentUser === 'undefined' ? '' : currentUser?.user,
    tenantId,
    state.tenant.directoryId,
  ]);
  if (applicationScope && applicationScope !== key) {
    applicationSelection.clear();
    bulkResult = null;
    applicationList = null;
    applicationReturn = null;
  }
  applicationScope = key;
  return key;
}
function applicationView() {
  const key = syncApplicationScope();
  if (!applicationViews.has(key))
    applicationViews.set(key, {
      query: '',
      source: 'all',
      automation: 'all',
      sort: 'name',
      page: 1,
      pageSize: 20,
    });
  const view = applicationViews.get(key);
  const preset =
    typeof readConsoleRoute === 'function'
      ? new URLSearchParams(readConsoleRoute().query).get('overview')
      : null;
  if (view.overview !== preset) {
    view.overview = preset;
    if (['all', 'current', 'update'].includes(preset))
      Object.assign(view, { query: '', source: 'all', automation: preset, page: 1 });
  }
  return view;
}
const applicationSelection = new Set();

let savedViews = /** @type {BrowserSavedView[]} */ ([]),
  savedViewScope = '',
  bulkBusy = false,
  bulkResult = /** @type {BrowserBulkResult} */ (null);
const bulkChoices = () => [
  ['check', 'Check for new versions'],
  ['pause', 'Pause updates'],
  ['resume', 'Resume updates'],
  ['retry', 'Retry the last failed work'],
  ['policy', 'Set the update policy'],
];
function selectionMarkup(rows) {
  const selected = rows.filter((r) => applicationSelection.has(r.id)).length;
  if (currentUser.role === 'viewer') return '';
  if (!selected) return '';
  return `<div class="bulk-bar active"><strong role="status">${selected} selected</strong><select id="bulk-action" aria-label="Action">${bulkChoices()
    .map(([v, t]) => `<option value="${v}">${t}</option>`)
    .join('')}</select><label id="bulk-mode-field" hidden>Policy<select id="bulk-mode">${[
    ['current', 'Keep up to date'],
    ['rings', 'Keep up to date with update rings'],
    ['upload', 'Upload new versions only'],
    ['build', 'Build new versions only'],
    ['check', 'Check for new versions only'],
    ['off', 'Don’t update automatically'],
  ]
    .map(([v, t]) => `<option value="${v}">${t}</option>`)
    .join(
      '',
    )}</select></label><button id="bulk-apply" type="button" class="primary" ${bulkBusy ? 'disabled' : ''}>${bulkBusy ? 'Working…' : 'Apply'}</button><button id="bulk-clear" type="button" class="quiet-action">Clear selection</button></div>`;
}
function bulkResultMarkup() {
  if (!bulkResult) return '';
  const failed = bulkResult.results.filter((r) => !r.ok);
  const delayed = bulkResult.results.filter((r) => r.ok && r.waitReason && r.notBefore);
  return `<div class="bulk-result" role="status"><strong>${bulkResult.changed} application${bulkResult.changed === 1 ? '' : 's'} changed${failed.length ? `, ${failed.length} could not` : ''}.</strong>${failed.length ? `<ul>${failed.map((r) => `<li>${esc(r.name || r.recipeId)}: ${esc(failureText(r.error))}</li>`).join('')}</ul>` : ''}${delayed.length ? `<ul>${delayed.map((r) => `<li>${esc(r.name || r.recipeId)}: ${esc(sourceCheckMessage(r))}</li>`).join('')}</ul>` : ''}<button type="button" id="bulk-dismiss">Dismiss</button></div>`;
}
function savedApplicationView(view, columns = applicationColumns().read()) {
  return {
    query: view.query,
    source: view.source,
    automation: view.automation,
    sort: view.sort,
    columns,
  };
}
const applicationSavedViewScope = (scope) => JSON.stringify([scope, currentUser.user]);
function savedViewsMarkup(view) {
  const current = JSON.stringify(savedApplicationView(view)),
    views = savedViewScope === applicationSavedViewScope(tenantId) ? savedViews : [],
    match = views.find(
      (v) =>
        JSON.stringify(
          savedApplicationView(v.view, applicationColumns().normalize(v.view.columns)),
        ) === current,
    );
  return {
    select: `<label class="saved-views">Saved view<select id="saved-view"><option value="">Not saved</option>${views.map((v) => `<option value="${esc(v.id)}" ${match?.id === v.id ? 'selected' : ''}>${esc(v.name)}</option>`).join('')}</select></label>`,
    actions:
      currentUser.role === 'viewer'
        ? ''
        : `<button id="saved-view-save" type="button">Save this view…</button>${match ? `<button id="saved-view-delete" type="button">Delete view</button>` : ''}`,
  };
}
const applicationSourceNames = {
  evergreen: 'Evergreen',
  winget: 'WinGet',
  github: 'GitHub Releases',
  vendor: 'Vendor feed',
  manual: 'Manual',
  custom: 'Custom',
};

function applicationSourceName(source) {
  return Object.hasOwn(applicationSourceNames, source) ? applicationSourceNames[source] : source;
}
function applicationListContext() {
  const attention = /** @type {Map<string, { first: BrowserAttentionItem, count: number }>} */ (
      new Map()
    ),
    stalls = /** @type {Map<string, BrowserAttentionItem>} */ (new Map());
  if (typeof attentionData !== 'undefined' && attentionData.scope === tenantId)
    for (const item of attentionData.items) {
      if (!item.recipeId) continue;
      const existing = attention.get(item.recipeId);
      if (existing) existing.count++;
      else attention.set(item.recipeId, { first: item, count: 1 });
      if (item.kind === 'update-stalled' && !stalls.has(item.recipeId))
        stalls.set(item.recipeId, item);
    }
  // Category counts need the same newest publication for each purpose as
  // applicationVersionState. Index once instead of rescanning every publication per row.
  const publications = new Map();
  for (const item of state.publication || []) {
    if (item.deletedAt) continue;
    const latest = publications.get(item.recipeId) || new Map();
    const previous = latest.get(!!item.updatesOnly);
    if (!previous || String(item.createdAt) > String(previous.createdAt))
      latest.set(!!item.updatesOnly, item);
    publications.set(item.recipeId, latest);
  }
  return {
    publications,
    attention,
    stalls,
    releases: new Map((state.release || []).map((release) => [release.recipeId, release])),
    subscriptions: new Map((state.subscription || []).map((sub) => [sub.recipeId, sub])),
    readiness: new Map(
      (consoleDetailReady('readiness') ? readinessSummary.recipes : []).map((item) => [
        item.recipeId,
        item,
      ]),
    ),
  };
}

const columnDash = '<span class="muted">—</span>';
const applicationColumnText = (value) =>
  value == null || value === ''
    ? columnDash
    : `<span class="application-column-text" title="${esc(value)}">${esc(value)}</span>`;
const applicationColumnDate = (value) =>
  value && Number.isFinite(Date.parse(value)) ? date(value) : '';
const applicationIsoDate = (value) =>
  Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : '';
const applicationColumnTime = (value) => Date.parse(value) || 0;

/** @param {BrowserApplicationFacts['assignments']} assignments */
function applicationAssignmentsLabel(assignments) {
  if (!assignments) return '';
  if (assignments?.status === 'unassigned') return 'Not assigned';
  if (assignments?.status !== 'assigned') return 'Unknown';
  const labels = {
      required: 'Required',
      available: 'Available',
      availableWithoutEnrollment: 'Available without enrollment',
      uninstall: 'Uninstall',
    },
    entries = Object.entries(assignments.targets || {});
  if (!entries.length) return 'Assigned';
  const counts = entries.map(([intent, targets]) => {
    const values = [
      targets.groups && `${targets.groups} ${targets.groups === 1 ? 'group' : 'groups'}`,
      targets.excluded && `${targets.excluded} excluded`,
      targets.allUsers && 'All users',
      targets.allDevices && 'All devices',
      targets.other && `${targets.other} other`,
    ].filter(Boolean);
    return `${Object.hasOwn(labels, intent) ? labels[intent] : intent}: ${values.join(', ')}`;
  });
  return counts.concat(assignments.partial ? ['Some targets unknown'] : []).join(' · ');
}

/** @param {BrowserApplicationFacts['rollout']} rollout */
function applicationRolloutLabel(rollout) {
  if (rollout?.status === 'active' && rollout.ring)
    return `Ring ${rollout.ring} of ${rollout.rings}`;
  return (
    {
      active: 'In progress',
      paused: 'Paused',
      failed: 'Failed',
      planned: 'Planned',
      completed: 'Completed',
    }[rollout?.status] || ''
  );
}

/** @param {BrowserApplicationFacts['intune']} lines */
function applicationIntuneLabel(lines = []) {
  return lines
    .map(
      ({
        purpose,
        assignedVersion,
        uploadedVersion,
        configurationVersion,
        configurationStatus,
      }) => {
        const prefix = lines.length > 1 ? (purpose === 'update' ? 'Update: ' : 'Install: ') : '';
        const version = [
          assignedVersion,
          uploadedVersion && assignedVersion !== uploadedVersion
            ? `Uploaded ${uploadedVersion}`
            : '',
          configurationStatus &&
            `${configurationVersion ? `${configurationVersion} · ` : ''}Configuration ${configurationStatus}`,
        ]
          .filter(Boolean)
          .join(' · ');
        return version ? prefix + version : '';
      },
    )
    .filter(Boolean)
    .join(' / ');
}

/** @typedef {{recipe: BrowserRecipe, release?: BrowserRelease, facts?: BrowserApplicationFacts, attention?: { first: BrowserAttentionItem, count: number }, needsConfig?: boolean}} ApplicationColumnRow */
/** @param {BrowserRecipe} recipe @param {ReturnType<typeof applicationListContext>} context @returns {ApplicationColumnRow} */
function applicationColumnRow(recipe, context) {
  const check = context.readiness.get(recipe.id);
  return {
    recipe,
    release: context.releases.get(recipe.id),
    facts: state.applicationFacts?.[recipe.id],
    attention: context.attention.get(recipe.id),
    needsConfig: check?.sourceDiscovered && !check.recipeComplete,
  };
}

/** @param {string} id @param {string} heading @param {(row: ApplicationColumnRow) => string | number} value @param {ConsoleColumn<ApplicationColumnRow>['sort']} [sort] */
function applicationTextColumn(id, heading, value, sort = value) {
  return {
    id,
    heading,
    exportFields: [{ heading, text: value }],
    cell: (row) => applicationColumnText(value(row)),
    sort,
  };
}

/** @param {ApplicationColumnRow} row */
function applicationVersionDetails({ recipe, needsConfig }) {
  const version = applicationVersionState(recipe.id);
  const number = version.current || '—';
  const behind = (version.lines || []).find(
    (line) => version.vendor && compareAppVersions(version.vendor, line.version) > 0,
  );
  const update =
    version.state === 'update' && version.current && version.vendor
      ? compareAppVersions(version.vendor, version.current) > 0
        ? `Update available · ${version.vendor}`
        : behind
          ? `${behind.updatesOnly ? 'Update-only app' : 'Install app'} still on ${behind.version}`
          : 'Update available for an older publication'
      : '';
  const status = needsConfig
    ? 'Configuration needed'
    : update ||
      (version.state === 'not-published'
        ? tenantId === 'local'
          ? state.build?.some((build) => build.recipeId === recipe.id)
            ? ''
            : 'Not built'
          : 'Not in Intune yet'
        : version.state === 'unchecked' && !state.tenant.directoryId
          ? 'Not checked'
          : '');
  const delivery = applicationDelivery(recipe.id);
  const vendor = !version.current && version.vendor ? `Vendor ${version.vendor}` : '';
  return {
    number,
    current: version.current,
    vendor,
    status,
    delivery,
    warning: needsConfig || update,
    // The vendor version has its own optional export column.
    exportStatus: !needsConfig && update ? 'Update available' : status,
  };
}

/** @param {ApplicationColumnRow} row */
function applicationVersionCell(row) {
  const { number, vendor, status, delivery, warning } = applicationVersionDetails(row);
  return `<span class="library-version" title="${esc(number)}">${esc(number)}</span>${vendor || status ? `<small class="${warning ? 'warning' : 'muted'}">${vendor ? `<span class="muted">${esc(vendor)}${status ? ' · ' : ''}</span>` : ''}${esc(status)}</small>` : ''}${delivery ? `<small class="inventory-delivery ${delivery[0]}" aria-label="Delivery: ${delivery[1]}"><span aria-hidden="true"></span>${delivery[1]}</small>` : ''}`;
}

function applicationDelivery(id) {
  if (!state.tenant.directoryId) return null;
  const report = applicationDeviceStatus(id);

  const lines =
    typeof applicationLineStatuses === 'function' ? applicationLineStatuses(id) || [] : [];
  const assigned = lines.filter((line) => line.assignedVersion);
  if (assigned.some((line) => line.behindSince || line.state === 'behind'))
    return ['warning', 'Assigned · behind'];
  if (report?.waiting > 0 || state.applicationFacts?.[id]?.rollout?.status === 'active')
    return ['progress', 'In progress'];
  if (report?.reporting > 0 && report.installed === report.reporting)
    return ['current', 'Installed'];
  if (assigned.length && assigned.every((line) => line.state === 'current'))
    return ['current', 'Current'];
  const observed = observedAssignments([id], null);
  if (!assigned.length && observed.kind === 'neutral') return ['muted', 'Not assigned'];
  if (observed.kind === 'assigned' || assigned.length) return ['muted', 'Assigned'];
  return ['muted', 'Not checked'];
}

/** The update policy as the column shows it, so sorting follows the visible text. @param {ReturnType<typeof policyFor>} policy */
function applicationPolicyLabel(policy) {
  return { current: 'Default', rings: 'Update rings', off: 'Manual' }[policy.mode] || policy.label;
}

/** @param {ApplicationColumnRow} row */
function applicationPolicyDetails({ recipe }) {
  const policy = policyFor(recipe.id);
  const label = applicationPolicyLabel(policy);
  const covered = policy.deployments?.filter((line) => line.covered);
  const notes = [
    covered?.length && covered.length < policy.deployments.length
      ? covered[0].updatesOnly
        ? 'Update only'
        : 'Install only'
      : '',
    policy.paused ? 'Paused' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return { policy, label, notes };
}

/** @param {ApplicationColumnRow} row */
function applicationPolicyCell(row) {
  const { policy, label, notes } = applicationPolicyDetails(row);
  return `<span${policy.mode === 'current' ? ' class="muted"' : ''} title="${esc(policy.label)}">${esc(label)}</span>${notes ? `<small class="warning">${notes}</small>` : ''}`;
}

/** @param {ApplicationColumnRow} row */
function applicationInstallationCell({ recipe }) {
  if (!state.tenant.directoryId) return '<span class="muted">Local only</span>';
  const status = applicationDeviceStatus(recipe.id);
  if (!status) return '<span class="muted">Not reported yet</span>';
  const collected = workspaceRelativeTime(status.collectedAt);
  if (!status.reporting)
    return `<span class="muted"${collected ? ` title="${esc(collected)}"` : ''}>No devices reported</span>`;
  const { failed } = status,
    installed = consoleNumber(status.installed),
    reporting = consoleNumber(status.reporting),
    description = [
      `${installed} of ${reporting} installed`,
      failed ? `${consoleNumber(failed)} failed` : '',
      status.unknown ? `${consoleNumber(status.unknown)} unknown` : '',
      collected,
    ]
      .filter(Boolean)
      .join(' · ');
  return `<span class="library-installation" role="img" aria-label="${esc(description)}" title="${esc(description)}"><span>${installed} / ${reporting}${failed ? ` <span class="warning">· ${consoleNumber(failed)} failed</span>` : ''}</span><meter class="library-installation-meter${failed ? ' warning' : ''}" max="${status.reporting}" value="${status.installed}" aria-hidden="true"></meter></span>${status.noSignedInUserDevices ? reportNoSignedInUserNote(status.noSignedInUserDevices) : ''}`;
}

/** @param {ApplicationColumnRow} row */
function applicationLastCheckedCell({ release }) {
  const value = release?.checkedAt;
  const relative = workspaceRelativeTime(value);
  if (!relative) return columnDash;
  const full = new Date(value).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'long' });
  return `<time datetime="${esc(value)}" title="${esc(full)}">${esc(relative)}</time>`;
}

/** The failures of the Installations column with the age of the report. @param {ApplicationColumnRow} row */
function applicationFailedDevicesCell({ recipe }) {
  const status = applicationDeviceStatus(recipe.id);
  if (!status) return columnDash;
  const old = Date.now() - Date.parse(status.collectedAt) > 24 * 3600000,
    text = [
      consoleNumber(status.failed),
      old && 'old report',
      workspaceRelativeTime(status.collectedAt),
    ]
      .filter(Boolean)
      .join(' · ');
  return `<span class="application-column-text${old ? ' muted' : ''}" title="${esc(text)}">${esc(text)}</span>`;
}

// Each CSV row is a new object. Read a composite cell once for all of its fields.
/** @template T @param {(row:ApplicationColumnRow)=>T} read */
function applicationExportValue(read) {
  const values = /** @type {WeakMap<ApplicationColumnRow,T>} */ (new WeakMap());
  return (/** @type {ApplicationColumnRow} */ row) => {
    if (!values.has(row)) values.set(row, read(row));
    return values.get(row);
  };
}
const exportVersion = applicationExportValue(applicationVersionDetails),
  exportPolicy = applicationExportValue(applicationPolicyDetails),
  exportDeviceReport = applicationExportValue(({ recipe }) =>
    state.tenant.directoryId ? applicationDeviceStatus(recipe.id) : null,
  ),
  failedDevicesField = {
    heading: 'Failed devices',
    text: (row) => exportDeviceReport(row)?.failed,
  };

function applicationCopyName(r) {
  return `<span class="inventory-copy"><button type="button" aria-label="Copy name of ${esc(r.name)}" title="Copy application name" data-copy-name="${esc(r.name)}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M5 16H3V3h13v2"/></svg></button></span>`;
}
function copyApplicationName(copy) {
  navigator.clipboard?.writeText(copy.getAttribute('data-copy-name')).then(
    () => toast('Name copied.'),
    () => toast('Copy unavailable.', true),
  ) ?? toast('Copy unavailable.', true);
}
/** @type {ConsoleColumn<ApplicationColumnRow>[]} */
const applicationColumnDefinitions = [
  {
    id: 'name',
    width: 320,
    minWidth: 220,
    heading: 'Application',
    fixed: true,
    exportFields: [
      { heading: 'Application', text: ({ recipe }) => recipe.name },
      { heading: 'Publisher', text: ({ recipe }) => recipe.publisher },
      { heading: 'Profile', text: ({ recipe }) => recipe.profileName || 'Default' },
      { heading: 'Architecture', text: ({ recipe }) => recipe.architecture },
    ],
    sort: ({ recipe }) => recipe.name,
    cell: ({ recipe: r }) =>
      `<a class="library-identity" href="${esc(applicationHref(r.id))}">${icon(r)}<span><strong title="${esc(r.name)}">${esc(r.name)}</strong><small title="${esc(`${r.publisher || ''} · ${r.profileName || 'Default'} · ${r.architecture || ''}`)}">${esc(r.publisher)} · ${esc(r.profileName || 'Default')} · ${esc(r.architecture)}</small>${applicationBehindMarkers(r.id)}</span></a>${applicationCopyName(r)}`,
  },
  {
    id: 'version',
    width: 205,
    minWidth: 175,
    heading: 'Version',
    default: true,
    // Sorts on the number the cell shows; an application with nothing in Intune shows a dash.
    sort: ({ recipe }) => applicationVersionState(recipe.id).current || '',
    exportFields: [
      { heading: 'Version', text: (row) => exportVersion(row).current },
      { heading: 'Version status', text: (row) => exportVersion(row).exportStatus },
      { heading: 'Delivery', text: (row) => exportVersion(row).delivery?.[1] },
    ],
    cell: applicationVersionCell,
  },
  {
    id: 'policy',
    width: 156,
    minWidth: 135,
    heading: 'Update policy',
    default: true,
    sort: ({ recipe }) => {
      const p = policyFor(recipe.id);
      return applicationPolicyLabel(p) + (p.paused ? ' · Paused' : '');
    },
    exportFields: [
      { heading: 'Update policy', text: (row) => exportPolicy(row).label },
      { heading: 'Policy notes', text: (row) => exportPolicy(row).notes },
    ],
    cell: applicationPolicyCell,
  },
  {
    id: 'installations',
    width: 192,
    minWidth: 180,
    heading: 'Installations',
    default: true,
    sort: ({ recipe }) => applicationDeviceStatus(recipe.id)?.installed ?? -1,
    exportFields: [
      { heading: 'Installed devices', text: (row) => exportDeviceReport(row)?.installed },
      { heading: 'Reporting devices', text: (row) => exportDeviceReport(row)?.reporting },
      failedDevicesField,
      { heading: 'Unknown devices', text: (row) => exportDeviceReport(row)?.unknown },
      {
        heading: 'Installation status',
        text: (row) => {
          if (!state.tenant.directoryId) return 'Local only';
          const report = exportDeviceReport(row);
          if (!report) return 'Not reported yet';
          return report.reporting ? '' : 'No devices reported';
        },
      },
    ],
    cell: applicationInstallationCell,
  },
  applicationTextColumn(
    'intune',
    'In Intune',
    ({ facts }) => applicationIntuneLabel(facts?.intune),
    ({ facts }) =>
      facts?.intune?.find((line) => line.assignedVersion)?.assignedVersion ||
      facts?.intune?.[0]?.uploadedVersion ||
      '',
  ),
  applicationTextColumn('vendor-version', 'Vendor version', ({ release }) => release?.version),
  {
    id: 'last-checked',
    heading: 'Last checked',
    exportFields: [
      { heading: 'Last checked', text: ({ release }) => applicationIsoDate(release?.checkedAt) },
    ],
    cell: applicationLastCheckedCell,
    sort: ({ release }) => applicationColumnTime(release?.checkedAt),
  },
  {
    ...applicationTextColumn(
      'last-upload',
      'Last upload',
      ({ facts }) => applicationColumnDate(facts?.lastUploadAt),
      ({ facts }) => applicationColumnTime(facts?.lastUploadAt),
    ),
    exportFields: [
      { heading: 'Last upload', text: ({ facts }) => applicationIsoDate(facts?.lastUploadAt) },
    ],
  },
  applicationTextColumn('assignments', 'Assignments', ({ facts }) =>
    applicationAssignmentsLabel(facts?.assignments),
  ),
  applicationTextColumn('rollout', 'Rollout', ({ facts }) =>
    applicationRolloutLabel(facts?.rollout),
  ),
  {
    id: 'failed-devices',
    heading: 'Failed devices',
    exportFields: [
      failedDevicesField,
      {
        heading: 'Failed devices report date',
        text: (row) => applicationIsoDate(exportDeviceReport(row)?.collectedAt),
      },
    ],
    cell: applicationFailedDevicesCell,
    sort: ({ recipe }) => applicationDeviceStatus(recipe.id)?.failed ?? -1,
  },
  applicationTextColumn('jobs', 'Jobs', ({ facts }) =>
    (facts?.jobs || [])
      .map(
        ({ kind, status, count }) =>
          `${count > 1 ? count + ' ' : ''}${kind === 'publish' ? 'Upload' : 'Build'} ${status}`,
      )
      .join(' · '),
  ),
  {
    id: 'attention',
    heading: 'Needs attention',
    exportFields: [
      { heading: 'Open items', text: ({ attention }) => attention?.count },
      { heading: 'Most important item', text: ({ attention }) => attention?.first.title },
    ],
    sort: ({ attention }) => attention?.count || 0,
    cell: ({ attention }) => {
      if (!attention) return columnDash;
      const label = `${attention.count} · ${attention.first.title}`;
      return `<a class="application-column-text" title="${esc(label)}" href="#overview?attention=${esc(encodeURIComponent(attention.first.id))}">${esc(label)}</a>`;
    },
  },
  applicationTextColumn('source', 'Source', ({ recipe }) => applicationSourceName(recipe.source)),
  applicationTextColumn('architecture', 'Architecture', ({ recipe }) => recipe.architecture),
  applicationTextColumn('install-context', 'Installation context', ({ recipe }) =>
    installationContextLabel(recipe.installContext || 'system'),
  ),
  {
    id: 'actions',
    width: 164,
    minWidth: 155,
    heading: 'Actions',
    fixed: true,
    cell: ({ recipe }) => {
      if (tenantId === 'local' && !consoleDetailReady('readiness')) return '';
      const check = recipeReadinessCheck(recipe.id);
      // An incomplete recipe offers the step that unblocks it.
      return tenantId !== 'local'
        ? button('Deploy to Intune', 'guided-deploy', recipe.id, 'quiet-action')
        : check?.sourceDiscovered && !check.recipeComplete
          ? button('Configure recipe', 'edit-app', recipe.id)
          : recipeBuildAction(recipe, false);
    },
  },
];
let applicationColumnChooser;
function applicationColumns() {
  return (applicationColumnChooser ||= createColumnChooser(
    'applications',
    // Any automatic column can absorb spare space. The layout sets the actual
    // resize limit after reserving the other visible columns' minimum widths.
    applicationColumnDefinitions.map((column) => ({
      minWidth: 140,
      width: 170,
      maxWidth: Number.MAX_SAFE_INTEGER,
      ...column,
    })),
    () => currentUser.user,
  ));
}

function applicationHasOptionalColumns() {
  const chooser = applicationColumns();
  // Only these columns need the extra server data; the others render from the loaded state.
  return chooser.read().some((id) => serverApplicationColumns.has(id));
}

const serverApplicationColumns = new Set([
  'intune',
  'last-upload',
  'assignments',
  'rollout',
  'jobs',
]);
/** @type {WeakMap<BrowserState, Promise<void> | 'unavailable'>} */
const applicationFactsRequests = new WeakMap();
/** @param {() => void} repaint @param {boolean} [retry] */
function loadApplicationFacts(repaint, retry = false) {
  const snapshot = state,
    { valid } = applicationSnapshot(),
    scope = tenantId,
    previous = applicationFactsRequests.get(snapshot);
  if (
    !applicationHasOptionalColumns() ||
    snapshot.applicationFacts ||
    (previous && previous !== 'unavailable') ||
    (previous === 'unavailable' && !retry)
  )
    return;
  const repaintWithFocus = () => {
    if (page !== 'catalog' || !applicationHasOptionalColumns()) return;
    const focused = /** @type {HTMLInputElement} */ (document.activeElement),
      id = focused?.id;
    applicationColumns().preserveMenu(repaint);
    if (id === 'library-search') {
      const next = $('#library-search');
      next.focus();
      next.setSelectionRange(focused.selectionStart, focused.selectionEnd);
    } else if (id === 'application-facts-retry' || id === 'application-facts-status') {
      ($('#application-facts-status') || $('#applications-columns-button'))?.focus();
    } else if (id && id !== 'applications-columns-button') document.getElementById(id)?.focus();
  };
  const finish = (facts) => {
    applicationFactsRequests.delete(snapshot);
    if (!valid()) return;
    if (facts) snapshot.applicationFacts = facts;
    else applicationFactsRequests.set(snapshot, 'unavailable');
    repaintWithFocus();
  };
  const request = api(`/tenants/${scope}/state?applicationFacts=1`).then(
    (data) => finish(data?.applicationFacts),
    () => finish(undefined),
  );
  applicationFactsRequests.set(snapshot, request);
  if (retry) repaintWithFocus();
}

const applicationCategories = [
  ['all', 'All'],
  ['update', 'Update available'],
  ['current', 'Up to date'],
  ['paused', 'Paused'],
];
// Keep single choices in the original saved-view format.
function applicationFilters(view) {
  const values = view.automation.split('+');
  const category = applicationCategories.find(([id]) => values.includes(id))?.[0] || 'all',
    updates = values.find((v) => v === 'on' || v === 'off') || 'all';
  return {
    category,
    updates,
    filters: [
      {
        id: 'source',
        label: 'Source',
        options: Object.entries(applicationSourceNames),
        value: view.source,
      },
      {
        id: 'updates',
        label: 'Updates',
        options: [
          ['on', 'Updating automatically'],
          ['off', 'Not updating'],
        ],
        value: updates,
      },
    ],
  };
}
function applicationRows(view, context = applicationListContext(), counts = null) {
  const { category, updates } = applicationFilters(view);
  const words = view.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rows = state.recipe.filter((r) => {
    const sub = context.subscriptions.get(r.id);
    if (
      (view.source !== 'all' && view.source !== r.source) ||
      (updates === 'on' && (!sub?.enabled || sub.paused)) ||
      (updates === 'off' && sub?.enabled) ||
      !words.every((w) =>
        `${r.name} ${r.publisher} ${r.profileName || 'Default'}`.toLowerCase().includes(w),
      )
    )
      return false;
    const paused = sub?.enabled && sub.paused;
    const vendor = context.releases.get(r.id)?.version,
      latest = context.publications.get(r.id);
    const version =
      vendor && latest?.size
        ? [...latest.values()].some(
            (p) => vendor !== p.version && compareAppVersions(vendor, p.version) > 0,
          )
          ? 'update'
          : 'current'
        : 'unchecked';
    if (counts) {
      counts.all++;
      if (paused) counts.paused++;
      if (version === 'update' || version === 'current') counts[version]++;
    }
    return category === 'all' || (category === 'paused' ? paused : version === category);
  });
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const key = view.sort.replace(/-desc$/, ''),
    desc = view.sort.endsWith('-desc');
  const column = applicationColumnDefinitions.find((column) => column.id === key),
    value =
      column?.sort ||
      (({ recipe, release }) =>
        key === 'checked'
          ? -applicationColumnTime(release?.checkedAt)
          : key === 'publisher'
            ? recipe.publisher
            : recipe.name),
    values =
      key === 'name'
        ? null
        : new Map(rows.map((recipe) => [recipe.id, value(applicationColumnRow(recipe, context))]));
  rows.sort((a, b) => {
    const x = values ? values.get(a.id) : a.name,
      y = values ? values.get(b.id) : b.name;
    return (
      (desc ? -1 : 1) *
        (typeof x === 'number' && typeof y === 'number'
          ? x - y
          : collator.compare(String(x ?? ''), String(y ?? ''))) ||
      collator.compare(a.name, b.name) ||
      collator.compare(a.profileName, b.profileName)
    );
  });
  return rows;
}
function applicationEmptyMarkup() {
  if (state.recipe.length)
    return `<div class="list-empty">${empty('No matching applications', 'Try another search or clear the filters.')}<div class="list-empty-actions"><button id="library-empty-clear" type="button">Clear filters</button></div></div>`;
  return `<div class="list-empty">${empty(currentUser.role === 'viewer' ? 'No applications yet' : 'Add your first application', currentUser.role === 'viewer' ? 'This customer has no applications in the workspace.' : 'Browse the catalogue or add your own application.')}<div class="list-empty-actions"><a href="#discover" class="button">Browse catalogue</a>${currentUser.role !== 'viewer' ? button('Add application', 'add-app', '', 'primary') : ''}</div></div>`;
}
function applicationUpdateStallMarkup(
  recipeId,
  item = (typeof attentionData !== 'undefined' && attentionData.scope === tenantId
    ? attentionData.items
    : []
  ).find((row) => row.recipeId === recipeId && row.kind === 'update-stalled'),
) {
  return item
    ? `<small class="warning" title="${esc(item.detail)}">${esc(item.detail)} <a href="${esc(applicationHref(recipeId))}">Open application</a></small>`
    : '';
}
function applicationBehindMarkers(recipeId) {
  if (typeof applicationLineStatuses !== 'function') return '';
  return (applicationLineStatuses(recipeId) || [])
    .filter((line) => line.behindSince)
    .map(
      (line) =>
        `<small class="warning">${line.purpose === 'install' ? 'Installation' : 'Update-only'} · Behind since <time datetime="${esc(line.behindSince)}">${esc(date(line.behindSince))}</time></small>`,
    )
    .join('');
}
function applicationSnapshot() {
  const snapshot = state,
    session = currentUser,
    owner = session.user,
    scope = tenantId,
    directory = state.tenant.directoryId,
    generation = typeof startupGeneration === 'undefined' ? 0 : startupGeneration;
  const sameSession = () =>
    tenantId === scope &&
    (!state.tenant?.id || state.tenant.id === scope) &&
    currentUser === session &&
    currentUser.user === owner &&
    (typeof startupGeneration === 'undefined' || startupGeneration === generation);
  return {
    sameSession,
    valid: () => sameSession() && state === snapshot && state.tenant?.directoryId === directory,
  };
}

function applicationExportFields(columns) {
  // Architecture and Failed devices can each appear in two visible cells.
  const fields = new Map();
  for (const column of columns)
    for (const field of column.exportFields || [])
      if (!fields.has(field.heading)) fields.set(field.heading, field);
  return [...fields.values()];
}

function applicationExportDate(today = new Date()) {
  return [
    today.getFullYear(),
    String(today.getMonth() + 1).padStart(2, '0'),
    String(today.getDate()).padStart(2, '0'),
  ].join('-');
}

function applicationExportScope() {
  const rows = applicationList.rows.length,
    columns = applicationList.fields.length;
  return `${rows} matching application${rows === 1 ? '' : 's'}, ${columns} column${columns === 1 ? '' : 's'}`;
}

// The export waiting for optional data. It outlives a repaint of the page.
/** @type {{valid: () => boolean} | null} */
let applicationExport = null;
const applicationExportBusy = () => !!applicationExport?.valid();
function paintApplicationExport() {
  const trigger = /** @type {HTMLButtonElement | null} */ ($('#application-export-menu-button'));
  if (!trigger) return;
  const busy = applicationExportBusy();
  trigger.disabled = busy || !applicationList?.rows.length;
  if (busy) trigger.setAttribute('aria-busy', 'true');
  else trigger.removeAttribute('aria-busy');
  $('#application-export-label').textContent = busy ? 'Exporting…' : 'Export';
}

function applicationExportMenu() {
  const busy = applicationExportBusy();
  return `<button type="button" id="application-export-menu-button" popovertarget="application-export-menu" aria-haspopup="menu" aria-expanded="false" aria-controls="application-export-menu" ${busy ? 'aria-busy="true" ' : ''}${busy || !applicationList.rows.length ? 'disabled' : ''}><span id="application-export-label">${busy ? 'Exporting…' : 'Export'}</span>${columnIcon('m6 9 6 6 6-6')}</button><div id="application-export-menu" class="row-menu application-add-menu" popover="auto" role="menu" aria-labelledby="application-export-menu-button"><button type="button" role="menuitem" tabindex="-1" id="application-export-csv">Applications as CSV<small class="muted" id="application-export-scope">${applicationExportScope()}</small></button></div>`;
}

async function exportApplications(repaint) {
  const { valid, sameSession, signature, columns, fields, rows } = applicationList;
  if (!valid() || !rows.length || applicationExportBusy()) return;
  applicationExport = null;
  if (
    !state.applicationFacts &&
    columns.some((column) => serverApplicationColumns.has(column.id))
  ) {
    const members = new Set(rows),
      attempt = { valid };
    applicationExport = attempt;
    loadApplicationFacts(repaint, true);
    paintApplicationExport();
    await applicationFactsRequests.get(state);
    // After a refresh of the data, a later export may have taken over.
    if (applicationExport !== attempt) return;
    applicationExport = null;
    paintApplicationExport();
    if (!sameSession() || page !== 'catalog') return;
    if (
      !valid() ||
      applicationList?.signature !== signature ||
      rows.length !== applicationList.rows.length ||
      applicationList.rows.some((row) => !members.has(row)) ||
      columns.length !== applicationList.columns.length ||
      columns.some((column, index) => column.id !== applicationList.columns[index].id)
    ) {
      toast('The list changed. Export again.');
      return;
    }
    if (!state.applicationFacts) {
      toast('Applications were not exported. Optional column data is unavailable.', true);
      return;
    }
  }
  const context = applicationListContext();
  const csv = consoleCsv([
    fields.map((column) => column.heading),
    ...applicationList.rows.map((recipe) => {
      const row = applicationColumnRow(recipe, context);
      return fields.map((column) => column.text(row));
    }),
  ]);
  downloadConsoleCsv(`applications-${applicationExportDate()}.csv`, csv);
}

function applicationAddActions() {
  if (currentUser.role === 'viewer')
    return '<a href="#discover" class="button">Browse catalogue</a>';
  return `<button type="button" id="application-add-menu-button" popovertarget="application-add-menu" aria-haspopup="menu" aria-expanded="false" aria-controls="application-add-menu">More ways to add<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button><div id="application-add-menu" class="row-menu application-add-menu" popover="auto" role="menu" aria-labelledby="application-add-menu-button"><a href="#discover" role="menuitem" tabindex="-1">Browse catalogue</a><button type="button" role="menuitem" tabindex="-1" data-action="track-github">Track GitHub repository…</button><button type="button" role="menuitem" tabindex="-1" data-action="import-app">Import application manifest…</button></div>${button('Add application', 'add-app', '', 'primary')}`;
}
function bindApplicationMenu(id) {
  const menu = /** @type {HTMLElement | null} */ (document.querySelector?.('#' + id));
  if (!menu) return;
  const trigger = $('#' + id + '-button'),
    items = Array.from(
      /** @type {NodeListOf<HTMLElement>} */ (menu.querySelectorAll('[role="menuitem"]')),
    );
  const close = () => {
    menu.hidePopover();
    trigger.focus();
  };
  const open = (item) => {
    menu.showPopover();
    item.focus();
  };
  menu.addEventListener('beforetoggle', (e) =>
    trigger.setAttribute('aria-expanded', String(e.newState === 'open')),
  );
  trigger.addEventListener('click', (e) => {
    e.preventDefault();
    if (menu.matches(':popover-open')) close();
    else open(items[0]);
  });
  trigger.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    open(items[e.key === 'ArrowDown' ? 0 : items.length - 1]);
  });
  menu.addEventListener('keydown', (e) => {
    const current = items.findIndex((item) => item === document.activeElement);
    const next = {
      ArrowDown: (current + 1) % items.length,
      ArrowUp: (current + items.length - 1) % items.length,
      Home: 0,
      End: items.length - 1,
    };
    if (Object.hasOwn(next, e.key)) {
      e.preventDefault();
      items[next[e.key]].focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Tab') {
      close();
    } else if (e.key === ' ') {
      e.preventDefault();
      items[current]?.click();
    }
  });
  // Close before a menu command opens a dialog so dismissal restores focus to the trigger.
  menu.addEventListener(
    'click',
    (e) => {
      if (e.target instanceof Element && e.target.closest('[role="menuitem"]')) close();
    },
    true,
  );
}
function applicationLibrary() {
  const view = applicationView(),
    chooser = applicationColumns(),
    ids = chooser.read(),
    waitingForFacts = !state.applicationFacts && ids.some((id) => serverApplicationColumns.has(id)),
    factsUnavailable = applicationFactsRequests.get(state) === 'unavailable',
    factsStatus = waitingForFacts
      ? `<div id="application-facts-status" class="application-facts-status muted" role="status" tabindex="-1">${factsUnavailable ? 'Optional column data unavailable. <button id="application-facts-retry" type="button" class="quiet-action">Retry</button>' : 'Loading optional column data…'}</div>`
      : '';
  const optionalSorts = applicationColumnDefinitions
    .filter(
      (column) =>
        column.sort &&
        !chooser.defaults.includes(column.id) &&
        (ids.includes(column.id) || view.sort.replace(/-desc$/, '') === column.id),
    )
    .flatMap(({ id, heading }) => [
      [id, `${heading} ascending`],
      [id + '-desc', `${heading} descending`],
    ]);

  const results = applicationResults(view),
    density = inventoryDensity('applications', currentUser.user);
  const sort = inventorySelect(
    'library-sort',
    'Sort by',
    [
      ['name', 'Application A–Z'],
      ['name-desc', 'Application Z–A'],
      ['publisher', 'Publisher A–Z'],
      ['checked', 'Recently checked'],
      ['version', 'Version ascending'],
      ['version-desc', 'Version descending'],
      ['policy', 'Update policy A–Z'],
      ['policy-desc', 'Update policy Z–A'],
      ['installations', 'Installations ascending'],
      ['installations-desc', 'Installations descending'],
      ...optionalSorts,
    ],
    view.sort,
  );
  const saved = savedViewsMarkup(view);
  const controls =
    chooser.markup(ids) +
    `<button type="button" id="application-view-menu-button" popovertarget="application-view-menu" aria-controls="application-view-menu" aria-expanded="false">View</button><div id="application-view-menu" popover="auto" role="group" aria-labelledby="application-view-menu-button"><div id="application-saved-view-select">${saved.select}</div>${inventoryDensityMenu(density.height)}${sort}<div id="application-saved-views">${saved.actions}</div></div>`;
  return (
    title(
      '',
      'Applications',
      'Everything this customer deploys, with its current version, update policy and installations.',
      applicationExportMenu() + applicationAddActions(),
    ) +
    (consoleDetailReady('readiness')
      ? ''
      : `<p class="muted" role="status">${readinessLoadingText()}</p>`) +
    `<div id="application-inventory" data-density="${density.height}">${inventoryToolbar({ ...applicationFilters(view), categories: applicationCategories, counts: applicationList.counts, query: view.query, hint: 'Search applications', controls })}${factsStatus}<section id="application-results" class="library-surface">${results}</section></div>`
  );
}
// Shared by Applications, Intune apps, Catalogue, Packages and retention.
function listRange(page, size, total, noun) {
  const format = (n) => n.toLocaleString();
  return `${total ? `${format((page - 1) * size + 1)}–${format(Math.min(page * size, total))}` : '0'} of ${format(total)} ${noun}`;
}
/**
 * @param {{
 *   id: string,
 *   page: number,
 *   pages: number,
 *   range: string,
 *   size: number | string,
 *   sizes?: Array<number | string>,
 *   previous?: string,
 *   next?: string,
 * }} options
 */
function listPager({ id, page, pages, range, size, sizes = [], previous, next }) {
  const sizeControl = sizes.length
    ? `<label>Rows per page<select id="${id}-size">${sizes.map((value) => `<option value="${value}" ${size === value ? 'selected' : ''}>${value === 'all' ? 'All' : value}</option>`).join('')}</select></label>`
    : `<span>Rows per page <strong>${size}</strong></span>`;
  return `<nav class="table-pager" aria-label="Results pages">${sizeControl}<div class="table-pager-controls"><span id="${id}-range" role="status">${esc(range)}</span><button type="button" id="${previous || id + '-prev'}" ${page === 1 ? 'disabled' : ''}>Previous</button><span id="${id}-page">Page ${page} of ${pages}</span><button type="button" id="${next || id + '-next'}" ${page === pages ? 'disabled' : ''}>Next</button></div></nav>`;
}

function listPagerFocus(id, previous = id + '-prev') {
  const target = document.activeElement?.id;
  return () => {
    if ([previous, id + '-next', id + '-size'].includes(target)) {
      const current = /** @type {HTMLButtonElement | null} */ (document.getElementById(target));
      const fallback = document.getElementById(target === previous ? id + '-next' : previous);
      (current?.disabled ? fallback : current)?.focus({ preventScroll: true });
    }
  };
}

function applicationResults(view) {
  const context = applicationListContext(),
    counts = { all: 0, update: 0, current: 0, paused: 0 },
    rows = applicationRows(view, context, counts),
    chooser = applicationColumns(),
    ids = chooser.read(),
    canSelect = currentUser.role !== 'viewer',
    columns = chooser.visible(ids).filter((column) => canSelect || column.id !== 'actions'),
    custom = ids.join(',') !== chooser.defaults.join(','),
    waitingForFacts = !state.applicationFacts && ids.some((id) => serverApplicationColumns.has(id));
  // Columns stay out: changing them keeps the loaded rows and the position.
  const signature = JSON.stringify(savedApplicationView(view, [])),
    loaded = inventoryLimit(
      signature === applicationList?.signature ? applicationList.loaded : 0,
      rows.length,
    );
  const markup = (from, to) =>
    rows
      .slice(from, to)
      .map((r) => {
        const row = applicationColumnRow(r, context),
          stalled =
            typeof applicationLineStatuses === 'function' && applicationLineStatuses(r.id)
              ? ''
              : applicationUpdateStallMarkup(r.id, context.stalls.get(r.id) || null);
        return `<tr data-application-row>${canSelect ? `<td class="select-column"><input type="checkbox" class="row-select" data-select-application="${esc(r.id)}" ${applicationSelection.has(r.id) ? 'checked' : ''} aria-label="Select ${esc(r.name)}"></td>` : ''}${columns.map((column) => `<td class="table-column-${esc(column.id)}">${waitingForFacts && serverApplicationColumns.has(column.id) ? '' : column.cell(row) || columnDash}</td>`).join('')}</tr>${stalled ? `<tr><td colspan="${columns.length + Number(canSelect)}">${stalled}</td></tr>` : ''}`;
      })
      .join('');
  if (
    signature === applicationList?.signature &&
    !applicationReturn &&
    typeof window !== 'undefined' &&
    window.scrollY
  )
    applicationReturn = applicationAnchor();
  const restart = !!applicationList && signature !== applicationList.signature;
  applicationList = {
    ...applicationSnapshot(),
    fields: applicationExportFields(columns),
    signature,
    rows,
    columns,
    markup,
    counts,
    loaded,
    restart,
  };
  return `<div id="application-bulk-result">${canSelect ? bulkResultMarkup() : ''}</div><div id="application-selection">${selectionMarkup(rows)}</div><div id="application-table-scroll" class="table-wrap"><table class="library-table" data-managed-sort${custom ? ' data-custom-columns' : ''}><thead><tr>${canSelect ? `<th class="select-column"><input type="checkbox" id="bulk-all" aria-label="Select all ${rows.length} applications" ${rows.length ? '' : 'disabled'}></th>` : ''}${columns.map((column) => consoleColumnHeading(column, view.sort, 'data-library-sort', 'applications')).join('')}</tr></thead><tbody>${markup(0, loaded)}</tbody></table></div>${!rows.length ? applicationEmptyMarkup() : ''}<div class="inventory-count"><span>${inventoryCount(loaded, rows.length, 'applications')}</span><span class="visually-hidden" role="status"></span></div>`;
}
function updateApplicationResults(view) {
  replaceConsoleResults($('#application-results'), applicationResults(view));
  $('#application-export-scope').textContent = applicationExportScope();
  paintApplicationExport();
  bindApplicationLibrary({ resultsOnly: true });
  bindImageFallbacks($('#application-results'));
}
function bindApplicationLibrary({ resultsOnly = false } = {}) {
  if (page !== 'catalog') {
    applicationDrawer?.close(false);
    for (const observer of applicationObservers) observer?.disconnect();
    applicationObservers = [];
    if (applicationScope && state?.tenant) syncApplicationScope();
    if (!page.startsWith('application/')) applicationReturn = null;
    return;
  }
  const view = applicationView();
  const renderTableView = () => {
    const viewOpen = $('#application-view-menu')?.matches?.(':popover-open'),
      focusId = document.activeElement?.id;
    render();
    if (viewOpen) {
      $('#application-view-menu').showPopover();
      if (focusId) document.getElementById(focusId)?.focus();
    }
  };
  const update = (key, value) => {
    view[key] = value;
    view.page = 1;
    if (key === 'sort') return renderTableView();
    updateApplicationResults(view);
    updateApplicationSavedViews(view, tenantId);
    const { category, filters } = applicationFilters(view);
    for (const button of document.querySelectorAll('[data-category]'))
      button.setAttribute(
        'aria-pressed',
        String(button.getAttribute('data-category') === category),
      );
    $('.inventory-labels').innerHTML = inventoryLabels(
      filters.filter((f) => f.value !== 'all'),
      view.query,
    );
    $('#library-clear').onclick = clearFilters;
  };
  if (!resultsOnly) {
    bindApplicationMenu('application-add-menu');
    bindApplicationMenu('application-export-menu');
    $('#application-export-csv').onclick = () => exportApplications(renderTableView);
    $('#application-view-menu').onbeforetoggle = (event) =>
      $('#application-view-menu-button').setAttribute(
        'aria-expanded',
        String(event.newState === 'open'),
      );
    $('#library-search').oninput = (event) => {
      view.query = /** @type {HTMLInputElement} */ (event.target).value;
      view.page = 1;
      updateApplicationResults(view);
      $('#library-clear').hidden =
        !view.query && applicationFilters(view).filters.filter((f) => f.value !== 'all').length < 2;
      updateApplicationSavedViews(view, tenantId);
    };
    $('#library-sort').onchange = (e) =>
      update('sort', /** @type {HTMLSelectElement} */ (e.target).value);
    const root = $('#application-inventory');
    const choose = (cat, mode) =>
      update('automation', [cat, mode].filter((v) => v !== 'all').join('+') || 'all');
    if (root.querySelectorAll)
      bindInventoryToolbar(root, {
        category(id) {
          choose(id, applicationFilters(view).updates);
          $(`[data-category="${id}"]`)?.focus();
        },
        filter(id, value) {
          if (id === 'source') update('source', value);
          else choose(applicationFilters(view).category, value);
          $('#inventory-filter-button').focus();
        },
        density(height) {
          inventoryDensity('applications', currentUser.user).write(height);
          root.dataset.density = String(height);
        },
      });
  }
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-library-sort]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        const key = b.dataset.librarySort;
        update('sort', view.sort === key ? key + '-desc' : key);
        /** @type {HTMLElement} */ (document.querySelector(`[data-library-sort="${key}"]`))?.focus({
          preventScroll: true,
        });
      }),
  );
  const clearFilters = () => {
    if (view.overview) history.replaceState(null, '', '#catalog');
    Object.assign(view, { query: '', source: 'all', automation: 'all', page: 1 });
    render();
    $('#library-search').focus();
  };
  if (!resultsOnly) $('#library-clear').onclick = clearFilters;
  if ($('#library-empty-clear')) $('#library-empty-clear').onclick = clearFilters;
  document
    .querySelectorAll('[data-category]')
    .forEach(
      (b) =>
        (b.querySelector('span').textContent =
          applicationList.counts[b.getAttribute('data-category')]),
    );
  const tableScroll = $('#application-table-scroll');
  if (tableScroll) {
    bindAppRowMenus(tableScroll);
    const selectedText = () => {
      const { type, anchorNode, anchorOffset, focusNode, focusOffset } = window.getSelection();
      return type === 'Range' ? [anchorNode, anchorOffset, focusNode, focusOffset] : null;
    };
    let selectedBefore = null;
    tableScroll.onpointerdown = () => {
      selectedBefore = selectedText();
    };
    tableScroll.onclick = (event) => {
      const target = /** @type {Element} */ (event.target);
      const copy = target.closest('[data-copy-name]');
      if (copy) return copyApplicationName(copy);
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button) return;
      const link = target.closest('.library-identity');
      if (link) event.preventDefault();
      // A mouse click that ends a new text selection does not open anything. Pressing on a
      // link keeps an older selection, which must not get in the way.
      if (event.detail && selectedText()?.some((part, i) => part !== selectedBefore?.[i])) return;
      if (link) return openApplicationDrawer(link);
      if (target.closest('a, button, input, select, label, .select-column, .table-column-actions'))
        return;
      const row = target.closest('[data-application-row]');
      /** @type {HTMLAnchorElement | null} */ (row?.querySelector('.library-identity'))?.click();
    };
  }
  const bindBoxes = bindApplicationSelection(view, applicationList.rows);
  const layout = tableScroll?.querySelector ? bindApplicationList(tableScroll, bindBoxes) : null;
  applicationColumns().bind(renderTableView, layout?.refresh);
  applicationDrawer?.update();
  if (resultsOnly) return;
  const retryFacts = $('#application-facts-retry');
  if (retryFacts) retryFacts.onclick = () => loadApplicationFacts(renderTableView, true);
  loadApplicationFacts(renderTableView);
  bindSavedViews(view, tenantId);
}
let applicationDrawer;
function openApplicationDrawer(link) {
  const href = link.getAttribute('href'),
    id = decodeURIComponent(href.slice('#application/'.length)),
    scope = applicationScope;
  applicationDrawer = openInventoryDrawer({
    className: 'application-drawer',
    label: 'Application overview',
    trigger: () =>
      [...document.querySelectorAll('.library-identity')].find(
        (a) => a.getAttribute('href') === href,
      ),
    list: () => $('#application-results'),
    current: () => page === 'catalog' && scope === applicationScope,
    content: () => {
      const r = state.recipe.find((r) => r.id === id);
      return r && applicationDrawerContent(r);
    },
    removed: 'This application is no longer available.',
    bind(dialog) {
      if (currentUser.role === 'viewer')
        dialog
          .querySelectorAll('[data-attention-index],[data-line-status-action]')
          .forEach((node) => node.remove());
      for (const table of dialog.querySelectorAll('.policy-deployments')) {
        for (const row of table.tBodies[0].rows)
          for (const cell of row.querySelectorAll('td'))
            cell.dataset.label = table.tHead.rows[0].cells[cell.cellIndex].textContent;
      }
      bindConsoleActions(dialog);
      bindConsolePermissions(dialog);
      bindImageFallbacks(dialog);
      bindApplicationOverview(id, dialog);
      bindAppRowMenus(dialog);
      const copy = dialog.querySelector('[data-copy-name]');
      copy.onclick = () => copyApplicationName(copy);
    },
    navigate() {
      applicationReturn = applicationAnchor(href);
    },
    closed() {
      applicationDrawer = null;
    },
  });
}
// Save a row identity and its offset before the shell replaces the table.
// Wrapped fields and the number of rows above this one can both change.
function applicationAnchor(focus = null) {
  const table = document.getElementById('application-table-scroll')?.querySelector('table');
  if (!table) return null;
  const edge = table.tHead.getBoundingClientRect().bottom;
  for (const row of table.rows) {
    if (row.getBoundingClientRect().bottom <= edge) continue;
    const link = row.querySelector('.library-identity');
    if (link)
      return { href: link.getAttribute('href'), top: row.getBoundingClientRect().top, focus };
  }
  return null;
}
let applicationObservers = [];
function bindApplicationList(root, bindBoxes) {
  for (const observer of applicationObservers) observer?.disconnect();
  const list = applicationList,
    table = root.querySelector('table');

  const layout = inventoryLayout(table, list.columns, applicationColumns(), bindBoxes ? 1 : 0);
  const bulk = new ResizeObserver(([entry]) => {
    root.style.setProperty('--selection-height', entry.borderBoxSize[0].blockSize + 'px');
  });
  const selection = $('#application-selection');
  // The selection tray's contents change when a bulk command is picked.
  bulk.observe(selection);
  const load = () =>
    observeInventory(
      $('#application-results .inventory-count'),
      list.loaded,
      list.rows.length,
      'applications',
      (from, to) => {
        if (list !== applicationList || page !== 'catalog') return;
        const batch = document.createElement('tbody');
        batch.innerHTML = list.markup(from, to);
        bindConsoleActions(batch);
        bindConsolePermissions(batch);
        bindImageFallbacks(batch);
        uxTableActions(batch);
        bindBoxes?.(batch);
        layout.fit(batch.rows);
        table.append(batch);
        list.loaded = to;
      },
    );
  applicationObservers = [layout.observer, bulk];
  root.addEventListener('focusin', (event) => {
    if (!event.target.closest('tbody')) return;
    const overlap =
      table.tHead.getBoundingClientRect().bottom + 4 - event.target.getBoundingClientRect().top;
    if (overlap > 0) window.scrollBy(0, -overlap);
  });
  const anchor = applicationReturn;
  applicationReturn = null;
  if (!anchor) {
    if (list.restart) {
      // A new order or filter starts at its first row, below the sticky headings,
      // before the sentinel can load the next rows.
      root.style.setProperty('--selection-height', selection.offsetHeight + 'px');
      const passed = table.tHead.getBoundingClientRect().top - root.getBoundingClientRect().top;
      if (passed > 0) window.scrollBy(0, -passed);
    }
    applicationObservers.push(load());
  } else {
    // Restore only once the available width has been measured and overflow
    // fields moved. Until then the sentinel would see a much shorter table.
    const restore = new ResizeObserver(() => {
      restore.disconnect();
      if (!root.isConnected) return;
      const links = [...root.querySelectorAll('.library-identity')];
      const find = (href) => links.find((link) => link.getAttribute('href') === href);
      if (anchor.focus) find(anchor.focus)?.focus({ preventScroll: true });
      const row = find(anchor.href)?.closest('tr');
      if (row) window.scrollBy(0, row.getBoundingClientRect().top - anchor.top);
      applicationObservers.push(load());
    });
    restore.observe(table);
    applicationObservers.push(restore);
  }
  return layout;
}
function bindApplicationSelection(view, rows = applicationRows(view)) {
  if (currentUser.role === 'viewer') return;
  const scope = tenantId;
  if (applicationSelection.size) {
    const matched = new Set(rows.map((r) => r.id));
    for (const id of applicationSelection) if (!matched.has(id)) applicationSelection.delete(id);
  }
  const boxes = [];
  const all = /** @type {HTMLInputElement} */ ($('#bulk-all'));
  const sync = () => {
    const count = rows.filter((r) => applicationSelection.has(r.id)).length;
    if (all) {
      all.checked = count > 0 && count === rows.length;
      all.indeterminate = count > 0 && count < rows.length;
    }
    for (const box of boxes) box.checked = applicationSelection.has(box.dataset.selectApplication);
  };
  const update = (focus = false) => {
    sync();
    const bar = $('#application-selection');
    const previous = $('#bulk-action')?.value,
      mode = $('#bulk-mode')?.value;
    bar.innerHTML = selectionMarkup(rows);
    if (previous && $('#bulk-action')) $('#bulk-action').value = previous;
    if (mode && $('#bulk-mode')) $('#bulk-mode').value = mode;
    bindApplicationSelectionBar(rows, scope, update);
    if (focus) all?.focus();
  };
  const bindBoxes = (root) => {
    for (const box of root.querySelectorAll('[data-select-application]')) {
      boxes.push(box);
      box.onchange = () => {
        const id = box.dataset.selectApplication;
        if (box.checked) applicationSelection.add(id);
        else applicationSelection.delete(id);
        update();
      };
    }
  };
  bindBoxes(document);
  if (all)
    all.onchange = () => {
      if (all.checked) rows.forEach((r) => applicationSelection.add(r.id));
      else rows.forEach((r) => applicationSelection.delete(r.id));
      update();
    };
  if (applicationSelection.size) sync();
  bindApplicationSelectionBar(rows, scope, update);
  return bindBoxes;
}
function bulkCurrentAssignmentOptions(policy, index) {
  return `<details><summary>Assignment settings</summary><label class="check-row"><input type="checkbox" name="retire-${index}" ${policy.retirePrevious ? 'checked' : ''}>Remove previous assignments after handover</label><label class="check-row"><input type="checkbox" name="supersede-${index}" ${policy.supersedePrevious ? 'checked' : ''}>Supersede the previous version</label><label class="check-row"><input type="checkbox" name="timing-${index}" ${policy.keepTiming ? 'checked' : ''}>Keep the same rollout timing</label></details>`;
}
async function reviewBulkCurrentPolicy(recipeIds, scope, directory, apply) {
  if (recipeIds.length > 100) throw Error('Select up to 100 applications for each review.');
  modal(
    '<h2>Review Keep up to date</h2><p id="bulk-current-loading" role="status">Reading current assignment sources…</p>',
    { wide: true },
  );
  const loading = $('#bulk-current-loading');
  const current = (element) =>
    element.isConnected &&
    $('#modal').open &&
    scope === tenantId &&
    directory === state.tenant.directoryId;
  const reviews = new Array(recipeIds.length);
  let next = 0;
  const read = async () => {
    while (next < recipeIds.length && current(loading)) {
      const index = next++,
        recipeId = recipeIds[index];
      const base = `/tenants/${encodeURIComponent(scope)}/recipes/${encodeURIComponent(recipeId)}`;
      const [policy, preview] = await Promise.allSettled([
        api(`${base}/update-policy`),
        api(`${base}/inheritance-preview`),
      ]);
      reviews[index] =
        policy.status === 'fulfilled' && preview.status === 'fulfilled'
          ? { recipeId, policy: policy.value, preview: preview.value }
          : {
              recipeId,
              error: (policy.status === 'rejected'
                ? policy.reason
                : /** @type {PromiseRejectedResult} */ (preview).reason
              ).message,
            };
    }
  };
  // Each application needs two reads. Two workers keep at most four requests in flight.
  await Promise.all([read(), read()]);
  if (!current(loading)) return;
  modal(
    `<h2>Review Keep up to date</h2><p>For each selected application, inherit all reviewed current deployment lines. Each line keeps its purpose and assignment intents. This enables automatic builds, publishing and assignment, including for the current release.</p><form id="bulk-current-form"><div class="table-wrap"><table><thead><tr><th scope="col"><label><input type="checkbox" id="bulk-current-all" ${reviews.some(({ preview }) => preview?.revision && preview.sources?.length) ? '' : 'disabled'}>Select all</label></th><th scope="col">Application</th><th scope="col">Source assignments</th></tr></thead><tbody>${reviews.map(({ recipeId, policy, preview, error }, index) => `<tr><td><input type="checkbox" name="review" value="${index}" aria-label="Approve sources for ${esc(recipeName(recipeId))}" ${preview?.revision && preview.sources?.length ? '' : 'disabled'}></td><td>${esc(recipeName(recipeId))}</td><td>${error ? `<p class="error-text">${esc(error)}</p>` : (preview?.sources || []).map((source) => `<details><summary>${source.updatesOnly ? 'Update only' : 'Installation'} · ${esc(source.version)} · ${esc(source.assignments.length)} assignments</summary>${inheritancePreviewMarkup(source)}</details>`).join('') || 'No assigned source available.'}${preview?.sources?.length ? bulkCurrentAssignmentOptions(policy.policy, index) : ''}</td></tr>`).join('')}</tbody></table></div><p id="bulk-current-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="bulk-current-cancel">Cancel</button><button class="primary" type="submit" ${reviews.some(({ preview }) => preview?.revision && preview.sources?.length) ? '' : 'disabled'}>Apply reviewed policies</button></div></form>`,
    { wide: true },
  );
  const form = /** @type {HTMLFormElement} */ ($('#bulk-current-form'));
  const all = /** @type {HTMLInputElement} */ ($('#bulk-current-all'));
  if (all) {
    const boxes = /** @type {NodeListOf<HTMLInputElement>} */ (
      form.querySelectorAll('[name="review"]:enabled')
    );
    const sync = () => {
      const selected = [...boxes].filter((box) => box.checked).length;
      all.checked = selected > 0 && selected === boxes.length;
      all.indeterminate = selected > 0 && selected < boxes.length;
    };
    all.onchange = () => {
      boxes.forEach((box) => (box.checked = all.checked));
      sync();
    };
    form.addEventListener('change', sync);
  }
  $('#bulk-current-cancel').onclick = closeModal;
  form.onsubmit = (event) => {
    event.preventDefault();
    if (!current(form)) return;
    const fields = new FormData(form),
      selected = fields.getAll('review');
    if (!selected.length) {
      $('#bulk-current-error').textContent = 'Review and select at least one application.';
      return;
    }
    const currentReviews = selected.map((index) => {
      const { recipeId, policy, preview } = reviews[Number(index)];
      return {
        recipeId,
        expectedUpdatedAt: policy.updatedAt ?? null,
        deploymentScope: 'all',
        sourcesRevision: preview.revision,
        behavior: 'preserve',
        retirePrevious: fields.has(`retire-${index}`),
        supersedePrevious: fields.has(`supersede-${index}`),
        keepTiming: fields.has(`timing-${index}`),
      };
    });
    closeModal();
    return perform(() =>
      apply({
        action: 'policy',
        mode: 'current',
        recipeIds: currentReviews.map(({ recipeId }) => recipeId),
        currentReviews,
      }),
    );
  };
}
function bindApplicationSelectionBar(rows, scope, update) {
  const clear = $('#bulk-clear');
  if (clear)
    clear.onclick = () => {
      applicationSelection.clear();
      update(true);
    };
  const dismiss = $('#bulk-dismiss');
  if (dismiss)
    dismiss.onclick = () => {
      bulkResult = null;
      $('#application-bulk-result').replaceChildren();
      update(true);
    };
  const action = $('#bulk-action'),
    modeField = $('#bulk-mode-field');
  if (action) {
    const sync = () => {
      if (modeField) modeField.hidden = action.value !== 'policy';
    };
    action.onchange = sync;
    sync();
  }
  const apply = $('#bulk-apply');
  const submitBulk = async (body) => {
    if (bulkBusy || scope !== tenantId) return;
    bulkBusy = true;
    render();
    try {
      const result = /** @type {BrowserBulkResult} */ (
        await api(`/tenants/${scope}/applications/bulk`, 'POST', body)
      );
      if (scope !== tenantId) return;
      bulkResult = result;
      applicationSelection.clear();
      await refresh();
      toast(
        `${result.changed} application${result.changed === 1 ? '' : 's'} changed.`,
        false,
        scope,
      );
    } finally {
      bulkBusy = false;
      if (scope === tenantId) render();
    }
  };
  if (apply)
    apply.onclick = () =>
      perform(async () => {
        const recipeIds = rows.filter((r) => applicationSelection.has(r.id)).map((r) => r.id);
        if (!recipeIds.length) return;
        const body = { action: action.value, recipeIds };
        if (action.value === 'policy') body.mode = $('#bulk-mode').value;
        if (body.mode === 'current')
          return reviewBulkCurrentPolicy(recipeIds, scope, state.tenant.directoryId, submitBulk);
        return submitBulk(body);
      });
}
// Saved views keep an operator's own filters and columns per customer.
function updateApplicationSavedViews(view, scope) {
  const controls = $('#application-saved-views');
  if (!controls) return;
  const markup = savedViewsMarkup(view);
  $('#application-saved-view-select').innerHTML = markup.select;
  controls.innerHTML = markup.actions;
  bindSavedViews(view, scope);
}
function bindSavedViews(view, scope) {
  const select = $('#saved-view');
  if (!select) return;
  const viewScope = applicationSavedViewScope(scope),
    stillInScope = () => viewScope === applicationSavedViewScope(tenantId);
  if (savedViewScope !== viewScope) {
    savedViewScope = viewScope;
    savedViews = [];
    api(`/tenants/${scope}/applications/views`)
      .then((data) => {
        if (!stillInScope()) return;
        savedViews = data.views;
        updateApplicationSavedViews(view, scope);
      })
      .catch(() => {});
  }
  select.onchange = () => {
    const saved = savedViews.find((v) => v.id === select.value);
    if (!saved) return;
    const { columns, ...filters } = saved.view;
    applicationColumns().write(columns);
    Object.assign(view, filters, { page: 1 });
    render();
    $('#application-view-menu-button')?.focus();
  };
  const save = $('#saved-view-save');
  if (save)
    save.onclick = () =>
      perform(async () => {
        const name = prompt('Name this view');
        if (!name) return;

        const saved = /** @type {BrowserSavedView} */ (
          await api(`/tenants/${scope}/applications/views`, 'PUT', {
            name,
            view: savedApplicationView(view),
          })
        );
        if (!stillInScope()) return;
        savedViews = [...savedViews.filter((v) => v.id !== saved.id), saved].sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        render();
        $('#application-view-menu-button')?.focus();
        toast('View saved.');
      });
  const remove = $('#saved-view-delete');
  if (remove)
    remove.onclick = () =>
      perform(async () => {
        const id = select.value;
        if (!id) return;
        await api(`/tenants/${scope}/applications/views/${encodeURIComponent(id)}`, 'DELETE');
        if (!stillInScope()) return;
        savedViews = savedViews.filter((v) => v.id !== id);
        render();
        $('#application-view-menu-button')?.focus();
      });
}
