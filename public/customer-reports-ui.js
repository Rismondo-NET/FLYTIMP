let customerReportData = /** @type {BrowserCustomerReportData} */ (null),
  customerReportScope = '',
  customerReportDirectory = '',
  customerReportLoading = false;

/** @typedef {{customer: string, report: string}} LinkedCustomerReport */
/** @type {{target: LinkedCustomerReport, generation: number, controller: AbortController, directoryId?: string | null, pdf?: Promise<Blob>} | null} */
let pendingCustomerReport = null;

/** @param {LinkedCustomerReport} target @param {number} generation */
function queueLinkedCustomerReport(target, generation) {
  cancelLinkedCustomerReport();
  pendingCustomerReport = { target, generation, controller: new AbortController() };
}

function cancelLinkedCustomerReport() {
  const pending = pendingCustomerReport;
  if (!pending) return;
  pendingCustomerReport = null;
  pending.pdf = undefined;
  pending.controller.abort();
}

function discardLinkedCustomerReportOutsideScope() {
  const pending = pendingCustomerReport;
  if (
    pending &&
    (page !== 'customer-reports' ||
      pending.target.customer !== tenantId ||
      pending.generation !== startupGeneration)
  )
    cancelLinkedCustomerReport();
}

function bindLinkedCustomerReport() {
  const pending = pendingCustomerReport;
  if (!pending || pending.generation !== startupGeneration || pending.target.customer !== tenantId)
    return;
  const directoryId = state.tenant.directoryId ?? null;
  if (pending.directoryId !== undefined && pending.directoryId !== directoryId) {
    cancelLinkedCustomerReport();
    return;
  }
  const root = $('#customer-report-landing');
  if (!root || root.dataset.reportId === pending.target.report) return;
  pending.directoryId = directoryId;
  const current = () =>
    pending === pendingCustomerReport &&
    pending.generation === startupGeneration &&
    root.isConnected &&
    page === 'customer-reports' &&
    readConsoleRoute().page === 'customer-reports' &&
    tenantId === pending.target.customer &&
    (state.tenant?.directoryId ?? null) === directoryId;
  // A workspace render replaces the region while the authenticated PDF read can still be pending.
  openLinkedCustomerReport(
    pending.target,
    root,
    current,
    (path) => (pending.pdf ??= fetchLinkedCustomerReportPdf(path, pending.controller.signal)),
  ).then((handled) => {
    if (handled && pending === pendingCustomerReport) pendingCustomerReport = null;
  });
}

/** @param {string} path @param {AbortSignal} [signal] */
async function fetchLinkedCustomerReportPdf(path, signal) {
  const response = await fetch(path, { credentials: 'same-origin', redirect: 'error', signal });
  if (response.status === 404) throw Error('This saved report is unavailable or expired.');
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/pdf'))
    throw Error('The report PDF could not be downloaded. Check your sign-in and customer access.');
  return response.blob();
}

/** @param {LinkedCustomerReport} target @param {HTMLElement} root @param {() => boolean} current */
async function openLinkedCustomerReport(
  target,
  root,
  current,
  readPdf = fetchLinkedCustomerReportPdf,
) {
  const path = notificationReportPath(target.customer, target.report);
  if (!path || !current()) return false;
  root.hidden = false;
  root.dataset.reportId = target.report;
  root.innerHTML =
    '<section class="panel"><h2>Saved report from email</h2><p data-report-period hidden></p><p role="status">Preparing the authenticated PDF download…</p><div class="actions"></div></section>';
  const status = root.querySelector('[role="status"]');
  try {
    const pdf = await readPdf(path);
    if (!current()) return false;
    const link = document.createElement('a');
    link.href = path;
    link.download = 'patch-report-' + target.report + '.pdf';
    link.textContent = 'Download PDF again';
    root.querySelector('.actions').append(link);
    const htmlLink = document.createElement('a');
    htmlLink.href = path.slice(0, -3) + 'html';
    htmlLink.download = 'patch-report-' + target.report + '.html';
    htmlLink.textContent = 'Download saved HTML';
    root.querySelector('.actions').append(htmlLink);
    const objectUrl = URL.createObjectURL(pdf);
    const download = document.createElement('a');
    download.href = objectUrl;
    download.download = link.download;
    download.hidden = true;
    root.append(download);
    download.click();
    download.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
    status.textContent = 'Saved report PDF download started.';
  } catch (error) {
    if (!current()) return false;
    status.textContent = /** @type {Error} */ (error).message;
  }
  return true;
}

/** @param {HTMLElement} root @param {BrowserCustomerReportData['reports']} reports @param {(value: string) => string} formatDate */
function describeLinkedCustomerReport(root, reports, formatDate) {
  const reportId = root?.dataset?.reportId;
  if (!reportId) return;
  const saved = reports?.find((report) => report.id === reportId),
    period = root.querySelector('[data-report-period]');
  if (!saved || !period || !saved.period) return;
  period.textContent =
    saved.period.startDate +
    ' to ' +
    saved.period.endDate +
    ' · Saved ' +
    formatDate(saved.createdAt) +
    ' · Expires ' +
    formatDate(saved.expiresAt);
  /** @type {HTMLElement} */ (period).hidden = false;
}

function customerReportRiskMarkup(risk, time, escape, interactive) {
  if (!risk?.enabled) return '';
  const trends = risk.trend || [],
    kinds = [
      ['critical', 'Critical'],
      ['warning', 'Warning'],
      ['info', 'Informational'],
    ],
    max = Math.max(1, ...trends.flatMap((point) => kinds.map(([key]) => Number(point[key]) || 0)));
  const summary = `${consoleCount(risk.totalFindings, 'finding')} at report generation · ${consoleCount(risk.summary.kev, 'known exploited finding')} · ${consoleCount(risk.summary.incomplete, 'finding with incomplete evidence', 'findings with incomplete evidence')}`;
  if (interactive && trends.length < 2) {
    const point = trends[0];
    const sample = point
      ? `${time(point.at.slice(0, 10), true)}: ${kinds.map(([key, label]) => `${consoleNumber(Number(point[key]) || 0)} ${label.toLowerCase()}`).join(' · ')}. The trend appears after the next sample.`
      : 'No risk observations were captured for this period.';
    return `<section class="panel report-risk-section"><h2>Risk trend</h2><p>${summary}</p><p class="report-risk-sample">${sample}</p></section>`;
  }
  return `<section class="panel${interactive ? ' report-risk-section' : ''}"><h2>Risk trend</h2><p>${summary}</p><p class="muted">Cached product/version observations. Only sampled dates are shown.</p>${
    trends.length
      ? `<div class="table-scroll report-risk-trend" role="region" aria-label="Risk trend observations" tabindex="0"><table><thead><tr><th scope="col">Observation date</th>${kinds.map(([, label]) => `<th scope="col">${label}</th>`).join('')}</tr></thead><tbody>${[
          ...trends,
        ]
          .reverse()
          .map(
            (point) =>
              `<tr><th scope="row">${time(point.at.slice(0, 10), true)}</th>${kinds
                .map(([key]) => {
                  const value = Number(point[key]) || 0;
                  return `<td><div class="report-risk-value"><progress class="risk-${key}" value="${escape(value)}" max="${escape(max)}" aria-hidden="true"></progress><span>${consoleNumber(value)}</span></div></td>`;
                })
                .join('')}</tr>`,
          )
          .join('')}</tbody></table></div>`
      : '<p>No risk observations were captured for this period.</p>'
  }</section>`;
}
const customerReportActionStates = ['overdue', 'outstanding', 'unknown', 'excluded'];
const customerReportActionPageSize = 50;
function customerReportTime(value, dateOnly = false, escape = esc, formatDate = date) {
  if (!value) return 'Unknown';
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return 'Unknown';
  const text = dateOnly
    ? parsed.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
      })
    : formatDate(value);
  return `<time datetime="${escape(value)}">${escape(text)}</time>`;
}
function customerReportActionGroups(matches, filters, query, time, escape) {
  const groups = new Map();
  for (const row of matches) {
    const key = row.appId || row.application;
    if (!groups.has(key)) groups.set(key, { name: row.application, rows: [], oldest: null });
    const group = groups.get(key);
    group.rows.push(row);
    const observed = Date.parse(row.reportedAt);
    if (Number.isFinite(observed) && (group.oldest === null || observed < Date.parse(group.oldest)))
      group.oldest = row.reportedAt;
  }
  const size = customerReportActionPageSize;
  const start = filters.page * size;
  const outcome = matches[0].status;
  const uniformOutcome = matches.every((row) => row.status === outcome);
  const caption = uniformOutcome
    ? consoleCount(matches.length, outcome === 'outstanding' ? 'outstanding action' : 'action') +
      (outcome === 'outstanding' ? '' : ' · ' + escape(consoleLabel(outcome)))
    : consoleCount(matches.length, 'action');
  return `<p class="report-results" role="status">${caption} · ${consoleCount(groups.size, 'application')}</p><div class="report-action-groups">${[
    ...groups.values(),
  ]
    .sort((a, b) => b.rows.length - a.rows.length || a.name.localeCompare(b.name))
    .slice(start, start + size)
    .map(
      ({ name, rows, oldest }) =>
        `<details class="report-action-group"${query ? ' open' : ''}><summary><span class="report-action-summary"><strong>${escape(name)}</strong><span>${consoleCount(rows.length, 'device')}</span><span>${oldest ? 'Oldest observation ' + time(oldest) : 'Observation date unknown'}</span></span></summary><ul class="report-action-devices" role="list">${rows
          .map(
            (row) =>
              `<li><span class="report-action-device">${escape(row.device)}${uniformOutcome ? '' : `<span class="report-action-outcome">${escape(consoleLabel(row.status))}</span>`}</span><span class="report-action-time"><span class="visually-hidden">${row.reportedAt ? 'Observed ' : ''}</span>${row.reportedAt ? time(row.reportedAt) : 'Not dated'}</span></li>`,
          )
          .join('')}</ul></details>`,
    )
    .join(
      '',
    )}</div>${groups.size > size ? `<div class="report-pagination" aria-label="Outstanding action pages"><button type="button" data-customer-action-page="${filters.page - 1}"${start === 0 ? ' disabled' : ''}>Previous page</button><span>Page ${filters.page + 1} of ${Math.ceil(groups.size / size)}</span><button type="button" data-customer-action-page="${filters.page + 1}"${start + size >= groups.size ? ' disabled' : ''}>Next page</button></div>` : ''}`;
}
function customerReportOutstanding(devices, filters, time, escape) {
  const query = filters.q.trim().toLowerCase();
  const matches = devices.filter(
    (row) =>
      !['installed', 'notApplicable'].includes(row.status) &&
      (!filters.status || filters.status === row.status) &&
      (!query || [row.application, row.device].join(' ').toLowerCase().includes(query)),
  );
  if (!matches.length)
    return '<p class="empty">No outstanding actions match this view. Clear search filters or choose another period.</p>';
  if (filters.interactive) return customerReportActionGroups(matches, filters, query, time, escape);
  const size = 200;
  return `<p class="report-results" role="status">1–${Math.min(size, matches.length)} of ${consoleCount(matches.length, 'action')}</p><div class="table-scroll report-data-table"><table data-managed-sort><thead><tr><th>Application</th><th>Device</th><th>Outcome</th><th>Observed</th></tr></thead><tbody>${matches
    .slice(0, size)
    .map(
      (row) =>
        `<tr><td>${escape(row.application)}</td><td>${escape(row.device)}</td><td>${escape(consoleLabel(row.status))}</td><td>${time(row.reportedAt)}</td></tr>`,
    )
    .join(
      '',
    )}</tbody></table></div>${matches.length > size ? '<p>Download CSV for all observed device/app pairs.</p>' : ''}`;
}
function bindCustomerReportOutstanding(root, devices) {
  const list = root.querySelector('#customer-report-actions'),
    search = /** @type {HTMLInputElement} */ (root.querySelector('#customer-report-action-search')),
    status = /** @type {HTMLSelectElement} */ (
      root.querySelector('#customer-report-action-status')
    );
  if (!list || !search || !status) return;
  const filters = { interactive: true, q: '', status: '', page: 0 };
  const draw = () => {
    list.innerHTML = customerReportOutstanding(devices, filters, customerReportTime, esc);
  };
  const update = () => {
    Object.assign(filters, { q: search.value, status: status.value, page: 0 });
    draw();
  };
  search.oninput = update;
  status.onchange = update;
  list.addEventListener('click', (event) => {
    const target = /** @type {HTMLElement | null} */ (
      /** @type {Element} */ (event.target).closest('[data-customer-action-page]')
    );
    if (!target) return;
    filters.page = Number(target.dataset.customerActionPage);
    draw();
    /** @type {HTMLElement | null} */ (list.querySelector('button:not(:disabled)'))?.focus();
  });
}
function customerReportSavedTable(reports, base, time, escape) {
  if (!reports.length)
    return '<p class="empty">No saved reports yet. An operator can save a downloadable report or enable scheduled reporting.</p>';
  return `<div class="table-scroll report-data-table"><table data-managed-sort><thead><tr><th>Period</th><th>Generated</th><th>Expires</th><th>Downloads</th></tr></thead><tbody>${reports.map((report) => `<tr><td>${time(report.period.startDate, true)} to ${time(report.period.endDate, true)}</td><td>${time(report.createdAt)}</td><td>${time(report.expiresAt)}</td><td><div class="report-downloads">${['html', 'pdf', 'csv'].map((format) => `<a href="${escape(base)}/${encodeURIComponent(report.id)}/artifact/${format}" aria-label="Download ${format.toUpperCase()} for ${escape(report.period.startDate)} to ${escape(report.period.endDate)}" download>${format.toUpperCase()}</a>`).join('')}</div></td></tr>`).join('')}</tbody></table></div>`;
}
/** @param {BrowserCustomerReportData} data @param {string} base @param {(value: unknown) => string} [escape] @param {(value: string) => string} [formatDate] */
function customerReportBody(data, base, escape = esc, formatDate = date, interactive = false) {
  const esc = escape;
  const time = (value, dateOnly = false) => customerReportTime(value, dateOnly, escape, formatDate);
  /** @param {BrowserCustomerReport['apps'][number]} app */
  const observationAge = (app) => {
    const minimum = 'ageIsLowerBound' in app && app.ageIsLowerBound === true,
      days = app.ageDays === null ? 'Unknown' : consoleCount(app.ageDays, 'day');
    return `${minimum ? 'at least ' : ''}${days}<small>${minimum ? 'First retained observation ' : ''}${time(app.ageOriginAt)}</small>`;
  };
  const r = data.report,
    t = r.totals,
    { risk, branding } =
      /** @type {BrowserCustomerReport & {risk?: any, branding?: {logoUrl?: string}}} */ (r),
    logo = base + '/branding/logo';
  const outcomes = interactive
    ? [
        ['Installed', 'installed'],
        ['Outstanding', 'outstanding'],
        ['Not applicable', 'notApplicable'],
        ['Overdue', 'overdue'],
        ['Approved exclusions', 'excluded'],
        ['Unknown', 'unknown'],
      ]
    : [
        ['Installed', 'installed'],
        ['Overdue', 'overdue'],
        ['Outstanding', 'outstanding'],
        ['Approved exclusions', 'excluded'],
        ['Not applicable', 'notApplicable'],
        ['Unknown', 'unknown'],
      ];
  const targetOutcomes = interactive
    ? outcomes.filter(([, key]) => key !== 'excluded')
    : outcomes.filter(([, key]) => ['installed', 'overdue', 'unknown'].includes(key));
  return `<section class="panel">${branding?.logoUrl === logo ? `<img class="customer-report-logo" src="${esc(logo)}" alt="Report logo">` : ''}<h2>${esc(r.brand === r.customer.name ? r.customer.name : r.brand + ' · ' + r.customer.name)}</h2><p>${time(r.period.startDate, true)} to ${time(r.period.endDate, true)} (${esc(r.period.timezone)})</p><div class="metrics customer-report-facts">${outcomes
    .map(
      ([name, key]) =>
        `<div class="metric"><span>${name}</span><strong>${consoleNumber(t[key])}</strong></div>`,
    )
    .join(
      '',
    )}</div><p>${consoleCount(t.observedApps, 'application')} · ${consoleCount(t.observedDeviceAppPairs, 'observed device/app pair')} · ${consoleCount(t.observedDistinctDevices, 'observed distinct device')}${t.unidentifiedRows ? ' · ' + consoleCount(t.unidentifiedRows, 'observation') + ' without a device ID' : ''}</p><p>Unobserved customer population: <strong>Unknown</strong>. Evidence as of ${time(r.asOf)}.</p><details><summary>Definitions and evidence coverage</summary>${Object.values(
    r.semantics,
  )
    .map((p) => `<p>${esc(p.replace('unidentified rows', 'observations without a device ID'))}</p>`)
    .join(
      '',
    )}<p>${esc(r.configurationApplied)}</p><p>Inventory: ${r.inventory.collectedAt ? time(r.inventory.collectedAt) : 'Not collected'}, ${r.inventory.fresh ? 'within freshness target' : 'stale or unavailable'}. ${consoleCount(r.inventory.applicationVersionRows, 'application/version row')}.</p></details></section>${customerReportRiskMarkup(risk, time, esc, interactive)}<section class="panel"><h2>Application targets</h2>${
    r.apps.length
      ? `<div class="table-scroll report-data-table"><table data-managed-sort${interactive ? ' class="report-targets-table"' : ''}><thead><tr><th>Application</th><th>Target</th><th>Observation age</th><th>Observed</th>${targetOutcomes.map(([label]) => `<th>${label}</th>`).join('')}<th>Collected</th></tr></thead><tbody>${r.apps
          .map((app) => {
            const href = interactive ? reportAppHref(app.appId) : '';
            const purpose = interactive
              ? reportPurposeLabel(app)
              : app.deploymentPurpose === 'install'
                ? 'Installation'
                : app.deploymentPurpose === 'update'
                  ? 'Update only'
                  : '';
            const name = esc(app.name || 'Intune application');
            return `<tr><td>${href ? `<a class="report-app-link" href="${esc(href)}">${name}</a>` : name}<small>${esc([purpose, 'Required ' + (app.requiredVersion || 'unknown')].filter(Boolean).join(' · '))}</small></td><td>${esc(app.className)} · ${consoleCount(app.targetDays, 'day')}</td><td>${observationAge(app)}</td><td>${consoleNumber(app.observedDevices ?? Object.values(app.counts).reduce((total, count) => total + count, 0))}</td>${targetOutcomes.map(([, key]) => `<td>${key === 'outstanding' ? `<strong>${consoleNumber(app.counts[key])}</strong>` : consoleNumber(app.counts[key])}</td>`).join('')}<td>${time(app.collectedAt)}${app.complete ? '' : ' · partial'}</td></tr>`;
          })
          .join('')}</tbody></table></div>`
      : '<p class="empty">No saved evidence for current deployments in this period. View another period or collect data in App reports.</p>'
  }</section><section class="panel"><div class="report-section-heading"><h2>Outstanding actions</h2>${interactive ? `<div class="report-query"><label>Search actions<input type="search" id="customer-report-action-search" placeholder="Application or device"></label><label>Outcome<select id="customer-report-action-status"><option value="">All outcomes</option>${customerReportActionStates.map((status) => `<option value="${status}">${esc(consoleLabel(status))}</option>`).join('')}</select></label></div>` : ''}</div><div ${interactive ? 'id="customer-report-actions"' : ''}>${customerReportOutstanding(r.devices, { interactive, page: 0, q: '', status: '' }, time, esc)}</div></section><section class="panel"><h2>Approved exclusions</h2>${r.exclusions.length ? r.exclusions.map((e) => `<p><strong>${esc(e.owner)} · ${e.active ? 'Active' : e.revoked ? 'Revoked' : 'Expired'}</strong><br>${esc(e.reason)}<br>Expires ${time(e.expiresAt)}</p>`).join('') : '<p>No exclusions.</p>'}<h3>Completed service changes</h3>${r.completedChanges.map((c) => `<p>${esc(c.fromVersion)} to ${esc(c.toVersion)} · ${time(c.completedAt)}<br>${esc(consoleLabel(c.outcome))}</p>`).join('') || '<p>No completed version transitions in this period.</p>'}<p>${consoleCount(r.completed.length, 'installed observation')} in the reporting period; this does not prove when the change occurred.</p></section><section class="panel"><h2>Saved reports</h2>${customerReportSavedTable(data.reports, base, time, esc)}</section>`;
}
const customerReportPresets = [
  ['7', 'Last 7 days'],
  ['30', 'Last 30 days'],
  ['month', 'Previous month'],
  ['quarter', 'Previous quarter'],
];
function customerReportPreset(key, timezone, now = Date.now()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(new Date(now))
      .map((part) => [part.type, part.value]),
  );
  const year = Number(parts.year),
    month = Number(parts.month) - 1,
    today = Date.UTC(year, month, Number(parts.day));
  const day = 86400000;
  const boundary = key === 'quarter' ? month - (month % 3) : month;
  const start =
    key === '7' || key === '30'
      ? today - (Number(key) - 1) * day
      : Date.UTC(year, boundary - (key === 'quarter' ? 3 : 1), 1);
  const end = key === '7' || key === '30' ? today : Date.UTC(year, boundary, 1) - day;
  return {
    startDate: new Date(start).toISOString().slice(0, 10),
    endDate: new Date(end).toISOString().slice(0, 10),
    timezone,
  };
}
function customerReportsView() {
  if (tenantId === 'local' || !state.tenant?.directoryId)
    return (
      title('', 'Customer reports', 'Review observed patch outcomes and approved exclusions.') +
      reportConnectionNotice('view customer reports')
    );
  return (
    title(
      '',
      'Customer reports',
      'Review observed patch outcomes against customer targets and save a report for sharing.',
      currentUser.role === 'viewer'
        ? ''
        : '<button type="button" id="customer-report-save" class="primary">Save downloadable report</button>' +
            button('Reporting settings', 'report-config') +
            button('Approve patch exclusion', 'report-exception'),
    ) +
    `<div id="customer-report-landing" aria-live="polite" hidden></div><section class="panel report-period-panel"><form id="customer-report-period" class="report-period report-query"><label>Start date<input type="date" name="startDate" required></label><label>End date<input type="date" name="endDate" required></label>${timezonePicker('UTC', 'report-period-timezone')}<button type="submit">View period</button></form><div class="report-presets" aria-label="Period presets">${customerReportPresets.map(([key, label]) => `<button type="button" data-report-period-preset="${key}">${label}</button>`).join('')}</div></section><div id="customer-report-status" class="report-results" role="status">Loading customer evidence…</div><div id="customer-report-results" class="report-result-stack" role="region" aria-label="Patch service results"></div>`
  );
}
function bindCustomerReports() {
  if (page !== 'customer-reports' || tenantId === 'local' || !state.tenant?.directoryId) return;
  bindLinkedCustomerReport();
  const periodForm = /** @type {BrowserForm} */ ($('#customer-report-period'));
  if (!periodForm) return;
  const setTimezone = bindTimezonePicker(periodForm),
    id = tenantId,
    dir = state.tenant.directoryId;
  const results = $('#customer-report-results'),
    status = $('#customer-report-status');
  const current = () =>
    periodForm.isConnected &&
    id === tenantId &&
    dir === state.tenant.directoryId &&
    page === 'customer-reports';
  const periodValue = () => ({
    startDate: String(periodForm.elements.startDate.value),
    endDate: String(periodForm.elements.endDate.value),
    timezone: String(periodForm.elements.timezone.value),
  });
  let generation = 0;
  const load = async (period) => {
    const request = ++generation;
    results.setAttribute('aria-busy', 'true');
    status.setAttribute('role', 'status');
    status.textContent = 'Loading customer evidence…';
    try {
      const data =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/customer-reports${string}`>>} */ (
          scoped('/customer-reports' + (period ? '?' + new URLSearchParams(period) : ''))
        );
      if (!current() || request !== generation) return;
      customerReportData = data;
      customerReportScope = id;
      customerReportDirectory = dir;
      describeLinkedCustomerReport($('#customer-report-landing'), data.reports, date);
      results.innerHTML = customerReportBody(
        data,
        `/api/tenants/${encodeURIComponent(id)}/customer-reports`,
        esc,
        date,
        true,
      );
      bindCustomerReportOutstanding(results, data.report.devices);
      const { startDate, endDate, timezone } = data.report.period;
      periodForm.elements.startDate.value = startDate;
      periodForm.elements.endDate.value = endDate;
      setTimezone(timezone);
      status.textContent = '';
      finishWorkspace();
    } catch (error) {
      if (!current() || request !== generation) return;
      status.setAttribute('role', 'alert');
      status.textContent =
        /** @type {Error} */ (error).message + ' Check the dates and use View period to try again.';
    } finally {
      if (current() && request === generation) results.setAttribute('aria-busy', 'false');
    }
  };
  load(
    customerReportScope === id && customerReportDirectory === dir
      ? customerReportData?.report.period
      : null,
  );
  periodForm.onsubmit = (event) => {
    event.preventDefault();
    load(periodValue());
  };
  document.querySelectorAll('[data-report-period-preset]').forEach((node) => {
    const control = /** @type {HTMLButtonElement} */ (node);
    control.onclick = () => {
      const period = customerReportPreset(
        control.dataset.reportPeriodPreset,
        periodForm.elements.timezone.value,
      );
      periodForm.elements.startDate.value = period.startDate;
      periodForm.elements.endDate.value = period.endDate;
      load(period);
    };
  });
  if ($('#customer-report-save'))
    $('#customer-report-save').onclick = () => {
      if (!periodForm.reportValidity()) return;
      return perform(async () => {
        const period = periodValue();
        await scoped('/customer-reports', 'POST', { ...period, expectedDirectoryId: dir });
        if (!current()) return;
        await load(period);
        toast('Downloadable report saved.', false, id);
      });
    };
}
function customerReportApplicationLabel(app) {
  return [app.name, reportPurposeLabel(app), app.requiredVersion].filter(Boolean).join(' · ');
}
function customerReportClassOptions(targets, selected) {
  return (
    '<option value="">Default class</option>' +
    targets
      .map(
        ({ name }) =>
          `<option value="${esc(name)}"${name === selected ? ' selected' : ''}>${esc(name)}</option>`,
      )
      .join('')
  );
}
function customerReportTargets(input) {
  return input
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const equals = line.lastIndexOf('=');
      if (equals < 1) throw Error('Use Class = days on each line.');
      return { name: line.slice(0, equals).trim(), days: Number(line.slice(equals + 1)) };
    });
}
/**
 * One that cannot send is offered only if the schedule uses it already.
 * @param {BrowserNotificationDestination} destination
 * @param {{enabled?: boolean, destinationIds?: string[]}} schedule
 */
function customerReportDestination({ id, name, type, enabled, configured }, schedule) {
  const chosen = schedule.destinationIds.includes(id),
    selectable = enabled && (configured || (schedule.enabled && chosen)),
    state = !enabled ? ' (Disabled)' : configured ? '' : ' (No mail server)';
  return `<label><input type="checkbox" name="destinations" value="${esc(id)}" ${chosen ? 'checked' : ''} ${selectable ? '' : 'disabled'}>${esc(name)} · ${esc(consoleLabel(type))}${state}</label>${enabled && !configured && currentUser.role === 'admin' ? '<p><a href="#notifications" data-report-mail-server>Set up mail server</a></p>' : ''}`;
}
/** A link out of the dialog. Someone who keeps the unsaved entries stays. @param {Event} event */
function leaveReportSettings(event) {
  dismissModal();
  if ($('#modal').open) event.preventDefault();
}
async function customerReportSettings() {
  const opening = modalCheckpoint(true);
  const tenant = tenantId,
    anchor = $('#customer-report-results'),
    dir = state.tenant.directoryId,
    d = await scoped('/customer-reports/manage'),
    p = d.policy,
    schedule = /** @type {typeof p.schedule & {cadence?: string}} */ (p.schedule),
    late = schedule.enabled && p.lastScheduleError;
  if (!opening()) return;
  if (!anchor?.isConnected || tenant !== tenantId || dir !== state.tenant?.directoryId) return;
  modal(
    `<h2>Reporting settings</h2><form id="customer-report-settings"><div class="field-grid"><label>Report brand<input name="brand" required maxlength="160" value="${esc(p.brand)}"></label><label>Accent color<input name="accent" type="color" value="${esc(p.accent)}"></label>${timezonePicker(p.timezone, 'report-settings-timezone')}<label>Evidence freshness (hours)<input name="freshHours" type="number" min="1" max="720" value="${p.freshHours}" required></label></div><label>Application classes and target days<textarea name="targets" rows="5" required>${esc(p.targets.map((t) => t.name + ' = ' + t.days).join('\n'))}</textarea><small>One class per line, such as Critical = 7. The first class is the default.</small></label><details><summary>Assign application classes</summary>${d.applications.length ? `<div class="report-class-grid">${d.applications.map((app) => `<label>${esc(customerReportApplicationLabel(app))}<select data-class-app="${esc(app.appId)}">${customerReportClassOptions(p.targets, p.classes.find((item) => item.appId === app.appId)?.className)}</select></label>`).join('')}</div>` : '<p>Collect an app report for a current deployment to assign a class.</p>'}</details><details${late ? ' open' : ''}><summary>Scheduled report delivery</summary>${late ? `<p class="error-text">The last scheduled report was not sent. ${esc(late)} FLYTIMP tries again every hour.</p>` : ''}<p>Weekly and monthly QBR schedules deliver the previous complete local week or month. A new cadence starts in the next cycle. Email attaches PDFs up to 2 MiB and links to larger saved reports.</p><label class="check-row"><input type="checkbox" name="enabled" ${p.schedule.enabled ? 'checked' : ''}>Enable scheduled delivery</label><div class="field-grid"><label>Schedule cadence<select name="cadence">${Object.entries(
      {
        daily: 'Daily · rolling period',
        weekly: 'Weekly · previous calendar week',
        monthly: 'Monthly · previous calendar month',
      },
    )
      .map(
        ([value, label]) =>
          `<option value="${value}" ${(schedule.cadence || 'daily') === value ? 'selected' : ''}>${label}</option>`,
      )
      .join(
        '',
      )}</select></label><label>Delivery time<input type="time" name="time" value="${esc(p.schedule.time)}" required></label><label>Rolling period (days)<input type="number" name="periodDays" min="1" max="366" required value="${esc(p.schedule.periodDays)}"><small>Used for daily delivery and the default preview.</small></label></div>${d.destinations.map((x) => customerReportDestination(x, p.schedule)).join('') || '<p>Configure notification destinations first.</p>'}</details></form><details><summary>Report logos</summary><div class="actions"><button type="button" id="customer-report-logo-edit">Edit customer logo</button>${currentUser.role === 'admin' ? '<button type="button" id="msp-report-logo-edit">Edit MSP logo</button>' : ''}</div><div id="report-logo-editor"></div></details><details><summary>Revoke approved exclusions</summary>${
      d.exceptions
        .filter((e) => !e.revokedAt)
        .map(
          (e) =>
            `<p>${esc(e.owner)} · ${esc(e.reason)} <button type="button" data-revoke-exception="${esc(e.id)}">Revoke</button></p>`,
        )
        .join('') || '<p>No active exclusions.</p>'
    }</details><div class="dialog-footer"><button type="button" id="report-settings-cancel">Cancel</button><button type="submit" class="primary" form="customer-report-settings">Save reporting settings</button></div>`,
    { wide: true },
  );
  $('#report-settings-cancel').onclick = closeModal;
  document.querySelectorAll('[data-report-mail-server]').forEach((link) => {
    /** @type {HTMLAnchorElement} */ (link).onclick = leaveReportSettings;
  });
  const form = /** @type {BrowserForm} */ ($('#customer-report-settings'));
  bindTimezonePicker(form);
  const classFields = [
    .../** @type {NodeListOf<HTMLSelectElement>} */ (form.querySelectorAll('[data-class-app]')),
  ];
  form.elements.targets.addEventListener('change', () => {
    try {
      const targets = customerReportTargets(form.elements.targets.value);
      if (
        !targets.length ||
        targets.some(
          (target) =>
            !target.name || !Number.isInteger(target.days) || target.days < 1 || target.days > 365,
        )
      )
        return;
      for (const field of classFields)
        field.innerHTML = customerReportClassOptions(targets, field.value);
    } catch {
      /* The form shows the invalid target format on save. */
    }
  });
  const logoEditor = $('#report-logo-editor');
  $('#customer-report-logo-edit').onclick = () =>
    perform(() => editCustomerReportLogo(false, logoEditor));
  $('#msp-report-logo-edit')?.addEventListener('click', () =>
    perform(() => editCustomerReportLogo(true, logoEditor)),
  );
  form.onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      if (tenant !== tenantId || dir !== state.tenant.directoryId)
        throw Error('Customer changed. Reopen Reporting settings.');
      const f = new FormData(form),
        targets = customerReportTargets(String(f.get('targets')));
      const availableIds = new Set(d.applications.map((app) => app.appId));
      const targetNames = new Set(targets.map((target) => target.name));
      const classes = [
        ...p.classes.filter(
          (item) => !availableIds.has(item.appId) && targetNames.has(item.className),
        ),
        ...classFields
          .filter((field) => targetNames.has(field.value))
          .map((field) => ({ appId: field.dataset.classApp, className: field.value })),
      ];
      const ownsDialog = modalCheckpoint();
      await scoped('/customer-reports/config', 'PUT', {
        expectedDirectoryId: p.directoryId,
        revision: p.revision,
        brand: f.get('brand'),
        accent: f.get('accent'),
        timezone: f.get('timezone'),
        freshHours: Number(f.get('freshHours')),
        targets,
        classes,
        schedule: {
          enabled: f.has('enabled'),
          cadence: f.get('cadence'),
          time: f.get('time'),
          periodDays: Number(f.get('periodDays')),
          destinationIds: f.getAll('destinations'),
        },
      });
      if (ownsDialog()) closeModal();
      render();
      toast('Reporting settings saved.', false, tenant);
    });
  };
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-revoke-exception]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(async () => {
          if (tenant !== tenantId) throw Error('Customer changed');
          const ownsDialog = modalCheckpoint();
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/customer-reports/exceptions/${string}`>>} */ (
            scoped('/customer-reports/exceptions/' + b.dataset.revokeException, 'DELETE', {
              expectedDirectoryId: p.directoryId,
            })
          );
          if (ownsDialog()) closeModal();
          render();
          toast('Exclusion revoked.', false, tenant);
        })),
  );
}
/** @param {File} file */
async function encodeCustomerReportLogo(file) {
  const invalid = () => Error('Use a valid PNG up to 256 KiB and 2048 × 2048 pixels');
  if (file.size > 256 * 1024) throw invalid();
  const bytes = new Uint8Array(await whileWaiting(file.arrayBuffer()));
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (
    bytes.length < 33 ||
    !signature.every((byte, index) => bytes[index] === byte) ||
    String.fromCharCode(...bytes.subarray(12, 16)) !== 'IHDR'
  )
    throw invalid();
  const header = new DataView(bytes.buffer);
  const width = header.getUint32(16),
    height = header.getUint32(20);
  if (header.getUint32(8) !== 13 || !width || !height || width > 2048 || height > 2048)
    throw invalid();
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** @param {boolean} global @param {HTMLElement} editor */
async function editCustomerReportLogo(global, editor) {
  const scope = tenantId,
    directory = state.tenant.directoryId || null,
    base = `/tenants/${encodeURIComponent(scope)}/customer-reports/branding`,
    path = global ? '/msp/report-branding' : base;
  editor.innerHTML = '<p role="status">Loading logo…</p>';
  const loading = editor.firstElementChild;
  let settings;
  try {
    settings =
      await /** @type {Promise<{revision: number, logoBase64?: string, source?: string, logoUrl?: string}>} */ (
        api(path)
      );
  } catch (caught) {
    if (loading.isConnected) {
      loading.setAttribute('role', 'alert');
      loading.textContent = /** @type {Error} */ (caught).message;
    }
    return;
  }
  if (
    !loading.isConnected ||
    !$('#modal').open ||
    scope !== tenantId ||
    directory !== (state.tenant?.directoryId || null)
  )
    return;
  const hasLogo = global ? !!settings.logoBase64 : settings.source === 'customer',
    inherited = !global && settings.source === 'msp',
    url = global
      ? /^[A-Za-z0-9+/]+={0,2}$/.test(settings.logoBase64 || '')
        ? 'data:image/png;base64,' + settings.logoBase64
        : ''
      : settings.logoUrl === '/api' + base + '/logo'
        ? settings.logoUrl
        : '';
  editor.innerHTML = `<h3>${global ? 'MSP report logo' : 'Customer report logo'}</h3><p>${global ? 'This logo appears on reports for customers without a logo override.' : 'A customer logo overrides the MSP logo. Clearing the override restores the MSP logo if configured.'}</p>${url ? `<img class="customer-report-logo" src="${esc(url)}" alt="Current ${inherited ? 'inherited ' : ''}report logo">` : '<p>No logo is configured.</p>'}<form id="report-logo-form"><label>Upload a PNG<input type="file" name="logo" accept=".png,image/png"><small>Up to 256 KiB and 2048 × 2048 pixels.</small></label><p id="report-logo-error" role="alert" class="error-text"></p><div class="dialog-footer">${hasLogo ? `<button type="submit" name="clear" value="yes">${global ? 'Clear MSP logo' : 'Clear customer override'}</button>` : ''}<button type="button" id="report-logo-cancel">Cancel</button><button type="submit">Save logo</button></div></form>`;
  $('#report-logo-cancel').onclick = () => editor.replaceChildren();
  const form = /** @type {BrowserForm} */ ($('#report-logo-form'));
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (scope !== tenantId || directory !== (state.tenant?.directoryId || null)) return;
    const submit = /** @type {HTMLButtonElement} */ (event.submitter),
      errorNode = $('#report-logo-error'),
      file = /** @type {HTMLInputElement} */ (form.elements.namedItem('logo')).files[0];
    const clear = submit.name === 'clear';
    errorNode.textContent = '';
    for (const button of form.querySelectorAll('button')) button.disabled = true;
    try {
      let logoBase64 = null;
      if (!clear) {
        if (!file) throw Error('Choose a PNG first.');
        logoBase64 = await encodeCustomerReportLogo(file);
      }
      if (!form.isConnected || scope !== tenantId) return;
      await api(path, 'PUT', {
        revision: settings.revision,
        logoBase64,
        ...(global ? {} : { expectedDirectoryId: directory }),
      });
      if (form.isConnected) {
        editor.innerHTML = `<p role="status">${clear ? 'Report logo cleared.' : 'Report logo saved.'}</p>`;
        render();
      }
    } catch (error) {
      if (form.isConnected) errorNode.textContent = /** @type {Error} */ (error).message;
    } finally {
      for (const button of form.querySelectorAll('button')) button.disabled = false;
    }
  };
}
async function customerReportException() {
  const pending = modalCheckpoint(true);
  const tenant = tenantId,
    dir = state.tenant.directoryId;
  const anchor = $('#customer-report-results');
  const { applications } = await scoped('/customer-reports/manage');
  if (!pending()) return;
  if (!anchor?.isConnected || tenant !== tenantId || dir !== state.tenant.directoryId) return;
  if (!applications.length) {
    modal(
      '<h2>Approve patch exclusion</h2><p>No current deployment has a saved report. Open App reports and use Collect from Intune for the application first.</p>',
    );
    return;
  }
  modal(
    `<h2>Approve patch exclusion</h2><p>The owner and reason appear in customer reports. Do not include credentials or technician-only details. Exclusions do not count as successful installations.</p><form id="customer-report-exception"><label>Application<select name="appId">${applications.map((app) => `<option value="${esc(app.appId)}">${esc(customerReportApplicationLabel(app))}</option>`).join('')}</select></label><label>Device ID (blank for entire application)<input name="deviceId" maxlength="200"></label><label>Accountable owner<input name="owner" required maxlength="160"></label><label>Customer-facing reason<textarea name="reason" required minlength="5" maxlength="1000"></textarea></label><label>Expiry (UTC)<input type="datetime-local" name="expiresAt" required></label><div class="dialog-footer"><button type="button" id="report-exception-cancel">Cancel</button><button type="submit" class="primary">Approve patch exclusion</button></div></form>`,
  );
  $('#report-exception-cancel').onclick = closeModal;
  $('#customer-report-exception').onsubmit = (e) => {
    e.preventDefault();
    perform(async () => {
      if (tenant !== tenantId) throw Error('Customer changed');
      const f = /** @type {import('../types/wire.js').JsonObject} */ (
        /** @type {unknown} */ (
          Object.fromEntries(new FormData(/** @type {BrowserForm} */ (e.target)))
        )
      );
      const ownsDialog = modalCheckpoint();
      await scoped('/customer-reports/exceptions', 'POST', {
        ...f,
        deviceId: f.deviceId || null,
        expiresAt: new Date(f.expiresAt + 'Z').toISOString(),
        expectedDirectoryId: dir,
      });
      if (ownsDialog()) closeModal();
      render();
      toast('Patch exclusion approved.', false, tenant);
    });
  };
}
