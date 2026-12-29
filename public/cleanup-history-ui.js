let cleanupHistoryData = /** @type {BrowserCleanupHistory | null} */ (null),
  cleanupHistoryGeneration = 0,
  cleanupHistoryLoading = false,
  cleanupHistoryError = '',
  cleanupHistoryDataQuery = '',
  cleanupHistoryScope = '',
  cleanupHistoryCursor = '',
  cleanupHistoryPages = /** @type {string[]} */ ([]);
let cleanupHistoryFilters = { kind: '', outcome: '', application: '', from: '', to: '' };
const cleanupKindLabels = {
  'local-files': 'Package files & installers',
  'intune-app': 'Intune app',
  'intune-assignment': 'Intune assignment',
  'application-profile': 'Application profile',
};
function cleanupHistoryCurrentScope() {
  return JSON.stringify([
    tenantId,
    state.tenant?.directoryId || '',
    currentUser?.user,
    currentUser?.role,
    currentUser?.tenantIds,
  ]);
}
function cleanupHistoryResetScope() {
  const scope = cleanupHistoryCurrentScope();
  if (scope !== cleanupHistoryScope) {
    cleanupHistoryScope = scope;
    cleanupHistoryData = null;
    cleanupHistoryFilters = { kind: '', outcome: '', application: '', from: '', to: '' };
    cleanupHistoryCursor = '';
    cleanupHistoryPages = [];
    cleanupHistoryError = '';
    cleanupHistoryLoading = false;
    cleanupHistoryGeneration++;
  }
}
function cleanupHistoryView() {
  cleanupHistoryResetScope();
  const data =
      cleanupHistoryDataQuery === JSON.stringify([cleanupHistoryFilters, cleanupHistoryCursor])
        ? cleanupHistoryData
        : null,
    options = (choices, selected) =>
      choices
        .map(
          ([value, label]) =>
            `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(label)}</option>`,
        )
        .join(''),
    filters = `<form id="cleanup-history-filters" class="cleanup-history-filters"><label>Kind<select id="cleanup-kind">${options([['', 'All kinds'], ...Object.entries(cleanupKindLabels)], cleanupHistoryFilters.kind)}</select></label><label>Outcome<select id="cleanup-outcome">${options(
      [
        ['', 'All outcomes'],
        ['deleted', 'Deleted'],
        ['skipped', 'Skipped'],
        ['failed', 'Failed'],
      ],
      cleanupHistoryFilters.outcome,
    )}</select></label><label>Application<select id="cleanup-application">${options([['', 'All applications'], ...(cleanupHistoryData?.applications || []).map((a) => [a.id, a.name])], cleanupHistoryFilters.application)}</select></label><label>From (UTC)<input id="cleanup-from" type="date" value="${esc(cleanupHistoryFilters.from)}"></label><label>Through (UTC)<input id="cleanup-to" type="date" value="${esc(cleanupHistoryFilters.to)}"></label><button type="submit">Apply filters</button></form>`;
  const summary = data?.summary;
  const cards = summary
    ? `<div class="retention-summary"><section><span>Deleted items</span><strong>${esc(consoleNumber(summary.deleted))}</strong><small>of ${consoleCount(summary.total, 'distinct item', 'distinct items')}</small></section><section><span>Skipped / failed items</span><strong>${esc(consoleNumber(summary.skipped))} / ${esc(consoleNumber(summary.failed))}</strong><small>Repeated identical reasons share one item</small></section><section><span>Known space freed</span><strong>${esc(storageSize(summary.bytes))}</strong><small>${summary.unknownBytes ? `${consoleCount(summary.unknownBytes, 'deletion', 'deletions')} ${summary.unknownBytes === 1 ? 'has' : 'have'} no size measurement` : 'No deletions lack a size measurement'}</small></section></div>`
    : '';
  const entries = data?.entries || [];
  const table = data
    ? `<div class="table-wrap"><table class="cleanup-history-table"><caption class="muted">Newest cleanup items first · ${esc(state.tenant.name)}</caption><thead><tr><th>When</th><th>What / where</th><th>Why</th><th>Who / approval</th><th>Outcome</th><th>Space freed</th></tr></thead><tbody>${entries.map(cleanupHistoryRow).join('') || '<tr><td colspan="6">No cleanup items match this period and these filters.</td></tr>'}</tbody></table></div><nav class="cleanup-history-paging" aria-label="Cleanup history pages"><button id="cleanup-previous" ${!cleanupHistoryPages.length || cleanupHistoryLoading ? 'disabled' : ''}>Newer items</button><span>Page ${consoleNumber(cleanupHistoryPages.length + 1)}</span><button id="cleanup-next" ${!data.nextCursor || cleanupHistoryLoading ? 'disabled' : ''}>Older items</button></nav>`
    : '';
  return (
    title(
      'Customer history',
      'Cleanup history',
      'Intune and local package cleanup for ' + esc(state.tenant.name),
      '<button id="cleanup-refresh">Refresh</button>',
    ) +
    `<div class="retention-workspace">${cards}<section class="panel"><div class="cleanup-history-guide"><p class="muted">${esc(data?.limitations || 'History before this release is incomplete. Older cleanup records may lack ownership, policy or file details.')}</p><details><summary>How cleanup history is kept</summary>${data ? `<p class="muted">Filtered period: ${esc(date(data.from))} – ${esc(date(data.to))}. Counts cover distinct items last seen in this period, across pages. Their retained lifetime total is ${consoleCount(summary.occurrences ?? summary.total, 'recorded occurrence', 'recorded occurrences')}.</p>` : ''}<p class="muted">${data ? `Records are kept for up to ${consoleCount(data.retentionDays, 'day', 'days')} and ${consoleCount(data.itemLimit, 'item', 'items')} per customer; skipped/failed items use at most ${consoleCount(data.nonDeletedItemLimit, 'place')} (25%).` : ''} Intune app deletion removes the cloud object; assignment retirement retains the app. Application profile removal retains package files. Shared files may free 0 bytes.</p></details></div>${filters}<p id="cleanup-history-status" role="${cleanupHistoryError ? 'alert' : 'status'}">${esc(cleanupHistoryError || (cleanupHistoryLoading || !data ? 'Loading cleanup history…' : ''))}</p>${table}</section></div>`
  );
}
function cleanupHistoryRow(item) {
  const present = state.recipe.some((r) => r.id === item.recipeId),
    name = esc(item.applicationName),
    app = present
      ? `<a href="#application/${esc(encodeURIComponent(item.recipeId))}">${name}</a>`
      : name + (item.recipeId ? '<small>Application profile no longer available</small>' : ''),
    facts = [
      item.buildId ? 'Build ' + item.buildId : '',
      item.appId ? 'Intune app ' + item.appId : '',
      item.assignmentId ? 'Assignment ' + item.assignmentId : '',
      item.folderId ? 'Folder ' + item.folderId : '',
    ]
      .filter(Boolean)
      .map((v) => `<small>${esc(v)}</small>`)
      .join(''),
    files =
      item.fileCount !== null && (item.files.length || item.fileCount)
        ? `<small>${item.files.map(esc).join(', ')}${item.fileCount > item.files.length ? (item.files.length ? ' (names sampled)' : 'File names unavailable') : ''}</small>`
        : '',
    subject = [cleanupKindLabels[item.kind], item.where, item.profileName]
      .filter(Boolean)
      .join(' · '),
    entrySummary = [
      item.version ? 'Version ' + item.version : '',
      item.fileCount !== null ? consoleCount(item.fileCount, 'file') : '',
    ]
      .filter(Boolean)
      .join(' · '),
    policy = item.policy
      ? `<small>${esc(consoleLabel(item.policy.source))} policy${item.policyRevision !== null ? ' · revision ' + esc(item.policyRevision) : ''}${item.policy.keepVersions !== null ? ' · keep ' + esc(consoleNumber(item.policy.keepVersions)) : ''}${item.policy.minAgeDays !== null ? ' · ' + consoleCount(item.policy.minAgeDays, 'day') : ''}</small>`
      : item.legacy
        ? '<small>Historical policy details unavailable</small>'
        : '',
    approval = item.approval
      ? `<small>Authorized by ${esc(item.approval.actor)}${item.approval.at ? ' · ' + esc(date(item.approval.at)) : ''}${item.approval.jobId ? '<br>Job ' + esc(item.approval.jobId) : ''}</small>`
      : '',
    repeat =
      item.outcome !== 'deleted'
        ? `<small>${item.outcome === 'skipped' ? 'Skipped' : 'Failed'} ${consoleCount(item.occurrences ?? 1, 'time')}, last seen ${esc(date(item.at))}</small>`
        : '';
  return `<tr><td>${esc(date(item.at))}${item.outcome !== 'deleted' ? '<small>First seen ' + esc(date(item.firstSeenAt || item.at)) + '</small>' : ''}${item.legacy ? '<small>Backfilled record</small>' : ''}</td><td><strong>${app}</strong><small>${esc(subject)}</small>${facts || files ? `<details class="cleanup-history-facts"><summary aria-label="Details for ${esc(item.applicationName)}${entrySummary ? ': ' + esc(entrySummary) : ''}">${esc(entrySummary || 'Item details')}</summary>${facts}${files}</details>` : entrySummary ? `<small>${esc(entrySummary)}</small>` : ''}</td><td>${esc(item.rule)}${policy}</td><td>${item.automatic === true ? 'Automation' : item.automatic === false ? 'Operator' : 'Legacy actor'} · ${esc(item.actor)}${approval}</td><td><span class="retention-status ${item.outcome === 'deleted' ? 'automatic' : 'needs-attention'}">${esc(consoleLabel(item.outcome))}</span>${repeat}<small class="muted">${esc(item.reason)}</small></td><td>${item.bytes === null ? 'Not measured' : esc(storageSize(item.bytes))}</td></tr>`;
}
async function loadCleanupHistory() {
  if (page !== 'cleanup-history') return;
  cleanupHistoryResetScope();
  const scope = cleanupHistoryCurrentScope(),
    customer = tenantId,
    generation = ++cleanupHistoryGeneration,
    params = new URLSearchParams();
  for (const [key, value] of Object.entries(cleanupHistoryFilters)) {
    if (!value) continue;
    params.set(
      key,
      key === 'from' ? value + 'T00:00:00.000Z' : key === 'to' ? value + 'T23:59:59.999Z' : value,
    );
  }
  if (cleanupHistoryCursor) params.set('cursor', cleanupHistoryCursor);
  cleanupHistoryLoading = true;
  cleanupHistoryError = '';
  const query = JSON.stringify([cleanupHistoryFilters, cleanupHistoryCursor]);
  render();
  try {
    const data = await /** @type {Promise<BrowserCleanupHistory>} */ (
      api(`/tenants/${encodeURIComponent(customer)}/cleanup-history?${params}`)
    );
    if (
      generation !== cleanupHistoryGeneration ||
      page !== 'cleanup-history' ||
      scope !== cleanupHistoryCurrentScope() ||
      data.tenantId !== tenantId
    )
      return;
    cleanupHistoryData = data;
    cleanupHistoryDataQuery = query;
  } catch (caught) {
    if (
      generation !== cleanupHistoryGeneration ||
      page !== 'cleanup-history' ||
      scope !== cleanupHistoryCurrentScope()
    )
      return;
    cleanupHistoryError =
      'Unable to load cleanup history. ' +
      /** @type {Error} */ (caught).message +
      ' Use Refresh to retry.';
  } finally {
    if (
      generation === cleanupHistoryGeneration &&
      page === 'cleanup-history' &&
      scope === cleanupHistoryCurrentScope()
    ) {
      cleanupHistoryLoading = false;
      render();
    }
  }
}
function bindCleanupHistory() {
  if (page !== 'cleanup-history') {
    cleanupHistoryGeneration++;
    cleanupHistoryLoading = false;
    cleanupHistoryData = null;
    cleanupHistoryDataQuery = '';
    cleanupHistoryError = '';
    cleanupHistoryCursor = '';
    cleanupHistoryPages = [];
    return;
  }
  cleanupHistoryResetScope();
  if (!cleanupHistoryData && !cleanupHistoryLoading && !cleanupHistoryError) loadCleanupHistory();
  $('#cleanup-refresh').onclick = () => loadCleanupHistory();
  $('#cleanup-history-filters').onsubmit = (event) => {
    event.preventDefault();
    const value = (key) =>
      /** @type {HTMLInputElement | HTMLSelectElement} */ (
        document.querySelector('#cleanup-' + key)
      ).value;
    cleanupHistoryFilters = {
      kind: value('kind'),
      outcome: value('outcome'),
      application: value('application'),
      from: value('from'),
      to: value('to'),
    };
    cleanupHistoryCursor = '';
    cleanupHistoryPages = [];
    loadCleanupHistory();
  };
  const next = $('#cleanup-next'),
    previous = $('#cleanup-previous');
  if (next)
    next.onclick = () => {
      if (!cleanupHistoryData.nextCursor || cleanupHistoryLoading) return;
      cleanupHistoryPages.push(cleanupHistoryCursor);
      cleanupHistoryCursor = cleanupHistoryData.nextCursor;
      loadCleanupHistory();
    };
  if (previous)
    previous.onclick = () => {
      if (!cleanupHistoryPages.length || cleanupHistoryLoading) return;
      cleanupHistoryCursor = cleanupHistoryPages.pop();
      loadCleanupHistory();
    };
}
