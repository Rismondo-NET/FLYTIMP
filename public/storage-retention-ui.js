/** @typedef {BrowserStorageEntry & { verified?: boolean, modifiedAt?: number, completedAt?: string, reason?: string }} StorageMaintenanceEntry */
/** @typedef {{entries?: StorageMaintenanceEntry[], checkedAt?: string, totalBytes?: number, reclaimBytes?: number, review?: number, legacy?: number, legacyBytes?: number, revision?: string}} StorageMaintenanceScan */
/** @typedef {BrowserStorageOverview & {local?: BrowserStorageData & {capacityBytes?: number}, maintenance?: BrowserStorageOverview['maintenance'] & {lastScan?: StorageMaintenanceScan, volumeUsage?: {sameVolumeBytes: number, otherVolumeBytes: number, unknownVolumeBytes: number}, databaseBackup?: {at?: string}, databaseBackupRunning?: boolean, databasePruningBlocked?: string, policy?: {auditRetentionDays?: number}}}} StorageOverviewSnapshot */
let storageOverviewData = /** @type {StorageOverviewSnapshot} */ (null),
  storageOverviewGeneration = 0,
  storageOverviewLoading = false,
  storageSection = 'local',
  storageFilter = '',
  storageFacet = '';

const retentionLabels = {
  scheduled: 'Automatic',
  off: 'Off',
  'automation-off': 'Automation off',
  'review-required': 'Review required',
  blocked: 'Blocked',
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  'no-eligible-targets': 'Nothing eligible',
  disabled: 'Disabled',
};
const storageTabLink = (tab) => '#settings/storage/' + tab;
const storageClock = (time) =>
  new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(
    Date.parse(time),
  );
// All admin status views use the same local time and refresh control.
function adminChecked(at, control) {
  return `<div class="storage-checked">${at && Number.isFinite(Date.parse(at)) ? `<time datetime="${esc(at)}">Checked ${storageClock(at)}</time><span aria-hidden="true">·</span>` : ''}${control}</div>`;
}
const storageRunLine = (last, next, reclaimed) =>
  [
    last ? 'Last ' + storageClock(last) : 'No run yet',
    last && reclaimed !== undefined ? storageSize(reclaimed) + ' reclaimed' : '',
    next ? 'Next ' + storageClock(next) : '',
  ]
    .filter(Boolean)
    .join(' · ');
const storageStatus = (label, enabled, attention = false) =>
  `<span class="retention-status${attention ? ' needs-attention' : enabled ? ' automatic' : ''}">${esc(label)}</span>`;

function storageLedger(d) {
  const { local, maintenance } = d,
    capacity = local.capacityBytes,
    usage = maintenance.volumeUsage,
    backupBytes = usage?.sameVolumeBytes ?? 0,
    offVolumeBytes = usage?.otherVolumeBytes ?? 0,
    unknownBytes = usage?.unknownVolumeBytes ?? maintenance.lastScan?.totalBytes ?? 0,
    used = local.totalBytes + backupBytes,
    known = used + local.freeBytes,
    otherBytes = Math.max(0, (capacity || 0) - known),
    total = Math.max(known, capacity || 0),
    target = local.policy.minFreeGiB * 1024 ** 3,
    below = local.freeBytes < target || local.pressure,
    review = maintenance.lastScan?.review,
    selectable = local.entries.some((e) => e.selected);
  const segments = [
    ['packages', local.totalBytes],
    ['maintenance', backupBytes],
    ['other', otherBytes],
    ['free', local.freeBytes],
  ];
  return `<section class="storage-ledger" aria-label="Disk usage"><div class="storage-ledger-track" aria-hidden="true">${segments
    .filter(([, bytes]) => bytes > 0)
    .map(
      ([kind, bytes]) => `<span data-ledger-segment="${kind}" data-ledger-bytes="${bytes}"></span>`,
    )
    .join(
      '',
    )}<span class="storage-ledger-target${below ? ' below' : ''}" data-ledger-target="${total ? Math.min(1, target / total) : 1}"></span></div>
    <div class="storage-ledger-legend${capacity ? ' with-capacity' : ''}">
      <div><a class="storage-ledger-key" href="${storageTabLink('local')}"><span class="storage-swatch" data-ledger-segment="packages"></span>Package files <strong>${storageSize(local.totalBytes)}</strong></a><small>${consoleCount(local.entries.length, 'folder')} · ${selectable ? button(storageSize(local.reclaimBytes) + ' can be cleaned up', 'retention-local-delete', '', 'link-button') : 'Nothing to clean up'}</small></div>
      <div><a class="storage-ledger-key" href="${storageTabLink('maintenance')}"><span class="storage-swatch" data-ledger-segment="maintenance"></span>Backups &amp; staging <strong>${usage ? storageSize(backupBytes) : maintenance.lastScan ? 'Not measured' : 'Not scanned'}</strong></a><small>${review ? `<a class="storage-warning" href="${storageTabLink('maintenance')}">${review} ${review === 1 ? 'needs' : 'need'} a decision</a>` : maintenance.lastScan ? consoleCount(maintenance.lastScan.folders, 'folder') : 'Scan now to measure usage'}${offVolumeBytes ? ' · ' + storageSize(offVolumeBytes) + ' on other volumes' : ''}${unknownBytes ? ' · Volume unknown for ' + storageSize(unknownBytes) : ''}</small></div>
      ${capacity ? `<div><span class="storage-ledger-key"><span class="storage-swatch" data-ledger-segment="other"></span><span>Other files<span class="storage-ledger-other-scope"> on this volume</span></span> <strong>${storageSize(otherBytes)}</strong></span><small>Not managed by FLYTIMP</small></div>` : ''}
      <div><a class="storage-ledger-key" href="${storageTabLink('local')}"><span class="storage-swatch" data-ledger-segment="free"></span>Free <strong>${storageSize(local.freeBytes)}</strong></a><small>Target ${storageSize(target)} · ${below ? '<strong class="storage-warning">Below target</strong>' : storageSize(local.freeBytes - target) + ' headroom'}</small></div>
    </div></section>`;
}
function storageRetentionView() {
  if (currentUser.role !== 'admin')
    return empty(
      'Administrator access required',
      'Server storage and maintenance are managed by a platform administrator.',
    );
  const d =
    storageOverviewData?.tenantId === tenantId &&
    storageOverviewData?.directoryId === (state.tenant.directoryId || '')
      ? storageOverviewData
      : null;
  const header = title(
    '',
    'Storage & maintenance',
    'See what is kept, what runs automatically, and where a decision is needed.',
    adminChecked(d?.checkedAt, button('Refresh', 'retention-refresh', '', 'link-button')),
  );
  if (!d)
    return (
      header +
      '<section class="panel"><p id="retention-loading" role="status">Loading retention status…</p></section>'
    );
  const count = d.applications.length,
    localReview = d.applications.filter((a) => a.local.attention).length,
    intuneReview = d.applications.filter((a) => a.intune.attention).length,
    review = d.maintenance.lastScan?.review || 0;
  const tabs = `<nav class="retention-tabs" aria-label="Storage areas">${[
    ['local', 'Local packages', count, localReview],
    ['intune', 'Intune apps', count, intuneReview],
    ['maintenance', 'Server maintenance', review, review],
  ]
    .map(
      ([key, label, total, attention]) =>
        `<button data-retention-section="${key}" ${storageSection === key ? 'aria-current="page"' : ''}>${label} ${!attention || total !== attention ? `<span class="tab-count">${total}</span>` : ''}${attention ? `<span class="storage-warning">· ${attention} ${attention === 1 ? 'needs' : 'need'} a decision</span>` : ''}</button>`,
    )
    .join('')}</nav>`;
  const content =
    storageSection === 'maintenance'
      ? backupInformationSection(d.maintenance.backupInformation) +
        maintenanceSection(d.maintenance) +
        jobHistoryPolicySettings()
      : storageSection === 'intune'
        ? intuneRetentionSection(d)
        : localRetentionSection(d);
  return (
    header +
    `<div class="retention-workspace">${storageLedger(d)}<div class="retention-tabpanel">${tabs}${content}</div></div>`
  );
}
function policyStrip({ title, facts, status, run = '', actions = '', details, alerts = '' }) {
  return `<section class="storage-section policy-strip"><h2>${esc(title)}</h2><ul class="policy-facts">${facts.map((fact) => `<li>${esc(fact)}</li>`).join('')}</ul><div class="policy-status">${status}${run ? `<span class="muted">${esc(run)}</span>` : ''}</div><div class="policy-actions">${actions}</div><details class="policy-details"><summary>How this rule works</summary><p>${esc(details)}</p></details>${alerts}</section>`;
}
function localRetentionSection(d) {
  const local = d.local,
    p = local.policy;
  return (
    policyStrip({
      title: 'Server package policy · all customers',
      facts: [
        `Keep ${consoleCount(p.keepVersions, 'version')}`,
        `Older builds after ${consoleCount(p.maxAgeDays, 'day')}`,
        `Failed output after ${consoleCount(p.failedDays, 'day')}`,
        `Free-space target ${storageSize(p.minFreeGiB * 1024 ** 3)}`,
        `Budget ${storageSize(p.maxArtifactGiB * 1024 ** 3)}`,
      ],
      status: storageStatus(p.enabled ? 'Hourly cleanup on' : 'Hourly cleanup off', p.enabled),
      run: storageRunLine(local.lastRun?.at, local.nextRunAt, local.lastRun?.reclaimedBytes),
      actions: button('Edit server policy', 'retention-server-policy'),
      details:
        'The current version counts toward the limit for each application, profile and architecture. Protected files can exceed it. Under disk pressure, automatic cleanup can remove unprotected older builds before their usual age.',
      alerts:
        storageRunErrors(local.lastRun) +
        (local.pressure
          ? '<p class="error-text">Eligible cleanup falls short of a disk limit. Review protected files before adding more packages.</p>'
          : ''),
    }) +
    storageApplicationGroups(d, false) +
    packageFolderSection(local)
  );
}
function intuneRetentionSection(d) {
  const defaults = d.intuneDefault,
    policy = defaults?.policy,
    enabled = !!defaults?.automation?.enabled;
  return (
    policyStrip({
      title: 'Customer default · ' + d.customer,
      facts: policy
        ? [
            `Keep ${consoleNumber(policy.keepVersions)} per Install and Update`,
            `Minimum age ${consoleCount(policy.minAgeDays, 'day')}`,
            `Every ${consoleNumber(policy.intervalHours)} h`,
            `Max ${consoleCount(policy.maxDeletionsPerRun, 'deletion')} per app per check`,
          ]
        : [],
      status: storageStatus(
        enabled ? 'Automatic retirement on' : 'Automatic retirement off',
        enabled,
      ),
      actions: d.directoryId ? button('Edit customer default', 'retention-intune-default') : '',
      details:
        'The customer default applies to existing and future applications that follow it. Own rules take precedence, including combined rules and rules that turn off automatic retirement. Unknown live references block deletion.',
    }) + storageApplicationGroups(d, true)
  );
}
const storageAppName = (a) =>
  a.profileName && a.profileName !== 'Default' ? a.name + ' · ' + a.profileName : a.name;
const storageKeepRule = (p) =>
  `Keep ${consoleNumber(p.keepVersions)} · ${consoleCount(p.minAgeDays, 'day')}`;

function storageApplicationGroups(d, intune) {
  const status = (a) => (intune ? a.intune : a.local),
    inherited = intune ? 'customer' : 'server',
    needsReview = d.applications.filter((a) => status(a).attention),
    own = d.applications.filter((a) => !status(a).attention && status(a).source !== inherited),
    followers = d.applications.filter(
      (a) => !status(a).attention && status(a).source === inherited,
    );
  const row = (a, attention) => {
    const s = status(a);
    const actions = intune
      ? button('Edit own rule', 'retention-intune', a.id) +
        (s.source !== 'customer'
          ? button('Follow customer default', 'retention-intune-inherit', a.id)
          : '') +
        button('Check versions & protections', 'retention-intune-preview', a.id)
      : button('Edit own rule', 'retention-edit', a.id) +
        button('Follow server policy', 'retention-inherit', a.id) +
        (!attention && a.policy.source === 'application'
          ? button('Review automation', 'retention-enable', a.id)
          : '');
    const review = intune
      ? button(
          'Review automatic retirement',
          s.source === 'customer' ? 'retention-intune-default' : 'retention-intune',
          a.id,
        )
      : button('Review & enable cleanup', 'retention-enable', a.id);
    const name = storageAppName(a);
    return `<li class="storage-app-row${attention ? ' storage-needs-decision' : ''}"${attention ? ` aria-label="${esc(name + '. ' + s.detail)}"` : ''}><strong>${esc(name)}</strong>${
      attention
        ? `<span class="storage-app-detail" title="${esc(s.detail)}">${esc(s.detail)}</span>${review}`
        : `<span>${s.source === 'combined' ? 'Combined rule · ' : ''}${storageKeepRule(s)}</span>${storageStatus(consoleLabel(retentionLabels[s.status] || s.status), s.enabled)}<small class="muted">${esc(storageRunLine(s.lastRunAt, s.nextRunAt))}</small>`
    }
      <div class="storage-row-actions">${consoleRowMenu(`retention-${intune ? 'intune' : 'local'}-menu-${a.id}`, name, actions)}</div></li>`;
  };
  const inheritSummary = intune
    ? `Follow customer default (${followers.length})`
    : `${consoleCount(followers.length, 'application')} ${followers.length === 1 ? 'follows' : 'follow'} the server policy — ${storageKeepRule({ keepVersions: d.local.policy.keepVersions, minAgeDays: d.local.policy.maxAgeDays })}${d.local.policy.enabled ? ', checked hourly' : ''}`;
  return `<section class="storage-section storage-applications"><h2>Application policies${intune ? '' : ' · ' + esc(d.customer)}</h2>
    ${intune ? '<p class="muted">Deleting an Intune object does not remove local files or uninstall software from devices.</p>' : ''}
    ${needsReview.length ? `<div class="storage-app-group"><h3>Needs a decision (${needsReview.length})</h3><ul>${needsReview.map((a) => row(a, true)).join('')}</ul></div>` : ''}
    ${own.length ? `<div class="storage-app-group"><h3>Own rule (${own.length})</h3><ul>${own.map((a) => row(a, false)).join('')}</ul></div>` : ''}
    ${followers.length ? `<details class="storage-app-group"><summary>${esc(inheritSummary)}</summary><ul class="storage-app-names">${followers.map((a) => `<li>${esc(storageAppName(a))}</li>`).join('')}</ul>${button('Add an own rule…', intune ? 'retention-intune-picker' : 'retention-local-picker')}</details>` : ''}
    ${d.applications.length ? '' : '<p class="muted">No applications in this customer.</p>'}</section>`;
}

function packageFolderReasons(entry) {
  return entry.selected
    ? ['Can be cleaned up']
    : entry.reasons.length
      ? entry.reasons
      : ['Within retention age'];
}
function storageId(value, label) {
  return `<span class="storage-id"><code title="${esc(value)}">${esc(value)}</code><button type="button" class="link-button" data-retention-copy="${esc(value)}" aria-label="Copy ${esc(label)}" title="Copy ${esc(label)} · ${esc(value)}"><span class="storage-copy-icon" aria-hidden="true"></span></button></span>`;
}
function storageAge(eligibleAt, reference) {
  if (!eligibleAt) return '';
  return `Old enough ${Date.parse(eligibleAt) <= Date.parse(reference) ? 'since' : 'on'} ${date(eligibleAt)}`;
}
function packageFolderSection(local, checkedAt = storageOverviewData.checkedAt) {
  const entries = local.entries,
    facets = new Map();
  for (const entry of entries)
    for (const reason of new Set(packageFolderReasons(entry)))
      facets.set(reason, (facets.get(reason) || 0) + 1);
  const hasSelection = entries.some((e) => e.selected);
  const filters = [['', entries.length], ...facets]
    .map(
      ([key, count]) =>
        `<button type="button" data-retention-facet="${esc(key)}" aria-pressed="${key === storageFacet}">${esc(key || 'All')} <span>${count}</span></button>`,
    )
    .join('');
  return `<section class="storage-section"><details id="storage-package-folders"${hasSelection || storageFilter || storageFacet ? ' open' : ''}><summary><h2>Package folders</h2><span class="muted">All customers · ${consoleCount(entries.length, 'folder')}</span></summary>
    <div class="storage-folder-filters"><label>Find package files<input id="retention-filter" type="search" value="${esc(storageFilter)}" placeholder="Application, customer or version"></label><div class="storage-facets" aria-label="Cleanup decisions">${filters}</div></div>
    <div class="table-wrap"><table class="storage-folder-table"><thead><tr><th>Application / version</th><th class="storage-bytes">Size</th><th>Decision</th><th class="storage-age-column">Age requirement</th><th class="storage-folder-id">ID</th></tr></thead><tbody>${entries
      .map((entry) => {
        const reasons = packageFolderReasons(entry);
        const builds = entry.builds
          .slice()
          .sort((a, b) => compareAppVersions(a.version, b.version))
          .map(
            (b) =>
              `<div><strong>${esc([b.name, b.version].filter(Boolean).join(' '))}</strong> <span class="muted">${esc([b.customer, b.profileName !== 'Default' && b.profileName, b.architecture].filter(Boolean).join(' · '))}</span></div>`,
          )
          .join('');
        const age = esc(storageAge(entry.eligibleAt, checkedAt)),
          decision = esc(reasons.join(' · '));
        return `<tr data-retention-search="${esc([entry.id, JSON.stringify(entry.builds)].join(' ').toLowerCase())}" data-retention-decisions="${esc(JSON.stringify(reasons))}"><td>${builds || 'Unreferenced build output'}</td><td class="storage-bytes">${storageSize(entry.bytes)}</td><td><span class="storage-folder-decision" title="${decision}">${decision}</span>${age ? `<span class="storage-compact-age muted">${age}</span>` : ''}</td><td class="storage-age storage-age-column">${age}</td><td class="storage-folder-id">${storageId(entry.id, 'folder ID')}</td></tr>`;
      })
      .join(
        '',
      )}</tbody></table></div><p id="retention-no-results" hidden>No package folders match these filters.</p></details></section>`;
}
function jobHistoryPolicySettings() {
  return currentUser.role === 'admin'
    ? `<form class="storage-section" id="job-history-policy"><h2>Records</h2><div class="storage-records"><label for="job-history-days">Keep finished jobs for</label><input id="job-history-days" name="days" type="number" min="7" max="365" step="1" value="${esc(state.jobHistoryDays ?? 30)}" required><span>days</span><button class="primary">Save</button></div><p class="muted">Applies to all customers. Jobs that need attention stay visible.</p><p id="job-history-policy-error" class="error-text" role="alert"></p></form>`
    : '';
}
function storageRunErrors(lastRun) {
  return lastRun?.errors?.length
    ? `<p class="error-text">${lastRun.errors.map((e) => esc(failureText(e.error))).join(' · ')}</p>`
    : '';
}
function backupInformationSection(backup) {
  if (!backup) return '';
  const paths = [
    ['Installation data', backup.dataDirectory],
    ['Protected settings and encryption key', backup.privateDirectory],
    ['Live database', backup.databasePath],
    ['Package artifacts', backup.artifactsDirectory],
    ['Bundled runtime and packaging tools', backup.runtimeDirectory],
    ['Database snapshots', backup.databaseBackupsDirectory],
    ['Platform update backups', backup.updateBackupsDirectory],
  ];
  return `<section class="storage-section setup-backup" aria-labelledby="setup-backup-heading"><h2 id="setup-backup-heading">Backup and recovery</h2>
    <p>Keep a protected copy of the installation data, package artifacts and runtime folder off this server. Keep the matching encryption key with the database so saved credentials can be restored.</p>
    <p>A plain copy of the live database can be unusable while FLYTIMP is running. Copy a database snapshot instead, or stop the FLYTIMP startup task before you copy. When automatic server maintenance is on, it makes a snapshot every day.</p>
    <dl>${paths
      .filter(([, path]) => path)
      .map(([label, path]) => `<dt>${label}</dt><dd><code>${esc(path)}</code></dd>`)
      .join('')}
      <dt>Last database snapshot</dt><dd>${backup.lastDatabaseBackupAt ? esc(date(backup.lastDatabaseBackupAt)) : 'No snapshot recorded'}</dd>
      <dt>Last verified platform backup</dt><dd>${backup.lastPlatformBackupAt ? esc(date(backup.lastPlatformBackupAt)) : 'No verified platform backup recorded'}</dd>
    </dl>
    <p>After a failed update, <a href="#platform-updates">Platform updates</a> offers <strong>Recover operation</strong> when it is needed. It keeps the installed release if that works, and otherwise restores the application, database and protected configuration from before the update. For server loss, follow the <a href="/api/operations-guide#:~:text=Restore%20steps" target="_blank" rel="noopener">restore steps</a>. Customer certificates are kept in the Windows certificate store, not in these folders, so import them again after a restore.</p>
  </section>`;
}
function maintenanceSection(m) {
  const p = m.policy,
    scan = m.lastScan,
    legacy = scan?.legacy ?? scan?.review ?? 0;
  return (
    policyStrip({
      title: 'Backups & release staging',
      facts: [
        `Keep newest ${consoleCount(p.keepBackups, 'verified backup')}`,
        `Backups younger than ${consoleCount(p.backupDays, 'day')}`,
        `Staging after ${consoleCount(p.stagingDays, 'day')}`,
      ],
      status: storageStatus(p.enabled ? 'Daily cleanup on' : 'Daily cleanup off', p.enabled),
      run:
        storageRunLine(m.lastRun?.at, m.nextRunAt, m.lastRun?.reclaimedBytes) +
        (scan?.checkedAt ? ' · Last scan ' + storageClock(scan.checkedAt) : ''),
      actions:
        button('Edit maintenance policy', 'retention-maintenance-policy') +
        button('Scan now', 'retention-maintenance-scan'),
      details:
        'Current rollback evidence is always kept. Automatic cleanup runs daily while the server is idle. Unresolved updates and folders without confirmed completion stay protected.',
      alerts: storageRunErrors(m.lastRun),
    }) +
    (scan?.review
      ? `<section class="storage-section"><div class="section-head"><div><h2>Needs a decision</h2><p>${legacy ? `${consoleCount(legacy, 'folder')} · ${storageSize(scan.legacyBytes || 0)} ${legacy === 1 ? 'has' : 'have'} no completion record. FLYTIMP can’t prove ${legacy === 1 ? 'it is' : 'they are'} safe to remove.` : 'Review the scan to see why these folders are protected.'}</p></div>${button('Review legacy folders…', 'retention-maintenance-legacy')}</div></section>`
      : '') +
    `<section class="storage-section"><h2>Scan results</h2><p id="maintenance-scan-status" class="muted" role="status">${scan ? `${consoleCount(scan.folders, 'folder')} · ${storageSize(scan.totalBytes)} scanned` : 'Scan now to see folder decisions.'}</p>${scan?.entries ? maintenanceGroups(scan, true) : ''}${maintenanceRoots(m.roots)}</section>
  <section class="storage-section"><h2>Database &amp; audit</h2><p>${m.databaseBackupRunning ? 'Database backup running' : m.databaseBackup?.at ? 'Database backed up ' + esc(date(m.databaseBackup.at)) : 'No database backup recorded'} · Audit history kept for ${consoleCount(p.auditRetentionDays ?? 365, 'day')}${m.databasePruningBlocked ? ` · <span class="storage-warning">${esc(m.databasePruningBlocked)}</span>` : ''}</p></section>`
  );
}
function maintenanceRoots(roots) {
  const labels = { backup: 'Backups', update: 'Platform updates', legacy: 'Legacy staging' };
  return `<dl class="storage-roots">${Object.entries(roots || {})
    .map(
      ([kind, path]) =>
        `<div><dt>${esc(labels[kind] || kind)}</dt><dd>${storageId(path, 'managed path')}</dd></div>`,
    )
    .join('')}</dl>`;
}
const maintenanceFolderName = (entry) => entry.name || consoleLabel(entry.kind);
const compareMaintenanceFolders = (a, b) =>
  maintenanceFolderName(a).localeCompare(maintenanceFolderName(b), undefined, { numeric: true });

function maintenanceGroups(scan, canDelete = false) {
  const entries = scan.entries || [],
    groups = [
      ['Can be cleaned up', entries.filter((e) => e.eligible)],
      ['Kept', entries.filter((e) => e.verified && !e.eligible)],
      ['Needs a decision', entries.filter((e) => !e.verified)],
    ];
  return groups
    .map(([name, rows], index) => {
      const bytes = rows.reduce((sum, e) => sum + e.bytes, 0);
      const needsDecision = index === 2;
      const reasons = new Set(rows.flatMap((entry) => entry.reasons || []));
      const heading =
        needsDecision && reasons.size
          ? `<p class="muted">${[...reasons].map(esc).join(' · ')}</p>`
          : '';
      return `<details class="storage-maintenance-group"${index === 0 ? ' open' : ''}><summary>${name} <span class="muted">${consoleCount(rows.length, 'folder')} · ${storageSize(bytes)}</span></summary>${heading}${canDelete && index === 0 && rows.length ? button(`Delete ${consoleCount(rows.length, 'folder')}…`, 'retention-maintenance-delete', '', 'small danger') : ''}${
        rows.length
          ? `<ul class="storage-maintenance-rows storage-scan-rows">${rows
              .sort(compareMaintenanceFolders)
              .map(
                (entry) =>
                  `<li><strong>${esc(maintenanceFolderName(entry))}</strong><span class="muted">${entry.modifiedAt ? esc(date(new Date(entry.modifiedAt).toISOString())) : ''}</span><span class="storage-bytes">${storageSize(entry.bytes)}</span>${!needsDecision && entry.reasons?.length ? `<span class="storage-scan-reason muted">${entry.reasons.map(esc).join(' · ')}</span>` : ''}</li>`,
              )
              .join('')}</ul>`
          : '<p class="muted">No folders in this group.</p>'
      }</details>`;
    })
    .join('');
}

async function loadStorageOverview() {
  if (page !== 'storage-retention' || currentUser.role !== 'admin') return;
  const generation = ++storageOverviewGeneration,
    scope = retentionScope();
  storageOverviewLoading = true;
  try {
    const data =
      await /** @type {Promise<BrowserApiResult<`/storage/overview?tenantId=${string}`>>} */ (
        api('/storage/overview?tenantId=' + encodeURIComponent(scope.tenantId))
      );
    assertRetentionScope(scope);
    if (generation !== storageOverviewGeneration || page !== 'storage-retention') return;
    storageOverviewData = data;
    render();
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (generation === storageOverviewGeneration && page === 'storage-retention') {
      const target = $('#retention-loading');
      if (target) {
        target.setAttribute('role', 'alert');
        target.textContent =
          'Unable to load retention status. ' + error.message + ' Use Refresh to retry.';
      } else toast(error.message, true, scope.tenantId);
    }
  } finally {
    if (generation === storageOverviewGeneration) storageOverviewLoading = false;
  }
}
function bindStorageRetention() {
  const history = /** @type {HTMLFormElement | null} */ ($('#job-history-policy'));
  if (history)
    history.onsubmit = async (event) => {
      event.preventDefault();
      const submit = /** @type {HTMLButtonElement} */ (history.querySelector('button')),
        error = history.querySelector('#job-history-policy-error');
      submit.disabled = true;
      error.textContent = '';
      try {
        await api('/job-history/policy', 'PUT', {
          days: Number(new FormData(history).get('days')),
        });
        try {
          await refresh();
        } catch {
          toast('Job history saved. Reload the page to refresh the job lists.', true, true);
          return;
        }
        toast('Job history saved.', false, true);
      } catch (caughtError) {
        error.textContent = /** @type {Error} */ (caughtError).message;
      } finally {
        submit.disabled = false;
      }
    };
  if (page !== 'storage-retention') {
    storageOverviewGeneration++;
    storageOverviewLoading = false;
    return;
  }
  if (currentUser.role !== 'admin') return;
  if (
    !storageOverviewLoading &&
    (storageOverviewData?.tenantId !== tenantId ||
      storageOverviewData?.directoryId !== (state.tenant.directoryId || ''))
  )
    loadStorageOverview();
  document.querySelectorAll('[data-ledger-bytes]').forEach((node) => {
    const segment = /** @type {HTMLElement} */ (node);
    segment.style.flexGrow = segment.dataset.ledgerBytes;
  });
  const tick = /** @type {HTMLElement} */ ($('[data-ledger-target]'));
  if (tick) tick.style.insetInlineEnd = Number(tick.dataset.ledgerTarget) * 100 + '%';
  bindStorageCopy(document);
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-retention-section]')
  ).forEach(
    (el) =>
      (el.onclick = () => {
        storageSection = el.dataset.retentionSection;
        setConsoleTab('settings/storage/' + storageSection);
        render();
        $(`[data-retention-section="${storageSection}"]`)?.focus();
      }),
  );
  const filter = $('#retention-filter');
  if (filter) {
    const apply = () => {
      storageFilter = filter.value;
      let count = 0;
      /** @type {NodeListOf<HTMLTableRowElement>} */ (
        document.querySelectorAll('[data-retention-search]')
      ).forEach((row) => {
        row.hidden =
          !row.dataset.retentionSearch.includes(storageFilter.trim().toLowerCase()) ||
          (!!storageFacet && !JSON.parse(row.dataset.retentionDecisions).includes(storageFacet));
        if (!row.hidden) count++;
      });
      $('#retention-no-results').hidden = count > 0;
    };
    filter.oninput = apply;
    const facets = document.querySelectorAll('[data-retention-facet]');
    facets.forEach((node) => {
      const el = /** @type {HTMLButtonElement} */ (node);
      el.onclick = () => {
        storageFacet = el.dataset.retentionFacet;
        facets.forEach((facet) => facet.setAttribute('aria-pressed', String(facet === el)));
        apply();
      };
    });
    apply();
  }
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-action^="retention-"]')
  ).forEach(
    (el) =>
      (el.onclick = () =>
        perform(async () => {
          const action = el.dataset.action,
            a = storageOverviewData?.applications.find((a) => a.id === el.dataset.id),
            scope = retentionScope();
          if (action === 'retention-refresh') return loadStorageOverview();
          if (action === 'retention-server-policy') return storagePolicyForm();
          if (action === 'retention-local-delete') return storageCleanupForm();
          if (action === 'retention-local-picker' || action === 'retention-intune-picker')
            return storageAppPicker(action === 'retention-intune-picker', scope);
          if (action === 'retention-edit')
            return retentionPolicyForm(
              { ...a.policy, name: a.name, profileName: a.profileName, automation: a.automation },
              scope,
            );
          if (action === 'retention-enable')
            return retentionAutomationForm(
              { ...a.policy, name: a.name, profileName: a.profileName, automation: a.automation },
              scope,
            );
          if (action === 'retention-inherit') return followServerPolicyForm(a, scope);
          if (action === 'retention-intune') return intuneRetentionForm(a.id, a.intune);
          if (action === 'retention-intune-default') return customerIntuneRetentionForm();
          if (action === 'retention-intune-inherit') return followCustomerIntuneForm(a.id);
          if (action === 'retention-intune-preview') return intuneRetentionPreview(a, scope);
          if (action === 'retention-maintenance-policy') return maintenancePolicyForm();
          if (action === 'retention-maintenance-scan') return maintenanceScan(el);
          if (action === 'retention-maintenance-delete') return maintenanceDeleteForm();
          if (action === 'retention-maintenance-legacy') return maintenanceLegacyForm();
        })),
  );
}
function bindStorageCopy(root) {
  root.querySelectorAll('[data-retention-copy]').forEach((node) => {
    const el = /** @type {HTMLButtonElement} */ (node);
    el.onclick = () =>
      perform(async () => {
        await navigator.clipboard.writeText(el.dataset.retentionCopy);
        toast('Copied.');
      });
  });
}
function storageAppPicker(intune, scope) {
  const choices = storageOverviewData.applications.filter((a) =>
    intune ? a.intune.source === 'customer' : a.local.source === 'server',
  );
  modal(
    `<h2>${intune ? 'Add Intune version rule' : 'Add local package rule'}</h2><form id="storage-app-picker"><label>Application<select name="application" required><option value="">Choose an application</option>${choices.map((a) => `<option value="${esc(a.id)}">${esc(storageAppName(a))}</option>`).join('')}</select></label>${retentionDialogFooter('Continue')}</form>`,
  );
  bindRetentionCancel();
  $('#storage-app-picker').onsubmit = (event) => {
    event.preventDefault();
    const a = choices.find(
      (app) =>
        app.id === new FormData(/** @type {HTMLFormElement} */ (event.target)).get('application'),
    );
    if (a)
      return perform(() =>
        intune
          ? intuneRetentionForm(a.id)
          : retentionPolicyForm(
              { ...a.policy, name: a.name, profileName: a.profileName, automation: a.automation },
              scope,
            ),
      );
  };
}
// Refresh after a reviewed policy dialog closes; never refresh a form under the operator's cursor.
document.addEventListener('DOMContentLoaded', () =>
  $('#modal').addEventListener('close', () => {
    if (page === 'storage-retention') loadStorageOverview();
  }),
);
async function followServerPolicyForm(a, scope) {
  const pending = modalCheckpoint(true);
  const base = `/tenants/${scope.tenantId}/recipes/${a.id}/retention`,
    plan =
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/retention/inherit/preview`>>} */ (
        retentionApi(scope, base + '/inherit/preview', 'POST', {})
      );
  if (!pending()) return;
  modal(
    `<div class="storage-dialog"><h2>Follow the server policy?</h2><p>${esc(a.name)} will use the server’s local package rule: keep ${consoleCount(plan.policy.keepVersions, 'version', 'versions')} and retain older builds for ${consoleCount(plan.policy.maxAgeDays, 'day', 'days')}. Hourly cleanup is ${plan.policy.enabled ? 'on' : 'off'}.</p><p>This removes the application’s own rule, including its protected-version list, and disables its combined automatic schedule. Any separate Intune policy remains in place.</p><p>${consoleCount(plan.entries.filter((e) => e.selected).length, 'folder', 'folders')} would currently be eligible for global cleanup. File protections are checked again when cleanup runs.</p><div class="table-wrap"><table><thead><tr><th>Version / folder</th><th>Decision under server policy</th></tr></thead><tbody>${plan.entries.map((e) => `<tr><td>${(e.buildIds || []).map((id) => esc(state.build.find((b) => b.id === id)?.release?.version || id)).join(', ')}<small>${retentionDialogId(e.id)}</small></td><td>${e.selected ? 'Eligible for global cleanup' : e.reasons.map(esc).join('; ') || 'Within retention age'}</td></tr>`).join('')}</tbody></table></div><form id="inherit-retention-form"><label class="check-row"><input type="checkbox" name="confirm" required>Use this server policy for current and future local files</label><p id="inherit-retention-error" role="alert"></p>${retentionDialogFooter('Follow server policy')}</form></div>`,
    { wide: true },
  );
  bindRetentionCancel();
  $('#inherit-retention-form').onsubmit = async (e) => {
    e.preventDefault();
    const f = /** @type {BrowserForm} */ (e.target),
      b = /** @type {HTMLButtonElement} */ (f.querySelector('[type=submit]'));
    b.disabled = true;
    try {
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/retention`>>} */ (
        retentionApi(scope, base, 'DELETE', {
          revision: plan.revision,
          confirm: f.confirm.checked,
        })
      );
      if (f.isConnected && $('#modal').open) closeModal();
      toast('Application now follows the server policy.', false, scope.tenantId);
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (f.isConnected) {
        $('#inherit-retention-error').textContent = error.message;
        b.disabled = false;
      }
    }
  };
}
async function intuneRetentionPreview(a, scope, panel = undefined) {
  const reading = '<p role="status">Reading current assignments and references…</p>';
  if (panel) panel.innerHTML = reading;
  else modal('<h2>Checking Intune versions</h2>' + reading);
  const marker = panel || $('#modal-body h2');
  try {
    const plan = await /** @type {Promise<BrowserRetentionResponse>} */ (
      retentionApi(
        scope,
        `/tenants/${scope.tenantId}/recipes/${a.id}/${a.intune.source === 'combined' ? 'retention' : 'intune-retention'}/preview`,
        'POST',
        { fullScan: true, ...(a.intune.source === 'combined' ? { automatic: true } : {}) },
      )
    );
    if (!marker.isConnected || !$('#modal').open) return;
    const review = `<p>Current assignments and references under the saved rule. The latest Install and Update versions are kept.</p><div class="table-wrap"><table><thead><tr><th>Version</th><th>Deployment</th><th>Decision</th></tr></thead><tbody>${
      plan.entries
        .filter((e) => e.kind === 'intune')
        .sort(retentionVersionOrder)
        .map(
          (e) =>
            `<tr><td>${esc(e.version)}</td><td>${e.updatesOnly ? 'Update' : 'Install'}</td><td>${intuneVersionDecision(e)}</td></tr>`,
        )
        .join('') || '<tr><td colspan="3">No managed Intune versions.</td></tr>'
    }</tbody></table></div>`;
    if (panel) panel.innerHTML = review;
    else {
      modal(
        `<div class="storage-dialog"><h2>Intune versions · ${esc(a.name)}</h2>${review}<div class="dialog-footer"><button type="button" id="retention-dialog-cancel">Close</button></div></div>`,
        { wide: true },
      );
      bindRetentionCancel();
    }
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (!marker.isConnected || !$('#modal').open) return;
    if (panel)
      panel.innerHTML = `<p role="alert">Unable to check Intune versions. ${esc(error.message)}</p>`;
    else retentionReadError('Unable to check Intune versions', error);
  }
}

function maintenancePolicyForm() {
  const p = storageOverviewData.maintenance.policy;
  modal(`<div class="storage-dialog"><h2>Server maintenance policy</h2><p>Review the affected folders before saving. Automatic cleanup runs daily and keeps the current rollback backup.</p>
    <form id="maintenance-policy-form"><div class="field-grid maintenance-fields">
    ${retentionNumberField('keepBackups', 'Newest verified backups to keep', p.keepBackups, 1, 50)}
    ${retentionNumberField('backupDays', 'Minimum backup age', p.backupDays, 1, 3650, 'days')}
    ${retentionNumberField('stagingDays', 'Minimum completed staging age', p.stagingDays, 1, 365, 'days')}
    </div><label class="check-row"><input name="enabled" type="checkbox" ${p.enabled ? 'checked' : ''}>Run automatic cleanup daily</label><p class="error-text" role="alert"></p>${retentionDialogFooter('Scan & review')}</form></div>`);
  bindRetentionCancel();
  const form = /** @type {BrowserForm} */ ($('#maintenance-policy-form')),
    submit = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]'));
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    const { enabled, keepBackups, backupDays, stagingDays } = form.elements;
    submit.disabled = true;
    try {
      const plan = await api('/storage/maintenance/preview', 'POST', {
        policy: {
          enabled: enabled.checked,
          keepBackups: Number(keepBackups.value),
          backupDays: Number(backupDays.value),
          stagingDays: Number(stagingDays.value),
        },
      });
      if (form.isConnected && $('#modal').open) maintenancePolicyReview(plan);
    } catch (caught) {
      if (form.isConnected)
        form.querySelector('[role=alert]').textContent = /** @type {Error} */ (caught).message;
    } finally {
      if (form.isConnected) submit.disabled = false;
    }
  };
}
async function maintenanceScan(button) {
  const status = $('#maintenance-scan-status');
  status.textContent = 'Scanning managed folders…';
  button.disabled = true;
  try {
    await api('/storage/maintenance/preview', 'POST', {});
    await loadStorageOverview();
  } catch (caught) {
    if (status.isConnected) status.textContent = /** @type {Error} */ (caught).message;
  } finally {
    button.disabled = false;
  }
}
async function refreshMaintenanceResults() {
  try {
    await api('/storage/maintenance/preview', 'POST', {});
  } catch (caught) {
    toast(
      'Run Scan now to refresh folder decisions. ' + /** @type {Error} */ (caught).message,
      true,
      true,
    );
  }
}
function maintenancePolicyReview(plan) {
  const { policy } = plan;
  storageDecisionDialog({
    title: 'Review server maintenance policy',
    body: `<p>Keep newest ${consoleCount(policy.keepBackups, 'verified backup')} · Backups younger than ${consoleCount(policy.backupDays, 'day')} · Staging after ${consoleCount(policy.stagingDays, 'day')} · Daily cleanup ${policy.enabled ? 'on' : 'off'}</p><p>${storageSize(plan.totalBytes)} scanned · ${storageSize(plan.reclaimBytes)} reclaimable</p>${maintenanceGroups(plan)}${maintenanceRoots(storageOverviewData.maintenance.roots)}`,
    acknowledgement: policy.enabled
      ? 'Authorize future automatic deletion of eligible folders'
      : undefined,
    label: 'Save policy',
    onConfirm: async () => {
      await api('/storage/maintenance/policy', 'PUT', {
        policy,
        revision: plan.revision,
        confirm: true,
      });
      await refreshMaintenanceResults();
      return { message: 'Server maintenance policy saved.', error: false };
    },
  });
}
function maintenanceDeleteForm() {
  const { lastScan: scan, roots } = storageOverviewData.maintenance,
    entries = scan?.entries?.filter((e) => e.eligible) || [];
  if (!entries.length) return toast('Scan now to review eligible folders.');
  const count = consoleCount(entries.length, 'folder');
  storageDecisionDialog({
    title: 'Delete eligible maintenance folders?',
    body: `<p>${count} · ${storageSize(scan.reclaimBytes)} reclaimable</p>${maintenanceGroups(scan)}${maintenanceRoots(roots)}`,
    acknowledgement: 'Permanently delete the eligible folders shown above',
    label: `Delete ${count} (${storageSize(scan.reclaimBytes)})`,
    danger: true,
    onConfirm: async () => {
      const result = await api('/storage/maintenance/cleanup', 'POST', {
        revision: scan.revision,
        confirm: true,
      });
      await refreshMaintenanceResults();
      return {
        message:
          storageSize(result.reclaimedBytes) +
          ' reclaimed.' +
          (result.errors.length ? ' Some folders could not be removed.' : ''),
        error: !!result.errors.length,
      };
    },
  });
}
async function maintenanceLegacyForm() {
  const pending = modalCheckpoint(true);
  /** @type {{qualified: StorageMaintenanceEntry[], excluded: StorageMaintenanceEntry[], reason?: string, roots: Record<string, string>, revision: string}} */
  const plan = await /** @type {any} */ (api('/storage/maintenance/legacy/preview'));
  if (!pending()) return;
  const { qualified, excluded } = plan,
    total = qualified.reduce((n, e) => n + e.bytes, 0);
  qualified.sort(compareMaintenanceFolders);
  excluded.sort(compareMaintenanceFolders);
  const review = `<p>${qualified.length ? `${consoleCount(qualified.length, 'folder')} · ${storageSize(total)} qualify for acceptance.` : esc(plan.reason || 'No legacy folders qualify for acceptance.')} Accepting a folder records completion evidence. Standard maintenance rules then apply.</p>${maintenanceRoots(plan.roots)}
    ${excluded.length ? `<details class="storage-maintenance-group"><summary>Excluded folders (${excluded.length})</summary><ul class="storage-maintenance-rows">${excluded.map((e) => `<li><strong>${esc(e.name || consoleLabel(e.kind))}</strong><span class="muted">${esc(e.reason)}</span></li>`).join('')}</ul></details>` : ''}
    ${qualified.length ? `<div class="table-wrap"><table class="storage-review-table"><thead><tr><th>Folder</th><th>Last modified</th><th class="storage-bytes">Size</th></tr></thead><tbody>${qualified.map((e) => `<tr><td>${esc(e.name)}</td><td>${esc(date(new Date(e.modifiedAt).toISOString()))}</td><td class="storage-bytes">${storageSize(e.bytes)}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
  if (!qualified.length) {
    modal(
      `<div class="storage-dialog"><h2>Review legacy folders</h2>${review}<div class="dialog-footer"><button type="button" id="retention-dialog-cancel">Close</button></div></div>`,
      { wide: true },
    );
    bindRetentionCancel();
    bindStorageCopy($('#modal-body'));
    return;
  }
  storageDecisionDialog({
    title: 'Review legacy folders',
    body: review,
    acknowledgement: 'I confirm these folders are from completed upgrades',
    label: `Accept ${qualified.length} as completed`,
    onConfirm: async () => {
      const result =
        await /** @type {Promise<{accepted: string[], errors: {id: string, error: string}[], warnings?: {id: string, warning: string}[]}>} */ (
          /** @type {any} */ (
            api('/storage/maintenance/legacy/confirm', 'POST', {
              revision: plan.revision,
              confirm: true,
            })
          )
        );
      await refreshMaintenanceResults();
      return {
        message:
          `${consoleCount(result.accepted.length, 'folder')} accepted as completed.` +
          (result.errors.length
            ? ` ${consoleCount(result.errors.length, 'folder')} still need a decision.`
            : '') +
          (result.warnings?.length
            ? ` ${consoleCount(result.warnings.length, 'receipt cleanup warning')}. See the audit log for details.`
            : ''),
        error: !!(result.errors.length || result.warnings?.length),
      };
    },
  });
}
