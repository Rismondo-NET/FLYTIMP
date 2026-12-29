const psadtBrandingForms = new WeakMap();
const psadtBrandingFallback = {
  logoBase64: 'Application icon',
  logoDarkBase64: 'Customer light logo, or application icon',
  bannerBase64: 'Toolkit default banner',
};
const psadtBrandingAssets = {
  logoBase64: 'Light logo',
  logoDarkBase64: 'Dark logo',
  bannerBase64: 'Classic dialog banner',
};
function psadtBrandingFields(settings) {
  const branding = settings.psadtBranding || {};
  return `<section class="psadt-branding" aria-labelledby="psadt-branding-heading"><h3 id="psadt-branding-heading">PSADT appearance for ${esc(state.tenant.name)}</h3><p class="muted">Customer branding is included in future builds for this customer. Rebuild existing packages to apply changes. Application icons stay separate.</p><div class="field-grid"><label>Dialog style<select name="psadt-dialogStyle"><option value="">Toolkit default</option>${['Fluent', 'Classic'].map((value) => `<option value="${value}" ${branding.dialogStyle === value ? 'selected' : ''}>${value}</option>`).join('')}</select></label><label>Accent color<input name="psadt-accentColor" value="${esc(branding.accentColor || '')}" placeholder="Toolkit default · #RRGGBB" pattern="#[0-9A-Fa-f]{6}" maxlength="7"><small>Leave blank to use the toolkit default.</small></label></div><div class="psadt-branding-assets">${Object.entries(
    psadtBrandingAssets,
  )
    .map(
      ([key, label]) =>
        `<div class="psadt-branding-asset" data-psadt-asset="${key}"><label>${label}<input type="file" data-psadt-upload="${key}" accept=".png,image/png" aria-describedby="psadt-upload-help"></label><div class="psadt-branding-preview ${key === 'logoDarkBase64' ? 'dark-preview' : ''}" data-psadt-preview="${key}"></div><button type="button" data-psadt-remove="${key}" hidden>Remove ${label.toLowerCase()}</button></div>`,
    )
    .join(
      '',
    )}</div><p id="psadt-upload-help" class="muted">PNG only, up to 256 KiB per image and 2048 × 2048 pixels. Without a light logo, packages use their application icon. Dark dialogs fall back to the customer light logo, then the application icon. The banner falls back to the toolkit default.</p><p class="error-text" data-psadt-error role="alert"></p><p data-psadt-status role="status" aria-live="polite"></p></section>`;
}
async function psadtReadPng(file) {
  if (file.size > 262144) throw Error('Choose a PNG no larger than 256 KiB.');
  const bytes = new Uint8Array(await whileWaiting(file.arrayBuffer()));
  if (
    bytes.length < 33 ||
    ![137, 80, 78, 71, 13, 10, 26, 10].every((v, i) => bytes[i] === v) ||
    String.fromCharCode(...bytes.slice(12, 16)) !== 'IHDR'
  )
    throw Error('Choose a valid PNG image.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    width = view.getUint32(16),
    height = view.getUint32(20);
  if (!width || !height || width > 2048 || height > 2048)
    throw Error('PNG dimensions must be between 1 and 2048 pixels per side.');
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary),
    image = new Image();
  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(Error('The PNG cannot be decoded. Choose another image.'));
    image.src = 'data:image/png;base64,' + base64;
  });
  if (image.naturalWidth !== width || image.naturalHeight !== height)
    throw Error('The PNG dimensions are inconsistent.');
  return base64;
}
function bindPsadtBranding(form) {
  if (!form || psadtBrandingForms.has(form)) return;
  const saved = state.tenant.settings.psadtBranding,
    stored = state.tenant.brandingImages || [];
  // The images are no longer in the state payload. Until they arrive the form must not be
  // saved, because a save sends the branding it holds and would drop the stored images.
  const entry = {
    scope: tenantId,
    branding: { ...saved },
    hadBranding: saved !== undefined,
    pending: new Set(),
    versions: {},
    imagesPending: stored.length > 0,
  };
  psadtBrandingForms.set(form, entry);
  const active = () => form.isConnected && entry.scope === tenantId;
  const error = /** @type {HTMLElement} */ (form.querySelector('[data-psadt-error]')),
    status = /** @type {HTMLElement} */ (form.querySelector('[data-psadt-status]'));
  const preview = (key) => {
    const node = form.querySelector(`[data-psadt-preview="${key}"]`);
    node.replaceChildren();
    if (entry.branding[key]) {
      const image = document.createElement('img');
      image.src = 'data:image/png;base64,' + entry.branding[key];
      image.alt = psadtBrandingAssets[key] + ' preview';
      node.append(image);
    } else node.textContent = psadtBrandingFallback[key];
    form.querySelector(`[data-psadt-remove="${key}"]`).hidden = !entry.branding[key];
  };
  for (const key of Object.keys(psadtBrandingAssets)) {
    preview(key);
    const input = form.querySelector(`[data-psadt-upload="${key}"]`);
    input.onchange = async () => {
      const file = input.files[0];
      if (!file) return;
      const version = (entry.versions[key] || 0) + 1;
      entry.versions[key] = version;
      entry.pending.add(key);
      error.textContent = '';
      status.textContent = 'Checking image…';
      try {
        const base64 = await psadtReadPng(file);
        if (!active() || entry.versions[key] !== version) return;
        entry.branding[key] = base64;
        preview(key);
        status.textContent =
          psadtBrandingAssets[key] + ' ready. Save settings to apply it to future builds.';
      } catch (caughtError) {
        const problem = /** @type {BrowserServiceError} */ (caughtError);

        if (active() && entry.versions[key] === version) {
          error.textContent = problem.message;
          status.textContent = '';
        }
      } finally {
        if (entry.versions[key] === version) {
          entry.pending.delete(key);
          input.value = '';
        }
      }
    };
    form.querySelector(`[data-psadt-remove="${key}"]`).onclick = () => {
      entry.versions[key] = (entry.versions[key] || 0) + 1;
      entry.pending.delete(key);
      delete entry.branding[key];
      input.value = '';
      error.textContent = '';
      preview(key);
      status.textContent =
        psadtBrandingAssets[key] +
        ' removed. Save settings to use: ' +
        psadtBrandingFallback[key] +
        '.';
    };
  }
  if (entry.imagesPending)
    scoped('/psadt-branding')
      .then((full) => {
        if (!active()) return;
        for (const key of Object.keys(psadtBrandingAssets))
          if (full[key] !== undefined && !entry.versions[key]) entry.branding[key] = full[key];
        entry.imagesPending = false;
        for (const key of Object.keys(psadtBrandingAssets)) preview(key);
      })
      .catch(() => {
        if (active())
          error.textContent =
            'Branding images could not be loaded. Reload this page before saving settings.';
      });
}
function readPsadtBranding(form, data) {
  const entry = psadtBrandingForms.get(form);
  if (!entry || !form.isConnected || entry.scope !== tenantId)
    throw Error('The active customer changed. Open its settings again.');
  if (entry.imagesPending)
    throw Error('Branding images are still loading. Wait a moment, then save again.');
  if (entry.pending.size) throw Error('Wait for image validation to finish before saving.');
  const branding = { ...entry.branding };
  for (const key of ['dialogStyle', 'accentColor']) {
    const value = form.elements['psadt-' + key].value.trim();
    if (value) branding[key] = value;
    else delete branding[key];
    delete data['psadt-' + key];
  }
  if (branding.accentColor && !/^#[0-9a-f]{6}$/i.test(branding.accentColor))
    throw Error('Enter an accent color as #RRGGBB or leave it blank.');
  if (Object.keys(branding).length || entry.hadBranding) data.psadtBranding = branding;
  return entry.scope;
}
