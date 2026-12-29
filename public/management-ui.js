async function managementRemovalForm(kind, id) {
  const scope = tenantId,
    directory = state.tenant.directoryId;
  const operator = kind === 'operator' ? operators.find((u) => u.id === id) : null;
  const resource =
    kind === 'operator'
      ? '/users/' + encodeURIComponent(id)
      : '/tenants/' +
        encodeURIComponent(scope) +
        (kind === 'application' ? '/recipes/' : '/deployments/') +
        encodeURIComponent(id) +
        (kind === 'report' ? '/reporting' : '');
  modal(
    '<section id="management-removal-loading"><h2>Review removal</h2><p role="status">Checking references…</p><button id="management-removal-loading-close">Cancel</button></section>',
  );
  const loading = $('#management-removal-loading');
  $('#management-removal-loading-close').onclick = closeModal;
  const preview = /** @type {BrowserDeletionPreview} */ (
    operator
      ? { name: operator.name || id, reasons: [], revision: operator.updatedAt }
      : await /** @type {Promise<BrowserApiResult<`${string}/deletion`>>} */ (
          api(resource + '/deletion')
        )
  );
  if (
    !loading.isConnected ||
    !$('#modal').open ||
    scope !== tenantId ||
    directory !== state.tenant.directoryId
  )
    return;
  const label =
    kind === 'application'
      ? 'Remove application'
      : kind === 'report'
        ? 'Delete saved report'
        : 'Delete operator';
  const explanation =
    kind === 'application'
      ? `Remove this profile from Applications and stop its update, publication and retention automation. ${preview.builds} build records and ${preview.publications} Intune publications remain available in their respective views. Existing Intune apps and installed software are unaffected.`
      : kind === 'report'
        ? 'Delete this application’s saved device and user observations, collection history and recurring report schedule from this customer. Intune reports, devices and apps are unaffected. Automatic collection stays opted out until you enable recurring collection again. A manual collection can create a fresh report.'
        : 'Delete this local account and revoke all its sessions. Audit history remains. The last enabled full administrator and the recovery account are protected.';
  const confirmation = removalConfirmationValue(
    kind === 'application' ? 'platform' : kind === 'operator' ? 'account' : 'irrecoverable',
    kind === 'application' ? preview.name : id,
  );
  const dependents = preview.inheritanceDependents || [],
    publicationLink = (p) =>
      `<a href="#deployments" data-removal-publication="${esc(p.appId || '')}">${esc(p.name)}</a>`,
    inheritanceReview = dependents.length
      ? `<section class="notice" aria-label="Dependent automatic inheritance"><div><h3>These profiles inherit assignments from this application</h3><ul>${dependents.map((d) => `<li><a href="#application/${encodeURIComponent(d.recipeId)}" data-removal-link>${esc(d.name)}</a><p>Selected sources: ${d.sources.map(publicationLink).join(', ')}</p><p>Existing publications: ${d.publications.length ? d.publications.map(publicationLink).join(', ') : 'None recorded'}</p></li>`).join('')}</ul><p>Stop automatic inheritance for each listed profile. Their current Intune assignments stay exactly as they are. No Intune app or assignment is changed. Future automatic uploads will be unassigned (Upload new versions only); checks, builds, publishing and any pause stay as configured. All selected inheritance sources for these profiles are cleared, including sources belonging to other applications. Each policy change is audited with this removal.</p></div></section>`
      : '';
  // Each blocker opens the work that must be finished or cancelled, instead of leaving a dead end.
  const pages = {
    rollout: ['rings', 'Open update rings'],
    versionTransition: ['transitions', 'Open version transitions'],
    campaignTarget: ['appsets', 'Open app sets & campaigns'],
    mspBulkTarget: ['msp', 'Open MSP dashboard'],
    desiredPlan: ['deployments', 'Open deployments'],
    intuneConfigurationOperation: ['intune-configuration', 'Open Intune configuration'],
  };
  const blockerActions = [
    ...new Set(
      (preview.blockers || []).map((b) =>
        b.kind === 'deploymentFlow'
          ? `<button type="button" data-removal-flow="${esc(b.id)}">Open guided deployment</button>`
          : b.kind === 'job'
            ? `<button type="button" data-removal-job="${esc(b.id)}">Open job</button>`
            : pages[b.kind]
              ? `<button type="button" data-removal-page="${pages[b.kind][0]}">${pages[b.kind][1]}</button>`
              : '',
      ),
    ),
  ].join('');
  modal(
    `<h2>${label}: ${esc(preview.name)}</h2><p>${explanation}</p>${preview.reasons.length ? `<p class="error-text">${preview.reasons.map(esc).join('<br>')}</p>` : ''}${blockerActions ? `<div class="actions">${blockerActions}</div>` : ''}${inheritanceReview}<form id="management-removal">${confirmation === undefined ? '' : `<label><span>Type <strong class="mono">${esc(confirmation)}</strong> to confirm</span><input name="confirmation" required autocomplete="off"></label>`}<p id="management-removal-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" class="footer-secondary" id="management-removal-reload">Refresh preview</button><button type="button" id="management-removal-cancel" autofocus>Cancel</button><button type="submit" class="danger" ${preview.reasons.length || dependents.length ? 'disabled' : ''}>${label}</button>${dependents.length ? `<button type="button" id="management-removal-resolve" class="danger" ${preview.reasons.length ? 'disabled' : ''}>Stop automatic inheritance for these and remove</button>` : ''}</div></form>`,
  );
  const removalForm = $('#management-removal'),
    submit = /** @type {HTMLButtonElement} */ (removalForm.querySelector('button[type=submit]')),
    resolve = /** @type {HTMLButtonElement} */ ($('#management-removal-resolve')),
    error = $('#management-removal-error'),
    alive = () =>
      removalForm.isConnected &&
      $('#modal').open &&
      scope === tenantId &&
      directory === state.tenant.directoryId;
  let busy = false;
  const cancel = $('#management-removal-cancel');
  cancel.onclick = closeModal;
  cancel.focus();
  $('#management-removal-reload').onclick = () => {
    if (!busy && alive()) return perform(() => managementRemovalForm(kind, id));
  };
  document
    .querySelectorAll('[data-removal-link]')
    .forEach((link) => link.addEventListener('click', closeModal));
  document.querySelectorAll('[data-removal-publication]').forEach((link) =>
    link.addEventListener('click', (event) => {
      event.preventDefault();
      if (alive()) {
        const appId = /** @type {HTMLElement} */ (link).dataset.removalPublication;
        closeModal();
        if (appId) perform(() => deploymentForm(appId));
        else location.hash = 'deployments';
      }
    }),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-removal-flow]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        if (scope === tenantId) showDeploymentProgress(b.dataset.removalFlow);
      }),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-removal-job]')
  ).forEach(
    (b) =>
      (b.onclick = async () => {
        if (scope !== tenantId) return;
        await refresh();
        if (scope === tenantId) showJobDetails(b.dataset.removalJob);
      }),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-removal-page]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        closeModal();
        location.hash = b.dataset.removalPage;
      }),
  );
  const remove = async (stopAutomaticInheritance) => {
    if (busy || !alive() || preview.reasons.length) return;
    if (dependents.length && !stopAutomaticInheritance) {
      error.textContent =
        'Review the dependent profiles and use the explicit stop-inheritance action.';
      return;
    }
    if (
      confirmation !== undefined &&
      /** @type {BrowserForm} */ (removalForm).elements.confirmation.value !== confirmation
    ) {
      error.textContent = 'Enter the exact confirmation shown above.';
      return;
    }
    if (scope !== tenantId || directory !== state.tenant.directoryId) {
      error.textContent = 'Customer changed. Reopen this action.';
      return;
    }
    busy = true;
    submit.disabled = true;
    if (resolve) resolve.disabled = true;
    try {
      await api(
        resource,
        'DELETE',
        kind === 'operator'
          ? { confirmUsername: id, expectedUpdatedAt: preview.revision }
          : kind === 'application'
            ? {
                revision: preview.revision,
                ...(stopAutomaticInheritance ? { stopAutomaticInheritance: true } : {}),
              }
            : { confirmAppId: id, expectedDirectoryId: directory, revision: preview.revision },
      );
      if (!alive()) return;
      if (kind === 'report') {
        deviceReportingDashboard = null;
        deviceReportingScope = '';
      }
      if (kind === 'application' && profileSelection() === id)
        localStorage.removeItem('factory-profile:' + scope);
      closeModal();
      toast(
        kind === 'application'
          ? 'Application removed. Automation stopped.'
          : kind === 'report'
            ? 'Saved report and collection schedule deleted.'
            : 'Operator deleted and sessions revoked.',
        false,
        kind === 'operator' || scope,
      );
      try {
        await refresh();
      } catch (refreshError) {
        toast('Removal saved, but the workspace could not refresh. Reload the page.', true, scope);
      }
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (alive()) {
        error.textContent = e.message;
        submit.disabled = !!dependents.length;
        if (resolve) resolve.disabled = false;
      }
    } finally {
      busy = false;
    }
  };
  removalForm.onsubmit = (e) => {
    e.preventDefault();
    return remove(false);
  };
  if (resolve) resolve.onclick = () => remove(true);
}

async function packageTransferForm(id, fromShared = false) {
  const scope = tenantId,
    directory = state.tenant.directoryId,
    base = fromShared
      ? '/library/' + encodeURIComponent(id)
      : '/tenants/' + encodeURIComponent(scope) + '/recipes/' + encodeURIComponent(id);
  modal(
    `<section id="package-transfer" ${fromShared ? '' : 'data-wide-dialog'}><h2>${fromShared ? 'Move shared package to customer' : 'Move package to Shared'}</h2>${fromShared ? `<label>Destination customer<select id="transfer-customer" data-modal-edit>${tenants.map((t) => `<option value="${esc(t.id)}" ${t.id === scope ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</select></label>` : ''}<div id="transfer-preview" role="status">Loading package details…</div><p id="transfer-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="transfer-cancel">Cancel</button><button type="button" id="transfer-confirm" class="primary" disabled>Move package</button></div></section>`,
  );
  const panel = $('#package-transfer'),
    confirm = $('#transfer-confirm'),
    error = $('#transfer-error'),
    alive = () =>
      panel.isConnected &&
      $('#modal').open &&
      scope === tenantId &&
      directory === state.tenant.directoryId;

  let preview = null,
    busy = false,
    requestId = 0;
  $('#transfer-cancel').onclick = closeModal;
  const load = async () => {
    const serial = ++requestId;
    preview = null;
    confirm.disabled = true;
    error.textContent = '';
    try {
      const value = /** @type {BrowserTransferPreview} */ (
        await api(
          base + (fromShared ? '/transfer-preview' : '/transfer'),
          fromShared ? 'POST' : 'GET',
          fromShared ? { targetTenantId: $('#transfer-customer').value } : undefined,
        )
      );
      if (!alive() || serial !== requestId) return;
      preview = value;
      $('#transfer-preview').innerHTML =
        `<h3>${esc(value.name)}</h3><p>${fromShared ? 'Move this shared recipe and its built packages into ' + esc(value.customerName) + '. Future builds use that customer’s settings.' : 'Make this recipe and its built packages available in the shared library. Remove the customer profile and stop its automation.'} Built files keep the company name, paths, scripts and signing they were built with. Existing Intune publications stay in their original customer; their recovery files are retained.</p><p><strong>${value.builds.length} built packages · ${value.publications} retained publications</strong></p>${value.builds.length ? `<ul>${value.builds.map((b) => `<li>${esc(b.version)} · ${esc(b.architecture)} · ${esc(b.companyName || 'No company name')} · ${esc(b.logPath || 'Default log path')}${b.signed ? ' · Signed' : ''}${b.retainedForPublication ? ' · Original retained for publication' : ''}${fromShared ? ` · <a href="/api/library/${encodeURIComponent(id)}/packages/${encodeURIComponent(b.id)}/download">Download</a>` : ''}</li>`).join('')}</ul>` : ''}<details><summary>Review recipe, scripts and package settings</summary><pre>${esc(JSON.stringify({ recipe: value.recipe, builds: value.builds.map((b) => ({ version: b.version, recipe: b.recipe, settings: b.settings })) }, null, 2))}</pre></details>${value.reasons.length ? `<p class="error-text">${value.reasons.map(esc).join('<br>')}</p>` : ''}<label>Type <strong>${esc(value.name)}</strong> to confirm<input id="transfer-name" autocomplete="off"></label>`;
      confirm.disabled = !!value.reasons.length;
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (alive() && serial === requestId) {
        error.textContent = e.message;
        $('#transfer-preview').textContent = 'Unable to prepare the move. Reopen to retry.';
      }
    }
  };
  if (fromShared) $('#transfer-customer').onchange = load;
  confirm.onclick = async () => {
    if (!alive() || busy || !preview || confirm.disabled) return;
    if ($('#transfer-name').value !== preview.name) {
      error.textContent = 'Enter the exact profile name shown above.';
      return;
    }
    busy = true;
    confirm.disabled = true;
    confirm.textContent = 'Verifying files & moving…';
    if (fromShared) $('#transfer-customer').disabled = true;
    try {
      const result = await /** @type {Promise<{targetTenantId: string; builds: number}>} */ (
        api(base + '/transfer', 'POST', {
          revision: preview.revision,
          confirmName: preview.name,
          ...(fromShared ? { targetTenantId: preview.targetTenantId } : {}),
        })
      );
      if (!alive()) return;
      closeModal();
      if (fromShared) {
        tenantId = result.targetTenantId;
        rememberWorkspace(tenantId);
        showPickerCustomer({ id: tenantId });
        page = 'catalog';
        location.hash = 'catalog';
      } else {
        page = 'appsets';
        location.hash = 'appsets';
      }
      const customer = tenantId;
      await refresh();
      toast('Recipe and ' + result.builds + ' built packages moved.', false, customer);
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (alive()) {
        error.textContent = e.message;
        confirm.disabled = false;
        confirm.textContent = 'Move package';
        if (fromShared) $('#transfer-customer').disabled = false;
      }
    } finally {
      busy = false;
    }
  };
  await load();
}

let activityScope = '',
  activityJobs = /** @type {BrowserJob[]} */ ([]),
  activityHistoryDays = /** @type {number | undefined} */ (undefined),
  activityRevision = 0,
  activityBusy = false,
  activityExpanded = false,
  activityExpansionLoaded = false,
  activityDetailScope = '',
  activitySelectedId = '',
  activityRecentExpanded = true;
function activitySelection(jobs) {
  const priority = (j) => (['running', 'queued'].includes(j.status) ? 0 : j.needsAttention ? 1 : 2);
  return jobs
    .filter((j) => !j.dismissedAt)
    .sort(
      (a, b) => priority(a) - priority(b) || String(b.createdAt).localeCompare(String(a.createdAt)),
    )
    .slice(0, 8);
}
function activityIcon(name) {
  return `<svg class="activity-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="/icons/jobs.svg#${name}"></use></svg>`;
}
function activityBuild(job) {
  if (['platform-update', 'platform-work'].includes(job.kind)) return null;
  return state.build?.find((b) => b.id === (job.result?.buildId || job.payload?.buildId || job.id));
}
function activityRow(job, attention = false) {
  const selected = job.id === activitySelectedId,
    platform = ['platform-update', 'platform-work'].includes(job.kind),
    title = job.kind === 'platform-work' ? job.application : jobKindLabel(job),
    app =
      job.kind === 'platform-work'
        ? 'Platform · all customers'
        : platform
          ? `${job.application} · Platform · all customers`
          : job.application || jobApplication(job),
    displayStatus = job.resolution?.reason === 'obsoleteCopy' ? 'cancelled' : job.status,
    statusIcon =
      {
        failed: 'alert-circle',
        interrupted: 'alert-triangle',
        waiting: 'clock',
        queued: 'clock',
        running: 'loader',
        succeeded: 'check-circle',
        recovered: 'check-circle',
      }[displayStatus] || 'list',
    failure = ['failed', 'interrupted'].includes(job.status),
    // Its row names the current action, so the details below do not repeat it.
    running = job.status === 'running' && !platform,
    action = running && jobAction(job),
    amount = running && jobProgressAmount(job.progress),
    message =
      (job.resolution && jobOutcome(job)) ||
      installationContextError(job)?.explanation ||
      (failure && jobErrorMessage(job)) ||
      (running
        ? [
            action !== job.message && job.message,
            job.usualMs && `Usually ${usualDuration(job.usualMs)}.`,
          ]
            .filter(Boolean)
            .join(' ')
        : jobOutcome(job) || 'Open details for this job.'),
    attentionCard = attention && failure,
    time =
      job.status === 'running' && job.startedAt
        ? jobDuration(job)
        : agoPhrase(job.finishedAt || job.createdAt),
    retentionPlanId = blockingRetentionPlanId(job),
    reference = encodeURIComponent(job.id),
    expand = `id="activity-row-${reference}" data-activity-expand="${esc(job.id)}" aria-expanded="${selected}" aria-controls="activity-detail-${reference}"`,
    heading = `<span class="activity-state-icon">${activityIcon(statusIcon)}</span><span class="activity-task"><strong>${esc(title)}</strong><small>${esc(app)}</small>${running ? `<small class="activity-action">${esc(action + (amount ? ' · ' + amount : ''))}</small>` : ''}</span><span class="activity-row-status">${badge(displayStatus, jobStatusLabel(job))}${time ? `<small>${esc(time)}</small>` : ''}</span>`,
    acknowledge =
      currentUser.role !== 'viewer' && !platform
        ? `<button type="button" class="subtle" id="activity-acknowledge-${reference}" data-activity-acknowledge="${esc(job.id)}" aria-label="Acknowledge ${esc(title)}: ${esc(app)}">Acknowledge</button>`
        : '',
    detailsLabel = selected ? 'Hide details' : 'Details',
    overview = attentionCard
      ? `<div class="activity-card-heading">${heading}</div>${selected ? '' : `<p class="activity-reason" title="${esc(message)}">${esc(message)}</p>`}<div class="activity-card-actions"><button type="button" ${expand} aria-label="${detailsLabel} for ${esc(title)}: ${esc(app)}">${detailsLabel}</button>${acknowledge}</div>`
      : `<button type="button" class="activity-row-toggle" ${expand}>${heading}${activityIcon('chevron-down')}</button>`;
  return `<article class="activity-row ${esc(displayStatus)}${attentionCard ? ' activity-attention-card' : ''}${selected ? ' selected' : ''}">${overview}<div class="activity-row-detail" id="activity-detail-${reference}" ${selected ? '' : 'hidden'}>${(publisherMismatchOpen(job) && publisherMismatchMarkup(job, true)) || `${message ? `<p class="activity-message">${esc(message)}</p>` : ''}${jobFailureCauseMarkup(job)}`}<div class="activity-row-actions">${activityBuild(job) ? `<button type="button" id="activity-package-${reference}" data-activity-build="${esc(job.id)}">View package</button>` : ''}${retentionPlanId ? `<button type="button" id="activity-retention-${reference}" data-activity-retention-plan="${esc(retentionPlanId)}">View retention plan</button>` : ''}<button type="button" class="subtle" id="activity-details-${reference}" data-activity-job="${esc(job.id)}">${job.status === 'waiting' ? 'Review update' : 'Open job details'}</button></div></div></article>`;
}
function activityGroup(label, jobs, icon, kind) {
  if (!jobs.length) return '';
  const rows = kind === 'active' ? jobs.slice(0, 8) : activitySelection(jobs);
  return `<section class="activity-group ${kind}" aria-label="${label}"><h3>${activityIcon(icon)}${label} <span>· ${jobs.length}</span></h3>${rows.map((job) => activityRow(job, kind === 'attention')).join('')}${rows.length < jobs.length ? `<p class="activity-more">Showing ${rows.length} of ${jobs.length}. Open Job history for all jobs.</p>` : ''}</section>`;
}
function setActivityExpanded(open, focus = false) {
  activityExpanded = open;
  try {
    localStorage.setItem('factory-jobs-expanded', String(open));
  } catch {}
  renderActivity();
  if (focus) (open ? $('#activity-close') : $('#activity-toggle'))?.focus();
}
async function openActivityJob(id, packageView = false) {
  const scope = tenantId;
  if ($('#shell').hidden) return;
  const saved = state.job.find((j) => j.id === id),
    activity = activityScope === scope && activityJobs.find((j) => j.id === id);
  let job =
    activity && (!saved || (activity.updatedAt || '') >= (saved.updatedAt || ''))
      ? activity
      : saved;
  // Workspace renders also seed activityJobs with summaries; context recovery needs a full read.
  let full = false;
  if (!job) {
    modal(
      '<h2 tabindex="-1" autofocus>Reading job details</h2><p role="status">Loading this job…</p><div class="dialog-footer"><button type="button" id="job-done">Done</button></div>',
      { wide: true },
    );
    $('#job-done').onclick = closeModal;
    const heading = $('#modal-body h2');
    const alive = () =>
      scope === tenantId && !$('#shell').hidden && heading.isConnected && $('#modal').open;
    try {
      job = await api(`/tenants/${encodeURIComponent(scope)}/jobs/${encodeURIComponent(id)}`);
    } catch (caughtError) {
      if (alive()) {
        const error = /** @type {BrowserServiceError} */ (caughtError);
        modal(
          `<h2 tabindex="-1" autofocus>Unable to load job</h2><p class="error-text" role="alert">${esc(error.message)}</p><div class="dialog-footer"><button type="button" id="job-done">Done</button></div>`,
        );
        $('#job-done').onclick = closeModal;
      }
      return;
    }
    if (!alive()) return;
    full = true;
  }
  if (job.id !== id) return;
  // Activity polling can discover a job before the workspace's last refresh.
  if (saved || activity)
    state.job = saved ? state.job.map((j) => (j.id === id ? job : j)) : [job, ...state.job];
  if (!packageView) return showJobDetails(id, full, full ? job : undefined);
  if (['platform-update', 'platform-work'].includes(job.kind)) return;
  const buildId =
    job.result?.buildId || job.payload?.buildId || (job.kind === 'build' ? job.id : null);
  if (buildId) return showBuildDetails(buildId);
}

function renderActivity() {
  if (!state.tenant || $('#shell').hidden) return;
  let dock = $('#activity-dock');
  if (!dock) {
    dock = document.createElement('section');
    dock.id = 'activity-dock';
    dock.className = 'activity-dock';
    dock.setAttribute('aria-label', 'Background jobs');
    /** @type {HTMLElement} */ (document.querySelector('.workspace')).append(dock);
  }
  if (activityScope !== tenantId) {
    activityScope = tenantId;
    activityJobs = state.job || [];
  }
  const jobs = activityJobs.filter((j) => !j.dismissedAt),
    approvals = jobs.filter((j) => j.kind === 'platform-update' && j.status === 'waiting'),
    active = jobs
      .filter((j) => ['running', 'queued'].includes(j.status))
      .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running')),
    attention = jobs.filter((j) => j.needsAttention),
    recent = activitySelection(
      jobs.filter((j) => !['running', 'queued', 'waiting'].includes(j.status) && !j.needsAttention),
    ).slice(0, 3);
  if (!activityExpansionLoaded) {
    try {
      activityExpanded = localStorage.getItem('factory-jobs-expanded') === 'true';
    } catch {}
    activityExpansionLoaded = true;
  }
  if (activityDetailScope !== tenantId) {
    activityDetailScope = tenantId;
    activitySelectedId = '';
    activityRecentExpanded = true;
  }
  if (!jobs.some((j) => j.id === activitySelectedId)) activitySelectedId = '';
  const open = activityExpanded,
    dismissible = finishedJobsForClear().length,
    failedCount = acknowledgeableFailedJobs().length;
  const focusedId = dock.contains(document.activeElement) ? document.activeElement?.id : '',
    scrollTop = $('#activity-content')?.scrollTop || 0,
    toggle = $('#activity-toggle'),
    count = $('#activity-count'),
    attentionCount = attention.length + approvals.filter((j) => !j.needsAttention).length,
    status = `${active.length} active · ${attentionCount} need attention`;
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', `Jobs: ${status}`);
  toggle.title = open ? 'Close jobs' : 'Open jobs';
  count.hidden = !attentionCount && !active.length;
  count.className = attentionCount ? 'activity-count attention' : 'activity-count active';
  count.textContent = String(attentionCount || active.length);
  count.setAttribute('aria-hidden', 'true');
  if ($('#activity-status').textContent !== status) $('#activity-status').textContent = status;
  toggle.onclick = () => setActivityExpanded(!activityExpanded, true);
  dock.hidden = !open;
  // Keep the dialog's original return-focus target alive while its details are open.
  if ($('#modal')?.open) {
    setActivitySpacing();
    return;
  }
  dock.innerHTML = `<div class="activity-heading"><div><h2>Jobs</h2><p>${esc(state.tenant.name)}</p></div><button type="button" id="activity-close" class="subtle" aria-label="Close jobs">${activityIcon('x')}</button><a href="#builds/jobs" id="activity-history">Job history</a>${dismissible && currentUser.role !== 'viewer' ? `<button type="button" id="activity-dismiss-all" class="subtle" ${finishedJobDismissals.has(tenantId) ? 'disabled' : ''}>Clear ${dismissible} finished job${dismissible === 1 ? '' : 's'}</button>` : ''}</div><div id="activity-content">${active.length ? activityGroup('Active', active, 'loader', 'active') : '<div class="activity-empty"><strong>No jobs running</strong><p>Builds, uploads and assignments appear here while they run.</p></div>'}${activityGroup('Needs attention', attention, 'alert-circle', 'attention') + activityGroup('Awaiting approval', approvals, 'clock', 'approval')}${recent.length ? `<details class="activity-recent" ${activityRecentExpanded ? 'open' : ''}><summary id="activity-recent-toggle">Recent jobs</summary>${recent.map((job) => activityRow(job)).join('')}</details>` : ''}${failedCount >= 2 && currentUser.role !== 'viewer' ? `<div class="activity-footer"><button type="button" id="activity-clear" class="subtle">${acknowledgeFailedJobsLabel(failedCount)}</button></div>` : ''}</div>`;
  $('#activity-close').onclick = () => setActivityExpanded(false, true);
  dock.onkeydown = (event) => {
    if (event.key === 'Escape' && !$('#modal').open) {
      event.preventDefault();
      setActivityExpanded(false, true);
    }
  };
  $('#activity-clear')?.addEventListener('click', () => perform(() => clearFailedJobs()));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    dock.querySelectorAll('[data-activity-acknowledge]')
  ).forEach(
    (button) =>
      (button.onclick = () => perform(() => clearFailedJobs(button.dataset.activityAcknowledge))),
  );
  $('#activity-dismiss-all')?.addEventListener('click', (event) =>
    perform(() => dismissFinishedJobs(event.currentTarget)),
  );
  $('#activity-history').onclick = () => {
    packageSection = 2;
    jobView = { tenant: tenantId, query: '', status: 'all', limit: 50 };
    if (page === 'builds') render();
  };
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    dock.querySelectorAll('[data-activity-job]')
  ).forEach((b) => (b.onclick = () => perform(() => openActivityJob(b.dataset.activityJob))));
  if (jobs.some((j) => j.code === 'INSTALLER_PUBLISHER_MISMATCH' && j.details))
    bindSidebarPublisherTrust(dock, jobs);
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    dock.querySelectorAll('[data-activity-build]')
  ).forEach(
    (b) => (b.onclick = () => perform(() => openActivityJob(b.dataset.activityBuild, true))),
  );
  const scope = tenantId;
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    dock.querySelectorAll('[data-activity-retention-plan]')
  ).forEach((b) => (b.onclick = () => openRetentionPlan(b.dataset.activityRetentionPlan, scope)));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    dock.querySelectorAll('[data-activity-expand]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        activitySelectedId =
          activitySelectedId === b.dataset.activityExpand ? '' : b.dataset.activityExpand;
        renderActivity();
      }),
  );
  const recentDetails = /** @type {HTMLDetailsElement} */ (dock.querySelector('.activity-recent'));
  if (recentDetails) recentDetails.ontoggle = () => (activityRecentExpanded = recentDetails.open);
  $('#activity-content').scrollTop = scrollTop;
  setActivitySpacing();
  if (open && focusedId)
    (document.getElementById(focusedId) || $('#activity-close'))?.focus({ preventScroll: true });
}
function setActivitySpacing() {
  const workspace = /** @type {HTMLElement} */ (document.querySelector('.workspace')),
    header = document.querySelector('.workspace > header');
  workspace.classList.toggle('jobs-open', activityExpanded);
  if (header)
    workspace.style.setProperty(
      '--jobs-top',
      `${Math.max(0, header.getBoundingClientRect().bottom)}px`,
    );
}
/** @returns {Promise<boolean>} true when the activity read completed */
async function refreshActivity() {
  if (activityBusy || document.hidden || $('#shell').hidden) return false;
  activityBusy = true;
  const scope = tenantId,
    revision = activityRevision;
  try {
    const result =
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/jobs/activity`>>} */ (
        api('/tenants/' + encodeURIComponent(scope) + '/jobs/activity')
      );
    if (scope !== tenantId || revision !== activityRevision) return false;
    const changed =
      JSON.stringify(
        activityJobs.map((j) => [
          j.id,
          j.status,
          j.updatedAt,
          j.application,
          j.message,
          j.detail,
          j.scheduled,
          j.needsAttention,
          j.resolution,
          j.sourceIssueExists,
        ]),
      ) !==
      JSON.stringify(
        result.jobs.map((j) => [
          j.id,
          j.status,
          j.updatedAt,
          j.application,
          j.message,
          j.detail,
          j.scheduled,
          j.needsAttention,
          j.resolution,
          j.sourceIssueExists,
        ]),
      );
    const historyChanged =
      result.jobHistoryDays !== undefined &&
      result.jobHistoryDays !== (activityHistoryDays ?? state.jobHistoryDays ?? 30);
    activityScope = scope;
    activityJobs = result.jobs;
    activityHistoryDays = result.jobHistoryDays;
    if (
      (changed || historyChanged) &&
      page === 'builds' &&
      packageSection === 2 &&
      !(/** @type {HTMLDialogElement} */ (document.querySelector('dialog[open]'))) &&
      !document.activeElement?.matches('input,select,textarea')
    ) {
      await refresh();
      return true;
    }
    renderActivity();
    return true;
  } catch {
    return false;
  } finally {
    activityBusy = false;
  }
}
/** @type {{scope: string, revision: string | null, at: number}} */
let activitySeen = { scope: '', revision: null, at: 0 };
// Same gate as the full refresh: read the console revision first and fetch the job list
// only when it moved (or the last read is old). A failed revision read fetches as before.
// Progress moves no revision, so an open panel with a running job always reads the list.
async function pollActivity() {
  if (document.hidden || $('#shell').hidden) return;
  const scope = tenantId,
    seen = activitySeen,
    before = await consoleRevision(scope),
    following = activityExpanded && activityJobs.some((job) => job.status === 'running');
  if (
    !following &&
    before !== null &&
    seen.scope === scope &&
    seen.revision === before &&
    Date.now() - seen.at < consoleFullRefreshCeiling
  )
    return;
  if (await refreshActivity()) activitySeen = { scope, revision: before, at: Date.now() };
}
setInterval(pollActivity, 10000);
window.addEventListener('resize', () => {
  if ($('#activity-dock')) setActivitySpacing();
});
window.addEventListener(
  'scroll',
  () => {
    if (activityExpanded) setActivitySpacing();
  },
  { passive: true },
);
