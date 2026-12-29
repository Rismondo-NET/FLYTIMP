/** @param {BrowserRecipe} r @returns {string} */
const profileLabel = (r) =>
  r?.profileName && r.profileName !== 'Default' ? r.profileName : r?.name || 'Application';
const profileSelection = () => localStorage.getItem('factory-profile:' + tenantId) || '';
function profilePicker() {
  return `<label>Deployment profile<select id="profile-select"><option value="">All profiles</option>${state.recipe.map((r) => `<option value="${esc(r.id)}" ${profileSelection() === r.id ? 'selected' : ''}>${esc(profileLabel(r))} · ${esc(r.architecture)} · ${esc(r.profileName === 'Default' ? 'Default' : r.name)}</option>`).join('')}</select></label>`;
}
function bindProfiles() {
  $('#profile-select')?.addEventListener('change', (e) => {
    localStorage.setItem(
      'factory-profile:' + tenantId,
      /** @type {HTMLInputElement} */ (e.target).value,
    );
    render();
  });
}
const profilePackageKeys = [
  'companyName',
  'logPath',
  'msiLogPath',
  'cachePath',
  'logMaxHistory',
  'logMaxSize',
  'minimumWindowsRelease',
  'compressLogs',
];
/** @param {BrowserRecipe} r */
function profileFields(r) {
  const settings = { ...state.tenant.settings, ...r.profileSettings },
    own = r.profileSettings || {},
    advanced = profilePackageKeys.some((key) => Object.hasOwn(own, key));
  const mode = (key, label, fallback) =>
    `<label>${label}<select name="profile-${key}"><option value="">Inherit customer (${esc(fallback)})</option>${['Silent', 'Auto', 'Interactive', 'NonInteractive'].map((value) => `<option value="${value}" ${own[key] === value ? 'selected' : ''}>${value}</option>`).join('')}</select></label>`;
  return `<label>Deployment profile name<input name="profileName" value="${esc(r.profileName || 'Default')}" maxlength="100" required><small>Use a distinct name such as Chrome Standard or Chrome Restricted. Source identity stays separate.</small></label><section class="profile-deployment-modes"><h3>PSADT deployment experience</h3><p class="muted">Applies to this application profile. Branding follows ${esc(state.tenant.name)}. Rebuild packages to apply changes.</p><div class="field-grid">${mode('deployMode', 'Install UI mode', state.tenant.settings.deployMode || 'Silent')}${mode('uninstallDeployMode', 'Uninstall UI mode', state.tenant.settings.uninstallDeployMode || (r.runningApp?.enabled && r.runningApp?.uninstall?.behavior === 'prompt' ? 'Auto · running-app policy' : 'Silent · running-app policy'))}</div><p class="muted">Silent hides dialogs. Interactive requires an available user session and fails when nobody is logged on. Auto lets PSADT choose for the current session; NonInteractive suppresses user interaction.</p></section><details><summary>Advanced profile package settings</summary><label><input type="checkbox" name="overrideProfileSettings" ${advanced ? 'checked' : ''}>Override other customer package settings for this profile</label><p class="muted">Install and uninstall UI modes above work independently. Signing and branding remain customer settings.</p><fieldset class="profile-package-options" ${advanced ? '' : 'disabled'}><legend class="visually-hidden">Other profile package settings</legend><div class="field-grid">${['companyName', 'logPath', 'msiLogPath', 'cachePath', 'logMaxHistory', 'logMaxSize'].map((k) => `<label>${esc({ companyName: 'Company name', logPath: 'PSADT log path', msiLogPath: 'MSI log path', cachePath: 'Cache path', logMaxHistory: 'Log history', logMaxSize: 'Log size (MB)' }[k])}<input name="profile-${k}" value="${esc(settings[k])}" ${k.startsWith('logMax') ? 'type="number" min="1" max="100"' : ''}></label>`).join('')}<label>Minimum Windows release<select name="profile-minimumWindowsRelease">${['W10_22H2', 'W11_21H2', 'W11_22H2'].map((v) => `<option ${settings.minimumWindowsRelease === v ? 'selected' : ''}>${v}</option>`).join('')}</select></label><label><input type="checkbox" name="profile-compressLogs" ${settings.compressLogs ? 'checked' : ''}>Compress logs</label></div></fieldset></details>`;
}
function bindProfileFields(form) {
  const control = form?.elements.overrideProfileSettings;
  if (control)
    control.onchange = () => {
      /** @type {HTMLFieldSetElement} */ (form.querySelector('.profile-package-options')).disabled =
        !control.checked;
    };
}
function readProfileFields(form, data, base = {}) {
  const enabled = form.elements.overrideProfileSettings?.checked,
    settings = { ...base.profileSettings },
    existing = base.profileSettings || {},
    hadAdvanced = profilePackageKeys.some((key) => Object.hasOwn(existing, key));
  for (const key of profilePackageKeys) {
    delete settings[key];
    if (enabled) {
      const value =
        key === 'compressLogs'
          ? form.elements['profile-' + key].checked
          : key.startsWith('logMax')
            ? Number(form.elements['profile-' + key].value)
            : form.elements['profile-' + key].value;
      if (!hadAdvanced || Object.hasOwn(existing, key) || value !== state.tenant.settings[key])
        settings[key] = value;
    }
  }
  for (const key of ['deployMode', 'uninstallDeployMode']) {
    const value = form.elements['profile-' + key].value;
    delete settings[key];
    if (value) settings[key] = value;
  }
  delete settings.psadtBranding;
  data.profileSettings = Object.keys(settings).length ? settings : null;
  for (const key of Object.keys(data)) if (key.startsWith('profile-')) delete data[key];
  delete data.overrideProfileSettings;
}
async function profileForm(id, clone) {
  const r = state.recipe.find((x) => x.id === id),
    scope = tenantId;
  modal(
    `<h2>${clone ? 'Clone deployment profile' : 'Rename deployment profile'}</h2><p>${esc(r.name)} · ${esc(r.architecture)}</p><p>${clone ? 'Copies scripts and package settings. Automation starts disabled; publications, assignments, links and rollout history stay with the original profile.' : 'Keeps this profile’s history and configuration. New uploads use the new name; existing Intune app names stay as published.'}</p><form id="profile-form"><label>Profile name<input name="profileName" maxlength="100" value="${esc(clone ? profileLabel(r) + ' Copy' : r.profileName)}" required></label><div role="alert" id="profile-error" class="error-text"></div><div class="dialog-footer"><button type="button" id="profile-form-cancel">Cancel</button><button class="primary" type="submit">${clone ? 'Clone profile' : 'Rename profile'}</button></div></form>`,
  );
  $('#profile-form-cancel').onclick = closeModal;
  $('#profile-form').onsubmit = async (e) => {
    e.preventDefault();
    const submit = /** @type {HTMLButtonElement} */ (
      /** @type {BrowserForm} */ (e.target).querySelector('button[type=submit]')
    );
    submit.disabled = true;
    const stillCurrent = modalCheckpoint();
    try {
      const saved = await api(
        `/tenants/${scope}/recipes/${id}/${clone ? 'clone' : 'profile'}`,
        clone ? 'POST' : 'PUT',
        { profileName: /** @type {BrowserForm} */ (e.target).profileName.value },
      );
      localStorage.setItem('factory-profile:' + scope, saved.id);
      const active = stillCurrent();
      if (active) closeModal();
      // A dialog opened meanwhile keeps its own pending request.
      const closed = active ? modalCheckpoint(true) : () => false;
      await refresh();
      if (clone && closed() && scope === tenantId) {
        await applicationForm(saved.id);
        return;
      }
      toast(clone ? 'Profile created.' : 'Profile renamed.', false, scope);
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (stillCurrent()) $('#profile-error').textContent = error.message;
      else toast(error.message, true, scope);
    } finally {
      submit.disabled = false;
    }
  };
}
async function showProfileTargeting(id) {
  const pending = modalCheckpoint(true);
  const result = await scoped(`/recipes/${id}/targeting-preview`, 'POST', { targets: [] });
  if (!pending()) return;
  modal(
    `<h2>Profile targeting review</h2>${profileWarningMarkup(result)}<p>${esc(result.limitation)}</p><div class="dialog-footer"><button type="button" id="profile-targeting-done">Done</button></div>`,
  );
  $('#profile-targeting-done').onclick = closeModal;
}
function profileWarningMarkup(result) {
  return result.warnings.length
    ? `<div class="notice" role="alert">${result.warnings.map((w) => `<p><strong>${esc(w.profileName)}</strong>: ${esc(w.message)}</p>`).join('')}</div>`
    : '<p>No known overlapping targets found.</p>';
}
function bindTargetingPreview(form, recipeId, collect) {
  if (!state.recipe.some((r) => r.id === recipeId)) return;
  const area = document.createElement('div');
  area.setAttribute('aria-live', 'polite');
  if (/** @type {HTMLElement} */ (form.querySelector('#direct-choices')))
    /** @type {HTMLElement} */ (form.querySelector('#direct-choices')).append(area);
  else if (form.id === 'ring-form') {
    area.className = 'ring-targeting-preview';
    form.querySelector('#ring-editor').before(area);
  } else /** @type {HTMLElement} */ (form.querySelector('.dialog-footer')).before(area);
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'Check profile targeting';
  area.append(button);
  const output = document.createElement('div');
  area.append(output);
  button.onclick = () =>
    perform(async () => {
      button.disabled = true;
      try {
        const result = await scoped(`/recipes/${recipeId}/targeting-preview`, 'POST', {
          targets: collect(),
        });
        output.innerHTML =
          profileWarningMarkup(result) + `<p class="muted">${esc(result.limitation)}</p>`;
      } finally {
        button.disabled = false;
      }
    });
  const peers = state.recipe.filter(
    (r) =>
      r.id !== recipeId &&
      r.applicationId === state.recipe.find((r) => r.id === recipeId)?.applicationId,
  );
  if (peers.length)
    output.textContent =
      'Other configurations use this source. Check profile targeting before assigning; the same device may receive competing settings.';
}
