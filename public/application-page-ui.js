// One page per application: versions, assignments, device status, update policy and history together.
const applicationTabs = [
  ['overview', 'Overview'],
  ['versions', 'Versions'],
  ['assignments', 'Assignments'],
  ['devices', 'Devices'],
  ['settings', 'Settings'],
  ['history', 'History'],
];
const assignmentCache =
  /** @type {Map<string, {loading?: boolean; at: number; rows?: BrowserAssignment[]; error?: string}>} */ (
    new Map()
  );
const purposeName = (p) => (p.updatesOnly ? 'Update only' : 'Installation');
function applicationRoute() {
  const [, id, tab] = page.split('/');
  return {
    id: decodeURIComponent(id || ''),
    tab: applicationTabs.some(([key]) => key === tab) ? tab : 'overview',
  };
}
function applicationHref(id, tab) {
  return '#application/' + encodeURIComponent(id) + (tab && tab !== 'overview' ? '/' + tab : '');
}
/** @typedef {{purpose: 'install'|'update', vendorVersion: string|null, vendorSeenAt: string|null, intuneVersion: string|null, assignedVersion: string|null, behindSince: string|null, state: 'current'|'behind'|'held'|'not-deployed', reason: string, action?: BrowserAttentionItem['action'] & {href: string}}} BrowserLineStatus */
function applicationLineStatuses(id) {
  const workspace =
    /** @type {BrowserState & {lineStatuses?: Record<string, BrowserLineStatus[]>}} */ (state);
  return workspace.lineStatuses?.[id];
}
function applicationLineStatusMarkup(id) {
  if (!state.tenant?.directoryId) return '';
  const statuses = applicationLineStatuses(id);
  if (!statuses?.length) return '';
  const labels = {
    current: 'Current',
    behind: 'Behind',
    held: 'Held',
    'not-deployed': 'Not published',
  };
  return `<section aria-label="Deployment lines" class="application-line-status">${statuses
    .map(
      (line, index) =>
        `<article><header><h2>${line.purpose === 'install' ? 'Installation app' : 'Update-only app'}</h2><span class="status-chip ${line.behindSince || line.state === 'held' ? 'warning' : ''}">${line.state === 'not-deployed' && line.intuneVersion ? 'Assignment not confirmed' : labels[line.state]}</span></header><dl><div><dt>Vendor</dt><dd title="${line.vendorSeenAt ? esc(date(line.vendorSeenAt)) : ''}">${esc(line.vendorVersion || '—')}</dd></div><div><dt>In Intune</dt><dd>${esc(line.intuneVersion || '—')}</dd></div><div><dt>Holds assignments</dt><dd>${esc(line.assignedVersion || '—')}</dd></div><div><dt>Behind since</dt><dd>${line.behindSince ? `<time datetime="${esc(line.behindSince)}">${esc(date(line.behindSince))}</time>` : '—'}</dd></div></dl><p>${line.reason === 'No assignment holder is confirmed.' && line.intuneVersion ? 'The deployment check has not confirmed an assignment for this app.' : esc(line.reason)}${line.action && canOpenAttentionAction(line.action) ? ` <a href="${esc(line.action.href)}" data-line-status-action="${index}">${esc(line.action.label)}</a>` : line.state === 'not-deployed' && line.intuneVersion ? ` <a href="${applicationHref(id, 'assignments')}">View Intune assignments</a>` : ''}</p></article>`,
    )
    .join('')}</section>`;
}
function applicationPublications(recipeId) {
  return state.publication
    .filter((p) => p.recipeId === recipeId && !p.deletedAt)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
function currentPublications(recipeId, publications = applicationPublications(recipeId)) {
  const seen = new Set();
  return publications.filter((p) => {
    const key = !!p.updatesOnly;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function policyFor(recipeId) {
  return (
    state.updatePolicies?.[recipeId] || {
      mode: 'off',
      label: 'Don’t update automatically',
      summary: 'New versions are not checked automatically.',
      paused: false,
    }
  );
}
function policyStatusMarkup(policy) {
  const covered = policy.deployments?.filter((line) => line.covered) || [],
    partial = covered.length && covered.length < policy.deployments.length;
  return `${partial ? ` <span class="status-chip warning">${covered[0].updatesOnly ? 'Update only' : 'Install only'}</span>` : ''}${policy.paused ? ' <span class="status-chip warning">Paused</span>' : ''}`;
}
function applicationPolicySummary(policy) {
  const behind = policy.lineLeftBehind;
  if (!behind) return policy.summary;
  // describePolicy includes this sentence for other consumers. Here the coverage row and
  // attention item already identify the excluded line, so keep the remaining policy details.
  const label = behind.label.toLowerCase();
  const sentence =
    policy.deploymentScope === 'all'
      ? ` The ${label} is excluded and stays at ${behind.version}.`
      : ` The ${label} is not updated by this policy and stays at ${behind.version || 'its current version'}; choose to update all deployments to include it.`;
  return policy.summary.replace(sentence, '');
}
function policyMarkup(recipeId, { compact = false, applicationDetail = false } = {}) {
  const policy = policyFor(recipeId),
    label = compact ? 'status-chip neutral policy-chip' : 'policy-label';
  return `<span class="${label}">${esc(policy.label)}</span>${policyStatusMarkup(policy)}${compact ? '' : ` <small>${esc(applicationDetail ? applicationPolicySummary(policy) : policy.summary)}</small>`}`;
}
function policyPublishesAutomatically(policy) {
  return ['current', 'rings', 'upload', 'custom'].includes(policy.mode);
}
function policyDeploymentsMarkup(recipeId, policy) {
  const lines = policy.deployments || [];
  if (!lines.length) return '';
  const publishes = policyPublishesAutomatically(policy),
    excluded = publishes ? lines.filter((line) => !line.covered) : [],
    inventory = state.inventory?.directoryId === state.tenant.directoryId ? state.inventory : null;
  const checked = policy.mode === 'current' ? workspaceRelativeTime(inventory?.checkedAt) : '';
  const rows = lines
    .map((line) => {
      const coverage = !publishes
          ? 'No automatic deployment'
          : !line.covered
            ? 'Not updated'
            : policy.paused
              ? 'Included · paused'
              : 'Included',
        behavior = !publishes
          ? ''
          : !line.covered
            ? 'Outside the saved policy'
            : policy.mode === 'current'
              ? 'Copies assignments to each new version'
              : policy.mode === 'upload'
                ? 'Uploads without assignments'
                : policy.mode === 'rings'
                  ? 'Uses update rings'
                  : 'Uses saved targets',
        source =
          policy.mode === 'current' && line.covered
            ? line.sourceVersion
              ? `<strong>${esc(line.sourceVersion)}</strong><small>${line.sourceUpdatesOnly ? 'Update only' : 'Installation'}</small>${line.sourceAppId ? assignmentBadge([], [line.sourceAppId], !!checked) : ''}`
              : '<span class="error-text">Source unavailable</span>'
            : '—';
      return `<tr${publishes && !line.covered ? ' class="policy-excluded"' : ''}><th scope="row">${line.updatesOnly ? 'Update only' : 'Installation'}</th><td><strong>${esc(line.version)}</strong></td><td><span class="status-chip ${!publishes ? 'neutral' : !line.covered || policy.paused ? 'warning' : 'good'}">${coverage}</span>${behavior ? `<small>${behavior}</small>` : ''}</td><td>${source}</td></tr>`;
    })
    .join('');
  return `${excluded.length ? `<p class="muted policy-coverage-link">${esc(excluded.map((line) => line.label).join(' and '))} outside this policy.</p>` : ''}<div class="table-wrap"><table class="policy-deployments" data-managed-sort><caption class="visually-hidden">Automatic update coverage and assignment sources</caption><thead><tr><th scope="col">Deployment</th><th scope="col">Latest in Intune</th><th scope="col">New versions</th><th scope="col">Assignment source</th></tr></thead><tbody>${rows}</tbody></table></div><p class="muted policy-assignment-link"><a href="${applicationHref(recipeId, 'assignments')}">View assignments</a>${checked ? ` · Status checked ${esc(checked)}` : ''}</p>`;
}
function versionMarkup(recipeId) {
  const v = applicationVersionState(recipeId);
  if (v.state === 'unchecked') return '<span class="status-text muted">Not checked</span>';
  if (v.state === 'not-published')
    return `<span class="status-text">${esc(v.vendor)}</span><small>Not in Intune yet</small>`;
  if (v.state === 'published')
    return `<span class="status-text">${esc(v.current)}</span><small>In Intune</small>`;
  return `<span class="status-text">${esc(v.current)}</span><small>${v.state === 'update' ? `<span class="status-chip info">Update: ${esc(v.vendor)}</span>` : 'Up to date'}</small>`;
}
function applicationMenu(r) {
  if (currentUser.role === 'viewer') return '';
  return consoleRowMenu(
    'application-menu',
    r.name,
    button('Edit application', 'edit-app', r.id) +
      (tenantId === 'local'
        ? ''
        : button(
            state.build.some((b) => b.recipeId === r.id) ? 'Rebuild package' : 'Build package',
            'rebuild',
            r.id,
          )),
  );
}
function applicationIdentity(r) {
  return `${icon(r)}<div><h1>${esc(r.name)}</h1><p>${esc(r.publisher)} · ${esc(r.profileName || 'Default')} · ${esc(r.architecture)} · ${esc(installationContextLabel(r.installContext || 'system'))} · ${esc(applicationSourceName(r.source))}</p></div>`;
}
function applicationActions(r) {
  const primary =
    currentUser.role === 'viewer'
      ? ''
      : tenantId !== 'local'
        ? button('Deploy to Intune', 'guided-deploy', r.id, 'primary')
        : recipeBuildAction(r);
  return `${currentUser.role !== 'viewer' ? button('Check for updates', 'discover', r.id) : ''}${primary}${applicationMenu(r)}`;
}
function applicationDrawerContent(r) {
  const policy = policyFor(r.id);
  return {
    header: `${applicationIdentity(r)}${applicationCopyName(r)}`,
    body:
      applicationLineStatusMarkup(r.id) +
      applicationFacts(r, true) +
      applicationAttention(r, policy) +
      applicationUpdatePolicy(r, policy) +
      `<nav aria-label="Application sections">${applicationTabs
        .slice(1)
        .map(([key, label]) => `<a href="${applicationHref(r.id, key)}">${label}</a>`)
        .join(
          '',
        )}<a class="application-open" href="${applicationHref(r.id)}">Open application page</a></nav>`,
    footer: applicationActions(r),
  };
}
function applicationPage() {
  const { id, tab } = applicationRoute(),
    r = state.recipe.find((x) => x.id === id);
  if (!r)
    return (
      `<a href="#catalog">Browse applications</a>` +
      empty(
        'Application not found',
        'It may have been removed, or it belongs to another customer. Choose a customer or open Applications.',
      )
    );
  const policy = policyFor(r.id),
    publications = applicationPublications(r.id),
    builds = applicationUnpublishedBuilds(r.id);
  return (
    `<div class="application-head">${applicationIdentity(r)}<div class="actions">${applicationActions(r)}</div></div>` +
    applicationLineStatusMarkup(r.id) +
    `<nav class="package-tabs application-tabs" aria-label="Application sections">${applicationTabs.map(([key, label]) => `<a href="${applicationHref(r.id, key)}" ${key === tab ? 'aria-current="page"' : ''}>${label}${key === 'versions' ? ` <span class="tab-count">${consoleNumber(publications.length + builds.length)}</span>` : ''}</a>`).join('')}</nav>` +
    `<section class="application-tab" data-application-section="${tab}" aria-label="${applicationTabs.find(([key]) => key === tab)[1]}">${{ overview: applicationOverview, versions: () => applicationVersions(publications, builds), assignments: applicationAssignments, devices: applicationDevices, settings: applicationSettings, history: applicationHistory }[tab](r, policy)}</section>`
  );
}
// Company Portal (Available) installs: the update-only companion keeps them current.
// The server decides whether it applies; a missing endpoint or field hides the feature.
const companionCache =
  /** @type {Map<string, {loading?: boolean, at: number, data?: any, unavailable?: boolean}>} */ (
    new Map()
  );
const companionCacheAge = 5 * 60 * 1000;
const companionKey = (recipeId) => tenantId + ':' + recipeId;
function companionOffered(recipeId) {
  const entry = companionCache.get(companionKey(recipeId));
  return !!(
    currentUser.role !== 'viewer' &&
    entry?.data &&
    entry.data.applicable === true &&
    entry.data.present === false
  );
}
function companionNoticeMarkup(recipeId) {
  if (!companionOffered(recipeId)) return '';
  return `<section class="notice application-companion" id="application-companion-notice"><div><strong>Company Portal installs stay on the version users installed</strong><p>An update-only companion updates devices that already have this app, without installing it anywhere else.</p></div>${button('Add update-only companion', 'companion-review', recipeId, 'primary')}</section>`;
}
function companionBlockerText(blocker) {
  return typeof blocker === 'string'
    ? blocker
    : blocker?.message || 'Another operation is in progress.';
}
async function loadApplicationCompanion(recipeId, force = false) {
  if (currentUser.role === 'viewer' || tenantId === 'local' || !state.tenant?.directoryId) return;
  const scope = tenantId,
    key = companionKey(recipeId),
    cached = companionCache.get(key);
  if (!force && cached && (cached.loading || Date.now() - cached.at < companionCacheAge)) return;
  companionCache.set(key, { loading: true, at: Date.now() });
  try {
    const data = await api(`/tenants/${scope}/update-companion/${encodeURIComponent(recipeId)}`);
    companionCache.set(key, {
      at: Date.now(),
      data: data && typeof data === 'object' ? data : undefined,
    });
  } catch (caught) {
    // Only a 404 means the feature does not exist here. Other failures are retried on the next render.
    if (/** @type {BrowserServiceError} */ (caught).status === 404)
      companionCache.set(key, { at: Date.now(), unavailable: true });
    else companionCache.delete(key);
    if (/** @type {BrowserServiceError} */ (caught).status !== 404) return;
  }
  if (scope === tenantId && page.startsWith('application/') && applicationRoute().id === recipeId)
    render();
}
// The route asks for the review once per navigation: the query is removed first, so the render
// that the read triggers does not ask again, and the same link works again later.
function openRequestedCompanionReview(recipeId) {
  if (!/[?&]companion=review(&|$)/.test(location.hash)) return;
  history.replaceState(null, '', location.hash.split('?')[0]);
  perform(async () => {
    const scope = tenantId;
    await loadApplicationCompanion(recipeId, true);
    if (scope !== tenantId || applicationRoute().id !== recipeId) return;
    // Whatever the read returned, the review re-reads and states the error, the "does not apply"
    // notice or the existing companion, so the link never ends silently.
    return companionReviewForm(recipeId);
  });
}
/** @param {CompanionTargets} choice */
async function companionReviewForm(recipeId, message = '', choice = { mode: 'available' }) {
  const scope = tenantId,
    recipe = state.recipe.find((r) => r.id === recipeId),
    path = `/tenants/${scope}/update-companion/${encodeURIComponent(recipeId)}`,
    dialog = (body, footer) =>
      `<section class="companion-review delivery-dialog"><header class="delivery-dialog-header"><h2>Add update-only companion</h2><p class="muted">${esc(state.tenant.name)} · ${esc(recipe?.name || 'Application')}</p></header><div class="delivery-dialog-body">${body}</div><div class="dialog-footer">${footer}</div></section>`,
    readReview = (targets) =>
      api(
        path +
          (targets.mode === 'available'
            ? ''
            : '?' + new URLSearchParams(companionTargetQuery(targets))),
      );
  modal(
    dialog(
      '<p id="companion-loading" role="status">Reviewing Company Portal coverage…</p>',
      '<button type="button" id="companion-cancel">Cancel</button>',
    ),
    { wide: true },
  );
  const loading = $('#companion-loading');
  const alive = (element) => scope === tenantId && element.isConnected && $('#modal').open;
  $('#companion-cancel').onclick = closeModal;
  let review;
  try {
    review = /** @type {any} */ (await readReview(choice));
  } catch (caught) {
    if (!alive(loading)) return;
    const e = /** @type {BrowserServiceError} */ (caught);
    if (e.status === 404)
      companionCache.set(companionKey(recipeId), { at: Date.now(), unavailable: true });
    modal(
      dialog(
        `<p class="error-text" role="alert">${esc(e.status === 404 ? 'This feature is not available for this application.' : e.message)}</p>`,
        '<button type="button" id="companion-close">Close</button>',
      ),
      { wide: true },
    );
    $('#companion-close').onclick = closeModal;
    if (e.status === 404) render();
    return;
  }
  if (!alive(loading)) return;
  companionCache.set(companionKey(recipeId), { at: Date.now(), data: review });
  const blocked = !review.applicable || review.present || review.blocker;
  const availability = review.blocker
    ? `<div class="flow-blocker" role="alert"><div><strong>Cannot add the companion yet</strong><p>${esc(companionBlockerText(review.blocker))}</p></div></div>`
    : review.present
      ? '<p class="notice">An update-only companion is already in place.</p>'
      : '<p class="notice">An update-only companion does not apply to this application.</p>';
  modal(
    dialog(
      blocked
        ? availability +
            (review.targets?.length
              ? companionSummarySection(review.targets, 'Assignment summary')
              : '')
        : `<div id="companion-target-choice">${companionChoiceMarkup(choice, review.targets || [], recipe?.installContext === 'user')}</div>`,
      `<p id="companion-error" class="error-text" role="alert" tabindex="-1" ${message ? '' : 'hidden'}>${esc(message)}</p><button type="button" id="companion-cancel">Cancel</button><button type="button" id="companion-resend" hidden>Send again</button><button type="button" class="primary" id="companion-confirm" ${blocked ? 'disabled' : ''}>Add companion</button>`,
    ),
    { wide: true },
  );
  const error = $('#companion-error'),
    confirm = /** @type {HTMLButtonElement} */ ($('#companion-confirm')),
    resend = /** @type {HTMLButtonElement} */ ($('#companion-resend'));
  const chooser = /** @type {HTMLElement} */ ($('#companion-target-choice'));
  const controls = /** @type {HTMLFieldSetElement} */ (
    chooser?.querySelector('[data-companion-controls]')
  );
  let reviewedTargets = choice,
    availableTargets = choice.mode === 'available' ? review.targets || [] : [],
    reviewNumber = 0,
    submitted;
  if (message) error.focus();
  $('#companion-cancel').onclick = closeModal;
  if (!blocked && chooser) {
    const status = /** @type {HTMLElement} */ (
      chooser.querySelector('[data-companion-review-status]')
    );
    const reviewChoice = async () => {
      if (submitted) return;
      const current = ++reviewNumber,
        targets = readCompanionTargets(chooser),
        issue = companionTargetError(targets);
      syncCompanionTargets(
        chooser,
        targets,
        targets.mode === 'available'
          ? availableTargets
          : companionPlannedTargets(targets, undefined),
      );
      confirm.disabled = true;
      error.hidden = true;
      status.hidden = !!issue;
      if (issue) return;
      status.textContent = 'Reviewing companion targets…';
      try {
        const latest = /** @type {any} */ (await readReview(targets));
        if (!alive(chooser) || current !== reviewNumber) return;
        review = latest;
        reviewedTargets = targets;
        if (targets.mode === 'available') availableTargets = latest.targets || [];
        syncCompanionTargets(chooser, targets, latest.targets || []);
        status.hidden = true;
        confirm.disabled = !latest.applicable || latest.present || !!latest.blocker;
        if (confirm.disabled) {
          error.textContent = latest.blocker
            ? companionBlockerText(latest.blocker)
            : 'This Available deployment cannot add a companion.';
          error.hidden = false;
        }
      } catch (caught) {
        if (!alive(chooser) || current !== reviewNumber) return;
        status.hidden = true;
        error.textContent = /** @type {Error} */ (caught).message;
        error.hidden = false;
      }
    };
    chooser.onchange = (event) => {
      if (/** @type {HTMLInputElement} */ (event.target).name === 'companionTargetMode')
        return reviewChoice();
    };
    bindCompanionChoice(chooser, reviewChoice);
  }
  const succeeded = async (flowId, note = '') => {
    companionCache.delete(companionKey(recipeId));
    modal(
      `<section class="companion-review"><h2>Companion queued</h2><p>The update-only companion for ${esc(recipe?.name || 'this application')} is queued. Company Portal installs will be kept up to date once it is delivered.${note ? ' ' + esc(note) : ''}</p><div class="dialog-footer"><button type="button" id="companion-done">Close</button>${flowId ? '<button type="button" id="companion-progress">Open progress</button>' : ''}</div></section>`,
    );
    $('#companion-done').onclick = closeModal;
    const progress = $('#companion-progress');
    if (progress && typeof showDeploymentProgress === 'function')
      progress.onclick = () => perform(() => showDeploymentProgress(flowId));
    try {
      await refresh({ workspaceOnly: true });
      await loadApplicationCompanion(recipeId, true);
    } catch (caught) {
      toast(
        `The companion is queued, but the page could not refresh: ${/** @type {Error} */ (caught).message}`,
        true,
        scope,
      );
    }
  };
  /** The outcome of the request is unknown: only read the state again, never post again. */
  const offerCheck = (text) => {
    error.textContent = text;
    error.hidden = false;
    error.focus();
    confirm.textContent = 'Check again';
    confirm.disabled = false;
    confirm.onclick = async () => {
      confirm.disabled = true;
      try {
        const latest = /** @type {any} */ (await api(path));
        if (scope !== tenantId) return;
        if (latest.present) return succeeded(undefined, 'It was already created.');
        error.textContent =
          'No companion exists yet. You can send the request again with the same review (the server applies it once), or close and reopen the review.';
        // The same revision is safe to repeat: the server is idempotent per revision.
        resend.hidden = false;
      } catch (caught) {
        error.textContent = `${/** @type {Error} */ (caught).message} Check again in a moment.`;
      }
      error.hidden = false;
      confirm.disabled = false;
    };
  };
  const send = async () => {
    submitted ||= { revision: review.revision, targets: reviewedTargets };
    if (controls) controls.disabled = true;
    confirm.disabled = true;
    resend.disabled = true;
    error.hidden = true;
    let result;
    try {
      result = /** @type {any} */ (await api(path, 'POST', submitted));
    } catch (caught) {
      const e = /** @type {BrowserServiceError} */ (caught);
      if (scope !== tenantId) return;
      if (e.status >= 400 && e.status < 500)
        return companionReviewForm(recipeId, e.message, submitted.targets);
      resend.hidden = true;
      resend.disabled = false;
      return offerCheck(
        `${e.message} The outcome is unknown. Check again before sending anything.`,
      );
    }
    if (scope !== tenantId) return;
    return succeeded(result?.flowId);
  };
  confirm.onclick = send;
  resend.onclick = send;
}

function applicationAttentionItems(recipeId, policy) {
  if (attentionData.scope !== tenantId) return [];
  return attentionData.items
    .filter((item) => item.recipeId === recipeId)
    .map((item) => {
      if (!['update-behind', 'install-behind'].includes(item.kind)) return item;
      const behind = policy.deployments?.find(
        (line) => !line.covered && !!line.updatesOnly === (item.kind === 'update-behind'),
      );
      const ahead = policy.deployments?.find(
        (line) => line.covered && behind && compareAppVersions(line.version, behind.version) > 0,
      );
      if (!ahead) return item;
      return {
        ...item,
        detail: `The ${ahead.label.toLowerCase()} is at ${ahead.version}. To include both copies, change the policy or deploy ${ahead.version} as ${behind.updatesOnly ? 'an update-only' : 'an installation'} app.`,
      };
    });
}
function applicationFacts(r, meter = false) {
  const version = applicationVersionState(r.id),
    release = state.release.find((x) => x.recipeId === r.id),
    device = applicationDeviceStatus(r.id),
    checked = workspaceRelativeTime(release?.checkedAt),
    collected = workspaceRelativeTime(device?.collectedAt);
  const facts = [
    ...(state.tenant?.directoryId && applicationLineStatuses(r.id)?.length
      ? []
      : [
          ['Vendor version', version.vendor || 'Not checked', checked ? 'Checked ' + checked : ''],
          [
            'In Intune',
            version.lines?.length > 1
              ? version.lines
                  .map((line) => `${line.updatesOnly ? 'Update' : 'Install'} ${line.version}`)
                  .join(' · ')
              : version.current || 'Not uploaded',
            version.state === 'update'
              ? 'Update available'
              : version.state === 'current'
                ? 'Up to date'
                : currentPublications(r.id).map(purposeName).join(' · '),
          ],
        ]),
    [
      'Installations',
      device?.reporting
        ? `${consoleNumber(device.installed)} of ${consoleNumber(device.reporting)}`
        : 'No reports',
      device?.reporting
        ? [
            device.deployments > 1
              ? 'Reporting devices across current copies'
              : 'Reporting devices',
            ...figuresRest(device),
            collected ? 'reported ' + collected : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : collected
          ? 'Last collected ' + collected
          : state.tenant.directoryId
            ? ''
            : 'Local only',
    ],
  ];
  return `<dl class="application-facts">${facts.map(([label, value, note]) => `<div><dt>${label}</dt><dd>${esc(value)}${meter && label === 'Installations' && Number.isFinite(device?.reporting) && device.reporting > 0 && Number.isFinite(device.installed) ? `<meter class="library-installation-meter" value="${device.installed}" max="${device.reporting}" aria-hidden="true"></meter>` : ''}${note ? `<small>${esc(note)}</small>` : ''}</dd></div>`).join('')}</dl>`;
}
function applicationAttention(r, policy) {
  const items = applicationAttentionItems(r.id, policy);
  return items.length
    ? `<section class="panel application-attention"><div class="panel-heading"><h2>Needs attention</h2></div>${attentionItemsMarkup(items, false)}</section>`
    : '<p class="muted application-attention">Nothing needs attention.</p>';
}
function applicationUpdatePolicy(r, policy) {
  const sub = state.subscription.find((x) => x.recipeId === r.id);
  return `<section class="panel update-policy-panel"><div class="panel-heading"><h2>Update policy</h2><div class="actions">${currentUser.role !== 'viewer' && sub?.enabled ? button(policy.paused ? 'Resume updates' : 'Pause updates', policy.paused ? 'updates-resume' : 'updates-pause', r.id) : ''}${currentUser.role !== 'viewer' ? button('Change policy', 'update-policy', r.id) : ''}</div></div><p class="policy-current">${policyMarkup(r.id, { applicationDetail: true })}</p>${policyDeploymentsMarkup(r.id, policy)}${currentUser.role !== 'viewer' && state.tenant.directoryId && policy.mode === 'upload' ? button('Configure version transitions', 'profile-transition-policy', r.id) : ''}${policy.paused ? '<p class="notice">Updates are paused. New versions are still found, but nothing is built, uploaded or assigned until you resume.</p>' : ''}</section>`;
}
function applicationOverview(r, policy) {
  const context = applicationContextInventory(r.id),
    risk = typeof applicationRiskPanel === 'function' ? applicationRiskPanel(r.id) : '';
  return (
    applicationFacts(r) +
    `<div class="application-overview-grid"><div class="application-overview-main">` +
    applicationAttention(r, policy) +
    `${companionNoticeMarkup(r.id)}${applicationContentStatus(r.id)}${applicationUpdatePolicy(r, policy)}</div><section class="panel application-overview-rail"><h2>Application details</h2>` +
    (context
      ? `<details class="application-secondary"><summary>Installation context in Intune</summary>${context}</details>`
      : '') +
    (risk
      ? `<details class="application-secondary" ${risk.includes('status-chip') && !risk.includes('status-chip good') ? 'open' : ''}><summary>Known risk</summary>${risk}</details>`
      : '') +
    `<details class="application-secondary"><summary>Package readiness</summary>${recipeReadiness(r)}</details></section></div>`
  );
}
const applicationInventoryRequests = new Map();
const applicationInventoryFailures = new Map();
const applicationInventoryKey = () => JSON.stringify([tenantId, state.tenant?.directoryId]);
let deferredInventoryView = '';
let partialVersions = /** @type {{key:string, data:BrowserInventory} | null} */ (null);
function versionsInventory() {
  if (
    partialVersions?.key === applicationInventoryKey() &&
    !(
      state.inventory?.directoryId === state.tenant.directoryId &&
      Date.parse(state.inventory.checkedAt) >= Date.parse(partialVersions.data.checkedAt)
    )
  )
    return partialVersions.data;
  return state.inventory?.directoryId === state.tenant.directoryId ? state.inventory : null;
}
function flushApplicationInventoryView() {
  if (!deferredInventoryView) return;
  if (deferredInventoryView !== applicationInventoryKey() || !page.startsWith('application/')) {
    deferredInventoryView = '';
    return;
  }
  if (!consoleCanReplaceView()) return;
  deferredInventoryView = '';
  render();
}
function refreshApplicationInventory(manual = false) {
  const scope = tenantId,
    directory = state.tenant.directoryId;
  if (!directory) return;
  const key = applicationInventoryKey();
  if (applicationInventoryRequests.has(key)) return applicationInventoryRequests.get(key);
  if (!manual && applicationInventoryFailures.has(key)) return;
  const current = () => key === applicationInventoryKey();
  const promise = api(`/tenants/${encodeURIComponent(scope)}/deployments?view=inventory`)
    .then((inventory) => {
      if (!current()) return;
      if (inventory.directoryId !== directory)
        throw Error('The inventory belongs to another directory.');
      applicationInventoryFailures.delete(key);
      partialVersions = inventory.complete === false ? { key, data: inventory } : null;
      if (!partialVersions) state.inventory = inventory;
    })
    .catch((error) => {
      applicationInventoryFailures.set(key, error.message || 'Could not read Intune inventory.');
      throw error;
    })
    .finally(() => {
      applicationInventoryRequests.delete(key);
      if (current() && page.startsWith('application/')) {
        deferredInventoryView = key;
        flushApplicationInventoryView();
      }
    });
  applicationInventoryRequests.set(key, promise);
  return promise;
}
function applicationUnpublishedBuilds(recipeId) {
  return state.build
    .filter(
      (b) =>
        b.recipeId === recipeId &&
        !b.artifactsDeletedAt &&
        !state.publication.some((p) => p.buildId === b.id && !p.deletedAt),
    )
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
function applicationVersions(pubs, builds) {
  const inventory = versionsInventory(),
    inventoryError =
      applicationInventoryFailures.get(applicationInventoryKey()) ||
      (inventory?.unverified?.some((row) => pubs.some((p) => p.appId === row.appId))
        ? 'Intune denied access to one or more versions. Check permissions and retry.'
        : ''),
    inventoryRetry = inventoryError
      ? `<div class="actions"><p class="error-text" role="status">${esc(inventoryError)}</p><button type="button" id="application-inventory-check">Check Intune</button></div>`
      : '',
    current = new Set();
  for (const purpose of [false, true]) {
    const publication = pubs.find((p) => !!p.updatesOnly === purpose);
    if (publication) current.add(publication.id);
  }
  const assignment = (p) => {
    if (p.assignmentsRetiredAt) return 'Moved to a newer version';
    if (p.assignmentsInheritedAt) return `Copied from previous version`;
    const app = inventory?.apps.find((a) => a.id === p.appId);
    return !inventory || inventory.unverified?.some((row) => row.appId === p.appId)
      ? 'Not checked'
      : !app &&
          (Date.parse(p.createdAt) > Date.parse(inventory.checkedAt) ||
            inventory.pending?.some((publication) => publication.appId === p.appId))
        ? inventoryError
          ? 'Not checked'
          : 'Checking Intune'
        : !app
          ? 'Not found in Intune'
          : app.assignmentKnown === false
            ? 'Not checked'
            : app.assigned
              ? 'Assigned'
              : 'Unassigned';
  };
  const devices = (p) => {
    const s = (state.deviceStatus || []).find((x) => x.appId === p.appId);
    if (!s?.figures) return '—';
    const { installed: having, reporting, failed } = s.figures,
      installed = `${consoleNumber(having)} of ${consoleNumber(reporting)}${failed ? ` · ${consoleNumber(failed)} failed` : ''}`;
    return (
      esc(installed) +
      (s.noSignedInUserDevices ? reportNoSignedInUserNote(s.noSignedInUserDevices) : '')
    );
  };
  // Every row has the same two slots, a row action and the menu, so the Actions column lines up.
  // The menu therefore stays where it holds a single item.
  const rows = pubs
    .map((p) => {
      const canRetry = p.configurationStatus === 'failed' && currentUser.role !== 'viewer';
      const assign = currentUser.role !== 'viewer' ? button('Assign', 'assign-direct', p.id) : '';
      return `<tr><td><div class="application-version-label"><strong>${esc(p.version)}</strong>${current.has(p.id) ? ' <span class="status-chip good">Current</span>' : ''}</div><small>${esc(purposeName(p))}</small></td><td>${esc(assignment(p))}${p.configurationStatus === 'failed' ? '<small class="error-text">Configuration failed</small>' : ''}</td><td>${devices(p)}</td><td data-sort-value="${Date.parse(p.createdAt) || 0}">${p.createdAt ? date(p.createdAt) : '—'}</td><td><div class="actions">${canRetry ? button('Retry configuration', 'retry-publication-configuration', p.id) : assign}${currentUser.role === 'viewer' ? button('Device report', 'device-report', p.appId) : ''}${consoleRowMenu('version-menu-' + p.id, p.version + ' ' + purposeName(p), button('Edit in Intune', 'deployment-edit', p.appId) + (currentUser.role === 'viewer' ? '' : button('Device report', 'device-report', p.appId)) + (canRetry ? assign : ''), true)}</div></td></tr>`;
    })
    .join('');
  const buildRows = builds
    .map((b) => {
      const upload = typeof packageUploadJob === 'function' ? packageUploadJob(b.id) : null;
      const recovery = upload && jobUploadState(upload, b);
      const status = recovery?.title || 'Not uploaded';
      const next = upload
        ? button(recovery.action || 'Open job', 'upload-recovery', upload.id)
        : button('Upload to Intune', 'publish', b.id);
      return `<tr><td><strong>${esc(b.release?.version || '')}</strong><small>Package only</small></td><td>${esc(status)}</td><td>—</td><td data-sort-value="${Date.parse(b.createdAt) || 0}">${date(b.createdAt)}</td><td><div class="actions">${currentUser.role !== 'viewer' && tenantId !== 'local' ? next : ''}${consoleRowMenu('build-version-menu-' + b.id, b.release?.version || 'package', button('Details', 'build-detail', b.id), true)}</div></td></tr>`;
    })
    .join('');
  if (!rows && !buildRows)
    return (
      inventoryRetry +
      empty('No versions yet', 'Check for updates, then build or deploy the application.')
    );
  return (
    inventoryRetry +
    `<div class="table-wrap"><table class="versions-table"${pubs.length + builds.length < 6 ? ' data-managed-sort' : ''}><caption class="visually-hidden">Application versions</caption><thead><tr><th>Version</th><th>Intune assignments</th><th>Installed</th><th>Added</th><th>Actions</th></tr></thead><tbody>${rows}${buildRows}</tbody></table></div>`
  );
}
function assignmentTargetName(target) {
  const type = String(target?.['@odata.type'] || '');
  if (type.includes('allLicensedUsers')) return 'All Users';
  if (type.includes('allDevices')) return 'All Devices';
  if (!target?.groupId) return 'Unknown target';
  return (
    state.group?.find((g) => g.groupId === target?.groupId)?.displayName ||
    state.group?.find((g) => g.id === target?.groupId)?.displayName ||
    target?.groupId ||
    'Unknown target'
  );
}
function savedAssignmentDelivery(settings = {}) {
  const timing = settings?.installTimeSettings,
    restart = settings?.restartSettings,
    unspecified = 'Not specified (Intune default)',
    choice = (value, labels) =>
      value == null ? unspecified : labels[value] || `Unknown (${value})`,
    minutes = (value) => (Number.isFinite(value) && value >= 0 ? `${value} minutes` : 'Unknown'),
    time = (value) => {
      if (!value) return unspecified;
      if (!Number.isFinite(Date.parse(value))) return 'Unknown';
      // Graph uses the date/time as a device-local wall clock when useLocalTime is true.
      // Do not convert that wall clock to the operator's browser time zone.
      return (timing?.useLocalTime === false ? new Date(value).toISOString() : value)
        .slice(0, 16)
        .replace('T', ' ');
    },
    notifications = choice(settings?.notifications, {
      showAll: 'Show all',
      showReboot: 'Restart only',
      hideAll: 'Hide all',
    }),
    facts = [
      ['Availability', time(timing?.startDateTime)],
      ['Deadline', time(timing?.deadlineDateTime)],
      [
        'Time zone',
        timing?.useLocalTime === true
          ? 'Device local time'
          : timing?.useLocalTime === false
            ? 'UTC'
            : 'Unknown',
      ],
      ['Notifications', notifications],
      [
        'Download priority',
        choice(settings?.deliveryOptimizationPriority, {
          foreground: 'Foreground',
          notConfigured: 'Intune default priority',
        }),
      ],
      ['Restart grace period', restart ? minutes(restart.gracePeriodInMinutes) : unspecified],
      [
        'Restart countdown',
        restart ? minutes(restart.countdownDisplayBeforeRestartInMinutes) : unspecified,
      ],
      [
        'Restart reminder snooze',
        restart ? minutes(restart.restartNotificationSnoozeDurationInMinutes) : unspecified,
      ],
    ];
  return `<dl class="flow-facts">${facts.map(([label, value]) => `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`;
}
function applicationAssignments(r) {
  if (!state.tenant.directoryId)
    return empty('Local packaging', 'Connect a customer to manage Intune assignments.');
  const pubs = currentPublications(r.id);
  if (!pubs.length)
    return empty(
      'Not in Intune yet',
      'Deploy the application to create its Intune app and assignments.',
    );
  return pubs
    .map((p) => {
      const cached = assignmentCache.get(tenantId + ':' + p.appId);
      const body =
        !cached || cached.loading
          ? '<p role="status" class="muted">Reading assignments from Intune…</p>'
          : cached.error
            ? `<p class="error-text">${esc(cached.error)}</p>`
            : cached.rows.length
              ? `<div class="table-wrap"><table class="assignment-version-table"${cached.rows.length < 6 ? ' data-managed-sort' : ''}><caption class="visually-hidden">Assignments for ${esc(p.version)} · ${esc(purposeName(p))}</caption><thead><tr><th>Intent</th><th>Target</th><th>Filter</th></tr></thead><tbody>${cached.rows.map((a, index) => `<tr><td>${esc({ required: 'Required', available: 'Available', uninstall: 'Uninstall' }[a.intent] || a.intent)}</td><td><div class="assignment-target"><button type="button" class="link-button" data-assignment-delivery="${esc(p.appId)}" data-assignment-index="${index}" aria-label="Delivery settings for ${esc(assignmentTargetName(a.target))}">${esc(assignmentTargetName(a.target))}</button>${String(a.target?.['@odata.type']).includes('exclusion') ? ' <span class="status-chip neutral">Excluded</span>' : ''}</div></td><td>${a.target?.deviceAndAppManagementAssignmentFilterId ? esc((a.target.deviceAndAppManagementAssignmentFilterType === 'exclude' ? 'Exclude · ' : 'Include · ') + a.target.deviceAndAppManagementAssignmentFilterId) : 'None'}</td></tr>`).join('')}</tbody></table></div>`
              : '<p class="muted">No assignments. Devices only get this app after you assign it.</p>';
      return `<section class="panel"><div class="panel-heading"><h2>${esc(p.version)} · ${esc(purposeName(p))}</h2><div class="actions">${currentUser.role !== 'viewer' ? button('Add assignment', 'deployment-assign', p.appId) : ''}${button('Edit in Intune', 'deployment-edit', p.appId)}</div></div>${body}</section>`;
    })
    .join('');
}
function loadApplicationAssignments() {
  const { id, tab } = applicationRoute();
  if (tab !== 'assignments' || !state.tenant.directoryId) return;
  for (const p of currentPublications(id)) {
    const key = tenantId + ':' + p.appId,
      cached = assignmentCache.get(key);
    if (cached && (cached.loading || Date.now() - cached.at < 60000)) continue;
    const scope = tenantId;
    assignmentCache.set(key, { loading: true, at: Date.now() });
    api(`/tenants/${scope}/deployments/${encodeURIComponent(p.appId)}`)
      .then((detail) => assignmentCache.set(key, { rows: detail.assignments, at: Date.now() }))
      .catch((error) => assignmentCache.set(key, { error: error.message, at: Date.now() }))
      .finally(() => {
        if (
          scope === tenantId &&
          page.startsWith('application/') &&
          applicationRoute().tab === 'assignments' &&
          !(/** @type {HTMLDialogElement} */ (document.querySelector('dialog[open]')))
        )
          render();
      });
  }
}
function applicationDevices(r) {
  if (!state.tenant.directoryId)
    return empty('Local packaging', 'Connect a customer to see installation status.');
  // The deployments behind the figures of the application, or else what has not reported yet.
  const reports = new Map((state.deviceStatus || []).map((s) => [s.appId, s])),
    pubs = applicationPublications(r.id),
    deployments =
      reportedApplications(state.deviceStatus)
        .find(({ id }) => id === r.id)
        ?.appIds.map((appId) => ({
          appId,
          version: reports.get(appId).requiredVersion || 'Version unavailable',
          purpose: reportPurposeLabel(reports.get(appId)) || 'Intune app',
        })) ||
      currentPublications(
        r.id,
        pubs.filter((p) => !reports.has(p.appId)),
      ).map((p) => ({ appId: p.appId, version: p.version, purpose: purposeName(p) }));
  if (!deployments.length)
    return pubs.length
      ? empty('No longer in Intune', 'This application has no current installation results.')
      : empty('Not in Intune yet', 'Installation status appears after the app is deployed.');
  return (
    `<div class="application-device-intro"><p class="muted">Installed devices of all devices that reported${state.statusAutomation?.enabled === true ? (Number.isFinite(state.statusAutomation.intervalHours) ? ' · Customer auto-collection every ' + esc(consoleCount(state.statusAutomation.intervalHours, 'hour', 'hours')) : ' · Customer auto-collection on') : state.statusAutomation?.enabled === false ? ' · Customer auto-collection off' : ''}.</p><details><summary>About device counts</summary><p>A device counts after it has reported to Intune. A device that has not reported is not in these figures, so they cannot confirm that every device has the app.</p></details></div>` +
    deployments
      .map((p) => {
        const s = reports.get(p.appId),
          figures = s?.figures,
          cachedReport = latestReport(p.appId),
          savedAt = Date.parse(s?.collectedAt),
          cachedAt = Date.parse(cachedReport?.collectedAt),
          // Workspace refreshes can observe a completed collection after the dashboard
          // snapshot. Its run and next-run status can no longer describe that evidence.
          report =
            Number.isFinite(savedAt) && (!Number.isFinite(cachedAt) || savedAt > cachedAt)
              ? null
              : cachedReport,
          saved = {
            collectedAt: s?.collectedAt,
            complete: s?.complete,
            appStatus: s?.appStatus,
            summary: { available: !!figures },
            collectionFreshness: s?.freshness,
          },
          collection = reportCollection(report || saved),
          freshness = reportCollectionFreshness(saved),
          schedule = report?.schedule,
          collecting = report && reportLatestRun(report) === 'running',
          scheduleText =
            schedule?.enabled === true
              ? `Recurring collection for this app is enabled${Number.isFinite(schedule.intervalHours) ? ' · every ' + esc(consoleCount(schedule.intervalHours, 'hour', 'hours')) : ''}. Next collection: ${schedule.nextRunAt ? date(schedule.nextRunAt) : 'Unknown'}.`
              : schedule?.enabled === false
                ? 'Recurring collection for this app is off.'
                : '';
        const collected = workspaceRelativeTime(s?.collectedAt);
        return `<section class="panel"><div class="panel-heading"><h2>${esc(p.version)} · ${esc(p.purpose)}</h2><div class="actions">${button('Open device report', 'device-report', p.appId)}${currentUser.role !== 'viewer' && tenantId !== 'local' ? consoleRowMenu('device-menu-' + p.appId, p.version + ' ' + p.purpose, `<button data-action="device-report-collect" data-id="${esc(p.appId)}" ${collecting ? 'disabled' : ''}>Collect from Intune</button>`) : ''}</div></div><p>Collection: ${reportChip(collection.label, collection.tone)}</p>${collecting ? '<p role="status">Collecting from Intune. Counts below are from the saved report.</p>' : ''}${figures ? `<p><strong>${esc(figuresHeadline(figures))}</strong></p>${figuresBar(figures, p.version)}${figuresLegend(figures)}` : `<p class="muted">${s?.collectedAt ? '' : 'No installation report yet. '}Device counts unavailable.</p>`}${s ? `<p class="muted">${collected ? 'Collected ' + esc(collected) : 'Collection time unknown'} · ${freshness === 'fresh' ? 'Fresh' : freshness === 'stale' ? 'Stale' : 'Freshness unknown'}</p>` : ''}${scheduleText ? `<p class="muted">${scheduleText}</p>` : ''}</section>`;
      })
      .join('')
  );
}
function applicationSettings(r, policy) {
  if (currentUser.role === 'viewer')
    return '<p class="muted">An operator can change application settings.</p>';
  const setting = (label, description, action, danger = false, status = '') =>
    `<div class="application-setting-row${danger ? ' application-setting-danger' : ''}"><div><div class="application-setting-title"><h3>${label}</h3>${status}</div><p class="muted">${description}</p></div>${action}</div>`;
  const group = (label, rows) =>
    `<section class="panel application-setting-group"><h2>${label}</h2>${rows.join('')}</section>`;
  return (
    group('Profile', [
      setting(
        'Profile name',
        esc(r.profileName || 'Default'),
        button('Rename profile', 'rename-profile', r.id),
      ),
      setting(
        'Profile copy',
        'Create another configuration of this application',
        button('Clone profile', 'clone-profile', r.id),
      ),
      ...(currentUser.role === 'admin'
        ? [
            setting(
              'Shared library',
              'Make this profile available to other customer workspaces',
              button('Move to shared library', 'package-to-shared', r.id),
            ),
          ]
        : []),
    ]) +
    group('Updates and old versions', [
      setting(
        'Update policy',
        `${esc(policy.label)}. ${esc(applicationPolicySummary(policy))}`,
        button('Change policy', 'update-policy', r.id),
        false,
        policyStatusMarkup(policy),
      ),
      setting(
        'Update rings',
        'Review rollout stages and approval settings',
        button('Edit update rings', 'profile-rings', r.id),
      ),
      setting(
        'Group targets',
        'Check whether deployment groups overlap',
        button('Check group overlap', 'profile-targeting', r.id),
      ),
      setting(
        'Intune retention',
        'Control which Intune versions are kept',
        button('Set Intune retention', 'intune-retention', r.id),
      ),
      setting(
        'Local package retention',
        esc(retentionLine(effectiveRetention(r.id))),
        button('Review retention policy', 'open-retention', r.id),
      ),
    ]) +
    group('Removal', [
      setting(
        'Remove application',
        'Review this profile and its dependencies before removal.',
        button('Remove from platform', 'application-remove', r.id, 'danger'),
        true,
      ),
    ])
  );
}
function applicationHistory(r) {
  const jobs = state.job
    .filter((j) => j.payload?.recipeId === r.id)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 40);
  const notice = jobHistoryNotice();
  if (!jobs.length) {
    const hasHistory = state.hasJobHistoryByRecipe;
    return (
      notice +
      (hasHistory && !Object.hasOwn(hasHistory, r.id)
        ? empty(
            'No history yet',
            'Checks, builds, uploads and assignments for this application appear here.',
          )
        : emptyJobHistory())
    );
  }
  const rows = jobs.map((job) => ({ job, duration: jobDuration(job), outcome: jobOutcome(job) }));
  const showDuration = rows.some(({ duration }) => duration && duration !== 'Not recorded');
  const groups = [];
  for (const row of rows) {
    const last = groups.at(-1);
    const previous = last?.at(-1);
    if (
      row.job.kind === 'discover' &&
      row.job.status === 'succeeded' &&
      !row.job.error &&
      previous?.job.kind === row.job.kind &&
      previous.job.status === row.job.status &&
      !previous.job.error &&
      previous.outcome === row.outcome
    )
      last.push(row);
    else groups.push([row]);
  }
  const jobRow = ({ job: j, duration, outcome }) =>
    `<tr class="application-history-row"><td><strong>${esc(jobKindLabel(j))}</strong></td><td>${badge(j.status, jobStatusLabel(j))}</td><td data-sort-value="${Date.parse(j.startedAt || j.createdAt) || 0}">${date(j.startedAt || j.createdAt)}${duration && duration !== 'Not recorded' ? `<small>${esc(duration)}</small>` : ''}</td><td class="job-outcome">${esc(outcome)}${jobFailureCauseMarkup(j)}${j.error && !j.cancelledBy && !jobWaitingForDelivery(j) ? `<small class="error-text">${esc(jobErrorMessage(j))}</small>` : ''}</td><td><button type="button" class="quiet-action job-details" data-job-detail="${esc(j.id)}" aria-label="Details for ${esc(jobKindLabel(j))}: ${esc(jobApplication(j))}">Details</button></td></tr>`;
  const groupedRows = groups.map((group) => {
    const first = group[0].job;
    if (group.length === 1) return `<tbody>${jobRow(group[0])}</tbody>`;
    const last = group.at(-1).job,
      groupId = 'application-history-runs-' + first.id;
    return `<tbody><tr class="application-history-group"><td><strong>${esc(jobKindLabel(first))}</strong><small>${consoleCount(group.length, 'run')}</small></td><td>${badge(first.status, jobStatusLabel(first))}</td><td data-sort-value="${Date.parse(first.startedAt || first.createdAt) || 0}">${date(last.startedAt || last.createdAt)}<small>to ${date(first.startedAt || first.createdAt)}</small></td><td class="job-outcome">${esc(group[0].outcome)}</td><td><button type="button" class="quiet-action job-details" aria-expanded="false" aria-controls="${esc(groupId)}" aria-label="Show ${group.length} runs" data-history-group="${group.length}">Runs</button></td></tr></tbody><tbody id="${esc(groupId)}" hidden>${group.map(jobRow).join('')}</tbody>`;
  });
  const grouped = groups.some((group) => group.length > 1);
  return (
    notice +
    `<div class="job-history"><div class="table-wrap"><table class="job-history-table"${grouped || jobs.length < 6 ? ' data-managed-sort' : ''}><caption class="visually-hidden">Application history</caption><thead><tr>${['Task', 'Status', showDuration ? 'Started / duration' : 'Started', 'Outcome'].map((label, index) => (grouped && jobs.length >= 6 ? `<th scope="col" aria-sort="none"><button class="table-sort" type="button" data-history-sort="${index}" title="Sort by ${label}">${label}</button></th>` : `<th scope="col">${label}</th>`)).join('')}<th scope="col" class="row-action-heading">Actions</th></tr></thead>${grouped ? groupedRows.join('') : `<tbody>${rows.map(jobRow).join('')}</tbody>`}</table></div></div>`
  );
}
function bindGroupedApplicationHistory(recipeId) {
  const buttons = /** @type {HTMLButtonElement[]} */ ([
    ...document.querySelectorAll('[data-history-sort]'),
  ]);
  if (!buttons.length) return;
  const table = buttons[0].closest('table'),
    key = [tenantId, state.tenant?.directoryId, 'application-history', recipeId].join(':'),
    collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const sort = () => {
    const current = uxTableSorts.get(key);
    if (!current) return;
    const bodies = [...table.tBodies].filter((body) => !body.id);
    bodies.sort((a, b) => {
      const x = uxSortValue(a.rows[0].cells[current.index]),
        y = uxSortValue(b.rows[0].cells[current.index]);
      return (
        (typeof x === 'number' && typeof y === 'number'
          ? x - y
          : collator.compare(String(x), String(y))) * (current.desc ? -1 : 1)
      );
    });
    for (const body of bodies) {
      table.append(body);
      const group = body.querySelector('[data-history-group]');
      if (group) table.append(document.getElementById(group.getAttribute('aria-controls')));
    }
    for (const button of buttons) {
      button
        .closest('th')
        .setAttribute(
          'aria-sort',
          Number(button.dataset.historySort) === current.index
            ? current.desc
              ? 'descending'
              : 'ascending'
            : 'none',
        );
    }
  };
  for (const button of buttons) {
    button.addEventListener('click', () => {
      const index = Number(button.dataset.historySort),
        previous = uxTableSorts.get(key);
      uxTableSorts.set(key, { index, desc: previous?.index === index && !previous.desc });
      sort();
    });
  }
  sort();
}
function bindApplicationOverview(id, root = document) {
  for (const link of /** @type {NodeListOf<HTMLAnchorElement>} */ (
    root.querySelectorAll('[data-line-status-action]')
  )) {
    const action = applicationLineStatuses(id)?.[Number(link.dataset.lineStatusAction)]?.action;
    if (
      !action ||
      !['job', 'flow', 'source-issue', 'update-policy', 'device-report', 'stopped-update'].includes(
        action.type,
      )
    )
      continue;
    link.onclick = (event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      perform(() => runAttentionAction({ action }));
    };
  }
  bindAttentionActions(
    (attentionData.scope === tenantId ? attentionData.items : []).filter((i) => i.recipeId === id),
    root,
  );
}
function bindApplicationPage() {
  if (!page.startsWith('application/')) return;
  const { id, tab } = applicationRoute();
  const inventory = versionsInventory();
  bindApplicationOverview(id);
  if (
    tab === 'versions' &&
    state.tenant.directoryId &&
    currentPublications(id).some(
      (publication) =>
        inventory?.directoryId !== state.tenant.directoryId ||
        Date.parse(publication.createdAt) > Date.parse(inventory.checkedAt),
    )
  )
    refreshApplicationInventory()?.catch(() => {});
  const checkInventory = /** @type {HTMLButtonElement} */ ($('#application-inventory-check'));
  if (checkInventory)
    checkInventory.onclick = async () => {
      checkInventory.disabled = true;
      try {
        await refreshApplicationInventory(true);
      } catch {
        // The Versions tab renders the saved error and retry action.
      } finally {
        checkInventory.disabled = false;
      }
    };
  if (tab === 'overview') {
    if (/[?&]companion=review(&|$)/.test(location.hash)) openRequestedCompanionReview(id);
    else loadApplicationCompanion(id);
  }
  if (typeof loadRisk === 'function' && (!riskData || riskScope !== tenantId)) loadRisk();
  loadApplicationAssignments();
  if (tab === 'history') bindGroupedApplicationHistory(id);
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('.application-tab [data-job-detail]')
  ).forEach((b) => (b.onclick = () => showJobDetails(b.dataset.jobDetail)));
  document.querySelectorAll('[data-history-group]').forEach((node) => {
    const trigger = /** @type {HTMLElement} */ (node);
    trigger.addEventListener('click', () => {
      const runs = document.getElementById(trigger.getAttribute('aria-controls'));
      runs.hidden = !runs.hidden;
      trigger.setAttribute('aria-expanded', String(!runs.hidden));
      trigger.textContent = runs.hidden ? 'Runs' : 'Hide';
      trigger.setAttribute(
        'aria-label',
        `${runs.hidden ? 'Show' : 'Hide'} ${trigger.dataset.historyGroup} runs`,
      );
    });
  });
  document.querySelectorAll('.application-history-row').forEach((row) => {
    row.addEventListener('click', (event) => {
      if (/** @type {HTMLElement} */ (event.target).closest('button') || getSelection()?.toString())
        return;
      /** @type {HTMLButtonElement} */ (row.querySelector('[data-job-detail]')).click();
    });
  });
  document.querySelectorAll('[data-assignment-delivery]').forEach((node) => {
    const trigger = /** @type {HTMLButtonElement} */ (node);
    trigger.onclick = () => {
      const row = assignmentCache.get(tenantId + ':' + trigger.dataset.assignmentDelivery)?.rows?.[
        Number(trigger.dataset.assignmentIndex)
      ];
      if (!row) return;
      modal(
        `<section class="assignment-delivery-detail"><h2>Delivery settings</h2><p>${esc(assignmentTargetName(row.target))}</p>${savedAssignmentDelivery(row.settings)}<div class="dialog-footer"><button type="button" id="assignment-delivery-close">Close</button></div></section>`,
      );
      $('#assignment-delivery-close').onclick = closeModal;
    };
  });
  bindAppRowMenus();
}

// Update policy: one choice per application, with the recommended default first.
const policyChoices = [
  [
    'current',
    'Keep up to date',
    'New versions are uploaded and get the current version’s assignments.',
    'Upload and carry assignments forward.',
  ],
  [
    'rings',
    'Keep up to date with update rings',
    'New versions go to a pilot group first, then wider rings after a delay or approval.',
    'Pilot first, then wider rollout.',
  ],
  [
    'upload',
    'Upload new versions only',
    'New versions are uploaded to Intune without assignments.',
    'Upload to Intune without assignments.',
  ],
  [
    'build',
    'Build new versions only',
    'New versions are packaged here, but not uploaded.',
    'Package here without uploading.',
  ],
  [
    'check',
    'Check for new versions only',
    'You are told about new versions and deploy them yourself.',
    'Find updates; deploy them yourself.',
  ],
  ['off', 'Don’t update automatically', 'No automatic checks.', 'No automatic checks.'],
];
function inheritancePreviewMarkup(preview) {
  // A newer app without assignments is passed over for the one that carries the deployment; say which, and what happens to it.
  const passed = preview.newerUnassigned?.length
    ? `<p class="muted">${esc(preview.newerUnassigned.map((p) => (p.version === preview.version ? 'A newer app of version ' : '') + p.version).join(', '))} ${preview.newerUnassigned.length === 1 ? 'has' : 'have'} no assignments, so assignments are copied from ${esc(preview.version)}. The current version receives them at the next check.</p>`
    : '';
  if (!preview.assignments.length)
    return '<p class="muted">This version has no assignments, so new versions will be uploaded without assignments until you add some.</p>';
  if (passed) return passed + inheritancePreviewMarkup({ ...preview, newerUnassigned: [] });
  return `<p>${consoleCount(preview.assignments.length, 'assignment')} will be copied:</p><ul class="assignment-preview">${preview.assignments
    .slice(0, 12)
    .map(
      (a) =>
        `<li><strong>${esc({ required: 'Required', available: 'Available', uninstall: 'Uninstall' }[a.intent] || a.intent)}</strong> · ${esc(assignmentTargetName(a.target))}${String(a.target?.['@odata.type']).includes('exclusion') ? ' (excluded)' : ''}</li>`,
    )
    .join(
      '',
    )}${preview.assignments.length > 12 ? `<li>and ${consoleNumber(preview.assignments.length - 12)} more</li>` : ''}</ul>${inheritanceTimingMarkup(preview.timing || [])}`;
}
// Dated assignments, and what a new version gets with and without keeping the same timing; update() shows the chosen one.
function timingSpan(days) {
  const hours = Math.max(1, Math.round(days * 24)),
    d = Math.floor(hours / 24),
    h = hours % 24,
    unit = (n, word) => consoleCount(n, word);
  return [d ? unit(d, 'day') : '', h ? unit(h, 'hour') : ''].filter(Boolean).join(' ');
}
function timingDate(value, local) {
  return value
    ? local
      ? new Date(value).toLocaleString(undefined, {
          timeZone: 'UTC',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        }) + ' device time'
      : date(value)
    : 'as soon as possible';
}
function inheritanceTimingMarkup(rows) {
  if (!rows.length) return '';
  const kept = (t) => {
    const available =
      !t.startDateTime || t.delayIgnored || !t.delayDays
        ? 'available as soon as it is assigned'
        : `available ${timingSpan(t.delayDays)} after it is assigned`;
    const deadline = !t.deadlineDateTime
      ? ''
      : t.kept
        ? `, deadline stays ${timingDate(t.deadlineDateTime, t.useLocalTime)} because it cannot be measured from when this version got its assignments`
        : `, deadline ${timingSpan(t.windowDays)} ${t.startDateTime ? 'after that' : 'after it is assigned'}`;
    return `Same timing: ${available}${deadline}. A version assigned now: ${timingDate(t.next.startDateTime, t.useLocalTime)}${t.next.deadlineDateTime ? ` to ${timingDate(t.next.deadlineDateTime, t.useLocalTime)}` : ''}.${t.delayIgnored ? ' The current availability date is more than 90 days from when this version got its assignments, so it is not repeated.' : ''}`;
  };
  return `<p><strong>${consoleCount(rows.length, 'assignment')} ${rows.length === 1 ? 'has' : 'have'} fixed dates</strong></p><ul class="assignment-preview">${rows
    .slice(0, 8)
    .map(
      (t) =>
        `<li><strong>${esc({ required: 'Required', available: 'Available' }[t.intent] || t.intent)}</strong> · ${esc(assignmentTargetName(t.target))}: available ${esc(timingDate(t.startDateTime, t.useLocalTime))}${t.deadlineDateTime ? `, deadline ${esc(timingDate(t.deadlineDateTime, t.useLocalTime))}` : ''}${t.deadlinePassed ? ' <span class="status-chip warning">deadline passed</span>' : ''}<br><small data-timing="shift">${esc(kept(t))}</small><small data-timing="copy">Copied as is: new versions get these dates${t.deadlinePassed ? ', so they install at the next check-in' : ''}.</small></li>`,
    )
    .join('')}${rows.length > 8 ? `<li>and ${consoleNumber(rows.length - 8)} more</li>` : ''}</ul>`;
}
// What each new version becomes in Intune belongs to the deployment it replaces, so the choice is
// offered wherever versions are uploaded, with the application's current deployments named.
function uploadChoices(view) {
  const lines = view.lines || [],
    follow = lines.length
      ? `Follow the newest deployment · ${lines[0].label.toLowerCase()}`
      : 'Follow the newest deployment · installation app';
  return [
    ['follow', follow],
    ['install', 'Installation app · new devices receive it too'],
    ['update', 'Update-only app · updates existing installations'],
  ];
}
function deploymentLinesMarkup(view) {
  const lines = view.lines || [];
  if (!lines.length) return 'This application has no versions in Intune yet.';
  return (
    'In Intune: ' +
    lines
      .map((l) => `${esc(l.label.toLowerCase())} at ${esc(l.version || 'unknown version')}`)
      .join(' and ') +
    '.'
  );
}
// The same numbers everywhere: an application's own retention, or the customer default it follows.
function effectiveRetention(recipeId) {
  const data = state.retention || {},
    own = data.applications?.[recipeId];
  return own
    ? { ...own, source: 'application' }
    : { ...(data.defaults || { enabled: false }), source: 'default' };
}
function retentionLine(retention) {
  if (!retention?.enabled)
    return 'No retention is set, so every version is kept until you clean it up.';
  const where =
    retention.source === 'default' ? 'The customer default keeps' : 'This application keeps';
  return `${where} the newest ${consoleCount(retention.keepVersions, 'version')}${retention.minAgeDays ? ` after ${consoleCount(retention.minAgeDays, 'day')}` : ''}${retention.intuneApps ? ', including older unassigned Intune apps once a cleanup is reviewed' : '; older Intune apps are kept until retention includes them'}.`;
}
/** @param {import('../types/assignment-sweep.js').OlderAssignedVersion[]} older */
function olderAssignmentsMarkup(older = [], retirePrevious = false, paused = false) {
  if (!older.length) return '';
  const pending = older.filter((row) => row.state === 'pending' || row.state === 'queued'),
    count = older.length,
    sentence = `${consoleCount(count, 'older version')} still ${count === 1 ? 'has' : 'have'} assignments.`;
  // The sentence sits directly under the "remove assignments" option, so it points at it instead of quoting its label.
  const message = !retirePrevious
    ? sentence + ' Turn on the option above to remove them.'
    : paused && pending.length
      ? sentence + ' Removal continues when updates are resumed.'
      : pending.length === older.length
        ? sentence + ' They are being removed.'
        : pending.length
          ? sentence +
            ` Assignments are being removed from ${consoleNumber(pending.length)} of them.`
          : sentence;
  const detail = (row) => {
    if (!retirePrevious) return 'Assignments kept';
    if (['pending', 'queued'].includes(row.state))
      return paused ? 'Waiting for updates to resume' : 'Waiting for assignment removal';
    if (row.state === 'differs')
      return 'Kept: the current version does not cover all groups, filters and assignment intents';
    if (row.state === 'referenced')
      return 'Kept: ' + (row.reason || 'still used by Intune configuration');
    return row.state === 'busy'
      ? 'Waiting: ' + (row.reason || 'another task is in progress')
      : 'Check will retry: ' + (row.reason || 'Intune could not be read');
  };
  return `<p class="muted">${esc(message)}</p><ul class="muted">${older.map((row) => `<li>${esc(row.version)} · ${esc(consoleLabel(row.kind))} — ${esc(detail(row))}</li>`).join('')}</ul>`;
}
/** Entries say what tells them apart: the architecture if it differs, then the time of the upload,
 * then their place in the list. */
function policySourceLabels(sources, currentId) {
  const architectures = sources.map((s) => publicationArchitecture(s.publicationId));
  const differ = new Set(architectures).size > 1;
  const labels = sources.map((s, index) =>
    [s.version, purposeName(s), differ && architectures[index]].filter(Boolean).join(' · '),
  );
  const uploaded = (s) =>
    'uploaded ' +
    new Date(s.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
  const same = (list, index) => list.filter((label) => label === list[index]).length > 1,
    dated = sources.map((s, index) =>
      s.createdAt && same(labels, index) ? `${labels[index]} · ${uploaded(s)}` : labels[index],
    );
  return new Map(
    sources.map((s, index) => [
      s.publicationId,
      [
        dated[index],
        same(dated, index) &&
          'copy ' + dated.slice(0, index + 1).filter((label) => label === dated[index]).length,
        s.publicationId === currentId && 'current source',
      ]
        .filter(Boolean)
        .join(' · '),
    ]),
  );
}
async function updatePolicyForm(recipeId, draft = undefined) {
  const name = state.recipe.find((recipe) => recipe.id === recipeId)?.name;
  const heading = name ? esc(name) + ': update policy' : 'Update policy';
  const scope = tenantId,
    directory = state.tenant?.directoryId,
    sameScope = () => scope === tenantId && directory === state.tenant?.directoryId,
    request = (path, method = 'GET', body) => api(`/tenants/${scope}${path}`, method, body);
  modal(
    `<section id="policy-loading"><h2>${heading}</h2><p role="status">Loading the current policy…</p></section>`,
  );
  const loading = $('#policy-loading');
  let view;
  try {
    view =
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/update-policy`>>} */ (
        request(`/recipes/${encodeURIComponent(recipeId)}/update-policy`)
      );
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (loading.isConnected && sameScope() && $('#modal').open) {
      loading.innerHTML = `<h2>${name ? esc(name) + ': update policy unavailable' : 'Update policy unavailable'}</h2><p role="alert">${esc(error.message)}</p><button id="policy-load-retry" type="button">Try again</button>`;
      $('#policy-load-retry').onclick = () => updatePolicyForm(recipeId, draft);
    }
    return;
  }
  if (!sameScope() || !loading.isConnected || !$('#modal').open) return;
  const r = state.recipe.find((x) => x.id === recipeId),
    policy = view.policy,
    sources = view.sources.filter((s) => s.configurationComplete),
    sourceLabels = policySourceLabels(sources, policy.sourcePublicationId),
    workflow = view.deploymentBlocker;
  const current = policy.mode === 'custom' ? 'custom' : policy.mode,
    defaultSource = policy.sourcePublicationId || view.recommendedSourceId;
  const disabled = (mode) =>
    !view.connected && ['current', 'rings', 'upload'].includes(mode)
      ? 'Connect this customer to Intune first.'
      : mode === 'current' && !sources.length
        ? 'Deploy a version first. Its assignments are copied to new versions.'
        : mode === 'rings' && (!view.rings.configured || !view.rings.requiredOnly)
          ? 'Set up Required update rings first.'
          : '';
  modal(`<section class="update-policy-dialog"><header class="policy-dialog-heading"><h2 id="policy-title">${heading}</h2>${workflow ? `<div class="notice" id="policy-workflow-blocker"><p>${esc(workflow.message)}</p><button type="button" class="link-button" id="policy-workflow-progress">Open Deployment progress</button></div>` : ''}</header><form id="update-policy-form"><div class="policy-dialog-body"><div id="policy-options-body"${workflow ? ' hidden' : ''}><fieldset class="policy-options"><legend>Handle new versions</legend><p id="policy-check-schedule" class="muted" hidden></p>${policy.mode === 'custom' ? `<label class="policy-option"><input type="radio" name="mode" value="custom" checked disabled><span><strong>${esc(policy.label)} (current)</strong><small>${esc(policy.summary)}</small></span></label>` : ''}${policyChoices
    .map(([mode, label, text, hint]) => {
      const reason = disabled(mode);
      return `<label class="policy-option"><input type="radio" name="mode" value="${mode}" aria-labelledby="policy-mode-${mode}" aria-describedby="policy-mode-${mode}-help${mode === 'current' ? ' policy-recommended' : ''}" ${current === mode ? 'checked' : ''} ${reason ? 'disabled' : ''}><span><strong id="policy-mode-${mode}">${label}</strong> ${mode === 'current' ? '<small id="policy-recommended" class="policy-recommended">Recommended</small>' : ''}<small id="policy-mode-${mode}-help">${reason || hint || text}</small></span></label>${mode === 'rings' && reason && view.connected ? '<button type="button" id="policy-setup-rings" class="link-button">Set up Required update rings</button>' : ''}`;
    })
    .join(
      '',
    )}</fieldset><div class="policy-configuration" id="policy-configuration"><h3 id="policy-selection-title"></h3><p id="policy-selection-description" class="muted" hidden>Deployment settings apply to Keep up to date.</p>
    <section id="policy-current-options" class="policy-suboptions" hidden><label class="check-row"><input type="checkbox" name="allDeployments" ${policy.mode === 'current' && policy.deploymentScope === 'selected' ? '' : 'checked'}><span><strong>Update all deployments</strong><small>Keep both Installation and Update only deployments current.</small></span></label><p class="muted">Each deployment keeps its own groups, filters, intents and settings.</p><div id="policy-selected-source" hidden><label>Copy assignments from<select name="source">${sources.map((s) => `<option value="${esc(s.publicationId)}" ${s.publicationId === defaultSource ? 'selected' : ''}>${esc(sourceLabels.get(s.publicationId))}</option>`).join('')}</select><small>The new version becomes the source after each release. Changes in Intune carry forward.</small></label><label>New versions<select name="behavior"><option value="preserve" ${policy.behavior !== 'updateOnly' ? 'selected' : ''}>Keep Required, Available and Uninstall as they are</option><option value="updateOnly" ${policy.behavior === 'updateOnly' ? 'selected' : ''}>Only update devices that have the app · Available becomes Required</option></select></label></div>${policy.lineLeftBehind ? `<p class="error-text">The saved policy does not update the ${esc(policy.lineLeftBehind.label.toLowerCase())}, which stays at ${esc(policy.lineLeftBehind.version || 'its current version')}. Update all deployments to include it.</p>` : ''}<details class="policy-disclosure"><summary>Assignment settings</summary><div class="policy-assignment-settings"><label class="check-row"><input type="checkbox" name="retirePrevious" ${policy.mode === 'current' ? (policy.retirePrevious ? 'checked' : '') : 'checked'}><span><strong>Remove previous assignments</strong><small>After the new version receives them.</small></span></label>${olderAssignmentsMarkup(view.olderAssigned, policy.retirePrevious, policy.paused)}<label class="check-row"><input type="checkbox" name="supersedePrevious" ${policy.supersedePrevious ? 'checked' : ''}><span><strong>Supersede the previous version</strong><small>Create an Intune supersedence relationship to update it in place.</small></span></label><label class="check-row"><input type="checkbox" name="keepTiming" ${policy.keepTiming ? 'checked' : ''}><span><strong>Keep the same rollout timing</strong><small>Count availability and deadlines from the new assignment, instead of copying fixed dates.</small></span></label></div></details><details class="policy-disclosure"><summary>Assignments to copy <span id="policy-preview-count" class="muted"></span></summary><div id="policy-preview" class="policy-preview" aria-live="polite"></div></details><p id="policy-preview-status" class="muted" role="status" hidden></p><button type="button" id="policy-preview-retry" hidden>Retry assignment preview</button></section>
    <section id="policy-rings-options" class="policy-suboptions" hidden><p>${view.rings.configured ? `${consoleCount(view.rings.count, 'ring')} ${view.rings.profileRings ? 'for this application' : 'from the customer template'}.` : 'No update rings are set up.'}</p><button type="button" id="policy-edit-rings">Edit update rings</button></section>
    <section id="policy-upload-options" class="policy-suboptions" hidden><label>Upload each new version as<select name="uploadAs">${uploadChoices(
      view,
    )
      .map(
        ([value, label]) =>
          `<option value="${value}" ${(policy.uploadChoice || 'follow') === value ? 'selected' : ''}>${label}</option>`,
      )
      .join('')}</select><small>${deploymentLinesMarkup(view)}</small></label></section>
    </div></div>
    <details class="policy-disclosure policy-retention"><summary>Intune retention</summary><p class="muted">Control how many old versions Intune keeps and their minimum age. Local package cleanup is configured separately.</p><button type="button" id="policy-intune-retention">Configure Intune retention</button></details><p id="policy-error" class="error-text" role="alert" hidden></p><button type="button" class="link-button" id="policy-recover" hidden></button></div><footer class="dialog-footer policy-dialog-footer"><button type="button" id="policy-cancel">Cancel</button><button type="submit" class="primary" id="policy-save"${workflow ? ' disabled aria-describedby="policy-workflow-blocker"' : ''}>Save policy</button></footer></form></section>`);
  const form = $('#update-policy-form'),
    save = $('#policy-save'),
    error = $('#policy-error'),
    retryPreview = $('#policy-preview-retry');
  $('#modal').setAttribute('aria-labelledby', 'policy-title');

  const choices = () => ({
    mode: form.elements.mode.value,
    uploadAs: form.elements.uploadAs.value,
    allDeployments: form.elements.allDeployments.checked,
    source: form.elements.source.value,
    behavior: form.elements.behavior.value,
    retirePrevious: form.elements.retirePrevious.checked,
    supersedePrevious: form.elements.supersedePrevious.checked,
    keepTiming: form.elements.keepTiming.checked,
  });
  const initial = choices();
  const sameChoices = (a, b) => Object.keys(a).every((key) => a[key] === b[key]);
  if (draft && !workflow) {
    const sourceStillAvailable =
      draft.choices.mode !== 'current' ||
      draft.choices.allDeployments ||
      sources.some((s) => s.publicationId === draft.choices.source);
    if (
      sameChoices(initial, draft.initial) &&
      sourceStillAvailable &&
      !disabled(draft.choices.mode)
    ) {
      for (const [key, value] of Object.entries(draft.choices)) {
        const control = form.elements[key];
        if (typeof value === 'boolean') control.checked = value;
        else control.value = value;
      }
      if (draft.savedRings && !disabled('rings')) form.elements.mode.value = 'rings';
      if (!sameChoices(initial, choices())) markModalEdited();
    } else {
      error.textContent =
        'The update policy or available sources changed. Review the current choices before saving.';
      error.hidden = false;
    }
  }
  let preview = null,
    previewKey = '',
    request_ = 0,
    saving = false,
    blocked = !!workflow;
  if (workflow)
    $('#policy-workflow-progress').onclick = () =>
      perform(() => showDeploymentProgress(workflow.flowId));
  const unchangedInheritance = () =>
    !form.elements.allDeployments.checked &&
    policy.mode === 'current' &&
    !policy.sourcePublicationIds &&
    form.elements.source.value === policy.sourcePublicationId &&
    form.elements.behavior.value === (policy.behavior || 'preserve');
  const loadPreview = async () => {
    const all = form.elements.allDeployments.checked,
      source = all ? 'all' : form.elements.source?.value;
    if (!source || source === previewKey) return;
    const key = source;
    const id = ++request_;
    preview = null;
    previewKey = key;
    if (retryPreview) retryPreview.hidden = true;
    $('#policy-preview-count').textContent = '';
    $('#policy-preview-status').hidden = false;
    $('#policy-preview-status').textContent = 'Reading assignments from Intune…';
    $('#policy-preview').innerHTML =
      '<p role="status" class="muted">Reading assignments from Intune…</p>';
    update(false);
    try {
      const data =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/inheritance-preview${string}`>>} */ (
          request(
            `/recipes/${encodeURIComponent(recipeId)}/inheritance-preview${all ? '' : '/' + encodeURIComponent(source)}`,
          )
        );
      if (id !== request_ || !form.isConnected) return;
      preview = data;
      const assignments = all ? data.sources.flatMap((s) => s.assignments) : data.assignments;
      $('#policy-preview-count').textContent = `· ${consoleNumber(assignments.length)}`;
      $('#policy-preview-status').hidden = true;
      $('#policy-preview').innerHTML = all
        ? data.sources
            .map(
              (s) =>
                `<section class="policy-preview-source"><h4>${esc(sourceLabels.get(s.publicationId) || s.version + ' · ' + purposeName(s))}</h4>${inheritancePreviewMarkup(s)}</section>`,
            )
            .join('')
        : inheritancePreviewMarkup(data);
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (id === request_ && form.isConnected) {
        previewKey = '';
        if (retryPreview) retryPreview.hidden = false;
        $('#policy-preview-status').textContent = e.message;
        $('#policy-preview').innerHTML = `<p class="error-text">${esc(e.message)}</p>`;
      }
    } finally {
      if (id === request_ && form.isConnected) update(false);
    }
  };
  function update(load = true) {
    const mode = form.elements.mode.value;
    const heading = {
      current: 'Deployment settings',
      rings: 'Rollout settings',
      upload: 'Upload settings',
    }[mode];
    $('#policy-selection-title').textContent = heading || 'Deployment settings';
    $('#policy-selection-description').hidden = !!heading;
    $('#policy-check-schedule').hidden = mode === 'off' || !mode;
    $('#policy-check-schedule').textContent =
      `Checks every ${consoleCount(view.intervalHours, 'hour', 'hours')}`;
    $('#policy-current-options').hidden = mode !== 'current';
    $('#policy-rings-options').hidden = mode !== 'rings';
    $('#policy-upload-options').hidden = !['rings', 'upload'].includes(mode);
    $('#policy-selected-source').hidden = form.elements.allDeployments.checked;
    if (mode === 'current' && load && !blocked) loadPreview();
    if (mode === 'current') {
      const timing = form.elements.keepTiming.checked ? 'shift' : 'copy';
      /** @type {NodeListOf<HTMLElement>} */ (
        $('#policy-preview').querySelectorAll('[data-timing]')
      ).forEach((el) => (el.hidden = el.dataset.timing !== timing));
    }
    save.disabled =
      saving ||
      blocked ||
      mode === 'custom' ||
      !mode ||
      (mode === 'current' && !preview && !unchangedInheritance());
  }
  form.addEventListener('change', (e) => {
    if (['source', 'allDeployments'].includes(/** @type {HTMLInputElement} */ (e.target).name))
      previewKey = '';
    update();
  });
  update();
  if (retryPreview) retryPreview.onclick = loadPreview;
  const resumePolicy = () => {
    const savedChoices = choices();
    return (savedRings = false) => {
      if (sameScope())
        return updatePolicyForm(recipeId, { initial, choices: savedChoices, savedRings });
    };
  };
  const editRings = () => perform(() => ringForm(null, recipeId, resumePolicy()));
  $('#policy-setup-rings')?.addEventListener('click', editRings);
  $('#policy-cancel').onclick = closeModal;
  const retention = /** @type {HTMLDetailsElement} */ (form.querySelector('.policy-retention'));
  retention.addEventListener('toggle', () => {
    if (retention.open) retention.scrollIntoView({ block: 'nearest' });
  });
  $('#policy-intune-retention').onclick = () => {
    const resume = resumePolicy();
    return perform(() => intuneRetentionForm(recipeId, undefined, () => resume(), form));
  };
  $('#policy-edit-rings').onclick = editRings;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (saving || blocked || !sameScope() || !form.isConnected) return;
    error.hidden = true;
    const mode = form.elements.mode.value;
    if (mode === 'custom') return;
    const body = { mode, expectedUpdatedAt: view.updatedAt };
    if (['rings', 'upload'].includes(mode)) body.uploadAs = form.elements.uploadAs.value;
    if (mode === 'current') {
      body.retirePrevious = form.elements.retirePrevious.checked;
      body.supersedePrevious = form.elements.supersedePrevious.checked;
      body.keepTiming = form.elements.keepTiming.checked;
      if (form.elements.allDeployments.checked) {
        body.deploymentScope = 'all';
        body.sourcesRevision = preview?.revision;
      } else {
        Object.assign(body, {
          deploymentScope: 'selected',
          behavior: form.elements.behavior.value,
          sourcePublicationId: form.elements.source.value,
        });
        if (preview && preview.publicationId === form.elements.source.value)
          body.inheritanceRevision = preview.revision;
      }
    }
    saving = true;
    form.inert = true;
    save.disabled = true;
    save.textContent = 'Saving…';
    try {
      const result =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/recipes/${string}/update-policy`>>} */ (
          request(`/recipes/${encodeURIComponent(recipeId)}/update-policy`, 'PUT', body)
        );
      if (!sameScope()) return;
      if (form.isConnected) closeModal();
      toast(
        result?.checkDeferred
          ? 'Update policy saved. The current version will be checked when the WinGet list loads.'
          : 'Update policy saved.',
      );
      try {
        await refresh({ workspaceOnly: true });
      } catch {
        toast(
          'Policy saved, but the workspace could not refresh. Reload to see the saved policy.',
          true,
          scope,
        );
      }
    } catch (caughtError) {
      const err = /** @type {BrowserServiceError} */ (caughtError);

      saving = false;
      if (sameScope() && form.isConnected && $('#modal').open) {
        form.inert = false;
        if (err.code === 'DEPLOYMENT_IN_PROGRESS' || err.code === 'UPDATE_POLICY_CHANGED') {
          const recovery = $('#policy-recover');
          const flowId =
            err.code === 'DEPLOYMENT_IN_PROGRESS' &&
            typeof err.details?.flowId === 'string' &&
            err.details.flowId;
          recovery.hidden = false;
          recovery.textContent = flowId ? 'Open Deployment progress' : 'Review current policy';
          recovery.onclick = () =>
            sameScope() &&
            perform(() => (flowId ? showDeploymentProgress(flowId) : updatePolicyForm(recipeId)));
          blocked = true;
          $('#policy-options-body').inert = true;
          save.setAttribute('aria-describedby', 'policy-error');
        }
        error.textContent = err.message;
        error.hidden = false;
        error.scrollIntoView({ block: 'nearest' });
        save.textContent = 'Save policy';
        update();
      }
    }
  };
}
async function handleApplicationActions(action, id) {
  if (action === 'companion-review') {
    await companionReviewForm(id);
    return true;
  }
  if (action === 'profile-transition-policy') {
    await transitionPolicyForm(id, policyFor(id).uploadsUpdateOnly ? 'update' : 'install');
    return true;
  }
  if (action === 'update-policy') {
    await updatePolicyForm(id);
    return true;
  }
  if (action === 'intune-retention') {
    await intuneRetentionForm(id);
    return true;
  }
  if (action === 'open-retention') {
    const scope = retentionScope();
    const data =
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/retention-recovery`>>} */ (
        retentionApi(scope, `/tenants/${scope.tenantId}/retention-recovery`)
      );
    if (scope.tenantId === tenantId && applicationRoute().id === id) {
      const policy = data.policies.find((row) => row.recipeId === id);
      if (!policy) throw Error('Retention policy is unavailable for this application.');
      await retentionPolicyForm(policy, scope);
    }
    return true;
  }
  if (action === 'updates-pause' || action === 'updates-resume') {
    const scope = tenantId,
      sub = state.subscription.find((s) => s.recipeId === id);
    const result = await api(
      `/tenants/${scope}/recipes/${encodeURIComponent(id)}/update-policy/pause`,
      'POST',
      {
        paused: action === 'updates-pause',
        expectedUpdatedAt: sub?.updatedAt || null,
      },
    );
    if (scope !== tenantId) return true;
    toast(
      action === 'updates-pause'
        ? 'Updates paused. Nothing new is built or uploaded until you resume.'
        : result?.checkDeferred
          ? 'Updates resumed. The current version will be checked when the WinGet list loads.'
          : 'Updates resumed. Checking for the current version now.',
    );
    await refresh({ workspaceOnly: true });
    return true;
  }
  return false;
}
