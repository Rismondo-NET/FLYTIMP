// Shared structured recovery vocabulary. Never infer a context code from error text.
/** @type {Readonly<Record<string, BrowserRecoveryInfo>>} */
const installationContextErrors = Object.freeze({
  USER_INSTALLATIONS_DISABLED: {
    title: 'User installations disabled',
    explanation: 'This destination does not currently allow user installations.',
    action: 'policy',
  },
  INSTALL_CONTEXT_POLICY_CHANGED: {
    title: 'Policy changed',
    explanation: 'Policy changed. Reload.',
    action: 'policy',
  },
  INSTALL_CONTEXT_IMMUTABLE: {
    title: 'Installation context is locked',
    explanation:
      'This profile already has build or deployment history. Clone it to choose another context.',
    action: 'clone',
  },
  INSTALL_CONTEXT_CHANGED: {
    title: 'Installation context changed',
    explanation:
      'The saved profile and queued package use different contexts. Review the profile before building again.',
    action: 'recipe',
  },
  INSTALL_CONTEXT_CONTRADICTION: {
    title: 'Conflicting installation settings',
    explanation: 'The installer settings contradict the profile’s installation context.',
    action: 'recipe',
  },
  INSTALL_CONTEXT_MISMATCH: {
    title: 'Installation context mismatch',
    explanation: 'The live app does not confirm the expected installation context.',
    action: 'reread',
  },
  LIVE_CONTEXT_UNKNOWN: {
    title: 'Installation context is unknown',
    explanation: 'Updates are blocked until a full app read verifies its installation context.',
    action: 'reread',
  },
  INSTALL_CONTEXT_UNSUPPORTED_RELATIONSHIP: {
    title: 'Unsupported app relationship',
    explanation: 'Related apps must use the same installation context.',
    action: 'recipe',
  },
  INSTALL_CONTEXT_UNSUPPORTED_PROVISIONING: {
    title: 'Unsupported user provisioning',
    explanation: 'This source uses device provisioning and cannot install for the current user.',
    action: 'variants',
  },
  NO_COMPATIBLE_VARIANT: {
    title: 'No compatible installer',
    explanation: 'Choose a source variant that supports this installation context.',
    action: 'variants',
  },
  MSI_SCOPE_MISMATCH: {
    title: 'MSI scope mismatch',
    explanation: 'The resolved MSI scope contradicts the profile’s installation context.',
    action: 'recipe',
  },
  USER_CONTEXT_MSI_NOT_PER_USER: {
    title: 'MSI has per-user installation blockers',
    explanation:
      'Static MSI checks found operations that a standard user cannot complete. Review the listed rules and counts. Use All users (SYSTEM) or a different MSI.',
    action: 'recipe',
  },
  USER_CONTEXT_EXE_REQUIRES_ADMIN: {
    title: 'Installer requires administrator rights',
    explanation:
      'The EXE manifest requires administrator rights. Intune elevates user installs only for local administrators; a standard user cannot elevate. Use All users (SYSTEM) or a different installer.',
    action: 'recipe',
  },
  USER_CONTEXT_UNSUPPORTED_OPTION: {
    title: 'Option unavailable for current user',
    explanation: 'This profile includes settings that require installation for all users.',
    action: 'recipe',
  },
  PSADT_TEMPLATE_INCOMPATIBLE: {
    title: 'Toolkit template incompatible',
    explanation:
      'The configured toolkit template cannot run this installation plan. A compatible template is required.',
    action: null,
  },
  USER_CONTEXT_ELEVATED_UNINSTALL_REFUSED: {
    title: 'Elevated user uninstall refused',
    explanation: 'Run this user installation’s uninstall in the owning user’s unelevated session.',
    action: null,
  },
});
/** @param {BrowserInstallationError} value @returns {BrowserRecoveryInfo | null} */
function installationContextError(value) {
  return Object.hasOwn(installationContextErrors, value?.code)
    ? installationContextErrors[value.code]
    : null;
}
/** @param {BrowserInstallationError} value */
function installationContextDetails(value) {
  const d = value?.details || {},
    facts = [];
  if (d.expected !== undefined || d.expectedContext !== undefined)
    facts.push(['Expected context', d.expected ?? d.expectedContext]);
  if (d.live !== undefined || d.liveContext !== undefined || d.actual !== undefined)
    facts.push(['Live context', d.live ?? d.liveContext ?? d.actual]);
  return facts.length
    ? `<dl class="package-facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`
    : '';
}
/** @param {BrowserInstallationError} value @param {BrowserContextOptions} [options] */
function installationContextRecoveryAction(value, { recipeId, appId } = {}) {
  const info = installationContextError(value);
  if (!info) return null;
  const recipe = state.recipe?.find((r) => r.id === recipeId),
    action = info.action;
  const allowed =
    currentUser.role !== 'viewer' &&
    (action === 'policy' ? currentUser.role === 'admin' : action === 'reread' ? !!appId : !!recipe);
  const labels = {
    policy: 'Open policy',
    clone: 'Clone as new profile',
    recipe: 'Open recipe',
    variants: 'Inspect variants',
    reread: 'Reread app',
  };
  const canInspect =
    action !== 'variants' || ['evergreen', 'winget'].includes(recipe?.source || 'evergreen');
  return action && allowed && canInspect ? { action, label: labels[action] } : null;
}
/** @param {BrowserInstallationError} value @param {BrowserContextOptions} [options] */
function installationContextRecovery(value, { recipeId, appId } = {}) {
  if (value.code === 'PACKAGE_FORMAT_CHANGED') {
    const allowed = currentUser.role !== 'viewer' && state.recipe?.some((r) => r.id === recipeId);
    return `<section class="context-error"><h3>Package format needs your decision</h3>${value.message ? `<p>${esc(value.message)}</p>` : ''}${sourcePackageFormatActions(value, allowed)}</section>`;
  }
  const info = installationContextError(value);
  if (!info) return '';
  const recovery = installationContextRecoveryAction(value, { recipeId, appId });
  const allowed = currentUser.role !== 'viewer' && state.recipe?.some((r) => r.id === recipeId);
  const familyActions =
    value.code === 'NO_COMPATIBLE_VARIANT' && allowed
      ? (value.details?.alternatives || [])
          .map(
            (v) =>
              `<button type="button" data-family-key="${esc(v.key)}">Switch this profile to ${esc((v.type || v.installerType).toUpperCase())} (${esc(v.scope)})</button>`,
          )
          .join('')
      : '';
  return `<section class="context-error"><h3>${esc(info.title)}</h3><p>${esc(info.explanation)}</p>${installationContextDetails(value)}${value.details?.deniedDestinations?.length ? `<details><summary>${value.details.deniedDestinations.length} denied destinations</summary>${value.details.deniedDestinations.map((d) => `<p><span class="context-id">${esc(d.tenantId)}</span> · ${esc(d.reason)}</p>`).join('')}</details>` : ''}${familyActions}${recovery ? `<button type="button" id="context-recovery" class="primary" data-context-action="${recovery.action}">${recovery.label}</button>` : ''}</section>`;
}
/** @param {BrowserInstallationError} value */
function sourcePackageFormatActions(value, allowed, compact = false) {
  if (!allowed) return '';
  const { replacementFormat, replacementType, replacementUri } = value.details || {};
  const create =
    replacementType || replacementUri || replacementFormat
      ? `<button type="button" id="package-format-create"${compact ? ' class="primary"' : ''} data-type="${esc(replacementType || '')}" data-format="${esc(replacementFormat || '')}" data-uri="${esc(replacementUri || '')}">${compact ? 'Create profile for this installer' : 'Create profile from this variant'}</button>`
      : '';
  return create + '<button type="button" id="package-format-remove">Remove this profile</button>';
}
/** @param {BrowserContextOptions} [options] */
function bindInstallationContextRecovery({ recipeId, appId, scope = tenantId } = {}) {
  const create = /** @type {HTMLButtonElement | null} */ ($('#package-format-create'));
  if (create)
    create.onclick = () =>
      perform(() => {
        if (scope !== tenantId) return;
        const recipe = state.recipe.find((r) => r.id === recipeId);
        if (!recipe || currentUser.role === 'viewer') return;
        const { format, type, uri } = create.dataset;
        const packageFormat = format === 'bundle' || format === 'standalone' ? format : undefined;
        const label =
          packageFormat === 'bundle'
            ? 'Bundle'
            : packageFormat === 'standalone'
              ? 'Standalone'
              : type?.toUpperCase() || 'New installer';
        const name = `${(recipe.profileName === 'Default' ? recipe.name : recipe.profileName || recipe.name).slice(0, 85)} · ${label}`;
        if (recipe.source === 'winget' || recipe.source === 'evergreen')
          return inspectSource(
            recipe.source +
              ':' +
              (recipe.source === 'winget' ? recipe.wingetId : recipe.evergreenName),
            recipe.architecture,
            recipe.installContext || 'system',
            null,
            { packageFormat, type, uri, profileName: name },
          );
        return applicationForm(
          null,
          {
            ...recipe,
            profileName: name,
            filters: { ...recipe.filters, packageFormat },
            ...(recipe.source === 'manual' && type ? { manualType: type } : {}),
            ...(recipe.source === 'manual' && uri ? { manualUrl: uri } : {}),
          },
          'customer',
        );
      });
  const removal = /** @type {HTMLButtonElement | null} */ ($('#package-format-remove'));
  if (removal)
    removal.onclick = () =>
      perform(() => {
        if (scope === tenantId && currentUser.role !== 'viewer')
          return managementRemovalForm('application', recipeId);
      });
  document.querySelectorAll('[data-family-key]').forEach((node) => {
    const button = /** @type {HTMLButtonElement} */ (node);
    button.onclick = () =>
      perform(() => reviewInstallerFamily(recipeId, button.dataset.familyKey, scope));
  });
  const el = $('#context-recovery');
  if (!el) return;
  el.onclick = () =>
    perform(() =>
      runInstallationContextRecovery(el.dataset.contextAction, { recipeId, appId, scope }),
    );
}
/** @param {string} action @param {BrowserContextOptions} [options] */
function runInstallationContextRecovery(action, { recipeId, appId, scope = tenantId } = {}) {
  if (scope !== tenantId) return;
  const recipe = state.recipe?.find((r) => r.id === recipeId);
  switch (action) {
    case 'policy':
      return installationContextPolicyForm();
    case 'clone':
      return profileForm(recipeId, true);
    case 'recipe':
      return applicationForm(recipeId);
    case 'variants':
      if (recipe)
        return inspectSource(
          (recipe.source || 'evergreen') +
            ':' +
            (recipe.source === 'winget' ? recipe.wingetId : recipe.evergreenName),
          recipe.architecture,
          recipe.installContext || 'system',
        );
      break;
    case 'reread':
      return deploymentForm(appId);
  }
}
async function reviewInstallerFamily(recipeId, variantKey, scope = tenantId) {
  const pending = modalCheckpoint(true);
  if (scope !== tenantId) return;
  const review = await scoped(`/recipes/${recipeId}/installer-family/review`, 'POST', {
    variantKey,
  });
  if (scope !== tenantId) return;
  if (!pending()) return;
  const labels = {
    installerType: 'Installer type',
    installArgs: 'Install arguments',
    archiveInstaller: 'Installer inside ZIP',
    detection: 'Detection',
    uninstall: 'Uninstall method',
    uninstallArgs: 'Uninstall arguments',
  };
  modal(
    `<h2>Review installer-family switch</h2><table><thead><tr><th>Setting</th><th>Current</th><th>New</th></tr></thead><tbody>${Object.entries(
      labels,
    )
      .map(
        ([key, label]) =>
          `<tr><th>${label}</th><td>${esc(review.before[key] || 'None')}</td><td>${esc(review.after[key] || 'None')}</td></tr>`,
      )
      .join(
        '',
      )}</tbody></table><p>${esc(review.deviceEffect)}</p><p>Installation context: ${esc(installationContextLabel(state.recipe.find((r) => r.id === recipeId)?.installContext || 'system'))}.</p><div class="dialog-footer"><button id="family-confirm" class="primary">Confirm installer-family switch</button><button id="family-cancel">Cancel</button></div>`,
    { wide: true },
  );
  $('#family-cancel').onclick = () => $('#modal').close();
  $('#family-confirm').onclick = () =>
    perform(async () => {
      if (scope !== tenantId) return;
      const ownsDialog = modalCheckpoint();
      await scoped(`/recipes/${recipeId}/installer-family/confirm`, 'POST', {
        variantKey,
        reviewToken: review.reviewToken,
      });
      if (ownsDialog()) $('#modal').close();
      else toast('Installer family saved.', false, scope);
      await refresh();
    });
}
function installationContextSettings() {
  return currentUser.role === 'admin'
    ? '<section class="panel"><h2>Installation context</h2><p>Control where profiles can install for the current user.</p><button data-action="installation-context-policy">Manage policy</button></section>'
    : '';
}
function installationContextCapabilityMarkup(capability) {
  return `<p class="context-capability" role="status">Current user profiles: <strong>${capability.enabled ? 'Enabled' : 'Disabled'}</strong> · ${esc(capability.reason)}</p>`;
}
function installationContextPolicyRows(policy, customers) {
  return (
    policy.enabledCustomers
      .map((entry, i) => {
        const customer = customers.find((c) => c.id === entry.tenantId),
          stale = !customer
            ? 'Customer removed'
            : customer.directoryId !== entry.directoryId
              ? 'Directory changed'
              : null;
        return `<div class="context-policy-row"><div class="context-customer"><strong>${esc(customer?.name || entry.tenantId)}</strong> <span class="context-id">${esc(entry.directoryId)}</span>${stale ? `<small class="error-text">${stale} — this entry no longer enables user installations.</small>` : ''}</div><button type="button" data-context-remove="${i}">Remove</button></div>`;
      })
      .join('') || '<p>No customers enabled.</p>'
  );
}
async function installationContextPolicyForm() {
  const pending = modalCheckpoint(true);
  if (currentUser.role !== 'admin') return;
  const scope = tenantId,
    [record, customers] = await Promise.all([api('/installation-context/policy'), api('/tenants')]);
  if (scope !== tenantId) return;
  if (!pending()) return;
  const policy = structuredClone(record.policy);
  modal(
    `<h2>Installation-context policy</h2><p>Allow current-user installation profiles for selected destinations.</p><form id="context-policy-form"><div class="field-grid"><label><input type="checkbox" name="platform" ${policy.userInstallationsEnabled ? 'checked' : ''}>Enable user installations on this platform</label><label><input type="checkbox" name="local" ${policy.localPackagingEnabled ? 'checked' : ''}>Enable local user packaging</label></div><h3>Enabled customers</h3><div id="context-policy-rows"></div><label>Add a connected customer<select id="context-policy-customer"></select></label><p id="context-policy-error" class="error-text" role="alert"></p><button id="context-policy-reload" type="button" hidden>Reload</button><footer class="dialog-footer"><button id="context-policy-cancel" type="button">Cancel</button><button class="primary" type="submit">Save policy</button></footer></form>`,
    { wide: true },
  );
  const form = $('#context-policy-form'),
    error = $('#context-policy-error'),
    reload = $('#context-policy-reload'),
    picker = $('#context-policy-customer');
  const alive = () => form.isConnected && scope === tenantId;
  const draw = () => {
    $('#context-policy-rows').innerHTML = installationContextPolicyRows(policy, customers);
    picker.innerHTML =
      '<option value="">Choose customer…</option>' +
      customers
        .filter(
          (c) =>
            c.id !== 'local' &&
            c.connectionStatus === 'connected' &&
            c.directoryId &&
            !policy.enabledCustomers.some((e) => e.tenantId === c.id),
        )
        .map((c) => `<option value="${esc(c.id)}">${esc(c.name)} · ${esc(c.directoryId)}</option>`)
        .join('');
    /** @type {NodeListOf<HTMLButtonElement>} */ (
      form.querySelectorAll('[data-context-remove]')
    ).forEach(
      (b) =>
        (b.onclick = () => {
          policy.enabledCustomers.splice(Number(b.dataset.contextRemove), 1);
          markModalEdited();
          draw();
        }),
    );
  };
  draw();
  picker.onchange = () => {
    const customer = customers.find((c) => c.id === picker.value);
    if (customer) {
      policy.enabledCustomers.push({ tenantId: customer.id, directoryId: customer.directoryId });
      draw();
    }
  };
  $('#context-policy-cancel').onclick = closeModal;
  reload.onclick = () => perform(() => installationContextPolicyForm());
  form.onsubmit = async (event) => {
    event.preventDefault();
    const save = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]'));
    if (save.disabled) return;
    save.disabled = true;
    error.textContent = '';
    try {
      await api('/installation-context/policy', 'PUT', {
        ...policy,
        userInstallationsEnabled: form.elements.platform.checked,
        localPackagingEnabled: form.elements.local.checked,
      });
      if (alive()) {
        closeModal();
        toast('Installation-context policy saved.', false, true);
      }
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (alive()) {
        const conflict = e.code === 'INSTALL_CONTEXT_POLICY_CHANGED';
        error.textContent = conflict ? 'Policy changed. Reload.' : e.message;
        reload.hidden = !conflict;
        save.hidden = conflict;
      }
    } finally {
      if (alive()) save.disabled = false;
    }
  };
}
function installationContextLocked(id, records = state) {
  return (
    !!id &&
    (['build', 'publication', 'deploymentLink'].some((k) =>
      (records[k] || []).some((r) => r.recipeId === id),
    ) ||
      (records.inventory?.apps || []).some((a) => a.recipeId === id))
  );
}
/** @param {BrowserRecipe} recipe @param {BrowserContextFieldOptions} [options] */
function installationContextFields(
  recipe,
  { id, capability, locked = installationContextLocked(id) } = {},
) {
  const context = recipe.installContext || 'system';
  return `<section data-recipe-context><label>Installation context${locked ? `<input value="${context === 'user' ? 'Current user' : 'All users (SYSTEM)'}" readonly aria-readonly="true"><input type="hidden" name="installContext" value="${context}">` : `<select name="installContext"><option value="system" ${context === 'system' ? 'selected' : ''}>All users (SYSTEM)</option><option value="user" ${context === 'user' ? 'selected' : ''} ${capability?.enabled ? '' : 'disabled'}>Current user</option></select>`}</label>${locked ? '<p>This profile has build or deployment history. <button type="button" id="context-clone">Clone as new profile</button></p>' : !capability?.enabled ? `<p class="muted">${esc(capability?.reason || 'User installation capability unavailable')}</p>` : ''}<p id="context-source-reason" class="context-options-note" hidden>MSP and script-only sources require All users (SYSTEM). Choose an MSI or EXE installer, or an MSIX/APPX package or bundle, for Current user.</p></section>`;
}
/** @param {BrowserForm} form @param {BrowserRecipe} base @param {BrowserContextFieldOptions} [options] */
function bindRecipeInstallationContext(form, base, { id, shortcutProfiles = [], sourceType } = {}) {
  form.contextController?.abort();
  const controller = new AbortController();
  form.contextController = controller;
  const field = (name) =>
      /** @type {HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement} */ (
        form.elements.namedItem(name)
      ),
    disabled = new Map();
  function restrict(node, blocked, reason) {
    if (!node) return;
    const section = node.tagName === 'DETAILS';
    let note = section
      ? /** @type {HTMLElement} */ (node.querySelector(':scope > .context-options-note'))
      : node.nextElementSibling;
    if (!note?.classList.contains('context-options-note')) {
      note = document.createElement('p');
      note.className = 'context-options-note';
      note.textContent = reason;
      note.hidden = true;
      if (section) /** @type {HTMLElement} */ (node.querySelector('summary')).after(note);
      else node.after(note);
    }
    note.hidden = !blocked;
    for (const control of node.matches('input,select,textarea')
      ? [node]
      : /** @type {NodeListOf<HTMLElement>} */ (
          node.querySelectorAll('input,select,textarea,button')
        )) {
      if (blocked) {
        if (!disabled.has(control)) disabled.set(control, control.disabled);
        control.disabled = true;
      } else if (disabled.has(control)) {
        control.disabled = disabled.get(control);
        disabled.delete(control);
      }
    }
  }
  const update = () => {
    const user = /** @type {HTMLInputElement} */ (field('installContext')).value === 'user';
    restrict(
      /** @type {HTMLDetailsElement} */ (
        /** @type {HTMLElement} */ (field('runningAppEnabled'))?.closest('details')
      ),
      user,
      'Running-app handling requires SYSTEM for process control across user sessions.',
    );
    restrict(
      /** @type {HTMLElement} */ (
        /** @type {HTMLElement} */ (field('desktopShortcutTargets'))?.closest('label')
      ),
      user,
      'File-based desktop-shortcut cleanup and shortcut targets are unavailable for Current user. Documented installer switches can still suppress shortcuts.',
    );
    const identity =
        /** @type {HTMLInputElement} */ (field('source')).value +
        ':' +
        (field('source').value === 'winget'
          ? /** @type {HTMLInputElement} */ (field('wingetId')).value
          : /** @type {HTMLInputElement} */ (field('evergreenName')).value),
      native = shortcutProfiles.find((p) =>
        p.ids.some((v) => v.toLowerCase() === identity.toLowerCase()),
      );
    const nativeShortcut =
      /** @type {HTMLInputElement} */ (field('desktopShortcutMSIArgs'))?.value.trim() ||
      /** @type {HTMLInputElement} */ (field('desktopShortcutEXEArgs'))?.value.trim() ||
      native?.msi ||
      native?.exe;
    restrict(
      /** @type {HTMLElement} */ (
        /** @type {HTMLElement} */ (field('suppressDesktopShortcut'))?.closest('label')
      ),
      user && !nativeShortcut,
      'Shortcut suppression would need file cleanup. Supply a documented installer switch to use it for Current user.',
    );
    const el = form.elements,
      choice = el['updater-policy']?.value || '',
      policy =
        choice === '@custom'
          ? null
          : updaterCatalogue.match(
              {
                source: /** @type {BrowserRecipe['source']} */ (
                  /** @type {HTMLInputElement} */ (field('source')).value
                ),
                evergreenName: /** @type {HTMLInputElement} */ (field('evergreenName')).value,
                wingetId: /** @type {HTMLInputElement} */ (field('wingetId')).value,
                updaterPolicyId: choice || undefined,
              },
              updaterCatalogue.policies,
            );
    let actions = [];
    try {
      actions =
        choice === '@custom'
          ? parseUpdaterActions(el['updater-actions']?.value)
          : [...(policy?.disable || []), ...(policy?.enable || [])];
    } catch {}
    restrict(
      /** @type {HTMLElement} */ (el.updaterControl?.closest('label')),
      user && actions.some((a) => a.type === 'registry'),
      'This updater policy writes machine registry settings and is unavailable for Current user. Preserve the vendor policy or choose installer arguments only.',
    );
    for (const option of /** @type {HTMLSelectElement} */ (field('manualType'))?.options || [])
      if (['msp', 'script'].includes(option.value)) option.disabled = user;
    const type =
      /** @type {HTMLInputElement} */ (field('source')).value === 'manual'
        ? /** @type {HTMLInputElement} */ (field('manualType')).value
        : base.patch
          ? 'msp'
          : sourceType;
    const invalid = user && ['msp', 'script'].includes(type);
    $('#context-source-reason').hidden = !invalid;
    /** @type {HTMLInputElement} */ (field('installContext')).setCustomValidity(
      invalid
        ? 'Choose an MSI or EXE installer, or an MSIX/APPX package or bundle, for Current user.'
        : '',
    );
  };
  form.addEventListener('change', update, { signal: controller.signal });
  form.addEventListener('input', update, { signal: controller.signal });
  $('#context-clone')?.addEventListener('click', () => perform(() => profileForm(id, true)), {
    signal: controller.signal,
  });
  update();
}
function readRecipeInstallationContext(form, data, base) {
  const context = form.elements.namedItem('installContext').value;
  // Keep historical SYSTEM recipes byte-compatible with the optional server field.
  if (context === 'user' || base.installContext) data.installContext = context;
  else delete data.installContext;
  if (context !== 'user') return;
  data.runningApp = { ...data.runningApp, enabled: false };
  data.desktopShortcutTargets = [];
  if (form.elements.namedItem('suppressDesktopShortcut').disabled)
    data.suppressDesktopShortcut = false;
}
function installationContextLabel(value) {
  return value === 'user' ? 'Current user' : value === 'system' ? 'All users (SYSTEM)' : 'Unknown';
}
function contextPropertyValues(values) {
  return (
    Object.entries(values || {})
      .map(
        ([key, entry]) =>
          `${key}: ${entry?.value === null ? 'absent' : (entry?.value ?? 'unknown')} (${entry?.provenance || 'not recorded'})`,
      )
      .join(' · ') || 'Not recorded'
  );
}
/** @param {import('../types/installation-context.js').StaticInstallerBlocker[]} blockers */
function staticInstallerBlockers(blockers = []) {
  return blockers
    .map(
      (b) =>
        b.rule + ' (' + b.count + ')' + ((b.sample || []).length ? ': ' + b.sample.join(', ') : ''),
    )
    .join(' · ');
}
/** @param {import('../types/installation-context.js').MsiScopeScanRow} row */
function staticInstallerScanMarkup(row) {
  const checks = row.static,
    pe = row.peManifest;
  if (!checks && !pe) return '<span class="muted">Not recorded</span>';
  const result = checks ? checks.perUser : pe.level || 'unknown',
    label = checks
      ? result
      : {
          requireAdministrator: 'Admin required',
          highestAvailable: 'Highest available',
          asInvoker: 'As invoker',
          none: 'None',
          unknown: 'Unknown',
        }[result] || result,
    warning = result === 'blocked' || result === 'requireAdministrator',
    detail = checks
      ? [
          staticInstallerBlockers(checks.blockers),
          checks.unrecognizedProperties.length
            ? 'Unrecognized properties: ' + checks.unrecognizedProperties.join(', ')
            : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : result + ' · ' + (pe.source || 'unknown');
  return (
    '<span class="status-chip ' +
    (warning ? 'warning' : 'neutral') +
    '" title="' +
    esc('static · Inspected without running. ' + detail) +
    '">' +
    esc(label) +
    '</span>'
  );
}
/** @param {BrowserBuild} build */
function installationPlanMarkup(build) {
  const plan = build.installationPlan;
  if (!plan)
    return '<section><h3>Installation plan</h3><p>All users (SYSTEM) · Historical build; installation-plan evidence was not recorded.</p></section>';
  const evidence = plan.evidence || [],
    fact = (label, value) =>
      `<div><dt>${esc(label)}</dt><dd>${esc(value ?? 'Not recorded')}</dd></div>`;
  const describe = (e) => {
    if (e.kind === 'sourceDeclaration')
      return `<strong>Source declaration</strong><p>${esc(e.origin || 'Source origin not recorded')} · ${esc(e.scope || 'unknown')} scope</p>`;
    if (e.kind === 'msiInspection')
      return `<strong>MSI inspection</strong> <span class="status-chip neutral">static</span><p>Inspected installer properties and effective command line without running</p><dl class="context-evidence-values">${fact('Authored', contextPropertyValues(e.authored))}${fact('Effective arguments', typeof e.effectiveArguments === 'string' ? e.effectiveArguments : e.effectiveArguments?.value)}${fact('Resolved', contextPropertyValues(e.resolved))}${fact('Resolved scope', e.scope)}</dl>`;
    if (e.kind === 'peManifest')
      return `<strong>PE manifest</strong> <span class="status-chip neutral">static</span><p>Inspected without running.</p><dl class="context-evidence-values">${fact('Execution level', e.level || 'unknown')}${fact('UI access', e.uiAccess ? 'Yes' : 'No')}${fact('Source', e.source || 'unreadable')}</dl>${e.level === 'none' ? '<p class="muted">Windows installer-detection heuristics can still elevate.</p>' : ''}`;
    if (e.kind === 'msiStaticChecks') {
      const properties = e.properties || [];
      return `<strong>MSI static checks</strong> <span class="status-chip neutral">static</span><p>Inspected without running; installation behavior remains unverified.</p><dl class="context-evidence-values">${fact('Per-user structure', e.perUser?.eligible || 'unknown')}${fact('Blockers', staticInstallerBlockers(e.perUser?.blockers) || 'None recorded')}</dl>${e.scanTruncated ? '<p class="muted">Property scan incomplete; results cover only inspected rows.</p>' : ''}${properties.length ? `<details><summary>MSI properties (${properties.length})</summary><dl class="context-evidence-values">${properties.map((p) => fact(p.name, [p.kind, ...(p.evidence || [])].join(' · '))).join('')}</dl></details>` : ''}`;
    }
    if (e.kind === 'custom-hooks-unverified')
      return `<strong>custom-hooks-unverified</strong><p>Origin: profile custom hooks · ${esc((e.hooks || []).join(', '))}. Their installation scope is unverified.</p>`;
    if (e.kind === 'engine-switches-unverified')
      return `<strong>engine-switches-unverified</strong><p>Origin: ${esc(e.engine || plan.engine)} installer switches. Their installation scope is unverified.</p>`;
    return `<strong>${esc(e.kind)}</strong><p>Origin: ${esc(e.origin || 'Not recorded')}</p>`;
  };
  return `<section class="installation-plan"><h3>Installation plan</h3><dl class="package-facts">${fact('Context', installationContextLabel(plan.context))}${fact('Registration scope', plan.registrationScope)}${fact('Variant scope', plan.variant?.scope || 'unknown')}</dl><p>Plan hash <span class="context-id">${esc(build.installationPlanHash || 'Not recorded')}</span></p>${evidence.map((e) => `<div class="context-evidence">${describe(e)}</div>`).join('')}<details><summary>${evidence.length} raw evidence records</summary><pre class="mono">${esc(JSON.stringify(evidence, null, 2))}</pre></details></section>`;
}
/** @param {import('../types/installation-context.js').MsiScopeScanRow[]} rows */
function msiScanRows(rows, filter = 'all') {
  const selected = rows.filter((r) =>
    filter === 'mismatch'
      ? r.mismatch
      : filter === 'unresolved'
        ? ['unresolved', 'not-evaluated'].includes(r.status)
        : true,
  );
  if (!selected.length)
    return (
      '<p class="notice">The scan found nothing to fix' +
      (filter === 'all' ? '.' : ' in this filter.') +
      '</p>'
    );
  return `<div class="table-wrap context-msi-scan"><table><thead><tr><th>Profile</th><th>Context</th><th>Resolved scope</th><th>Mismatch</th><th>Static check</th><th>Reason</th><th>Reference</th><th>Action</th></tr></thead><tbody>${selected
    .map((r) => {
      const needsAction = r.mismatch || ['unresolved', 'not-evaluated'].includes(r.status),
        profile = `<span class="context-scan-profile" title="${esc(r.name)} · ${esc(r.profileName || 'Default')}">${esc(r.profileName || 'Default')} <span class="muted">· ${esc(r.name)}</span></span>`;
      return `<tr><td>${needsAction ? profile : `<a href="#application/${encodeURIComponent(r.recipeId)}" data-msi-profile="${esc(r.recipeId)}">${profile}</a>`}</td><td>${esc(installationContextLabel(r.installContext))}</td><td>${esc(r.status)}</td><td><span class="status-chip ${r.mismatch ? 'warning' : 'neutral'}">${r.mismatch ? 'Yes' : 'No'}</span></td><td>${staticInstallerScanMarkup(r)}</td><td class="context-scan-reason">${esc(r.reason)}</td><td><details><summary>Evidence</summary><p>Authored: ${esc(contextPropertyValues(r.authored))}</p><p>Arguments: ${esc(r.effectiveArguments?.source || 'not recorded')}</p><p>Resolved: ${esc(contextPropertyValues(r.resolved))}</p></details></td><td>${needsAction ? `<button type="button" class="small" data-msi-profile="${esc(r.recipeId)}">Open profile</button>` : ''}</td></tr>`;
    })
    .join('')}</tbody></table></div>`;
}
async function installationContextMsiScan() {
  const pending = modalCheckpoint(true);
  if (currentUser.role === 'viewer') return;

  const scope = tenantId,
    rows = await scoped('/installation-context/msi-scan');
  if (scope !== tenantId) return;
  if (!pending()) return;
  modal(
    `<h2>MSI installation-scope scan</h2><p>${esc(state.tenant.name)} · Review recorded MSI properties and effective arguments.</p><label>Show<select id="context-scan-filter"><option value="all">All</option><option value="mismatch">Mismatch</option><option value="unresolved">Unresolved</option></select></label><div id="context-scan-rows"></div>`,
    { wide: true },
  );
  const draw = () => {
    const panel = $('#context-scan-rows');
    panel.innerHTML = msiScanRows(rows, $('#context-scan-filter').value);
    /** @type {NodeListOf<HTMLElement>} */ (panel.querySelectorAll('[data-msi-profile]')).forEach(
      (b) =>
        (b.onclick = (e) => {
          e.preventDefault();
          return perform(() => scope === tenantId && applicationForm(b.dataset.msiProfile));
        }),
    );
  };
  $('#context-scan-filter').onchange = draw;
  draw();
}
function inventoryContextMarkup(app) {
  return `<span>${esc(installationContextLabel(app.installContext))}${app.contextVerified === false ? ' · unverified' : ''}</span>`;
}
function otherContextMatchesMarkup(matches) {
  return matches?.length
    ? `<details class="other-context-matches"><summary>Same product, other installation context (${matches.length})</summary><p class="muted">These matches cannot be reused for this context.</p>${matches.map((m) => `<p>${esc(m.name || m.recipeId)} · ${esc(installationContextLabel(m.installContext))}</p>`).join('')}</details>`
    : '';
}
function contextUpdatesBlocked(app) {
  return (
    !!app.recipeId &&
    (app.inventoryOnly ||
      (app.origin === 'Linked existing app' &&
        (!['system', 'user'].includes(app.installContext) || app.contextVerified === false)))
  );
}
function inventoryContextBlockMarkup(app) {
  return contextUpdatesBlocked(app)
    ? `<p class="context-block">Updates are blocked until a full app read verifies this adopted app’s installation context.</p>`
    : '';
}
async function rereadInstallationContext(appId) {
  const scope = tenantId,
    data = await api(`/tenants/${scope}/deployments/${encodeURIComponent(appId)}`);
  if (scope !== tenantId) return;
  // This is a full single-app read; collection observations never establish adoption evidence.
  for (const inventory of [
    state.inventory,
    typeof deploymentInventory !== 'undefined' ? deploymentInventory : null,
  ]) {
    const app = inventory?.apps?.find((a) => a.id === appId);
    if (app)
      Object.assign(app, {
        installContext: data.installContext,
        contextVerified: ['system', 'user'].includes(data.installContext),
        inventoryOnly: !!data.binding?.inventoryOnly,
      });
  }
  render();
  toast(
    data.binding?.inventoryOnly
      ? 'App reread. Its context is still unknown or differs from the profile; updates remain blocked.'
      : 'App installation context reread.',
  );
}
function applicationContextInventory(recipeId) {
  const inventory =
      state.inventory?.directoryId === state.tenant.directoryId ? state.inventory : null,
    apps = (inventory?.apps || []).filter((a) => a.recipeId === recipeId),
    other = (inventory?.apps || []).filter((a) =>
      a.otherContextMatches?.some((m) => m.recipeId === recipeId),
    );
  return apps.length || other.length
    ? `<div class="application-context-facts">${apps.map((a) => `<p><strong>${esc(a.name)}</strong> · ${inventoryContextMarkup(a)}</p>${inventoryContextBlockMarkup(a)}${contextUpdatesBlocked(a) && currentUser.role !== 'viewer' ? button('Reread', 'context-reread', a.id) : ''}`).join('')}${otherContextMatchesMarkup(other.map((a) => ({ name: a.name, installContext: a.installContext })))}</div>`
    : '';
}
function showInstallationContextFailure(error, context = {}) {
  if (!installationContextError(error) || customerLeft(error.about)) return false;
  modal(
    `<h2>Installation context needs attention</h2><p>${esc(error.message)}</p>${installationContextRecovery(error, context)}`,
    { wide: true },
  );
  bindInstallationContextRecovery(context);
  return true;
}
