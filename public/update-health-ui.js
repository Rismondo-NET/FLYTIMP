let updateHealthData = /** @type {BrowserUpdateHealthView} */ (null),
  updateHealthDefaults = /** @type {BrowserUpdateHealthPlatformSettings} */ (null),
  updateHealthScope = '',
  updateHealthTab = 'issues',
  updateHealthIssueFilter = 'open',
  updateHealthLoading = '',
  updateHealthError = '',
  updateHealthErrorScope = '',
  updateHealthCheckedAt = '';
const updateHealthKey = () => tenantId + ':' + (state.tenant.directoryId || '');
const updateHealthAge = (at) => {
  const elapsed = Date.now() - Date.parse(at);
  if (!Number.isFinite(elapsed) || elapsed < -300000) return 'Time unavailable';
  if (elapsed < 3600000) return Math.max(0, Math.floor(elapsed / 60000)) + ' min';
  if (elapsed < 86400000) return Math.floor(elapsed / 3600000) + ' h';
  return consoleNumber(Math.floor(elapsed / 86400000)) + ' d';
};
const updateHealthNext = {
  wait: 'Wait for Intune to retry',
  revision: 'Review detection and package revision',
  investigate: 'Investigate reported evidence',
};
function updateHealthWaitingDevices(row) {
  const devices = (row.devices || []).slice(0, 100);
  if (!devices.length) return '';
  const count =
    row.devicesTruncated || devices.length < row.deviceCount
      ? `${consoleNumber(devices.length)} of ${consoleNumber(row.deviceCount)}`
      : consoleNumber(devices.length);
  return `<details><summary>Waiting devices (${esc(count)})</summary><div class="table-wrap"><table><thead><tr><th scope="col">Device ID</th><th scope="col">Waiting since</th></tr></thead><tbody>${devices.map((device) => `<tr><td class="mono">${esc(device.deviceId)}</td><td>${esc(date(device.since))}</td></tr>`).join('')}</tbody></table></div></details>`;
}
const canReviewContentRefresh = () =>
  ['admin', 'operator'].includes(currentUser.role) && state.contentRefresh?.mode !== 'off';
/** An Intune app keeps its architecture, so no rebuild of a changed profile can reach it. */
function contentOtherArchitecture(row, app = 'This app') {
  const published = publicationArchitecture(row.publicationId),
    wanted = state.recipe?.find((recipe) => recipe.id === row.recipeId)?.architecture;
  return published && wanted && published !== wanted
    ? `${app} is ${published}. The profile now builds ${wanted}, which needs its own Intune app.`
    : '';
}
const contentRefreshTarget = (row) => row.expectedBuildId || row.recipeId + '@' + row.version;
/** Nobody builds this package until a person queues it. */
const contentPackageMissing = (row) => !row.expectedBuildId && row.rebuild !== 'scheduled';
/** The publications that a package of the profile can reach. */
const contentRefreshable = (rows) =>
  rows.filter(
    (row) => row.state === 'behind' && row.delivering !== false && !contentOtherArchitecture(row),
  );
function contentRefreshTargetButton(row, { application = false, inTable = false } = {}) {
  const subject = `${row.application} ${row.version}`;
  const job = row.rebuild === 'scheduled' && row.rebuildJobId;
  const [label, action] = job
    ? ['Open job', `data-rebuild-job="${esc(job)}"`]
    : row.expectedBuildId
      ? ['Review refresh', `data-content-refresh-build="${esc(row.expectedBuildId)}"`]
      : [
          application ? 'Rebuild' : 'Build package',
          `data-content-refresh-rebuild="${esc(row.recipeId)}" data-content-refresh-version="${esc(row.version)}"`,
        ];
  return `<button type="button" ${action}${inTable ? ` class="subtle" aria-label="${esc(label + ' for ' + subject)}"` : ''}>${label}${inTable ? '' : application ? ' ' + esc(row.version) : ' · ' + esc(subject)}</button>`;
}
function contentRefreshActionsMarkup(behind, application = false) {
  if (!canReviewContentRefresh()) return '';
  const targets = new Map(
    contentRefreshable(behind).map((row) => [contentRefreshTarget(row), row]),
  );
  const controls = [...targets.values()]
    .map((row) => contentRefreshTargetButton(row, { application }))
    .join('');
  return application ? controls : `<div class="actions">${controls}</div>`;
}
function contentRefreshBulkActions(behind, recipeId) {
  if (!canReviewContentRefresh()) return '';
  behind = contentRefreshable(behind);
  const rebuild = behind.some((row) => contentPackageMissing(row) && row.publicationId)
    ? `<button type="button" data-stale-rebuilds="${esc(recipeId)}">Queue stale rebuilds</button>`
    : '';
  const review =
    new Set(behind.map((row) => row.expectedBuildId).filter(Boolean)).size > 1
      ? '<button id="content-refresh-bulk" class="primary">Review and publish</button>'
      : '';
  return rebuild || review ? `<div class="actions">${rebuild}${review}</div>` : '';
}
function contentRefreshOperationsMarkup(recipeId, compact = false) {
  // The application overview shows only refreshes that are still running or need a decision;
  // finished ones stay listed under Update health with their finish time.
  const operations = (state.contentRefreshOperations || [])
    .filter((row) => !recipeId || row.recipeId === recipeId)
    .filter((row) => !compact || !['completed', 'cancelled'].includes(row.status))
    .slice(0, 10);
  if (!operations.length) return '';
  const rows = operations
    .map((operation) => {
      const completed = consoleNumber(
        operation.publications.filter((row) => row.status === 'succeeded').length,
      );
      const finished = operation.finishedAt ? workspaceRelativeTime(operation.finishedAt) : '';
      return `<div class="content-progress-row"><p>${compact ? '' : esc(operation.application) + ' · '}${esc(operation.version)} · ${esc(operation.status === 'partial' ? 'Needs attention' : consoleLabel(operation.status))}${finished ? ' ' + esc(finished) : ''} · ${completed} of ${consoleCount(operation.publications.length, 'publication', 'publications')} completed</p><button data-content-refresh-operation="${esc(operation.id)}">Review progress</button></div>`;
    })
    .join('');
  return compact
    ? rows
    : `<section class="panel"><h3>Content refresh progress</h3>${rows}</section>`;
}
function contentAssessmentCoverage(recipeId) {
  const coverage = (state.contentRefresh?.coverage || []).filter(
    (row) => !recipeId || row.recipeId === recipeId,
  );
  return {
    known: !!state.contentRefresh?.coverage,
    publications: coverage.reduce((sum, row) => sum + row.publications, 0),
    assessed: coverage.reduce((sum, row) => sum + row.assessed, 0),
    awaitingAssessment: coverage.reduce((sum, row) => sum + row.awaitingAssessment, 0),
  };
}
function contentAssessmentProgress(coverage) {
  return coverage.known
    ? `${consoleNumber(coverage.assessed)} published version${coverage.assessed === 1 ? '' : 's'} compared · ${consoleNumber(coverage.awaitingAssessment)} awaiting comparison.`
    : 'Published versions have not been compared with the current catalogue yet.';
}
function contentRebuildFact({ rebuild, rebuildJobId: job }) {
  return {
    ready: 'Rebuilt, ready for review',
    scheduled: job ? 'Being rebuilt' : 'Rebuilds at the next scheduled update check',
    manual: job
      ? `Rebuild needed. <button type="button" class="subtle" data-rebuild-job="${esc(job)}">The last build failed</button>`
      : 'Rebuild needed',
  }[rebuild];
}
function contentRefreshMarkup(recipeId) {
  const data = state.contentRefresh;
  const rows = (data?.rows || []).filter((row) => !recipeId || row.recipeId === recipeId);
  const behind = rows.filter((row) => row.state === 'behind' && row.delivering !== false);
  const inactive = rows.filter((row) => row.state !== 'current' && row.delivering === false);
  const unknown = rows.filter((row) => row.state === 'unknown' && row.delivering !== false);
  const plans = (data?.policy || []).filter(
    (plan) =>
      (!recipeId || plan.recipeId === recipeId) &&
      !['completed', 'cancelled'].includes(plan.status),
  );
  const coverage = contentAssessmentCoverage(recipeId);
  const current =
    coverage.known &&
    coverage.publications > 0 &&
    rows.length === coverage.publications &&
    rows.every((row) => row.state === 'current');
  const mode =
    { off: 'Off', 'approve-first': 'Review before refresh', automatic: 'Automatic' }[
      data?.mode || 'approve-first'
    ] || consoleLabel(data?.mode);
  const status = [
    coverage.known
      ? `${consoleNumber(coverage.assessed)} compared · ${consoleNumber(coverage.awaitingAssessment)} awaiting comparison`
      : 'Published versions have not been compared yet',
    `${consoleCount(behind.length, 'publication')} across ${consoleCount(new Set(behind.map((row) => row.recipeId)).size, 'application')} behind`,
    unknown.length ? `${consoleNumber(unknown.length)} unknown` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    `<section class="panel content-refresh-panel"><div class="panel-title"><div class="content-refresh-heading"><h2>Published content behind the catalogue</h2><span class="status-chip neutral">${esc(mode)}</span></div>${contentRefreshBulkActions(behind, recipeId)}</div><p role="status">${esc(status)}${current ? '. Published behaviour matches the current catalogue and generator.' : ''}</p><p class="muted">Compared with the current catalogue and generator for the same application version. Since means when the difference was first observed locally.</p>${behind.length || unknown.length || plans.length ? contentRefreshTable([...behind, ...unknown], plans) : '<p>No stale publications have been identified. Publications still awaiting assessment are not confirmed current.</p>'}</section>` +
    (inactive.length
      ? `<details class="panel"><summary>Not delivered to devices; no refresh needed.</summary>${contentRefreshTable(inactive)}</details>`
      : '') +
    contentRefreshOperationsMarkup(recipeId)
  );
}
const contentRefreshPlanKey = (row) =>
  JSON.stringify([row.recipeId, row.version, row.expectedBuildKey]);
function contentRefreshDecision(plan) {
  if (!plan) return '—';
  const label = plan.status === 'review' ? 'Review and approve' : consoleLabel(plan.status);
  const reason = plan.status === 'review' ? '' : plan.reason;
  return `${esc(label)}${reason ? `<small>${esc(reason)}</small>` : ''}${plan.buildJobId ? `<small>Build job: ${esc(plan.buildJobId)}</small>` : ''}`;
}
function contentRefreshTable(rows, plans = null) {
  const reason = (row) => row.reasons.map(consoleLabel).join(', ') || 'Unknown';
  const commonReason =
    rows.length > 1 && rows.every((row) => reason(row) === reason(rows[0])) ? reason(rows[0]) : '';
  const commonChange =
    rows.length > 1 &&
    rows.every(
      (row) => row.changed === rows[0].changed && !(row.unknown.length && row.state === 'behind'),
    )
      ? rows[0].changed
      : '';
  const shared = [commonReason, commonChange].filter(Boolean).join(' · ');
  const byKey = new Map((plans || []).map((plan) => [contentRefreshPlanKey(plan), plan]));
  const showActions =
    plans && canReviewContentRefresh() && rows.some((row) => row.state === 'behind');
  const usedTargets = new Set();
  const cells = (row, plan) => {
    const target = contentRefreshTarget(row),
      other = contentOtherArchitecture(row);
    const action =
      showActions && row.state === 'behind' && !other && !usedTargets.has(target)
        ? contentRefreshTargetButton(row, { inTable: true })
        : '';
    if (action) usedTargets.add(target);
    return `<tr><td><a href="${applicationHref(row.recipeId)}">${esc(row.application)}</a><small>${esc(row.version)}</small></td><td>${row.kind ? esc(consoleLabel(row.kind)) : '—'}${other ? `<small>${esc(other)}</small>` : ''}</td>${commonReason ? '' : `<td>${row.reasons ? esc(reason(row)) : '—'}</td>`}${commonChange ? '' : `<td>${esc(row.changed || '—')}${row.unknown?.length && row.state === 'behind' ? '<small>Some package evidence is unavailable.</small>' : ''}</td>`}<td>${row.since ? esc(date(row.since)) : '—'}</td>${plans ? `<td>${row.rebuild && !other ? contentRebuildFact(row) : contentRefreshDecision(other && plan?.status === 'review' ? null : plan)}</td>` : ''}${showActions ? `<td class="content-refresh-row-action">${action}</td>` : ''}</tr>`;
  };
  const rendered = rows.map((row) => cells(row, byKey.get(contentRefreshPlanKey(row))));
  for (const row of rows) byKey.delete(contentRefreshPlanKey(row));
  for (const plan of byKey.values()) rendered.push(cells(plan, plan));
  return `${shared ? `<p class="content-refresh-shared"><strong>Change across these publications</strong> · ${esc(shared)}</p>` : ''}<div class="table-scroll"><table class="content-refresh-table"><thead><tr><th>Application</th><th>Publication</th>${commonReason ? '' : '<th>Reason</th>'}${commonChange ? '' : '<th>What changed</th>'}<th>Since</th>${plans ? '<th>Decision</th>' : ''}${showActions ? '<th class="content-refresh-row-action">Actions</th>' : ''}</tr></thead><tbody>${rendered.join('')}</tbody></table></div>`;
}
function applicationContentStatus(recipeId) {
  const rows = (state.contentRefresh?.rows || []).filter((row) => row.recipeId === recipeId);
  const behind = rows.filter((row) => row.state === 'behind' && row.delivering !== false);
  const unknown = rows.filter((row) => row.state === 'unknown' && row.delivering !== false);
  const coverage = contentAssessmentCoverage(recipeId);
  const progress = contentRefreshOperationsMarkup(recipeId, true);
  if (coverage.known && coverage.publications === 0 && !progress) return '';
  const reasonLabels = {
    detection: 'installation detection changed',
    requirement: 'deployment requirements changed',
    commands: 'install or uninstall commands changed',
    payload: 'installer files changed',
    cosmetic: 'presentation changed',
  };
  const reasons = [...new Set(behind.flatMap((row) => row.reasons))].map(
    (reason) => reasonLabels[reason] || 'package content changed',
  );
  const current =
    coverage.known &&
    coverage.publications > 0 &&
    rows.length === coverage.publications &&
    rows.every((row) => row.state === 'current');
  const rebuildable = contentRefreshable(behind);
  const next = [
    rebuildable.length &&
      (rebuildable.every((row) => row.expectedBuildId)
        ? 'Review the refresh to deliver the current package.'
        : rebuildable.some(contentPackageMissing)
          ? 'Rebuild to deliver the current package.'
          : 'The current package is built automatically. You then review and publish it.'),
    ...new Set(behind.map((row) => contentOtherArchitecture(row))),
  ].filter(Boolean);
  const text = behind.length
    ? // The version can be current while its package predates a catalogue or generator change.
      `${consoleCount(behind.length, 'published version')} ${behind.length === 1 ? 'was' : 'were'} packaged with earlier rules${reasons.length ? ': ' + reasons.join(' and ') : ''}. ${next.join(' ')}`
    : current
      ? `${consoleCount(coverage.assessed, 'published version')} ${coverage.assessed === 1 ? 'matches' : 'match'} the current catalogue and generator.`
      : unknown.length
        ? `${consoleCount(unknown.length, 'published version')} ${unknown.length === 1 ? 'has' : 'have'} content that could not be compared with the current catalogue.`
        : !coverage.known || coverage.awaitingAssessment > 0
          ? coverage.known
            ? `${consoleNumber(coverage.awaitingAssessment)} of ${consoleCount(coverage.publications, 'published version')} ${coverage.awaitingAssessment === 1 ? 'is' : 'are'} awaiting comparison.`
            : 'Published versions have not been compared with the current catalogue yet.'
          : 'No stale delivering publications have been identified.';
  const actions = contentRefreshActionsMarkup(behind, true);
  const status =
    coverage.known && coverage.publications === 0
      ? ''
      : `<div class="content-progress-row"><p role="status">${esc(text)}${coverage.awaitingAssessment && behind.length ? ` ${consoleCount(coverage.awaitingAssessment, 'other version')} awaiting comparison.` : ''}</p><div class="actions"><a href="#update-health/content">Review published content</a>${actions}</div></div>`;
  return `<section class="application-content-status" aria-label="Published content">${status}${progress}</section>`;
}
function updateHealthIssueNextStep(issue) {
  if (issue.status === 'resolved') return 'Review resolved evidence';
  if (issue.class === 'waiting') return 'Review running-application setting';
  if (issue.status === 'open' && issue.deviceCount === 0)
    return issue.evidenceStale ? 'Collect fresh device reports' : 'Await recovery confirmation';
  if (issue.class === 'no-signed-in-user') return 'Sign in to Windows with a work account';
  if (issue.class === 'reaches-no-device') return issue.profileRemedy || 'Review profile settings';
  return updateHealthNext[issue.recommendation] || 'Review raw evidence';
}
function updateHealthResolution(issue) {
  const labels = {
    replaced: 'Replaced',
    'not-assigned': 'Not assigned',
    'updates-paused': 'Automatic updates paused',
  };
  return labels[issue.resolutionReason] || issue.resolutionReason || 'Resolution unavailable';
}
function updateHealthIssueWaiting(issue) {
  if (issue.status === 'resolved')
    return `${esc(date(issue.resolvedAt))}<small>${esc(updateHealthResolution(issue))}</small>`;
  if (issue.status === 'open' && issue.deviceCount === 0) {
    const until = Date.parse(issue.lastSeenAt) + 86400000;
    return `Recovery hold<small>${Number.isFinite(until) ? `Until ${esc(date(new Date(until).toISOString()))}` : 'Waiting for fresh evidence'}</small>`;
  }
  return updateHealthAge(
    issue.class === 'waiting' ? issue.waitingSince || issue.firstSeenAt : issue.firstSeenAt,
  );
}
function updateHealthIssuesMarkup(data) {
  const issues = data.issues
    .filter((issue) =>
      updateHealthIssueFilter === 'decision'
        ? issue.status === 'open' && issue.fixStatus === 'proposed'
        : issue.status === updateHealthIssueFilter,
    )
    .sort(
      (a, b) =>
        String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)) || b.deviceCount - a.deviceCount,
    );
  const stale = issues.some((issue) => issue.evidenceStale);
  const filters = [
    ['open', 'Open'],
    ['decision', 'Needs a decision'],
    ['dismissed', 'Dismissed'],
    ['resolved', 'Resolved'],
  ];
  const counts = data.counts || {};
  const emptyStates = {
    open: [
      'No failing updates in the latest reports',
      'Review dismissed or resolved issues for history. Incomplete reports cannot confirm recovery.',
    ],
    decision: [
      'No fixes need a decision',
      'Review Open issues for evidence and the next step. Approved fixes remain there while they run.',
    ],
    dismissed: [
      'No dismissed issues',
      'Dismiss an open issue to hide its attention until the failure changes.',
    ],
    resolved: [
      'No resolved issues yet',
      'Recovery needs a complete, fresh report and 24 hours since the last failure sighting. Applied fixes remain open until recovery is observed.',
    ],
  };
  const noDirectory = !state.tenant.directoryId;
  const noPublications =
    state.publication &&
    !state.publication.some(
      (publication) => publication.recipeId && publication.appId && !publication.deletedAt,
    );
  const message = noDirectory
    ? [
        'Connect a customer directory',
        'An administrator must connect this customer to Intune before Update health can collect evidence.',
      ]
    : updateHealthIssueFilter === 'open' && noPublications
      ? [
          'No published applications to evaluate',
          'Publish an application from this platform, then collect its device reports in Deployment reporting.',
        ]
      : data.issues.length
        ? emptyStates[updateHealthIssueFilter]
        : [
            'No failing updates in the latest reports',
            'Incomplete reports cannot confirm recovery.',
          ];
  return `${data.waiting?.length ? updateHealthWaitingMarkup(data.waiting) : ''}${data.issues.length ? `<div class="update-health-filter"><label>Issue status <select id="uh-issue-filter">${filters.map(([value, label]) => `<option value="${value}" ${updateHealthIssueFilter === value ? 'selected' : ''}>${label} (${esc(consoleNumber(counts[value] ?? data.issues.filter((issue) => (value === 'decision' ? issue.status === 'open' && issue.fixStatus === 'proposed' : issue.status === value)).length))})</option>`).join('')}</select></label></div>` : ''}${stale ? '<p class="update-health-notice" role="status">Evidence is older than 24 hours or the device collection is incomplete. Collect fresh device reports; recovery needs a usable collection with no failures and 24 hours since the last failure sighting.</p>' : ''}${issues.length && !noDirectory ? `<div class="table-scroll" role="region" aria-label="Update health issues" tabindex="0"><table class="update-health-table"><thead><tr><th>Application / version</th><th>Devices</th><th>Class</th><th>${updateHealthIssueFilter === 'resolved' ? 'Resolved' : 'Waiting'}</th><th>Evidence age</th><th>Next step</th><th class="row-action-heading">Actions</th></tr></thead><tbody>${issues.map((issue) => `<tr data-uh-row="${esc(issue.id)}"><td><strong>${esc(issue.application)}</strong><small class="mono">${esc(issue.version)}</small>${issue.status === 'dismissed' ? '<small>Dismissed until failure changes</small>' : ''}</td><td>${esc(consoleNumber(issue.deviceCount))}<small>of ${esc(consoleNumber(issue.reportingDeviceCount))} reporting</small></td><td><span class="update-health-class" data-class="${esc(issue.class)}">${esc(issue.classTitle)}</span>${issue.classLabel && issue.classTitle !== issue.classLabel ? `<small>${esc(issue.classLabel)}</small>` : ''}</td><td>${updateHealthIssueWaiting(issue)}</td><td>${updateHealthAge(issue.evidenceAt)}<small>Intune report${issue.deviceReported ? ' · Device report' : ''}${issue.evidenceStale ? ' · Stale / incomplete' : ''}</small></td><td>${esc(updateHealthIssueNextStep(issue))}${issue.fixStatus ? `<small>${esc(updateHealthFixLabels[issue.fixStatus] || 'Fix status unavailable')}</small>` : ''}${issue.fixIneffective ? '<small>The fix did not resolve the failures</small>' : ''}${issue.resolvedAfterFix ? '<small><span class="update-health-status">Resolved after fix</span></small>' : ''}</td><td><button type="button" class="subtle" aria-label="Review issue for ${esc(issue.application)} ${esc(issue.version)}" data-uh-issue="${esc(issue.id)}">Review</button></td></tr>`).join('')}</tbody></table></div>` : empty(message[0], message[1])}`;
}
function updateHealthWaitingMarkup(rows) {
  const waiting = (row) => {
    const elapsed = waitedFor(row.since);
    return elapsed ? 'Up to ' + elapsed : 'Duration unavailable';
  };
  return `<section class="panel update-health-waiting"><h2>Updates waiting</h2><p>Updates wait while an application is open or a protective condition is unmet. The device package log gives the reason. Issues appear after the waiting alert threshold.</p><div class="table-scroll"><table class="update-health-waiting-table" aria-label="Updates waiting" data-sort="off"><thead><tr><th scope="col">Application</th><th scope="col">Devices</th><th scope="col">Waiting</th></tr></thead><tbody>${rows.map((row) => `<tr><td><div class="update-health-waiting-app"><strong>${esc(row.application)}</strong>${updateHealthWaitingDevices(row)}</div></td><td>${consoleNumber(row.deviceCount)}</td><td>${esc(waiting(row))}${row.evidenceStale ? '<small>Evidence needs refresh</small>' : ''}</td></tr>`).join('')}</tbody></table></div><a href="#settings/package-defaults" data-running-app-setting>Review running-application setting</a></section>`;
}
function updateHealthScriptsTabStatus(state) {
  const tones = {
    active: 'good',
    blocked: 'warning',
    'needs-permission': 'warning',
    pending: 'warning',
    error: 'error',
  };
  return `<span class="status-chip update-health-tab-status ${tones[state] || 'neutral'}">Update health scripts · ${esc(updateHealthStateLabels[state] || 'Waiting for status')}</span>`;
}
function updateHealthView() {
  const data = updateHealthScope === updateHealthKey() ? updateHealthData : null;
  return (
    title(
      '',
      'Update health',
      'Update failures and waiting devices from saved Intune reports. Review evidence before choosing the next step.',
      typeof adminChecked === 'function'
        ? adminChecked(
            data ? updateHealthCheckedAt : '',
            '<button id="uh-refresh" type="button" class="link-button">Refresh</button>',
          )
        : '<button id="uh-refresh" type="button">Refresh</button>',
    ) +
    `<section class="update-health-page"><div class="update-health-heading update-health-tabs"><div class="report-tabs" role="tablist" aria-label="Update health sections">${[
      ['issues', 'Issues'],
      ['content', 'Published content'],
      ['settings', 'Settings'],
    ]
      .map(
        ([key, label]) =>
          `<button type="button" id="uh-tab-${key}" data-uh-tab="${key}" role="tab" aria-controls="uh-panel" aria-selected="${updateHealthTab === key}" tabindex="${updateHealthTab === key ? 0 : -1}">${label}</button>`,
      )
      .join(
        '',
      )}</div>${updateHealthTab === 'settings' ? '' : updateHealthScriptsTabStatus(data?.remediation?.state)}</div>${updateHealthErrorScope === updateHealthKey() && updateHealthError ? `<p role="alert" class="error-text">${esc(updateHealthError)}</p>` : ''}<div id="uh-panel" role="tabpanel" aria-labelledby="uh-tab-${updateHealthTab}">${updateHealthTab === 'content' ? contentRefreshMarkup() : data ? (updateHealthTab === 'settings' ? updateHealthSettingsMarkup(data) : updateHealthIssuesMarkup(data)) : updateHealthErrorScope === updateHealthKey() && updateHealthError ? empty('Update health is unavailable', 'Use Refresh to try again. If it still fails, review the customer connection.') : !state.tenant.directoryId ? empty('Connect a customer directory', 'An administrator must connect this customer to Intune before Update health can collect evidence.') : '<p role="status" class="panel">Loading Update health. If this does not finish, use Refresh and review the customer connection.</p>'}</div></section>`
  );
}
async function loadUpdateHealth() {
  const key = updateHealthKey(),
    scope = tenantId,
    admin = currentUser.role === 'admin';
  if (updateHealthLoading === key) return;
  updateHealthLoading = key;
  updateHealthError = '';
  try {
    const [data, defaults, content, operations] = await Promise.all([
      api(`/tenants/${scope}/update-health`),
      admin ? api('/update-health/defaults') : Promise.resolve(null),
      api(`/tenants/${scope}/content-refresh`),
      api(`/tenants/${scope}/content-refresh/operations`),
    ]);
    if (key !== updateHealthKey()) return;
    updateHealthData = data;
    updateHealthDefaults = defaults;
    state.contentRefresh = content;
    state.contentRefreshOperations = operations;
    updateHealthScope = key;
    updateHealthCheckedAt = new Date().toISOString();
  } catch (error) {
    if (key === updateHealthKey())
      updateHealthError = updateHealthRequestError(error, 'Update health could not be loaded.');
    if (key === updateHealthKey()) updateHealthErrorScope = key;
  } finally {
    if (updateHealthLoading === key) updateHealthLoading = '';
    if (key === updateHealthKey() && page === 'update-health') render();
  }
}
function bindUpdateHealth() {
  if (page !== 'update-health') return;
  if (
    updateHealthScope !== updateHealthKey() &&
    updateHealthLoading !== updateHealthKey() &&
    (!updateHealthError || updateHealthErrorScope !== updateHealthKey())
  )
    perform(loadUpdateHealth);
  if ($('#uh-refresh')) $('#uh-refresh').onclick = () => perform(loadUpdateHealth);
  bindRemediationStatus();
  if (typeof bindRunningAppNotice === 'function') bindRunningAppNotice();
  document.querySelectorAll('[data-uh-tab]').forEach((button) => {
    const select = (tab) => {
      updateHealthTab = tab;
      setConsoleTab('update-health/' + tab);
      render();
      $('#uh-tab-' + tab)?.focus();
    };
    /** @type {HTMLButtonElement} */ (button).onclick = () =>
      select(/** @type {HTMLElement} */ (button).dataset.uhTab);
    /** @type {HTMLButtonElement} */ (button).onkeydown = (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const tabs = ['issues', 'content', 'settings'];
      select(
        event.key === 'Home'
          ? tabs[0]
          : event.key === 'End'
            ? tabs.at(-1)
            : tabs[
                (tabs.indexOf(updateHealthTab) +
                  (event.key === 'ArrowRight' ? 1 : -1) +
                  tabs.length) %
                  tabs.length
              ],
      );
    };
  });
  document.querySelectorAll('[data-uh-row]').forEach((row) => {
    /** @type {HTMLElement} */ (row).onclick = (event) => {
      if (!(/** @type {HTMLElement} */ (event.target).closest('button')))
        perform(() => updateHealthIssueDrawer(/** @type {HTMLElement} */ (row).dataset.uhRow));
    };
  });
  document.querySelectorAll('[data-uh-issue]').forEach((button) => {
    /** @type {HTMLButtonElement} */ (button).onclick = () =>
      perform(() => updateHealthIssueDrawer(/** @type {HTMLElement} */ (button).dataset.uhIssue));
  });
  document
    .querySelectorAll('[data-uh-settings]')
    .forEach((node) => bindUpdateHealthSettingsForm(/** @type {HTMLFormElement} */ (node)));
  const filter = /** @type {HTMLSelectElement} */ ($('#uh-issue-filter'));
  if (filter)
    filter.onchange = () => {
      updateHealthIssueFilter = filter.value;
      render();
      $('#uh-issue-filter')?.focus();
    };
}
function updateHealthRequestError(error, message) {
  if (error.status === 409)
    return 'The customer, settings or evidence changed. Refresh Update health and review the current state before trying again.';
  if ([401, 403].includes(error.status))
    return 'Access could not be verified. Review your customer access and the Intune permissions, then try again.';
  return (
    message +
    ' Refresh Update health and try again; if it still fails, review the customer connection.'
  );
}
const updateHealthFixLabels = {
  proposed: 'Needs a decision',
  approved: 'Approved',
  waiting: 'Waiting',
  building: 'Building',
  publishing: 'Publishing',
  applied: 'Fix applied',
  failed: 'Fix failed',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
  expired: 'Expired',
  superseded: 'Superseded',
};
const updateHealthFixReasons = {
  'Finish the current deployment or rollout before updating this package.':
    'Finish the current deployment or rollout before updating this package.',
  'Another task for this application needs to finish first.':
    'Another task for this application needs to finish first.',
  'Application content is being edited.':
    'Wait for the application content edit to finish, then refresh Update health.',
  'workflow-off': 'Fixes are off for this customer.',
  'directory-changed': 'The customer directory changed. Reload Update health.',
  'issue-not-open': 'The issue is no longer open.',
  'no-current-failures':
    'The latest report has no current failures. Wait for the recovery observation period.',
  'evidence-stale': 'A complete Intune device report younger than 24 hours is required.',
  'class-not-repairable': 'This failure class needs its recommended next step.',
  'publication-unavailable': 'An active publication with a saved package is required.',
  'recipe-unavailable': 'The application profile is no longer available.',
  'published-build-unavailable':
    'The published package’s build key is unavailable. Review its package history.',
  'architecture-changed':
    'The profile now builds another architecture, which needs its own Intune app.',
  'release-unavailable': 'Check the current application release first.',
  'release-check-required':
    'The normal release check must finish before reviewing a same-version repair.',
  'newer-version-available': 'A newer version is available; the update policy delivers it.',
  'issue-version-changed': 'The publication version changed. Review its current update issue.',
  'package-current': 'The published package is already current.',
  'class-requires-review': 'Only detection failures may be approved automatically.',
  'policy-requires-approval':
    'This application’s update policy requires a person to approve publication.',
  'updates-paused': 'Automatic updates are paused for this application.',
  'recent-fix-applied':
    'A fix for this application and failure was applied in the last seven days.',
  'fix-ineffective':
    'The earlier fix did not resolve these failures. A person must review another proposal.',
  'workflow-requires-approval': 'The customer now requires approval before a fix starts.',
  'proposal-expired': 'No decision was made within fourteen days.',
  'approval-expired': 'The fix did not proceed within seven days of approval.',
  'issue-changed': 'The failure changed or the issue is no longer open.',
  'published-detection-behind':
    'The published detection predates the current catalogue. Review the refresh under Published content instead.',
  'customer-disconnected': 'Reconnect this customer before the fix can proceed.',
  'unsupported-fix-plan': 'The saved fix plan is unsupported. Review a new proposal.',
  'publication-changed': 'The publication changed after review. Review a new proposal.',
  'published-build-changed': 'The published package changed after review.',
  'package-inputs-changed': 'Packaging inputs changed after review. Review a new proposal.',
  'package-plan-changed': 'The package plan changed after review. Review a new proposal.',
  'publication-review-changed': 'The publication review changed. Review a new proposal.',
  'rebuild-produced-no-change':
    'The rebuilt package matches the published package; no repair was published.',
  'build-job-unavailable': 'The saved build job is unavailable.',
  'publish-job-unavailable': 'The saved publish job is unavailable.',
  'build-result-unavailable': 'The build did not produce the reviewed application version.',
};
/** The approval deadline to show: the server's effective one, which excludes time spent waiting for an operator or the customer. */
const updateHealthFixDeadline = (fix) => fix.effectiveExpiresAt ?? fix.expiresAt;
const updateHealthFixPausedClauses = {
  'updates-paused': 'paused while updates are paused',
  'customer-disconnected': 'paused while the customer is disconnected',
};
/** The server pauses the approval clock for at most 14 days per fix; after that the deadline no longer moves. */
// The server credits nothing until it has recorded when the wait started.
const updateHealthFixClockPaused = (fix) =>
  (fix.operatorWaitCreditMs || 0) + (Date.now() - Date.parse(fix.operatorWaitStartedAt ?? '')) <
  14 * 86400000;
const updateHealthFixReason = (reason) =>
  updateHealthFixReasons[reason] ||
  'The fix could not proceed. Review its build or publication job and refresh Update health before trying again.';
/** @param {BrowserUpdateHealthIssueDetail} issue */
function updateHealthFixMarkup(issue) {
  if (issue.class === 'no-signed-in-user' || issue.class === 'reaches-no-device') return '';
  if (issue.class === 'waiting')
    return `<section class="update-health-fix"><h3>Update waiting</h3><p>${esc(issue.application)}: ${consoleCount(issue.deviceCount, 'device', 'devices')} waiting for up to ${consoleCount(issue.waitingDays || 0, 'day')}. The application is open, or a protective condition is not met; the package log on the device names the reason. Asking again is automatic at the next evaluation. An administrator can change the policy or explicitly allow closing after reviewing the data-loss warning.</p><a href="#settings/package-defaults" data-running-app-setting>Open running-application setting</a></section>`;
  const otherArchitecture =
    issue.contentRefresh && contentOtherArchitecture(issue.contentRefresh, 'That app');
  if (otherArchitecture)
    return `<section class="update-health-fix"><h3>Published detection behind the catalogue</h3><p>The published detection of ${esc(issue.contentRefresh.publicationId === issue.publicationId ? 'this app' : 'another app of this version' + (issue.contentRefresh.kind ? ` (${issue.contentRefresh.kind})` : ''))} predates the current catalogue. ${esc(otherArchitecture)} A refresh cannot change it.</p></section>`;
  if (issue.contentRefresh)
    return `<section class="update-health-fix"><h3>Published detection behind the catalogue</h3><p>The ${esc(issue.contentRefresh.kind ? issue.contentRefresh.kind + ' ' : '')}published detection predates the current catalogue; refreshing the content is expected to fix this.</p>${contentRefreshActionsMarkup([issue.contentRefresh])}<p class="muted">Review the same-version refresh for every stale publication of this application. Device outcomes still need fresh reports.</p></section>`;
  const fix = issue.fix,
    eligibility = issue.eligibility;
  const write = ['admin', 'operator'].includes(currentUser.role);
  const action = (key, label, primary = false) =>
    `<button type="button" data-uh-fix-action="${key}" ${primary ? 'class="primary"' : ''}>${label}</button>`;
  const again =
    write && issue.status === 'open' && eligibility?.eligible
      ? action('propose', fix ? 'Propose again' : 'Propose fix', true)
      : '';
  const measurement = issue.fixIneffective
    ? '<p class="update-health-notice">The fix did not resolve the failures. The same failure is still open seven days after application; automatic fixes are blocked for this issue.</p>'
    : issue.resolvedAfterFix
      ? '<p>Failures resolved after the fix. Intune reports confirm recovery; they do not prove what caused it.</p>'
      : '';
  if (!fix)
    return `<section class="update-health-fix"><h3>Fix</h3>${measurement}<p>${eligibility?.eligible ? 'A same-version package revision is available for review.' : esc(updateHealthFixReason(eligibility?.reason))}</p>${again}<p id="uh-fix-error" role="alert" class="error-text"></p></section>`;
  const status = fix.status;
  const current =
    fix.issueFingerprint === issue.fingerprint && fix.directoryId === issue.directoryId;
  const evidence = `<p class="muted">Intune report · ${updateHealthAge(fix.evidenceAt)} old · Collected ${esc(date(fix.evidenceAt))}</p>`;
  const plan = `<dl class="update-health-facts"><dt>What changes</dt><dd>${esc(fix.plan.changes)}</dd><dt>What stays</dt><dd>${esc(fix.plan.preserves)}</dd><dt>Version</dt><dd class="mono">${esc(fix.plan.version)}</dd></dl>`;
  const stages = `<ol class="update-health-fix-stages">${fix.plan.steps
    .map((step) => {
      const jobId = step === 'rebuild' ? fix.buildJobId : fix.publishJobId;
      const done = step === 'rebuild' ? !!fix.buildId : status === 'applied';
      return `<li><span>${step === 'rebuild' ? 'Rebuild package' : 'Publish content revision'} · ${done ? 'Complete' : jobId ? (status === 'failed' ? 'Needs attention' : 'Job queued / running') : 'Pending'}</span>${jobId ? `<button type="button" class="subtle" data-uh-fix-job="${esc(jobId)}">${step === 'rebuild' ? 'Build job' : 'Publish job'}</button>` : ''}</li>`;
    })
    .join('')}</ol>`;
  let content = '';
  if (!current)
    content =
      '<p>The failure or customer directory changed. Refresh to review its current fix.</p>';
  else if (status === 'proposed')
    content = `${plan}${fix.workflow === 'auto-apply' ? `<p class="update-health-notice">Auto-apply was selected, but a person must decide: ${esc(updateHealthFixReason(fix.autoReason))}</p>` : ''}<p>Decision due ${esc(date(updateHealthFixDeadline(fix)))}.</p>${write ? `${eligibility?.eligible ? action('approve', 'Approve fix', true) : `<p>${esc(updateHealthFixReason(eligibility?.reason))}</p>`}${action('reject', 'Reject')}` : '<p class="muted">An operator or administrator can decide this fix.</p>'}`;
  else if (['approved', 'waiting', 'building', 'publishing'].includes(status))
    content = `${plan}${stages}${fix.blockedReason ? `<p class="update-health-notice">${esc(updateHealthFixReason(fix.blockedReason))}</p>` : ''}<p>Approval expires ${esc(date(updateHealthFixDeadline(fix)))}${status === 'waiting' && updateHealthFixPausedClauses[fix.blockedReason] && updateHealthFixClockPaused(fix) ? `, ${esc(updateHealthFixPausedClauses[fix.blockedReason])}` : ''}.</p>${action('refresh', 'Refresh progress', true)}${write && ['approved', 'waiting'].includes(status) ? action('cancel', 'Cancel fix') : ''}`;
  else if (status === 'applied')
    content = `${stages}<p>${issue.status === 'open' ? 'Fix applied, waiting for devices to retry.' : 'The package revision was applied.'}</p><p class="muted">Applied ${esc(date(fix.appliedAt))}. Device recovery is measured from later Intune reports.</p>${again}`;
  else if (status === 'failed')
    content = `${stages}<p class="error-text">${esc(fix.error ? updateHealthFixReason(fix.error) : 'The fix could not complete.')}</p>${again}`;
  else
    content = `<p>${esc(updateHealthFixReason(fix.blockedReason || { rejected: 'An operator rejected this proposal.', cancelled: 'This fix was cancelled.', expired: 'This fix expired.', superseded: 'The issue changed; this proposal no longer applies.' }[status]))}</p>${again}`;
  return `<section class="update-health-fix"><div class="update-health-fix-heading"><h3>Fix</h3><span class="update-health-status">${esc(updateHealthFixLabels[status] || status)}</span>${fix.autoApproved ? '<span class="update-health-status">Approved automatically</span>' : ''}</div>${evidence}${measurement}${content}<p id="uh-fix-error" role="alert" class="error-text"></p>${['approved', 'waiting'].includes(status) ? '<a href="#builds/jobs" id="uh-fix-jobs-link" hidden>Open Job history</a>' : ''}</section>`;
}
let updateHealthFixSaving = '';
/** @param {BrowserUpdateHealthIssueDetail} issue
 * @param {string} action @param {HTMLButtonElement} button */
async function updateHealthFixAction(
  issue,
  action,
  button,
  key = updateHealthKey(),
  generation = updateHealthDrawerGeneration,
) {
  const alive = () =>
    key === updateHealthKey() &&
    generation === updateHealthDrawerGeneration &&
    button.isConnected &&
    $('#modal').open;
  if (!alive() || button.disabled || updateHealthFixSaving === key + ':' + generation) return;
  if (action === 'refresh') {
    await updateHealthIssueDrawer(issue.id);
    return;
  }
  if (!['operator', 'admin'].includes(currentUser.role)) return;
  const scope = tenantId,
    saving = key + ':' + generation;
  updateHealthFixSaving = saving;
  button.disabled = true;
  const buttons = /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-uh-fix-action]')
  );
  buttons.forEach((node) => {
    node.disabled = true;
  });
  try {
    const result = await api(
      action === 'propose'
        ? `/tenants/${scope}/update-health/issues/${encodeURIComponent(issue.id)}/fixes`
        : `/tenants/${scope}/update-health/fixes/${encodeURIComponent(issue.fix.id)}/${action}`,
      'POST',
      {
        expectedFingerprint: issue.fingerprint,
        expectedDirectoryId: issue.directoryId,
        ...(action === 'propose' ? {} : { expectedRevision: issue.fix.revision }),
      },
    );
    if (!alive()) return;
    // A fix whose publish already succeeded is recorded as applied; that is an outcome, not an error.
    toast(
      action === 'propose'
        ? 'Fix proposed.'
        : result?.status === 'applied' && result.message
          ? result.message
          : `Fix ${action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'cancelled'}.`,
    );
    await loadUpdateHealth();
    if (alive()) await updateHealthIssueDrawer(issue.id);
  } catch (error) {
    if (alive()) {
      // The server refuses Cancel while the fix's own package update runs and says where to cancel it.
      const running = action === 'cancel' && error.code === 'FIX_JOB_RUNNING';
      $('#uh-fix-error').textContent = running
        ? error.message
        : updateHealthRequestError(error, 'The fix action could not complete.');
      const link = $('#uh-fix-jobs-link');
      if (link) link.hidden = !running;
    }
  } finally {
    if (updateHealthFixSaving === saving) updateHealthFixSaving = '';
    buttons.forEach((node) => {
      if (node.isConnected) node.disabled = false;
    });
    if (button.isConnected) button.disabled = false;
  }
}
function updateHealthEvidenceMarkup(issue, write) {
  return `<section class="panel"><h3>Reported evidence</h3><p>${esc(consoleNumber(issue.deviceCount))} of ${consoleCount(issue.reportingDeviceCount, 'reporting device')} affected. This does not mean every assigned device.</p><dl class="update-health-facts"><dt>First seen</dt><dd>${esc(date(issue.firstSeenAt))}</dd><dt>Last seen</dt><dd>${esc(date(issue.lastSeenAt))}</dd><dt>Install context</dt><dd>${esc(consoleLabel(issue.installContext || 'unknown'))}</dd>${issue.packageMarkerExitCodes?.length ? `<dt>Package marker exit codes</dt><dd>${issue.packageMarkerExitCodes.map(esc).join(', ')}<small>Retained package reports; these do not establish the underlying cause.</small></dd>` : ''}</dl>${write && issue.samples.length ? `<p><a href="#troubleshooting" data-uh-support="${esc(issue.samples[0].deviceId)}">Prepare a structured Troubleshooting support-evidence request</a></p><p class="muted">Scoped offline evidence only. Nothing is collected remotely.</p>` : ''}</section>`;
}
const updateHealthOpensApplication = (issue) =>
  issue.profileChanged || (issue.contentRefresh && contentOtherArchitecture(issue.contentRefresh));
function updateHealthDrawerMarkup(issue) {
  const write = ['admin', 'operator'].includes(currentUser.role),
    classification = issue.classification,
    fixMarkup = updateHealthFixMarkup(issue),
    reachesNoDevice = issue.class === 'reaches-no-device',
    editProfile =
      issue.status === 'resolved'
        ? ''
        : updateHealthOpensApplication(issue)
          ? '<button id="uh-open-application" type="button">Open application</button>'
          : reachesNoDevice && write
            ? '<button id="uh-edit-profile" type="button">Edit profile</button>'
            : '';
  // Only HTTPS references from the validated catalogue become links.
  const sources = (classification?.sources || []).filter((url) => {
    try {
      return new URL(url).protocol === 'https:';
    } catch {
      return false;
    }
  });
  return `<section class="update-health-drawer"><h2 id="uh-issue-title" tabindex="-1">${esc(issue.classTitle)}</h2><p class="muted">${esc(state.tenant.name)} · Update health · ${esc(consoleLabel(issue.status))}</p><p>${esc(issue.application)} · <span class="mono">${esc(issue.version)}</span></p><p>${esc(classification?.explanation || 'No documented explanation is available for this raw code.')}</p><dl class="update-health-facts"><dt>Evidence</dt><dd>Intune report${issue.deviceReported ? ' · Device report' : ''} · ${esc(consoleLabel(classification?.confidence || 'unknown'))}<small> · Collected ${esc(date(issue.evidenceAt))}${issue.evidenceStale ? ' · Stale / incomplete' : ''}</small></dd>${issue.classLabel && issue.classTitle !== issue.classLabel ? `<dt>Failure class</dt><dd>${esc(issue.classLabel)}</dd>` : ''}<dt>Next step</dt><dd>${esc(updateHealthIssueNextStep(issue))}</dd><dt>Waiting since</dt><dd>${esc(date(issue.firstSeenAt))}</dd>${issue.status === 'resolved' ? `<dt>Resolved</dt><dd>${esc(date(issue.resolvedAt))} · ${esc(updateHealthResolution(issue))}</dd>` : ''}</dl>${updateHealthEvidenceMarkup(issue, write)}${
    issue.deviceReported
      ? `<section class="panel"><h3>Observed device-reported facts</h3><p>${consoleCount(issue.deviceReported.devices, 'device')} with failed markers · ${Object.entries(
          issue.deviceReported.classes,
        )
          .map(([name, count]) => `${esc(name)}: ${esc(consoleNumber(count))}`)
          .join(
            ', ',
          )}</p><p class="muted">Latest device report ${esc(date(issue.deviceReported.latestAt))} · ${esc(updateHealthAge(issue.deviceReported.latestAt))} old</p></section>`
      : ''
  }${issue.class === 'no-signed-in-user' || reachesNoDevice ? '' : `<details open><summary>Error codes (${consoleNumber(issue.codes.length)})</summary><p class="mono">${issue.codes.map(esc).join(', ')}</p></details>`}${issue.dormantFailedDevices > 0 ? `<p>${consoleCount(issue.dormantFailedDevices, 'more device')} last reported a failure more than 14 days ago.</p>` : ''}${fixMarkup}<details open><summary>Sample devices (${consoleNumber(issue.samples.length)}, at most 10)</summary><ul class="update-health-samples">${issue.samples.map((device) => `<li><a href="#reporting" data-uh-device="${esc(device.deviceId)}">${esc(device.deviceName || device.deviceId)}</a><small>Last report ${esc(date(device.reportedAt))}</small></li>`).join('')}</ul></details>${sources.length ? `<details><summary>Catalogue sources (${consoleNumber(sources.length)}) · ${esc(consoleLabel(classification.basis))}</summary><ul>${sources.map((url) => `<li><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(new URL(url).hostname + new URL(url).pathname)}</a></li>`).join('')}</ul></details>` : classification?.basis === 'factory' ? '<p>This code is defined by the packages this platform builds.</p>' : classification?.basis === 'client' ? `<p>FLYTIMP observed this code in the Intune Management Extension${classification.clientEvidence?.imeVersion ? ` (version ${esc(classification.clientEvidence.imeVersion)})` : ''}. The failure class is an interpretation of the reported condition.</p>` : ''}<p class="muted">${reachesNoDevice ? 'Dismissal also hides later versions with the same package target change.' : 'Dismissal hides attention until the class, version or codes change. Device-count changes keep the dismissal.'}</p><p id="uh-action-error" role="alert" class="error-text"></p><div class="dialog-footer"><button id="uh-close" type="button" ${fixMarkup.includes('class="primary"') ? '' : 'class="primary"'}>Close</button>${editProfile}${write && issue.status !== 'resolved' ? `<button id="uh-issue-action" type="button" class="subtle">${issue.status === 'dismissed' ? 'Reopen' : reachesNoDevice ? 'Dismiss until the package target changes' : 'Dismiss until the failure changes'}</button>` : ''}</div></section>`;
}
let updateHealthDrawerGeneration = 0;
function openUpdateHealthDrawer(titleText, message) {
  const dialog = $('#modal'),
    key = updateHealthKey(),
    opener = /** @type {HTMLElement} */ (document.activeElement),
    issueId = opener?.dataset.uhIssue;
  if (!dialog.open)
    dialog.addEventListener(
      'close',
      () => {
        if (key !== updateHealthKey() || page !== 'update-health') return;
        const target = opener?.isConnected
          ? opener
          : issueId
            ? [...document.querySelectorAll('[data-uh-issue]')].find(
                (node) => /** @type {HTMLElement} */ (node).dataset.uhIssue === issueId,
              )
            : $('#uh-view-scripts');
        /** @type {HTMLElement} */ (target || $('#uh-refresh'))?.focus();
      },
      { once: true },
    );
  modal(
    `<section class="update-health-drawer"><h2 id="uh-loading-title" tabindex="-1">${esc(titleText)}</h2><p role="status">${esc(message)}</p><div class="dialog-footer"><button id="uh-loading-close" type="button" class="primary">Close</button></div></section>`,
  );
  dialog.setAttribute('aria-labelledby', 'uh-loading-title');
  $('#uh-loading-close').onclick = closeModal;
  $('#uh-loading-title').focus();
}
function updateHealthDrawerError(error, titleText) {
  $('#modal-body').innerHTML =
    `<section class="update-health-drawer"><h2 id="uh-loading-title" tabindex="-1">${esc(titleText)}</h2><p role="alert">${esc(updateHealthRequestError(error, titleText + '.'))}</p><div class="dialog-footer"><button id="uh-loading-close" type="button" class="primary">Close</button></div></section>`;
  $('#modal').setAttribute('aria-labelledby', 'uh-loading-title');
  $('#uh-loading-close').onclick = closeModal;
  $('#uh-loading-title').focus();
}
async function updateHealthIssueDrawer(id) {
  const key = updateHealthKey(),
    scope = tenantId,
    generation = ++updateHealthDrawerGeneration;
  openUpdateHealthDrawer(
    'Issue evidence',
    'Loading issue evidence. You can close this drawer while it loads.',
  );
  const body = $('#modal-body');
  const alive = () =>
    key === updateHealthKey() &&
    generation === updateHealthDrawerGeneration &&
    $('#modal').open &&
    body.querySelector('.update-health-drawer');
  let issue;
  try {
    issue = await api(`/tenants/${scope}/update-health/issues/${encodeURIComponent(id)}`);
  } catch (error) {
    if (alive()) updateHealthDrawerError(error, 'Issue evidence could not be loaded');
    return;
  }
  if (
    key !== updateHealthKey() ||
    generation !== updateHealthDrawerGeneration ||
    !$('#modal').open ||
    !body.querySelector('.update-health-drawer')
  )
    return;
  body.innerHTML = updateHealthDrawerMarkup(issue);
  if (typeof bindRunningAppNotice === 'function') bindRunningAppNotice();
  if (issue.contentRefresh) bindContentRefresh();
  $('#modal').setAttribute('aria-labelledby', 'uh-issue-title');
  $('#uh-issue-title').focus();
  $('#uh-close').onclick = closeModal;
  const editProfile = $('#uh-edit-profile');
  if (editProfile)
    editProfile.onclick = () => {
      if (alive() && ['admin', 'operator'].includes(currentUser.role))
        perform(() => applicationForm(issue.recipeId));
    };
  const openApplication = $('#uh-open-application');
  if (openApplication)
    openApplication.onclick = () => {
      closeModal();
      location.hash = applicationHref(issue.recipeId);
    };
  document.querySelectorAll('[data-uh-fix-action]').forEach((node) => {
    const button = /** @type {HTMLButtonElement} */ (node);
    button.onclick = () =>
      perform(() =>
        updateHealthFixAction(issue, button.dataset.uhFixAction, button, key, generation),
      );
  });
  const jobsLink = $('#uh-fix-jobs-link');
  if (jobsLink) jobsLink.onclick = () => closeModal();
  document.querySelectorAll('[data-uh-fix-job]').forEach((node) => {
    const button = /** @type {HTMLButtonElement} */ (node);
    button.onclick = () =>
      perform(async () => {
        let job;
        try {
          job = await api(`/tenants/${scope}/jobs/${encodeURIComponent(button.dataset.uhFixJob)}`);
        } catch (error) {
          if (alive() && button.isConnected)
            $('#uh-fix-error').textContent = updateHealthRequestError(
              error,
              'Job details could not be loaded.',
            );
          return;
        }
        if (
          key !== updateHealthKey() ||
          generation !== updateHealthDrawerGeneration ||
          !button.isConnected ||
          !$('#modal').open
        )
          return;
        showJobDetails(job.id, true, job);
      });
  });
  document.querySelectorAll('[data-uh-device]').forEach((node) => {
    /** @type {HTMLAnchorElement} */ (node).onclick = (event) => {
      event.preventDefault();
      perform(() =>
        deviceReportingHistory(issue.appId, /** @type {HTMLElement} */ (node).dataset.uhDevice),
      );
    };
  });
  document.querySelectorAll('[data-uh-support]').forEach((node) => {
    /** @type {HTMLAnchorElement} */ (node).onclick = (event) => {
      event.preventDefault();
      supportRequestForm(issue.appId, /** @type {HTMLElement} */ (node).dataset.uhSupport);
    };
  });
  const button = /** @type {HTMLButtonElement} */ ($('#uh-issue-action'));
  if (button)
    button.onclick = () =>
      perform(async () => {
        if (button.disabled || !alive() || !button.isConnected) return;
        button.disabled = true;
        try {
          await api(
            `/tenants/${scope}/update-health/issues/${encodeURIComponent(id)}/${issue.status === 'dismissed' ? 'reopen' : 'dismiss'}`,
            'POST',
            { expectedDirectoryId: issue.directoryId, fingerprint: issue.fingerprint },
          );
          if (!alive() || !button.isConnected) return;
          closeModal();
          await loadUpdateHealth();
        } catch (error) {
          if (alive() && button.isConnected)
            $('#uh-action-error').textContent = updateHealthRequestError(
              error,
              'The issue could not be changed.',
            );
        } finally {
          if (button.isConnected) button.disabled = false;
        }
      });
}

const updateHealthModeHelp = {
  off: 'No health script is assigned to devices.',
  report:
    'Detection reads system-context update markers, IME state and free disk space. It reports these facts without changing the device. User-context applications are not covered.',
  repair:
    'Detection reports system-context update markers, IME state and free disk space. Repair can schedule a task two minutes ahead to restart the Intune Management Extension service and request fresh evaluation, only when no installer is running and a failed attempt is older than 30 minutes. It allows at most one action per 12 hours and three per failed marker. User-context applications are not covered.',
};
const updateHealthScopeHelp = {
  targeted: 'Devices that receive this customer’s FLYTIMP applications with a required intent.',
  all: 'All managed devices in this customer directory.',
  groups: 'Only devices in the selected groups.',
};
const updateHealthFixHelp = {
  off: 'No fixes are proposed or started. Jobs already building or publishing finish safely.',
  'approve-first':
    'An operator reviews what changes and what stays, then approves a same-version package fix. Proposals expire after 14 days; approved work waits up to seven days.',
  'auto-apply':
    'Detection failures may receive a same-version package fix only under a current or rings update policy that is not paused. Upload, build, check and off update policies require approval. Evidence must be younger than 24 hours; readiness and health gates still apply. An automatic fix cannot repeat for the same application and failure within seven days; ineffective fixes require review. Every action is audited and notified. No delete, recreate, uninstall, downgrade or assignment-target changes.',
};
const staleRebuildsHelp = {
  automatic:
    'The server rebuilds an outdated package of the same version at the next scheduled update check of its application. The rebuild uploads nothing. You review it before it replaces published content, unless an automatic policy already covers it, such as a missing deployment or an update health fix. Applications without scheduled update checks are only listed.',
  manual:
    'Outdated packages are listed, and you queue their rebuilds. Automatic updates and update health fixes still build what they need.',
};
const contentRefreshHelp = {
  off: 'Visibility only. No new content refreshes are started.',
  'approve-first':
    'Review all stale same-version publications and approve their content changes before updating Intune. This is the default.',
};
function updateHealthSettingsFormMarkup(settings, platform = false) {
  const admin = currentUser.role === 'admin',
    value = settings.remediation,
    prefix = platform ? 'platform' : 'customer';
  const origin = (field) =>
    platform
      ? 'Platform default'
      : settings.source[field] === 'customer'
        ? 'Customer override'
        : 'Inherited from platform default';
  const source = (field) => `<small data-uh-origin="${field}">${origin(field)}</small>`;
  const options = (values, selected) =>
    values
      .map(
        ([key, label]) =>
          `<option value="${key}" ${selected === key ? 'selected' : ''}>${label}</option>`,
      )
      .join('');
  return `<form data-uh-settings="${prefix}" data-remediation-override="${platform || settings.source.remediation === 'customer'}" data-fix-override="${platform || settings.source.fixWorkflow === 'customer'}" data-content-override="${platform || settings.source.contentRefresh === 'customer'}" data-stale-override="${platform || settings.source.staleRebuilds === 'customer'}"><fieldset ${admin ? '' : 'disabled'}><div class="update-health-settings-grid"><section class="panel"><h3>Remediations</h3><label>What runs on devices<select name="uh-mode">${options(
    [
      ['off', 'Off'],
      ['report', 'Report only'],
      ['repair', 'Report and repair'],
    ],
    value.mode,
  )}</select>${source('remediation')}</label><p data-uh-mode-help>${esc(updateHealthModeHelp[value.mode])}</p><label>Scope<select name="uh-scope">${options(
    [
      ['targeted', 'Devices that receive FLYTIMP applications'],
      ['all', 'All devices'],
      ['groups', 'Selected groups'],
    ],
    value.scope,
  )}</select>${source('remediation')}</label><p data-uh-scope-help>${esc(updateHealthScopeHelp[value.scope])}</p><details data-uh-groups ${value.scope === 'groups' ? 'open' : 'hidden'}><summary>Selected groups (${consoleNumber(value.groupIds.length)})</summary>${groupPickerMarkup(prefix + '-uh-groups', 'Remediation groups', value.groupIds, !admin)}</details><div class="field-grid"><label>Schedule<select name="uh-kind">${options(
    [
      ['daily', 'Daily'],
      ['hourly', 'Every N hours'],
    ],
    value.schedule.kind,
  )}</select>${source('remediation')}</label><label data-uh-hours ${value.schedule.kind === 'hourly' ? '' : 'hidden'}>Hours between runs<input name="uh-interval" type="number" min="1" max="23" step="1" value="${value.schedule.kind === 'hourly' ? value.schedule.interval : 1}">${source('remediation')}</label></div><p>Daily runs once per day; hourly intervals are 1–23 hours.</p>${admin && !platform ? '<button type="button" data-uh-reset="remediation">Reset to platform default</button>' : ''}</section><div class="update-health-settings-stack"><section class="panel"><h3>Fix workflow</h3><label>How proposed fixes proceed<select name="uh-fix">${options(
    [
      ['off', 'Off'],
      ['approve-first', 'Approve first'],
      ['auto-apply', 'Auto-apply'],
    ],
    settings.fixWorkflow,
  )}</select>${source('fixWorkflow')}</label><p data-uh-fix-help>${esc(updateHealthFixHelp[settings.fixWorkflow])}</p>${admin && !platform ? '<button type="button" data-uh-reset="fixWorkflow">Reset to platform default</button>' : ''}<details class="how-it-works"><summary>What each option means</summary><dl>${Object.entries(
    updateHealthModeHelp,
  )
    .map(
      ([mode, text]) =>
        `<dt>${esc({ off: 'Off', report: 'Report only', repair: 'Report and repair' }[mode])}</dt><dd>${esc(text)}</dd>`,
    )
    .join('')}${Object.entries(updateHealthFixHelp)
    .map(
      ([mode, text]) =>
        `<dt>${esc({ off: 'Off', 'approve-first': 'Approve first', 'auto-apply': 'Auto-apply' }[mode])}</dt><dd>${esc(text)}</dd>`,
    )
    .join(
      '',
    )}</dl></details></section><section class="panel"><h3>Content refresh</h3><label>When published content trails the catalogue<select name="uh-content">${options(
    [
      ['off', 'Off'],
      ['approve-first', 'Approve first (default)'],
    ],
    settings.contentRefresh || 'approve-first',
  )}</select>${source('contentRefresh')}</label><p data-uh-content-help>${esc(contentRefreshHelp[settings.contentRefresh || 'approve-first'])}</p>${admin && !platform ? '<button type="button" data-uh-reset="contentRefresh">Reset to platform default</button>' : ''}<label>Rebuild outdated packages<select name="uh-stale">${options(
    [
      ['automatic', 'Automatic (default)'],
      ['manual', 'Only when I ask'],
    ],
    settings.staleRebuilds || 'automatic',
  )}</select>${source('staleRebuilds')}</label><p data-uh-stale-help>${esc(staleRebuildsHelp[settings.staleRebuilds || 'automatic'])}</p>${admin && !platform ? '<button type="button" data-uh-reset="staleRebuilds">Reset to platform default</button>' : ''}</section></div></div></fieldset><div class="update-health-settings-footer"><p data-uh-error role="alert" class="error-text"></p>${admin ? `<button type="submit" class="primary">Save ${platform ? 'platform defaults' : 'customer settings'}</button>` : '<p class="muted">Only administrators can change these settings.</p>'}</div></form>`;
}
function updateHealthSettingsMarkup(data) {
  return `${remediationStatusMarkup(data.remediation)}<h2>Customer settings</h2>${updateHealthSettingsFormMarkup(data.settings)}${currentUser.role === 'admin' && updateHealthDefaults ? `<details class="update-health-platform"><summary>Platform defaults · applies to customers that inherit</summary>${updateHealthSettingsFormMarkup(updateHealthDefaults, true)}</details>` : ''}`;
}
const updateHealthStateLabels = {
  inactive: 'Off',
  'needs-permission': 'Needs permission',
  blocked: 'Blocked',
  pending: 'Pending',
  active: 'Active',
  error: 'Error',
};
let remediationActionError = '',
  remediationActionScope = '';
const remediationActions = new Set();
function remediationConsentUrl() {
  try {
    const url = new URL(state.permissions?.consentUrl);
    return url.origin === 'https://login.microsoftonline.com' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      url.pathname === '/' + encodeURIComponent(state.tenant.directoryId) + '/adminconsent' &&
      url.searchParams.size === 1 &&
      url.searchParams.has('client_id')
      ? url.href
      : null;
  } catch {
    return null;
  }
}
const remediationBlockedHelp = {
  'duplicate-script-packages':
    'More than one matching update health scripts package exists. Review the packages in Intune and retain the intended one before trying again.',
  'application-limit':
    'More than 200 applications exceed the targeted scope limit. Select All devices or Selected groups after reviewing the scope.',
  'package-identity-changed':
    'The recorded script package identity changed. Review its name, publisher and global status in Intune before trying again.',
  'license-required':
    'The tenant does not meet the Remediations licensing requirement. Confirm licensing in the Intune Remediations blade, then try again.',
  'approval-required':
    'The tenant requires approval for script changes. Complete multi-admin approval in Intune, then try again.',
  'endpoint-unavailable':
    'Intune could not find the script endpoint or package. Check Remediations availability and the package in Intune, then try again.',
  'invalid-request':
    'Intune rejected the script configuration. Review the scope, groups and schedule before trying again.',
};
function remediationStatusHelp(status) {
  if (status.state === 'blocked')
    return (
      remediationBlockedHelp[status.blockedReason] ||
      'The tenant configuration blocks the update health scripts. Review licensing and approval in Intune, then try again.'
    );
  return (
    {
      inactive:
        'Update health scripts are off and no assignments remain. Enable a consented mode to collect reports, or remove the retained package.',
      'needs-permission':
        'The script permission is missing or could not be verified. Ask the tenant administrator to grant consent, then Test connection and try again.',
      pending:
        'Update health scripts are waiting for publication or assignment changes. Wait for the worker or select Reconcile now.',
      active: status.detail + ' Check the scope and schedule if device results have not arrived.',
      error:
        (status.detail ||
          'Update health scripts could not be published or their assignments could not be verified.') +
        ' Check the customer connection and Intune assignments, then retry after the displayed delay.',
    }[status.state] || 'Script status is unavailable. Refresh Update health to try again.'
  );
}
/** @param {BrowserRemediationStatus | null} status */
function remediationStatusMarkup(status) {
  if (!status)
    return '<p role="status" class="update-health-notice">Script status is unavailable. Refresh Update health to try again.</p>';
  const admin = currentUser.role === 'admin',
    consent = remediationConsentUrl(),
    summary = status.summary,
    effect = status.effectiveness;
  const effectiveness =
    !effect || effect.attempted < 5
      ? 'not enough data'
      : `${consoleNumber(effect.attempted)} attempted, ${consoleNumber(effect.recovered)} recovered`;
  return `<section class="panel remediation-status" aria-labelledby="uh-script-status-title"><div class="update-health-heading"><h2 id="uh-script-status-title">Update health scripts</h2><span class="update-health-status" data-state="${esc(status.state)}">${esc(consoleLabel(updateHealthStateLabels[status.state] || status.state))}</span></div><p>${esc(remediationStatusHelp(status))}</p>${status.contentVerified === false ? '<p>Published script content could not be read back.</p>' : ''}<dl class="remediation-status-facts"><div><dt>Permission</dt><dd><code>DeviceManagementScripts.ReadWrite.All</code><small>${status.permission.granted ? 'Verified in the customer token' : 'Not verified in the customer token'} · ${consent ? `<a href="${esc(consent)}" target="_blank" rel="noopener noreferrer">Grant admin consent in Microsoft Entra</a>` : 'Grant admin consent in the customer’s Microsoft Entra app registration'}</small></dd></div><div><dt>Assignments</dt><dd>${esc(consoleNumber(status.assignments.count))} · ${esc(consoleLabel(status.assignments.scope))} · ${esc(consoleLabel(status.assignments.schedule.kind))}${status.assignments.schedule.kind === 'hourly' ? `, every ${consoleCount(status.assignments.schedule.interval, 'hour')}` : ''}</dd></div><div><dt>Last reconcile</dt><dd>${esc(date(status.lastReconciledAt))}</dd></div><div><dt>Next reconcile</dt><dd>${esc(date(status.nextReconcileAt))}${status.backoffUntil ? `<small>Retry after ${esc(date(status.backoffUntil))}</small>` : ''}</dd></div><div><dt>Published content</dt><dd class="mono">${status.script ? (status.script.contentHash ? esc(status.script.contentHash.slice(0, 16)) : 'Not verified') : 'No package published'}</dd></div><div><dt>Last collection</dt><dd>${summary ? `${esc(date(summary.collectedAt))}<small>${consoleCount(summary.states, 'device state')} · ${esc(consoleNumber(summary.parsed))} parsed · ${esc(consoleNumber(summary.unparseable))} unparseable · ${esc(consoleNumber(summary.markerless))} markerless · ${esc(consoleNumber(summary.failedMarkerDevices))} with failed markers${summary.truncated ? ' · Truncated' : ''}${summary.identityAvailable === false ? ' · Device identity unavailable; aggregate counts only' : ''}</small>` : 'No results collected'}</dd></div><div><dt>Observed recovery · 30 days</dt><dd>${esc(effectiveness)}${effect?.truncated ? '<small>Outcome counts are truncated.</small>' : ''}<small>Observed device-reported outcomes after a recorded re-evaluation. This does not establish that the restart caused recovery.${effect ? ` Updated ${esc(date(effect.updatedAt))}` : ''}</small></dd></div></dl><div class="remediation-status-actions">${admin ? '<button type="button" id="uh-reconcile">Reconcile now</button>' : ''}${['admin', 'operator'].includes(currentUser.role) ? '<button type="button" id="uh-view-scripts">View scripts</button>' : ''}${admin && status.mode === 'off' && status.script ? '<button type="button" id="uh-remove-scripts">Remove package</button>' : ''}</div><p id="uh-remediation-error" role="alert" class="error-text">${remediationActionScope === updateHealthKey() ? esc(remediationActionError) : ''}</p></section>`;
}
function bindRemediationStatus() {
  const key = updateHealthKey();
  for (const [selector, action] of [
    ['#uh-reconcile', 'reconcile'],
    ['#uh-remove-scripts', 'remove'],
  ]) {
    const button = /** @type {HTMLButtonElement} */ ($(selector));
    if (!button) continue;
    button.disabled = remediationActions.has(key);
    button.onclick = () => perform(() => remediationAction(action, button, key));
  }
  if ($('#uh-view-scripts'))
    $('#uh-view-scripts').onclick = () => perform(remediationScriptsDrawer);
}
/** @param {string} action @param {HTMLButtonElement} button @param {string} key */
async function remediationAction(action, button, key) {
  if (
    currentUser.role !== 'admin' ||
    !['reconcile', 'remove'].includes(action) ||
    key !== updateHealthKey() ||
    !button.isConnected ||
    button.disabled ||
    remediationActions.has(key)
  )
    return;
  const scope = tenantId,
    customerName = state.tenant.name;
  remediationActions.add(key);
  button.disabled = true;
  remediationActionScope = key;
  remediationActionError = '';
  try {
    if (
      action === 'remove' &&
      !(await confirmAction({
        heading: 'Remove update health scripts?',
        description:
          'Unassign and delete the script package created by this platform and clear its console evidence. A restart task already scheduled on a device is not cancelled.',
        confirmValue: customerName,
        confirmLabel: 'Remove package',
        destructive: true,
      }))
    )
      return;
    if (key !== updateHealthKey() || !button.isConnected) return;
    await api(
      `/tenants/${scope}/remediations/${action}`,
      'POST',
      action === 'remove' ? { customerName } : {},
    );
    if (key !== updateHealthKey() || !button.isConnected) return;
    await loadUpdateHealth();
  } catch (error) {
    if (key === updateHealthKey() && button.isConnected)
      remediationActionError = updateHealthRequestError(
        error,
        'The update health scripts operation could not complete.',
      );
  } finally {
    remediationActions.delete(key);
    if (button.isConnected) button.disabled = false;
    if (key === updateHealthKey() && page === 'update-health') render();
  }
}
/** @param {BrowserRemediationScript[]} scripts */
function remediationScriptsMarkup(scripts) {
  return `<section class="remediation-scripts-dialog"><h2 id="uh-scripts-title" tabindex="-1">Update health scripts</h2><p class="muted">${esc(state.tenant.name)} · Reviewed source</p><p>These are the exact files the console publishes. The source is read-only and pinned by SHA-256 in the release.</p><div class="remediation-script-list">${scripts.map((script, index) => `<section><h3>${esc(script.name)}</h3><p class="mono">SHA-256 ${esc(script.sha256)}</p><button type="button" data-uh-copy-hash="${index}" aria-label="Copy SHA-256 for ${esc(script.name)}">Copy hash</button><pre class="code-block remediation-script-source" tabindex="0" aria-label="${esc(script.name)} source"><code>${esc(script.text)}</code></pre></section>`).join('')}</div><p id="uh-scripts-message" role="status"></p><div class="dialog-footer"><button id="uh-scripts-close" type="button">Done</button></div></section>`;
}
async function remediationScriptsDrawer() {
  if (!['admin', 'operator'].includes(currentUser.role)) return;
  const key = updateHealthKey(),
    scope = tenantId,
    generation = ++updateHealthDrawerGeneration;
  modal(
    '<section id="uh-scripts-loading"><h2 id="uh-scripts-loading-title" tabindex="-1">Update health scripts</h2><p role="status">Loading reviewed scripts…</p><div class="dialog-footer"><button id="uh-scripts-loading-close" type="button">Done</button></div></section>',
    { wide: true },
  );
  $('#uh-scripts-loading-close').onclick = closeModal;
  const loading = $('#uh-scripts-loading');
  const alive = () =>
    key === updateHealthKey() &&
    generation === updateHealthDrawerGeneration &&
    loading.isConnected &&
    $('#modal').open &&
    ['admin', 'operator'].includes(currentUser.role);
  let response;
  try {
    response = await api(`/tenants/${scope}/remediations/scripts`);
  } catch (error) {
    if (alive()) {
      // Same heading id as the loading state, so the dialog keeps its accessible name.
      loading.innerHTML = `<h2 id="uh-scripts-loading-title" tabindex="-1">Update health scripts could not be loaded</h2><p role="alert" class="error-text">${esc(updateHealthRequestError(error, 'Update health scripts could not be loaded.'))}</p><div class="dialog-footer"><button id="uh-scripts-loading-close" type="button">Close</button></div>`;
      $('#uh-scripts-loading-close').onclick = closeModal;
      $('#uh-scripts-loading-title').focus();
    }
    return;
  }
  if (!alive()) return;
  modal(remediationScriptsMarkup(response.scripts), { wide: true });
  $('#uh-scripts-title').focus();
  $('#uh-scripts-close').onclick = closeModal;
  document.querySelectorAll('[data-uh-copy-hash]').forEach((node) => {
    const button = /** @type {HTMLButtonElement} */ (node);
    button.onclick = () =>
      perform(async () => {
        if (key !== updateHealthKey() || !button.isConnected) return;
        await navigator.clipboard.writeText(
          response.scripts[Number(button.dataset.uhCopyHash)].sha256,
        );
        if (key === updateHealthKey() && button.isConnected)
          $('#uh-scripts-message').textContent = 'SHA-256 copied.';
      });
  });
}
/** @param {HTMLFormElement} form */
function bindUpdateHealthSettingsForm(form) {
  const platform = form.dataset.uhSettings === 'platform';
  bindGroupPickers(form);
  const update = () => {
    const data = new FormData(form),
      mode = String(data.get('uh-mode')),
      scope = String(data.get('uh-scope')),
      kind = String(data.get('uh-kind')),
      fix = String(data.get('uh-fix'));
    form.querySelector('[data-uh-mode-help]').textContent = updateHealthModeHelp[mode];
    form.querySelector('[data-uh-scope-help]').textContent = updateHealthScopeHelp[scope];
    form.querySelector('[data-uh-fix-help]').textContent = updateHealthFixHelp[fix];
    form.querySelector('[data-uh-content-help]').textContent =
      contentRefreshHelp[String(data.get('uh-content')) || 'approve-first'];
    form.querySelector('[data-uh-stale-help]').textContent =
      staleRebuildsHelp[String(data.get('uh-stale'))] || staleRebuildsHelp.automatic;
    /** @type {HTMLElement} */ (form.querySelector('[data-uh-groups]')).hidden = scope !== 'groups';
    // A number nobody sees must not keep the form from being saved.
    /** @type {HTMLElement} */ (form.querySelector('[data-uh-hours]')).hidden =
      /** @type {HTMLInputElement} */ (form.querySelector('[name="uh-interval"]')).disabled =
        kind !== 'hourly';
    form.querySelectorAll('[data-uh-origin]').forEach((node) => {
      const origin = /** @type {HTMLElement} */ (node);
      const overridden =
        origin.dataset.uhOrigin === 'remediation'
          ? form.dataset.remediationOverride
          : origin.dataset.uhOrigin === 'contentRefresh'
            ? form.dataset.contentOverride
            : origin.dataset.uhOrigin === 'staleRebuilds'
              ? form.dataset.staleOverride
              : form.dataset.fixOverride;
      node.textContent = platform
        ? 'Platform default'
        : overridden === 'true'
          ? 'Customer override'
          : 'Inherited from platform default';
    });
  };
  form.onchange = (event) => {
    if (currentUser.role !== 'admin') return;
    const name = /** @type {HTMLInputElement} */ (event.target).name;
    if (name === 'uh-fix') form.dataset.fixOverride = 'true';
    else if (name === 'uh-content') form.dataset.contentOverride = 'true';
    else if (name === 'uh-stale') form.dataset.staleOverride = 'true';
    else if (
      ['uh-mode', 'uh-scope', 'uh-kind', 'uh-interval'].includes(name) ||
      name === form.dataset.uhSettings + '-uh-groups'
    )
      form.dataset.remediationOverride = 'true';
    update();
  };
  form.querySelectorAll('[data-uh-reset]').forEach((node) => {
    /** @type {HTMLButtonElement} */ (node).onclick = () => {
      if (currentUser.role !== 'admin' || !updateHealthDefaults) return;
      const field = /** @type {HTMLElement} */ (node).dataset.uhReset;
      const set = (name, value) => {
        /** @type {HTMLInputElement | HTMLSelectElement} */ (
          form.querySelector('[name="' + name + '"]')
        ).value = String(value);
      };
      if (field === 'contentRefresh') {
        form.dataset.contentOverride = 'false';
        set('uh-content', updateHealthDefaults.contentRefresh || 'approve-first');
      } else if (field === 'staleRebuilds') {
        form.dataset.staleOverride = 'false';
        set('uh-stale', updateHealthDefaults.staleRebuilds || 'automatic');
      } else if (field === 'fixWorkflow') {
        form.dataset.fixOverride = 'false';
        set('uh-fix', updateHealthDefaults.fixWorkflow);
      } else {
        form.dataset.remediationOverride = 'false';
        const value = updateHealthDefaults.remediation;
        set('uh-mode', value.mode);
        set('uh-scope', value.scope);
        set('uh-kind', value.schedule.kind);
        set('uh-interval', value.schedule.interval);
        form.querySelector('[data-uh-groups]').innerHTML =
          '<summary>Selected groups</summary>' +
          groupPickerMarkup('customer-uh-groups', 'Remediation groups', value.groupIds);
        bindGroupPickers(form);
      }
      update();
    };
  });
  form.onsubmit = (event) => {
    event.preventDefault();
    return perform(() => saveUpdateHealthForm(form, platform));
  };
}
/** @param {HTMLFormElement} form @param {boolean} platform */
async function saveUpdateHealthForm(form, platform) {
  if (currentUser.role !== 'admin' || form.dataset.saving === 'true') return;
  const key = updateHealthKey(),
    scope = tenantId;
  if (updateHealthScope !== key || !form.isConnected) return;
  const baseline = platform ? updateHealthDefaults : updateHealthData.settings;
  const data = new FormData(form);
  const remediation =
    form.dataset.remediationOverride === 'true'
      ? {
          mode: /** @type {BrowserUpdateHealthRemediation['mode']} */ (data.get('uh-mode')),
          scope: /** @type {BrowserUpdateHealthRemediation['scope']} */ (data.get('uh-scope')),
          groupIds: data.getAll((platform ? 'platform' : 'customer') + '-uh-groups').map(String),
          schedule: {
            kind: /** @type {'hourly' | 'daily'} */ (data.get('uh-kind')),
            interval: data.get('uh-kind') === 'daily' ? 1 : Number(data.get('uh-interval')),
          },
        }
      : null;
  const fixWorkflow =
    form.dataset.fixOverride === 'true'
      ? /** @type {BrowserUpdateHealthSettings['fixWorkflow']} */ (data.get('uh-fix'))
      : null;
  const contentRefresh =
    form.dataset.contentOverride === 'true'
      ? /** @type {BrowserUpdateHealthSettings['contentRefresh']} */ (data.get('uh-content'))
      : null;
  const staleRebuilds =
    form.dataset.staleOverride === 'true'
      ? /** @type {BrowserUpdateHealthSettings['staleRebuilds']} */ (data.get('uh-stale'))
      : null;
  const effective = {
    contentRefresh: contentRefresh || updateHealthDefaults.contentRefresh || 'approve-first',
    remediation: remediation || updateHealthDefaults.remediation,
    fixWorkflow: fixWorkflow || updateHealthDefaults.fixWorkflow,
  };
  form.dataset.saving = 'true';
  form.inert = true;
  const button = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]'));
  button.disabled = true;
  const errorNode = form.querySelector('[data-uh-error]');
  errorNode.textContent = '';
  try {
    const effects = [];
    if (effective.remediation.mode === 'repair' && baseline.remediation.mode !== 'repair')
      effects.push(updateHealthModeHelp.repair);
    if (effective.fixWorkflow === 'auto-apply' && baseline.fixWorkflow !== 'auto-apply')
      effects.push(updateHealthFixHelp['auto-apply']);
    if (
      effects.length &&
      !(await confirmAction({
        heading: 'Enable update health automation settings?',
        description:
          effects.join(' ') +
          ' Health scripts activate only after the tenant administrator grants DeviceManagementScripts.ReadWrite.All. Observed recovery does not establish that a restart caused it.',
        confirmLabel: 'Save settings',
      }))
    )
      return;
    if (key !== updateHealthKey() || !form.isConnected) return;
    const saved = await api(
      platform ? '/update-health/defaults' : `/tenants/${scope}/update-health/settings`,
      'PUT',
      {
        revision: baseline.revision,
        ...(platform ? {} : { expectedDirectoryId: updateHealthData.settings.directoryId }),
        remediation,
        fixWorkflow,
        contentRefresh,
        staleRebuilds,
      },
    );
    if (key !== updateHealthKey() || !form.isConnected) return;
    if (platform) updateHealthDefaults = /** @type {BrowserUpdateHealthPlatformSettings} */ (saved);
    else updateHealthData.settings = /** @type {BrowserUpdateHealthEffectiveSettings} */ (saved);
    toast('Update health settings saved.', false, platform || scope);
    await loadUpdateHealth();
  } catch (error) {
    if (key === updateHealthKey() && form.isConnected)
      errorNode.textContent = updateHealthRequestError(error, 'Settings could not be saved.');
  } finally {
    form.dataset.saving = 'false';
    form.inert = false;
    if (button.isConnected) button.disabled = false;
  }
}
