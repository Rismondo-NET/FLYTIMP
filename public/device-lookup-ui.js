const deviceLookupActions = {
  syncDevice: 'Sync device',
  createDeviceLogCollectionRequest: 'Collect logs',
};

const deviceLookupRecent =
  /** @type {Map<string, {selector: string; value: string; label?: string}[]>} */ (new Map());
const deviceLookupModes = {
  name: 'Device name',
  upn: 'User principal name',
  deviceId: 'Managed device ID',
};
function deviceLookupScope() {
  return JSON.stringify([tenantId, state.tenant.directoryId]);
}
function deviceLookupQuery(selector, input) {
  const value = typeof input === 'string' ? input.trim() : '';
  if (
    !Object.hasOwn(deviceLookupModes, selector) ||
    !value ||
    value.length > 256 ||
    /[\p{Cc}\p{Cs}]/u.test(value)
  )
    return null;
  if (selector === 'deviceId' && !reportValidGraphId(value)) return null;
  return { selector, value };
}
function deviceLookupRoute() {
  if (typeof readConsoleRoute !== 'function') return null;
  const query = new URLSearchParams(readConsoleRoute().query);
  const keys = [...query.keys()];
  if (keys.length !== 1) return null;
  return deviceLookupQuery(keys[0], query.get(keys[0]));
}
function deviceLookupHref(query) {
  return (
    '#reporting/device-lookup?' +
    encodeURIComponent(query.selector) +
    '=' +
    encodeURIComponent(query.value)
  );
}
function deviceLookupRecentMarkup() {
  const recent = deviceLookupRecent.get(deviceLookupScope()) || [];
  return recent.length
    ? `<strong>Recent lookups</strong>${recent.map((query) => `<a href="${esc(deviceLookupHref(query))}">${esc(query.label || query.value)}</a>`).join('')}`
    : '';
}
function deviceLookupView() {
  const connected =
    tenantId !== 'local' &&
    state.tenant.directoryId &&
    state.tenant.connectionStatus === 'connected';
  const query = connected ? deviceLookupRoute() : null;
  return (
    title(
      '',
      'Device lookup',
      'Find a managed device and review its application outcomes and discovered software.',
    ) +
    (connected
      ? `<section class="panel report-search-panel"><form id="device-lookup-form" class="report-query"><label>Search by<select name="selector">${Object.entries(
          deviceLookupModes,
        )
          .map(
            ([key, label]) =>
              `<option value="${key}"${query?.selector === key ? ' selected' : ''}>${label}</option>`,
          )
          .join(
            '',
          )}</select></label><label>Search value<input name="query" type="search" value="${esc(query?.value || '')}" placeholder="Device name, user principal name or managed device ID" maxlength="256" required></label><button class="primary">Find device</button></form><div id="device-lookup-recent" class="report-recent">${deviceLookupRecentMarkup()}</div></section><div id="device-lookup-status" class="report-results" role="status">${query ? 'Looking up device…' : 'Enter a device name or user principal name to get started.'}</div><div id="device-lookup-results" class="report-result-stack"></div>`
      : reportConnectionNotice('look up managed devices'))
  );
}
function deviceWaitText(ms) {
  if (ms == null) return 'Duration unknown';
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'Less than one minute';
  const days = Math.floor(minutes / 1440),
    hours = Math.floor((minutes % 1440) / 60);
  return [
    days && consoleCount(days, 'day'),
    hours && consoleCount(hours, 'hour'),
    minutes % 60 && consoleCount(minutes % 60, 'minute'),
  ]
    .filter(Boolean)
    .join(' · ');
}

function deviceLookupOutcomes(data, showPrevious) {
  const needsInvestigation = (app) =>
    !!app.waiting ||
    app.rows.some((row) => row.waiting || ['failed', 'uninstallFailed'].includes(row.state));
  const order = (a, b) =>
    Number(needsInvestigation(b)) - Number(needsInvestigation(a)) || a.name.localeCompare(b.name);
  const apps = [
    ...[...data.appOutcomes].sort(order),
    ...(showPrevious ? [...(data.previousAppOutcomes || [])].sort(order) : []),
  ];
  if (!apps.length)
    return '<p class="empty">No saved application reports include this device. Open App reports to collect a report for its application.</p>';
  return `<div class="table-scroll report-data-table"><table data-managed-sort><thead><tr><th>Application</th><th>Observed outcome</th><th>Reported version</th><th>Waiting</th><th>Collected</th><th><span class="visually-hidden">Next step</span></th></tr></thead><tbody>${apps
    .map((app) => {
      const href = reportAppHref(app.appId),
        previous = reportSupersessionText(app);
      const investigate = href && reportValidGraphId(data.device.id) && needsInvestigation(app);
      return `<tr><td>${href ? `<a class="report-app-link" href="${esc(href)}">${esc(app.name)}</a>` : `<strong>${esc(app.name)}</strong>`}<small>${esc([reportPurposeLabel(app), app.version && 'Required ' + app.version, previous].filter(Boolean).join(' · ') || 'Version unknown')}</small></td><td>${
        app.rows
          .map((row) => {
            const outcome = row.waiting ? 'waiting' : row.state;
            return `<div class="report-observation">${reportChip(reportStateNames[outcome] || 'Unknown', reportStateTones[outcome])}${reportFreshnessChip(row.freshness)}${row.conflicting ? '<small>Conflicting evidence</small>' : ''}<small>${esc([row.detail, row.errorHex ?? row.errorCode].filter((v) => v != null && v !== '').join(' · '))}</small></div>`;
          })
          .join('') || 'No observation'
      }</td><td>${esc([...new Set(app.rows.map((row) => row.installedVersion || row.reportedVersion).filter(Boolean))].join(', ') || 'Unknown')}</td><td>${app.waiting ? `<strong>${esc(deviceWaitText(app.waiting.durationMs))}</strong><small>${esc(app.waiting.reason || 'Reason unavailable')}</small>${app.waiting.since ? `<small>Since ${date(app.waiting.since)}</small>` : ''}` : '—'}</td><td>${date(app.collectedAt)}${app.complete ? '' : '<small>Partial export</small>'}</td><td>${investigate ? `<button type="button" class="report-app-link" data-lookup-investigate="${esc(app.appId)}">Investigate device</button>` : ''}</td></tr>`;
    })
    .join('')}</tbody></table></div>`;
}
function deviceLookupResults(data, canAct, showPrevious = readReportingShowPrevious()) {
  const device = data.device;
  if (!device)
    return `<section class="panel"><div class="report-section-heading"><h2>Matching devices</h2>${data.matchesTruncated ? '<p>First 50 matches. Refine the name or user to narrow the results.</p>' : ''}</div><div class="table-scroll report-data-table"><table><thead><tr><th>Device</th><th>User</th><th>Platform</th><th>Last sync</th></tr></thead><tbody>${data.matches.map((match) => `<tr><td><a class="report-app-link" href="${esc(deviceLookupHref({ selector: 'deviceId', value: match.id }))}">${esc(match.name || 'Managed device')}</a></td><td>${esc(match.userPrincipalName || 'Unknown')}</td><td>${esc(match.operatingSystem || 'Unknown')}</td><td>${date(match.lastSyncDateTime)}</td></tr>`).join('')}</tbody></table></div></section>`;
  const remediation = data.remediationEvidence,
    software = data.software;
  return `<section class="report-operation" aria-label="Managed device"><div class="report-operation-state"><h2>${esc(device.name || 'Managed device')}</h2><span>${esc(device.operatingSystem || 'Platform unknown')}</span>${device.userPrincipalName ? `<span>${esc(device.userPrincipalName)}</span>` : ''}<span>Last sync ${date(device.lastSyncDateTime)}</span></div>${
    canAct
      ? `<div class="report-operation-actions">${Object.entries(deviceLookupActions)
          .map(
            ([id, label]) => `<button type="button" data-device-action="${id}">${label}</button>`,
          )
          .join('')}</div>`
      : ''
  }</section>
  <section class="panel"><div class="report-section-heading"><h2>Application outcomes</h2>${data.previousAppOutcomes?.length ? `<label class="report-inline-check"><input type="checkbox" id="device-lookup-previous"${showPrevious ? ' checked' : ''}>Show previous versions (${data.previousAppOutcomes.length})</label>` : ''}</div><div id="device-lookup-outcomes">${deviceLookupOutcomes(data, showPrevious)}</div></section>
  <details class="panel report-secondary"><summary>Remediation evidence</summary>${
    remediation
      ? `<p>Detection: ${esc(consoleLabel(remediation.detectionState))} · Remediation: ${esc(consoleLabel(remediation.remediationState))} · Collected ${esc(date(remediation.collectedAt))}</p>${remediation.firstFailedAt ? `<p>First failure ${esc(date(remediation.firstFailedAt))} · ${remediation.recoveredAt ? 'Recovered ' + esc(date(remediation.recoveredAt)) : 'Recovery unobserved'}</p>` : ''}${remediation.env ? `<p>Intune Management Extension: ${esc(consoleLabel(remediation.env.ime))} · Free disk ${esc(remediation.env.gb)} GiB</p>` : ''}${
          remediation.markers?.length
            ? `<div class="table-wrap"><table><thead><tr><th>Marker</th><th>Phase</th><th>State</th><th>Version</th><th>Attempts</th><th>Exit code</th><th>Last attempt</th><th>Last success</th></tr></thead><tbody>${remediation.markers.map((marker) => `<tr><td>${esc(marker.markerId)}</td><td>${esc(consoleLabel(marker.phase))}</td><td>${esc(consoleLabel(marker.state))}</td><td>${esc(marker.version)}</td><td>${esc(marker.attempts)}</td><td>${esc(marker.exitCode)}</td><td>${esc(date(marker.lastAttemptAt))}</td><td>${esc(date(marker.lastSuccessAt))}</td></tr>`).join('')}</tbody></table></div>`
            : '<p>No attempt markers recorded.</p>'
        }${
          remediation.history?.length
            ? `<details><summary>Marker history</summary><ul>${remediation.history
                .map(
                  (entry) =>
                    `<li>${esc(date(entry.at))} · ${esc(
                      Object.entries(entry.states || {})
                        .map(([id, value]) => id + ' ' + value)
                        .join(', '),
                    )}${entry.reevalAt ? ' · Re-evaluated ' + esc(date(entry.reevalAt)) : ''}</li>`,
                )
                .join('')}</ul></details>`
            : ''
        }${remediation.re ? `<p>Re-evaluations: ${esc(remediation.re.n)} · Last ${esc(date(remediation.re.l))}${remediation.re.rb ? ' · Reboot requested' : ''}</p>` : ''}${
          Object.keys(remediation.outcomes || {}).length
            ? `<details><summary>Recorded remediation outcomes</summary><ul>${Object.entries(
                remediation.outcomes,
              )
                .map(
                  ([marker, result]) =>
                    `<li>${esc(marker)} · Attempted ${esc(date(result.attemptedAt))} · Recovered ${esc(date(result.recoveredAt))}</li>`,
                )
                .join('')}</ul></details>`
            : ''
        }`
      : '<p>No stored remediation evidence for this device.</p>'
  }</details>
  <section class="panel"><div class="report-section-heading"><h2>Discovered software</h2>${software.items.length ? '<label>Search discovered software<input id="device-lookup-software-search" type="search" placeholder="Name, publisher, version or platform"></label>' : ''}</div>${
    !software.available
      ? `<p class="notice">${esc(failureText(software.error) || 'Device software inventory is unavailable. Use Find device to try again.')}</p>`
      : software.items.length
        ? `<p id="device-lookup-software-count" class="report-results" role="status">${consoleCount(software.items.length, 'software item')}</p><div class="table-scroll report-data-table"><table data-managed-sort><thead><tr><th>Software</th><th>Version</th><th>Publisher</th><th>Platform</th></tr></thead><tbody>${software.items.map((item, index) => `<tr data-lookup-software-index="${index}"><td>${esc(item.name)}</td><td>${esc(item.version || 'Unknown')}</td><td>${esc(item.publisher || 'Unknown')}</td><td>${esc(item.platform || 'Unknown')}</td></tr>`).join('')}</tbody></table></div>`
        : '<p>Intune returned no discovered software. Look up another device or return after its next sync.</p>'
  }</section>`;
}

function reviewDeviceAction(customer, data, action, current) {
  if (!Object.hasOwn(deviceLookupActions, action) || !current()) return;
  const { device, directoryRevision } = data,
    label = deviceLookupActions[action];
  modal(
    `<h2>${label}</h2><p>Request ${action === 'syncDevice' ? 'an Intune sync' : 'Intune diagnostic log collection'} for <strong>${esc(device.name)}</strong> in ${esc(state.tenant.name)}. Intune processes the request in the background.</p><form id="device-action-form"><p id="device-action-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="device-action-cancel" autofocus>Cancel</button><button type="submit" class="primary">${label}</button></div></form>`,
  );
  $('#device-action-cancel').onclick = closeModal;
  const form = /** @type {BrowserForm} */ ($('#device-action-form'));
  const error = $('#device-action-error');
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!current() || !form.isConnected) return;
    const submit = /** @type {HTMLButtonElement} */ (event.submitter);
    if (submit.disabled) return;
    error.textContent = '';
    submit.disabled = true;
    try {
      await api(
        `/tenants/${encodeURIComponent(customer)}/device-lookup/${encodeURIComponent(device.id)}/actions`,
        'POST',
        {
          action,
          directoryRevision,
          confirmDeviceId: device.id,
        },
      );
      if (form.isConnected && current()) {
        closeModal();
        toast(label + ' request accepted by Intune.');
      }
    } catch (caught) {
      const failure = /** @type {BrowserServiceError} */ (caught);
      if (form.isConnected && current())
        error.textContent =
          failure.status === 403 && /DeviceManagementManagedDevices\./.test(failure.original)
            ? failure.message.replace(/\.?$/, '.') +
              ' This action requires an optional Microsoft Graph application permission with administrator consent.'
            : failure.message;
    } finally {
      submit.disabled = false;
    }
  };
}

function bindDeviceLookup() {
  const form = /** @type {BrowserForm} */ ($('#device-lookup-form'));
  if (!form) return;
  const customer = tenantId,
    scope = deviceLookupScope(),
    results = $('#device-lookup-results'),
    status = $('#device-lookup-status');
  let generation = 0;
  async function load(query) {
    const request = ++generation;
    const current = () =>
      results.isConnected && scope === deviceLookupScope() && request === generation;
    results.setAttribute('aria-busy', 'true');
    status.setAttribute('role', 'status');
    status.textContent = 'Looking up device…';
    try {
      const data = await /** @type {Promise<BrowserDeviceLookupResults>} */ (
        /** @type {unknown} */ (
          api(
            `/tenants/${encodeURIComponent(customer)}/device-lookup?${new URLSearchParams([[query.selector, query.value]])}`,
          )
        )
      );
      if (!current()) return;
      const recent = deviceLookupRecent.get(scope) || [];
      deviceLookupRecent.set(
        scope,
        [
          { ...query, label: query.selector === 'deviceId' ? data.device?.name : undefined },
          ...recent.filter(
            (item) => item.selector !== query.selector || item.value !== query.value,
          ),
        ].slice(0, 5),
      );
      $('#device-lookup-recent').innerHTML = deviceLookupRecentMarkup();
      results.innerHTML = deviceLookupResults(data, currentUser.role !== 'viewer');
      status.textContent = data.device
        ? `Showing ${data.device.name || 'managed device'}`
        : consoleCount(data.matches.length, 'matching device');
      results.querySelectorAll('button[data-device-action]').forEach((node) => {
        const control = /** @type {HTMLButtonElement} */ (node);
        control.onclick = () =>
          reviewDeviceAction(customer, data, control.dataset.deviceAction, current);
      });
      const bindInvestigation = () =>
        results.querySelectorAll('button[data-lookup-investigate]').forEach((node) => {
          const control = /** @type {HTMLButtonElement} */ (node);
          control.onclick = () =>
            perform(() => troubleshootingForm(control.dataset.lookupInvestigate, data.device.id));
        });
      bindInvestigation();
      $('#device-lookup-previous')?.addEventListener('change', (event) => {
        const checked = /** @type {HTMLInputElement} */ (event.target).checked;
        saveReportingShowPrevious(checked);
        $('#device-lookup-outcomes').innerHTML = deviceLookupOutcomes(data, checked);
        bindInvestigation();
      });
      $('#device-lookup-software-search')?.addEventListener('input', (event) => {
        const needle = /** @type {HTMLInputElement} */ (event.target).value.trim().toLowerCase();
        let matches = 0;
        results.querySelectorAll('[data-lookup-software-index]').forEach((node) => {
          const row = /** @type {HTMLTableRowElement} */ (node);
          const item = data.software.items[Number(row.dataset.lookupSoftwareIndex)];
          row.hidden = ![item.name, item.version, item.publisher, item.platform]
            .join(' ')
            .toLowerCase()
            .includes(needle);
          if (!row.hidden) matches++;
        });
        $('#device-lookup-software-count').textContent = matches
          ? `${matches} of ${data.software.items.length} software items`
          : 'No matching software. Clear the search to see all items.';
      });
    } catch (error) {
      if (!current()) return;
      results.innerHTML = '';
      status.setAttribute('role', 'alert');
      status.textContent =
        /** @type {Error} */ (error).message +
        ' Check the search or the customer’s Intune connection, then use Find device again.';
    } finally {
      if (current()) results.setAttribute('aria-busy', 'false');
    }
  }
  form.onsubmit = (event) => {
    event.preventDefault();
    const fields = new FormData(form);
    const query = deviceLookupQuery(fields.get('selector'), fields.get('query'));
    if (!query) {
      status.setAttribute('role', 'alert');
      status.textContent =
        'Enter a device name or user principal name, or enter a valid managed device ID.';
      return;
    }
    const href = deviceLookupHref(query);
    if (location.hash === href) load(query);
    else location.hash = href;
  };
  const query = deviceLookupRoute();
  if (query) load(query);
  else if (typeof readConsoleRoute === 'function' && readConsoleRoute().query) {
    status.setAttribute('role', 'alert');
    status.textContent =
      'This device link is invalid. Enter a device name, user or managed device ID above.';
  }
}
