let deviceReportingDashboard = /** @type {BrowserReportingDashboard} */ (null),
  deviceReportingScope = '',
  deviceReportingDirectory = '',
  deviceReportingReadAt = 0,
  // The refresh of the console after which it was read, and why a newer read failed. It is null when
  // a dialog has read or changed something since then: the figures are read again when they show.
  deviceReportingRefresh = null,
  deviceReportingError = '',
  deviceReportingLoading = false;
/** What dialogs have read about single apps since then. The figures themselves are never patched:
 * a count, its time and its applications belong together. */
const deviceReportingLatest =
  /** @type {Map<string, BrowserReportingDashboard['apps'][number]>} */ (new Map());
const latestReportKey = (appId) => JSON.stringify([tenantId, state.tenant.directoryId, appId]);
/** The last collection of an app and its schedule, from whatever was read last.
 * @param {string} appId */
function latestReport(appId) {
  const row = reportingData()?.apps?.find((app) => app.appId === appId);
  return row && (deviceReportingLatest.get(latestReportKey(appId)) || row);
}
const reportingViews =
  /** @type {Map<string, {q: string; show: string; reason: string; sort: string; showPrevious: boolean; overview?: string | null; problems?: boolean; batch?: BrowserReportBatch}>} */ (
    new Map()
  );
function reportConnectionNotice(feature) {
  const chosen = tenantId !== 'local';
  return reportEmpty(
    chosen ? 'Intune is not connected' : 'No connected customer selected',
    `${chosen ? 'Connect this customer to Intune' : 'Select a connected customer'} to ${feature}.`,
    `<a class="button primary" href="#customers">${chosen ? 'Connect to Intune' : 'Open Customers'}</a>`,
  );
}
/** Why a page has nothing to show, and the one thing that changes it. */
function reportEmpty(heading, text, action = '') {
  return `<section class="panel report-empty"><h2>${esc(heading)}</h2><p>${esc(text)}</p>${action}</section>`;
}
/** The answer a report page starts with: one sentence, its chart, the age of the data.
 * @param {{heading: string, detail?: string, meta?: string, action?: string, note?: string, chart?: string}} answer */
function reportAnswer({ heading, detail = '', meta = '', action = '', note = '', chart = '' }) {
  return `<section class="panel report-answer"><div class="report-answer-head"><div class="report-answer-lead"><h2>${esc(heading)}</h2>${detail ? `<p>${esc(detail)}</p>` : ''}</div><div class="report-answer-meta"><span role="status">${esc(meta)}</span>${action}${note ? `<p id="reporting-collect-note" role="status" tabindex="-1">${esc(note)}</p>` : ''}</div></div>${chart}</section>`;
}
/** A page that could not be read says so in its own place and offers the way back.
 * @param {HTMLElement} slot @param {string} heading @param {Error} error @param {() => void} retry */
function reportLoadFailed(slot, heading, error, retry) {
  slot.innerHTML = `<section class="panel report-empty"><h2>${esc(heading)}</h2><p role="alert">${esc(error.message)}</p><button type="button" class="primary" data-report-retry>Try again</button></section>`;
  /** @type {HTMLButtonElement} */ (slot.querySelector('[data-report-retry]')).onclick = retry;
}
function reportValidGraphId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
}
function reportAppHref(appId) {
  return reportValidGraphId(appId) ? '#reporting?appId=' + encodeURIComponent(appId) : '';
}
function reportLookupLink(deviceId, name) {
  const validName =
    typeof name === 'string' && name.trim() && name.length <= 256 && !/[\p{Cc}\p{Cs}]/u.test(name);
  const query = reportValidGraphId(deviceId)
    ? 'deviceId=' + encodeURIComponent(deviceId)
    : validName
      ? 'name=' + encodeURIComponent(name.trim())
      : '';
  return query
    ? `<a href="#reporting/device-lookup?${esc(query)}" data-report-lookup-link>Look up device</a>`
    : '';
}
function bindReportLookupLinks(root) {
  root.querySelectorAll('[data-report-lookup-link]').forEach((link) =>
    link.addEventListener('click', (event) => {
      if (
        !event.defaultPrevented &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        !event.altKey
      )
        closeModal();
    }),
  );
}
function reportProfileHref(recipeId) {
  return typeof recipeId === 'string' && /^[a-z0-9][a-z0-9_.-]{0,199}$/i.test(recipeId)
    ? '#application/' + encodeURIComponent(recipeId)
    : '';
}
let reportingOpenedRoute = '';
function bindReportingAppRoute() {
  if (typeof readConsoleRoute !== 'function') return;
  const appId = new URLSearchParams(readConsoleRoute().query).get('appId');
  const key = reportValidGraphId(appId)
    ? JSON.stringify([tenantId, state.tenant.directoryId, appId])
    : '';
  if (key === reportingOpenedRoute) return;
  reportingOpenedRoute = key;
  if (!key) return;
  $('#modal')?.addEventListener(
    'close',
    () => {
      if (reportingOpenedRoute !== key) return;
      reportingOpenedRoute = '';
      const query = new URLSearchParams(readConsoleRoute().query);
      if (page === 'reporting' && query.get('appId') === appId) {
        query.delete('appId');
        history.replaceState(null, '', '#reporting' + (query.size ? '?' + query : ''));
      }
    },
    { once: true },
  );
  perform(() => deviceReportingForm(appId));
}
const reportingShowPreviousKey = 'factory-reporting-show-previous';
function readReportingShowPrevious() {
  try {
    return (
      typeof localStorage !== 'undefined' &&
      localStorage.getItem(reportingShowPreviousKey) === 'true'
    );
  } catch {
    return false;
  }
}
function saveReportingShowPrevious(value) {
  for (const view of reportingViews.values()) view.showPrevious = !!value;
  try {
    if (typeof localStorage !== 'undefined')
      localStorage.setItem(reportingShowPreviousKey, String(!!value));
  } catch {}
}
const reportStateNames = {
  waiting: 'Update waiting',
  installed: 'Installed',
  failed: 'Install failed',
  notInstalled: 'Not installed',
  uninstallFailed: 'Uninstall failed',
  pendingInstall: 'Pending',
  unknown: 'Unknown',
  notApplicable: 'Not applicable',
};
const reportResultTones = {
  installed: 'success',
  waiting: 'info',
  failed: 'error',
  notInstalled: 'warning',
};
const reportStateTones = {
  waiting: 'info',
  installed: 'success',
  failed: 'error',
  uninstallFailed: 'error',
  pendingInstall: 'info',
  notInstalled: 'warning',
  unknown: 'neutral',
  notApplicable: 'neutral',
};
function reportChip(label, tone = 'neutral') {
  return `<span class="status-chip ${['success', 'warning', 'error', 'info', 'stale', 'neutral'].includes(tone) ? tone : 'neutral'}">${esc(label)}</span>`;
}
const reportNoSignedInUserDetail =
  'Intune checked without a signed-in work account and skipped this per-user app.';
function reportNoSignedInUserNote(count) {
  return `<small title="${esc(reportNoSignedInUserDetail)}">${esc(consoleCount(count, 'device'))}: no signed-in work account</small>`;
}
function reportingCount(summary, key) {
  return summary?.counts?.[key] ?? 'Unavailable';
}
function reportValue(value) {
  return value === null || value === undefined || value === 'Unavailable'
    ? '<span class="report-unavailable" aria-label="Unavailable" title="Unavailable">—</span>'
    : esc(value);
}
function reportFailedCount(summary) {
  const c = summary?.counts;
  return c && Number.isFinite(c.failed) && Number.isFinite(c.uninstallFailed)
    ? c.failed + c.uninstallFailed
    : (c?.failed ?? null);
}
function reportLatestRun(data) {
  return data.latestRunStatus || data.runs?.[0]?.status || data.schedule?.lastStatus;
}
function reportIsRemoved(data) {
  return (
    data?.removedFromIntune === true ||
    data?.versionStatus === 'removed' ||
    (data?.assignmentDisposition === 'removed-from-intune' && !!data.reportCollectionPaused)
  );
}
function reportIsCurrentVersion(data) {
  if (reportIsRemoved(data)) return false;
  if (data?.versionStatus) return data.versionStatus === 'current';
  if (typeof data?.isCurrent === 'boolean') return data.isCurrent;
  return true;
}
function reportIsPreviousVersion(data) {
  return (
    !reportIsRemoved(data) &&
    (data?.versionStatus === 'superseded' || data?.versionStatus === 'unassigned')
  );
}
function reportSupersessionText(data) {
  if (data?.versionStatus === 'superseded') {
    const by = data.supersededBy?.version || data.supersededBy?.name;
    return by ? `Superseded by ${by}` : 'Superseded';
  }
  if (data?.versionStatus === 'unassigned') {
    const current = data.lineCurrent?.version || data.lineCurrent?.name;
    return current ? `Not assigned · current is ${current}` : 'Not assigned';
  }
  return '';
}
function reportPurposeLabel(data) {
  return data?.deploymentPurpose === 'update'
    ? 'Update only'
    : data?.deploymentPurpose === 'install'
      ? 'Installation'
      : '';
}
function reportDeviceCheckIns(data) {
  const count = data.summary?.staleOrUndatedDevices;
  if (!count) return '';
  return count === 1
    ? 'The result of 1 device is older than 24 hours or has no date.'
    : `The results of ${consoleNumber(count)} devices are older than 24 hours or have no date.`;
}
function reportCollection(data) {
  if (reportLatestRun(data) === 'running') return { label: 'Collecting', tone: 'info' };
  if (reportLatestRun(data) === 'failed') return { label: 'Last attempt failed', tone: 'error' };
  if (!data.collectedAt) return { label: 'Not collected', tone: 'neutral' };
  if (data.collectionTimedOut) return { label: 'Timed out', tone: 'warning' };
  if (['missing', 'unavailable'].includes(data.appStatus) || data.summary?.available === false)
    return { label: 'Unavailable', tone: 'error' };
  return data.complete
    ? { label: 'Complete', tone: 'success' }
    : { label: 'Partial', tone: 'warning' };
}
function reportCollectionFreshness(data) {
  return data.collectedAt &&
    data.summary?.available !== false &&
    !['missing', 'unavailable'].includes(data.appStatus)
    ? data.collectionFreshness || 'unknown'
    : 'unknown';
}
function reportFreshnessChip(value) {
  return reportChip(
    { fresh: 'Fresh', stale: 'Stale' }[value] || 'Unknown',
    value === 'fresh' ? 'success' : value === 'stale' ? 'stale' : 'neutral',
  );
}
function reportRetentionDate(data) {
  if (data.reportRemovedAt) return '<small>Saved report removed</small>';
  const blockers = {
    collection: 'Kept: collection in progress',
    rollout: 'Kept: rollout in progress',
    'version-transition': 'Kept: version transition in progress',
    'update-health': 'Kept: recent open update health issue',
    'awaiting-confirmation': 'Kept: awaiting a second Intune app list',
    'inventory-untrusted': 'Kept: waiting for a trusted Intune app list',
    'removal-failed': 'Removal failed; retried automatically',
    'pending-removal': 'Kept: waiting for report clean-up',
  };
  if (data.reportRetentionBlocker)
    return `<small>${esc(blockers[data.reportRetentionBlocker] || 'Kept: report clean-up is on hold')}</small>`;
  return data.reportKeptUntil
    ? `<small>Report kept until ${esc(date(data.reportKeptUntil))}</small>`
    : '';
}
function reportingViewState() {
  const key = JSON.stringify([tenantId, state.tenant.directoryId]);
  if (!reportingViews.has(key))
    reportingViews.set(key, {
      q: '',
      show: '',
      reason: '',
      sort: 'attention',
      showPrevious: readReportingShowPrevious(),
    });
  const view = reportingViews.get(key);
  const preset =
    typeof readConsoleRoute === 'function'
      ? new URLSearchParams(readConsoleRoute().query).get('overview')
      : null;
  if (view.overview !== preset) {
    view.overview = preset;
    if (preset === 'installations') Object.assign(view, { q: '', show: '', reason: '' });
  }
  return view;
}
/** Whether the last collection of an app itself needs work. */
const reportCollectionFailed = (app) =>
  reportLatestRun(app) === 'failed' ||
  ['missing', 'unavailable'].includes(app.appStatus) ||
  app.summary?.available === false;
/** The rows of the page: every application with the deployments its figures come from, then what
 * the figures at the top leave out. @returns {BrowserReportRow[]} */
function reportRows(apps, showPrevious = false) {
  const byId = new Map(apps.map((app) => [app.appId, app]));
  return [
    ...reportedApplications(apps).map((application) => {
      const deployments = application.appIds.map((id) => byId.get(id)).filter(Boolean);
      return {
        ...application,
        name: deployments[0]?.name || 'Intune application',
        deployments,
        section: application.figures ? '' : 'The newest report could not be read',
      };
    }),
    ...(showPrevious ? apps.filter(reportIsPreviousVersion) : []).map((app) => ({
      id: app.appId,
      name: app.name || 'Intune application',
      deployments: [app],
      figures: app.figures,
      collectedAt: app.collectedAt,
      section: 'Previous versions',
    })),
  ];
}
/** @param {BrowserReportRow} row */
function reportMatches({ name, deployments, figures, reasons, section }, view) {
  return (
    (!view.q ||
      [
        name,
        ...deployments.flatMap((app) => [
          app.appId,
          app.origin,
          app.requiredVersion,
          app.supersededBy?.version,
          app.supersededBy?.name,
          reportPurposeLabel(app),
        ]),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(view.q.trim().toLowerCase())) &&
    // A result or a reason of the figures at the top leads to the applications they count.
    (!view.reason || (reasons || []).some((reason) => reason.id === view.reason)) &&
    (!view.show ||
      (view.show === 'unread'
        ? deployments.some(reportCollectionFailed)
        : view.show === 'stale'
          ? deployments.some((app) => reportCollectionFreshness(app) === 'stale')
          : !section && figures[view.show] > 0))
  );
}
const reportSortOptions = [
  ['attention', 'Needs attention first'],
  ['name', 'Application A–Z'],
  ['name-desc', 'Application Z–A'],
  ['reporting', 'Most devices first'],
  ['reporting-asc', 'Fewest devices first'],
  ['failed', 'Most failures first'],
  ['failed-asc', 'Fewest failures first'],
  ['newest', 'Newest data first'],
  ['oldest', 'Oldest data first'],
];
function reportSortedRows(rows, sort) {
  const byName = (a, b) => String(a.name).localeCompare(String(b.name));
  const byCollection = (a, b) =>
    (Date.parse(a.collectedAt) || 0) - (Date.parse(b.collectedAt) || 0);
  const numeric = (getter, direction) => (a, b) => {
    const left = getter(a),
      right = getter(b);
    return (
      Number(left == null) - Number(right == null) || (left - right) * direction || byName(a, b)
    );
  };
  const sorters = {
    name: byName,
    'name-desc': (a, b) => byName(b, a),
    oldest: byCollection,
    newest: (a, b) => byCollection(b, a),
    reporting: numeric((row) => row.figures?.reporting, -1),
    'reporting-asc': numeric((row) => row.figures?.reporting, 1),
    failed: numeric((row) => row.figures?.failed, -1),
    'failed-asc': numeric((row) => row.figures?.failed, 1),
    attention: (a, b) =>
      (b.figures?.failed || 0) - (a.figures?.failed || 0) ||
      (b.figures?.waiting || 0) - (a.figures?.waiting || 0) ||
      byName(a, b),
  };
  return [...rows].sort(sorters[sort] || sorters.attention);
}
function reportSortHeading(first, second, label, sort, numeric = false) {
  const active = sort === first || sort === second;
  const ascending = ['name', 'oldest', 'reporting-asc', 'failed-asc'].includes(sort);
  return `<th scope="col"${numeric ? ' class="report-number"' : ''}${active ? ` aria-sort="${ascending ? 'ascending' : 'descending'}"` : ''}><button type="button" class="report-sort-heading" data-report-sort="${sort === first ? second : first}" data-report-sort-column="${first}">${label}${active ? `<span aria-hidden="true">${ascending ? ' ↑' : ' ↓'}</span>` : ''}</button></th>`;
}
function reportPopoverMenu(id, label, itemsHtml) {
  if (!itemsHtml) return '';
  return `<button type="button" class="row-menu-trigger" data-report-menu-trigger popovertarget="${esc(id)}" aria-label="${esc(label)}">⋯</button><div id="${esc(id)}" class="row-menu" popover="auto">${itemsHtml}</div>`;
}
function reportRowMenu({ id, name, deployments }) {
  if (currentUser.role === 'viewer') return '';
  const items = deployments
    .map((app) => {
      const which =
          deployments.length > 1
            ? ` · ${[reportPurposeLabel(app), app.requiredVersion].filter(Boolean).join(' ')}`
            : '',
        item = (label, action, attributes = '') =>
          `<button type="button" data-action="${action}" data-id="${esc(app.appId)}"${attributes}>${label}${esc(which)}</button>`;
      return (
        item('Open report', 'device-report') +
        (tenantId !== 'local' && !app.reportCollectionPaused
          ? item(
              'Collect from Intune',
              'device-report-collect',
              reportLatestRun(app) === 'running' ? ' disabled' : '',
            )
          : '') +
        item('Delete saved report', 'report-delete', ' class="danger"')
      );
    })
    .join('');
  return reportPopoverMenu(`report-row-menu-${id}`, 'More actions for ' + name, items);
}
function reportStatusText(shown, total, previousCount, showPrevious) {
  const unit = showPrevious ? 'row' : 'application',
    base =
      shown === total
        ? consoleCount(total, unit)
        : `${consoleNumber(shown)} of ${consoleCount(total, unit)}`;
  return !showPrevious && previousCount
    ? `${base} · ${consoleCount(previousCount, 'previous version')} hidden`
    : base;
}
function reportEmptyText(total, previousCount, showPrevious) {
  if (total) return 'No application matches these filters.';
  if (!showPrevious && previousCount)
    return `The current versions have not reported yet. Turn on Show previous versions to see ${consoleCount(previousCount, 'earlier version')}.`;
  return 'No application has reported yet.';
}
function reportingSchedulesSummary(rows) {
  return rows.length
    ? `<details class="report-secondary"><summary>Saved collection schedules (${rows.length})</summary><ul class="report-schedules">${rows
        .map((r) => {
          const interval = r.enabled ? 'Every ' + esc(r.intervalHours) + ' hours' : 'Off';
          const nextRun = r.nextRunAt ? date(r.nextRunAt) : 'not scheduled';
          const status = r.reportCollectionPaused
            ? 'Collection paused'
            : `${interval} · next ${nextRun} · ${esc(r.lastStatus || 'not run')}`;
          const heading = r.name ? `<strong>${esc(r.name)}</strong>` : 'Intune application';
          return `<li><div>${heading}<small>${status}</small>${reportRetentionDate(r)}</div>${button('Open report', 'device-report', r.appId)}</li>`;
        })
        .join('')}</ul></details>`
    : '';
}
function reportingAutomationStrip(data, canWrite, apps) {
  const s = state.statusAutomation,
    failing = s?.failing?.length || 0;
  return `<details class="panel report-secondary report-collection-coverage"><summary>Automatic collection · ${s ? (s.enabled ? `every ${esc(consoleCount(s.intervalHours, 'hour'))}` : 'off') : 'status unavailable'}${failing ? ` · ${consoleCount(failing, 'app')} failing` : ''}${data?.retentionHold ? ' · report clean-up on hold' : ''}</summary>${
    s
      ? `<dl class="status-facts"><div><dt>Apps on automatic schedules</dt><dd>${esc(s.automaticSchedules)} of ${esc(s.apps)}</dd></div><div><dt>Overdue schedules</dt><dd>${esc(s.overdueCount || 0)}</dd></div><div><dt>Next collection</dt><dd>${s.enabled && s.nextRunAt ? esc(until(s.nextRunAt)) : '—'}</dd></div>${s.maxApps ? `<div><dt>Limit</dt><dd>${esc(consoleCount(s.maxApps, 'app'))}</dd></div>` : ''}</dl>${failing ? `<p class="error-text">Collection keeps failing for ${consoleCount(failing, 'app')}: ${esc(failureText(s.failing[0].lastError) || 'Intune report export failed')}</p>` : ''}`
      : ''
  }<p>FLYTIMP asks Intune for the installation reports of every current version. This changes nothing in Intune.</p>${s && canWrite ? `<div class="actions">${button('Collection settings', 'status-automation-edit')}</div>` : ''}${reportingRetentionSummary(apps)}${reportingSchedulesSummary(data?.schedules || [])}</details>`;
}
function reportingRetentionSummary(apps) {
  const retained = apps.filter(reportIsRemoved);
  const deferred = retained.filter((app) => app.reportRetentionBlocker);
  const links = retained
    .map((app) => {
      const href = reportAppHref(app.appId);
      const name = esc(app.name || 'Intune application');
      return `<li>${href ? `<a href="${esc(href)}">${name}</a>` : name}${reportRetentionDate(app)}</li>`;
    })
    .join('');
  return `<details class="report-secondary"><summary>Report retention · ${retained.length} kept${deferred.length ? ` · ${deferred.length} on hold` : ''}</summary><p>When Intune removal is confirmed, FLYTIMP keeps the saved report for seven days. An active rollout, a version transition or an untrusted app list can delay clean-up. Clean-up failures are retried automatically.</p><p>Delete saved report clears saved evidence and opts the app out of automatic collection. For a live app, Collect from Intune starts a new report. Saving a recurring schedule resumes automatic collection.</p>${links ? `<ul class="report-retained-list">${links}</ul>` : '<p>No reports for removed apps are currently retained.</p>'}</details>`;
}
function reportingData() {
  return deviceReportingScope === tenantId && deviceReportingDirectory === state.tenant.directoryId
    ? deviceReportingDashboard
    : null;
}
function reportDataAge(rows) {
  const times = rows
    .flatMap(({ deployments }) => deployments.map((app) => app.collectedAt))
    .filter(Boolean)
    .sort();
  if (!times.length) return '';
  const newest = agoPhrase(times.at(-1)),
    oldest = agoPhrase(times[0]);
  return `Data from ${newest === oldest ? newest : `${newest}, oldest ${oldest}`}`;
}
/** The current reports that are older than 24 hours and can be collected now, the oldest first. */
function reportStaleCandidates(apps) {
  return apps
    .filter(
      (app) =>
        reportIsCurrentVersion(app) &&
        !app.reportCollectionPaused &&
        reportCollectionFreshness(app) === 'stale' &&
        reportLatestRun(app) !== 'running' &&
        reportValidGraphId(app.appId),
    )
    .sort((a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt));
}
/** How far the collection of this page is. It is over when no report of it is being read any more.
 * @param {BrowserReportBatch} batch @param {BrowserReportingDashboard['apps']} apps */
function reportBatchProgress({ appIds, refused, sentAt }, apps) {
  const total = appIds.length + refused.length;
  if (!sentAt) return { running: true, text: `Starting ${consoleCount(total, 'collection')}…` };
  const own = appIds.map((id) => apps.find((app) => app.appId === id)).filter(Boolean),
    // Figures read before the requests were accepted say nothing about them.
    open =
      deviceReportingReadAt < sentAt
        ? appIds.length
        : own.filter((app) => reportLatestRun(app) === 'running').length,
    failed = open
      ? []
      : // A run that could read nothing ends as partial.
        own.filter(
          (app) =>
            reportCollectionFailed(app) || !['completed', 'partial'].includes(reportLatestRun(app)),
        ),
    problems = [
      ...refused,
      ...failed.map(({ name }) => `${name}: The report could not be collected.`),
    ].join(' ');
  return {
    running: open > 0,
    text: [
      open
        ? `Collecting ${consoleCount(appIds.length, 'report')} · ${consoleNumber(appIds.length - open)} finished.`
        : `${consoleNumber(appIds.length - failed.length)} of ${consoleCount(total, 'report')} collected.`,
      problems,
    ]
      .filter(Boolean)
      .join(' '),
  };
}
/** The button that asks Intune for the oldest reports, and the line that says why or how far.
 * @param {BrowserReportingDashboard['apps']} apps @param {BrowserReportBatch} [batch] */
function reportCollectControl(apps, batch) {
  if (currentUser.role === 'viewer') return {};
  const candidates = reportStaleCandidates(apps),
    progress = batch && reportBatchProgress(batch, apps),
    old = apps.filter(
      (app) => reportIsCurrentVersion(app) && reportCollectionFreshness(app) === 'stale',
    ),
    reason = candidates.length
      ? `${consoleCount(candidates.length, 'report')} ${candidates.length === 1 ? 'is' : 'are'} older than 24 hours.${candidates.length > 2 ? ' The two oldest are collected first.' : ''}`
      : old.some((app) => reportLatestRun(app) === 'running')
        ? 'The older reports are being collected.'
        : old.length
          ? 'Collection is paused for the older reports.'
          : apps.some((app) => reportIsCurrentVersion(app) && reportCollectionFailed(app))
            ? 'Use Try again for a report that could not be read.'
            : 'No report is older than 24 hours.';
  return {
    action: `<button type="button" id="reporting-collect" aria-describedby="reporting-collect-note"${progress?.running || !candidates.length ? ' disabled' : ''}>Collect new reports</button>`,
    note: progress?.running ? progress.text : [progress?.text, reason].filter(Boolean).join(' '),
  };
}
async function collectStaleReports(view) {
  if (currentUser.role === 'viewer') return;
  const scope = tenantId,
    directory = state.tenant.directoryId,
    known = reportingData()?.apps || [],
    // Intune reads at most two reports of a customer at a time.
    apps = reportStaleCandidates(known).slice(0, 2);
  if (!apps.length || (view.batch && reportBatchProgress(view.batch, known).running)) return;
  view.batch = { appIds: apps.map(({ appId }) => appId), refused: [], sentAt: 0 };
  // The button is off now, so the focus moves to the line that says how far it is.
  drawReporting('#reporting-collect-note');
  const results = await Promise.allSettled(
    apps.map((app) =>
      scoped(
        `/deployments/${encodeURIComponent(app.appId)}/reporting/collect?background=1`,
        'POST',
        { expectedDirectoryId: directory },
      ),
    ),
  );
  view.batch = {
    appIds: apps
      .filter((_app, index) => results[index].status === 'fulfilled')
      .map(({ appId }) => appId),
    refused: results.flatMap((result, index) =>
      result.status === 'rejected'
        ? [`${apps[index].name}: ${result.reason?.message || 'The request failed.'}`]
        : [],
    ),
    sentAt: Date.now(),
  };
  if (scope !== tenantId || directory !== state.tenant.directoryId || page !== 'reporting') return;
  drawReportingWhenFree();
  await loadDeviceReporting();
}
function reportingAnswerMarkup(data) {
  if (!data)
    return '<section class="panel report-answer"><p role="status">Reading saved reports…</p></section>';
  const canWrite = currentUser.role !== 'viewer',
    automation = state.statusAutomation,
    view = reportingViewState(),
    rows = reportRows(data.apps),
    total = figuresTotal(rows);
  if (!rows.length)
    return state.publication.some((p) => !p.deletedAt)
      ? reportEmpty(
          'No device has reported yet',
          automation?.enabled
            ? `FLYTIMP reads the first reports ${automation.nextRunAt ? until(automation.nextRunAt) : 'automatically'}. Devices report after their next check-in with Intune.`
            : 'Automatic collection is off, so FLYTIMP does not read the reports of the deployed applications.',
          canWrite && automation && !automation.enabled
            ? button('Turn on automatic collection', 'status-automation-edit', '', 'primary')
            : '',
        )
      : reportEmpty(
          'Nothing is deployed yet',
          'Installation results appear here after the first application is deployed.',
          canWrite ? '<a class="button primary" href="#discover">Open Catalogue</a>' : '',
        );
  const filters = figureParts
    .filter(([key]) => total[key] || view.show === key)
    .map(
      ([key, label]) =>
        `<li><button type="button" class="chart-filter" data-report-show="${key}" aria-pressed="${view.show === key}">${chartKey(key)}<span>${label}</span><strong>${consoleNumber(total[key])}</strong></button></li>`,
    )
    .join('');
  return reportAnswer({
    heading: total.reporting
      ? `${total.reporting > 1 && total.installed === total.reporting ? 'All' : consoleNumber(total.installed) + ' of'} ${consoleCount(total.reporting, 'reported result')} ${total.reporting === 1 ? 'is' : 'are'} installed`
      : total.applications
        ? 'No device has reported yet'
        : 'The newest reports could not be read',
    detail: [
      total.applications
        ? `Across ${consoleCount(total.applications, 'application')}.${total.applications > 1 ? ' Each application counts a device once.' : ''}`
        : '',
      total.unread
        ? `${consoleCount(total.unread, 'application')} ${total.unread === 1 ? 'is' : 'are'} not counted, because the newest report could not be read.`
        : '',
    ]
      .filter(Boolean)
      .join(' '),
    meta: reportDataAge(rows.filter(({ figures }) => figures)),
    ...reportCollectControl(data.apps, view.batch),
    chart: total.reporting
      ? `${figuresBar(total, 'All reported results')}<ul class="chart-legend chart-filters" role="list" aria-label="Show applications by result">${filters}</ul>`
      : '',
  });
}
/** Why results failed, over the same results as the figure above it, the most results first. */
function reportProblems(rows) {
  const problems = new Map();
  for (const row of rows)
    for (const reason of row.reasons || []) {
      if (reason.waiting) continue;
      const problem = problems.get(reason.id) || { ...reason, devices: 0, appIds: [], rows: [] };
      problem.devices += reason.devices;
      problem.appIds.push(...reason.appIds);
      problem.rows.push(row);
      problems.set(reason.id, problem);
    }
  return [...problems.values()].sort((a, b) => b.devices - a.devices);
}
function reportProblemsMarkup(data) {
  const view = reportingViewState(),
    problems = reportProblems(reportRows(data?.apps || []));
  if (!problems.length) return '';
  return `<section class="panel report-problems"><h2>What failed, and what to do</h2><div class="table-scroll report-data-table"><table class="report-problem-table" data-managed-sort><thead><tr><th scope="col">Reason</th><th scope="col" class="report-number">Results</th><th scope="col">Applications</th><th scope="col">What to do</th><th scope="col" class="row-action-heading">Next step</th></tr></thead><tbody>${problems
    .slice(0, view.problems ? undefined : 5)
    .map(({ id, title, explanation, devices, appIds, rows, nextStep }) => {
      const action =
        // The report of one of several deployments also lists devices that count under another reason.
        rows.length === 1 && rows[0].appIds.length === 1
          ? `<button type="button" data-report-open="${esc(appIds[0])}" data-report-reason="${esc(id)}">Show devices</button>`
          : `<button type="button" data-report-problem="${esc(id)}">${view.reason === id ? 'Show all applications' : 'Show applications'}</button>`;
      return `<tr><td><strong>${esc(title)}</strong><small>${esc(explanation)}</small></td><td class="report-number">${consoleNumber(devices)}</td><td>${rows
        .slice(0, 2)
        .map((row) => esc(row.name))
        .join(
          ', ',
        )}${rows.length > 2 ? ` and ${consoleNumber(rows.length - 2)} more` : ''}</td><td>${esc(nextStep)}</td><td class="report-actions-cell">${action}</td></tr>`;
    })
    .join(
      '',
    )}</tbody></table></div>${problems.length > 5 ? `<button type="button" class="link-button" id="reporting-all-problems" aria-expanded="${!!view.problems}">${view.problems ? 'Show the five largest' : `Show all ${consoleNumber(problems.length)} reasons`}</button>` : ''}</section>`;
}
/** The one thing to do about an application, if there is any. */
function reportRowAction({ deployments, figures, reasons }) {
  const unread = deployments.find(
    (app) => reportCollectionFailed(app) && !app.reportCollectionPaused,
  );
  if (unread && currentUser.role !== 'viewer')
    return reportLatestRun(unread) === 'running'
      ? ''
      : `<button type="button" data-action="device-report-collect" data-id="${esc(unread.appId)}">Try again</button>`;
  if (!figures?.failed) return '';
  const app = deployments.find(({ appId }) => appId === reasons?.[0]?.appIds[0]) || deployments[0];
  // One of several reports does not explain the figures of the row, so its button says less.
  const name = `Open report: ${reportPurposeLabel(app) || 'Intune app'} ${app.requiredVersion || ''}`;
  return deployments.length > 1
    ? `<button type="button" data-report-open="${esc(app.appId)}" aria-label="${esc(name)}" title="${esc(name)}">Open report</button>`
    : `<button type="button" data-report-open="${esc(app.appId)}">See why</button>`;
}
function reportRowMarkup(row) {
  const { deployments, figures, collectedAt } = row,
    [lead] = deployments,
    several = deployments.length > 1,
    running = deployments.some((app) => reportLatestRun(app) === 'running'),
    number = (key) =>
      `<td class="report-number">${figures ? consoleNumber(figures[key]) : reportValue(null)}</td>`,
    // A row under a heading of its own does not repeat it.
    note =
      running || row.section
        ? ''
        : deployments.some(reportCollectionFailed)
          ? `${several ? 'One newest report' : 'The newest report'} could not be read`
          : deployments.some((app) => reportCollectionFreshness(app) === 'stale')
            ? 'Older than 24 hours'
            : '';
  return `<tr data-reporting-row="${esc(row.id)}"${reportIsPreviousVersion(lead) ? ' class="is-superseded"' : ''}><td><button type="button" class="table-link report-app-link" data-action="device-report" data-id="${esc(lead.appId)}">${esc(row.name)}</button></td><td>${deployments
    .map((app) => {
      const version = esc(app.requiredVersion || 'Version unavailable');
      return `<div class="report-deployment">${several ? `<button type="button" class="table-link report-app-link" data-action="device-report" data-id="${esc(app.appId)}">${version}</button>` : `<strong>${version}</strong>`} <small>${esc([reportPurposeLabel(app) || 'Intune app', reportSupersessionText(app)].filter(Boolean).join(' · '))}</small></div>`;
    })
    .join('')}</td><td>${
    figures?.reporting
      ? `<span class="report-reach"><span><strong>${consoleNumber(figures.installed)}</strong> of ${consoleNumber(figures.reporting)}</span>${figuresBar(figures, row.name, 8)}</span>`
      : `<span class="muted">${figures ? 'No device has reported yet' : 'Not known'}</span>`
  }</td>${number('failed')}${number('waiting')}${number('notInstalled')}${number('notApplicable')}<td>${running ? reportChip('Collecting', 'info') : `<time datetime="${esc(collectedAt)}" title="${esc(date(collectedAt))}">${esc(agoPhrase(collectedAt))}</time>`}${note ? `<small>${note}</small>` : ''}${deployments.map(reportRetentionDate).join('')}</td><td class="report-actions-cell"><div class="report-row-actions">${reportRowAction(row)}${reportRowMenu(row)}</div></td></tr>`;
}
function reportRowsMarkup(data) {
  const view = reportingViewState(),
    all = reportRows(data.apps, view.showPrevious),
    rows = reportSortedRows(
      all.filter((row) => reportMatches(row, view)),
      view.sort,
    ),
    previousCount = data.apps.filter(reportIsPreviousVersion).length,
    reason = view.reason && reportProblems(all).find(({ id }) => id === view.reason),
    // What the figures above leave out stands under a heading that says so.
    sections = ['', ...new Set(all.map(({ section }) => section).filter(Boolean))];
  return `<p id="reporting-status" class="report-results" role="status">${esc(reportStatusText(rows.length, all.length, previousCount, view.showPrevious))}${reason ? ` · ${esc(reason.title)}` : ''}${view.q || view.show || view.reason ? ' <button type="button" class="link-button" id="reporting-clear">Clear filters</button>' : ''}</p>${
    rows.length
      ? `<div class="table-scroll report-data-table"><table class="report-table" data-managed-sort><thead><tr>${reportSortHeading('name', 'name-desc', 'Application', view.sort)}<th scope="col">Version</th>${reportSortHeading('reporting', 'reporting-asc', 'Installed of reporting', view.sort)}${reportSortHeading('failed', 'failed-asc', 'Failed', view.sort, true)}<th scope="col" class="report-number">Waiting</th><th scope="col" class="report-number">Not installed</th><th scope="col" class="report-number">Not applicable</th>${reportSortHeading('newest', 'oldest', 'Data from', view.sort)}<th scope="col" class="report-actions-col row-action-heading">Next step</th></tr></thead>${sections
          .map((section) => {
            const own = rows.filter((row) => row.section === section);
            return own.length
              ? `<tbody>${section ? `<tr class="report-section-row"><th scope="rowgroup" colspan="9">${esc(section)} · not counted above</th></tr>` : ''}${own.map(reportRowMarkup).join('')}</tbody>`
              : '';
          })
          .join('')}</table></div>`
      : `<p id="reporting-empty" class="empty">${esc(reportEmptyText(all.length, previousCount, view.showPrevious))}</p>`
  }`;
}
function deviceReportingView() {
  const head = title('', 'App reports', 'Did the applications reach their devices?');
  if (tenantId === 'local' || !state.tenant?.directoryId)
    return head + reportConnectionNotice('see which devices have their applications');
  const data = reportingData(),
    view = reportingViewState(),
    options = (rows, current) =>
      rows
        .map(
          ([value, label]) =>
            `<option value="${value}"${current === value ? ' selected' : ''}>${label}</option>`,
        )
        .join('');
  return (
    head +
    `<div id="reporting-answer">${reportingAnswerMarkup(data)}</div><p id="reporting-error" class="error-text" role="alert"${data && deviceReportingError ? '' : ' hidden'}>${data ? esc(deviceReportingError) : ''}</p><div id="reporting-problems">${reportProblemsMarkup(data)}</div>` +
    `<section class="panel" id="reporting-apps"${data?.apps?.length ? '' : ' hidden'}><h2>Applications</h2><div class="report-filters"><label class="report-search">Search<input id="reporting-search" type="search" value="${esc(view.q)}" placeholder="Application, version or Intune ID"></label><label>Show<select id="reporting-show">${options(
      [
        ['', 'All applications'],
        ...figureParts.map(([key, label]) => [key, 'With result: ' + label]),
        ['unread', 'Report could not be read'],
        ['stale', 'Older than 24 hours'],
      ],
      view.show,
    )}</select></label><label>Sort by<select id="reporting-sort">${options(reportSortOptions, view.sort)}</select></label><label class="report-previous-toggle"><input type="checkbox" id="reporting-show-previous"${view.showPrevious ? ' checked' : ''}><span>Show previous versions</span></label></div><div id="reporting-rows">${data ? reportRowsMarkup(data) : ''}</div></section>` +
    `<div id="reporting-collection">${reportingAutomationStrip(data, currentUser.role !== 'viewer', data?.apps || [])}</div>`
  );
}
/** The focused control of this page: the same action in the same part and for the same application. */
function reportFocus() {
  const control = document.activeElement,
    part = control?.closest('#reporting-answer, #reporting-problems, #reporting-rows');
  if (!part) return '';
  if (control.id) return '#' + CSS.escape(control.id);
  const row = /** @type {HTMLElement | null} */ (control.closest('[data-reporting-row]')),
    names = control.getAttributeNames().filter((name) => name.startsWith('data-'));
  return [
    '#' + part.id,
    ...(row ? [`[data-reporting-row="${CSS.escape(row.dataset.reportingRow)}"]`] : []),
    names.map((name) => `[${name}="${CSS.escape(control.getAttribute(name))}"]`).join(''),
  ].join(' ');
}
/** Draw the figures again. The search field and the other filters stay as they are.
 * @param {string} [focus] The control that keeps the focus */
function drawReporting(focus = reportFocus()) {
  const data = reportingData(),
    apps = $('#reporting-apps');
  if (!data || !apps) return;
  apps.hidden = !data.apps.length;
  $('#reporting-error').textContent = deviceReportingError;
  $('#reporting-error').hidden = !deviceReportingError;
  $('#reporting-show').value = reportingViewState().show;
  for (const [id, html] of [
    ['answer', reportingAnswerMarkup(data)],
    ['problems', reportProblemsMarkup(data)],
    ['rows', reportRowsMarkup(data)],
  ]) {
    replaceConsoleResults($('#reporting-' + id), html);
    bindReportMenus($('#reporting-' + id));
  }
  const collection = $('#reporting-collection'),
    open = [...collection.querySelectorAll('details')].map((details) => details.open);
  if (!collection.contains(document.activeElement)) {
    replaceConsoleResults(
      collection,
      reportingAutomationStrip(data, currentUser.role !== 'viewer', data.apps),
    );
    collection.querySelectorAll('details').forEach((details, index) => {
      details.open = !!open[index];
    });
  }
  if (focus) $(focus)?.focus({ preventScroll: true });
}
let reportingDrawTimer;
/** Draw what arrived by itself, as soon as nobody is using what it replaces. */
function drawReportingWhenFree() {
  clearTimeout(reportingDrawTimer);
  if (page !== 'reporting') return;
  if (consoleCanReplaceView()) drawReporting();
  else reportingDrawTimer = setTimeout(drawReportingWhenFree, 1000);
}
async function loadDeviceReporting() {
  if (deviceReportingLoading) return;
  const scope = tenantId,
    directory = state.tenant.directoryId;
  deviceReportingLoading = true;
  deviceReportingRefresh = lastFullRefresh;
  let outdated = false;
  const known = [...deviceReportingLatest];
  try {
    const readAt = Date.now(),
      result = await scoped('/reporting');
    if (scope === tenantId && directory === state.tenant.directoryId) {
      const first = !reportingData();
      deviceReportingDashboard = result;
      deviceReportingScope = scope;
      deviceReportingDirectory = directory;
      deviceReportingReadAt = readAt;
      deviceReportingError = '';
      // What a dialog has read while this answer was on its way is newer than the answer.
      for (const [id, report] of known)
        if (deviceReportingLatest.get(id) === report) deviceReportingLatest.delete(id);
      // The console can have read its state again too.
      outdated = deviceReportingRefresh !== lastFullRefresh;
      // The first figures replace a sentence, so there is nothing to disturb.
      if (first && page === 'reporting') drawReporting();
      else drawReportingWhenFree();
    }
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    deviceReportingRefresh = null;
    const slot = $('#reporting-answer');
    if (
      scope === tenantId &&
      directory === state.tenant.directoryId &&
      page === 'reporting' &&
      slot
    ) {
      if (reportingData()) {
        deviceReportingError = `The newest figures could not be read. ${error.message}`;
        $('#reporting-error').textContent = deviceReportingError;
        $('#reporting-error').hidden = false;
        return;
      }
      return reportLoadFailed(slot, 'The saved reports could not be read', error, () => {
        slot.innerHTML = reportingAnswerMarkup(null);
        perform(loadDeviceReporting);
      });
    }
    throw error;
  } finally {
    deviceReportingLoading = false;
    if (
      (outdated || scope !== tenantId || directory !== state.tenant.directoryId) &&
      page === 'reporting'
    )
      // On another page there is no place for its error, and nobody waits for it.
      loadDeviceReporting().catch(() => {});
  }
}
function bindReportMenus(root) {
  if (!root || typeof bindActionMenu !== 'function') return;
  for (const trigger of /** @type {NodeListOf<HTMLElement>} */ (
    root.querySelectorAll('[data-report-menu-trigger]')
  )) {
    const menuId = trigger.getAttribute('popovertarget');
    const menu = menuId ? document.getElementById(menuId) : null;
    if (!menu) continue;
    const items = /** @type {HTMLElement[]} */ ([...menu.querySelectorAll('button, a')]);
    bindActionMenu(trigger, menu, items);
  }
}
function bindDeviceReporting() {
  if (page !== 'reporting' || tenantId === 'local' || !state.tenant?.directoryId) {
    reportingOpenedRoute = '';
    return;
  }
  bindReportingAppRoute();
  const view = reportingViewState();
  for (const [id, key, event] of [
    ['reporting-search', 'q', 'input'],
    ['reporting-show', 'show', 'change'],
    ['reporting-sort', 'sort', 'change'],
  ])
    $('#' + id)?.addEventListener(event, (e) => {
      view[key] = /** @type {HTMLInputElement} */ (e.target).value;
      drawReporting('#' + id);
    });
  $('#reporting-show-previous')?.addEventListener('change', (e) => {
    view.showPrevious = /** @type {HTMLInputElement} */ (e.target).checked;
    saveReportingShowPrevious(view.showPrevious);
    drawReporting('#reporting-show-previous');
  });
  // The drawn parts are replaced, so one listener on each place serves them all.
  for (const id of ['#reporting-answer', '#reporting-problems', '#reporting-rows'])
    $(id).onclick = (event) => handleReportingClick(event, view);
  bindReportMenus($('#main'));
  // Whenever the console has read its state again, the copy of this page is read again too. That
  // also shows a started or failed collection, a deleted report and a changed schedule.
  if (!reportingData() || deviceReportingRefresh !== lastFullRefresh) perform(loadDeviceReporting);
}
function handleReportingClick(event, view) {
  const target = /** @type {Element} */ (event.target),
    control = /** @type {HTMLButtonElement | null} */ (target.closest('button'));
  if (!control) {
    // A click anywhere in a row opens its report, unless it selects text or meets another control.
    if (
      !target.closest('a, .row-menu, .report-actions-cell') &&
      window.getSelection()?.type !== 'Range'
    )
      /** @type {HTMLButtonElement | null} */ (
        target.closest('[data-reporting-row]')?.querySelector('.report-app-link')
      )?.click();
    return;
  }
  const { reportShow, reportProblem, reportOpen, reportReason, reportSort, reportSortColumn } =
    control.dataset;
  if (reportOpen)
    perform(() =>
      deviceReportingForm(
        reportOpen,
        false,
        reportReason ? 'devices' : 'overview',
        '',
        reportReason,
      ),
    );
  else if (control.id === 'reporting-collect') perform(() => collectStaleReports(view));
  else if (control.id === 'reporting-all-problems') {
    view.problems = !view.problems;
    drawReporting('#reporting-all-problems');
  } else if (control.id === 'reporting-clear') {
    if (view.overview) history.replaceState(null, '', '#reporting');
    Object.assign(view, { q: '', show: '', reason: '' });
    $('#reporting-search').value = '';
    drawReporting('#reporting-search');
  } else if (reportShow) {
    view.show = view.show === reportShow ? '' : reportShow;
    drawReporting(`[data-report-show="${reportShow}"]`);
  } else if (reportProblem) {
    view.reason = view.reason === reportProblem ? '' : reportProblem;
    drawReporting(`[data-report-problem="${CSS.escape(reportProblem)}"]`);
    $('#reporting-apps').scrollIntoView({ block: 'nearest' });
  } else if (reportSort) {
    view.sort = reportSort;
    $('#reporting-sort').value = reportSort;
    drawReporting(`[data-report-sort-column="${reportSortColumn}"]`);
  }
}
function reportDeviceMatches(row, filters) {
  return (
    (!filters.reason || row.reason === filters.reason) &&
    (!filters.q ||
      [
        row.deviceName,
        row.deviceId,
        row.userName,
        row.userPrincipalName,
        row.errorCode,
        row.errorHex,
        row.detail,
      ]
        .join(' ')
        .toLowerCase()
        .includes(filters.q.trim().toLowerCase())) &&
    (!filters.state || row.result === filters.state) &&
    (!filters.freshness || row.freshness === filters.freshness)
  );
}
const reportedAs = (row) => reportStateNames[row.waiting ? 'waiting' : row.state] || 'Unknown';
/** The figure that counts the device of a row. A row without a device is in no figure. */
const reportResultName = ({ result }) =>
  figureParts.find(([key]) => key === result)?.[1] || 'Not counted';
function reportDeviceTable(rows) {
  return `<div class="table-scroll report-data-table"><table class="report-devices" data-managed-sort><thead><tr><th>Device and user</th><th>Result</th><th>Installed version</th><th>Error</th><th>Reported</th><th><span class="visually-hidden">Actions</span></th></tr></thead><tbody>${rows
    .map((r, i) => {
      const device = r.deviceName || (r.deviceId ? 'Managed device' : 'Unidentified device');
      const result = reportResultName(r),
        reported = reportedAs(r);
      const detail = r.noSignedInUser
        ? `<small title="${esc(reportNoSignedInUserDetail)}">No signed-in work account</small>`
        : r.detail
          ? `<small>${esc(r.detail)}</small>`
          : '';
      const lookup = reportLookupLink(r.deviceId, r.deviceName);
      const investigate = r.deviceId
        ? `<button type="button" data-report-investigate="${esc(r.deviceId)}">Investigate device</button>`
        : '';
      return `<tr data-device-report-index="${i}"><td><div class="report-device-identity">${r.deviceId ? `<button type="button" class="report-app-link report-device-open" data-report-device="${esc(r.deviceId)}" aria-label="History for ${esc(r.deviceName || 'managed device')}">${esc(device)}</button>` : `<strong>${esc(device)}</strong>`}<small>${esc(r.userPrincipalName || r.userName || 'No user reported')}</small></div></td><td>${reportChip(result, reportResultTones[r.result])}${reported === result ? '' : `<small>Reported: ${reported}</small>`}${r.conflicting ? '<small>Two results contradict each other</small>' : ''}${detail}</td><td><span class="mono">${esc(r.reportedVersion || 'None reported')}</span>${r.requiredVersion && r.requiredVersion !== r.reportedVersion ? `<small>Should be <span class="mono">${esc(r.requiredVersion)}</span></small>` : ''}</td><td><span class="mono">${esc(Number(r.errorHex) ? r.errorHex : '—')}</span>${r.errorCode ? `<small class="mono">${esc(r.errorCode)}</small>` : ''}</td><td>${r.reportedAt ? date(r.reportedAt) : 'No date'}${r.freshness === 'stale' ? '<small>Older than 24 hours</small>' : ''}</td><td class="report-actions-cell">${reportPopoverMenu(`report-device-menu-${i}`, 'More actions for ' + device, [r.deviceId ? `<button type="button" data-report-device="${esc(r.deviceId)}">History</button>` : '', investigate, lookup].join(''))}</td></tr>`;
    })
    .join('')}</tbody></table></div>`;
}
/** Errors of the collection itself. They never say anything about an installation. */
function reportIssues(data) {
  // One interruption often stops several parts of a report, so its text is said once.
  const issues = new Map();
  for (const [part, error] of [
    ['Application', data.appError],
    ['Device results', data.devices.error],
    ['User results', data.users.error],
    ['Assignments', data.assignments?.error],
    ['Last attempt', data.runs?.[0]?.error || data.schedule?.lastError],
  ]) {
    if (!error) continue;
    const text = error.message || error,
      issue = issues.get(text) || { parts: [], denied: false };
    if (part !== 'Last attempt' || !issue.parts.length) issue.parts.push(part);
    issue.denied ||= error.status === 403;
    issues.set(text, issue);
  }
  return [...issues]
    .map(
      ([text, { parts, denied }]) =>
        `<li><strong>${parts.join(', ')}</strong>${failureMarkup(text, { className: '' })}${denied ? '<a href="#permissions">Check permissions</a>' : ''}</li>`,
    )
    .join('');
}
function reportReasonsMarkup(data) {
  const profile = reportProfileHref(data.recipeId);
  return data.failureReasons?.length
    ? `<section class="report-section"><h3>What failed or waits, and what to do</h3><ul class="report-reasons" role="list">${data.failureReasons
        .map(
          ({ id, waiting, title, explanation, nextStep, remedy, devices }) =>
            `<li><div>${chartKey(waiting ? 'waiting' : 'failed')} <strong>${consoleCount(devices, 'device')}</strong></div><div><strong>${esc(title)}</strong><p>${esc(explanation)}</p><p>${esc(nextStep)}${remedy === 'revision' && profile ? ` <a href="${esc(profile)}" data-report-lookup-link>Open application</a>` : ''}</p></div><button type="button" class="subtle" data-report-reason-devices="${esc(id)}">Show devices</button></li>`,
        )
        .join('')}</ul></section>`
    : '';
}
function reportOverviewMarkup(data, collectable) {
  const { figures, collectedAt, summary } = data,
    collecting = reportLatestRun(data) === 'running',
    issues = reportIssues(data);
  if (!collectedAt)
    return `${issues ? `<ul class="report-issue-list">${issues}</ul>` : ''}<section class="report-section"><h3>No report yet</h3><p>${collecting ? 'The first collection from Intune takes a few minutes.' : `Devices report after their next check-in with Intune.${collectable ? ' Collect from Intune reads what they have reported so far.' : ''}`}</p></section>`;
  const notice =
      issues && !collecting
        ? `<section class="report-confidence" role="note"><h3>${figures ? 'The newest report could not be read completely' : 'The newest report could not be read'}</h3><ul class="report-issue-list">${issues}</ul>${collectable ? '<p>Collect from Intune tries again.</p>' : ''}</section>`
        : '',
    // Two profiles can use this deployment, one alone and one together with another.
    deployments = Math.max(
      0,
      ...reportedApplications(state.deviceStatus)
        .filter(({ appIds }) => appIds.includes(data.appId))
        .map(({ appIds }) => appIds.length),
    ),
    notes = [
      deployments > 1
        ? `This is one of ${deployments} deployments of the application. App reports counts every device once over all of them.`
        : '',
      reportDeviceCheckIns(data),
      summary?.unidentifiedObservations
        ? `${consoleCount(summary.unidentifiedObservations, 'result')} without a device identity ${summary.unidentifiedObservations === 1 ? 'is' : 'are'} not counted.`
        : '',
      figures && !figures.reporting
        ? 'Devices report after their next check-in with Intune, if the app is assigned to them.'
        : '',
    ].filter(Boolean);
  return `${notice}${figures ? `<section class="report-section report-lead"><h3>${esc(figuresHeadline(figures))}</h3>${figuresBar(figures, data.name || 'This application')}${figuresLegend(figures)}${notes.map((note) => `<p>${esc(note)}</p>`).join('')}</section>` : ''}${reportReasonsMarkup(data)}`;
}
function reportDevicesCsv(rows) {
  const cell = (value) => {
    const text = String(value ?? '');
    const safe = /^[\t\r\n]|^\s*[=+@-]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  };
  return (
    [
      [
        'Device',
        'User',
        'Result',
        'Reported result',
        'Reported version',
        'Required version',
        'Error code',
        'Details',
        'Freshness',
        'Observed at',
      ],
      ...rows.map((r) => [
        r.deviceName || r.deviceId,
        r.userPrincipalName || r.userName,
        reportResultName(r),
        reportedAs(r),
        r.reportedVersion,
        r.requiredVersion,
        r.errorHex ?? r.errorCode,
        r.detail,
        r.freshness,
        r.reportedAt,
      ]),
    ]
      .map((row) => row.map(cell).join(','))
      .join('\r\n') + '\r\n'
  );
}
function reportDetailMarkup(data, appId, write) {
  const collectable = write && !(data.reportCollectionPaused || reportIsRemoved(data));
  const tabs = [
    ['overview', 'Overview'],
    ['devices', 'Devices'],
    ['users', 'Users'],
    ['history', 'Collection history'],
  ];
  const section = (key, html) =>
    `<section id="report-panel-${key}" class="report-tab" role="tabpanel" aria-labelledby="report-tab-${key}" tabindex="0" ${key === 'overview' ? '' : 'hidden'}>${html}</section>`;
  const devices = `<div class="report-section-heading"><h3>Devices</h3><button type="button" id="report-device-csv">Download CSV</button></div><div class="report-filters" data-modal-filter><label class="report-search">Search device, user or error<input type="search" id="report-device-search" placeholder="Device name, user, error or detail"></label><label>Result<select id="report-device-state"><option value="">All results</option>${figureParts
    .map(([v, label]) => `<option value="${v}">${label}</option>`)
    .join(
      '',
    )}</select></label><label>Reported<select id="report-device-freshness"><option value="">Any time</option><option value="fresh">In the last 24 hours</option><option value="stale">Longer ago</option><option value="unknown">No date</option></select></label><label>Reason<select id="report-device-reason"><option value="">All reasons</option>${(data.failureReasons || []).map(({ id, title }) => `<option value="${esc(id)}">${esc(title)}</option>`).join('')}</select></label><button type="button" id="report-device-clear">Clear filters</button></div><p id="report-device-results" class="report-results" role="status"></p>${reportDeviceTable(data.devices.rows)}<p id="report-device-empty" class="empty" hidden>No device matches these filters.</p><p class="report-coverage">A device can have one row for each user. It counts once, and every row shows the result it counts as.</p>`;
  const users = `<h3>Installations by user</h3><p class="report-coverage">Intune counts users separately from devices, so these numbers do not add up to the device figures.</p><label class="report-user-search">Search users<input type="search" id="report-user-search" placeholder="Name or principal name"></label><p id="report-user-results" class="report-results" role="status"></p><div id="report-users-table">${reportingUserTable(data.users, true)}</div><p id="report-user-empty" class="empty" hidden>No user matches this search.</p>${data.derivedUsers ? `<details class="report-secondary"><summary>Users counted from the device rows</summary>${reportingUserTable(data.derivedUsers)}</details>` : ''}`;
  const history = `<h3>Collection history</h3>${data.history.length ? `<div class="table-scroll"><table><thead><tr><th>Collected</th><th>Collection</th><th>Observed devices</th><th>Installed</th><th>Failed</th></tr></thead><tbody>${data.history.map((r) => `<tr><td data-sort-value="${Date.parse(r.collectedAt) || 0}">${date(r.collectedAt)}</td><td>${reportChip(r.complete ? 'Complete' : 'Partial', r.complete ? 'success' : 'warning')}</td><td>${r.summary.available === false ? 'Unavailable' : esc(r.summary.observedDevices)}</td><td>${esc(reportingCount(r.summary, 'installed'))}</td><td>${esc(reportFailedCount(r.summary) ?? 'Unavailable')}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">No saved collection history.</p>'}${reportingScheduleFields(data, write)}<details class="report-secondary report-technical"><summary>Technical details</summary><p class="report-coverage">${esc(data.source?.limitation || 'Assignment membership is not resolved.')}</p><pre>${esc(JSON.stringify({ appId, assignments: data.assignments, membership: data.membership, source: data.source }, null, 2))}</pre></details>`;
  const standing = reportIsRemoved(data) ? 'Removed from Intune' : reportSupersessionText(data);
  return `<div class="report-heading">${reportLatestRun(data) === 'running' ? '<p id="report-collection-status" role="status" class="report-coverage">Waiting for Intune. The new figures appear here by themselves. You can close this report meanwhile.</p>' : ''}<h2 id="report-title">${esc(data.name || 'Intune application')}<span class="report-version">${data.requiredVersion ? 'Version <span class="mono">' + esc(data.requiredVersion) + '</span>' : 'Version unavailable'}</span></h2><div class="report-head-status"><span class="report-context">${esc(state.tenant.name)} · App report</span>${standing ? reportChip(standing, 'neutral') : ''}${reportRetentionDate(data)}<span>${data.collectedAt ? (data.figures ? 'Data from ' : 'Last tried ') + esc(date(data.collectedAt)) : 'No data yet'}</span></div></div><div class="report-tabs" role="tablist" aria-label="Report sections">${tabs.map(([key, label]) => `<button type="button" id="report-tab-${key}" data-report-tab="${key}" role="tab" aria-controls="report-panel-${key}" aria-selected="${key === 'overview'}" tabindex="${key === 'overview' ? 0 : -1}">${label}</button>`).join('')}</div>${section('overview', reportOverviewMarkup(data, collectable))}${section('devices', devices)}${section('users', users)}${section('history', history)}<div class="dialog-footer report-footer"><div class="actions footer-secondary"><button type="button" id="report-reload">Reload saved report</button>${write ? reportPopoverMenu('report-detail-menu', 'More report actions', '<button type="button" id="report-delete" class="danger">Delete saved report</button>') : ''}</div><button type="button" id="report-close">Done</button>${collectable ? '<button type="button" id="report-collect" class="primary" ' + (reportLatestRun(data) === 'running' ? 'disabled' : '') + '>Collect from Intune</button>' : ''}</div>`;
}
function bindReportTabs() {
  const tabs = [
    .../** @type {NodeListOf<HTMLButtonElement>} */ (
      document.querySelectorAll('[data-report-tab]')
    ),
  ];
  const select = (key) =>
    tabs.forEach((t) => {
      const active = t.dataset.reportTab === key;
      t.setAttribute('aria-selected', String(active));
      t.tabIndex = active ? 0 : -1;
      $('#' + t.getAttribute('aria-controls')).hidden = !active;
    });
  tabs.forEach((tab, i) => {
    tab.onclick = () => {
      select(tab.dataset.reportTab);
      tab.focus();
    };
    tab.onkeydown = (e) => {
      const next =
        e.key === 'ArrowRight'
          ? (i + 1) % tabs.length
          : e.key === 'ArrowLeft'
            ? (i + tabs.length - 1) % tabs.length
            : e.key === 'Home'
              ? 0
              : e.key === 'End'
                ? tabs.length - 1
                : null;
      if (next !== null) {
        e.preventDefault();
        select(tabs[next].dataset.reportTab);
        tabs[next].focus();
      }
    };
  });
  return select;
}
/** What a dialog has read is newer than the figures of the pages behind it. */
function rememberReport(appId, data, collect = false) {
  const latestRunStatus = reportLatestRun(data),
    shown = latestReport(appId),
    evidence = (report) =>
      report &&
      JSON.stringify([
        report.collectedAt,
        reportLatestRun(report),
        report.schedule?.enabled,
        report.schedule?.intervalHours,
        report.schedule?.nextRunAt,
      ]),
    changed = evidence(shown) !== evidence(data);
  if (shown)
    deviceReportingLatest.set(latestReportKey(appId), {
      ...shown,
      collectedAt: data.collectedAt,
      collectionFreshness: data.collectionFreshness,
      collectionTimedOut: data.collectionTimedOut,
      complete: data.complete,
      appStatus: data.appStatus,
      summary: data.summary,
      latestRunStatus,
      runs: data.runs,
      schedule: data.schedule,
    });
  if (changed && page === 'reporting') perform(loadDeviceReporting);
  else if (changed && shown && !collect && page.startsWith('application/')) render();
}
/** The collection schedule on screen differs from the saved one. */
const reportScheduleEdited = () =>
  /** @type {HTMLInputElement[]} */ ([
    ...$('#modal-body').querySelectorAll('#report-schedule-form input'),
  ]).some((field) =>
    field.type === 'checkbox'
      ? field.checked !== field.defaultChecked
      : field.value !== field.defaultValue,
  );
async function deviceReportingForm(
  appId,
  collect = false,
  selectedTab = 'overview',
  application = '',
  reason = '',
) {
  const scope = tenantId,
    directory = state.tenant.directoryId,
    sameScope = () => scope === tenantId && directory === state.tenant.directoryId,
    mayCollect = currentUser.role !== 'viewer' && tenantId !== 'local';
  collect = collect && mayCollect;
  modal(
    '<h2>' +
      (application ? esc(application) + ': app report' : 'App report') +
      '</h2><p role="status">' +
      (collect ? 'Asking Intune for the report…' : 'Reading the saved report…') +
      '</p>',
  );
  const loading = $('#modal-body').firstElementChild;
  let data;
  try {
    data = await scoped(
      `/deployments/${encodeURIComponent(appId)}/reporting${collect ? '/collect?background=1' : ''}`,
      collect ? 'POST' : 'GET',
      collect ? { expectedDirectoryId: directory } : undefined,
    );
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (loading.isConnected && $('#modal').open && sameScope()) {
      modal(
        '<h2>' +
          (application ? esc(application) + ': ' : '') +
          (collect ? 'The report could not be requested' : 'The saved report could not be read') +
          '</h2><p role="alert" class="error-text">' +
          esc(error.message) +
          '</p><button id="report-load-retry" class="primary">Try again</button>' +
          (collect ? ' <button id="report-open-saved">View saved report</button>' : ''),
      );
      const reopen = (refresh) => {
        if (sameScope())
          return perform(() =>
            deviceReportingForm(appId, refresh, selectedTab, application, reason),
          );
      };
      $('#report-load-retry').onclick = () => reopen(collect);
      if (collect) $('#report-open-saved').onclick = () => reopen(false);
    }
    return;
  }
  if (sameScope()) deviceReportingRefresh = null;
  if (!loading.isConnected || !$('#modal').open || !sameScope()) return;
  rememberReport(appId, data, collect);
  const write = currentUser.role !== 'viewer' && tenantId !== 'local',
    publication = state.publication
      ?.filter((p) => p.appId === appId && !p.deletedAt)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  if (publication)
    data = {
      ...data,
      name:
        data.name && data.name !== appId
          ? data.name
          : state.recipe?.find((r) => r.id === publication.recipeId)?.name || data.name,
      requiredVersion: data.requiredVersion || publication.version,
    };
  modal(reportDetailMarkup(data, appId, write));
  $('#modal').classList.add('report-dialog');
  $('#modal').setAttribute('aria-labelledby', 'report-title');
  const select = bindReportTabs();
  select(selectedTab);
  $('#report-tab-' + selectedTab).focus({ preventScroll: true });
  const deviceFilters = () => ({
    q: $('#report-device-search').value,
    state: $('#report-device-state').value,
    reason: $('#report-device-reason').value,
    freshness: $('#report-device-freshness').value,
  });
  const filter = () => {
    const filters = deviceFilters();
    let count = 0,
      unidentified = 0;
    const devices = new Set();
    /** @type {NodeListOf<HTMLTableRowElement>} */ (
      document.querySelectorAll('[data-device-report-index]')
    ).forEach((r) => {
      const row = data.devices.rows[Number(r.dataset.deviceReportIndex)];
      r.hidden = !reportDeviceMatches(row, filters);
      if (r.hidden) return;
      count++;
      if (row.deviceId) devices.add(row.deviceId);
      else unidentified++;
    });
    const rows = count - unidentified;
    $('#report-device-results').textContent =
      `${consoleCount(devices.size, 'device')}${rows === devices.size ? '' : ` in ${consoleCount(rows, 'row')}`}${unidentified ? ` and ${consoleCount(unidentified, 'result')} without a device` : ''}`;
    $('#report-device-empty').hidden = count > 0;
    /** @type {HTMLButtonElement} */ ($('#report-device-csv')).disabled = count === 0;
  };
  $('#report-device-csv').onclick = () => {
    const filters = deviceFilters();
    const csv = reportDevicesCsv(
      data.devices.rows.filter((row) => reportDeviceMatches(row, filters)),
    );
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'app-report-devices.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  $('#report-device-search').oninput = filter;
  $('#report-device-state').onchange = filter;
  $('#report-device-freshness').onchange = filter;
  $('#report-device-reason').onchange = filter;
  const reasons = $('#report-device-reason');
  // The report can be newer than the figure that was followed. Then it is empty, not everything.
  if (reason && !data.failureReasons?.some(({ id }) => id === reason))
    reasons.add(new Option('No longer reported', reason));
  reasons.value = reason || '';
  $('#report-device-clear').onclick = () => {
    for (const id of ['search', 'state', 'freshness', 'reason'])
      /** @type {HTMLInputElement} */ ($('#report-device-' + id)).value = '';
    filter();
    $('#report-device-search').focus();
  };
  filter();
  document.querySelectorAll('[data-report-reason-devices]').forEach((node) => {
    const control = /** @type {HTMLButtonElement} */ (node);
    control.onclick = () => {
      $('#report-device-clear').click();
      $('#report-device-reason').value = control.dataset.reportReasonDevices;
      filter();
      select('devices');
      $('#report-tab-devices').focus();
    };
  });
  const filterUsers = () => {
    const rows = [
        .../** @type {NodeListOf<HTMLTableRowElement>} */ (
          document.querySelectorAll('#report-users-table tbody tr')
        ),
      ],
      q = $('#report-user-search').value.trim().toLowerCase();
    let count = 0;
    rows.forEach((r) => {
      r.hidden = !r.cells[0].textContent.toLowerCase().includes(q);
      if (!r.hidden) count++;
    });
    $('#report-user-results').textContent =
      `${consoleNumber(count)} of ${consoleCount(rows.length, 'user')}`;
    $('#report-user-empty').hidden = count > 0;
  };
  $('#report-user-search').oninput = filterUsers;
  filterUsers();
  bindReportMenus($('#modal-body'));
  bindReportLookupLinks($('#modal-body'));
  const deviceTable = /** @type {HTMLElement | null} */ (
    document.querySelector('.report-devices tbody')
  );
  if (deviceTable)
    deviceTable.onclick = (event) => {
      const target = /** @type {Element} */ (event.target);
      if (
        target.closest('a, button, .report-actions-cell') ||
        window.getSelection()?.type === 'Range'
      )
        return;
      /** @type {HTMLButtonElement | null} */ (
        target.closest('tr')?.querySelector('.report-device-open')
      )?.click();
    };
  $('#report-close').onclick = () => (reportScheduleEdited() ? dismissModal() : closeModal());
  $('#report-delete')?.addEventListener('click', () =>
    perform(() => managementRemovalForm('report', appId)),
  );
  const activeTab = () =>
    /** @type {HTMLButtonElement} */ (
      document.querySelector('[data-report-tab][aria-selected=true]')
    ).dataset.reportTab;
  $('#report-collect')?.addEventListener('click', () =>
    perform(() => deviceReportingForm(appId, true, activeTab())),
  );
  $('#report-reload').onclick = () => {
    if (!reportScheduleEdited() || confirm('Discard unsaved changes?'))
      perform(() => deviceReportingForm(appId, false, activeTab()));
  };
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-report-device]')
  ).forEach(
    (b) => (b.onclick = () => perform(() => deviceReportingHistory(appId, b.dataset.reportDevice))),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-report-user]')
  ).forEach(
    (b) =>
      (b.onclick = () => perform(() => deviceReportingUserHistory(appId, b.dataset.reportUser))),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-report-investigate]')
  ).forEach(
    (b) =>
      (b.onclick = () => perform(() => troubleshootingForm(appId, b.dataset.reportInvestigate))),
  );
  $('#report-schedule-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget,
      error = $('#report-schedule-error'),
      submit = /** @type {HTMLButtonElement} */ (
        /** @type {BrowserForm} */ (form).querySelector('button')
      );
    submit.disabled = true;
    try {
      if (scope !== tenantId || directory !== state.tenant.directoryId) return;
      await scoped(`/deployments/${encodeURIComponent(appId)}/reporting/schedule`, 'PUT', {
        expectedDirectoryId: directory,
        enabled: /** @type {BrowserForm} */ (form).elements.enabled.checked,
        intervalHours: Number(/** @type {BrowserForm} */ (form).elements.intervalHours.value),
      });
      if (scope !== tenantId || directory !== state.tenant.directoryId) return;
      deviceReportingRefresh = null;
      await deviceReportingForm(appId, false, 'history');
      if (page === 'reporting') perform(loadDeviceReporting);
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      error.textContent = e.message;
    } finally {
      submit.disabled = false;
    }
  });
  if (reportLatestRun(data) === 'running') watchReportCollection(appId, scope, directory);
}

function watchReportCollection(appId, scope, directory) {
  const heading = $('#report-title'),
    status = $('#report-collection-status');
  const current = () =>
    heading?.isConnected &&
    $('#modal').open &&
    scope === tenantId &&
    directory === state.tenant.directoryId;
  const poll = async () => {
    if (!current()) return;
    try {
      const data = await scoped(`/deployments/${encodeURIComponent(appId)}/reporting`);
      if (!current()) return;
      if (reportLatestRun(data) === 'running') {
        setTimeout(poll, 5000);
        return;
      }
      deviceReportingRefresh = null;
      if (reportScheduleEdited()) {
        rememberReport(appId, data);
        status.textContent =
          'The collection has ended, but this report still shows the state before it. Save your changes or reload the report. Overview then shows the result.';
        if (page === 'reporting' && !deviceReportingRefresh) perform(loadDeviceReporting);
        return;
      }
      const tab =
        /** @type {HTMLButtonElement} */ (
          document.querySelector('[data-report-tab][aria-selected=true]')
        )?.dataset.reportTab || 'overview';
      await deviceReportingForm(appId, false, tab);
      // The dialog has not read them if its own answer failed or somebody closed it.
      if (page === 'reporting' && !deviceReportingRefresh) perform(loadDeviceReporting);
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (current() && status)
        status.textContent =
          'The progress could not be read. The collection continues; reload this report in a few minutes. ' +
          error.message;
    }
  };
  setTimeout(poll, 5000);
}

function reportingUserTable(users = {}, history = false) {
  return `<p>${reportChip(users.complete ? 'Complete export' : 'Partial / unavailable export', users.complete ? 'success' : 'warning')}</p>${users.error ? failureMarkup(users.error.message, { label: 'User report: ' }) : ''}<table class="report-users"><thead><tr><th>User</th><th class="report-number">Installed</th><th class="report-number">Failed</th><th class="report-number">Not installed</th><th class="report-number">Not applicable</th><th class="report-number">Pending</th><th><span class="visually-hidden">Actions</span></th></tr></thead><tbody>${(users.rows || []).map((u) => `<tr><td>${esc(u.userPrincipalName || u.userName || u.id)}${u.conflicting ? '<small>' + reportChip('Conflicting', 'warning') + '</small>' : ''}</td>${['installed', 'failed', 'notInstalled', 'notApplicable', 'pendingInstall'].map((k) => `<td class="report-number">${reportValue(u.counts?.[k])}</td>`).join('')}<td>${history && users.independent ? `<button type="button" class="subtle" data-report-user="${esc(u.id)}">History</button>` : ''}</td></tr>`).join('')}</tbody></table><details class="report-secondary"><summary>Population & source details</summary><p class="report-coverage">${esc(users.scope || 'No independent user report collected.')}</p><p class="report-coverage">${users.independent ? 'Independent Intune user aggregates; reporting timestamps and distinct device identities are unavailable.' : 'Derived from device-report rows only.'}</p></details>`;
}
function reportingRunMarkup(r) {
  const line = `${date(r.startedAt)} · ${r.status}${r.resumedAt ? ' · resumed' : ''}${r.status === 'running' ? ' · lease until ' + date(new Date(r.leaseUntil).toISOString()) : ''}`;
  return r.error
    ? failureMarkup(r.error.message, { label: line + ' · ', className: '' })
    : `<p>${esc(line)}</p>`;
}
function reportingScheduleFields(data, write) {
  const p = data.schedule || {};
  return `<details><summary>Recurring collection · ${p.enabled === true ? 'enabled' : p.enabled === false ? 'off' : 'unknown'}</summary>${p.optedOut ? '<p>Automatic collection is opted out because this report was deleted. Enable recurring collection to resume it.</p>' : ''}<p>Saving makes this a manual schedule that automatic status updates leave unchanged. Collects separate device and user exports. It does not publish or assign applications. A paused schedule allows a collection already running to finish.</p>${write ? `<form id="report-schedule-form"><label><input type="checkbox" name="enabled" ${p.enabled ? 'checked' : ''}>Enable recurring collection for this app</label><label>Interval (hours)<input type="number" name="intervalHours" min="1" max="168" required value="${Number.isFinite(p.intervalHours) ? p.intervalHours : ''}"></label><button>Save schedule</button><p id="report-schedule-error" role="alert"></p></form>` : ''}<p>Next collection: ${p.nextRunAt ? date(p.nextRunAt) : p.enabled === false ? 'Not scheduled' : 'Unknown'} · Last result: ${esc(p.lastStatus || 'Unknown')}</p>${p.lastError ? failureMarkup(p.lastError.message) : ''}<p>Failed or partial exports use increasing retry delays, capped by the configured interval. After a restart, interrupted collections retain their export IDs; scheduled reports resume immediately and manual reports resume when collected again.</p>${(data.runs || []).map(reportingRunMarkup).join('')}</details>`;
}

async function deviceReportingUserHistory(appId, userId) {
  const stillCurrent = modalCheckpoint(true);
  const scope = tenantId,
    directory = state.tenant.directoryId,
    data = await scoped(
      `/deployments/${encodeURIComponent(appId)}/reporting/users/${encodeURIComponent(userId)}`,
    );
  if (!stillCurrent() || scope !== tenantId || directory !== state.tenant.directoryId) return;
  modal(
    `<h2>Independent user history</h2><p>${esc(data.limitation)}</p>${data.snapshots.map((s) => `<section class="panel"><h3>${date(s.collectedAt)}</h3>${s.rows.length ? reportingUserTable({ independent: true, complete: s.complete, rows: s.rows }) : '<p>No independent observation in this collection.</p>'}</section>`).join('')}<button id="user-report-back">Back to app report</button>`,
  );
  $('#user-report-back').onclick = () => perform(() => deviceReportingForm(appId, false, 'users'));
}
async function deviceReportingHistory(appId, deviceId) {
  const stillCurrent = modalCheckpoint(true);
  const scope = tenantId,
    directory = state.tenant.directoryId,
    data = await scoped(
      `/deployments/${encodeURIComponent(appId)}/reporting/devices/${encodeURIComponent(deviceId)}`,
    );
  if (!stillCurrent() || scope !== tenantId || directory !== state.tenant.directoryId) return;
  modal(
    `<h2>Device outcome history</h2><button id="report-investigate">Why has this device not updated?</button><p class="mono">${esc(deviceId)}</p><p>${esc(data.limitation)}</p>${data.snapshots.map((h) => `<section class="panel"><h3>${date(h.collectedAt)}</h3><p>${h.complete ? 'Complete collection' : 'Partial / unavailable collection'} · ${esc(h.appStatus)}</p>${h.rows.length ? h.rows.map((r) => `<p><strong>${esc(r.state)}</strong> · ${esc(r.userPrincipalName || 'Device context')} · reported ${date(r.reportedAt)} · ${esc(r.freshness)}</p><p>${esc(r.detail || 'No detail')} · ${esc(r.errorHex || 'No error code reported')}</p>`).join('') : '<p>No observation in this collection.</p>'}</section>`).join('')}<div class="dialog-footer"><button type="button" id="report-history-back">Back to app report</button></div>`,
    { wide: true },
  );
  $('#report-investigate').onclick = () => perform(() => troubleshootingForm(appId, deviceId));
  $('#report-history-back').onclick = () =>
    perform(() => deviceReportingForm(appId, false, 'devices'));
}
