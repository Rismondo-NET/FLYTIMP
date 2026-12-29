const customSourcesCache = /** @type {Map<string, BrowserCustomSources>} */ (new Map());
async function customCreateApplication(versionId) {
  const data = customSourcesCache.get(customSourceScope()),
    v = data.versions.find((v) => v.id === versionId),
    source = data.sources.find((s) => s.id === v.sourceId),
    maintained =
      source.mode === 'licensed'
        ? state.recipe.find((r) => r.id === source.maintainedRecipeId)
        : null,
    customSourceType =
      source.mode === 'script' ? 'script' : v.primaryPath?.split('.').pop()?.toLowerCase();
  /** @type {BrowserRecipe & { customSourceType?: string; installerIconVerified?: boolean; isDefaultProfile?: boolean; }} */
  const base = {
    ...(maintained || {}),
    installerIconVerified: v.verification?.installerIconVerified,
    name: source.name,
    publisher: maintained?.publisher || '',
    source: 'custom',
    customSourceType,
    customSourceId: source.id,
    customSourceVersionId: v.id,
    architecture: maintained?.architecture || 'x64',
    evergreenName: '',
    filters: {},
    allowedHosts: [],
    iconSource:
      customSourceType === 'script' ||
      customSourceType === 'msp' ||
      v.verification?.installerIconVerified === false
        ? 'url'
        : maintained?.iconSource ||
          (maintained?.iconUrl || !v.verification?.installerIconVerified ? 'url' : 'installer'),
    iconUrl: maintained?.iconUrl || '',
    signerPattern: maintained?.signerPattern || '*',
    requireSignature: source.mode === 'script' ? false : maintained?.requireSignature !== false,
    installArgs: maintained?.installArgs || '',
    uninstallFile: maintained?.uninstallFile || '',
    uninstallArgs: maintained?.uninstallArgs || '',
    detectionMode: source.mode === 'script' ? 'custom' : maintained?.detectionMode || 'automatic',
    detectionScript: source.mode === 'script' ? '' : maintained?.detectionScript || '',
  };
  delete base.id;
  delete base.tenantId;
  delete base.applicationId;
  delete base.profileName;
  delete base.profileSettings;
  delete base.isDefaultProfile;
  await applicationForm(null, base);
}
function customSourceScope() {
  return `${tenantId}:${state.tenant.directoryId || ''}`;
}
async function loadCustomSources() {
  const scope = tenantId,
    key = customSourceScope(),
    data = await api(`/tenants/${scope}/custom-sources`);
  if (key !== customSourceScope()) return;
  customSourcesCache.set(key, data);
  if (page === 'custom-sources') render();
}
function customSourcesView() {
  const data = customSourcesCache.get(customSourceScope()),
    write = currentUser.role !== 'viewer';
  return (
    title(
      'APPLICATION SOURCES',
      'Custom sources',
      'Keep customer-supplied installers and PowerShell bundles as immutable, verified versions.',
      `${write ? '<button id="custom-source-new" class="primary">Create custom source</button>' : ''}<button id="custom-source-refresh">Reload sources</button>`,
    ) +
    (data
      ? `<section class="panel"><p>Files stay in private customer storage. Uploads never execute installers or scripts. Archives must be extracted locally before folder upload. Only PowerShell .ps1 entry points are supported.</p><p>Licensed content requires a maintained recipe release with its independently supplied SHA256 and a matching valid publisher signature.</p>${
          data.sources.length
            ? `<div class="table-scroll"><table class="custom-source-table"><thead><tr><th>Source</th><th>Type and rights</th><th>Verified versions</th><th>Actions</th></tr></thead><tbody>${data.sources
                .map(
                  (s) =>
                    `<tr><td>${esc(s.name)}</td><td>${esc(s.mode)}<small>${esc(s.sharingRights)}</small>${s.mode === 'licensed' ? `<small>${esc(data.licensedReadiness.find((r) => r.sourceId === s.id)?.status)}</small>` : ''}</td><td>${
                      data.versions
                        .filter((v) => v.sourceId === s.id)
                        .map(
                          (v) =>
                            `<div class="custom-source-version"><div>${esc(v.version)} · ${v.files.length} files<small>SHA256 ${esc(v.fingerprint)}</small></div>${write ? `<div class="custom-source-actions"><button type="button" class="quiet-action" data-custom-create="${esc(v.id)}">Create application</button>${consoleRowMenu('custom-version-menu-' + v.id, s.name + ' ' + v.version, `<button type="button" data-custom-attach="${esc(v.id)}">Use version in application</button><button type="button" data-custom-delete="${esc(v.id)}">Review deletion</button>`)}</div>` : ''}</div>`,
                        )
                        .join('') || 'No verified versions'
                    }</td><td><div class="custom-source-actions">${write ? `<button type="button" class="quiet-action" data-custom-edit="${esc(s.id)}">Edit source</button>${consoleRowMenu('custom-source-menu-' + s.id, s.name, `<button type="button" data-custom-upload="${esc(s.id)}">Upload version…</button>`, true)}` : ''}</div></td></tr>`,
                )
                .join('')}</tbody></table></div>`
            : empty(
                'No custom sources',
                write
                  ? 'Create a source for installers or PowerShell bundles you supply.'
                  : 'Customer-supplied installers and PowerShell bundles appear here.',
              )
        }</section><section class="panel"><h2>Resumable uploads</h2>${data.uploads.map((u) => `<div>${esc(data.sources.find((s) => s.id === u.sourceId)?.name)} ${esc(u.version)} · ${u.files.reduce((n, f) => n + f.received, 0)} / ${u.files.reduce((n, f) => n + f.size, 0)} bytes ${write ? `<button data-custom-resume="${esc(u.id)}">Resume upload</button><button data-custom-cancel="${esc(u.id)}">Cancel and remove staging</button>` : ''}</div>`).join('') || '<p>No unfinished uploads.</p>'}<p>Abandoned staging expires after seven days. Verified versions remain available for reproducible builds. No source files are served publicly.</p></section>`
      : '<section class="panel"><p id="custom-source-status" role="status">Loading custom sources…</p></section>')
  );
}
function customSourceForm(id) {
  const key = customSourceScope(),
    scope = tenantId,
    data = customSourcesCache.get(key),
    old = data?.sources.find((s) => s.id === id);
  modal(
    `<h2>${old ? 'Edit' : 'Create'} custom source</h2><form id="custom-source-form"><div class="field-grid"><label>Name<input name="name" value="${esc(old?.name || '')}" required maxlength="100"></label><label>Package type<select name="mode" ${old ? 'disabled' : ''}>${[
      ['installer', 'MSI / EXE / MSIX installer'],
      ['script', 'PowerShell / PSADT scripts only'],
      ['licensed', 'Licensed installer from maintained recipe'],
    ]
      .map(([v, n]) => `<option value="${v}" ${old?.mode === v ? 'selected' : ''}>${n}</option>`)
      .join(
        '',
      )}</select></label><label>Maintained recipe (licensed packages)<select name="maintainedRecipeId"><option value="">Select recipe</option>${state.recipe
      .filter((r) => r.source !== 'custom')
      .map(
        (r) =>
          `<option value="${esc(r.id)}" ${old?.maintainedRecipeId === r.id ? 'selected' : ''}>${esc(profileLabel(r))}</option>`,
      )
      .join(
        '',
      )}</select></label><label>Content sharing rights<select name="sharingRights"><option value="tenant-only">This customer only</option><option value="redistributable" ${old?.sharingRights === 'redistributable' ? 'selected' : ''}>Vendor permits redistribution</option></select></label><label class="full-width">Permission / license record<textarea name="rightsStatement" maxlength="1000">${esc(old?.rightsStatement || '')}</textarea><small>Record permission, never a license key or password. Files remain isolated even when redistribution is permitted.</small></label></div><div class="dialog-footer"><button type="button" id="custom-source-cancel">Cancel</button><button type="submit" class="primary">Save source</button></div></form>`,
    { wide: true },
  );
  $('#custom-source-cancel').onclick = dismissModal;
  $('#custom-source-form').onsubmit = (e) => {
    e.preventDefault();
    const f = new FormData(/** @type {BrowserForm} */ (e.target));
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      if (key !== customSourceScope()) throw Error('Customer changed; reopen this form');
      const body = {
        name: f.get('name'),
        mode: old?.mode || f.get('mode'),
        sharingRights: f.get('sharingRights'),
        rightsStatement: f.get('rightsStatement'),
      };
      if (f.get('maintainedRecipeId')) body.maintainedRecipeId = f.get('maintainedRecipeId');
      await api(`/tenants/${scope}/custom-sources${id ? '/' + id : ''}`, id ? 'PUT' : 'POST', body);
      if (key === customSourceScope()) {
        if (stillCurrent()) closeModal();
        else toast('Custom source saved.', false, scope);
        await loadCustomSources();
      }
    });
  };
}
async function customFileHash(file) {
  const digest = await whileWaiting(
    file.arrayBuffer().then((bytes) => crypto.subtle.digest('SHA-256', bytes)),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();
}
function customUploadForm(sourceId, uploadId) {
  const scope = tenantId,
    key = customSourceScope(),
    data = customSourcesCache.get(key),
    pending = data.uploads.find((u) => u.id === uploadId),
    source = data.sources.find((s) => s.id === (sourceId || pending?.sourceId));
  modal(
    `<h2>${pending ? 'Resume' : 'Upload version'}: ${esc(source.name)}</h2><form id="custom-upload-form"><label>Version<input name="version" value="${esc(pending?.version || '')}" placeholder="1.0.0" required ${pending ? 'readonly' : ''}><small>With patches, the version they update the product to.</small></label><label>Files<input name="files" type="file" multiple></label><label>Or select a folder<input name="folder" type="file" multiple webkitdirectory></label><p>Folder paths are preserved, including the selected folder name. Select the same files to resume. File hashes are verified before sending; keep this tab open.</p>${source.mode === 'script' ? `<label>Install .ps1 path<input name="install" value="${esc(pending?.entryPoints?.install || '')}" required></label><label>Uninstall .ps1 path<input name="uninstall" value="${esc(pending?.entryPoints?.uninstall || '')}" required></label><label>Repair .ps1 path (optional)<input name="repair" value="${esc(pending?.entryPoints?.repair || '')}"></label>` : `<label>Primary MSI / MSP / EXE / MSIX / APPX path<input name="primaryPath" value="${esc(pending?.primaryPath || '')}" required><small>An MSP on its own is a patch: it is published as an update-only app for devices that already have the product.</small></label><label>MSI transforms (one relative .mst path per line)<textarea name="transforms">${esc(pending?.transforms?.join('\n') || '')}</textarea></label><label>MSI patches (one relative .msp path per line, applied in this order)<textarea name="patches">${esc(pending?.patches?.join('\n') || '')}</textarea><small>Applied during installation, for example a vendor update included with an administrative package.</small></label>`}<p id="custom-upload-progress" role="status"></p><button class="primary">${pending ? 'Resume and verify' : 'Upload and verify'}</button></form>`,
  );
  $('#custom-upload-form').onsubmit = (e) => {
    e.preventDefault();
    const form = /** @type {BrowserForm} */ (e.target),
      f = new FormData(form),
      files = [...form.elements.files.files, ...form.elements.folder.files];
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      if (key !== customSourceScope()) throw Error('Customer changed; reopen this upload');
      if (!files.length) throw Error('Select the source files');
      const progress = $('#custom-upload-progress');
      progress.textContent = 'Calculating file hashes…';
      const manifest = [];
      for (const file of files) {
        manifest.push({
          path: file.webkitRelativePath || file.name,
          size: file.size,
          sha256: await customFileHash(file),
        });
        if (key !== customSourceScope()) throw Error('Customer changed; upload stopped');
      }
      let upload = pending ? await api(`/tenants/${scope}/custom-uploads/${pending.id}`) : null;
      if (upload) {
        if (
          manifest.length !== upload.files.length ||
          manifest.some(
            (m) =>
              !upload.files.some(
                (f) => f.path === m.path && f.size === m.size && f.sha256 === m.sha256,
              ),
          )
        )
          throw Error(
            'Selected files differ from the original upload; select the original files or start a new version',
          );
      } else {
        const body = {
          version: f.get('version'),
          files: manifest,
          transforms: String(f.get('transforms') || '')
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean),
          patches: String(f.get('patches') || '')
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean),
        };
        if (source.mode === 'script') {
          body.entryPoints = { install: f.get('install'), uninstall: f.get('uninstall') };
          if (f.get('repair')) body.entryPoints.repair = f.get('repair');
        } else body.primaryPath = f.get('primaryPath');
        upload = await api(`/tenants/${scope}/custom-sources/${source.id}/uploads`, 'POST', body);
      }
      for (let index = 0; index < upload.files.length; index++) {
        const entry = upload.files[index],
          file = files.find((file) => (file.webkitRelativePath || file.name) === entry.path);
        for (let offset = entry.received; offset < file.size;) {
          if (key !== customSourceScope()) throw Error('Customer changed; upload paused');
          const bytes = file.slice(offset, Math.min(offset + 1048576, file.size));
          progress.textContent = `Uploading ${entry.path}: ${offset} / ${file.size} bytes`;
          // Not through api(), but somebody waits for this and for what follows it.
          const answered = trackRequest(false);
          let response, body;
          try {
            response = await fetch(
              `/api/tenants/${scope}/custom-uploads/${upload.id}/files/${index}`,
              {
                method: 'PUT',
                headers: {
                  'Content-Type': 'application/octet-stream',
                  'x-csrf-token': csrf,
                  'Upload-Offset': String(offset),
                },
                body: bytes,
              },
            );
            body = await response.json();
          } finally {
            answered();
          }
          if (!response.ok)
            throw Error(
              failureText(body.error) || 'Upload interrupted; resume from saved progress',
            );
          offset = body.files[index].received;
        }
      }
      if (key !== customSourceScope()) throw Error('Customer changed; upload paused');
      progress.textContent = 'Verifying complete files and installer metadata…';
      await api(`/tenants/${scope}/custom-uploads/${upload.id}/commit`, 'POST', {});
      if (key === customSourceScope()) {
        if (stillCurrent()) closeModal();
        await loadCustomSources();
        toast(
          'Source version verified. Choose Use version in application to configure packaging.',
          false,
          scope,
        );
      }
    });
  };
}
function customAttachForm(versionId) {
  const key = customSourceScope(),
    scope = tenantId,
    data = customSourcesCache.get(key),
    v = data.versions.find((v) => v.id === versionId),
    source = data.sources.find((s) => s.id === v.sourceId);
  modal(
    `<h2>Use ${esc(source.name)} ${esc(v.version)}</h2><p>This selects immutable source files. Detection, signing and deployment settings come from the selected application profile. Script packages require custom detection and a supplied icon.</p><form id="custom-attach-form"><label>Existing application profile<select name="recipeId">${state.recipe.map((r) => `<option value="${esc(r.id)}">${esc(profileLabel(r))}</option>`).join('')}</select></label><button class="primary">Use this version</button></form>`,
  );
  $('#custom-attach-form').onsubmit = (e) => {
    e.preventDefault();
    const id = new FormData(/** @type {BrowserForm} */ (e.target)).get('recipeId');
    perform(async () => {
      const stillCurrent = modalCheckpoint();
      if (key !== customSourceScope()) throw Error('Customer changed; reopen this form');
      const r = state.recipe.find((r) => r.id === id);
      if (source.mode === 'licensed' && id === source.maintainedRecipeId)
        throw Error(
          'Clone the maintained profile first so vendor discovery can continue on the original',
        );
      await api(`/tenants/${scope}/recipes/${id}`, 'PUT', {
        ...r,
        source: 'custom',
        customSourceType:
          source.mode === 'script' ? 'script' : v.primaryPath?.split('.').pop().toLowerCase(),
        customSourceId: source.id,
        customSourceVersionId: v.id,
      });
      if (key === customSourceScope()) {
        if (stillCurrent()) closeModal();
        else toast('Source version attached.', false, scope);
        await refresh();
        await loadCustomSources();
      }
    });
  };
}
function bindCustomSources() {
  if (page !== 'custom-sources') return;
  bindAppRowMenus($('#main'));
  if (!customSourcesCache.has(customSourceScope()))
    loadCustomSources().catch((e) => {
      if ($('#custom-source-status')) $('#custom-source-status').textContent = e.message;
    });
  $('#custom-source-new')?.addEventListener('click', () => customSourceForm());
  $('#custom-source-refresh')?.addEventListener('click', () => perform(loadCustomSources));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-custom-edit]')
  ).forEach((b) => (b.onclick = () => customSourceForm(b.dataset.customEdit)));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-custom-upload]')
  ).forEach((b) => (b.onclick = () => customUploadForm(b.dataset.customUpload)));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-custom-resume]')
  ).forEach((b) => (b.onclick = () => customUploadForm(null, b.dataset.customResume)));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-custom-create]')
  ).forEach(
    (b) => (b.onclick = () => perform(() => customCreateApplication(b.dataset.customCreate))),
  );
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-custom-attach]')
  ).forEach((b) => (b.onclick = () => customAttachForm(b.dataset.customAttach)));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-custom-delete]')
  ).forEach((b) => (b.onclick = () => perform(() => customDeleteVersion(b.dataset.customDelete))));
  /** @type {NodeListOf<HTMLButtonElement>} */ (
    document.querySelectorAll('[data-custom-cancel]')
  ).forEach(
    (b) =>
      (b.onclick = () => {
        const scope = tenantId,
          key = customSourceScope();
        perform(async () => {
          await api(`/tenants/${scope}/custom-uploads/${b.dataset.customCancel}`, 'DELETE');
          if (key === customSourceScope()) await loadCustomSources();
        });
      }),
  );
}

async function customDeleteVersion(id) {
  const stillCurrent = modalCheckpoint(true);
  const scope = tenantId,
    key = customSourceScope(),
    path = `/tenants/${encodeURIComponent(scope)}/custom-source-versions/${encodeURIComponent(id)}`,
    preview =
      /** @type {{version: string, bytes: number, blockers: {kind: string, name: string, id: string}[], revision: string}} */ (
        await api(path + '/deletion-preview')
      );
  if (!stillCurrent() || key !== customSourceScope()) return;
  modal(
    `<h2>Delete source version ${esc(preview.version)}</h2><p>Deletion frees ${esc(consoleNumber(preview.bytes))} bytes. Builds require their original source versions.</p>${preview.blockers.length ? '<p>Remove these references before deleting:</p><ul>' + preview.blockers.map((b) => '<li>' + esc(b.kind) + ': ' + esc(b.name || b.id) + ' <small>' + esc(b.id) + '</small></li>').join('') + '</ul>' : '<p>No references remain. The source files will be permanently removed.</p><button id="custom-delete-confirm" class="danger">Delete this version</button>'}`,
  );
  const confirm = /** @type {HTMLButtonElement} */ ($('#custom-delete-confirm'));
  if (!confirm) return;
  confirm.onclick = () =>
    perform(async () => {
      if (confirm.disabled || !confirm.isConnected || key !== customSourceScope()) return;
      confirm.disabled = true;
      try {
        const result = /** @type {{message?: string}} */ (
          await api(path, 'DELETE', { revision: preview.revision })
        );
        if (key === customSourceScope()) {
          if (confirm.isConnected && $('#modal').open) closeModal();
          await loadCustomSources();
          toast(result.message || 'Source version deleted.', false, scope);
        }
      } finally {
        confirm.disabled = false;
      }
    });
}
