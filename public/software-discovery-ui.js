const softwareDiscoveryCache = /** @type {Map<string, BrowserSoftwareInventory>} */ (new Map()),
  softwareDiscoveryLoads = /** @type {Map<string, Promise<void>>} */ (new Map());
function softwareDiscoveryConnectionStatus(data) {
  const sync = data?.sync || data || {};
  return `<p>Installed software permission: <strong>${esc(consoleLabel(sync.permissionStatus || 'Not tested'))}</strong>. Requires <code>DeviceManagementManagedDevices.Read.All</code> application permission and administrator consent. <a href="#software">Open installed software</a></p>${sync.permissionError || sync.error ? `<p class="error-text" role="alert">${esc(failureText(sync.permissionError || sync.error))}</p>` : ''}`;
}
const softwareDiscoveryViews =
  /** @type {Map<string, {q: string, status: string, platform: string, architecture: string, grouped: boolean, page: number}>} */ (
    new Map()
  );
const softwarePageSize = 25;
const softwareManagementStates = ['managed', 'unmanaged', 'ambiguous', 'unsupported', 'waiting'];
function softwareViewState() {
  const key = JSON.stringify([tenantId, state.tenant.directoryId]);
  if (!softwareDiscoveryViews.has(key))
    softwareDiscoveryViews.set(key, {
      q: '',
      status: '',
      platform: '',
      architecture: '',
      grouped: false,
      page: 0,
    });
  return softwareDiscoveryViews.get(key);
}
/** @param {BrowserSoftwareApp[]} apps */
function softwareVisibleRows(apps, view) {
  const needle = view.q.trim().toLowerCase();
  return apps.filter(
    (app) =>
      (!view.platform || app.platform === view.platform) &&
      (!view.architecture || app.architecture === view.architecture) &&
      (!needle || [app.name, app.publisher, app.version].join(' ').toLowerCase().includes(needle)),
  );
}
/** @param {BrowserSoftwareApp[]} apps */
function softwareDisplayRows(apps, grouped) {
  const groups = new Map();
  for (const [index, app] of apps.entries()) {
    const key = grouped
      ? JSON.stringify(
          [app.name, app.publisher, app.platform, app.architecture].map((value) =>
            String(value || '')
              .trim()
              .toLowerCase(),
          ),
        )
      : String(index);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(app);
  }
  return [...groups.values()]
    .map((records) => ({
      records,
      app: records[0],
      devices: records.some((app) => Number.isFinite(app.deviceCount))
        ? records.reduce((sum, app) => sum + (app.deviceCount ?? 0), 0)
        : null,
      partial: records.some((app) => !Number.isFinite(app.deviceCount)),
    }))
    .sort((a, b) => (b.devices ?? -1) - (a.devices ?? -1) || a.app.name.localeCompare(b.app.name));
}
function softwareManagementCounts(apps, active) {
  return softwareManagementStates
    .map(
      (status) =>
        `<button type="button" class="report-count-control" data-software-management="${status}" aria-pressed="${status === active}"><span>${esc(consoleLabel(status))}</span><strong>${consoleNumber(apps.filter((app) => app.status === status).length)}</strong></button>`,
    )
    .join('');
}
function softwareVersionLabel(records) {
  const versions = [...new Set(records.map((app) => app.version).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );
  if (versions.length === 0) return 'Version not reported';
  if (versions.length === 1) return versions[0];
  if (versions.every((v) => /^\d+(?:\.\d+)*$/.test(v)))
    return `${versions[0]} – ${versions.at(-1)}`;
  return `${versions.length} reported versions`;
}
function softwareReviewLabel(app) {
  return app.status === 'managed' ? 'Review software match' : 'Manage software';
}
function softwareMenu(app, index) {
  if (currentUser.role === 'viewer' || !app.id) return '';
  return reportPopoverMenu(
    `software-menu-${index}`,
    'More actions for ' + app.name,
    `<button type="button" data-software-review="${esc(app.id)}">${softwareReviewLabel(app)}</button>`,
  );
}
function softwareRowsMarkup(rows, total, pageIndex, hasSnapshot) {
  const count = total
    ? `${pageIndex * softwarePageSize + 1}–${Math.min(total, (pageIndex + 1) * softwarePageSize)} of ${consoleCount(total, 'result')}`
    : '0 results';
  const architectureNotReported = rows.length > 0 && rows.every(({ app }) => !app.architecture);
  return `<p class="report-results" role="status">${esc(count)}${architectureNotReported ? ' · Architecture not reported' : ''}</p>${
    rows.length
      ? `<div class="table-scroll report-data-table"><table class="report-software-table" data-managed-sort><thead><tr><th>Software</th><th>Version</th><th>Platform</th><th class="report-number" aria-sort="descending">Devices</th><th>Management</th>${currentUser.role === 'viewer' ? '' : '<th class="row-action-heading">Actions</th>'}</tr></thead><tbody>${rows
          .map(({ app, records, devices, partial }, index) => {
            const grouped = records.length > 1;
            const name = esc(app.name || 'Unnamed software');
            const versions = grouped
              ? `<button type="button" class="report-app-link" data-software-group="${index}">${esc(softwareVersionLabel(records))}</button><small>${consoleCount(records.length, 'inventory row')}</small>`
              : esc(app.version || 'Not reported');
            const devicesText = devices == null ? 'Unknown' : consoleNumber(devices);
            const confidence =
              app.confidence && app.confidence !== 'none'
                ? consoleLabel(app.confidence) + ' confidence'
                : 'No match';
            const evidence = app.evidence?.[0];
            const reason =
              evidence ===
              'Several identities or missing publisher evidence require manual resolution'
                ? 'Several identities or no publisher evidence'
                : evidence;
            const review = grouped
              ? esc(
                  [
                    ...new Set(
                      records.map((record) =>
                        record.status === 'waiting'
                          ? 'Waiting for the WinGet list'
                          : consoleLabel(record.status),
                      ),
                    ),
                  ].join(' · '),
                )
              : app.status === 'waiting'
                ? badge('waiting', 'Waiting for the WinGet list')
                : badge(app.status, consoleLabel(app.status)) +
                  `<small>${esc(confidence)}${reason ? ' · ' + esc(reason) : ''}</small>`;
            return `<tr data-software-state="${esc(app.status)}"><td><strong>${name}</strong><small>${esc(app.publisher || 'Publisher not reported')}</small></td><td>${versions}</td><td>${esc(consoleLabel(app.platform || 'Platform unknown'))}${architectureNotReported ? '' : `<small>${esc(app.architecture || 'Architecture unknown')}</small>`}</td><td class="report-number">${grouped ? `${partial && devices != null ? 'At least ' : ''}${devicesText}<small>Counts can overlap</small>` : app.id ? `<span class="report-device-count"><button type="button" class="report-app-link" data-software-devices="${esc(app.id)}" aria-label="Reported devices for ${name}">${devicesText}</button></span>` : devicesText}</td><td>${review}</td>${currentUser.role === 'viewer' ? '' : `<td class="report-actions-cell">${grouped ? '' : softwareMenu(app, index)}</td>`}</tr>`;
          })
          .join('')}</tbody></table></div>`
      : `<p class="empty">${hasSnapshot ? 'No matching software. Clear filters to see the saved inventory.' : 'No inventory snapshot yet. An operator can use Refresh from Intune after granting inventory read permission.'}</p>`
  }${total > softwarePageSize ? `<div class="report-pagination" aria-label="Software result pages"><button type="button" data-software-page="${pageIndex - 1}"${pageIndex === 0 ? ' disabled' : ''}>Previous page</button><span>Page ${pageIndex + 1} of ${Math.ceil(total / softwarePageSize)}</span><button type="button" data-software-page="${pageIndex + 1}"${(pageIndex + 1) * softwarePageSize >= total ? ' disabled' : ''}>Next page</button></div>` : ''}`;
}
function softwarePageRows(apps, view) {
  const available = softwareVisibleRows(apps, view);
  const all = softwareDisplayRows(
    available.filter((app) => !view.status || app.status === view.status),
    view.grouped,
  );
  view.page = Math.min(view.page, Math.max(0, Math.ceil(all.length / softwarePageSize) - 1));
  return {
    available,
    total: all.length,
    rows: all.slice(view.page * softwarePageSize, (view.page + 1) * softwarePageSize),
  };
}
function softwareFilterOptions(values, selected, fallback) {
  return (
    `<option value="">${fallback}</option>` +
    [...new Set(values.filter(Boolean))]
      .sort()
      .map(
        (value) =>
          `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(consoleLabel(value))}</option>`,
      )
      .join('')
  );
}
function installedSoftware() {
  if (tenantId === 'local' || !state.tenant?.directoryId)
    return (
      title('', 'Installed software', 'Review the software reported by managed devices.') +
      reportConnectionNotice('read installed software')
    );
  let data = softwareDiscoveryCache.get(tenantId);
  if (data && data.directoryId !== state.tenant.directoryId) {
    softwareDiscoveryCache.delete(tenantId);
    data = null;
  }
  const sync = data?.sync || {},
    editable = currentUser.role !== 'viewer',
    view = softwareViewState();
  const apps = data?.apps || [],
    result = softwarePageRows(apps, view);
  return (
    title(
      '',
      'Installed software',
      'Review software reported by devices and find the applications with the widest footprint.',
      editable ? '<button id="software-refresh" class="primary">Refresh from Intune</button>' : '',
    ) +
    `<section class="report-operation" aria-label="Inventory snapshot"><p id="software-inventory-status" role="status">${data ? `${sync.checkedAt ? `${consoleCount(apps.length, 'record')} · snapshot from ${date(sync.checkedAt)}${sync.stale ? ' <span class="status-chip stale">Stale</span>' : ''}` : 'No inventory snapshot yet'}${sync.syncing ? ' · refresh running' : ''}` : 'Loading saved inventory…'}</p><details class="report-inventory-settings"><summary>Coverage &amp; refresh schedule</summary>${softwareDiscoveryConnectionStatus(sync)}<p>${esc(sync.coverage || 'Intune inventory is delayed and omits unmanaged software on personal devices.')}</p><p>Managed means a matching customer recipe exists. Device counts across versions can overlap.</p>${editable ? `<p>A saved schedule overrides daily refresh. Turn it off to pause automatic refreshes.</p><form id="software-schedule" class="report-query"><label class="report-inline-check"><input type="checkbox" name="enabled" ${sync.config?.enabled ? 'checked' : ''}>Refresh on a schedule</label><label>Interval (hours)<input type="number" name="intervalHours" min="1" max="168" value="${Number(sync.config?.intervalHours) || 24}" required></label><button>Save schedule</button></form>` : ''}</details></section><section class="panel report-inventory"><div id="software-management-counts" class="report-counts" aria-label="Software by management state">${softwareManagementCounts(result.available, view.status)}</div><div class="report-filters report-software-filters"><label class="report-search">Search installed software<input id="software-search" type="search" value="${esc(view.q)}" placeholder="Name, publisher or version"></label><label>Management state<select id="software-filter">${softwareFilterOptions(softwareManagementStates, view.status, 'All states')}</select></label><label>Platform<select id="software-platform">${softwareFilterOptions(
      apps.map((app) => app.platform),
      view.platform,
      'All platforms',
    )}</select></label><label>Architecture<select id="software-architecture">${softwareFilterOptions(
      apps.map((app) => app.architecture),
      view.architecture,
      'All architectures',
    )}</select></label><label class="report-inline-check"><input id="software-group" type="checkbox"${view.grouped ? ' checked' : ''}>Group by software name</label><button type="button" id="software-clear">Clear filters</button></div><div id="software-results">${data ? softwareRowsMarkup(result.rows, result.total, view.page, !!sync.checkedAt || apps.length > 0) : ''}</div></section>`
  );
}
async function loadSoftwareDiscovery(force = false) {
  const scope = tenantId,
    directory = state.tenant.directoryId;
  if (scope === 'local' || !directory) return;
  const key = JSON.stringify([scope, directory]);
  if (softwareDiscoveryLoads.has(key)) return softwareDiscoveryLoads.get(key);
  const request = (async () => {
    try {
      const data = await api(
        `/tenants/${scope}/software-discovery${force ? '/refresh' : ''}`,
        force ? 'POST' : 'GET',
        force ? {} : undefined,
      );
      if (
        data.directoryId !== directory ||
        scope !== tenantId ||
        directory !== state.tenant.directoryId
      )
        return;
      softwareDiscoveryCache.set(scope, data);
      if (page === 'software') render();
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (
        scope === tenantId &&
        directory === state.tenant.directoryId &&
        $('#software-inventory-status')
      )
        $('#software-inventory-status').textContent =
          error.message + ' Check the connection and use Refresh from Intune to try again.';
      throw error;
    } finally {
      softwareDiscoveryLoads.delete(key);
    }
  })();
  softwareDiscoveryLoads.set(key, request);
  return request;
}
let softwareWingetTimer;
function watchSoftwareWinget() {
  clearTimeout(softwareWingetTimer);
  const scope = tenantId,
    data = softwareDiscoveryCache.get(scope);
  if (!data?.apps?.some((app) => app.status === 'waiting' || app.waitingForWinget)) return;
  const current = () =>
    page === 'software' &&
    scope === tenantId &&
    data === softwareDiscoveryCache.get(scope) &&
    data.directoryId === state.tenant.directoryId;
  // A local list refresh does not change the Intune inventory snapshot.
  softwareWingetTimer = setTimeout(async () => {
    if (!current()) return;
    try {
      const result = await api('/catalogue?provider=winget&limit=1');
      if (!current()) return;
      if (!result.winget) {
        await loadSoftwareDiscovery();
        return;
      }
    } catch {
      /* Keep the saved inventory visible while offline. */
    }
    if (current()) watchSoftwareWinget();
  }, 30000);
}
function bindSoftwareDiscovery() {
  if (page !== 'software' || tenantId === 'local' || !state.tenant?.directoryId) return;
  if (!softwareDiscoveryCache.has(tenantId)) loadSoftwareDiscovery().catch(() => {});
  else watchSoftwareWinget();
  const scope = tenantId,
    directory = state.tenant.directoryId;
  const view = softwareViewState();
  /** @type {Record<string, HTMLInputElement | HTMLSelectElement>} */
  const controls = {
    q: $('#software-search'),
    status: $('#software-filter'),
    platform: /** @type {HTMLSelectElement} */ ($('#software-platform')),
    architecture: /** @type {HTMLSelectElement} */ ($('#software-architecture')),
  };
  const results = $('#software-results'),
    counts = $('#software-management-counts');
  const draw = (focus = '') => {
    const data = softwareDiscoveryCache.get(scope);
    if (!data || data.directoryId !== directory) return;
    const result = softwarePageRows(data.apps, view);
    counts.innerHTML = softwareManagementCounts(result.available, view.status);
    results.innerHTML = softwareRowsMarkup(
      result.rows,
      result.total,
      view.page,
      !!data.sync?.checkedAt || data.apps.length > 0,
    );
    bindReportMenus(results);
    if (focus) /** @type {HTMLElement | null} */ (document.querySelector(focus))?.focus();
  };
  for (const [field, control] of Object.entries(controls))
    control.addEventListener(field === 'q' ? 'input' : 'change', () => {
      view[field] = control.value;
      view.page = 0;
      draw();
    });
  $('#software-group').onchange = () => {
    view.grouped = /** @type {HTMLInputElement} */ ($('#software-group')).checked;
    view.page = 0;
    draw();
  };
  $('#software-clear').onclick = () => {
    for (const [field, control] of Object.entries(controls)) {
      view[field] = '';
      control.value = '';
    }
    view.page = 0;
    draw('#software-search');
  };
  counts.onclick = (event) => {
    const control = /** @type {HTMLElement | null} */ (
      /** @type {Element} */ (event.target).closest('[data-software-management]')
    );
    if (!control) return;
    const status = control.dataset.softwareManagement;
    view.status = view.status === status ? '' : status;
    view.page = 0;
    controls.status.value = view.status;
    draw(`[data-software-management="${status}"]`);
  };
  results.onclick = (event) => {
    const control = /** @type {HTMLElement | null} */ (
      /** @type {Element} */ (event.target).closest('button')
    );
    if (!control) return;
    if (control.dataset.softwarePage !== undefined) {
      view.page = Number(control.dataset.softwarePage);
      draw('.report-pagination button:not(:disabled)');
    } else if (control.dataset.softwareDevices) {
      perform(() => softwareDiscoveryDevices(control.dataset.softwareDevices));
    } else if (control.dataset.softwareReview) {
      perform(() => softwareDiscoveryReview(control.dataset.softwareReview));
    } else if (control.dataset.softwareGroup !== undefined) {
      const data = softwareDiscoveryCache.get(scope);
      const group = softwarePageRows(data.apps, view).rows[Number(control.dataset.softwareGroup)];
      if (group) softwareDiscoveryVersions(group.records);
    }
  };
  bindReportMenus(results);
  $('#software-refresh')?.addEventListener('click', () =>
    perform(() => loadSoftwareDiscovery(true)),
  );
  $('#software-schedule')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const form = /** @type {BrowserForm} */ (event.target);
    perform(async () => {
      await api(`/tenants/${scope}/software-discovery/config`, 'PUT', {
        enabled: form.enabled.checked,
        intervalHours: Number(form.intervalHours.value),
      });
      if (scope === tenantId && directory === state.tenant.directoryId) {
        await loadSoftwareDiscovery();
        toast('Installed software schedule saved.', false, scope);
      }
    });
  });
}
/** @param {BrowserSoftwareApp[]} records */
function softwareDiscoveryVersions(records) {
  modal(
    `<h2>Versions of ${esc(records[0].name)}</h2><p>Device counts can overlap across inventory rows. Open a row’s device list for its exact version.</p><div class="table-scroll report-data-table"><table><thead><tr><th>Version</th><th>Devices</th><th>Management</th></tr></thead><tbody>${records.map((app) => `<tr><td>${esc(app.version || 'Not reported')}</td><td><button type="button" class="report-app-link" data-software-devices="${esc(app.id)}">${app.deviceCount == null ? 'View devices' : consoleNumber(app.deviceCount)}</button></td><td>${badge(app.status, consoleLabel(app.status))} ${currentUser.role === 'viewer' ? '' : `<button type="button" class="report-app-link" data-software-review="${esc(app.id)}">${softwareReviewLabel(app)}</button>`}</td></tr>`).join('')}</tbody></table></div>`,
    { wide: true },
  );
  $('#modal-body')
    .querySelectorAll('button[data-software-devices], button[data-software-review]')
    .forEach((node) => {
      const control = /** @type {HTMLButtonElement} */ (node);
      control.onclick = () =>
        perform(() =>
          control.dataset.softwareDevices
            ? softwareDiscoveryDevices(control.dataset.softwareDevices)
            : softwareDiscoveryReview(control.dataset.softwareReview),
        );
    });
}
async function softwareDiscoveryDevices(id) {
  const scope = tenantId,
    directory = state.tenant.directoryId,
    app = softwareDiscoveryCache.get(scope)?.apps.find((a) => a.id === id);
  if (!app) return;
  modal(`<h2>${esc(app.name)} · devices</h2><p role="status">Loading all device pages…</p>`, {
    wide: true,
  });
  const loading = $('#modal-body')?.firstElementChild;

  const current = () =>
    scope === tenantId &&
    directory === state.tenant.directoryId &&
    $('#modal').open &&
    loading?.isConnected;
  let data;
  try {
    data = await api(`/tenants/${scope}/software-discovery/${encodeURIComponent(id)}/devices`);
  } catch (error) {
    if (current())
      modal(
        `<h2>${esc(app.name)} · devices</h2><p class="error-text" role="alert">Could not read the reported devices. ${esc(/** @type {Error} */ (error).message)} Check the customer’s inventory read permission, then choose Reported devices again.</p>`,
        { wide: true },
      );
    return;
  }
  if (!current()) return;
  modal(
    `<h2>${esc(app.name)} · ${esc(app.version)}</h2><p>${consoleCount(data.devices.length, 'reported device')} · checked ${date(data.checkedAt)}${data.stale ? ' · last complete result, refresh failed' : ''}</p>${data.error ? `<p role="alert" class="error-text">${esc(failureText(data.error))}</p>` : ''}<p class="muted">Device check-in time is not the time application inventory was collected. Personal-device inventory is limited.</p><div class="table-scroll"><table><thead><tr><th>Device</th><th>Platform</th><th>Ownership</th><th>Last check-in</th><th><span class="visually-hidden">Actions</span></th></tr></thead><tbody>${data.devices.map((d) => `<tr><td>${esc(d.name || 'Managed device')}</td><td>${esc(d.operatingSystem)}</td><td>${esc(consoleLabel(d.ownership || 'Unknown'))}</td><td data-sort-value="${Date.parse(d.lastSyncDateTime) || 0}">${date(d.lastSyncDateTime)}</td><td>${reportLookupLink(d.id, d.name)}</td></tr>`).join('')}</tbody></table></div>`,
    { wide: true },
  );
  bindReportLookupLinks($('#modal-body'));
}
async function softwareDiscoveryReview(id) {
  const scope = tenantId,
    app = softwareDiscoveryCache.get(scope)?.apps.find((a) => a.id === id);
  if (!app) return;
  const targets = [...app.candidates];
  for (const r of state.recipe || [])
    if (!targets.some((t) => t.kind === 'recipe' && t.id === r.id))
      targets.push({
        kind: 'recipe',
        id: r.id,
        name: r.name,
        publisher: r.publisher,
        architecture: r.architecture,
        profileName: r.profileName,
      });
  let searchSequence = 0;
  modal(
    `<h2>${softwareReviewLabel(app)} · ${esc(app.name)}</h2><p>${esc(app.publisher || 'Publisher unknown')} · ${esc(app.version)} · ${esc(app.architecture || 'Architecture unknown')}</p><p>Verify publisher, application identity and installer architecture. A matching name alone is insufficient.</p><label>Search another catalogue identity<input type="search" id="software-match-search" placeholder="Application name or package ID"></label><button id="software-match-find">Search catalogue</button><span id="software-match-progress" role="status"></span><form id="software-resolution"><label>Match target<select name="target" id="software-match-target"></select></label><label>Why is this the correct identity?<textarea name="reason" minlength="5" maxlength="1000" required>${esc(app.resolution?.reason || '')}</textarea></label><div id="software-match-error" role="alert" class="error-text"></div><div class="dialog-footer"><div class="footer-secondary"><button type="button" id="software-unsupported">Mark unsupported</button><button type="submit">Save reviewed match</button></div><button type="button" id="software-match-cancel">Cancel</button><button type="button" id="software-preview" class="primary">Preview management</button></div></form>`,
  );
  $('#software-match-cancel').onclick = closeModal;
  const targetValue = (t) => ({
    kind: t.kind,
    id: t.id,
    ...(t.provider ? { provider: t.provider } : {}),
  });
  const updateOptions = () => {
    $('#software-match-target').innerHTML =
      '<option value="">Choose an identity</option>' +
      targets
        .map(
          (t, i) =>
            `<option value="${i}">${esc([t.kind === 'recipe' ? 'Customer recipe' : consoleLabel(t.provider), t.name, t.publisher, t.architecture, t.profileName, t.name ? '' : t.id].filter(Boolean).join(' · '))}</option>`,
        )
        .join('');
    const selected =
      app.selected &&
      targets.findIndex(
        (t) =>
          t.kind === app.selected.kind &&
          t.id === app.selected.id &&
          t.provider === app.selected.provider,
      );
    if (selected >= 0) $('#software-match-target').value = String(selected);
  };
  updateOptions();
  const act = async (fn, write = false) => {
    const ownsDialog = modalCheckpoint();
    try {
      if (scope !== tenantId) throw Error('Customer changed. Reopen the inventory review.');
      await fn();
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (ownsDialog() && scope === tenantId && $('#software-match-error'))
        $('#software-match-error').textContent = error.message;
      else if (write) toast(error.message, true, scope);
    }
  };
  $('#software-match-find').onclick = () =>
    act(async () => {
      const ownsDialog = modalCheckpoint();
      const sequence = ++searchSequence;

      const result = await /** @type {Promise<BrowserApiResult<`/catalogue?${string}`>>} */ (
        api(
          '/catalogue?' +
            new URLSearchParams({ q: $('#software-match-search').value, limit: '48' }),
        )
      );
      if (
        !ownsDialog() ||
        scope !== tenantId ||
        sequence !== searchSequence ||
        !$('#software-match-target')
      )
        return;
      $('#software-match-progress').textContent = wingetProgress(result);
      for (const e of result.items)
        if (
          !targets.some((t) => t.kind === 'catalogue' && t.id === e.id && t.provider === e.provider)
        )
          targets.push({ ...e, kind: 'catalogue' });
      updateOptions();
    });
  const selected = () => {
    const value = $('#software-match-target').value;
    if (value === '' || !targets[Number(value)]) throw Error('Choose a verified match target');
    return targetValue(targets[Number(value)]);
  };
  const save = (unsupported) =>
    act(async () => {
      const reason = $('#software-resolution').reason.value;
      if (reason.trim().length < 5)
        throw Error('Explain the reviewed identity or why it is unsupported');
      const ownsDialog = modalCheckpoint();
      await api(`/tenants/${scope}/software-discovery/${encodeURIComponent(id)}/resolve`, 'POST', {
        fingerprint: app.fingerprint,
        reason,
        ...(unsupported ? { unsupported: true } : { target: selected() }),
      });
      if (scope === tenantId) {
        if (ownsDialog()) closeModal();
        toast('Inventory identity review saved.', false, scope);
        await loadSoftwareDiscovery();
      }
    }, true);
  $('#software-resolution').onsubmit = (event) => {
    event.preventDefault();
    save(false);
  };
  $('#software-unsupported').onclick = () => save(true);
  $('#software-preview').onclick = () =>
    act(async () => {
      const opening = modalCheckpoint(true);
      const result = await api(
        `/tenants/${scope}/software-discovery/${encodeURIComponent(id)}/preview`,
        'POST',
        { fingerprint: app.fingerprint, target: selected() },
      );
      if (!opening()) return;
      if (scope !== tenantId) return;
      modal(
        `<h2>Manage ${esc(app.name)}</h2><p>${esc(consoleLabel(result.effect))}</p><p>Installed version: ${esc(app.version)}. Architecture: ${esc(result.architecture)}. Review installation arguments, detection and source integrity before saving.</p><div class="dialog-footer"><button id="software-preview-back">Back to matching</button><button id="software-preview-continue" class="primary">${result.existingRecipeId ? 'Open existing recipe' : 'Inspect installer and create recipe'}</button></div>`,
      );
      $('#software-preview-back').onclick = () => perform(() => softwareDiscoveryReview(id));
      $('#software-preview-continue').onclick = () =>
        perform(async () => {
          if (scope !== tenantId) throw Error('Customer changed. Reopen the preview.');
          if (result.existingRecipeId) await applicationForm(result.existingRecipeId);
          else await inspectSource(result.catalogueKey, result.architecture);
        });
    });
}
