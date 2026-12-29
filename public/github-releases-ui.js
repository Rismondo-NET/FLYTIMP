const githubFieldNames = [
  'githubRepository',
  'githubChannel',
  'githubTagPattern',
  'githubAssetPattern',
  'githubInstallerType',
  'githubConnectionId',
];
function githubRecipeFields(r = {}) {
  return `<details class="github-source-fields" ${r.source === 'github' ? 'open' : ''}><summary>GitHub release source</summary><div class="field-grid"><label class="full-width">Repository<input name="githubRepository" value="${esc(r.githubRepository || '')}" placeholder="https://github.com/owner/repository" maxlength="250" autocomplete="off"></label><label>Release channel<select name="githubChannel"><option value="stable">Stable releases</option><option value="prerelease" ${r.githubChannel === 'prerelease' ? 'selected' : ''}>Prereleases only</option></select></label><label>Tag pattern<input name="githubTagPattern" value="${esc(r.githubTagPattern || '*')}" maxlength="180"><small>* matches any text; use a prefix such as desktop-v* for a specific product.</small></label><label class="full-width">Repository access<select name="githubConnectionId"><option value="">Public repository · no token</option>${r.githubConnectionId ? `<option value="${esc(r.githubConnectionId)}" selected>Saved connection</option>` : ''}</select></label><label>Installer type<select name="githubInstallerType"><option value="msi">MSI</option><option value="exe" ${r.githubInstallerType === 'exe' ? 'selected' : ''}>EXE</option></select></label><label>Installer filename rule<input name="githubAssetPattern" value="${esc(r.githubAssetPattern || '')}" placeholder="Example: App-*-x64.msi" maxlength="180"><small>Case-sensitive. Must match exactly one installer. Check its architecture before continuing.</small></label></div><details class="github-access"><summary>Private repository / manage connection</summary><p>Use a fine-grained GitHub token restricted to this repository with Contents: read. Tokens are encrypted and scoped to this customer. GitHub Enterprise Server is not supported.</p><label>Repository token<input type="password" name="githubToken" autocomplete="new-password" maxlength="1000"></label><div class="actions"><button type="button" data-github-connect>Save / replace token</button><button type="button" data-github-disconnect>Disconnect selected token</button></div><small>Disconnecting stops future authenticated checks and downloads. Packages already built remain available.</small></details><div class="actions"><button type="button" data-github-preview>Preview release</button></div><div class="github-preview" data-github-result role="status" aria-live="polite">Preview the release and select the installer before saving. MSI and EXE assets are supported.</div></details>`;
}
function readGithubRecipeFields(form, data) {
  delete data.githubToken;
  if (data.source !== 'github') {
    for (const key of githubFieldNames) delete data[key];
    return;
  }
  for (const key of githubFieldNames) {
    const value = form.elements[key]?.value.trim();
    if (value) data[key] = value;
    else delete data[key];
  }
  data.filters = {};
  data.allowedHosts = [
    'api.github.com',
    'release-assets.githubusercontent.com',
    'objects.githubusercontent.com',
  ];
}
function bindGithubRecipeFields(form) {
  const panel = /** @type {HTMLDetailsElement} */ (form.querySelector('.github-source-fields'));
  if (!panel || panel.dataset.bound) return;
  panel.dataset.bound = 'true';
  const scope = tenantId,
    directoryId = state.tenant.directoryId,
    alive = () =>
      form.isConnected && scope === tenantId && directoryId === state.tenant.directoryId;
  const request = (path, method = 'GET', data) =>
      api(`/tenants/${scope}/github${path}`, method, data),
    result = /** @type {HTMLElement} */ (panel.querySelector('[data-github-result]')),
    select = form.elements.githubConnectionId;
  const values = () =>
    Object.fromEntries(
      githubFieldNames
        .filter((k) => form.elements[k]?.value.trim())
        .map((k) => [k, form.elements[k].value.trim()]),
    );
  let generation = 0,
    busy = false;
  const update = () => {
    const enabled = !form.elements.source || form.elements.source.value === 'github';
    panel.hidden = !enabled;
    for (const el of /** @type {NodeListOf<HTMLElement>} */ (
      panel.querySelectorAll('input,select,button')
    ))
      /** @type {HTMLButtonElement} */ (el).disabled = !enabled;
    for (const k of ['githubRepository', 'githubTagPattern', 'githubAssetPattern'])
      form.elements[k].required = enabled;
    if (enabled) {
      panel.open = true;
      if (form.elements.allowedHosts && !form.elements.allowedHosts.value)
        form.elements.allowedHosts.value =
          'api.github.com, release-assets.githubusercontent.com, objects.githubusercontent.com';
    }
  };
  form.elements.source?.addEventListener('change', update);
  update();
  const invalidate = () => {
    generation++;
    form.githubPreview = null;
  };
  panel.addEventListener('input', invalidate);
  panel.addEventListener('change', invalidate);
  const load = async () => {
    const rows = await /** @type {Promise<BrowserGitHubConnection[]>} */ (request('/connections'));
    if (!alive()) return;
    const old = select.value;
    select.replaceChildren(new Option('Public repository · no token', ''));
    for (const row of rows) select.add(new Option(row.repository + ' · saved token', row.id));
    select.value = old;
    if (!select.value && old) {
      select.add(new Option('Connection unavailable — replace token', old, true, true));
    }
  };
  load().catch((e) => {
    if (alive()) result.textContent = e.message;
  });
  const run = async (button, fn) => {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      await fn();
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      if (alive()) {
        result.textContent = e.message;
        result.classList.add('error-text');
      }
    } finally {
      busy = false;
      if (alive()) button.disabled = false;
    }
  };
  /** @type {HTMLButtonElement} */ (panel.querySelector('[data-github-connect]')).onclick = (e) =>
    run(/** @type {HTMLElement} */ (e.target), async () => {
      const repository = form.elements.githubRepository.value,
        token = form.elements.githubToken.value;
      if (!repository || !token) throw Error('Enter the repository and a token first.');

      const saved =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/github/connections${string}`>>} */ (
          request(
            '/connections' + (select.value ? '/' + select.value : ''),
            select.value ? 'PUT' : 'POST',
            { repository, token },
          )
        );
      form.elements.githubToken.value = '';
      if (!alive()) return;
      await load();
      select.value = saved.id;
      invalidate();
      result.classList.remove('error-text');
      result.textContent =
        'Repository connection saved. Preview the release to select an installer.';
    });
  /** @type {HTMLButtonElement} */ (panel.querySelector('[data-github-disconnect]')).onclick = (
    e,
  ) =>
    run(/** @type {HTMLElement} */ (e.target), async () => {
      if (!select.value) throw Error('Select a saved connection first.');
      const connectionId = select.value,
        repository =
          select.selectedOptions?.[0]?.textContent || form.elements.githubRepository.value;
      if (
        !(await confirmAction({
          heading: 'Disconnect ' + repository + '?',
          description:
            'This permanently deletes the saved repository token. Recipes must use another connection before it can be removed. Built packages remain available.',
          confirmLabel: 'Disconnect token',
          destructive: true,
        }))
      )
        return;
      if (!alive()) return;
      await /** @type {Promise<BrowserApiResult<`/tenants/${string}/github/connections/${string}`>>} */ (
        request('/connections/' + connectionId, 'DELETE')
      );
      if (!alive()) return;
      select.value = '';
      await load();
      invalidate();
      result.textContent = 'Connection removed. Private release checks require a new token.';
    });
  /** @type {HTMLButtonElement} */ (panel.querySelector('[data-github-preview]')).onclick = (e) =>
    run(/** @type {HTMLElement} */ (e.target), async () => {
      const input = values(),
        ticket = ++generation;
      form.githubPreview = null;
      result.classList.remove('error-text');
      result.textContent = 'Checking GitHub release and installer assets…';

      const preview =
        await /** @type {Promise<BrowserApiResult<`/tenants/${string}/github/preview`>>} */ (
          request('/preview', 'POST', input)
        );
      if (!alive() || ticket !== generation) return;
      form.elements.githubRepository.value = preview.repository;
      const matches = preview.matches || [],
        ready = matches.length === 1;
      if (ready) form.githubPreview = { input: JSON.stringify(values()), data: preview };
      result.innerHTML = `<div class="github-release-summary"><strong>${esc(preview.tag)}</strong><span>${preview.prerelease ? 'Prerelease' : 'Stable'} · ${esc(preview.version)} · ${esc(preview.repository)}${preview.private ? ' · Private' : ''}</span></div><p>${ready ? 'One installer matches the rule.' : input.githubAssetPattern ? `${matches.length} installers match. Adjust the rule to match exactly one.` : 'Select an installer to suggest a filename rule, then preview again.'}</p>${preview.assets.length ? `<label>Installer assets<select data-github-asset><option value="">Select installer…</option>${preview.assets.map((a) => `<option value="${a.id}" ${ready && matches[0].id === a.id ? 'selected' : ''}>${esc(a.name)} · ${(a.size / 1048576).toFixed(1)} MB</option>`).join('')}</select></label>` : '<p>No supported MSI or EXE assets were uploaded to this release.</p>'}${ready ? `<p>${matches[0].sha256 ? 'SHA256 supplied by GitHub.' : 'No GitHub SHA256: a valid publisher signature must be required.'}</p>` : ''}`;
      /** @type {HTMLSelectElement} */ (
        result.querySelector('[data-github-asset]')
      )?.addEventListener('change', (e) => {
        const asset = preview.assets.find(
          (a) => String(a.id) === /** @type {HTMLInputElement} */ (e.target).value,
        );
        if (!asset) return;
        form.elements.githubInstallerType.value = asset.type;
        form.elements.githubAssetPattern.value = asset.name.split(preview.version).join('*');
        invalidate();
        /** @type {HTMLElement} */ (result.querySelector('p')).textContent =
          'Filename rule suggested. Check the architecture and preview again to confirm.';
        form.elements.githubAssetPattern.focus();
      });
    });
  form.addEventListener('submit', (event) => {
    if (form.elements.source?.value !== 'github') return;
    if (!form.githubPreview || form.githubPreview.input !== JSON.stringify(values())) {
      event.preventDefault();
      event.stopImmediatePropagation();
      result.textContent =
        'Preview the current GitHub selection and confirm exactly one installer before saving.';
      /** @type {HTMLButtonElement} */ (panel.querySelector('[data-github-preview]')).focus();
    } else if (
      !form.githubPreview.data.matches[0].sha256 &&
      !form.elements.requireSignature?.checked
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      result.textContent =
        'This asset has no GitHub SHA256. Require a valid publisher signature before saving.';
    }
  });
  if (form.elements.source?.value === 'github' && form.elements.githubAssetPattern.value)
    /** @type {HTMLButtonElement} */ (panel.querySelector('[data-github-preview]')).click();
}
function githubTrackForm() {
  const scope = tenantId;
  modal(
    `<section class="github-tracker"><h2>Track a GitHub repository</h2><p class="muted">${esc(state.tenant.name)} · GitHub releases</p><p>Choose the release and installer to follow. Configure installation and detection next.</p><form id="github-track-form"><div class="github-tracker-content">${githubRecipeFields({ source: 'github' })}<label>Application architecture<select name="architecture"><option value="x64">64-bit (x64)</option><option value="x86">32-bit (x86)</option><option value="arm64">ARM64</option></select></label><p class="muted">Architecture is an explicit choice and is checked against the installer during packaging. Release tags must contain a numeric version, such as v1.2.3.</p></div><div class="dialog-footer"><button type="button" id="github-track-cancel">Cancel</button><button class="primary">Configure application</button></div></form></section>`,
  );
  const form = $('#github-track-form');
  bindGithubRecipeFields(form);
  $('#github-track-cancel').onclick = closeModal;
  form.onsubmit = (event) => {
    event.preventDefault();
    perform(async () => {
      if (scope !== tenantId) return;
      const preview = form.githubPreview;
      if (!preview)
        throw Error('Preview the release and confirm exactly one matching installer first.');
      const r = preview.data,
        a = r.matches[0],
        base = {
          ...Object.fromEntries(
            githubFieldNames
              .filter((k) => form.elements[k].value)
              .map((k) => [k, form.elements[k].value]),
          ),
          source: 'github',
          name: r.repository.split('/')[1],
          publisher: '',
          architecture: form.elements.architecture.value,
          requireSignature: true,
          signerPattern: '',
          iconSource: 'installer',
          filters: {},
          allowedHosts: [
            'api.github.com',
            'release-assets.githubusercontent.com',
            'objects.githubusercontent.com',
          ],
          installArgs: a.type === 'msi' ? '/qn /norestart' : '',
          uninstallArgs: '',
          uninstallFile: '',
        };
      await applicationForm(null, base, 'customer', async (saved) => {
        toast('GitHub tracking saved. Review deployment choices to build and publish.');
        if (tenantId !== 'local') await guidedDeploymentForm(saved.id);
      });
    });
  };
}
