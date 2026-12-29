function storageSize(bytes) {
  if (!Number.isFinite(bytes)) return 'Not measured';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let unit = 0;
  while (Math.abs(bytes) >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${new Intl.NumberFormat('en-US', { maximumFractionDigits: unit ? 2 : 0 }).format(bytes)} ${units[unit]}`;
}
let showRemovedPackages = false;
function storageAlert() {
  const s = state.storageStatus;
  if (!s) return '';
  const target = s.policy.minFreeGiB * 1024 ** 3;
  if (s.freeBytes < target)
    return `<div class="notice" data-storage-notice role="status"><span><strong>Storage running low</strong> · ${storageSize(s.freeBytes)} available, ${storageSize(target - s.freeBytes)} below the target of ${storageSize(target)}${s.policy.enabled ? '. New packages may not be built until there is room.' : ''}</span>${button('Manage storage', 'storage-open')}</div>`;
  return '';
}
function buildActions(b) {
  const history =
    button('Details', 'build-detail', b.id) + button('Readiness & evidence', 'readiness', b.id);
  if (b.artifactsDeletedAt)
    return `<span class="muted">Local files removed ${date(b.artifactsDeletedAt)}</span>${history}${currentUser.role !== 'viewer' ? button('Build again', 'build', b.recipeId) : ''}`;
  return `<a href="/api/tenants/${esc(tenantId)}/builds/${esc(b.id)}/download">Download</a>${history}${currentUser.role !== 'viewer' ? `${button('Publish', 'publish', b.id, 'small primary')}${button(b.pinned ? 'Unpin' : 'Pin for recovery', 'build-pin', b.id)}${button('Delete local files', 'build-delete', b.id)}` : ''}`;
}
function publicationActions(p) {
  if (p.deletedAt) return `<span class="muted">Deleted from Intune ${date(p.deletedAt)}</span>`;
  if (p.configurationStatus && p.configurationStatus !== 'completed')
    return `<span class="error-text">Configuration ${esc(p.configurationStatus)}: ${esc(failureText(p.configurationError) || 'awaiting confirmation')}</span>${currentUser.role !== 'viewer' ? button('Retry configuration', 'retry-publication-configuration', p.id, 'small primary') : ''}`;
  return `${currentUser.role !== 'viewer' ? `${button('Assign directly', 'assign-direct', p.id, 'small primary')}${button('Use update rings', 'start-rollout', p.id)}${button('Dependencies', 'dependencies', p.id)}${button('Delete from Intune', 'publication-delete', p.id)}` : ''}${button('Install summary', 'report', p.id)}`;
}
async function deleteBuildForm(id) {
  const pending = modalCheckpoint(true);
  const scope = tenantId,
    b = state.build.find((b) => b.id === id),
    preview = await api(`/tenants/${scope}/builds/${id}/deletion`);
  if (!pending()) return;
  modal(
    `<h2>Delete ${esc(b.recipe.name)} ${esc(b.release.version)} files?</h2><p class="muted">${esc(state.tenant.name)} · Local files</p><p>This removes the installer sources, wrapper and Intune package from this customer’s local build. Build history and Intune publications remain. Rebuild to download or publish again.</p><p><strong>${storageSize(preview.reclaimBytes)}</strong> will be reclaimed.${preview.shared ? ' Another build shares these files, so the physical files stay until its copy is also removed.' : ''}</p>${preview.reasons.length ? `<p class="error-text">${preview.reasons.map(esc).join('<br>')}</p>` : ''}<div id="delete-error" role="alert" class="error-text"></div><div class="dialog-footer"><button id="delete-cancel">Cancel</button><button id="delete-confirm" class="danger" ${preview.reasons.length || preview.removed ? 'disabled' : ''}>Delete local files</button></div>`,
  );
  $('#delete-cancel').onclick = closeModal;
  $('#delete-confirm').onclick = async (e) => {
    /** @type {HTMLButtonElement} */ (e.target).disabled = true;
    try {
      const stillCurrent = modalCheckpoint();
      await api(`/tenants/${scope}/builds/${id}/files`, 'DELETE', { revision: preview.revision });
      if (stillCurrent()) closeModal();
      await refresh();
      toast('Local build files removed.', false, scope);
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      reportRefusal(
        /** @type {HTMLButtonElement} */ (e.target),
        '#delete-error',
        error.message,
        scope,
      );
      /** @type {HTMLButtonElement} */ (e.target).disabled = false;
    }
  };
}
async function deleteIntuneForm(resource) {
  const scope = tenantId,
    customer = state.tenant.name,
    directory = state.tenant.directoryId;
  modal(
    `<h2>Delete app from Intune?</h2><p class="muted">${esc(customer)} · Intune</p><p role="status">Loading app details…</p><button id="intune-check-cancel">Cancel</button>`,
  );
  const loading = $('#modal-body h2');
  $('#intune-check-cancel').onclick = closeModal;
  let preview;
  try {
    preview = await api(`/tenants/${scope}${resource}/deletion`);
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (
      loading.isConnected &&
      $('#modal').open &&
      scope === tenantId &&
      directory === state.tenant.directoryId
    ) {
      modal(
        '<h2>Unable to check Intune references</h2><p class="error-text" role="alert">' +
          esc(error.message) +
          '</p><button id="intune-check-retry">Try again</button>',
      );
      $('#intune-check-retry').onclick = () => perform(() => deleteIntuneForm(resource));
    }
    return;
  }
  if (
    !loading.isConnected ||
    !$('#modal').open ||
    scope !== tenantId ||
    directory !== state.tenant.directoryId
  )
    return;
  modal(
    `<h2>${preview.missing ? 'Record deletion of' : 'Delete'} ${esc(preview.name)}${preview.version && !preview.name.includes(preview.version) ? ' ' + esc(preview.version) : ''}?</h2><p class="muted">${esc(customer)} · Intune</p><p>${preview.missing ? 'This app is already missing from Intune. Confirm to update its publication history.' : 'This permanently removes the app and its assignments from Intune. Installed copies on devices, local package files and history remain.'}</p>${preview.automaticPublishing ? '<p>Automatic publishing for the affected application will be turned off to prevent recreation.</p>' : ''}${preview.assignmentInheritance ? '<p>This app will also be cleared as an automatic assignment source.</p>' : ''}${preview.assignments.length ? `<details><summary>${consoleCount(preview.assignments.length, 'assignment')} will be removed</summary><pre>${esc(JSON.stringify(preview.assignments, null, 2))}</pre></details>` : ''}${preview.relationships.length ? `<details><summary>Review relationships</summary><pre>${esc(JSON.stringify(preview.relationships, null, 2))}</pre></details>` : ''}${preview.reasons.length ? `<p class="error-text">${preview.reasons.map(esc).join('<br>')}</p>` : ''}<form id="intune-delete-form"><div id="intune-delete-error" role="alert" class="error-text"></div><div class="dialog-footer"><button type="button" id="intune-delete-reload" class="footer-secondary" ${preview.reasons.length ? '' : 'hidden'}>Refresh preview</button><button type="button" id="intune-delete-cancel">Cancel</button><button class="danger" ${preview.reasons.length ? 'disabled' : ''}>${preview.missing ? 'Update publication history' : 'Delete from Intune'}</button></div></form>`,
  );
  $('#intune-delete-cancel').onclick = closeModal;
  $('#intune-delete-reload').onclick = () => perform(() => deleteIntuneForm(resource));
  $('#intune-delete-form').onsubmit = async (e) => {
    e.preventDefault();
    const form = /** @type {BrowserForm} */ (e.target),
      submit = /** @type {HTMLButtonElement} */ (form.querySelector('button.danger')),
      label = submit.textContent;
    if (
      submit.disabled ||
      !form.isConnected ||
      scope !== tenantId ||
      directory !== state.tenant.directoryId
    )
      return;
    submit.disabled = true;
    submit.textContent = preview.missing ? 'Updating history…' : 'Deleting…';
    $('#intune-delete-reload').disabled = true;
    try {
      await api(`/tenants/${scope}${resource}`, 'DELETE', {
        revision: preview.revision,
        confirmAppId: preview.id,
        removeAssignments: true,
        disableAutoPublish: preview.automaticPublishing,
      });
      if (scope === tenantId && directory === state.tenant.directoryId) {
        deploymentInventory = null;
        if (form.isConnected) closeModal();
        await refresh();
      }
      toast(
        preview.missing ? 'Publication history updated.' : 'App deleted from Intune.',
        false,
        scope,
      );
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (form.isConnected) {
        $('#intune-delete-error').textContent = error.message;
        submit.disabled = error.status === 409;
        submit.textContent = label;
        $('#intune-delete-reload').disabled = false;
        $('#intune-delete-reload').hidden = false;
      }
    }
  };
}
async function storageForm() {
  location.hash = '#settings/storage';
}
function retentionNumberField(name, label, value, min, max, unit = '', step = '1') {
  return `<label class="retention-number">${esc(label)}<span><input type="number" name="${esc(name)}" value="${esc(value)}" min="${min}" max="${max}" step="${step}" required>${unit ? `<span class="muted">${esc(unit)}</span>` : ''}</span></label>`;
}
function retentionDialogFooter(
  label,
  { cancel = 'Cancel', danger = false, disabled = false } = {},
) {
  return `<div class="dialog-footer"><button type="button" id="retention-dialog-cancel">${esc(cancel)}</button><button type="submit" class="${danger ? 'danger' : 'primary'}"${disabled ? ' disabled' : ''}>${esc(label)}</button></div>`;
}
function bindRetentionCancel(focus = false, onCancel = closeModal) {
  const cancel = $('#retention-dialog-cancel');
  if (cancel) {
    cancel.onclick = onCancel;
    if (focus) cancel.focus();
  }
}
function retentionReadError(heading, error, onReturn = undefined) {
  modal(
    `<h2>${esc(heading)}</h2><p class="error-text" role="alert">${esc(error.message)}</p><div class="dialog-footer"><button type="button" id="retention-dialog-cancel">Close</button></div>`,
    { onDismiss: onReturn },
  );
  bindRetentionCancel(false, onReturn);
}
function storageDecisionDialog({
  title,
  body,
  acknowledgement = undefined,
  label,
  onConfirm,
  danger = false,
}) {
  modal(
    `<div class="storage-dialog"><h2>${esc(title)}</h2>${body}<form id="storage-decision">${acknowledgement ? `<label class="check-row storage-acknowledgement"><input type="checkbox" name="confirm" required>${esc(acknowledgement)}</label>` : ''}<p class="error-text" role="alert"></p>${retentionDialogFooter(label, { danger, disabled: !!acknowledgement })}</form></div>`,
    { wide: true },
  );
  const form = /** @type {BrowserForm} */ ($('#storage-decision')),
    confirm = form.elements.confirm,
    submit = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]')),
    error = form.querySelector('[role=alert]');
  bindRetentionCancel(true);
  bindStorageCopy($('#modal-body'));
  if (confirm)
    confirm.onchange = () => {
      submit.disabled = !confirm.checked;
    };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled || (confirm && !confirm.checked)) return;
    submit.disabled = true;
    if (confirm) confirm.disabled = true;
    error.textContent = '';
    try {
      const result = await onConfirm();
      if (form.isConnected && $('#modal').open) closeModal();
      toast(result.message, result.error, true);
    } catch (caught) {
      if (form.isConnected) error.textContent = /** @type {Error} */ (caught).message;
    } finally {
      if (form.isConnected) {
        submit.disabled = !!confirm && !confirm.checked;
        if (confirm) confirm.disabled = false;
      }
    }
  };
}
function storagePolicyProjection(data) {
  const count = data.entries.filter((e) => e.selected).length,
    target = data.policy.minFreeGiB * 1024 ** 3;
  return `<h3>Cleanup projection</h3><dl><div><dt>Eligible folders</dt><dd>${consoleNumber(count)}</dd></div><div><dt>Reclaimable space</dt><dd>${storageSize(data.reclaimBytes)}</dd></div><div><dt>Projected free space</dt><dd>${storageSize(data.projectedFreeBytes)}</dd></div><div><dt>Free-space target</dt><dd>${data.policy.minFreeGiB} GiB</dd></div></dl>${data.projectedFreeBytes < target ? '<p class="storage-warning">Projected free space is below the target.</p>' : ''}${data.pressure && data.projectedFreeBytes >= target ? '<p class="storage-warning">Eligible cleanup cannot meet the package storage budget.</p>' : ''}`;
}
async function storagePolicyForm() {
  const pending = modalCheckpoint(true);
  const data = await api('/storage'),
    p = /** @type {BrowserStorageData['policy'] & {maxArtifactGiB?: number}} */ (data.policy);
  if (!pending()) return;
  modal(
    `<div class="storage-dialog"><h2>Server package policy</h2><p>Applies to local package files across all customers. Applications with their own rule are reviewed separately.</p>
    <form id="storage-policy"><div class="storage-policy-panes"><div class="storage-policy-fields">
    <fieldset><legend>Versions</legend><div class="field-grid">${retentionNumberField('keepVersions', 'Versions to keep', p.keepVersions, 1, 20)}${retentionNumberField('maxAgeDays', 'Older builds after', p.maxAgeDays, 1, 3650, 'days')}${retentionNumberField('failedDays', 'Failed output after', p.failedDays, 1, 365, 'days')}</div></fieldset>
    <fieldset><legend>Disk</legend><div class="field-grid">${retentionNumberField('minFreeGiB', 'Free-space target', p.minFreeGiB, 10, 10000, 'GiB', 'any')}${retentionNumberField('maxArtifactGiB', 'Package storage budget', p.maxArtifactGiB, 1, 100000, 'GiB', 'any')}</div></fieldset>
    <fieldset><legend>Scope</legend><label class="check-row"><input name="enabled" type="checkbox" ${p.enabled ? 'checked' : ''}>Run automatic cleanup hourly</label><label class="check-row"><input name="intuneApps" type="checkbox" ${p.intuneApps ? 'checked' : ''}>Offer older unassigned Intune apps for separately reviewed cleanup</label></fieldset></div>
    <div id="storage-projection" class="storage-projection" aria-live="polite">${storagePolicyProjection(data)}</div></div><p id="storage-error" class="error-text" role="alert"></p>${retentionDialogFooter('Save policy')}</form></div>`,
    { wide: true },
  );
  bindRetentionCancel();
  const form = /** @type {BrowserForm} */ ($('#storage-policy')),
    projection = $('#storage-projection'),
    error = $('#storage-error'),
    save = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]'));
  const read = () => {
    const policy = { enabled: form.enabled.checked, intuneApps: form.intuneApps.checked };
    for (const key of ['keepVersions', 'maxAgeDays', 'failedDays', 'minFreeGiB', 'maxArtifactGiB'])
      policy[key] = Number(form[key].value);
    return policy;
  };
  let timer,
    generation = 0;
  form.oninput = () => {
    clearTimeout(timer);
    const request = ++generation;
    if (form.querySelector(':invalid')) return;
    timer = setTimeout(async () => {
      if (!form.isConnected || !$('#modal').open) return;
      try {
        const plan = await /** @type {Promise<BrowserStorageData>} */ (
          api('/storage/policy/preview', 'POST', read())
        );
        if (form.isConnected && $('#modal').open && request === generation)
          projection.innerHTML = storagePolicyProjection(plan);
      } catch (caught) {
        if (form.isConnected && $('#modal').open && request === generation)
          projection.textContent =
            'Unable to update projection. ' + /** @type {Error} */ (caught).message;
      }
    }, 250);
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (save.disabled) return;
    ++generation;
    clearTimeout(timer);
    save.disabled = true;
    error.textContent = '';
    try {
      await api('/storage/policy', 'PUT', read());
      if (form.isConnected && $('#modal').open) closeModal();
      toast('Server package policy saved.', false, true);
    } catch (caught) {
      if (form.isConnected) error.textContent = /** @type {Error} */ (caught).message;
    } finally {
      if (form.isConnected) save.disabled = false;
    }
  };
}
async function storageCleanupForm() {
  const pending = modalCheckpoint(true);
  const data = await api('/storage'),
    selected = data.entries.filter((e) => e.selected);
  if (!pending()) return;
  if (!selected.length) return toast('Nothing to clean up.', false, true);
  const count = consoleCount(selected.length, 'folder');
  storageDecisionDialog({
    title: 'Delete eligible package folders?',
    body: `<p>${count} · ${storageSize(data.reclaimBytes)} reclaimable</p><p>Package files and bundled installers will be permanently removed. Build history remains available.</p><div class="table-wrap"><table class="storage-review-table"><thead><tr><th>Folder ID</th><th class="storage-bytes">Size</th></tr></thead><tbody>${selected.map((entry) => `<tr><td>${storageId(entry.id, 'folder ID')}</td><td class="storage-bytes">${storageSize(entry.bytes)}</td></tr>`).join('')}</tbody></table></div>`,
    acknowledgement: 'Permanently delete these package folders',
    label: 'Delete ' + count,
    danger: true,
    onConfirm: async () => {
      const result = await api('/storage/cleanup', 'POST', {
        confirm: true,
        revision: data.revision,
      });
      return {
        message:
          storageSize(result.reclaimedBytes) +
          ' reclaimed.' +
          (result.errors.length ? ' Some folders could not be removed.' : ''),
        error: !!result.errors.length,
      };
    },
  });
}

async function handleLifecycle(action, id) {
  if (['application-remove', 'operator-delete', 'report-delete'].includes(action)) {
    await managementRemovalForm(
      {
        'application-remove': 'application',
        'operator-delete': 'operator',
        'report-delete': 'report',
      }[action],
      id,
    );
    return true;
  }
  if (action === 'build-delete') {
    await deleteBuildForm(id);
    return true;
  }
  if (action === 'build-pin') {
    const b = state.build.find((b) => b.id === id);
    await scoped(`/builds/${id}/pin`, 'PUT', { pinned: !b.pinned });
    await refresh();
    return true;
  }
  if (action === 'publication-delete') {
    await deleteIntuneForm('/publications/' + id);
    return true;
  }
  if (action === 'deployment-delete') {
    await deleteIntuneForm('/deployments/' + id);
    return true;
  }
  if (action === 'storage-open') {
    await storageForm();
    return true;
  }
  return false;
}
