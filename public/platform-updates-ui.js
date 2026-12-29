let platformUpdateData = /** @type {BrowserPlatformData} */ (null),
  platformStatusCheckedAt = '',
  platformUpdateTimer,
  platformUpdateLoading = false,
  platformUpdateRequestGeneration = 0,
  platformUpdateConnectionLost = false,
  platformUpdateDisconnectedAt = 0,
  platformUpdateReturn =
    /** @type {{operationId: string, version: string, outcomeVersion?: string}} */ (null),
  platformUpdateReloading = false,
  platformUpdateStatusError = '',
  platformUpdateAction = '';

/** @param {BrowserPlatformData} data */
function platformUpdateViewState(data) {
  const completedInLoadedConsole =
      !data.maintenance?.active &&
      data.operation?.phase === 'completed' &&
      data.operation.version === data.version &&
      /** @type {HTMLMetaElement} */ (document.querySelector('meta[name="factory-version"]'))
        ?.content === data.version,
    operation = completedInLoadedConsole ? null : data.operation,
    recovery = !!operation?.recoveryAvailable,
    replacement =
      operation?.phase === 'prepared' &&
      !!data.check?.candidate &&
      data.check.candidate.version !== operation.version,
    previousFailure =
      operation?.phase === 'failed' &&
      !recovery &&
      !!data.check?.candidate &&
      data.check.candidate.version !== operation.version,
    interrupted = operation?.phase === 'installing' && operation.taskState === 'stopped',
    active = !recovery && !interrupted && ['preparing', 'installing'].includes(operation?.phase),
    checking = data.checking || platformUpdateAction === 'platform-update-check',
    showProgress = !!(
      (operation && !previousFailure) ||
      data.check?.candidate?.version ||
      data.maintenance?.active ||
      checking
    ),
    blocked =
      !!data.maintenance?.active ||
      active ||
      recovery ||
      interrupted ||
      !!data.checking ||
      platformUpdateConnectionLost ||
      !!platformUpdateStatusError ||
      !!platformUpdateAction;
  let state = 'current',
    label = data.check ? 'Up to date' : 'Ready to check',
    tone = data.check ? 'success' : 'neutral',
    description =
      failureText(data.check?.message) ||
      'Check for a new release when you are ready. Updates are installed only after your approval.';
  if (operation?.phase === 'completed') {
    state = 'completed';
    label = 'Update complete';
    tone = 'success';
    description = 'The new release is running. Reload the console to finish updating this browser.';
    if (data.maintenance?.active) {
      label = 'Returning to console';
      tone = 'info';
      description =
        'The installation has been verified. Waiting for the console to start; this page will return automatically when it is ready.';
    } else if (data.version !== operation.version) {
      label = 'Confirming console version';
      tone = 'warning';
      description =
        'The updater reported completion, but this console is reporting a different version. Waiting for the matching release before returning.';
    }
  } else if (recovery) {
    state = 'recovery';
    label = 'Recovery required';
    tone = 'warning';
    description =
      'The update did not finish. Recover this operation before starting another update.';
    if (operation.taskState === 'running') {
      description =
        'A maintenance task is still running. Recovery will be available after it finishes.';
    } else if (operation.taskState === 'unknown') {
      description =
        'The maintenance task status could not be confirmed. Recovery is paused while we check again.';
    }
  } else if (interrupted) {
    state = 'interrupted';
    label = 'Update interrupted';
    tone = 'warning';
    description =
      'The update task stopped. Recovery could not be verified for this operation; review the technical details on the server before continuing.';
  } else if (operation?.phase === 'installing') {
    state = operation.recovering ? 'recovering' : 'installing';
    label = operation.recovering ? 'Recovering platform' : 'Installing update';
    tone = 'info';
    description =
      operation.message ||
      'The updater is working. Console access may briefly pause while the service restarts.';
    if (operation.taskState === 'unknown') {
      label = 'Verifying update status';
      description =
        'The maintenance task status could not be confirmed. New updates are paused while we check again.';
    }
  } else if (operation?.phase === 'preparing') {
    state = 'preparing';
    label = 'Preparing update';
    tone = 'info';
    description =
      operation.message || 'Downloading and verifying the release. The platform stays available.';
  } else if (operation?.phase === 'prepared') {
    state = 'prepared';
    label = data.blockers?.length ? 'Waiting to install' : 'Ready to install';
    tone = data.blockers?.length ? 'info' : 'success';
    description =
      'The release is downloaded and verified. Install when a brief service interruption is convenient.';
  } else if (operation?.phase === 'failed' && !previousFailure) {
    state = 'failed';
    label = 'Update failed';
    tone = 'error';
    description =
      failureText(operation.message) ||
      'The update could not finish. Review the failure details before trying again.';
  } else if (data.check?.candidate) {
    state = 'available';
    label = 'Update available';
    tone = 'info';
    description =
      'Review the release notes, then download and verify the update. Installation is a separate step.';
  } else if (['error', 'unavailable'].includes(data.check?.status)) {
    state = 'check-error';
    label = 'Could not check for updates';
    tone = 'warning';
  }
  if (checking) {
    label = 'Checking for updates';
    tone = 'info';
    description = 'Looking for a newer verified release on GitHub.';
  }
  if (platformUpdateConnectionLost) {
    label = 'Waiting for update status';
    tone = 'warning';
    description = showProgress
      ? 'The connection is unavailable. The steps below show the last confirmed progress; the updater may still be working on the server.'
      : 'The connection is unavailable. Update actions are paused while FLYTIMP reconnects.';
  } else if (platformUpdateStatusError) {
    label = 'Unable to refresh update status';
    tone = 'warning';
  } else if (data.maintenance?.statusUnavailable) {
    label = 'Waiting for update status';
    tone = 'warning';
    description =
      'The maintenance page is online, but the latest updater status could not be read. Showing the last confirmed progress while we check again.';
  }
  return {
    state,
    label,
    tone,
    description,
    operation,
    replacement,
    previousFailure,
    showProgress,
    active,
    blocked,
    recovery,
    showFailure: !!operation?.failure && (recovery || interrupted || operation.phase === 'failed'),
    canPrepare:
      !!data.supported &&
      !!data.check?.candidate &&
      !blocked &&
      operation?.phase !== 'completed' &&
      (operation?.phase !== 'prepared' || replacement),
    canInstall:
      !!data.supported && operation?.phase === 'prepared' && !blocked && !data.blockers?.length,
    canRecover:
      !!data.supported &&
      !data.maintenance?.active &&
      recovery &&
      !platformUpdateConnectionLost &&
      !platformUpdateStatusError &&
      !platformUpdateAction &&
      !data.blockers?.length &&
      operation?.taskState !== 'running' &&
      operation?.taskState !== 'unknown',
  };
}

/** @param {BrowserPlatformData} data */
function platformUpdateBlockersMarkup(data, view) {
  const phase = view.operation?.phase;
  if (!data.blockers?.length || !['prepared', 'failed'].includes(phase)) return '';

  const workByMessage = new Map(
    data.jobs
      ?.filter((job) => job.kind === 'platform-work' && job.activityId && job.status === 'running')
      .map((job) => [job.message, job]),
  );
  const waiting =
    phase === 'prepared' && data.blockers.some((message) => workByMessage.has(message));
  const routineOnly =
    waiting && data.blockers.every((message) => workByMessage.get(message)?.scheduled);
  const heading = routineOnly
    ? 'Installation is waiting for routine background work'
    : waiting
      ? 'Installation is waiting for work to finish'
      : view.recovery
        ? 'Before recovery'
        : 'Before installation';
  const items = data.blockers
    .map((message) => {
      const job = workByMessage.get(message);
      if (!job) return `<li>${esc(message)}</li>`;
      const started = Date.parse(job.startedAt);
      const elapsed = Number.isFinite(started)
        ? ` · ${platformUpdateElapsed(Date.now() - started)} elapsed`
        : '';
      return `<li>${esc(job.application)}${job.scheduled && !routineOnly ? ' · Routine background work' : ''}${elapsed ? `<span class="muted">${esc(elapsed)}</span>` : ''}</li>`;
    })
    .join('');
  const guidance = waiting
    ? `<p class="platform-update-step-guidance">${routineOnly ? 'No action is needed while this runs. ' : ''}<strong>Review installation</strong> becomes available automatically when all blockers clear. Then confirm <strong>Install &amp; restart</strong>.</p>`
    : '';
  return `<div class="platform-update-blockers"><strong>${heading}</strong><ul>${items}</ul>${guidance}</div>`;
}

function platformUpdatesView() {
  if (currentUser.role !== 'admin')
    return empty(
      'Administrator access required',
      'Only platform administrators can update FLYTIMP.',
    );
  const d = platformUpdateData,
    heading = title(
      'PLATFORM',
      'Platform updates',
      'Keep FLYTIMP current. You choose when to install.',
      adminChecked(
        platformStatusCheckedAt,
        button('Refresh', 'platform-update-refresh', '', 'link-button'),
      ),
    );
  if (!d)
    return heading + '<section class="panel"><p role="status">Loading update status…</p></section>';
  const c = d.check?.candidate,
    view = platformUpdateViewState(d),
    o = view.operation,
    operation = view.previousFailure ? null : o,
    target = operation?.version || c?.version,
    loadedVersion = /** @type {HTMLMetaElement} */ (
      document.querySelector('meta[name="factory-version"]')
    )?.content,
    sourceVersion =
      operation?.phase === 'completed' &&
      d.version === target &&
      loadedVersion &&
      loadedVersion !== target
        ? loadedVersion
        : d.version,
    stale =
      platformUpdateConnectionLost ||
      !!platformUpdateStatusError ||
      !!d.maintenance?.statusUnavailable ||
      o?.taskState === 'unknown',
    notes = c && (!o || o.version === c.version || view.previousFailure || view.replacement),
    checkDisabled = view.blocked,
    connection = platformUpdateStatusError
      ? `<p class="platform-update-connection">Unable to refresh update status. ${esc(platformUpdateStatusError)} Actions are paused until status is confirmed.</p>`
      : platformUpdateConnectionLost
        ? view.showProgress
          ? `<div class="platform-update-connection"><strong>Reconnecting to update status${platformUpdateDisconnectedAt ? ` · ${platformUpdateElapsed(Date.now() - platformUpdateDisconnectedAt)}` : ''}</strong><p>${platformUpdateDisconnectedAt && Date.now() - platformUpdateDisconnectedAt >= 300000 ? 'This is taking longer than expected. Check the server if the connection does not return. Elapsed time alone does not tell us whether the update failed.' : 'A brief connection gap can occur as the console hands over to the update page. We check again every five seconds.'}</p></div>`
          : ''
        : d.maintenance?.active
          ? `<div class="platform-update-connection ${platformUpdateNeedsAttention(o) || d.maintenance.statusUnavailable ? '' : 'is-live'}"><strong>Console paused · ${platformUpdateNeedsAttention(o) ? 'update needs attention' : d.maintenance.statusUnavailable ? 'last confirmed progress' : 'live update progress'}</strong><p>${platformUpdateNeedsAttention(o) ? 'Review the recovery guidance below. This page remains available and keeps checking for the console.' : d.maintenance.statusUnavailable ? 'The latest updater status could not be read. This page keeps checking for a fresh status report.' : 'This page stays available during maintenance. You can leave it open; the console will return automatically when startup is confirmed.'}</p></div>`
          : '',
    actions = d.maintenance?.active
      ? '<span class="platform-update-working">Checking for the console every five seconds</span>'
      : o?.phase === 'completed'
        ? d.version === o.version
          ? '<button data-action="platform-update-reload" class="primary">Reload console</button>'
          : '<span class="platform-update-working">Waiting for the matching console version</span>'
        : view.recovery
          ? `<button data-action="platform-update-recover" class="primary" ${view.canRecover ? '' : 'disabled'}>Recover operation</button>`
          : view.state === 'interrupted'
            ? '<span class="platform-update-working">Review technical details before continuing</span>'
            : o?.phase === 'prepared'
              ? `<button data-action="platform-update-install" class="primary" ${view.canInstall ? '' : 'disabled'}>Review installation</button>${view.replacement ? `<button data-action="platform-update-prepare" ${view.canPrepare ? '' : 'disabled'}>Download &amp; verify ${esc(c.version)}</button>` : ''}`
              : c && !view.active
                ? `<button data-action="platform-update-prepare" class="primary" ${view.canPrepare ? '' : 'disabled'}>Download &amp; verify</button>`
                : view.active
                  ? `<span class="platform-update-working">${platformUpdateConnectionLost ? 'Waiting for a fresh status report' : 'Status refreshes automatically'}</span>`
                  : `<button data-action="platform-update-check"${view.state === 'current' && d.check ? '' : ' class="primary"'} ${checkDisabled ? 'disabled' : ''}>${d.check ? 'Check again' : 'Check for updates'}</button>`;
  if (!view.showProgress)
    return (
      heading +
      `<div class="platform-update-workspace">${platformUpdateIdleMarkup(d, view, actions, connection)}${platformUpdateTechnicalMarkup(d, o, view)}</div>`
    );
  const timing = platformUpdateTiming(d, operation, view.active, stale),
    progress = platformUpdateProgress(d, operation, view, stale),
    blockers = platformUpdateBlockersMarkup(d, view),
    versionHeading =
      target && target !== sourceVersion
        ? `FLYTIMP ${esc(sourceVersion)} <span class="platform-update-arrow" aria-hidden="true">→</span><span class="visually-hidden"> to </span> ${esc(target)}`
        : `FLYTIMP ${esc(sourceVersion)}`,
    releaseMetadata =
      c && notes && !view.replacement
        ? [`${consoleNumber(Math.ceil(c.bytes / 1024 ** 2))} MB`, `Released ${date(c.publishedAt)}`]
        : [],
    checkAgain =
      !d.maintenance?.active &&
      (c || o?.phase === 'prepared') &&
      !view.active &&
      !view.recovery &&
      o?.phase !== 'completed'
        ? `<button data-action="platform-update-check" ${checkDisabled ? 'disabled' : ''}>Check again</button>`
        : '',
    available = view.state === 'available',
    overview = available
      ? platformUpdateHero(
          versionHeading,
          view,
          [...releaseMetadata, timing.line],
          actions + checkAgain,
        )
      : `<div class="platform-update-overview"><div><h2 id="platform-update-heading">${versionHeading}</h2><p class="platform-update-meta">${releaseMetadata.join(' · ') || 'Platform software and console'}</p></div><p class="platform-update-status"><span role="status"><span class="status-chip ${view.tone}">${esc(view.label)}</span></span>${timing.line ? `<span${timing.running ? ' role="timer" aria-live="off" data-platform-update-elapsed' : ''}>${esc(timing.line)}</span>` : ''}</p></div>`,
    footer = available
      ? ''
      : `<div class="platform-update-footer"><div class="actions">${actions}${checkAgain}</div></div>`;
  return (
    heading +
    `<div class="platform-update-workspace"><section class="panel platform-update-panel" aria-labelledby="platform-update-heading">${overview}${progress.markup}${platformUpdateStepPanel(d, operation, view, progress, timing, sourceVersion, target, stale, connection, blockers)}${notes ? `<details class="platform-update-notes" data-platform-detail="notes"><summary>Release notes for ${esc(c.version)}</summary>${view.replacement ? `<p>A newer release is available. Downloading ${esc(c.version)} replaces the prepared ${esc(o.version)} release. Installation requires a separate approval.</p>` : ''}<pre class="platform-release-notes">${esc(c.notes || 'No release notes were provided.')}</pre><a href="${esc(c.url)}" target="_blank" rel="noopener noreferrer">View release on GitHub</a></details>` : ''}${!d.supported && !d.maintenance?.active ? '<p class="information-note">Download and installation require an installed Windows server. You can check releases from this development checkout.</p>' : ''}${platformUpdateRecoveryGuidance(d, o)}${view.showFailure ? platformUpdateFailureMarkup(o) : ''}${footer}</section>${d.maintenance?.active ? '' : platformUpdateTechnicalMarkup(d, o, view)}</div>`
  );
}

function platformUpdateHero(heading, view, metadata, actions, detail = '') {
  const context = metadata
    .filter(Boolean)
    .map((item) => `<span class="muted">${esc(item)}</span>`)
    .join('');
  return `<div class="platform-update-hero"><div><h2 id="platform-update-heading">${heading}</h2><div class="platform-update-hero-status" role="status"><span class="platform-update-status-dot ${view.tone}" aria-hidden="true"></span><strong>${esc(view.label)}</strong>${context}</div>${detail}</div><div class="actions">${actions}</div></div>`;
}

/** @param {BrowserPlatformData} data */
function platformUpdateIdleMarkup(data, view, actions, connection) {
  const completed = data.operation,
    installed = data.jobs
      ?.filter(
        (job) =>
          job.kind === 'platform-update' &&
          job.status === 'succeeded' &&
          /** @type {BrowserJob & {version?: string}} */ (job).version === data.version &&
          Number.isFinite(Date.parse(job.finishedAt)),
      )
      .map((job) => job.finishedAt)
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0],
    installedAt =
      installed ||
      (completed?.phase === 'completed' && completed.version === data.version
        ? completed.updatedAt
        : ''),
    upToDate = view.state === 'current' && view.tone === 'success',
    checked = data.check?.checkedAt,
    detail =
      (installedAt ? `<p class="platform-update-meta">Installed ${date(installedAt)}</p>` : '') +
      (upToDate || platformUpdateStatusError || !view.description
        ? ''
        : `<p class="platform-update-meta">${esc(view.description)}</p>`),
    hero = platformUpdateHero(
      `FLYTIMP ${esc(data.version)}`,
      view,
      checked ? [`Releases checked ${date(checked)}`, 'Stable releases'] : [],
      actions,
      detail,
    ),
    guide = [
      [platformUpdateStages[1], 'Verify the SHA-256 digest.'],
      [platformUpdateStages[2], 'Back up files and data.'],
      [platformUpdateStages[3], 'Install after approval.'],
      [platformUpdateStages[4], 'Verify the running release.'],
    ];
  return `<section class="panel platform-update-idle" aria-labelledby="platform-update-heading">${hero}${connection}${!data.supported ? '<p class="information-note">Download and installation require an installed Windows server. You can check releases from this development checkout.</p>' : ''}</section><section class="panel platform-update-guide" aria-labelledby="platform-update-guide-heading"><h3 id="platform-update-guide-heading">When an update is available</h3><ol>${guide.map(([label, explanation], index) => `<li><span class="platform-update-guide-number" aria-hidden="true">${index + 1}</span><div><strong>${esc(label)}</strong><p>${esc(explanation)}</p></div></li>`).join('')}</ol></section>`;
}

/** @param {number} milliseconds */
function platformUpdateDuration(milliseconds) {
  const seconds = Math.floor(milliseconds / 1000),
    hours = Math.floor(seconds / 3600),
    minutes = Math.floor((seconds % 3600) / 60),
    parts = [];
  if (hours) parts.push(`${consoleNumber(hours)} h`);
  if (minutes) parts.push(`${minutes} min`);
  if (seconds % 60 || !parts.length) parts.push(`${seconds % 60} s`);
  return parts.join(' ');
}

/** @param {BrowserPlatformData} data @param {BrowserPlatformOperation} operation */
function platformUpdateTiming(data, operation, active, stale) {
  const job =
      operation?.operationId &&
      data.jobs?.find(
        (item) =>
          item.kind === 'platform-update' && item.id === 'platform-update:' + operation.operationId,
      ),
    start = Date.parse(job?.startedAt),
    end = Date.parse(job?.finishedAt),
    now = Date.now();
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    const duration = platformUpdateDuration(end - start);
    return {
      duration,
      line:
        operation.phase === 'completed' ? 'Update took ' + duration : 'Stopped after ' + duration,
    };
  }
  if (active && !stale && Number.isFinite(start) && now >= start) {
    const age =
      typeof agoPhrase === 'function'
        ? agoPhrase(job.startedAt, now)
        : now - start < 60_000
          ? 'just now'
          : platformUpdateDuration(Math.floor((now - start) / 60_000) * 60_000) + ' ago';
    return {
      duration: '',
      running: true,
      line: `Started ${age} · ${operation.phase === 'preparing' ? 'running' : 'elapsed'} ${platformUpdateDuration(now - start)}`,
    };
  }
  const reportedAt = operation?.updatedAt || data.check?.checkedAt;
  return {
    duration: '',
    line: reportedAt
      ? `${operation ? (stale ? 'Last confirmed' : 'Last activity') : 'Last checked'} ${date(reportedAt)}`
      : '',
  };
}

/** A failed or stopped update needs attention; a completed one never does. @param {BrowserPlatformOperation | undefined} o */
const platformUpdateNeedsAttention = (o) =>
  o?.phase !== 'completed' && (o?.phase === 'failed' || o?.taskState === 'stopped');
const platformUpdateStages = [
  'Check',
  'Download & verify',
  'Back up',
  'Install',
  'Restart & verify',
];
const platformUpdateStageByStep = {
  download: 1,
  verify: 1,
  backup: 2,
  install: 3,
  health: 4,
  restart: 4,
};
const platformUpdateStepLabels = {
  download: 'Downloading the release',
  verify: 'Verifying the release archive',
  backup: 'Backing up platform files and the database',
  install: 'Installing the prepared release',
  health: 'Verifying the installed release',
  restart: 'Restarting the FLYTIMP service',
};

/** @param {BrowserPlatformData} data @param {BrowserPlatformOperation} operation */
function platformUpdateProgress(data, operation, view, stale) {
  const checking = data.checking || platformUpdateAction === 'platform-update-check',
    recovering = view.state === 'recovering',
    stopped = view.recovery || view.state === 'interrupted' || view.state === 'failed',
    reviewingFailure = recovering && operation?.step === 'recover',
    reportedStep = reviewingFailure
      ? operation.failure?.stage || operation.failure?.phase
      : operation?.step,
    step = checking
      ? 0
      : (platformUpdateStageByStep[reportedStep] ??
        (reviewingFailure ? platformUpdateStages.indexOf('Install') : undefined)),
    completed = operation?.phase === 'completed',
    prepFinished = operation?.phase === 'prepared',
    checkFinished = !!operation || (!!data.check && view.state !== 'check-error');
  const states = platformUpdateStages.map((label, index) => {
    let state = 'pending';
    if (
      completed ||
      (index === 0 && checkFinished && !checking) ||
      (index === 1 && (prepFinished || operation?.phase === 'installing')) ||
      step > index
    )
      state = 'complete';
    if (index === step && (checking || (!completed && !prepFinished)))
      state = stale ? 'stale' : stopped || reviewingFailure ? 'stopped' : 'current';
    if (index === 0 && view.state === 'check-error' && !checking) state = 'stopped';
    return state;
  });
  const labels = {
    pending: ['Pending', '–'],
    complete: ['Complete', '✓'],
    current: ['In progress', '…'],
    stopped: ['Stopped', '×'],
    stale: ['Last confirmed', '?'],
  };
  const markup = `<ol class="platform-update-steps" aria-label="Update progress">${platformUpdateStages
    .map((label, index) => {
      const state = states[index],
        [status, symbol] = labels[state],
        reportedAt =
          index === 0 && state === 'complete'
            ? data.check?.checkedAt
            : index === step && state !== 'pending'
              ? operation?.updatedAt
              : '';
      return `<li class="is-${state}"${state === 'current' ? ' aria-current="step"' : ''}><span class="platform-update-step-icon" aria-hidden="true">${symbol}</span><span class="platform-update-step-copy"><strong>${esc(label)}</strong><small>${status}</small>${reportedAt ? `<time datetime="${esc(reportedAt)}">${date(reportedAt)}</time>` : ''}</span></li>`;
    })
    .join('')}</ol>`;
  return { label: platformUpdateStages[step], markup };
}

function platformUpdateStepPanel(
  data,
  operation,
  view,
  progress,
  timing,
  sourceVersion,
  target,
  stale,
  connection,
  blockers,
) {
  const completed = operation?.phase === 'completed',
    awaitingWork = operation?.phase === 'prepared' && !!data.blockers?.length,
    awaitingConsole = completed && (data.maintenance?.active || data.version !== operation.version),
    recovering = view.state === 'recovering',
    checking = data.checking || platformUpdateAction === 'platform-update-check',
    activity = !stale && view.active && (operation?.step === 'recover' || !progress.label),
    failure = view.showFailure ? operation?.failure : null,
    backup = /** @type {BrowserPlatformOperation & {backup?: string}} */ (operation)?.backup,
    stepLabel = checking
      ? 'Checking GitHub releases'
      : recovering
        ? 'Verifying the installation and its backup'
        : view.recovery || view.state === 'interrupted'
          ? progress.label || 'Interrupted update'
          : operation?.phase === 'failed'
            ? progress.label || 'Update failure'
            : completed
              ? awaitingConsole
                ? 'Verified installation'
                : 'Installation summary'
              : operation?.phase === 'prepared'
                ? awaitingWork
                  ? 'Release verified'
                  : 'Ready for your approval'
                : platformUpdateStepLabels[operation?.step] || 'Release status',
    message =
      checking || awaitingConsole
        ? view.description
        : awaitingWork
          ? ''
          : failureText(operation?.message || data.check?.message) || view.description,
    // A recovery that waits on an unconfirmed maintenance task still says why Recover is unavailable.
    taskUnconfirmed = view.recovery && operation?.taskState === 'unknown',
    guidance =
      (!stale || taskUnconfirmed) &&
      !awaitingWork &&
      (view.state === 'available' ||
        recovering ||
        view.recovery ||
        view.state === 'interrupted' ||
        operation?.phase === 'prepared') &&
      message !== view.description
        ? view.description
        : '',
    versions =
      sourceVersion && target && sourceVersion !== target
        ? `${esc(sourceVersion)} <span aria-hidden="true">→</span><span class="visually-hidden"> to </span> ${esc(target)}`
        : esc(target || sourceVersion);
  return `<section class="platform-update-step-panel" aria-labelledby="platform-update-current-step"><div class="platform-update-step-detail"><h3 id="platform-update-current-step">${activity ? '<span class="platform-update-step-icon platform-update-step-activity" aria-hidden="true">…</span>' : ''}${esc(stale ? `Last confirmed · ${stepLabel}` : stepLabel)}</h3>${message ? `<p>${esc(message)}</p>` : ''}${failure?.message && failureText(failure.message) !== message ? `<p class="platform-update-step-reason">${esc(failureText(failure.message))}</p>` : ''}${guidance ? `<p class="platform-update-step-guidance">${esc(guidance)}</p>` : ''}${completed ? `<dl class="platform-update-summary"><div><dt>Release</dt><dd>${versions}</dd></div><div><dt>Backup location</dt><dd>${backup ? `<code>${esc(backup)}</code>` : 'Not reported'}</dd></div><div><dt>Duration</dt><dd>${esc(timing.duration || 'Not recorded')}</dd></div></dl>` : ''}${blockers}</div>${connection}</section>`;
}

/** @param {number} milliseconds */
function platformUpdateElapsed(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  return seconds < 60
    ? `${seconds}s`
    : `${consoleNumber(Math.floor(seconds / 60))}m ${seconds % 60}s`;
}

/** @param {BrowserPlatformData} data @param {BrowserPlatformOperation} operation */
function platformUpdateRecoveryGuidance(data, operation) {
  const overdue =
      platformUpdateConnectionLost &&
      platformUpdateDisconnectedAt &&
      Date.now() - platformUpdateDisconnectedAt >= 300000,
    stopped =
      data.maintenance?.active &&
      (operation?.phase === 'failed' || operation?.taskState === 'stopped') &&
      operation?.phase !== 'completed';
  if (
    (!overdue && !stopped) ||
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(operation?.operationId || '')
  )
    return '';
  return `<details class="platform-update-recovery-guide" data-platform-detail="server-recovery" ${stopped ? 'open' : ''}><summary>Check or recover on the server</summary><p>On the FLYTIMP server, open PowerShell as administrator in the installation folder. The recovery tool checks for active maintenance tasks, verifies this operation and its backup, and attempts to restore service.</p><pre class="evidence-pre">&amp; '.\\data\\private\\platform-updates\\${esc(operation.operationId)}\\runner\\powershell\\Recover-PlatformUpdate.ps1' -Root $PWD.Path -OperationId '${esc(operation.operationId)}'</pre><p>If the tool cannot confirm a safe recovery, it leaves the service paused and reports what needs attention. Keep the operation files and backup for investigation.</p></details>`;
}

function platformUpdateTechnicalMarkup(data, operation, view) {
  const c = data.check?.candidate,
    disabled = view.blocked;
  return `<details class="platform-update-technical ux-details" data-platform-detail="technical"><summary>Technical details &amp; repository access</summary><dl class="platform-update-facts"><div><dt>Release source</dt><dd><a href="https://github.com/Rismondo-NET/FLYTIMP/releases" target="_blank" rel="noopener noreferrer">Rismondo-NET/FLYTIMP</a></dd></div><div><dt>GitHub access</dt><dd>${data.credentialConfigured ? 'Server credential configured' : 'Public releases'} · ${esc(consoleLabel(data.credentialSource || 'none'))}</dd></div><div><dt>Last checked</dt><dd>${date(data.check?.checkedAt)}</dd></div>${c ? `<div><dt>Release file</dt><dd>${esc(c.name)}</dd></div><div><dt>SHA-256</dt><dd class="mono platform-release-hash">${esc(c.sha256)}</dd></div>` : ''}${operation ? `<div><dt>Operation</dt><dd class="mono">${esc(operation.operationId)}</dd></div><div><dt>Phase</dt><dd>${esc(consoleLabel(operation.phase))}</dd></div>` : ''}</dl><details data-platform-detail="access"><summary>Manage private repository access</summary><p>Use a fine-grained token restricted to Rismondo-NET/FLYTIMP with Contents: Read-only. Tokens are encrypted on the server. After saving, check for updates to verify access.</p><div class="actions"><button data-action="platform-update-credential" ${disabled ? 'disabled' : ''}>Set or replace token</button>${data.credentialSource === 'console' ? `<button data-action="platform-update-credential-remove" ${disabled ? 'disabled' : ''}>Remove saved token</button>` : ''}</div></details></details>`;
}

function renderPlatformUpdates() {
  const details = [...document.querySelectorAll('[data-platform-detail]')].map((el) => [
      /** @type {HTMLElement} */ (el).dataset.platformDetail,
      /** @type {HTMLDetailsElement} */ (el).open,
    ]),
    focused = /** @type {HTMLElement} */ (document.activeElement),
    focusAction = focused?.dataset?.action,
    focusDetail = /** @type {HTMLElement} */ (focused?.closest('[data-platform-detail]'))?.dataset
      .platformDetail;
  render();
  for (const [key, open] of details) {
    const detail = /** @type {HTMLDetailsElement} */ (
      document.querySelector(`[data-platform-detail="${key}"]`)
    );
    if (detail) detail.open = !!open;
  }
  if (focusAction || focusDetail) {
    const target = /** @type {HTMLElement} */ (
      document.querySelector(
        focusAction
          ? `[data-action="${focusAction}"]`
          : `[data-platform-detail="${focusDetail}"] > summary`,
      )
    );
    target?.focus({ preventScroll: true });
  }
}
async function platformUpdateStatusRequest() {
  const controller = new AbortController(),
    timer = setTimeout(() => controller.abort(), 15000);
  try {
    return await api('/platform-updates', 'GET', undefined, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
/** @param {BrowserPlatformData} data */
function platformUpdateStatusKey(data) {
  if (!data?.maintenance) return JSON.stringify(data);
  const { observedAt, lastStatusAt, ...maintenance } = data.maintenance;
  return JSON.stringify({ ...data, maintenance });
}
async function loadPlatformUpdates() {
  if (platformUpdateLoading || currentUser.role !== 'admin' || page !== 'platform-updates') return;
  platformUpdateLoading = true;
  const generation = ++platformUpdateRequestGeneration;
  const observed = platformUpdateData?.operation;
  if (observed?.phase === 'installing' && observed.operationId && !platformUpdateReturn)
    platformUpdateReturn = { operationId: observed.operationId, version: observed.version };
  try {
    const data = await platformUpdateStatusRequest();
    if (generation !== platformUpdateRequestGeneration) return;
    const changed =
      platformUpdateStatusKey(data) !== platformUpdateStatusKey(platformUpdateData) ||
      platformUpdateConnectionLost ||
      !!platformUpdateStatusError;
    platformUpdateData = data;
    platformStatusCheckedAt = new Date().toISOString();
    if (
      platformUpdateReturn &&
      data.operation?.operationId === platformUpdateReturn.operationId &&
      data.operation?.outcomeVersion
    )
      platformUpdateReturn.outcomeVersion = data.operation.outcomeVersion;
    if (data.maintenance?.active && data.operation?.operationId) {
      platformUpdateReturn = {
        operationId: data.operation.operationId,
        version: data.operation.version,
        outcomeVersion: data.maintenance.outcomeVersion,
      };
    }
    if (platformUpdateAction === 'platform-update-refresh') platformUpdateAction = '';
    platformUpdateConnectionLost = false;
    platformUpdateDisconnectedAt = 0;
    platformUpdateStatusError = '';
    syncPlatformUpdateJobs();
    if (
      page === 'platform-updates' &&
      !data.maintenance?.active &&
      platformUpdateReturn &&
      !platformUpdateReloading &&
      data.operation?.operationId === platformUpdateReturn.operationId &&
      (data.operation?.phase === 'completed' ||
        (data.operation?.phase === 'failed' && !!platformUpdateReturn.outcomeVersion)) &&
      data.version === (platformUpdateReturn.outcomeVersion || platformUpdateReturn.version)
    ) {
      platformUpdateReloading = true;
      location.reload();
      return;
    }
    if (page === 'platform-updates') {
      if (changed) renderPlatformUpdates();
      else {
        const checked = /** @type {HTMLTimeElement | null} */ (
          document.querySelector('.page-title .storage-checked time')
        );
        if (checked) {
          checked.dateTime = platformStatusCheckedAt;
          checked.textContent = 'Checked ' + storageClock(platformStatusCheckedAt);
        }
        const timer = document.querySelector('[data-platform-update-elapsed]');
        if (timer && data.operation) {
          const timing = platformUpdateTiming(data, data.operation, true, false);
          if (timing.running && timer.textContent !== timing.line) timer.textContent = timing.line;
        }
      }
    }
  } catch (caughtError) {
    if (generation !== platformUpdateRequestGeneration) return;
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (page === 'platform-updates' && !$('#shell').hidden) {
      const temporary = !error.status || [408, 429, 502, 503, 504].includes(error.status),
        message = temporary ? '' : error.message,
        changed =
          platformUpdateConnectionLost !== temporary || platformUpdateStatusError !== message;
      platformUpdateConnectionLost = temporary;
      if (temporary && !platformUpdateDisconnectedAt) platformUpdateDisconnectedAt = Date.now();
      platformUpdateStatusError = message;
      if (platformUpdateData && (changed || temporary)) renderPlatformUpdates();
      else if (!platformUpdateData) {
        const status = $('#main [role=status]');
        if (status) {
          status.setAttribute('role', 'alert');
          status.textContent =
            'Unable to load update status. ' + error.message + ' Retrying automatically…';
        }
      }
    }
  } finally {
    platformUpdateLoading = false;
    clearTimeout(platformUpdateTimer);
    if (page === 'platform-updates') platformUpdateTimer = setTimeout(loadPlatformUpdates, 5000);
  }
}
function bindPlatformUpdates() {
  if (page !== 'platform-updates') {
    clearTimeout(platformUpdateTimer);
    return;
  }
  if (!platformUpdateLoading) loadPlatformUpdates();
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-action^="platform-update-"]')
  ).forEach(
    (el) =>
      (el.onclick = () =>
        perform(async () => {
          const action = el.dataset.action;
          if (el.disabled || platformUpdateAction) return;
          const view = platformUpdateData && platformUpdateViewState(platformUpdateData);
          if (
            (action === 'platform-update-prepare' && !view?.canPrepare) ||
            (action === 'platform-update-install' && !view?.canInstall) ||
            (action === 'platform-update-recover' && !view?.canRecover) ||
            ([
              'platform-update-check',
              'platform-update-credential',
              'platform-update-credential-remove',
            ].includes(action) &&
              view?.blocked)
          )
            return;
          platformUpdateAction = action;
          el.disabled = true;
          try {
            if (action === 'platform-update-reload') {
              location.reload();
              return;
            }
            if (action === 'platform-update-refresh') {
              await loadPlatformUpdates();
              return;
            }
            if (action === 'platform-update-credential') {
              platformCredentialForm();
              return;
            }
            if (action === 'platform-update-credential-remove') {
              if (
                !(await confirmAction({
                  heading: 'Remove the saved FLYTIMP release token?',
                  description:
                    'Private release access will use the optional environment credential, or public access if none is set.',
                  confirmLabel: 'Remove saved token',
                  destructive: true,
                }))
              )
                return;
              platformUpdateRequestGeneration++;
              platformUpdateData = await api('/platform-updates/credential', 'PUT', {
                token: '',
                confirmRemove: true,
              });
              platformUpdateAction = '';
              renderPlatformUpdates();
              return;
            }
            if (action === 'platform-update-recover') {
              const operation = platformUpdateData.operation;
              if (
                !(await confirmAction({
                  heading: 'Recover FLYTIMP ' + operation.version + '?',
                  description:
                    'Operation ' +
                    operation.operationId +
                    '. Recovery verifies the installation and its matching backup, may restore the previous release and database, and restarts the service. Active maintenance tasks must finish first.',
                  confirmLabel: 'Recover operation',
                }))
              )
                return;
              if (
                !platformUpdateData.operation?.recoveryAvailable ||
                platformUpdateConnectionLost ||
                platformUpdateStatusError ||
                platformUpdateData.operation.operationId !== operation.operationId ||
                platformUpdateData.operation.version !== operation.version ||
                platformUpdateData.blockers?.length ||
                ['running', 'unknown'].includes(platformUpdateData.operation.taskState)
              )
                return;
              platformUpdateRequestGeneration++;
              platformUpdateData = await api('/platform-updates/recover', 'POST', {
                operationId: operation.operationId,
                version: operation.version,
                confirm: true,
              });
              platformUpdateAction = '';
              syncPlatformUpdateJobs();
              renderPlatformUpdates();
              return;
            }
            if (action === 'platform-update-install') {
              const operation = platformUpdateData.operation;
              modal(
                `<h2>Install FLYTIMP ${esc(operation.version)}?</h2><p>The console will pause while the release is backed up, installed and checked. ${operation.monitoringAvailable ? 'This page will keep showing live update progress and return to the console when startup is confirmed.' : 'Live progress will pause while the console is offline. Leave this page open; it will reconnect and return when startup is confirmed.'}</p><p>Current customer configuration and artifacts are retained. If installation fails, the updater attempts to restore its backup.</p><label><input id="platform-update-confirm" type="checkbox">I am ready for a brief service interruption.</label><div class="dialog-footer"><button id="platform-update-cancel">Cancel</button><button id="platform-update-apply" class="primary" disabled>Install & restart</button></div>`,
                { wide: true },
              );
              $('#platform-update-cancel').onclick = closeModal;
              $('#platform-update-confirm').onchange = (e) => {
                $('#platform-update-apply').disabled = !(
                  /** @type {HTMLInputElement} */ (e.target).checked
                );
              };
              $('#platform-update-apply').onclick = () =>
                perform(async () => {
                  const apply = $('#platform-update-apply');
                  if (
                    apply.disabled ||
                    platformUpdateAction ||
                    !platformUpdateViewState(platformUpdateData).canInstall ||
                    platformUpdateData.operation?.operationId !== operation.operationId ||
                    platformUpdateData.operation?.version !== operation.version
                  )
                    return;
                  platformUpdateAction = 'platform-update-install';
                  apply.disabled = true;
                  const ownsDialog = modalCheckpoint();
                  try {
                    // Refresh the operation and its short-lived monitor grant before the console stops.
                    platformUpdateRequestGeneration++;
                    platformUpdateData = await platformUpdateStatusRequest();
                    const latest = platformUpdateData.operation;
                    if (
                      latest?.operationId === operation.operationId &&
                      latest.monitoringAvailable === false
                    )
                      throw Error(
                        'Live update status could not be authorized. Refresh and review installation again.',
                      );
                    if (
                      !platformUpdateData.supported ||
                      platformUpdateData.maintenance?.active ||
                      latest?.phase !== 'prepared' ||
                      latest.operationId !== operation.operationId ||
                      latest.version !== operation.version ||
                      platformUpdateData.blockers?.length
                    ) {
                      if (ownsDialog()) closeModal();
                      else
                        toast(
                          'Installation was not started. Review the current update status.',
                          true,
                          true,
                        );
                      return;
                    }
                    platformUpdateReturn = {
                      operationId: operation.operationId,
                      version: operation.version,
                    };
                    platformUpdateRequestGeneration++;
                    platformUpdateData = await api('/platform-updates/install', 'POST', {
                      operationId: operation.operationId,
                      version: operation.version,
                    });
                    syncPlatformUpdateJobs();
                    if (ownsDialog()) closeModal();
                    else toast('Installation requested.', false, true);
                    platformUpdateAction = '';
                    renderPlatformUpdates();
                    await loadPlatformUpdates();
                  } catch (caughtError) {
                    const error = /** @type {BrowserServiceError} */ (caughtError);

                    apply.disabled = false;
                    throw error;
                  } finally {
                    const pending = !!platformUpdateAction;
                    platformUpdateAction = '';
                    if (pending && page === 'platform-updates') renderPlatformUpdates();
                  }
                });
              return;
            }
            if (action === 'platform-update-prepare' && view.replacement) {
              const operation = platformUpdateData.operation,
                candidate = platformUpdateData.check.candidate;
              if (
                !(await confirmAction({
                  heading: `Replace prepared FLYTIMP ${operation.version} with ${candidate.version}?`,
                  description:
                    'The new release will be downloaded and verified. Installation still requires your approval.',
                  confirmLabel: 'Replace prepared release',
                }))
              )
                return;
              if (
                platformUpdateConnectionLost ||
                platformUpdateStatusError ||
                platformUpdateData.checking ||
                platformUpdateData.operation?.operationId !== operation.operationId ||
                platformUpdateData.operation?.phase !== 'prepared' ||
                platformUpdateData.check?.candidate?.key !== candidate.key
              )
                return;
            }
            if (action === 'platform-update-check') renderPlatformUpdates();
            platformUpdateRequestGeneration++;
            platformUpdateData =
              await /** @type {Promise<BrowserApiResult<`/platform-updates/${string}`>>} */ (
                api(
                  '/platform-updates/' + (action === 'platform-update-check' ? 'check' : 'prepare'),
                  'POST',
                  action === 'platform-update-prepare'
                    ? { key: platformUpdateData.check.candidate.key }
                    : {},
                )
              );
            syncPlatformUpdateJobs();
            platformUpdateAction = '';
            renderPlatformUpdates();
            await loadPlatformUpdates();
          } finally {
            const pending = !!platformUpdateAction;
            platformUpdateAction = '';
            if (pending && page === 'platform-updates' && platformUpdateData)
              renderPlatformUpdates();
            if (el.isConnected) {
              const current = platformUpdateData && platformUpdateViewState(platformUpdateData);
              el.disabled =
                (action === 'platform-update-prepare' && !current?.canPrepare) ||
                (action === 'platform-update-install' && !current?.canInstall) ||
                (action === 'platform-update-recover' && !current?.canRecover) ||
                ([
                  'platform-update-check',
                  'platform-update-credential',
                  'platform-update-credential-remove',
                ].includes(action) &&
                  current?.blocked);
            }
          }
        })),
  );
}

function syncPlatformUpdateJobs() {
  if (!platformUpdateData?.jobs || !state.job) return;
  const jobs = platformUpdateData.jobs.filter(
    (j) =>
      !j.packageJobId ||
      !state.job.some((current) => current.id === j.packageJobId && current.status === 'running'),
  );
  state.job = state.job
    .filter((j) => !['platform-update', 'platform-work'].includes(j.kind))
    .concat(jobs);
  if (typeof activityJobs !== 'undefined' && activityScope === tenantId)
    activityJobs = activityJobs
      .filter((j) => !['platform-update', 'platform-work'].includes(j.kind))
      .concat(jobs);
}
function platformUpdateFailureMarkup(operation) {
  const f = operation.failure,
    message = failureText(f.message);
  return (
    '<details class="platform-update-failure" data-platform-detail="failure"><summary>Failure details for FLYTIMP ' +
    esc(operation.version) +
    '</summary><dl class="platform-update-facts"><div><dt>Phase</dt><dd>' +
    esc(f.phase) +
    '</dd></div><div><dt>Message</dt><dd>' +
    esc(message) +
    originalErrorMarkup(f.message, message) +
    '</dd></div><div><dt>Rollback outcome</dt><dd>' +
    esc(f.rollback) +
    '</dd></div></dl><details data-platform-detail="log"><summary>Sanitized log excerpt</summary><pre class="evidence-pre">' +
    esc(f.logExcerpt) +
    '</pre></details></details>'
  );
}
function platformCredentialForm() {
  if (currentUser.role !== 'admin') return;
  modal(
    '<h2>GitHub access · FLYTIMP releases</h2><p>Use a token restricted to Rismondo-NET/FLYTIMP with Contents: Read-only. The saved token is encrypted and never returned to the console.</p><form id="platform-credential-form"><label>New repository token<input name="token" type="password" autocomplete="new-password" minlength="10" maxlength="1000" required></label><p id="platform-credential-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="platform-credential-cancel">Cancel</button><button class="primary">Save token</button></div></form>',
    { wide: true },
  );
  const form = $('#platform-credential-form');
  let pending = false;
  $('#platform-credential-cancel').onclick = closeModal;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (pending) return;
    pending = true;
    try {
      const ownsDialog = modalCheckpoint();
      platformUpdateRequestGeneration++;
      platformUpdateData = await api('/platform-updates/credential', 'PUT', {
        token: form.elements.token.value,
      });
      form.elements.token.value = '';
      if (ownsDialog()) closeModal();
      render();
      toast('Token saved. Check for updates to verify access.', false, true);
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      reportRefusal(form, '#platform-credential-error', error.message, true);
    } finally {
      pending = false;
    }
  };
}
