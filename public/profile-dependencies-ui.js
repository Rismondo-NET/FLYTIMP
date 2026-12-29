function recipeDependencyFields(connected) {
  return `<section data-recipe-dependencies><h3>Intune dependencies</h3>${connected ? `<p>Choose prerequisites from this customer’s published Win32 apps. Saved choices apply to new Install and Update publications before assignments start. Existing Intune apps and in-place package updates keep their current dependencies.</p><label class="check-row"><input type="checkbox" data-profile-dependencies-enabled>Apply these dependencies to new publications</label><label>Search prerequisites<input type="search" data-profile-dependency-search placeholder="Application, publisher, version or app ID"></label><p data-profile-dependency-status role="status">Loading dependency settings…</p><button type="button" data-profile-dependency-reload>Reload choices</button><div data-profile-dependency-options></div><p class="muted">Automatically install installs a missing prerequisite first. Require already installed checks for it. To select an application that is not listed, publish its installation package to this customer first.</p>` : '<p>Select a connected customer to configure Intune prerequisites. Shared recipes do not contain customer-specific Intune app IDs.</p>'}</section>`;
}
function bindRecipeDependencies(form, model) {
  const root = /** @type {HTMLElement} */ (form.querySelector('[data-recipe-dependencies]')),
    enabled = /** @type {HTMLInputElement} */ (
      root?.querySelector('[data-profile-dependencies-enabled]')
    );
  if (!enabled) return;
  const valid = () =>
    root.isConnected &&
    tenantId === model.tenantId &&
    state.tenant.directoryId === model.directoryId;
  const status = /** @type {HTMLElement} */ (
      root.querySelector('[data-profile-dependency-status]')
    ),
    options = /** @type {HTMLElement} */ (root.querySelector('[data-profile-dependency-options]')),
    search = /** @type {HTMLInputElement} */ (
      root.querySelector('[data-profile-dependency-search]')
    );
  let statusError = '';
  const draw = () => {
    if (!valid()) return;
    enabled.checked = !!model.enabled;
    const selected = model.selected || new Map(),
      apps = [...(model.apps || [])];
    for (const [id, d] of selected)
      if (!apps.some((a) => a.id === id))
        apps.push({ id, name: d.name || id, version: d.version || '' });
    if (model.loaded)
      status.textContent =
        statusError ||
        `${selected.size} selected. Saving the application does not change existing Intune apps.`;
    const q = search.value.trim().toLowerCase(),
      rows = apps.filter((a) =>
        [a.name, a.publisher, a.version, a.id].join(' ').toLowerCase().includes(q),
      );
    options.innerHTML =
      rows
        .map(
          (a) =>
            `<div class="dependency-option"><label><input type="checkbox" data-profile-dependency="${esc(a.id)}" ${selected.has(a.id) ? 'checked' : ''}><span><strong>${esc(a.name)}</strong><small>${esc([a.publisher, a.version, a.updatesOnly ? 'Update only' : ''].filter(Boolean).join(' · '))}</small></span></label>${selected.has(a.id) ? `<label>Dependency behavior<select data-profile-dependency-mode="${esc(a.id)}"><option value="autoInstall" ${a.updatesOnly ? 'disabled' : ''} ${selected.get(a.id).mode === 'autoInstall' ? 'selected' : ''}>Automatically install</option><option value="detect" ${selected.get(a.id).mode === 'detect' ? 'selected' : ''}>Require already installed</option></select></label>` : ''}</div>`,
        )
        .join('') || '<p>No matching prerequisites.</p>';
  };
  const load = async () => {
    const generation = (model.generation = (model.generation || 0) + 1);
    status.textContent = 'Loading dependency settings…';
    const prefix = `/tenants/${encodeURIComponent(model.tenantId)}`;
    const [policy, choices] = await Promise.allSettled([
      model.loaded
        ? Promise.resolve(null)
        : model.recipeId
          ? api(`${prefix}/recipes/${encodeURIComponent(model.recipeId)}/dependencies`)
          : Promise.resolve({ revision: 0, enabled: false, dependencies: [] }),
      /** @type {Promise<BrowserApiResult<`/tenants/${string}/intune-apps`>>} */ (
        api(prefix + '/intune-apps')
      ),
    ]);
    if (!valid() || model.generation !== generation) return;
    if (policy.status === 'fulfilled' && policy.value) {
      const p = policy.value;
      model.loaded = true;
      model.revision = p.revision;
      model.enabled = p.enabled;
      model.stale = p.stale;
      model.selected = new Map(p.dependencies.map((d) => [d.appId, d]));
    }
    if (choices.status === 'fulfilled') {
      const own = new Set(
        state.publication
          .filter((p) => p.recipeId === model.recipeId && !p.deletedAt)
          .map((p) => p.appId),
      );
      model.apps = choices.value.apps.filter((a) => !own.has(a.id));
    }
    const errors = [policy, choices]
      .filter((r) => r.status === 'rejected')
      .map((r) => r.reason.message);
    statusError = errors.length
      ? errors.join(' ') +
        (model.loaded ? ' Saved choices are retained.' : ' Retry to edit dependencies.')
      : model.stale
        ? 'Customer directory changed. Review and save dependency settings before publishing again.'
        : '';
    status.textContent = statusError;
    enabled.disabled = !model.loaded;
    draw();
  };
  enabled.disabled = !model.loaded;
  enabled.onchange = () => {
    model.enabled = enabled.checked;
    model.dirty = true;
  };
  search.oninput = draw;
  options.onchange = (e) => {
    const id =
      /** @type {HTMLInputElement} */ (e.target).dataset.profileDependency ||
      /** @type {HTMLInputElement} */ (e.target).dataset.profileDependencyMode;
    if (!id || !model.loaded) return;
    model.dirty = true;
    if (/** @type {HTMLInputElement} */ (e.target).dataset.profileDependency) {
      if (/** @type {HTMLInputElement} */ (e.target).checked) {
        const app = model.apps?.find((a) => a.id === id);
        model.selected.set(id, {
          appId: id,
          name: app?.name || id,
          mode: app?.updatesOnly ? 'detect' : 'autoInstall',
        });
        model.enabled = true;
      } else model.selected.delete(id);
      draw();
    } else model.selected.get(id).mode = /** @type {HTMLInputElement} */ (e.target).value;
  };
  /** @type {HTMLButtonElement} */ (
    root.querySelector('[data-profile-dependency-reload]')
  ).onclick = load;
  form.dependencyEditor = model;
  draw();
  void load();
}
function readRecipeDependencies(form) {
  const m = form.dependencyEditor;
  if (!m?.dirty) return undefined;
  if (!m.loaded) throw Error('Load dependency settings before saving.');
  if (tenantId !== m.tenantId || state.tenant.directoryId !== m.directoryId)
    throw Error('Customer changed. Reopen the application editor.');
  return {
    expectedDirectoryId: m.directoryId,
    revision: m.revision,
    enabled: m.enabled,
    dependencies: [...m.selected].map(([appId, d]) => ({ appId, mode: d.mode })),
  };
}
function recipeDependencySummary(form) {
  const m = form.dependencyEditor;
  return !m
    ? 'Configured per customer'
    : !m.loaded
      ? 'Existing settings unchanged'
      : m.stale && !m.dirty
        ? 'Review required after directory change'
        : !m.enabled
          ? 'Not managed by this profile'
          : m.selected.size
            ? [...m.selected.values()]
                .map(
                  (d) =>
                    `${d.name || d.appId} (${d.mode === 'autoInstall' ? 'automatically install' : 'require installed'})`,
                )
                .join(', ')
            : 'No prerequisites';
}
