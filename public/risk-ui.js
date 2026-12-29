// Risk insight: what public feeds say about the versions this customer has.

/**
 * @typedef {BrowserRiskFinding & {
 *   id?: string;
 *   application?: string;
 *   product?: string;
 *   vendorVersion?: string | null;
 *   observedAt?: string | null;
 *   deviceCount?: number | null;
 *   unmapped?: boolean;
 *   mappingSource?: string | null;
 *   current?: boolean;
 *   superseded?: boolean;
 *   versionStatus?: string;
 *   assigned?: boolean | null;
 *   exploited?: { cve: string; name?: string; addedAt?: string; dueAt?: string; dueOverdue?: boolean; ransomware?: boolean }[];
 *   kevFederalDue?: { date: string; overdue: boolean } | null;
 *   kevContext?: { cve?: string; id?: string }[];
 *   kevVersionAssessed?: boolean;
 *   cves?: { id: string; score?: number | string | null; description?: string; severity?: string | null; affectedBefore?: string }[];
 *   cveCount?: number;
 *   maxCvss?: number | null;
 *   incompleteReasons?: string[];
 *   pendingRingApprovals?: number;
 *   support?: { cycle: string; eolAt?: string | null; ended?: boolean; latest?: string | null; lts?: boolean; endingWithin?: string | null } | null;
 *   behind?: boolean;
 * }} RiskFindingRow
 * @typedef {BrowserRiskProduct & {
 *   label?: string;
 *   applications?: number;
 *   deviceCount?: number | null;
 *   versions?: string[];
 *   sources?: string[];
 * }} RiskProductRow
 * @typedef {BrowserRiskData & {
 *   findings?: RiskFindingRow[];
 *   previousFindings?: RiskFindingRow[];
 *   previousCount?: number;
 *   products?: RiskProductRow[];
 *   summary?: {
 *     total: number;
 *     mapped: number;
 *     unmapped: number;
 *     withFindings: number;
 *     critical: number;
 *     warning: number;
 *     info: number;
 *     kev: number;
 *     eol: number;
 *     endingSoon: number;
 *     incomplete: number;
 *     previous: number;
 *   };
 * }} RiskViewData
 */

let riskData = /** @type {RiskViewData} */ (null),
  riskScope = '',
  riskDirectory = '',
  riskLoading = /** @type {{scope: string, directory: string} | null} */ (null),
  riskLoadError = false,
  riskRenderPending = false,
  riskRefreshTimer = /** @type {number} */ (null),
  riskQuery = '',
  riskFilter = 'all',
  riskSourceFilter = '',
  riskSort = 'priority',
  riskShowPrevious = false,
  riskFeedOpen = false;

const riskCurrentDirectory = () =>
  (typeof state !== 'undefined' && state?.tenant?.directoryId) || '';

const riskActionLabels = {
  'update-now': 'Prepare update',
  publish: 'Publish reviewed package',
  'accelerate-ring': 'Approve pending ring',
  onboard: 'Configure app',
  'emergency-msp-campaign': 'Emergency campaign',
};

const riskMappingButton = (key, label = 'Review mapping', className = '') =>
  currentUser.role === 'viewer'
    ? ''
    : `<button type="button"${className ? ` class="${className}"` : ''} data-risk-map="${esc(key)}">${esc(label)}</button>`;

function riskRowMenu(id, name, items) {
  if (!items) return '';
  return `<button type="button" class="row-menu-trigger" data-app-row-menu popovertarget="${esc(id)}" aria-label="More actions for ${esc(name)}">⋯</button><div id="${esc(id)}" class="row-menu" popover="auto">${items}</div>`;
}

function riskSeverityLabel(f) {
  if (f.severity === 'critical') return 'Act now';
  if (f.severity === 'warning') return 'Review';
  if (f.severity) return 'Noted';
  if (f.incomplete) return 'Assessment incomplete';
  return f.assessed ? 'Nothing reported' : 'Not assessed';
}

function riskSignalChips(f, groupedPriority = false) {
  const tone = f.severity || (f.incomplete ? 'info' : f.assessed ? 'good' : 'neutral');
  const chips = groupedPriority
    ? []
    : [`<span class="status-chip ${esc(tone)}">${riskSeverityLabel(f)}</span>`];
  if (f.severity && f.incomplete)
    chips.push('<span class="status-chip info">Assessment incomplete</span>');
  if (f.exploited?.length) chips.push('<span class="status-chip critical">Exploited (KEV)</span>');
  if (f.exploited?.some((e) => e.ransomware))
    chips.push('<span class="status-chip critical">Ransomware</span>');
  if (f.support?.ended) chips.push('<span class="status-chip critical">Out of support</span>');
  else if (f.support?.endingWithin)
    chips.push('<span class="status-chip warning">Support ending</span>');
  if (f.kevFederalDue)
    chips.push(
      `<span class="risk-federal-due${f.kevFederalDue.overdue ? ' risk-federal-overdue' : ''}">CISA federal due ${esc(f.kevFederalDue.date)}${f.kevFederalDue.overdue ? ' · Overdue' : ''}</span>`,
    );
  return chips.length ? `<div class="risk-signals">${chips.join('')}</div>` : '';
}

function riskIncompleteSentence(f) {
  const reasons = Array.isArray(f.incompleteReasons) ? f.incompleteReasons : [];
  if (!reasons.length) {
    if (!f.version && f.assessed)
      return 'No deployed version is reported yet, so version-specific checks cannot run';
    return 'Some feeds are unavailable or awaiting a complete refresh; available findings may be from an earlier read';
  }
  const sentences = [];
  if (reasons.includes('missing-version'))
    sentences.push('No deployed version is reported yet, so version-specific checks cannot run');
  const feeds = [];
  if (reasons.includes('kev-stale')) feeds.push('CISA KEV');
  if (reasons.includes('nvd-incomplete') || reasons.includes('nvd-stale')) feeds.push('NVD');
  if (reasons.includes('eol-stale')) feeds.push('endoflife.date');
  if (feeds.length)
    sentences.push(
      `${feeds.join(', ')} ${feeds.length === 1 ? 'feed is' : 'feeds are'} stale, unavailable or awaiting a complete refresh; available findings may be from an earlier read`,
    );
  return sentences.join('. ');
}

function riskFindingDetail(f) {
  const parts = [];
  const exploited = f.exploited || [];
  const cves = f.cves || [];
  const cveTotal = Number.isSafeInteger(f.cveCount) ? f.cveCount : cves.length;
  const highestScore = f.maxCvss ?? cves[0]?.score;
  if (exploited.length)
    parts.push(
      `${consoleCount(exploited.length, 'exploited vulnerability', 'exploited vulnerabilities')} matched to this version by CISA and NVD${exploited.some((e) => e.ransomware) ? ', used in ransomware campaigns' : ''}`,
    );
  if (f.kevContext?.length && !f.kevVersionAssessed)
    parts.push(
      `${consoleCount(f.kevContext.length, 'CISA entry', 'CISA entries')} ${f.kevContext.length === 1 ? 'describes' : 'describe'} this product; this version is not assessed for exploitation without a complete NVD feed and a CPE identity`,
    );
  if (cveTotal > 0)
    parts.push(
      `${consoleCount(cveTotal, 'CVE')} ${cveTotal === 1 ? 'matches' : 'match'} this version${highestScore ? ` · highest CVSS ${esc(Number(highestScore))}` : ''}`,
    );
  if (f.support?.ended)
    parts.push(
      `Version line ${esc(f.support.cycle)} is out of support${f.support.eolAt ? ` since ${esc(f.support.eolAt)}` : ''}`,
    );
  else if (f.support?.endingWithin)
    parts.push(
      `Version line ${esc(f.support.cycle)} loses support on ${esc(f.support.endingWithin)}`,
    );
  if (f.incomplete) parts.push(riskIncompleteSentence(f));
  if (!parts.length)
    parts.push(f.assessed ? 'Nothing reported for this version' : esc(f.reason || 'Not assessed'));
  return parts.map((part) => part.replace(/\.+$/, '')).join('. ') + '.';
}

function riskMappingProvenance(source) {
  if (source === 'customer') return 'Customer override';
  if (source === 'global') return 'Installation-wide mapping';
  if (source === 'catalogue') return 'Catalogue';
  if (source === 'profile') return 'Inherited from profile';
  return '';
}

function riskCommonValue(values) {
  if (values.length < 2) return '';
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts].find(([value, count]) => value && count > values.length / 2)?.[0] || '';
}

function riskFindingActions(finding, { menuPrefix = 'risk-menu-', quiet = true } = {}) {
  if (currentUser.role === 'viewer') return '';
  const menuId = menuPrefix + (finding.id || finding.key);
  const menuName = (finding.application || '') + ' ' + (finding.version || '');
  const openApp = finding.recipeId
    ? `<a href="#application/${encodeURIComponent(finding.recipeId)}"${quiet ? '' : ' data-risk-close-link'}>Open application</a>`
    : '';
  if (finding.superseded) {
    const mapping = riskData?.products?.some((product) => product.key === finding.key)
      ? riskMappingButton(finding.key)
      : '';
    return riskRowMenu(menuId, menuName, openApp + mapping);
  }
  const actions = /** @type {(keyof typeof riskActionLabels)[]} */ ([]);
  const connected = typeof state !== 'undefined' && !!state?.tenant?.directoryId;
  const builds = (typeof state !== 'undefined' && state?.build) || [];
  if (finding.severity && finding.id) {
    if (finding.recipeId && finding.behind) {
      actions.push('update-now');
      if (connected && builds.some((build) => riskBuildMatches(build, finding)))
        actions.push('publish');
    }
    if (finding.recipeId && connected && finding.pendingRingApprovals > 0)
      actions.push('accelerate-ring');
    if (!finding.recipeId) actions.push('onboard');
    if (typeof isMsp === 'function' && isMsp()) actions.push('emergency-msp-campaign');
  }
  if (!actions.length && !openApp)
    return riskMappingButton(finding.key, 'Review mapping', 'quiet-action');
  const actionButton = (action, className = '') =>
    `<button type="button"${className ? ` class="${className}"` : ''} data-risk-finding="${esc(finding.id)}" data-risk-action="${action}">${riskActionLabels[action]}</button>`;
  const first = actions.find((action) => action !== 'emergency-msp-campaign');
  const others = actions.filter((action) => action !== first);
  const primary = first ? actionButton(first, quiet ? 'quiet-action' : 'primary') : '';
  const secondary =
    others.map((action) => actionButton(action)).join('') +
    openApp +
    riskMappingButton(finding.key);
  return `<div class="actions risk-row-actions">${primary}${riskRowMenu(menuId, menuName, secondary)}</div>`;
}

function riskBuildMatches(build, finding) {
  return (
    build.recipeId === finding.recipeId &&
    build.release?.version === finding.vendorVersion &&
    !build.artifactsDeletedAt
  );
}

function riskSortComparator(sort) {
  const priority = { critical: 0, warning: 1, info: 2 };
  const scoreOf = (row) => Number(row.maxCvss ?? row.cves?.[0]?.score ?? -1);
  return (a, b) => {
    const prevOrder = Number(!!a.superseded) - Number(!!b.superseded);
    if (prevOrder) return prevOrder;
    if (sort === 'devices')
      return (
        (b.deviceCount ?? -1) - (a.deviceCount ?? -1) ||
        (priority[a.severity] ?? 3) - (priority[b.severity] ?? 3) ||
        String(a.application || '').localeCompare(String(b.application || ''))
      );
    if (sort === 'cvss')
      return (
        scoreOf(b) - scoreOf(a) ||
        (priority[a.severity] ?? 3) - (priority[b.severity] ?? 3) ||
        (b.deviceCount ?? -1) - (a.deviceCount ?? -1) ||
        String(a.application || '').localeCompare(String(b.application || ''))
      );
    if (sort === 'name')
      return (
        String(a.application || '').localeCompare(String(b.application || '')) ||
        (priority[a.severity] ?? 3) - (priority[b.severity] ?? 3)
      );
    return (
      (priority[a.severity] ?? 3) - (priority[b.severity] ?? 3) ||
      (b.deviceCount ?? -1) - (a.deviceCount ?? -1) ||
      String(a.application || '').localeCompare(String(b.application || ''))
    );
  };
}

function riskFilterOptions() {
  return {
    query: riskQuery.trim().toLowerCase(),
    filter: riskFilter,
    source: riskSourceFilter,
    sort: riskSort,
    previous: riskShowPrevious,
  };
}

function riskVisibleFindings(
  data,
  { query = '', filter = 'all', source = '', sort = 'priority', previous = false } = {},
) {
  if (filter === 'unmapped') return [];
  const matchesPriority = (row) => {
    if (filter === 'findings') return !!row.severity;
    if (filter === 'kev') return !!row.exploited?.length;
    if (filter === 'eol') return !!row.support?.ended;
    if (filter === 'incomplete') return !!row.incomplete;
    return filter === 'all' || row.severity === filter;
  };
  const current = (data.findings || []).filter((row) => !row.superseded);
  const rows = previous ? [...current, ...(data.previousFindings || [])] : current;
  return rows
    .filter(
      (row) =>
        !row.unmapped &&
        matchesPriority(row) &&
        (!source || row.sources?.includes(source)) &&
        (!query ||
          [
            row.application,
            row.publisher,
            row.product,
            row.version,
            ...(row.sources || []),
            ...(row.cves || []).map((cve) => cve.id),
            ...(row.exploited || []).map((entry) => entry.cve),
          ]
            .join(' ')
            .toLowerCase()
            .includes(query)),
    )
    .sort(riskSortComparator(sort));
}

function riskCsv(rows) {
  const csvCell = (value) => {
    const text = String(value ?? '');
    const safeText = /^[\t\r\n]|^\s*[=+@-]/.test(text) ? "'" + text : text;
    return '"' + safeText.replaceAll('"', '""') + '"';
  };
  const header = [
    'Application',
    'Publisher',
    'Version',
    'Scope',
    'Priority',
    'Devices',
    'Sources',
    'Installed software collected',
    'Mapping',
    'Applicable CVEs',
    'Highest CVSS',
    'CISA KEV matches',
    'Ransomware use reported',
    'Earliest CISA federal due date',
    'CISA federal due date overdue',
    'Support ends',
    'Assessment incomplete',
  ];
  return (
    [
      header,
      ...rows.map((row) => [
        row.application,
        row.publisher,
        row.version,
        row.superseded ? 'Previous' : 'Current',
        riskSeverityLabel(row),
        row.deviceCount,
        (row.sources || []).join(' | '),
        row.softwareObservedAt,
        riskMappingProvenance(row.mappingSource),
        row.cveCount ?? row.cves?.length ?? 0,
        row.maxCvss,
        row.exploited?.length ?? 0,
        row.exploited?.some((entry) => entry.ransomware) ? 'Yes' : '',
        row.kevFederalDue?.date,
        row.kevFederalDue ? (row.kevFederalDue.overdue ? 'Yes' : 'No') : '',
        row.support?.eolAt,
        row.incomplete ? 'Yes' : 'No',
      ]),
    ]
      .map((row) => row.map(csvCell).join(','))
      .join('\r\n') + '\r\n'
  );
}

function riskDownloadCsv(rows) {
  if (!rows.length) return;
  const file = new Blob(['\uFEFF', riskCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'risk-findings.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function riskFindingsEmpty(data) {
  if (riskFilter !== 'all' || riskQuery.trim() || riskSourceFilter)
    return empty(
      'No matching findings',
      'Change the search or clear the filters to see more versions.',
    );
  if ((data?.products || []).some((p) => !p.mapped))
    return empty('No mapped applications yet', 'Review a mapping below to assess a product.');
  if (data?.enabled && !data.lastRun)
    return empty(
      'Waiting for the first feed refresh',
      'Use Refresh feeds or wait for the next scheduled refresh.',
    );
  return empty(
    'No deployed applications observed',
    'Sync Intune from Customers or collect an Installed software inventory to see observed versions here.',
  );
}

function riskFindingSummary(f) {
  const cveTotal = f.cveCount ?? f.cves?.length ?? 0;
  const score = f.maxCvss ?? f.cves?.[0]?.score;
  const lines = [];
  if (cveTotal)
    lines.push(
      consoleCount(cveTotal, 'CVE') +
        (cveTotal === 1 ? ' matches' : ' match') +
        ' this version' +
        (score != null && Number.isFinite(Number(score))
          ? ' · CVSS ' + esc(Number(score))
          : ' · CVSS unavailable'),
    );
  if (f.kevContext?.length && !f.kevVersionAssessed)
    lines.push(
      consoleCount(f.kevContext.length, 'CISA entry', 'CISA entries') +
        (f.kevContext.length === 1 ? ' describes' : ' describe') +
        ' this product · Version match unconfirmed',
    );
  if (f.incomplete && !f.version) lines.push('No deployed version is reported yet');
  return lines.join(' · ');
}

function riskEvidenceButton(f, label, className = '') {
  return f.id
    ? '<button type="button" class="' +
        className +
        '" data-risk-evidence="' +
        esc(f.id) +
        '" aria-label="' +
        esc(
          'View evidence for ' +
            (f.application || 'application') +
            (f.version ? ' ' + f.version : ''),
        ) +
        '">' +
        esc(label) +
        '</button>'
    : esc(label);
}

function riskFindingsMarkup(findings, { data = null, sort = 'priority' } = {}) {
  const rows = (findings || []).filter((f) => !f.unmapped).sort(riskSortComparator(sort));
  if (!rows.length) return riskFindingsEmpty(data);
  const defaultSource = riskCommonValue(rows.map((f) => riskMappingProvenance(f.mappingSource)));
  const current = rows.filter((f) => !f.superseded);
  const previous = rows.filter((f) => f.superseded);
  const critical = sort === 'priority' ? current.filter((f) => f.severity === 'critical') : [];
  const remaining = critical.length ? current.slice(critical.length) : current;
  const criticalSource =
    defaultSource || riskCommonValue(critical.map((f) => riskMappingProvenance(f.mappingSource)));
  const renderRow = (f, { groupedPriority = false, usualSource = defaultSource } = {}) => {
    const summary = riskFindingSummary(f);
    const provenance = riskMappingProvenance(f.mappingSource);
    const showProvenance = usualSource
      ? provenance !== usualSource
      : provenance && f.mappingSource !== 'catalogue';
    const assignment =
      f.assigned === false && !f.superseded && !f.sources?.includes('Installed software')
        ? '<small>Not assigned in Intune</small>'
        : '';
    return (
      '<tr class="' +
      (f.superseded ? 'risk-row-previous' : '') +
      '"><th scope="row">' +
      riskEvidenceButton(f, f.application || 'Unnamed application', 'risk-evidence-link') +
      '<small>' +
      esc(f.publisher || 'Publisher not reported') +
      '</small>' +
      (showProvenance
        ? '<small>' + esc(provenance || 'Mapping source not reported') + '</small>'
        : '') +
      '</th><td><strong>' +
      esc(f.version || 'Version not reported') +
      '</strong>' +
      '<small>' +
      esc((f.sources || []).map(consoleLabel).join(' · ')) +
      '</small>' +
      assignment +
      (f.softwareInventoryStale
        ? '<small class="risk-data-age">Older software inventory</small>'
        : '') +
      '</td><td>' +
      (f.deviceCount == null ? 'Unknown' : esc(consoleNumber(f.deviceCount))) +
      '</td><td>' +
      riskSignalChips(f, groupedPriority) +
      (summary ? '<small>' + summary + '</small>' : '') +
      '</td>' +
      (currentUser.role === 'viewer' ? '' : '<td>' + riskFindingActions(f) + '</td>') +
      '</tr>'
    );
  };
  const colspan = currentUser.role === 'viewer' ? 4 : 5;
  return (
    '<div class="table-wrap risk-table" tabindex="0" role="region" aria-label="Findings table"><table data-managed-sort>' +
    '<caption class="visually-hidden">Application risk priorities</caption><thead><tr>' +
    '<th scope="col">Application</th><th scope="col">Version and source</th><th scope="col">Devices</th><th scope="col">Priority and evidence</th>' +
    (currentUser.role === 'viewer' ? '' : '<th scope="col">Actions</th>') +
    '</tr></thead>' +
    (critical.length
      ? `<tbody><tr class="risk-critical-heading"><th scope="rowgroup" colspan="${colspan}">Act now · ${consoleCount(critical.length, 'version')}${criticalSource && !defaultSource ? `<small>Mapping unless shown: ${esc(criticalSource)}</small>` : ''}</th></tr>${critical.map((f) => renderRow(f, { groupedPriority: true, usualSource: criticalSource })).join('')}</tbody>`
      : '') +
    (remaining.length ? '<tbody>' + remaining.map((f) => renderRow(f)).join('') + '</tbody>' : '') +
    (previous.length
      ? '<tbody><tr class="risk-previous-heading"><th scope="rowgroup" colspan="' +
        colspan +
        '">Previous versions <small>Superseded copies still in Intune</small></th></tr>' +
        previous.map((f) => renderRow(f)).join('') +
        '</tbody>'
      : '') +
    '</table></div>'
  );
}

function riskOverviewCounts(data) {
  if (data.summary) return data.summary;
  const current = (data.findings || []).filter((f) => !f.superseded);
  return {
    total: current.length,
    mapped: current.filter((f) => !f.unmapped).length,
    unmapped: (data.products || []).filter((p) => !p.mapped).length,
    withFindings: current.filter((f) => f.severity).length,
    critical: current.filter((f) => f.severity === 'critical').length,
    warning: current.filter((f) => f.severity === 'warning').length,
    info: current.filter((f) => f.severity === 'info').length,
    kev: current.filter((f) => (f.exploited || []).length > 0).length,
    eol: current.filter((f) => !!f.support?.ended).length,
    endingSoon: current.filter((f) => !!f.support?.endingWithin).length,
    incomplete: current.filter((f) => !f.unmapped && f.incomplete).length,
    previous: (data.previousFindings || []).length,
  };
}

function riskFeedStatus(data) {
  const feeds = data.feeds || [];
  const errors = feeds.filter((feed) => feed.error);
  const lastErrors = data.lastRun?.errors || [];
  const errorCount = errors.length || lastErrors.length;
  const rateLimited = [...errors.map((feed) => feed.error), ...lastErrors].some((message) =>
    /\b(?:HTTP 429|Too Many Requests|rate limit)/i.test(message),
  );
  const status = data.refreshing
    ? 'Refreshing feeds…'
    : errorCount
      ? 'Feed refresh incomplete'
      : data.lastRun?.at
        ? `Last refresh ${date(data.lastRun.at)}`
        : 'First refresh pending';
  const notice = errorCount
    ? `<div class="risk-feed-notice" role="status"><strong>${rateLimited ? 'Rate limited by a risk feed' : 'Some risk feeds could not refresh'}</strong><p>${
        rateLimited
          ? 'Wait for the next scheduled refresh. If rate limits recur for NVD, an administrator can add an API key in Feed settings.'
          : 'Check Feed details, then use Refresh feeds when the source is available or wait for the next scheduled refresh.'
      } Assessments may use earlier results.</p></div>`
    : '';
  return `<details class="risk-feeds" id="risk-feed-details"${riskFeedOpen ? ' open' : ''}><summary><span>Feed details</span><small>${esc(status)}</small></summary><div class="risk-feed-content">
    <p>Scheduled every ${consoleCount(data.intervalHours, 'hour')}. CISA lists known exploitation, NVD supplies affected version ranges, and endoflife.date tracks support. Requests use product names and CPE identifiers.</p>
    ${feeds.length ? `<div class="table-wrap"><table><caption class="visually-hidden">Individual risk feeds</caption><thead><tr><th scope="col">Feed</th><th scope="col">Last successful read</th><th scope="col">Status</th></tr></thead><tbody>${feeds.map((feed) => `<tr><th scope="row">${esc(feed.label)}</th><td>${feed.fetchedAt ? esc(date(feed.fetchedAt)) : 'Never'}</td><td>${feed.error ? `<strong>Refresh failed</strong><small>${esc(feed.error)}</small>` : feed.fetchedAt ? 'Read successfully' : 'Waiting for first read'}</td></tr>`).join('')}</tbody></table></div>` : ''}
    <div class="actions">${currentUser.role === 'admin' ? button('Refresh feeds', 'risk-refresh') + button('Feed settings', 'risk-settings') : ''}${isMsp() ? '<button type="button" id="risk-global-mappings">Installation-wide mappings</button>' : ''}</div>
    </div></details>${notice}`;
}

function riskTriage(counts) {
  const filters = [
    ['critical', 'Show critical', counts.critical],
    ['kev', 'Exploited (KEV)', counts.kev],
    ['eol', 'Out of support', counts.eol],
    ['incomplete', 'Assessment incomplete', counts.incomplete],
    ['unmapped', 'Needs a mapping', counts.unmapped],
  ];
  const message = counts.critical
    ? `${consoleCount(counts.critical, 'current version')} ${counts.critical === 1 ? 'needs' : 'need'} action`
    : 'No Act now findings';
  return `<section class="risk-triage${counts.critical ? ' risk-triage-urgent' : ''}" aria-labelledby="risk-triage-heading">
    <div class="risk-triage-lead"><div><h2 id="risk-triage-heading">${message}</h2><p>${counts.critical ? 'Start with critical findings, then review the remaining signals.' : 'Review other findings and gaps in coverage below.'}</p></div></div>
    <div class="risk-filter-counts report-counts" role="group" aria-label="Current-version signals">${filters.map(([key, label, value]) => `<button type="button" class="report-count-control" data-risk-card="${key}" aria-pressed="${riskFilter === key}"><span>${label}</span><strong>${consoleNumber(value)}</strong></button>`).join('')}</div>
  </section>`;
}

function riskToolbar(previousCount) {
  const options = (values, selected) =>
    values
      .map(
        ([value, label]) =>
          `<option value="${value}"${selected === value ? ' selected' : ''}>${label}</option>`,
      )
      .join('');
  return `<div class="risk-toolbar">
    <label class="risk-search">Search applications<input type="search" id="risk-search" value="${esc(riskQuery)}" placeholder="Name, publisher, version or CVE"></label>
    <label>Show<select id="risk-filter">${options(
      [
        ['all', 'All assessments'],
        ['critical', 'Critical'],
        ['warning', 'Review'],
        ['info', 'Noted'],
        ['findings', 'All with findings'],
        ['kev', 'Exploited (KEV)'],
        ['eol', 'Out of support'],
        ['incomplete', 'Assessment incomplete'],
        ['unmapped', 'Needs a mapping'],
      ],
      riskFilter,
    )}</select></label>
    <label>Source<select id="risk-source">${options(
      [
        ['', 'All sources'],
        ['Installed software', 'Installed software'],
        ['Intune apps', 'Intune apps'],
        ['Packaged here', 'Packaged here'],
        ['Package recipe', 'Package recipe'],
      ],
      riskSourceFilter,
    )}</select></label>
    <label>Sort by<select id="risk-sort">${options(
      [
        ['priority', 'Priority'],
        ['devices', 'Devices affected'],
        ['cvss', 'Highest CVSS'],
        ['name', 'Application A–Z'],
      ],
      riskSort,
    )}</select></label>
    <label class="check-row risk-previous-toggle"><input type="checkbox" id="risk-show-previous"${riskShowPrevious ? ' checked' : ''}>Show previous versions${previousCount ? ` (${consoleNumber(previousCount)})` : ''}</label>
    </div>`;
}

function riskMappingsMarkup(data, options) {
  const { filter } = options;
  if (!['all', 'unmapped'].includes(filter)) return '';
  const unmapped = (data.products || [])
    .filter((p) => !p.mapped)
    .sort(
      (a, b) =>
        (b.deviceCount ?? -1) - (a.deviceCount ?? -1) ||
        String(a.name || '').localeCompare(String(b.name || '')),
    );
  const rows = unmapped.filter((p) => riskMappingMatches(p, options));
  if (!unmapped.length && filter === 'all') return '';
  const sourceLabel = (product) => (product.sources || []).map(consoleLabel).join(' · ');
  const defaultSource = riskCommonValue(rows.map(sourceLabel));
  return `<section class="risk-mappings" aria-labelledby="risk-mappings-title"><h3 id="risk-mappings-title">Needs a mapping <span>${rows.length === unmapped.length ? consoleNumber(rows.length) : `${consoleNumber(rows.length)} of ${consoleNumber(unmapped.length)}`}</span></h3>
    ${
      rows.length
        ? `<p>Review the feed identity for each product. Device counts show the highest observed count for one version.${defaultSource ? ` <span>Source unless shown: <strong>${esc(defaultSource)}</strong>.</span>` : ''}</p>
    <div class="table-wrap risk-table risk-mappings-table" tabindex="0" role="region" aria-label="Unmapped products table"><table data-managed-sort><caption class="visually-hidden">Products that need a risk mapping</caption>
    <thead><tr><th scope="col">Application</th><th scope="col">Versions and source</th><th scope="col">Devices</th><th scope="col">Mapping</th></tr></thead><tbody>${rows.map((p) => `<tr><th scope="row">${esc(p.name)}<small>${esc(p.publisher || 'Publisher not reported')}</small></th><td>${p.versions?.length ? esc(p.versions.slice(0, 3).join(', ')) + (p.versions.length > 3 ? ` +${p.versions.length - 3} more` : '') : 'Version not reported'}${sourceLabel(p) !== defaultSource ? `<small>${esc(sourceLabel(p) || 'Source not reported')}</small>` : ''}</td><td>${p.deviceCount == null ? 'Unknown' : esc(consoleNumber(p.deviceCount))}</td><td>${riskMappingButton(p.key, 'Review mapping', 'quiet-action') || 'Operator access required'}</td></tr>`).join('')}</tbody></table></div>`
        : empty(
            unmapped.length ? 'No matching products' : 'No products need a mapping',
            unmapped.length
              ? 'Clear the filters to see all unmapped products.'
              : 'Check All assessments for the mapped versions.',
          )
    }
  </section>`;
}

function riskMappingMatches(product, { query, source }) {
  return (
    (!source || product.sources?.includes(source)) &&
    (!query ||
      [product.name, product.publisher, ...(product.versions || []), ...(product.sources || [])]
        .join(' ')
        .toLowerCase()
        .includes(query))
  );
}

function riskResultsMarkup(data, options, rows) {
  return (
    (options.filter === 'unmapped' ? '' : riskFindingsMarkup(rows, { data, sort: options.sort })) +
    riskMappingsMarkup(data, options)
  );
}

function riskResultsSummary(data, options, rows) {
  if (options.filter === 'unmapped') {
    const count = (data.products || []).filter(
      (p) => !p.mapped && riskMappingMatches(p, options),
    ).length;
    return consoleCount(count, 'product needs a mapping', 'products need a mapping');
  }
  const previous = rows.filter((row) => row.superseded).length;
  const defaultSource = riskCommonValue(
    rows.map((row) => riskMappingProvenance(row.mappingSource)),
  );
  return `${consoleCount(rows.length - previous, 'current version')}${options.previous ? ` · ${consoleCount(previous, 'previous version')}` : ''}${defaultSource ? ` · Mapping unless shown: ${defaultSource}` : ''}`;
}

function riskView() {
  riskRenderPending = false;
  const dir = riskCurrentDirectory();
  if (riskScope !== tenantId || riskDirectory !== dir) {
    riskScope = tenantId;
    riskDirectory = dir;
    riskData = null;
    riskLoadError = false;
    riskQuery = '';
    riskFilter = 'all';
    riskSourceFilter = '';
    riskSort = 'priority';
    riskShowPrevious = false;
    riskFeedOpen = false;
  }
  const data = riskData;
  const head = title(
    '',
    'Risk insight',
    'Vulnerability and support findings for observed application versions.',
  );
  const customerLink = '<a class="button" href="#customers">Open Customers</a>';
  if (tenantId === 'local')
    return (
      head +
      `<section class="panel risk-state">${empty('Select a connected customer', 'Select a customer workspace to assess Intune deployments and installed software.')}${customerLink}</section>`
    );
  if (!data) {
    const body = riskLoadError
      ? `${empty('Risk information could not be loaded', 'Retry to read findings for this customer. If it still fails, reload the console.')}<button type="button" id="risk-retry">Retry</button>`
      : '<p role="status">Reading risk information…</p>';
    return head + `<section class="panel risk-state">${body}</section>`;
  }
  const disconnected = dir
    ? ''
    : `<aside class="risk-feed-notice"><strong>Intune is disconnected</strong><p>Open Customers to connect Intune and collect deployment and device evidence.</p>${customerLink}</aside>`;
  if (!data.enabled) {
    const admin = currentUser.role === 'admin';
    return (
      head +
      disconnected +
      `<section class="panel risk-state"><h2>Risk feeds are off</h2><p>${admin ? 'Enable the feeds to check reported versions for vulnerabilities and support dates.' : 'Ask a platform administrator to enable risk feeds.'}</p>
      <div class="actions">${admin ? button('Feed settings', 'risk-settings', '', 'primary') : ''}${isMsp() ? '<button type="button" id="risk-global-mappings">Installation-wide mappings</button>' : ''}</div></section>`
    );
  }

  const counts = riskOverviewCounts(data);
  const options = riskFilterOptions();
  const rows = riskVisibleFindings(data, options);
  return (
    head +
    disconnected +
    riskTriage(counts) +
    riskFeedStatus(data) +
    `<section class="panel risk-workspace" aria-labelledby="risk-findings-heading">
    <div class="risk-workspace-head"><h2 id="risk-findings-heading">Findings</h2><button type="button" id="risk-export"${rows.length ? '' : ' disabled'}>Export CSV</button></div>
    ${riskToolbar(data.previousCount ?? data.previousFindings?.length ?? 0)}
    <div class="risk-result-bar"><p id="risk-results-status" role="status">${riskResultsSummary(data, options, rows)}</p><button type="button" class="quiet-action" id="risk-clear"${riskHasFilters(options) ? '' : ' hidden'}>Clear filters</button></div>
    <div id="risk-results">${riskResultsMarkup(data, options, rows)}</div>
    </section>`
  );
}

function riskHasFilters({ query, filter, source, sort, previous }) {
  return !!(query || filter !== 'all' || source || sort !== 'priority' || previous);
}

/** Whether late risk data may redraw the page without disturbing an open menu or focused control. */
function riskViewUndisturbed() {
  const main = $('#main'),
    focused = document.activeElement;
  return (
    !$('#modal')?.open &&
    !document.querySelector('.app-options[open],.row-menu:popover-open') &&
    (focused === main || !main?.contains(focused))
  );
}
/** Shows risk data that arrived while a dialog was open or the operator was busy in the page. */
function flushRiskRender() {
  if (!riskRenderPending || !(page === 'risk' || page.startsWith('application/'))) return;
  if ($('#modal')?.open) return;
  riskRenderPending = false;
  render();
}
// Test harnesses load this file without a browser document.
if (typeof document !== 'undefined')
  document.addEventListener?.('DOMContentLoaded', () => {
    $('#modal')?.addEventListener('close', flushRiskRender);
    // Held data also appears once the operator leaves a control or closes a menu or disclosure.
    const flushWhenUndisturbed = () =>
      setTimeout(() => {
        if (!document.hidden && riskViewUndisturbed()) flushRiskRender();
      }, 0);
    document.addEventListener('visibilitychange', flushWhenUndisturbed);
    document.addEventListener('focusout', flushWhenUndisturbed);
    document.addEventListener('toggle', flushWhenUndisturbed, true);
  });

async function loadRisk() {
  const scope = tenantId,
    directory = riskCurrentDirectory();
  if (
    (riskLoading?.scope === scope && riskLoading.directory === directory) ||
    !(page === 'risk' || page.startsWith('application/')) ||
    scope === 'local'
  )
    return;
  const loading = { scope, directory };
  riskLoading = loading;
  const current = () =>
    riskLoading === loading && scope === tenantId && directory === riskCurrentDirectory();
  try {
    const data = await api(`/tenants/${encodeURIComponent(scope)}/risk`);
    if (!current()) return;
    // On Risk insight a first load only replaces the loading placeholder, so it draws unless a
    // dialog is open. Refreshes, and late data on an application page, wait for the operator.
    const hadData = !!riskData && riskScope === scope && riskDirectory === directory;
    riskScope = scope;
    riskDirectory = directory;
    riskData = /** @type {RiskViewData} */ (data);
    riskLoadError = false;
    if (page === 'risk' || page.startsWith('application/')) {
      const placeholder = page === 'risk' && !hadData;
      if (placeholder ? !$('#modal')?.open : riskViewUndisturbed()) {
        render();
        return true;
      }
      riskRenderPending = true;
    }
  } catch {
    if (current() && page === 'risk' && $('#main')) {
      riskLoadError = true;
      if (!riskData) render();
      else toast('Risk information could not be refreshed. Use Refresh feeds to retry.');
    }
  } finally {
    if (riskLoading === loading) {
      riskLoading = null;
      clearTimeout(riskRefreshTimer);
      if (
        scope === tenantId &&
        directory === riskCurrentDirectory() &&
        riskData?.refreshing &&
        !riskLoadError &&
        page === 'risk'
      )
        riskRefreshTimer = setTimeout(() => loadRisk(), 5000);
    }
  }
}

function bindRiskRows(root) {
  if (!root) return;
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    root.querySelectorAll('[data-risk-evidence]')
  ).forEach((control) => (control.onclick = () => riskOpenEvidence(control.dataset.riskEvidence)));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    root.querySelectorAll('[data-risk-action]')
  ).forEach(
    (control) =>
      (control.onclick = () =>
        perform(() =>
          riskRemediationForm(control.dataset.riskFinding, control.dataset.riskAction),
        )),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (root.querySelectorAll('[data-risk-map]')).forEach(
    (control) => (control.onclick = () => perform(() => riskMappingForm(control.dataset.riskMap))),
  );
  /** @type {NodeListOf<HTMLAnchorElement>} */ (
    root.querySelectorAll('[data-risk-close-link]')
  ).forEach((link) => (link.onclick = () => closeModal()));
  bindAppRowMenus(root);
}

function bindRisk() {
  if (page.startsWith('application/')) {
    if (riskData && riskDirectory !== riskCurrentDirectory()) loadRisk();
    bindRiskRows($('#risk-app-panel'));
    return;
  }
  if (page !== 'risk') return;
  if (
    (!riskData && !riskLoadError) ||
    riskScope !== tenantId ||
    riskDirectory !== riskCurrentDirectory()
  )
    loadRisk();
  $('#risk-retry')?.addEventListener('click', () => {
    riskLoadError = false;
    render();
  });
  $('#risk-global-mappings')?.addEventListener('click', () => perform(riskGlobalMappingsForm));
  const details = /** @type {HTMLDetailsElement} */ ($('#risk-feed-details'));
  details?.addEventListener('toggle', () => (riskFeedOpen = details.open));
  const search = /** @type {HTMLInputElement} */ ($('#risk-search'));
  if (!search) return;
  const filter = /** @type {HTMLSelectElement} */ ($('#risk-filter'));
  const source = /** @type {HTMLSelectElement} */ ($('#risk-source'));
  const sort = /** @type {HTMLSelectElement} */ ($('#risk-sort'));
  const previous = /** @type {HTMLInputElement} */ ($('#risk-show-previous'));
  const clear = /** @type {HTMLButtonElement} */ ($('#risk-clear'));
  const exportButton = /** @type {HTMLButtonElement} */ ($('#risk-export'));
  const results = $('#risk-results');
  const status = $('#risk-results-status');
  const cards = /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-risk-card]')
  );

  const update = () => {
    riskQuery = search.value;
    riskFilter = filter.value;
    riskSourceFilter = source.value;
    riskSort = sort.value;
    riskShowPrevious = previous.checked;
    const options = riskFilterOptions();
    const rows = riskVisibleFindings(riskData, options);
    for (const card of cards)
      card.setAttribute('aria-pressed', String(card.dataset.riskCard === riskFilter));
    status.textContent = riskResultsSummary(riskData, options, rows);
    clear.hidden = !riskHasFilters(options);
    exportButton.disabled = !rows.length;
    results.innerHTML = riskResultsMarkup(riskData, options, rows);
    bindRiskRows(results);
    if (typeof uxTables === 'function') uxTables(results);
  };

  for (const card of cards)
    card.onclick = () => {
      filter.value = filter.value === card.dataset.riskCard ? 'all' : card.dataset.riskCard;
      update();
    };
  search.oninput = update;
  filter.onchange = source.onchange = sort.onchange = previous.onchange = update;
  clear.onclick = () => {
    search.value = source.value = '';
    filter.value = 'all';
    sort.value = 'priority';
    previous.checked = false;
    update();
    search.focus();
  };
  exportButton.onclick = () => riskDownloadCsv(riskVisibleFindings(riskData, riskFilterOptions()));
  bindRiskRows(results);
}

async function riskMappingForm(key, globalMapping = null) {
  const pending = modalCheckpoint(true);
  const scope = tenantId,
    directoryId = riskData?.directoryId || '',
    currentDirectory = riskCurrentDirectory(),
    product = globalMapping?.product || riskData?.products?.find((p) => p.key === key);
  if (!product) return;
  const { choices } = globalMapping || (await api(`/tenants/${scope}/risk/mappings`));
  if (scope !== tenantId || currentDirectory !== riskCurrentDirectory()) return;
  if (!pending()) return;
  modal(
    `<h2>Review mapping</h2><p><strong>${esc(product.name)}</strong> · ${esc(product.publisher || 'Publisher not reported')} · ${globalMapping ? 'Installation-wide' : 'This customer'}</p>
    <form id="risk-mapping-form">
      <div class="field-grid">
        <label>Known product<select name="known"><option value="">Custom identity</option>${choices.map((p, i) => `<option value="${i}">${esc(p.label)} · ${esc(p.cpe || p.eol || 'CISA')}</option>`).join('')}</select></label>
        <label>Product name<input name="label" maxlength="200" required value="${esc(product.identity?.label || product.name)}"></label>
        <label>NVD product CPE<input name="cpe" maxlength="300" placeholder="cpe:2.3:a:vendor:product" value="${esc(product.identity?.cpe || '')}"></label>
        <label>endoflife.date product (optional)<input name="eol" maxlength="100" value="${esc(product.identity?.eol || '')}" placeholder="Product slug"></label>
        <label>CISA vendor (optional)<input name="kevVendor" maxlength="160" value="${esc(product.identity?.kev?.[0]?.[0] || '')}"></label>
        <label>CISA product (optional)<input name="kevProduct" maxlength="160" value="${esc(product.identity?.kev?.[0]?.[1] || '')}"></label>
      </div>
      <p class="muted">Choose a product-level identity from the <a href="https://nvd.nist.gov/products/cpe/search" target="_blank" rel="noopener noreferrer">NVD CPE dictionary</a>. Check the publisher and omit the version.</p>
      <label class="check-row"><input type="checkbox" name="confirmed" required>I reviewed the publisher and product identity</label>
      <p id="risk-mapping-error" class="error-text" role="alert"></p>
      <div class="dialog-footer">${(globalMapping ? product.mappingUpdatedAt : product.mappingSource === 'customer') ? '<button type="button" id="risk-mapping-reset">Use automatic mapping</button>' : ''}<button type="button" id="risk-mapping-cancel">Cancel</button><button class="primary">Save mapping</button></div>
    </form>`,
    { wide: true },
  );
  const form = $('#risk-mapping-form');
  let selectedKev = product.identity?.kev || [];
  form.known.onchange = () => {
    const selected = choices[Number(form.known.value)];
    if (form.known.value === '' || !selected) return;
    form.label.value = selected.label;
    form.cpe.value = selected.cpe || '';
    form.eol.value = selected.eol || '';
    selectedKev = selected.kev || [];
    form.kevVendor.value = selectedKev[0]?.[0] || '';
    form.kevProduct.value = selectedKev[0]?.[1] || '';
    form.confirmed.checked = false;
  };
  let saving = false;
  const current = () =>
    form.isConnected &&
    $('#modal').open &&
    scope === tenantId &&
    currentDirectory === riskCurrentDirectory();
  const save = async (identity) => {
    if (saving || !current()) return;
    saving = true;
    try {
      await api(
        globalMapping ? '/risk/mappings' : `/tenants/${encodeURIComponent(scope)}/risk/mapping`,
        'PUT',
        {
          key,
          identity,
          expectedUpdatedAt: product.mappingUpdatedAt ?? null,
          ...(!globalMapping ? { expectedDirectoryId: directoryId } : {}),
          confirm: true,
        },
      );
      if (!current()) return;
      closeModal();
      const shown = await loadRisk();
      if (!shown && page === 'risk' && scope === tenantId && !$('#modal').open) render();
      toast(
        'Product mapping saved. Enabled feeds will refresh shortly.',
        false,
        globalMapping ? true : scope,
      );
    } catch (caughtError) {
      if (current())
        $('#risk-mapping-error').textContent = /** @type {Error} */ (caughtError).message;
    } finally {
      saving = false;
    }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const identity = { label: form.label.value.trim() };
    if (form.cpe.value.trim()) identity.cpe = form.cpe.value.trim();
    if (form.eol.value.trim()) identity.eol = form.eol.value.trim();
    const vendor = form.kevVendor.value.trim(),
      name = form.kevProduct.value.trim();
    if (vendor || name)
      identity.kev =
        selectedKev[0]?.[0] === vendor && selectedKev[0]?.[1] === name
          ? selectedKev
          : [[vendor, name]];
    save(identity);
  };
  $('#risk-mapping-cancel').onclick = closeModal;
  if ($('#risk-mapping-reset'))
    $('#risk-mapping-reset').onclick = () =>
      perform(async () => {
        if (
          await confirmAction({
            heading: 'Remove the mapping?',
            description: globalMapping
              ? 'Customers without their own mapping will use the catalogue identity.'
              : 'This customer will use the installation-wide mapping or catalogue identity.',
            confirmLabel: 'Remove mapping',
            destructive: true,
          })
        )
          await save(null);
      });
}

async function riskGlobalMappingsForm() {
  if (!isMsp()) return;
  const opening = modalCheckpoint(true);
  const scope = tenantId;
  const { choices, overrides } =
    await /** @type {Promise<{choices: object[], overrides: {key: string, identity: {label: string}, updatedAt: string}[]}>} */ (
      api('/risk/mappings')
    );
  if (!opening()) return;
  if (scope !== tenantId || page !== 'risk') return;
  const products = new Map(
    overrides.map(({ key, identity, updatedAt }) => [
      key,
      { key, name: identity.label, publisher: '', identity, mappingUpdatedAt: updatedAt },
    ]),
  );
  for (const product of riskData?.products || []) {
    const existing = products.get(product.key);
    products.set(product.key, {
      key: product.key,
      name: product.name,
      publisher: product.publisher,
      identity: existing?.identity,
      mappingUpdatedAt: existing?.mappingUpdatedAt ?? null,
    });
  }
  modal(
    `<h2>Installation-wide risk mappings</h2><p>Review existing overrides or choose a product observed in this customer. Customer-specific mappings take precedence.</p><form id="risk-global-form"><label>Product<select name="product" required><option value="">Choose product</option>${[...products.values()].map((p) => `<option value="${esc(p.key)}">${esc([p.name, p.publisher].filter(Boolean).join(' · '))}${p.mappingUpdatedAt ? ' · Override saved' : ''}</option>`).join('')}</select></label><div class="dialog-footer"><button type="button" id="risk-global-cancel">Cancel</button><button class="primary">Review mapping</button></div></form>`,
  );
  const cancelBtn = /** @type {HTMLButtonElement} */ ($('#risk-global-cancel'));
  if (cancelBtn) cancelBtn.onclick = () => closeModal();
  $('#risk-global-form').onsubmit = (event) => {
    event.preventDefault();
    const key = String(
      new FormData(/** @type {HTMLFormElement} */ ($('#risk-global-form'))).get('product') || '',
    );
    const product = products.get(key);
    if (product) perform(() => riskMappingForm(key, { product, choices }));
  };
}

function riskRemediationPath(scope, findingId) {
  return `/tenants/${encodeURIComponent(scope)}/risk/findings/${encodeURIComponent(findingId)}/remediation`;
}

async function riskRemediationForm(findingId, action) {
  const findings = /** @type {RiskFindingRow[]} */ (riskData?.findings || []),
    finding = findings.find((row) => row.id === findingId),
    scope = tenantId,
    directory = state.tenant.directoryId,
    current = () => scope === tenantId && directory === state.tenant.directoryId,
    request = (input) => api(riskRemediationPath(scope, findingId), 'POST', input);
  if (!finding || !finding.severity || finding.superseded || currentUser.role === 'viewer') return;
  if (action === 'publish') {
    const builds = (state.build || []).filter((build) => riskBuildMatches(build, finding));
    modal(
      `<h2>${riskActionLabels.publish}</h2><p>${esc(finding.application)} · ${esc(finding.vendorVersion)}</p>${
        builds.length
          ? `<form id="risk-build-form"><label>Exact build<select name="build" required>${builds.map((build) => `<option value="${esc(build.id)}">${esc(date(build.createdAt))} · ${esc(build.release.architecture || build.recipe.architecture)} · ${esc(build.id)}</option>`).join('')}</select></label><div class="dialog-footer"><button type="button" id="risk-build-cancel">Cancel</button><button class="primary">Review publication</button></div></form>`
          : '<p>The newer release has no available build. Use Prepare update before publishing.</p><div class="dialog-footer"><button type="button" id="risk-build-cancel">Close</button></div>'
      }`,
      { wide: true },
    );
    const buildCancel = /** @type {HTMLButtonElement} */ ($('#risk-build-cancel'));
    if (buildCancel) buildCancel.onclick = () => closeModal();
    const form = $('#risk-build-form');
    if (!form) return;
    form.onsubmit = (event) => {
      event.preventDefault();
      if (!current()) return;
      const build = builds.find(
        (row) => row.id === new FormData(/** @type {HTMLFormElement} */ (form)).get('build'),
      );
      if (build)
        showPublishForm(build.id, (input) =>
          request({
            action: 'update-now',
            publication: { ...input, buildId: build.id, confirm: true },
          }),
        );
    };
    return;
  }
  modal(
    `<h2>${esc(riskActionLabels[action] || 'Risk action')}</h2><p id="risk-action-loading" role="status">Reading current options…</p><div class="dialog-footer"><button type="button" id="risk-action-cancel">Cancel</button></div>`,
    { wide: true },
  );
  const cancel = /** @type {HTMLButtonElement} */ ($('#risk-action-cancel'));
  if (cancel) cancel.onclick = () => closeModal();
  const loading = $('#risk-action-loading');
  const result =
    await /** @type {Promise<{preview?: {version: string, revision: string, changed: string[], current: boolean}, choices?: {rolloutId: string, version: string, index: number, ring: object, expectedUpdatedAt: string}[], application?: string, publisher?: string, customerId?: string}>} */ (
      request({ action }).catch((error) => {
        if (current() && loading.isConnected && $('#modal').open)
          loading.textContent = `${/** @type {Error} */ (error).message} Close this dialog and reopen the finding to review current options.`;
        return null;
      })
    );
  if (!result || !current() || !loading.isConnected || !$('#modal').open) return;
  if (action === 'update-now') {
    const preview = result.preview;
    if (
      await confirmAction({
        heading: riskActionLabels['update-now'],
        description: `${preview.current ? 'Use the existing build for' : 'Queue a build for'} ${finding.application} ${preview.version} with the saved package settings. Review the exact package before publishing.`,
        detailsHtml: preview.changed?.length
          ? `<p>Changes: ${preview.changed.map(esc).join(', ')}</p>`
          : '',
        confirmLabel: riskActionLabels['update-now'],
      })
    ) {
      if (!current() || !loading.isConnected || !$('#modal').open) return;
      const job = /** @type {{id: string}} */ (
        await request({ action, revision: preview.revision })
      );
      if (!current() || !loading.isConnected || !$('#modal').open) return;
      closeModal();
      await refresh();
      if (current()) showJobDetails(job.id);
    } else if (current() && loading.isConnected) closeModal();
  } else if (action === 'accelerate-ring') {
    riskRingApprovalForm(finding, result.choices, request, current);
  } else if (action === 'onboard') {
    return applicationForm(
      null,
      {
        name: result.application,
        publisher: result.publisher,
        architecture: 'x64',
        iconSource: 'installer',
        requireSignature: true,
      },
      'customer',
      (recipe) => {
        if (!current()) return;
        location.hash = `application/${encodeURIComponent(recipe.id)}`;
        toast(
          recipe.reused ? 'Existing application profile reused.' : 'Application profile created.',
        );
      },
      undefined,
      (recipe) => {
        if (!current()) throw Error('Customer changed. Review the finding again.');
        return request({ action, recipe });
      },
    );
  } else if (action === 'emergency-msp-campaign' && isMsp()) {
    const sets = await /** @type {Promise<{id: string, name: string}[]>} */ (api('/app-sets'));
    if (current() && loading.isConnected && $('#modal').open)
      riskCampaignForm(sets, result.customerId, request, current);
  }
}

function riskRingApprovalForm(finding, choices, request, current) {
  modal(
    `<h2>${riskActionLabels['accelerate-ring']}</h2><p>${esc(finding.application)} · Review the ring and its targets before approval. The rollout checks targeting and health before assigning.</p>${choices.length ? `<form id="risk-ring-form"><fieldset><legend>Newer release and ring</legend>${choices.map((choice, index) => `<label class="check-row"><input type="radio" name="ring" value="${index}" required>${esc(choice.version)} · ${esc(choice.ring.name)}</label><details><summary>Review targets for ${esc(choice.ring.name)}</summary>${ringReviewMarkup([{ ...choice.ring, groupIds: choice.ring.groupIds ?? [], excludeGroupIds: choice.ring.excludeGroupIds ?? [] }], state.group)}</details>`).join('')}</fieldset><p id="risk-ring-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="risk-ring-cancel">Cancel</button><button type="submit" class="primary">Approve pending ring</button></div></form>` : '<p>No pending ring is ready. Reopen this finding after the rollout reaches an approval.</p><div class="dialog-footer"><button type="button" id="risk-ring-cancel">Close</button></div>'}`,
    { wide: true },
  );
  const ringCancel = /** @type {HTMLButtonElement} */ ($('#risk-ring-cancel'));
  if (ringCancel) ringCancel.onclick = () => closeModal();
  const form = /** @type {HTMLFormElement} */ ($('#risk-ring-form'));
  if (!form) return;
  form.onsubmit = async (event) => {
    event.preventDefault();
    const index = new FormData(form).get('ring');
    const choice = index === null ? null : choices[Number(index)];
    const submit = /** @type {HTMLButtonElement} */ (event.submitter);
    if (!choice || submit.disabled || !current() || !form.isConnected) return;
    const { rolloutId, index: ringIndex, expectedUpdatedAt } = choice,
      scope = tenantId;
    submit.disabled = true;
    try {
      await request({
        action: 'accelerate-ring',
        approval: { rolloutId, index: ringIndex, expectedUpdatedAt },
      });
      if (!current() || !form.isConnected || !$('#modal').open) return;
      closeModal();
      await refresh();
      toast('Ring approval recorded.', false, scope);
    } catch (error) {
      if (form.isConnected && current())
        $('#risk-ring-error').textContent = /** @type {Error} */ (error).message;
    } finally {
      submit.disabled = false;
    }
  };
}

function riskCampaignForm(sets, customerId, request, current) {
  modal(
    `<h2>${riskActionLabels['emergency-msp-campaign']}</h2><p>Choose an application set. The campaign must include ${esc(state.tenant.name)}.</p>${sets.length ? `<form id="risk-campaign-form"><label>Application set<select name="appSet" required>${sets.map((set) => `<option value="${esc(set.id)}">${esc(set.name)}</option>`).join('')}</select></label><div class="dialog-footer"><button type="button" id="risk-campaign-cancel">Cancel</button><button class="primary">Configure campaign</button></div></form>` : '<p class="muted">No application sets exist yet. Create an application set under <a href="#customers/app-sets">App sets &amp; campaigns</a> before starting a campaign.</p><div class="dialog-footer"><button type="button" id="risk-campaign-cancel">Close</button></div>'}`,
  );
  const campaignCancel = /** @type {HTMLButtonElement} */ ($('#risk-campaign-cancel'));
  if (campaignCancel) campaignCancel.onclick = () => closeModal();
  const form = $('#risk-campaign-form');
  if (!form) return;
  form.onsubmit = (event) => {
    event.preventDefault();
    if (!current()) return;
    const set = sets.find(
      (row) => row.id === new FormData(/** @type {HTMLFormElement} */ (form)).get('appSet'),
    );
    if (!set) return;
    const configure = () =>
      campaignForm(set.id, {
        appSet: set,
        requiredCustomer: customerId,
        review: async (appSet, campaign) => {
          const campaignEl = $('#campaign-form');
          if (!current() || !campaignEl?.isConnected) return;
          const preview = await request({ action: 'emergency-msp-campaign', campaign });
          if (!current() || !campaignEl.isConnected || !$('#modal').open) return;
          reviewManagedCampaign(appSet, preview, configure, current);
        },
      });
    configure();
  };
}

async function riskSettingsForm() {
  const pending = modalCheckpoint(true);
  const scope = tenantId;
  const data = await api('/risk');
  if (scope !== tenantId) return;
  if (!pending()) return;
  modal(
    `<h2>Feed settings</h2><p class="muted">Risk feeds apply to every customer on this installation. Requests use public product names and CPE identifiers.</p><form id="risk-form"><label class="check-row"><input type="checkbox" name="enabled" ${data.enabled ? 'checked' : ''}>Read CISA KEV, NVD and endoflife.date</label><div class="field-grid"><label>Refresh every (hours)<input type="number" name="intervalHours" min="6" max="336" value="${esc(data.intervalHours)}" required></label><label>NVD API key (optional)<input name="nvdApiKey" type="password" autocomplete="off" placeholder="${data.nvdApiKey === 'set' ? 'Saved · leave blank to keep' : 'Higher NVD rate limits'}"></label></div>${data.nvdApiKey === 'set' ? '<label class="check-row"><input name="removeNvdKey" type="checkbox">Remove saved key</label>' : ''}<p class="muted">${consoleNumber(data.products.filter((p) => p.mapped).length)} of ${consoleCount(data.products.length, 'product')} in use ${data.products.filter((p) => p.mapped).length === 1 ? 'has' : 'have'} a risk identity. ${consoleCount(data.unmapped, 'product')} ${data.unmapped === 1 ? 'is' : 'are'} not assessed.</p><p id="risk-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="risk-cancel">Cancel</button><button class="primary">Save settings</button></div></form>`,
    { wide: true },
  );
  $('#risk-cancel').onclick = closeModal;
  $('#risk-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = /** @type {BrowserForm} */ (e.target);
    const body = { enabled: f.enabled.checked, intervalHours: Number(f.intervalHours.value) };
    if (f.elements.removeNvdKey?.checked) body.nvdApiKey = '';
    else if (f.nvdApiKey.value.trim()) body.nvdApiKey = f.nvdApiKey.value.trim();
    else if (data.nvdApiKey === 'set') body.nvdApiKey = undefined;
    try {
      const stillCurrent = modalCheckpoint();
      await api('/risk', 'PUT', body);
      if (stillCurrent()) closeModal();
      const shown = await loadRisk();
      if (!shown && page === 'risk' && scope === tenantId && !$('#modal')?.open) render();
      toast('Risk feed settings saved.', false, true);
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      reportRefusal(f, '#risk-error', error.message, true);
    }
  };
}

async function handleRiskActions(action) {
  if (action === 'risk-settings') {
    await riskSettingsForm();
    return true;
  }
  if (action === 'risk-refresh') {
    const scope = tenantId;
    try {
      const result = await api('/risk/refresh', 'POST', {});
      const shown = await loadRisk();
      if (!shown && page === 'risk' && scope === tenantId && !$('#modal')?.open) render();
      toast(
        result.started ? 'Feed refresh started.' : 'A feed refresh is already running.',
        false,
        true,
      );
    } catch {
      toast(
        'Feed refresh could not start. Open Feed details and try Refresh feeds again.',
        true,
        true,
      );
    }
    return true;
  }
  return false;
}

function riskEvidenceMarkup(f, related = []) {
  const cves = f.cves || [];
  const exploited = f.exploited || [];
  const cveTotal = f.cveCount ?? cves.length;
  const cveHeading =
    cveTotal > cves.length
      ? `Top ${consoleNumber(cves.length)} of ${consoleNumber(cveTotal)} CVEs by CVSS`
      : consoleCount(cveTotal, 'CVE');
  const kevHeading = consoleCount(exploited.length, 'CISA KEV entry', 'CISA KEV entries');
  const cvePreviewCount = 5;
  const cveEntry = (cve) =>
    `<li><strong>${esc(cve.id)}</strong>${cve.score != null && Number.isFinite(Number(cve.score)) ? ` <span>CVSS ${esc(Number(cve.score))}</span>` : ''}${cve.description ? `<p>${esc(cve.description)}</p>` : ''}
    ${cve.affectedBefore ? `<small>NVD matched range ends before ${esc(cve.affectedBefore)}</small>` : ''}</li>`;
  const evidence = [
    ['Sources', (f.sources || []).map(consoleLabel).join(' · ')],
    ['Devices reported', f.deviceCount == null ? 'Unknown' : consoleNumber(f.deviceCount)],
    [
      'Installed software collected',
      f.softwareObservedAt
        ? date(f.softwareObservedAt) + (f.softwareInventoryStale ? ' · Older than 24 hours' : '')
        : f.sources?.includes('Installed software')
          ? 'Collection date unavailable'
          : '',
    ],
    ['Latest observation', f.observedAt && date(f.observedAt)],
    ['Feed evidence read', f.checkedAt && date(f.checkedAt)],
    ['Mapped product', f.product],
    ['Mapping source', riskMappingProvenance(f.mappingSource)],
    ['Discovered release', f.vendorVersion],
    [
      'Latest in release cycle',
      f.support?.latest ? `${f.support.latest} (cycle ${f.support.cycle})` : '',
    ],
  ];
  return `<section class="risk-evidence"><header><h2>${esc(f.application || 'Application')} evidence</h2>
    <p>${f.superseded ? 'Previous version' : 'Observed version'} ${esc(f.version || 'not reported')}${f.publisher ? ` · ${esc(f.publisher)}` : ''}</p>
    ${riskSignalChips(f)}</header>
    <div class="risk-evidence-layout"><div class="risk-evidence-main">
      <p class="risk-evidence-summary">${riskFindingDetail(f)}</p>
      ${
        exploited.length
          ? `<section class="risk-evidence-section"><h3>${kevHeading}</h3>
        <p>CISA due dates apply to US federal agencies.</p>
        <ul class="risk-evidence-list">${exploited
          .slice(0, 10)
          .map(
            (entry) => `<li><strong>${esc(entry.cve)}</strong> ${esc(entry.name || '')}
          <small>${[entry.dueAt ? `Federal due date ${entry.dueAt}` : '', entry.dueOverdue ? 'Overdue' : '', entry.ransomware ? 'known ransomware use' : '', entry.addedAt ? `Added ${entry.addedAt}` : ''].filter(Boolean).map(esc).join(' · ')}</small></li>`,
          )
          .join('')}</ul>
        ${exploited.length > 10 ? `<p>Showing 10 of ${consoleNumber(exploited.length)} entries, with ransomware-linked entries first.</p>` : ''}</section>`
          : ''
      }
      ${
        cves.length
          ? `<section class="risk-evidence-section"><h3>${esc(cveHeading)}</h3>
        ${cves.some((cve) => cve.affectedBefore) ? '<p>Version boundaries come from matched NVD ranges. Verify the fixed version with the vendor before deployment.</p>' : ''}
        <ul class="risk-evidence-list">${cves.slice(0, cvePreviewCount).map(cveEntry).join('')}</ul>
        ${cves.length > cvePreviewCount ? `<details class="risk-more-cves"><summary>Show ${consoleNumber(cves.length - cvePreviewCount)} more CVEs</summary><ul class="risk-evidence-list">${cves.slice(cvePreviewCount).map(cveEntry).join('')}</ul></details>` : ''}</section>`
          : ''
      }
    </div><aside class="risk-evidence-context"><h3>Version context</h3><dl>${evidence
      .filter(([, value]) => value)
      .map(([label, value]) => `<dt>${label}</dt><dd>${esc(value)}</dd>`)
      .join('')}</dl>
    ${
      related.length
        ? `<section class="risk-evidence-related"><h3>Also observed under</h3><p>Names linked to this profile at the same version. Device counts may overlap.</p>
    <ul class="risk-evidence-list">${related.map((row) => `<li>${riskEvidenceButton(row, row.application, 'risk-evidence-link')}<small>${esc((row.sources || []).map(consoleLabel).join(' · '))}${row.deviceCount == null ? '' : ` · ${consoleCount(row.deviceCount, 'device')}`}</small></li>`).join('')}</ul></section>`
        : ''
    }
    </aside></div>
    <div class="dialog-footer"><button type="button" id="risk-close-evidence">Close</button>${riskFindingActions(f, { menuPrefix: 'risk-evidence-menu-', quiet: false })}</div>
  </section>`;
}

function riskOpenEvidence(id) {
  if (!id || riskScope !== tenantId || riskDirectory !== riskCurrentDirectory()) return;
  const current = /** @type {RiskFindingRow[]} */ (riskData?.findings || []);
  const candidates =
    page === 'risk' && riskShowPrevious
      ? [...current, ...(riskData?.previousFindings || [])]
      : current;
  const finding = candidates.find((row) => row.id === id);
  if (!finding) return;
  const related =
    finding.recipeId && finding.version && !finding.superseded
      ? current.filter(
          (row) =>
            row.id !== id &&
            !row.superseded &&
            row.recipeId === finding.recipeId &&
            row.version === finding.version,
        )
      : [];
  modal(riskEvidenceMarkup(finding, related), { wide: true });
  $('#risk-close-evidence').onclick = closeModal;
  bindRiskRows($('#modal-body'));
}

function applicationRiskPanel(recipeId) {
  riskRenderPending = false;
  if (riskScope !== tenantId || riskDirectory !== riskCurrentDirectory()) return '';
  const observations = /** @type {RiskFindingRow[]} */ (riskData?.findings || []);
  const matches = observations
    .filter((f) => f.recipeId === recipeId && !f.superseded)
    .sort(riskSortComparator('priority'));
  const finding = matches[0];
  if (!finding) return '';
  const otherVersions = [
    ...new Set(
      matches
        .filter((f) => f.version && f.severity && f.version !== finding.version)
        .map((f) => f.version),
    ),
  ];
  const version = finding.version ? `Observed version ${finding.version}` : 'Version not reported';
  const versionMeta = [
    finding.sources?.map(consoleLabel).join(' · '),
    finding.deviceCount == null ? '' : consoleCount(finding.deviceCount, 'device'),
  ]
    .filter(Boolean)
    .join(' · ');
  return `<section class="risk-app-panel" id="risk-app-panel" aria-label="Known risk for this version">
    <div class="risk-app-content"><p class="risk-app-version">${esc(version)}</p>
      ${versionMeta ? `<p class="muted">${esc(versionMeta)}</p>` : ''}
      ${riskSignalChips(finding)}<p>${riskFindingDetail(finding)}</p>
      ${otherVersions.length ? `<p class="muted">${consoleCount(otherVersions.length, 'other current version')} also reported with findings · ${esc(otherVersions.join(', '))}</p>` : ''}
    </div>
    <div class="risk-app-actions">
      ${finding.id ? riskEvidenceButton(finding, 'View evidence', 'quiet-action') : ''}
      <a href="#risk">Open Risk insight</a>
    </div>
  </section>`;
}
