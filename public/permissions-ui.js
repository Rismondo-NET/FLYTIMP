// Intune permission check (per customer) and automatic status updates.
const permissionStatusNames = {
  granted: 'Granted',
  missing: 'Missing',
  optional: 'Not granted · not in use',
  unknown: 'Not checked',
};
function permissionRowsMarkup(view) {
  // Required, in-use and granted permissions first; unused optional ones stay out of the way.
  const main = view.results.filter((r) => r.status !== 'optional'),
    other = view.results.filter((r) => r.status === 'optional');
  return (
    permissionTable(main) +
    (other.length
      ? `<details class="permission-other"><summary>Other permissions (${other.length}) · only needed for features you don’t use yet</summary>${permissionTable(other)}</details>`
      : '')
  );
}
function permissionTable(rows) {
  return `<div class="table-wrap"><table class="permission-table"><thead><tr><th>Permission</th><th>Used for</th><th>Status</th></tr></thead><tbody>${rows.map((r) => `<tr><td><code>${esc(r.permission)}</code>${r.grantedAs && r.grantedAs !== r.permission ? `<small>Covered by ${esc(r.grantedAs)}</small>` : ''}</td><td>${esc(r.purpose)}<small>${r.required ? 'Required' : r.inUse ? esc(r.featureLabel) + ' is in use' : esc(r.featureLabel) + ' · optional'}</small></td><td><span class="status-chip ${r.status === 'granted' ? 'good' : r.status === 'missing' ? 'critical' : 'neutral'}">${esc(permissionStatusNames[r.status] || r.status)}</span></td></tr>`).join('')}</tbody></table></div>`;
}
function permissionCheckSummary(view) {
  const inUse = view.results.filter((r) => r.required || r.inUse),
    granted = inUse.filter((r) => r.status === 'granted').length,
    missing = inUse.filter((r) => r.status === 'missing').length,
    unchecked = inUse.length - granted - missing,
    counts = `${granted} granted · ${missing} missing · ${unchecked} not checked`;
  if (view.error) return 'Check failed · ' + counts;
  if (!view.checkedAt || unchecked) return 'Check incomplete · ' + counts;
  return missing ? counts : 'All permissions in use are granted';
}
function permissionsMarkup(view) {
  if (!view) return '<p class="muted">Connect this customer to check its Intune permissions.</p>';

  return `<p class="permission-summary" role="status">${permissionCheckSummary(view)}${view.checkedAt ? ` · checked ${esc(agoPhrase(view.checkedAt))}` : ''}</p>${view.error ? failureMarkup(view.error) : ''}${permissionRowsMarkup(view)}<details class="how-it-works"><summary>How this works</summary><p>The check reads the application permissions in the customer’s access token. It does not change the tenant. Grant missing permissions to the customer’s app registration in Microsoft Entra, then check again. New consent can take a few minutes to appear in a new token.</p></details>`;
}
function permissionsPanel() {
  if (!state.tenant.directoryId) return '';
  const consent =
    state.permissions?.consentUrl && currentUser.role !== 'viewer'
      ? `<a class="button-link" href="${esc(state.permissions.consentUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Grant admin consent (opens in a new tab)">Grant admin consent</a>`
      : '';
  return `<section class="panel" id="permissions-panel"><div class="panel-heading"><h2>Intune permissions</h2><div class="actions">${consent}${currentUser.role !== 'viewer' ? button('Check permissions', 'permissions-check') : ''}</div></div>${permissionsMarkup(state.permissions)}</section>`;
}
async function permissionsForm() {
  if (!state.tenant.directoryId)
    throw Error('Connect this customer to check its Intune permissions.');
  const scope = tenantId;
  modal(
    `<section class="permissions-dialog"><h2>Intune permissions</h2><p class="muted">${esc(state.tenant.name)}</p><div id="permissions-dialog-body">${permissionsMarkup(state.permissions)}</div><p id="permissions-dialog-error" class="error-text" role="alert" hidden></p><div class="dialog-footer">${state.permissions?.consentUrl && currentUser.role !== 'viewer' ? `<a class="button-link" href="${esc(state.permissions.consentUrl)}" target="_blank" rel="noopener noreferrer" aria-label="Grant admin consent (opens in a new tab)">Grant admin consent</a>` : ''}${currentUser.role !== 'viewer' ? '<button type="button" id="permissions-dialog-check" class="primary">Check again</button>' : ''}<button type="button" id="permissions-dialog-close">Close</button></div></section>`,
    { wide: true },
  );
  $('#permissions-dialog-close').onclick = closeModal;
  const check = $('#permissions-dialog-check');
  if (!check) return;
  check.onclick = async () => {
    check.disabled = true;
    check.textContent = 'Checking…';
    $('#permissions-dialog-error').hidden = true;
    try {
      const view = /** @type {BrowserPermissions} */ (
        await api(`/tenants/${scope}/permissions/check`, 'POST', {})
      );
      if (scope !== tenantId || !check.isConnected) return;
      state.permissions = view;
      $('#permissions-dialog-body').innerHTML = permissionsMarkup(view);
      refreshAttention();
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (check.isConnected) {
        $('#permissions-dialog-error').textContent = error.message;
        $('#permissions-dialog-error').hidden = false;
      }
    } finally {
      if (check.isConnected) {
        check.disabled = false;
        check.textContent = 'Check again';
      }
    }
  };
}
async function refreshAttention({ renderAfter = false } = {}) {
  const reading = await readCustomerAttention(tenantId);
  applyCustomerAttention(reading);
  if (renderAfter && reading.scope === tenantId) render();
}
function statusAutomationForm() {
  const s = /** @type {BrowserStatusAutomation & {maxApps?: number}} */ (state.statusAutomation),
    scope = tenantId,
    directoryId = state.tenant.directoryId;
  modal(
    `<h2>Automatic status updates</h2><form id="status-automation-form"><label class="check-row"><input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''}>Collect installation status, assignments and installed software automatically</label><label>How often<select name="intervalHours">${[
      [6, 'Every 6 hours'],
      [12, 'Every 12 hours'],
      [24, 'Every day'],
      [48, 'Every 2 days'],
    ]
      .map(
        ([v, t]) => `<option value="${v}" ${s.intervalHours === v ? 'selected' : ''}>${t}</option>`,
      )
      .join(
        '',
      )}</select></label><label>Maximum apps to report<input type="number" name="maxApps" min="1" max="500" step="1" value="${esc(s.maxApps ?? 100)}" required></label><p class="muted">Each collection creates Intune report exports. It doesn’t change apps or assignments.</p><p id="status-automation-error" class="error-text" role="alert" hidden></p><div class="dialog-footer"><button type="button" id="status-automation-cancel">Cancel</button><button class="primary">Save</button></div></form>`,
  );
  $('#status-automation-cancel').onclick = closeModal;
  $('#status-automation-form').onsubmit = async (e) => {
    e.preventDefault();
    const form = /** @type {BrowserForm} */ (e.target),
      submit = /** @type {HTMLElement} */ (form.querySelector('.primary'));
    /** @type {HTMLButtonElement} */ (submit).disabled = true;
    try {
      const stillCurrent = modalCheckpoint();
      await api(`/tenants/${scope}/status-automation`, 'PUT', {
        enabled: form.enabled.checked,
        intervalHours: Number(form.intervalHours.value),
        maxApps: Number(new FormData(form).get('maxApps')),
        expectedDirectoryId: directoryId,
      });
      if (scope !== tenantId) return;
      if (stillCurrent()) closeModal();
      await refresh();
      toast(
        form.enabled.checked
          ? 'Automatic status updates saved.'
          : 'Automatic status updates turned off.',
        false,
        scope,
      );
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      reportRefusal(form, '#status-automation-error', error.message, scope);
      if (!form.isConnected) return;
      $('#status-automation-error').hidden = false;
      /** @type {HTMLButtonElement} */ (submit).disabled = false;
    }
  };
}
async function handlePermissionActions(action) {
  if (action === 'permissions-open') {
    await permissionsForm();
    return true;
  }
  if (action === 'permissions-check') {
    const scope = tenantId;
    state.permissions = await api(`/tenants/${scope}/permissions/check`, 'POST', {});
    if (scope !== tenantId) return true;
    await refresh();
    const { error } = state.permissions;
    toast(
      error ? 'Permission check failed: ' + error : permissionCheckSummary(state.permissions),
      !!error,
      scope,
    );
    return true;
  }
  if (action === 'status-automation-edit') {
    statusAutomationForm();
    return true;
  }
  return false;
}
