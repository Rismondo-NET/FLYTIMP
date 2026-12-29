const automationPlatformActions = [
  'platform:read',
  'platform-updates:write',
  'platform-certificate:read',
  'platform-certificate:write',
];
// One row per area. The form and the credential list use the same words.
const automationAreas = [
  {
    name: 'Application profiles',
    note: 'How applications are packaged.',
    actions: { 'profiles:read': 'Read', 'profiles:plan': 'Plan', 'profiles:apply': 'Apply' },
  },
  {
    name: 'Desired configuration',
    note: 'The approved state of Intune.',
    actions: { 'drift:read': 'Read', 'drift:plan': 'Plan', 'drift:apply': 'Apply' },
  },
  {
    name: 'Jobs',
    note: 'Progress and results.',
    actions: { 'jobs:read': 'Own jobs', 'package-jobs:read': 'Package jobs' },
  },
  {
    name: 'Reports',
    note: 'Read only.',
    actions: {
      'reporting:read': 'Devices',
      'risk:read': 'Risk',
      'update-health:read': 'Update health',
      'inventory:read': 'Inventory',
    },
  },
  {
    name: 'Requests',
    note: 'Each one waits for your approval.',
    actions: {
      'builds:write': 'Builds',
      'publishes:write': 'Publishing',
      'rings:write': 'Update rings',
      'campaigns:write': 'Campaigns',
    },
  },
  {
    name: 'FLYTIMP updates',
    note: 'Installing or recovering restarts the server.',
    actions: { 'platform:read': 'Read status', 'platform-updates:write': 'Install or recover' },
  },
  {
    name: 'HTTPS certificate',
    note: 'The certificate of this console.',
    actions: { 'platform-certificate:read': 'Read', 'platform-certificate:write': 'Replace' },
  },
];
const automationPurposes = {
  reports: {
    label: 'Read reports and job status',
    actions: [
      'package-jobs:read',
      'reporting:read',
      'risk:read',
      'update-health:read',
      'inventory:read',
    ],
  },
  profiles: {
    label: 'Manage application profiles',
    actions: ['profiles:read', 'profiles:plan', 'profiles:apply', 'jobs:read'],
  },
  requests: {
    label: 'Request builds and rollouts',
    actions: ['builds:write', 'publishes:write', 'rings:write', 'package-jobs:read'],
  },
  certificate: {
    label: 'Renew the HTTPS certificate',
    actions: ['platform-certificate:read', 'platform-certificate:write'],
  },
  updates: {
    label: 'Install FLYTIMP updates',
    actions: ['platform:read', 'platform-updates:write'],
  },
};
/** The areas a set of actions touches. An action this console does not know keeps its own name. */
function automationAreasOf(actions) {
  const known = new Set(automationAreas.flatMap((area) => Object.keys(area.actions)));
  const other = actions.filter((action) => !known.has(action));
  return [
    ...automationAreas.map((area) => ({
      ...area,
      actions: Object.fromEntries(
        Object.entries(area.actions).filter(([action]) => actions.includes(action)),
      ),
    })),
    {
      name: 'Other',
      note: '',
      actions: Object.fromEntries(other.map((action) => [action, automationActionLabel(action)])),
    },
  ].filter((area) => Object.keys(area.actions).length);
}
/** The purpose that grants exactly these actions, or custom. */
function automationPurposeOf(actions) {
  if (!actions.length) return '';
  const match = Object.entries(automationPurposes).find(
    ([, purpose]) =>
      purpose.actions.length === actions.length &&
      purpose.actions.every((action) => actions.includes(action)),
  );
  return match ? match[0] : 'custom';
}
/** The areas that always reach the whole installation, whatever customers were chosen. */
function automationPlatformAreas(actions) {
  return automationAreasOf(actions.filter((a) => automationPlatformActions.includes(a)));
}
function automationPlatformOnly(actions) {
  return actions.length > 0 && actions.every((a) => automationPlatformActions.includes(a));
}
function automationActionLabel(value) {
  const [area, action] = String(value).split(':');
  return action
    ? automationLabel(action) + ' ' + area.replaceAll('-', ' ')
    : automationLabel(value);
}
function automationLabel(value) {
  const text = String(value ?? '');
  const labels = {
    admin: 'Administrator',
    evergreen: 'Evergreen',
    winget: 'WinGet',
    github: 'GitHub Releases',
    notApplicable: 'Not applicable',
    NonInteractive: 'Non-interactive',
    system: 'System',
  };
  if (Object.hasOwn(labels, text)) return labels[text];
  const words = /^[a-z]+(?:[-_][a-z]+)*$/.test(text)
    ? text.replaceAll('-', ' ').replaceAll('_', ' ')
    : text;
  return words.charAt(0).toUpperCase() + words.slice(1);
}
function automationDate(value, at = undefined) {
  return new Date(value).toLocaleDateString('en-GB', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    ...at,
  });
}
function automationIdentityEnded(identity, now = Date.now()) {
  if (identity.revokedAt) return 'Revoked ' + automationDate(identity.revokedAt);
  return identity.expiresAt === null || Date.parse(identity.expiresAt) > now
    ? ''
    : 'Expired ' + automationDate(identity.expiresAt);
}
function automationExpiryCell(identity, now = Date.now()) {
  if (identity.expiresAt === null) return '<td data-sort-value="9999999999999">Never</td>';
  const end = Date.parse(identity.expiresAt),
    days = Math.floor((end - now) / 86400000);
  return `<td data-sort-value="${end}"><time datetime="${esc(identity.expiresAt)}">${automationDate(end)}</time><small${days < 14 ? ' class="warning"' : ''}>${days < 1 ? 'in less than a day' : 'in ' + consoleCount(days, 'day')}</small></td>`;
}
function automationAccessCell(identity) {
  return `<td>${automationAreasOf(identity.actions)
    .map(
      (area) =>
        `<div class="automation-grant"><span>${esc(area.name)}</span> <small>${esc(Object.values(area.actions).join(', '))}</small></div>`,
    )
    .join('')}</td>`;
}
function automationScopeCell(identity) {
  const platform = identity.customers?.length || identity.customerScope;
  const areas = (platform ? automationPlatformAreas(identity.actions) : [])
    .map((area) => area.name)
    .join(' and ');
  return `<td>${esc(automationIdentityScope(identity))}${areas ? `<small>${esc(areas)}: whole installation</small>` : ''}</td>`;
}
function automationTable(headings, rows) {
  return `<div class="table-wrap"><table class="admin-trailing-table automation-table"><thead><tr>${headings.map((label) => `<th>${label}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
}
function automationCredentialsMarkup(identities, now = Date.now()) {
  const ended = identities.filter((i) => automationIdentityEnded(i, now)),
    active = identities.filter((i) => !ended.includes(i));
  return (
    (active.length
      ? automationTable(
          ['Name', 'Allowed actions', 'Customers', 'Last used', 'Expires', 'Actions'],
          active.map(
            (i) =>
              `<tr><td><strong>${esc(i.name)}</strong><small>Created ${automationDate(i.createdAt)}</small></td>${automationAccessCell(i)}${automationScopeCell(i)}<td data-sort-value="${Date.parse(i.lastUsedAt) || 0}">${i.lastUsedAt ? esc(agoPhrase(i.lastUsedAt, now)) : '<span class="muted">Never</span>'}</td>${automationExpiryCell(i, now)}<td><button class="danger" data-automation-revoke="${esc(i.id)}" aria-label="Revoke ${esc(i.name)}">Revoke</button></td></tr>`,
          ),
        )
      : empty(
          'No active credentials',
          'Create a credential to let a script or another system work with FLYTIMP.',
        )) +
    (ended.length
      ? `<details class="automation-ended"${automationEndedOpen ? ' open' : ''}><summary>Revoked and expired (${ended.length})</summary>${ended.length > 1 ? '<div class="automation-ended-actions"><button type="button" id="automation-delete-all">Delete all</button></div>' : ''}${automationTable(
          ['Name', 'Allowed actions', 'Customers', 'Ended', 'Actions'],
          ended.map(
            (i) =>
              `<tr><td>${esc(i.name)}</td>${automationAccessCell(i)}${automationScopeCell(i)}<td data-sort-value="${Date.parse(i.revokedAt || i.expiresAt) || 0}">${esc(automationIdentityEnded(i, now))}</td><td><button data-automation-delete="${esc(i.id)}" aria-label="Delete ${esc(i.name)}">Delete</button></td></tr>`,
          ),
        )}</details>`
      : '')
  );
}

let automationIdentityData = /** @type {BrowserAutomationData} */ (null),
  automationIdentityRead = /** @type {object} */ (null),
  automationEndedOpen = false,
  automationRequests = /** @type {BrowserAutomationRequest[] | null} */ (null),
  automationRequestsAt = 0,
  automationRequestsError = '',
  automationRequestsShown = '',
  automationRequestsLoading = false;
const automationOperations = {
  builds: 'Build a package',
  publishes: 'Publish a build',
  rings: 'Change an update rollout',
  campaigns: 'Start a campaign',
};
function automationRequestsMarkup() {
  const query = new URLSearchParams(location.hash.split('?')[1] || ''),
    kind = query.get('kind'),
    plan = query.get('plan');
  const lookup = `<details class="automation-lookup"${plan ? ' open' : ''}><summary>Open a request by its plan ID</summary><form id="automation-review-lookup"><label>Customer<select name="customer" required>${tenants.map((tenant) => `<option value="${esc(tenant.id)}" ${tenant.id === (query.get('customer') || tenantId) ? 'selected' : ''}>${esc(tenant.name)}</option>`).join('')}</select></label><label>Request<select name="operation">${Object.entries(
    automationOperations,
  )
    .filter(([value]) => value !== 'campaigns' || isMsp())
    .map(
      ([value, label]) =>
        `<option value="${esc(value)}" ${value === kind ? 'selected' : ''}>${esc(label)}</option>`,
    )
    .join(
      '',
    )}</select></label><label>Plan ID<input name="plan" value="${esc(plan)}" maxlength="250" autocomplete="off" spellcheck="false" required></label><button>Open request</button></form></details>`;
  return `<section class="panel" id="automation-requests"><h2>Waiting for your approval</h2><div id="automation-request-list">${automationRequestList()}</div>${lookup}</section>`;
}
function automationWaitingRequests(now) {
  return (automationRequests || []).filter((request) => Date.parse(request.expiresAt) > now);
}
function automationTimeLeft(request, now) {
  const minutes = Math.max(1, Math.ceil((Date.parse(request.expiresAt) - now) / 60000));
  return 'in ' + consoleCount(minutes, 'minute');
}
/** Everything that the list shows, except the time left. */
const automationRequestsState = (now) =>
  JSON.stringify([
    !!automationRequests,
    automationRequestsError,
    automationWaitingRequests(now).map((request) => request.id),
  ]);
function automationRequestList(now = Date.now()) {
  automationRequestsShown = automationRequestsState(now);
  const waiting = automationWaitingRequests(now),
    problem = automationRequestsError
      ? `<p class="error-text" role="status">${automationRequests ? 'This list may be out of date' : 'The requests could not be loaded'}: ${esc(automationRequestsError)} <button type="button" id="automation-requests-retry">Try again</button></p>`
      : '';
  if (!automationRequests) return problem || '<p role="status">Loading requests…</p>';
  return (
    problem +
    (waiting.length
      ? automationTable(
          ['Request', 'Application', 'Customer', 'Requested by', 'Expires', 'Actions'],
          waiting.map(
            (request) =>
              `<tr><td><strong>${esc(automationOperations[request.operation])}</strong></td><td>${esc(request.resourceName)}</td><td>${esc(tenants.find((tenant) => tenant.id === request.tenantId)?.name || request.tenantId)}</td><td>${esc(request.requestedBy)}</td><td data-sort-value="${Date.parse(request.expiresAt)}" data-automation-time="${esc(request.id)}">${automationTimeLeft(request, now)}</td><td><button data-automation-request="${esc(request.id)}" aria-label="Review ${esc(automationOperations[request.operation])}: ${esc(request.resourceName)}">Review</button></td></tr>`,
          ),
        )
      : '<p class="automation-quiet">Nothing is waiting. A request from an automation appears here and expires after 30 minutes.</p>')
  );
}
function automationOperationEffect(plan, kind) {
  const request = plan.request || {},
    preview = plan.preview || {};
  const version = preview.version ? `Version ${preview.version}. ` : '';
  if (kind === 'builds')
    return (
      version +
      (preview.discoversRelease
        ? 'Discover the current release, then queue the package build.'
        : 'Queue a package build for the reviewed release.')
    );
  if (kind === 'publishes')
    return (
      version +
      (request.updatesOnly
        ? 'Publish to Intune for existing installations.'
        : 'Publish an Installation app to Intune.') +
      (request.allowDuplicate
        ? ' A separate publication may be created for this version.'
        : ' An existing eligible publication may be reused.') +
      (request.overrideId ? ' Use the validation override in the request.' : '')
    );
  if (kind === 'rings') {
    if (request.action === 'start')
      return (
        version +
        `Start a rollout with ${consoleCount(request.rings?.length || 0, 'reviewed ring', 'reviewed rings')}.`
      );
    if (request.action === 'approve')
      return (
        version +
        `Approve ${preview.rings?.[request.index]?.name || 'ring ' + (request.index + 1)}.`
      );
    return version + `${consoleLabel(request.action)} the reviewed rollout.`;
  }
  return `Run the campaign through ${consoleLabel(preview.stage).toLowerCase()} for ${consoleCount(preview.targets?.length || 0, 'selected target')}.`;
}
function automationOperationMarkup(plan, customer, kind, now = Date.now()) {
  const expired = !Number.isFinite(Date.parse(plan.expiresAt)) || Date.parse(plan.expiresAt) <= now;
  return `<h2>${esc(automationOperations[kind])}</h2><dl class="status-facts"><div><dt>Customer</dt><dd>${esc(customer.name)}</dd></div><div><dt>Resource</dt><dd>${esc(plan.resourceName || plan.resourceId)}</dd></div>${plan.requestedBy ? `<div><dt>Requested by</dt><dd>${esc(plan.requestedBy)}</dd></div>` : ''}<div><dt>Status</dt><dd>${esc(expired && plan.status === 'planned' ? 'Expired' : consoleLabel(plan.status))}</dd></div><div><dt>Expires</dt><dd>${automationDate(plan.expiresAt, { hour: '2-digit', minute: '2-digit' })}</dd></div>${plan.approvedBy ? `<div><dt>Approved by</dt><dd>${esc(plan.approvedBy)} · ${automationDate(plan.approvedAt, { hour: '2-digit', minute: '2-digit' })}</dd></div>` : ''}</dl><p>Approval gives the requesting automation credential permission to dispatch this exact operation before it expires.</p><p><strong>${esc(automationOperationEffect(plan, kind))}</strong></p><div class="desired-values"><section><h3>Reviewed details</h3><pre class="evidence-pre">${esc(JSON.stringify(plan.preview, null, 2))}</pre></section><section><h3>Requested options</h3><pre class="evidence-pre">${esc(JSON.stringify(plan.request, null, 2))}</pre></section></div><details><summary>Resource, directory and review digest</summary><dl class="status-facts"><div><dt>Resource ID</dt><dd class="mono">${esc(plan.resourceId)}</dd></div><div><dt>Directory</dt><dd class="mono">${esc(plan.expectedDirectoryId || 'Local workspace')}</dd></div></dl><p class="mono">${esc(plan.reviewDigest)}</p></details>${plan.blocked && !expired ? `<p class="error-text">${esc(plan.blocked)}</p>` : ''}${plan.status === 'planned' && !expired && !plan.blocked ? '<p id="automation-approval-error" class="error-text" role="alert"></p><div class="dialog-footer"><button id="automation-review-approve" type="button" class="primary">Approve reviewed operation</button></div>' : ''}`;
}
function approveAutomationOperation(path, plan) {
  return api(path + '/approve', 'POST', { reviewDigest: plan.reviewDigest });
}
async function loadAutomationReview(customer, kind, id) {
  if (
    !customer ||
    !Object.hasOwn(automationOperations, kind) ||
    !id ||
    (kind === 'campaigns' && !isMsp())
  )
    return;
  const path = `/tenants/${encodeURIComponent(customer.id)}/automation/operations/${encodeURIComponent(kind)}/plans/${encodeURIComponent(id)}`;
  modal(
    '<h2>Automation operation review</h2><p id="automation-review-loading" role="status">Reading the reviewed operation…</p>',
    { wide: true },
  );
  const loading = $('#automation-review-loading');
  const current = () => page === 'automation-api' && $('#modal').open;
  try {
    const plan = await api(path);
    if (!current() || !loading.isConnected) return;
    modal(automationOperationMarkup(plan, customer, kind), { wide: true });
    const button = /** @type {HTMLButtonElement} */ ($('#automation-review-approve'));
    if (!button) return;
    button.onclick = async () => {
      if (!current() || button.disabled || !button.isConnected) return;
      button.disabled = true;
      try {
        const result = await approveAutomationOperation(path, plan);
        if (current() && button.isConnected)
          modal(automationOperationMarkup(result, customer, kind), { wide: true });
        loadAutomationRequests();
      } catch (error) {
        if (current() && button.isConnected)
          $('#automation-approval-error').textContent = /** @type {Error} */ (error).message;
      } finally {
        button.disabled = false;
      }
    };
  } catch (error) {
    if (current() && loading.isConnected)
      loading.textContent = /** @type {Error} */ (error).message;
  }
}
function automationView() {
  if (!['admin', 'operator'].includes(currentUser.role) || currentUser.portalOnly)
    return empty(
      'Operator access required',
      'Scoped console operators can review automation operations.',
    );
  const admin = currentUser.role === 'admin';
  return (
    title(
      '',
      'API access & reviews',
      admin
        ? 'Let scripts and other systems work with FLYTIMP, and decide what they may do.'
        : 'Decide about requests from scripts and other systems.',
      admin ? '<button id="automation-create" class="primary">Create credential</button>' : '',
    ) +
    automationRequestsMarkup() +
    (admin
      ? `<section class="panel" id="automation-credentials"><div class="panel-title"><div class="panel-title-copy"><h2>API credentials</h2><p>A revoked credential sends no new requests. Work that it already started can continue.</p></div><div class="actions"><button id="automation-tags">Customer scope tags</button></div></div>${automationIdentityData ? automationCredentialsMarkup(automationIdentityData.identities) : '<p id="automation-identity-status" role="status">Loading credentials…</p>'}</section>`
      : '')
  );
}
function automationIdentityScope(identity) {
  if (identity.customerScope === 'all') return 'All customers';
  if (identity.customerScope === 'tags') return 'Tags: ' + (identity.customerTags || []).join(', ');
  if (!identity.customers?.length) return 'Whole installation';
  return identity.customers
    .map(
      (customer) =>
        tenants.find((tenant) => tenant.id === customer.tenantId)?.name || customer.tenantId,
    )
    .join(', ');
}
/** Only the newest read counts: an older answer can miss a credential that was created since. */
async function loadAutomationIdentities() {
  const read = (automationIdentityRead = {}),
    session = startupGeneration,
    current = () => read === automationIdentityRead && session === startupGeneration;
  try {
    const data = await api('/automation-identities');
    if (!current()) return;
    automationIdentityData = data;
  } catch (error) {
    if (!current()) return;
    const status = $('#automation-identity-status');
    // The list that is already there stays, and the caller says what failed.
    if (automationIdentityData || !status) throw error;
    status.innerHTML = `<span class="error-text">The credentials could not be loaded: ${esc(/** @type {Error} */ (error).message)}</span> <button type="button" id="automation-identity-retry">Try again</button>`;
    $('#automation-identity-retry').onclick = () => {
      status.textContent = 'Loading credentials…';
      perform(loadAutomationIdentities);
    };
    return;
  } finally {
    if (read === automationIdentityRead) automationIdentityRead = null;
  }
  if (page === 'automation-api') render();
}
/** Requests expire after 30 minutes, so an open page keeps looking for new ones. */
async function loadAutomationRequests() {
  if (automationRequestsLoading) return;
  automationRequestsLoading = true;
  const session = startupGeneration;
  try {
    const { items } = await api('/automation-requests');
    if (session !== startupGeneration) return;
    automationRequests = items;
    automationRequestsError = '';
  } catch (error) {
    if (session === startupGeneration)
      automationRequestsError = /** @type {Error} */ (error).message;
  } finally {
    automationRequestsLoading = false;
    automationRequestsAt = Date.now();
    setTimeout(() => {
      if (
        session === startupGeneration &&
        page === 'automation-api' &&
        Date.now() - automationRequestsAt >= 20000
      )
        loadAutomationRequests();
    }, 20000);
    refreshAutomationRequests();
  }
}
/** Renews the list only, so the form below it keeps its text and the keyboard its place. While the
 * same requests wait, only the time left changes. */
function refreshAutomationRequests() {
  const list = $('#automation-request-list'),
    now = Date.now();
  if (page !== 'automation-api' || !list) return;
  if (automationRequestsShown === automationRequestsState(now)) {
    for (const cell of /** @type {NodeListOf<HTMLElement>} */ (
      list.querySelectorAll('[data-automation-time]')
    )) {
      const request = automationRequests.find((r) => r.id === cell.dataset.automationTime);
      cell.textContent = automationTimeLeft(request, now);
    }
    return;
  }
  const focused = /** @type {HTMLElement} */ (
      list.contains(document.activeElement) ? document.activeElement : null
    ),
    id = focused?.dataset.automationRequest,
    column = focused?.closest('th')?.cellIndex;
  list.innerHTML = automationRequestList(now);
  // The chosen order belongs to the table's place in the whole page.
  if (typeof uxTables === 'function') uxTables($('#main'));
  bindAutomationRequests(list);
  /** @type {HTMLElement} */ (
    id
      ? list.querySelector(`[data-automation-request="${CSS.escape(id)}"]`)
      : column !== undefined && list.querySelectorAll('th')[column]?.querySelector('button')
  )?.focus?.();
}
function bindAutomationRequests(list) {
  const retry = list.querySelector('#automation-requests-retry');
  if (retry) retry.onclick = loadAutomationRequests;
  list.querySelectorAll('[data-automation-request]').forEach(
    (button) =>
      (button.onclick = () => {
        const request = automationRequests.find((r) => r.id === button.dataset.automationRequest);
        return loadAutomationReview(
          tenants.find((tenant) => tenant.id === request?.tenantId),
          request?.operation,
          request?.id,
        );
      }),
  );
}
function automationDeleteForm(identities) {
  const one = identities.length === 1,
    left = [...identities];
  modal(
    `<h2>${one ? `Delete ${esc(identities[0].name)}?` : `Delete ${identities.length} credentials?`}</h2><p>${one ? 'This credential no longer works.' : 'These credentials no longer work: ' + esc(identities.map((i) => i.name).join(', ')) + '.'} The audit history stays.</p><p id="automation-delete-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="automation-cancel-delete">Cancel</button><button type="button" class="danger" id="automation-confirm-delete">Delete</button></div>`,
  );
  $('#automation-cancel-delete').onclick = closeModal;
  const confirm = /** @type {HTMLButtonElement} */ ($('#automation-confirm-delete'));
  confirm.onclick = async () => {
    if (confirm.disabled) return;
    confirm.disabled = true;
    try {
      while (left.length) {
        try {
          await api(
            '/automation-identities/' + encodeURIComponent(left[0].id) + '/entry',
            'DELETE',
          );
        } catch (error) {
          if (/** @type {BrowserServiceError} */ (error).status !== 404)
            throw Error(`${left[0].name} was not deleted: ${/** @type {Error} */ (error).message}`);
        }
        left.shift();
      }
      if (confirm.isConnected) closeModal();
      toast(one ? 'Credential deleted.' : 'Credentials deleted.', false, true);
    } catch (error) {
      if (confirm.isConnected)
        $('#automation-delete-error').textContent = /** @type {Error} */ (error).message;
    } finally {
      confirm.disabled = false;
      perform(loadAutomationIdentities);
    }
  };
}
function bindAutomation() {
  if (
    page !== 'automation-api' ||
    !['admin', 'operator'].includes(currentUser.role) ||
    currentUser.portalOnly
  )
    return;
  $('#automation-review-lookup').onsubmit = (event) => {
    event.preventDefault();
    const fields = new FormData(/** @type {HTMLFormElement} */ ($('#automation-review-lookup')));
    return loadAutomationReview(
      tenants.find((tenant) => tenant.id === fields.get('customer')),
      String(fields.get('operation')),
      String(fields.get('plan')).trim(),
    );
  };
  bindAutomationRequests($('#automation-request-list'));
  if (Date.now() - automationRequestsAt >= 20000) loadAutomationRequests();
  if (currentUser.role !== 'admin') return;
  $('#automation-tags').onclick = automationTagsChooser;
  if (!automationIdentityData && !automationIdentityRead) perform(loadAutomationIdentities);
  $('#automation-create').onclick = automationCreateForm;
  const ended = /** @type {HTMLDetailsElement} */ ($('.automation-ended'));
  if (ended) ended.ontoggle = () => (automationEndedOpen = ended.open);
  const endedIdentities = () =>
    automationIdentityData.identities.filter((i) => automationIdentityEnded(i));
  if ($('#automation-delete-all'))
    $('#automation-delete-all').onclick = () => automationDeleteForm(endedIdentities());
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-automation-delete]')
  ).forEach(
    (button) =>
      (button.onclick = () =>
        automationDeleteForm(
          endedIdentities().filter((i) => i.id === button.dataset.automationDelete),
        )),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-automation-revoke]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        const id = b.dataset.automationRevoke,
          identity = automationIdentityData.identities.find((i) => i.id === id);
        modal(
          `<h2>Revoke ${esc(identity.name)}?</h2><p>New requests with this credential are refused at once. Work that it already started can continue. This cannot be undone.</p><div class="dialog-footer"><button type="button" id="automation-cancel-revoke">Cancel</button><button type="button" class="danger" id="automation-confirm-revoke">Revoke credential</button></div>`,
        );
        $('#automation-cancel-revoke').onclick = closeModal;
        $('#automation-confirm-revoke').onclick = () =>
          perform(async () => {
            const ownsDialog = modalCheckpoint();
            await /** @type {Promise<BrowserApiResult<`/automation-identities/${string}`>>} */ (
              api('/automation-identities/' + encodeURIComponent(id), 'DELETE')
            );
            if (ownsDialog()) closeModal();
            else toast('Automation access revoked.', false, true);
            await loadAutomationIdentities();
          });
      }),
  );
}
function automationTagsChooser() {
  modal(
    `<h2>Automation scope tags</h2><form id="automation-tags-choose"><label>Customer<select name="customer" required>${tenants.map((tenant) => `<option value="${esc(tenant.id)}" ${tenant.id === tenantId ? 'selected' : ''}>${esc(tenant.name)}</option>`).join('')}</select></label><div class="dialog-footer"><button type="button" id="automation-tags-choose-cancel">Cancel</button><button type="submit" class="primary">Edit tags</button></div></form>`,
  );
  $('#automation-tags-choose-cancel').onclick = closeModal;
  const form = /** @type {HTMLFormElement} */ ($('#automation-tags-choose'));
  form.onsubmit = (event) => {
    event.preventDefault();
    const customer = tenants.find((tenant) => tenant.id === new FormData(form).get('customer'));
    if (customer) perform(() => automationTagsForm(customer, form));
  };
}
async function automationTagsForm(customer, chooser) {
  const path = `/automation/scope/customers/${encodeURIComponent(customer.id)}/tags`;
  const data =
    await /** @type {Promise<{directoryId: string | null, automationScopeTags: string[]}>} */ (
      api(path)
    );
  if (!chooser.isConnected || !$('#modal').open || page !== 'automation-api') return;
  modal(
    `<h2>Automation scope tags · ${esc(customer.name)}</h2><p>Changing these tags changes access for active tag-scoped credentials. Notification tags are managed in the notification hub.</p><form id="automation-tags-form"><label>Tags (comma-separated)<input name="tags" value="${esc(data.automationScopeTags.join(', '))}"></label><label class="check-row"><input type="checkbox" name="confirm" required>I reviewed the customer access change</label><p id="automation-tags-error" class="error-text" role="alert"></p><div class="dialog-footer"><button type="button" id="automation-tags-cancel">Cancel</button><button class="primary" type="submit">Save automation tags</button></div></form>`,
  );
  $('#automation-tags-cancel').onclick = closeModal;
  const form = /** @type {HTMLFormElement} */ ($('#automation-tags-form'));
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = /** @type {HTMLButtonElement} */ (event.submitter);
    if (!form.isConnected || submit.disabled) return;
    submit.disabled = true;
    try {
      const tags = automationTagList(new FormData(form).get('tags'));
      await api(path, 'PUT', { expectedDirectoryId: data.directoryId, automationScopeTags: tags });
      if (form.isConnected && $('#modal').open) closeModal();
      toast('Automation scope tags saved.', false, true);
    } catch (error) {
      if (form.isConnected)
        $('#automation-tags-error').textContent = /** @type {Error} */ (error).message;
    } finally {
      submit.disabled = false;
    }
  };
}
function automationTagList(value) {
  return [
    ...new Set(
      String(value || '')
        .split(',')
        .map((tag) => tag.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
}
function automationScopeRequest(fields) {
  if (automationPlatformOnly(fields.getAll('action'))) return { tenantIds: [] };
  const scope = fields.get('scope'),
    customerTags = automationTagList(fields.get('tags'));
  if (scope === 'tags' && !customerTags.length)
    throw Error('Enter at least one automation scope tag.');
  const tenantIds = scope === 'selected' ? fields.getAll('customer') : ['*'];
  if (!tenantIds.length) throw Error('Select at least one customer.');
  return { tenantIds, ...(scope === 'tags' ? { customerTags } : {}) };
}
/** The moment a new credential expires, or null for never. */
function automationExpiry(fields, now = Date.now()) {
  const choice = fields.get('expires');
  if (choice === 'never') return null;
  if (choice !== 'date') return new Date(now + Number(choice) * 86400000).toISOString();
  const end = new Date(fields.get('expiryDate') + 'T23:59:59');
  if (Number.isNaN(end.getTime()) || end.getTime() <= now)
    throw Error('Choose the date on which the credential expires.');
  return end.toISOString();
}
function automationAccessMarkup(actions) {
  return automationAreasOf(actions)
    .map(
      (area, index) =>
        `<div class="automation-area" role="group" aria-labelledby="automation-area-${index}"><div><span id="automation-area-${index}">${esc(area.name)}</span><small>${esc(area.note)}</small></div><div class="automation-area-actions">${Object.entries(
          area.actions,
        )
          .map(
            ([action, label]) =>
              `<label class="automation-check"><input name="action" type="checkbox" value="${esc(action)}"><span>${esc(label)}</span></label>`,
          )
          .join('')}</div></div>`,
    )
    .join('');
}
function automationCreateForm() {
  const actions = automationAreas.flatMap((area) => Object.keys(area.actions)),
    day = (offset) => {
      const at = new Date(Date.now() + offset * 86400000);
      return new Date(at.getTime() - at.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    };
  modal(
    `<h2>Create credential</h2><form id="automation-create-form"><div class="automation-form"><div class="automation-who"><label>Name<input name="name" maxlength="100" placeholder="The script or system that uses it" autocomplete="off" required></label><div class="automation-limits"><div><label>Expires<select name="expires"><option value="30">In 30 days</option><option value="90">In 90 days</option><option value="365">In one year</option><option value="date">On a date…</option><option value="never">Never</option></select></label><input name="expiryDate" type="date" aria-label="Expiry date" min="${day(0)}" max="${day(365)}" value="${day(30)}" hidden disabled><small id="automation-expiry-note" role="status"></small></div><label>Requests per minute<input name="rate" type="number" min="1" max="600" value="120" required></label></div><label id="automation-scope-field">Customers<select name="scope"><option value="selected">Selected customers</option><option value="tags">Customers with a scope tag</option><option value="all">All current and future customers</option></select></label><div id="automation-selected-customers" role="group" aria-label="Selected customers">${tenants.map((t) => `<label class="automation-check"><input name="customer" type="checkbox" value="${esc(t.id)}"><span>${esc(t.name)}</span></label>`).join('')}</div><label id="automation-credential-tags" hidden>Scope tags, separated by commas<input name="tags" disabled><small>A customer is included when it has any of these tags.</small></label></div><div class="automation-what"><label>Use it to<select name="purpose"><option value="">Choose a purpose, or tick the actions below</option><option value="custom" hidden>Your own selection</option>${Object.entries(
      automationPurposes,
    )
      .map(([value, purpose]) => `<option value="${value}">${esc(purpose.label)}</option>`)
      .join(
        '',
      )}</select></label><div class="automation-areas" role="group" aria-label="Allowed actions">${automationAccessMarkup(actions)}</div></div></div><p id="automation-create-error" class="error-text" role="alert"></p><div class="dialog-footer"><p id="automation-platform-note" role="status" hidden></p><button type="button" id="automation-create-cancel">Cancel</button><button class="primary" type="submit">Create credential</button></div></form>`,
    { wide: true },
  );
  $('#automation-create-cancel').onclick = closeModal;
  const form = $('#automation-create-form');
  const field = (name) => /** @type {HTMLInputElement} */ (form.elements.namedItem(name)),
    scope = field('scope'),
    tags = field('tags'),
    purpose = field('purpose'),
    expires = field('expires'),
    expiryDate = field('expiryDate');
  const boxes = () =>
    /** @type {HTMLInputElement[]} */ (Array.from(form.querySelectorAll('[name=action]')));
  const sync = () => {
    $('#automation-create-error').textContent = '';
    const chosen = boxes()
        .filter((box) => box.checked)
        .map((box) => box.value),
      platformOnly = automationPlatformOnly(chosen),
      platformAreas = automationPlatformAreas(chosen)
        .map((area) => `${area.name} (${Object.values(area.actions).join(', ')})`)
        .join(' and ');
    purpose.value = automationPurposeOf(chosen);
    $('#automation-scope-field').hidden = scope.disabled = platformOnly;
    $('#automation-platform-note').hidden = !platformAreas;
    $('#automation-platform-note').textContent = platformOnly
      ? `For the whole installation: ${platformAreas}. There is no customer to choose.`
      : `For the whole installation, not only the chosen customers: ${platformAreas}.`;
    $('#automation-selected-customers').hidden = platformOnly || scope.value !== 'selected';
    $('#automation-credential-tags').hidden = tags.disabled =
      platformOnly || scope.value !== 'tags';
    tags.required = !tags.disabled;
    expiryDate.hidden = expiryDate.disabled = expires.value !== 'date';
    $('#automation-expiry-note').textContent =
      expires.value === 'never'
        ? 'It works until you revoke it.'
        : expires.value === 'date'
          ? ''
          : automationDate(Date.now() + Number(expires.value) * 86400000);
  };
  form.onchange = (event) => {
    if (event?.target === purpose)
      for (const box of boxes())
        box.checked = !!automationPurposes[purpose.value]?.actions.includes(box.value);
    sync();
  };
  sync();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const submit = /** @type {HTMLButtonElement} */ (
      e.submitter || form.querySelector('[type=submit]')
    );
    if (!form.isConnected || submit.disabled) return;
    submit.disabled = true;
    const previousDismiss = modalDismissHandler;
    const session = startupGeneration;
    modalDismissHandler = () => {};
    try {
      const f = new FormData(form);
      if (!f.getAll('action').length) throw Error('Choose at least one allowed action.');
      const result = await api('/automation-identities', 'POST', {
        name: f.get('name'),
        ...automationScopeRequest(f),
        actions: f.getAll('action'),
        expiresAt: automationExpiry(f),
        requestsPerMinute: Number(f.get('rate')),
      });
      if (session !== startupGeneration) return;
      if (!form.isConnected && $('#modal').open)
        return toast('Identity created. Revoke it if you missed the credential.', false, true);
      modal(
        `<h2>Save this credential now</h2><p>It is shown only this once. Store it where the script or system keeps its secrets.</p><label>Credential<textarea readonly id="automation-new-token" rows="2" spellcheck="false"></textarea></label><p id="automation-token-status" role="status">The FLYTIMP command line reads it from FACTORY_AUTOMATION_TOKEN.</p><div class="dialog-footer"><button type="button" id="automation-token-done">I saved the credential</button><button type="button" class="primary" id="automation-token-copy">Copy</button></div>`,
      );
      const value = $('#automation-new-token'),
        dialog = $('#modal');
      value.value = result.token;
      const clearToken = () => {
        if (dialog.open && value.isConnected) return;
        value.value = '';
        dialog.removeEventListener('close', clearToken);
      };
      dialog.addEventListener('close', clearToken);
      perform(loadAutomationIdentities);
      $('#automation-token-copy').onclick = async () => {
        const status = $('#automation-token-status');
        try {
          await navigator.clipboard.writeText(value.value);
          status.textContent = 'Copied.';
        } catch {
          value.select();
          status.textContent = 'The credential is selected. Copy it with your keyboard.';
        }
      };
      $('#automation-token-done').onclick = closeModal;
    } catch (error) {
      if (form.isConnected)
        $('#automation-create-error').textContent = /** @type {Error} */ (error).message;
    } finally {
      if (form.isConnected && $('#modal').open && session === startupGeneration)
        modalDismissHandler = previousDismiss;
      submit.disabled = false;
    }
  };
}
