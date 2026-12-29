function showSavedApplication(recipe, note = '') {
  modal(
    `<h2>Application settings saved</h2><p>${esc(profileLabel(recipe))}</p><p>Existing packages keep their original settings. Rebuild to include your saved installation options, scripts or branding.</p><p>Dependency settings, Company Portal details and device requirements apply to new Intune publications without rebuilding. Existing Intune apps keep their current dependencies.</p>${note ? `<p class="notice">${esc(note)}</p>` : ''}<div class="dialog-footer"><button id="saved-done">Done</button><button id="saved-rebuild" class="primary">Review rebuild</button></div>`,
  );
  $('#saved-done').onclick = closeModal;
  $('#saved-rebuild').onclick = () => perform(() => showRebuildForm(recipe.id));
}
function showSavedPackagingSettings() {
  modal(
    '<h2>Packaging settings saved</h2><p>New builds use these settings unless the application profile overrides them. Existing packages and Intune apps keep their previous content.</p><p>Open an application, choose <strong>Manage → Rebuild package</strong>, then publish the result to update an existing Intune app.</p><div class="dialog-footer"><button id="settings-saved-done">Done</button><button id="settings-applications" class="primary">Open applications</button></div>',
  );
  $('#settings-saved-done').onclick = closeModal;
  $('#settings-applications').onclick = () => {
    closeModal();
    location.hash = 'catalog';
  };
}
async function showRebuildForm(recipeId, version = '') {
  const pending = modalCheckpoint(true);
  const scope = tenantId,
    preview = version
      ? await api(
          `/tenants/${scope}/recipes/${recipeId}/rebuild-preview?version=${encodeURIComponent(version)}`,
        )
      : await api(`/tenants/${scope}/recipes/${recipeId}/rebuild-preview`);
  if (!pending()) return;
  if (scope !== tenantId) return;
  const recipe = state.recipe.find((r) => r.id === recipeId),
    label = preview.hasBuild ? 'Rebuild package' : 'Build package';
  modal(
    `<h2>${label}</h2><p><strong>${esc(profileLabel(recipe))}</strong> · ${esc(state.tenant.name)}</p><p>Use the saved application options and PSADT settings to create a package${preview.version ? ' for version ' + esc(preview.version) : ''}.</p>${preview.changed.length ? `<h3>Changed since the last build</h3><ul>${preview.changed.map((k) => `<li>${esc(k.replace(/([a-z])([A-Z])/g, '$1 $2'))}</li>`).join('')}</ul>` : `<p class="muted">${preview.current ? 'The current package already matches the saved settings. You can reuse it or create a fresh build.' : preview.hasBuild ? 'Package inputs or packaging tools differ from the previous build.' : 'No previous package exists for this profile.'}</p>`}<p class="delivery-next"><strong>After the build</strong><br>${scope === 'local' ? 'Review and download the package. To upload to Intune, choose a connected customer and build the package there.' : 'Review the package, then update an existing Intune publication or publish separately. Building alone does not change Intune or device assignments.'}</p><form id="rebuild-form">${preview.current ? '<label><input type="checkbox" name="force"> Create a fresh build even though the settings match</label>' : ''}<p id="rebuild-error" role="alert" class="error-text"></p><div class="dialog-footer"><button type="button" id="rebuild-cancel">Cancel</button><button class="primary" type="submit">${preview.current ? 'Build or reuse package' : label}</button></div></form>`,
  );
  const form = $('#rebuild-form');
  $('#rebuild-cancel').onclick = closeModal;
  if (form.elements.force)
    form.elements.force.onchange = () => {
      /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]')).textContent = form
        .elements.force.checked
        ? 'Rebuild package'
        : 'Use current package';
    };
  if (preview.current)
    /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]')).textContent =
      'Use current package';
  form.onsubmit = async (e) => {
    e.preventDefault();
    const button = /** @type {HTMLButtonElement} */ (form.querySelector('[type=submit]'));
    button.disabled = true;
    try {
      const active = modalCheckpoint();
      const job = await api(`/tenants/${scope}/recipes/${recipeId}/rebuild`, 'POST', {
        revision: preview.revision,
        force: !!form.elements.force?.checked,
        ...(version ? { version } : {}),
      });
      if (scope !== tenantId || !form.isConnected || !active())
        return toast('Job queued.', false, scope);
      closeModal();
      const closed = modalCheckpoint(true);
      await refresh();
      if (closed() && scope === tenantId) showJobDetails(job.id);
      else toast('Job queued.', false, scope);
    } catch (caughtError) {
      const error = /** @type {BrowserServiceError} */ (caughtError);

      if (form.isConnected) $('#rebuild-error').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
}
function revisionCandidates(build) {
  return state.publication.filter(
    (p) =>
      !p.deletedAt &&
      p.recipeId === build.recipeId &&
      p.version === build.release.version &&
      p.buildId !== build.id,
  );
}
async function showPackageDelivery(buildId) {
  const build = state.build.find((b) => b.id === buildId);
  if (!build) return;
  const candidates = revisionCandidates(build);
  if (!candidates.length) return showPublishForm(buildId);
  return reviewContentRefresh(buildId);
}
function replacementNotice() {
  return '<p><strong>Custom requirement rules are kept.</strong> Installation apps keep their requirements. Update-only apps get a new applicability rule alongside custom rules. The selected build’s installer policy sets restart behavior, return codes and uninstall settings, but available uninstall is disabled for update-only apps. Without a policy, the current Intune installer settings are kept.</p>';
}
function contentRefreshReviewMarkup(preview) {
  return preview.publications
    .map((row) =>
      row.needsOwnApp
        ? `<label class="panel"><input type="checkbox" data-refresh-publication="${esc(row.publicationId)}" disabled><strong>${esc(row.kind)}</strong> · ${esc(row.appId)}<p>${esc(row.error)}</p></label>`
        : `<label class="panel"><input type="checkbox" data-modal-edit data-refresh-publication="${esc(row.publicationId)}" ${row.reasons.length && row.delivering !== false ? 'checked' : ''}><strong>${esc(row.kind)}</strong> · ${esc(row.appId)}<small>${esc(row.reasons.join(', ') || 'Unknown')} · ${esc(row.assignments)} assignments retained</small>${row.delivering === false ? '<p>Not delivered to devices; no refresh needed.</p>' : ''}<p>${esc(row.changed)}</p>${row.error ? `<p class="error-text">${esc(failureText(row.error))}</p>` : ''}</label>`,
    )
    .join('');
}
async function reviewContentRefresh(buildId) {
  const pending = modalCheckpoint(true);
  const scope = tenantId;
  const preview = await api(`/tenants/${scope}/builds/${buildId}/content-refresh-preview`);
  if (!pending()) return;
  if (scope !== tenantId) return;
  const requestId = crypto.randomUUID();
  if (preview.publications.length && preview.publications.every((row) => row.needsOwnApp)) {
    modal(
      `<h2>Publish rebuilt package</h2><p>${esc(preview.application)} · ${esc(preview.version)}</p>${[...new Set(preview.publications.map((row) => row.error))].map((reason) => `<p>${esc(reason)}</p>`).join('')}<div class="dialog-footer"><button id="revision-close">Close</button><button id="revision-application">Open application</button><button id="revision-separate" class="primary">Publish a separate app</button></div>`,
    );
    $('#revision-close').onclick = closeModal;
    // Deploy to Intune looks for the newest release. This keeps the chosen package.
    $('#revision-separate').onclick = () => showPublishForm(buildId);
    $('#revision-application').onclick = () => {
      closeModal();
      location.hash = applicationHref(preview.recipeId);
    };
    return;
  }
  modal(
    `<h2>Publish rebuilt package</h2><p>${esc(preview.application)} · ${esc(preview.version)}</p><p>Delivering stale same-version publications are selected by default. The selected Installation and Update-only apps will receive the rebuilt content one at a time, retaining their Intune app IDs, assignments and dependencies.</p>${replacementNotice()}${contentRefreshReviewMarkup(preview) || '<p>No stale publications remain for this package.</p>'}<p>Each publication keeps its own live review. A stopped update is shown separately and can be continued; completed publications stay applied.</p><p class="muted">Devices that already satisfy detection are not forced to reinstall. New attempts use the refreshed content.</p><p id="content-refresh-error" role="alert" class="error-text"></p><div class="dialog-footer"><button id="revision-close">Cancel</button><button id="revision-separate">Publish a separate app</button><button id="content-refresh-submit" class="primary">Refresh selected publications</button></div>`,
  );
  $('#revision-close').onclick = closeModal;
  $('#revision-separate').onclick = () => showPublishForm(buildId);
  const selected = () =>
    [...document.querySelectorAll('[data-refresh-publication]')]
      .filter((node) => /** @type {HTMLInputElement} */ (node).checked)
      .map((node) => /** @type {HTMLElement} */ (node).dataset.refreshPublication);
  const submit = /** @type {HTMLButtonElement} */ ($('#content-refresh-submit'));
  const update = () => {
    const ids = selected(),
      rows = preview.publications.filter((row) => ids.includes(row.publicationId));
    submit.disabled =
      !rows.some((row) => !row.error) || rows.some((row) => row.error && !row.needsReview);
  };
  document
    .querySelectorAll('[data-refresh-publication]')
    .forEach((node) => node.addEventListener('change', update));
  update();
  submit.onclick = async () => {
    submit.disabled = true;
    try {
      const active = modalCheckpoint();
      const operation = await api(`/tenants/${scope}/builds/${buildId}/content-refresh`, 'POST', {
        fingerprint: preview.fingerprint,
        publicationIds: selected(),
        requestId,
      });
      if (scope !== tenantId || !submit.isConnected || !active())
        return toast('Content refresh submitted.', false, scope);
      await refresh();
      if (active() && scope === tenantId) showContentRefreshProgress(operation);
      else toast('Content refresh submitted.', false, scope);
    } catch (caught) {
      if (scope === tenantId && submit.isConnected)
        $('#content-refresh-error').textContent = /** @type {BrowserServiceError} */ (
          caught
        ).message;
    } finally {
      if (submit.isConnected) update();
    }
  };
}
function showContentRefreshProgress(operation) {
  const scope = tenantId;
  const label = (row) => {
    if (row.status === 'waiting') return 'Waiting to queue this publication.';
    if (row.status === 'needs-review') return 'Needs review';
    return row.status;
  };
  modal(
    `<h2>Published content refresh</h2><p>${esc(operation.application)} · ${esc(operation.version)} · ${operation.status === 'partial' ? 'Needs attention' : esc(operation.status)}</p><ul>${operation.publications.map((row) => `<li>${esc(row.kind)} · ${esc(row.appId)} · ${esc(label(row))}${row.error ? failureMarkup(row.error, { className: row.status === 'waiting' ? 'muted' : 'error-text' }) : ''}${row.jobId ? `<button data-content-refresh-job="${esc(row.jobId)}">Publication job</button>` : ''}</li>`).join('')}</ul>${operation.status === 'partial' ? '<p>Completed publications stay applied. Publications marked Needs review were refused and left unchanged; cancel the remaining refresh and review them again. If a publication job needs attention, continue or cancel that job first.</p>' : ''}<p id="content-progress-error" role="alert" class="error-text"></p><div class="dialog-footer"><button id="content-progress-close">Close</button>${['admin', 'operator'].includes(currentUser.role) && operation.status === 'partial' ? '<button id="content-progress-resume">Continue refresh</button>' : ''}${['admin', 'operator'].includes(currentUser.role) && ['queued', 'running', 'partial'].includes(operation.status) ? '<button id="content-progress-cancel">Cancel remaining</button>' : ''}<button id="content-progress-refresh" class="primary">Refresh progress</button></div>`,
  );
  $('#content-progress-close').onclick = closeModal;
  document
    .querySelectorAll('[data-content-refresh-job]')
    .forEach((node) =>
      node.addEventListener('click', () =>
        showJobDetails(/** @type {HTMLElement} */ (node).dataset.contentRefreshJob),
      ),
    );
  const act = async (action = '') => {
    try {
      const result = action
        ? await api(
            `/tenants/${scope}/content-refresh/operations/${operation.id}/${action}`,
            'POST',
            { revision: operation.revision },
          )
        : (await api(`/tenants/${scope}/content-refresh/operations`)).find(
            (row) => row.id === operation.id,
          );
      if (scope !== tenantId || !$('#content-progress-refresh')) return;
      if (result) showContentRefreshProgress(result);
      await refresh();
    } catch (caught) {
      if (scope === tenantId && $('#content-progress-error'))
        $('#content-progress-error').textContent = /** @type {BrowserServiceError} */ (
          caught
        ).message;
    }
  };
  $('#content-progress-refresh').onclick = () => act();
  if ($('#content-progress-resume')) $('#content-progress-resume').onclick = () => act('resume');
  if ($('#content-progress-cancel')) $('#content-progress-cancel').onclick = () => act('cancel');
}
/** Opens the decision that an Overview item names, on current data. */
async function openContentRefreshDialog(dialog) {
  const scope = tenantId,
    data = await api(`/tenants/${encodeURIComponent(scope)}/content-refresh`);
  if (scope !== tenantId) return;
  state.contentRefresh = data;
  return dialog === 'stale-rebuilds' ? reviewStaleRebuilds('') : reviewRebuiltPackages();
}
function reviewRebuiltPackages() {
  const ready = contentRefreshable(state.contentRefresh?.rows || [])
    .map((row) => row.expectedBuildId)
    .filter(Boolean);
  if (ready.length) return reviewBulkContentRefresh([...new Set(ready)]);
}
async function reviewBulkContentRefresh(allBuildIds) {
  const pending = modalCheckpoint(true);
  const scope = tenantId,
    buildIds = allBuildIds.slice(0, 50);
  const data = await api(`/tenants/${scope}/content-refresh/bulk-preview`, 'POST', { buildIds });
  if (!pending()) return;
  if (scope !== tenantId) return;
  for (const row of data.results)
    if (row.preview)
      // An app that keeps its former architecture does not hold back the others.
      row.preview.publications = row.preview.publications.filter(
        (pub, index, all) =>
          pub.delivering !== false && !(pub.needsOwnApp && all.some((other) => !other.needsOwnApp)),
      );
  const requests = new Map(data.results.map((row) => [row.buildId, crypto.randomUUID()]));
  const selectable = ({ publications }) =>
    publications.some((pub) => !pub.error) &&
    publications.every((pub) => !pub.error || pub.needsReview);
  const cells = ({ buildId, preview, error }) =>
    preview
      ? `<td><input type="checkbox" data-modal-edit data-content-refresh-build="${esc(buildId)}" aria-label="Publish ${esc(preview.application)} ${esc(preview.version)}" ${selectable(preview) ? 'checked' : 'disabled'}></td><td>${esc(preview.application)}<small>${esc(preview.version)}</small></td><td>${preview.publications.map((pub) => `<div>${esc(consoleLabel(pub.kind))} · ${esc(pub.reasons.map(consoleLabel).join(', '))}${pub.error ? `<small>${esc(failureText(pub.error))}</small>` : ''}</div>`).join('') || '<small>No publication that reaches devices uses an older package of this version.</small>'}</td>`
      : `<td></td><td colspan="2" class="error-text">${esc(failureText(error))}</td>`;
  modal(
    `<h2>Publish rebuilt packages</h2><p>Each application stays at the same version and keeps its Intune app, assignments and dependencies. Only its package is replaced.</p>${allBuildIds.length > 50 ? '<p>Showing the first 50 packages. Publish the others after these.</p>' : ''}${replacementNotice()}<div class="table-wrap"><table><thead><tr><th scope="col">Publish</th><th scope="col">Application</th><th scope="col">What is replaced and why</th></tr></thead><tbody>${data.results.map((row) => `<tr>${cells(row)}</tr>`).join('')}</tbody></table></div><p class="muted">Publications that do not reach devices are not listed. To publish one, open its rebuilt package under Packages and choose Publish package. The Publish rebuilt package review lists it unchecked.</p><p id="content-bulk-status" role="status"></p><p id="content-bulk-error" role="alert" class="error-text"></p><div class="dialog-footer"><button id="content-bulk-close">Cancel</button><button id="content-bulk-submit" class="primary">Publish selected packages</button></div>`,
    { wide: true },
  );
  const submit = /** @type {HTMLButtonElement} */ ($('#content-bulk-submit')),
    boxes = /** @type {HTMLInputElement[]} */ ([
      ...document.querySelectorAll('[data-content-refresh-build]'),
    ]),
    update = () => (submit.disabled = !boxes.some((box) => box.checked));
  for (const box of boxes) box.onchange = update;
  update();
  $('#content-bulk-close').onclick = closeModal;
  submit.onclick = async () => {
    submit.disabled = true;
    $('#content-bulk-status').textContent = '';
    $('#content-bulk-error').textContent = '';
    try {
      const ids = boxes.filter((box) => box.checked).map((box) => box.dataset.contentRefreshBuild);
      const reviews = data.results
        .filter((row) => ids.includes(row.buildId))
        .map((row) => ({
          buildId: row.buildId,
          decision: {
            fingerprint: row.preview.fingerprint,
            publicationIds: row.preview.publications.map((pub) => pub.publicationId),
            requestId: requests.get(row.buildId),
          },
        }));
      const result = await api(`/tenants/${scope}/content-refresh/bulk`, 'POST', { reviews });
      if (scope !== tenantId || !submit.isConnected) return;
      $('#content-bulk-status').textContent = result.results
        .filter((row) => row.operation)
        .map(({ operation }) => {
          const count = operation.publications.filter((row) => !row.needsReview).length;
          return `${operation.application}: ${count} publication${count === 1 ? '' : 's'} queued`;
        })
        .join('\n');
      $('#content-bulk-error').textContent = result.results
        .map((row) => failureText(row.error))
        .filter(Boolean)
        .join('\n');
      await refresh();
    } catch (caught) {
      if (scope === tenantId && submit.isConnected)
        $('#content-bulk-error').textContent = /** @type {BrowserServiceError} */ (caught).message;
    } finally {
      if (submit.isConnected) update();
    }
  };
}
async function reviewStaleRebuilds(recipeId) {
  const scope = tenantId,
    directory = state.tenant.directoryId,
    base = `/tenants/${encodeURIComponent(scope)}`,
    candidates = contentRefreshable(state.contentRefresh?.rows || []).filter(
      (row) => contentPackageMissing(row) && (!recipeId || row.recipeId === recipeId),
    );
  modal(
    '<h2>Queue stale rebuilds</h2><p id="stale-rebuild-loading" role="status">Reading exact-version rebuild previews…</p>',
    { wide: true },
  );
  const loading = $('#stale-rebuild-loading');
  const current = (element) =>
    element.isConnected &&
    $('#modal').open &&
    scope === tenantId &&
    directory === state.tenant.directoryId;
  const rows = [];
  for (const row of candidates.slice(0, 50)) {
    if (!current(loading)) return;
    try {
      const preview = await api(
        `${base}/recipes/${encodeURIComponent(row.recipeId)}/rebuild-preview?version=${encodeURIComponent(row.version)}`,
      );
      // A current package without files is built again.
      rows.push({ row, preview: { ...preview, current: preview.current && !row.filesRemoved } });
    } catch (error) {
      rows.push({ row, error: /** @type {Error} */ (error).message });
    }
  }
  if (!current(loading)) return;
  modal(
    `<h2>Queue stale rebuilds</h2><p>Build the reviewed versions with current package inputs. Published content and assignments stay in place.</p>${candidates.length > 50 ? '<p>Showing the first 50 stale publications. Review the next batch after these packages finish.</p>' : ''}<form id="stale-rebuild-form"><div class="table-wrap"><table><thead><tr><th scope="col">Queue</th><th scope="col">Application and version</th><th scope="col">Rebuild review</th></tr></thead><tbody>${rows.map(({ row, preview, error }, index) => `<tr><td><input name="rebuild" type="checkbox" value="${index}" aria-label="Rebuild ${esc(row.application)} ${esc(row.version)}" ${preview?.revision && !preview.current ? 'checked' : 'disabled'}></td><td>${esc(row.application)} · ${esc(row.version)}<small>${row.updatesOnly ? 'Update only' : 'Installation'}</small></td><td>${esc(error || (preview?.current ? 'A current rebuilt package already exists.' : preview?.changed?.join(', ') || 'Review current package inputs'))}</td></tr>`).join('')}</tbody></table></div><p id="stale-rebuild-error" class="error-text" role="alert"></p><div class="dialog-footer"><button class="primary" type="submit" ${rows.some(({ preview }) => preview?.revision && !preview.current) ? '' : 'disabled'}>Queue selected rebuilds</button></div></form>`,
    { wide: true },
  );
  const form = /** @type {HTMLFormElement} */ ($('#stale-rebuild-form'));
  form.onsubmit = async (event) => {
    event.preventDefault();
    const submit = /** @type {HTMLButtonElement} */ (event.submitter);
    if (!current(form) || submit.disabled) return;
    const selected = new FormData(form).getAll('rebuild').map((index) => rows[Number(index)]);
    const error = $('#stale-rebuild-error');
    if (!selected.length) {
      error.textContent = 'Select at least one publication.';
      return;
    }
    submit.disabled = true;
    try {
      const result =
        await /** @type {Promise<{results: {publicationId: string, status: string, jobId?: string, reason?: string}[]}>} */ (
          api(base + '/content-refresh/queue-stale-rebuilds', 'POST', {
            rows: selected.map(({ row, preview }) => ({
              publicationId: row.publicationId,
              revision: preview.revision,
            })),
          })
        );
      if (!current(form)) return;
      const labels = new Map(
        selected.map(({ row }) => [row.publicationId, `${row.application} · ${row.version}`]),
      );
      modal(
        `<h2>Stale rebuild results</h2><div class="table-wrap"><table><thead><tr><th scope="col">Publication</th><th scope="col">Result</th><th scope="col">Detail</th></tr></thead><tbody>${result.results.map((row) => `<tr><td>${esc(labels.get(row.publicationId) || row.publicationId)}</td><td>${esc(consoleLabel(row.status))}</td><td>${esc(row.reason || row.jobId || '')}</td></tr>`).join('')}</tbody></table></div><p><a href="#builds/jobs" id="stale-rebuild-jobs">Open job history</a></p>`,
        { wide: true },
      );
      $('#stale-rebuild-jobs').onclick = closeModal;
    } catch (caughtError) {
      if (current(form)) error.textContent = /** @type {Error} */ (caughtError).message;
    } finally {
      if (current(form)) submit.disabled = false;
    }
  };
}
function bindContentRefresh() {
  document.querySelectorAll('[data-stale-rebuilds]').forEach((node) => {
    const button = /** @type {HTMLButtonElement} */ (node);
    button.onclick = () => perform(() => reviewStaleRebuilds(button.dataset.staleRebuilds));
  });
  document
    .querySelectorAll('button[data-content-refresh-build]')
    .forEach((node) =>
      node.addEventListener('click', () =>
        perform(() =>
          reviewContentRefresh(/** @type {HTMLElement} */ (node).dataset.contentRefreshBuild),
        ),
      ),
    );
  document
    .querySelectorAll('[data-content-refresh-rebuild]')
    .forEach((node) =>
      node.addEventListener('click', () =>
        perform(() =>
          showRebuildForm(
            /** @type {HTMLElement} */ (node).dataset.contentRefreshRebuild,
            /** @type {HTMLElement} */ (node).dataset.contentRefreshVersion,
          ),
        ),
      ),
    );
  document
    .querySelectorAll('[data-rebuild-job]')
    .forEach((node) =>
      node.addEventListener('click', () =>
        showJobDetails(/** @type {HTMLElement} */ (node).dataset.rebuildJob),
      ),
    );
  document.querySelectorAll('[data-content-refresh-operation]').forEach((node) =>
    node.addEventListener('click', () => {
      const operation = state.contentRefreshOperations?.find(
        (row) => row.id === /** @type {HTMLElement} */ (node).dataset.contentRefreshOperation,
      );
      if (operation) showContentRefreshProgress(operation);
    }),
  );
  const bulk = $('#content-refresh-bulk');
  if (bulk) bulk.onclick = () => perform(reviewRebuiltPackages);
}
async function reviewPackageUpdate(buildId, publicationId) {
  const pending = modalCheckpoint(true);
  const scope = tenantId,
    publication = state.publication.find((p) => p.id === publicationId),
    context = { scope, appId: publication?.appId, recipeId: publication?.recipeId };
  let preview;
  try {
    preview = await api(`/tenants/${scope}/builds/${buildId}/update-preview/${publicationId}`);
  } catch (caughtError) {
    const error = /** @type {BrowserServiceError} */ (caughtError);

    if (!pending()) return;
    if (scope === tenantId && showInstallationContextFailure(error, context)) return;
    throw error;
  }
  if (!pending()) return;
  if (scope !== tenantId) return;
  const requestId = crypto.randomUUID();
  modal(
    `<h2>Update existing Intune app</h2><p><strong>${esc(preview.name)}</strong> · ${esc(state.tenant.name)}</p><dl class="package-facts"><div><dt>Application version</dt><dd>${esc(preview.version)}</dd></div><div><dt>Assignments retained</dt><dd>${preview.assignments.length}</dd></div></dl><p>The package, installation commands, detection rules and branding will be updated.</p>${replacementNotice()}<p>The Intune app ID, current assignments, dependencies and other app metadata are retained. Assigned devices may use the new content as soon as Intune processes the update.</p><details><summary>Current assignment targets</summary>${preview.assignments.length ? preview.assignments.map((a) => `<p>${esc(a.intent)} · ${esc(a.target['@odata.type']?.includes('allLicensedUsers') ? 'All Users' : a.target['@odata.type']?.includes('allDevices') ? 'All Devices' : state.group?.find((g) => (g.groupId || g.id) === a.target.groupId)?.displayName || a.target.groupId || 'Target')} ${a.target['@odata.type']?.includes('exclusion') ? '(excluded)' : ''}</p>`).join('') : '<p>No assignments. The app remains unassigned.</p>'}</details><p id="revision-error" role="alert" class="error-text"></p><div class="dialog-footer"><button id="revision-back">Back</button><button id="revision-submit" class="primary">Update package in Intune</button></div>`,
    { wide: true },
  );
  const button = $('#revision-submit'),
    error = $('#revision-error');
  $('#revision-back').onclick = () => showPackageDelivery(buildId);
  button.onclick = async () => {
    button.disabled = true;
    try {
      const active = modalCheckpoint();
      const job = await api(`/tenants/${scope}/builds/${buildId}/update-publication`, 'POST', {
        publicationId,
        revision: preview.revision,
        requestId,
      });
      if (scope !== tenantId || !button.isConnected || !active())
        return toast('Job queued.', false, scope);
      closeModal();
      const closed = modalCheckpoint(true);
      await refresh();
      if (closed() && scope === tenantId) showJobDetails(job.id);
      else toast('Job queued.', false, scope);
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (error.isConnected && !showInstallationContextFailure(e, context))
        error.textContent = e.message;
    } finally {
      button.disabled = false;
    }
  };
}
