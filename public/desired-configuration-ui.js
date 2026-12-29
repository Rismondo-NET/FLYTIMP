function desiredFieldLabel(key) {
  const names = {
    'app.runAsAccount': 'Installation context',
    'app.restartBehavior': 'Installer restart behavior',
    'app.allowAvailableUninstall': 'Company Portal uninstall',
    'app.returnCodes': 'Installer return codes',
  };
  if (names[key]) return names[key];
  const [kind, ...rest] = key.split(':');
  return (
    {
      assignment: 'Assignment target',
      dependency: 'Application dependency',
      category: 'App category',
      scopeTag: 'Scope tag',
      esp: 'Enrollment Status Page',
      profile: 'Profile setting',
    }[kind] +
    (kind === 'profile'
      ? ' · ' +
        rest
          .join(':')
          .replace(/([A-Z])/g, ' $1')
          .toLowerCase()
      : '')
  );
}
function desiredDisplay(value) {
  if (value === null) return 'Not present';
  if (typeof value === 'boolean') return value ? 'Included / enabled' : 'Not included / disabled';
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}
function desiredSnapshotMarkup(snapshot, write, showUnmanaged = false) {
  if (!snapshot)
    return '<p>No drift snapshot yet. Check this deployment to collect its current Intune configuration.</p>';
  const rows = snapshot.diff.filter(
      (d) => showUnmanaged || d.managed || d.status === 'unavailable',
    ),
    counts = snapshot.diff.filter(
      (d) => d.managed && !['in sync', 'unavailable'].includes(d.status),
    ).length;
  return `<p><strong>${counts} managed ${counts === 1 ? 'field differs' : 'fields differ'}</strong> · collected ${esc(date(snapshot.live.collectedAt))} · shared revision ${esc(snapshot.desired.source.libraryRevision ?? 'No shared baseline')}</p><p>Refresh reads Intune. Choose and review each change before anything is restored or adopted. Device eligibility is not inferred from an assignment.</p>${Object.entries(
    snapshot.live.unavailable,
  )
    .map(([field, error]) => failureMarkup(error.message, { label: field + ': ' }))
    .join(
      '',
    )}<form id="desired-choices" class="desired-review">${rows.map((row, i) => `<article class="desired-field"><div class="desired-field-heading"><h3>${esc(desiredFieldLabel(row.key))}</h3><strong>${esc(row.status)}</strong></div><p>${esc(row.owner)} · ${esc(row.source)}</p><div class="desired-values"><section><h4>Desired</h4><pre>${esc(desiredDisplay(row.desired))}</pre></section><section><h4>Live</h4><pre>${esc(desiredDisplay(row.live))}</pre></section></div>${row.unavailable ? failureMarkup(row.unavailable) : ''}<details><summary>Resource details</summary><code>${esc(row.key)}</code>${row.affectedGroups?.length ? `<p>Groups: ${esc(row.affectedGroups.join(', '))}</p>` : ''}<p>Eligible device count: unavailable</p></details>${write && row.actions?.length !== 0 && row.key !== 'app.runAsAccount' ? `<label>Reviewed action<select aria-label="Action for ${esc(desiredFieldLabel(row.key))}" name="choice-${i}" data-desired-key="${esc(row.key)}"><option value="">Keep unchanged</option>${row.managed && row.status !== 'unavailable' ? '<option value="restore-desired">Restore desired</option>' : ''}${row.status !== 'unavailable' ? '<option value="adopt-live">Adopt live as customer choice</option>' : ''}<option value="leave-unmanaged">Leave unmanaged</option></select></label>` : ''}</article>`).join('')}${write ? '<label>Reason for these changes<textarea name="reason" maxlength="1000" minlength="3" required></textarea></label><button class="primary">Review selected changes</button>' : ''}</form>`;
}
function desiredPlanTiming(plan) {
  return `<dl class="status-facts"><div><dt>Review expires</dt><dd>${esc(plan.expiresAt || 'Unknown')}</dd></div>${plan.executionExpiresAt ? `<div><dt>Execution expires</dt><dd>${esc(plan.executionExpiresAt)}</dd></div>` : ''}${plan.resumedBy ? `<div><dt>Resumed by</dt><dd>${esc(plan.resumedBy)}${plan.resumedAt ? ` · ${esc(plan.resumedAt)}` : ''}</dd></div>` : ''}</dl>`;
}
function desiredPlanCanStart(plan, write, actor, now = Date.now()) {
  return (
    write &&
    ((plan.status === 'partial' && !String(plan.actor || '').startsWith('automation:')) ||
      (plan.status === 'planned' && plan.actor === actor)) &&
    Date.parse(plan.startedAt ? plan.executionExpiresAt : plan.expiresAt) > now
  );
}
async function desiredConfigurationForm(appId, refresh = false, showUnmanaged = false) {
  const scope = tenantId,
    directory = state.tenant.directoryId,
    base = `/tenants/${encodeURIComponent(scope)}`,
    path = base + `/deployments/${encodeURIComponent(appId)}/desired`,
    request = (suffix = '', method = 'GET', body) =>
      /** @type {Promise<BrowserApiResult<`/tenants/${string}/deployments/${string}/desired${string}`>>} */ (
        api(path + suffix, method, body)
      );
  modal('<h2>Desired configuration</h2><p role="status">Reading saved configuration…</p>');
  let owner = $('#modal-body').firstElementChild;
  const isCurrent = (element = owner) =>
    owner.isConnected &&
    element.isConnected &&
    $('#modal').open &&
    scope === tenantId &&
    directory === state.tenant.directoryId;
  let data, snapshot;
  try {
    data = await request();
    if (!isCurrent()) return;
    snapshot = refresh
      ? await /** @type {Promise<BrowserApiResult<`/tenants/${string}/deployments/${string}/desired/inspect`>>} */ (
          request('/inspect')
        )
      : data.snapshot;
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (!isCurrent()) return;
    $('#modal-body').innerHTML =
      `<h2>Unable to load desired configuration</h2><p role="alert">${esc(error.message)}</p><button id="desired-load-retry">Try again</button>`;
    $('#desired-load-retry').onclick = () =>
      perform(() => desiredConfigurationForm(appId, refresh, showUnmanaged));
    finishModal();
    return;
  }
  if (!isCurrent()) return;
  const write = currentUser.role !== 'viewer';
  modal(
    `<h2>Desired configuration</h2><p class="muted">${esc(state.tenant.name)} · ${esc(recipeName(data.desired.source.recipeId))}</p><div class="toolbar"><button id="desired-refresh">Check current Intune state</button><label><input type="checkbox" id="desired-unmanaged" ${showUnmanaged ? 'checked' : ''}>Show unmanaged settings</label></div>${desiredSnapshotMarkup(snapshot, write, showUnmanaged)}<details ${data.plans.some((p) => p.status === 'partial') ? 'open' : ''}><summary>Reconciliation history (${data.plans.length})</summary>${
      data.plans
        .slice()
        .reverse()
        .map(
          (p) =>
            `<article><h3>${esc(p.status)} · ${esc(date(p.createdAt))}</h3><p>${esc(p.reason)}</p>${desiredPlanTiming(p)}${p.error ? failureMarkup(p.error) : ''}<ol>${p.steps.map((s) => `<li>${esc(desiredFieldLabel(s.key))} · ${esc(s.action)} · ${esc(s.status)}</li>`).join('')}</ol>${desiredPlanCanStart(p, write, currentUser.user) ? `<button data-desired-start="${esc(p.id)}">${p.status === 'partial' ? 'Resume reviewed plan' : 'Start reviewed plan'}</button>` : ''}${write && !['completed', 'cancelled'].includes(p.status) ? `<button data-desired-cancel="${esc(p.id)}">Cancel remaining changes</button>` : ''}</article>`,
        )
        .join('') || '<p>No reconciliation plans.</p>'
    }</details>`,
    { wide: true },
  );
  owner = $('#modal-body').firstElementChild;
  $('#desired-refresh').onclick = () =>
    perform(() => desiredConfigurationForm(appId, true, showUnmanaged));
  $('#desired-unmanaged').onchange = (e) =>
    perform(() =>
      desiredConfigurationForm(appId, false, /** @type {HTMLInputElement} */ (e.target).checked),
    );
  if (write && snapshot)
    $('#desired-choices').onsubmit = (e) => {
      e.preventDefault();
      perform(async () => {
        const form = /** @type {BrowserForm} */ (e.target);
        if (!isCurrent(form)) return;
        const choices = [
          .../** @type {NodeListOf<HTMLSelectElement>} */ (
            form.querySelectorAll('[data-desired-key]')
          ),
        ]
          .filter((s) => s.value)
          .map((s) => ({ key: s.dataset.desiredKey, action: s.value }));
        if (!choices.length) throw Error('Choose at least one field action.');

        const plan =
          await /** @type {Promise<BrowserApiResult<`/tenants/${string}/deployments/${string}/desired/preview`>>} */ (
            request('/preview', 'POST', {
              snapshotId: snapshot.id,
              expectedDesiredRevision: snapshot.desired.revision,
              choices,
              reason: new FormData(/** @type {BrowserForm} */ (e.target)).get('reason'),
            })
          );
        if (!isCurrent(form)) return;
        modal(
          `<h2>Review configuration changes</h2><p>${esc(state.tenant.name)} · ${esc(recipeName(data.desired.source.recipeId))}</p><p>${esc(plan.reason)}</p><ol>${plan.steps.map((s) => `<li><strong>${esc(desiredFieldLabel(s.key))}</strong> · ${esc(s.action)}<pre>${esc(desiredDisplay(s.before))} → ${esc(desiredDisplay(s.value))}</pre></li>`).join('')}</ol><p>Unrelated settings are preserved. A changed source or live revision stops this plan.</p><button id="desired-confirm" class="primary">Start these reviewed changes</button>`,
        );
        owner = $('#modal-body').firstElementChild;
        const confirm = $('#desired-confirm');
        confirm.onclick = () =>
          perform(async () => {
            if (!isCurrent(confirm)) return;
            confirm.disabled = true;
            try {
              await /** @type {Promise<BrowserApiResult<`/tenants/${string}/desired-plans/${string}/start`>>} */ (
                api(base + `/desired-plans/${plan.id}/start`, 'POST', {
                  revision: plan.revision,
                })
              );
              if (isCurrent(confirm)) await desiredConfigurationForm(appId);
            } finally {
              if (isCurrent(confirm)) confirm.disabled = false;
            }
          });
      });
    };
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-desired-start]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(async () => {
          if (!isCurrent(b)) return;
          const plan = data.plans.find((p) => p.id === b.dataset.desiredStart);
          b.disabled = true;
          try {
            await /** @type {Promise<BrowserApiResult<`/tenants/${string}/desired-plans/${string}/start`>>} */ (
              api(base + `/desired-plans/${plan.id}/start`, 'POST', {
                revision: plan.revision,
              })
            );
            if (isCurrent(b)) await desiredConfigurationForm(appId);
          } finally {
            if (isCurrent(b)) b.disabled = false;
          }
        })),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-desired-cancel]')
  ).forEach(
    (b) =>
      (b.onclick = () =>
        perform(async () => {
          if (!isCurrent(b)) return;
          b.disabled = true;
          try {
            await /** @type {Promise<BrowserApiResult<`/tenants/${string}/desired-plans/${string}/cancel`>>} */ (
              api(base + `/desired-plans/${b.dataset.desiredCancel}/cancel`, 'POST', {})
            );
            if (isCurrent(b)) await desiredConfigurationForm(appId);
          } finally {
            if (isCurrent(b)) b.disabled = false;
          }
        })),
  );
}
