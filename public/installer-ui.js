/** @param {unknown} value @returns {string} */
const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
/** @param {BrowserRecipe & {installArgsMode?: 'source' | 'override', installArgsProfile?: {installArgsMode?: 'source' | 'override', installArgsNeedsReview?: boolean}, upgradeBehaviorOverride?: 'uninstallPrevious', failedUpdateDays?: number}} [recipe] */
export function installerFields(recipe = {}) {
  const mode =
    recipe.uninstallMode ||
    (recipe.uninstallRegistryKey ? 'registry' : recipe.uninstallFile ? 'executable' : 'automatic');
  const needsReview =
    !recipe.installArgsMode &&
    (recipe.installArgsProfile?.installArgsNeedsReview ?? !!recipe.installArgs?.trim());
  const argumentMode =
    recipe.installArgsMode ||
    (needsReview ? '' : recipe.installArgsProfile?.installArgsMode || 'source');
  return `<section data-installer-settings><h3>Installation and removal</h3><p>Use the selected release’s silent switches and MSI properties, or supply your own arguments.</p>
    ${needsReview ? '<p class="notice" data-install-arguments-review>The profile has saved install arguments. Review them or switch to the selected release’s arguments. <button type="button" data-follow-install-source>Follow the source</button></p>' : ''}
    <label>EXE removal method<select name="uninstallMode">${[
      ['automatic', 'Automatic — use the installed application'],
      ['installer', 'Use packaged installer'],
      ['executable', 'Use an installed uninstall executable'],
      ['registry', 'Use a specific registry entry'],
    ]
      .map(([v, t]) => `<option value="${v}" ${mode === v ? 'selected' : ''}>${t}</option>`)
      .join('')}</select></label>
    <p data-uninstall-help></p>
    <label data-uninstall-field="installer executable registry">Silent removal arguments<input name="uninstallArgs" value="${escape(recipe.uninstallArgs)}" maxlength="2000"><small>Use the vendor’s documented removal switches. A quiet registry command already includes its own switches.</small></label>
    <details data-installer-advanced><summary>Advanced installation settings</summary><div class="field-grid">
    <label>Install argument source<select name="installArgsMode">
      ${argumentMode === '' ? '<option value="" selected>Keep saved arguments</option>' : ''}
      <option value="source" ${argumentMode === 'source' ? 'selected' : ''}>Follow selected release</option>
      <option value="override" ${argumentMode === 'override' ? 'selected' : ''}>Use custom arguments</option>
    </select></label>
    <label>Install arguments<input name="installArgs" value="${escape(recipe.installArgs)}" maxlength="2000"><small>Follow selected release to use its EXE switches or MSI properties. EXEs without source switches require a documented silent override.</small></label>
    <label>Installer upgrade behavior<select name="upgradeBehaviorOverride">
      <option value="">Follow selected release</option>
      <option value="uninstallPrevious" ${recipe.upgradeBehaviorOverride === 'uninstallPrevious' ? 'selected' : ''}>Uninstall previous</option>
    </select><small>Uninstall previous removes the detected older version before installing. It requires automatic detection and update recovery.</small></label>
    <input type="hidden" name="installMode" value="automatic">
    <label class="full-width"><input name="updateResilience" type="checkbox" ${recipe.updateResilience !== 'off' ? 'checked' : ''}>Record update failures on the device and verify the install (recommended)<small>Keeps failed updates eligible for retry and checks the installed version before reporting success.</small></label>
    <label>Failed-update retry window (days)<input name="failedUpdateDays" type="number" min="1" max="365" step="1" value="${escape(recipe.failedUpdateDays)}" placeholder="7"><small>Leave empty to use the 7-day default.</small></label>
    <label data-uninstall-field="executable">Installed uninstall executable<input name="uninstallFile" value="${escape(recipe.uninstallFile)}" placeholder="%ProgramFiles%\\Vendor\\App\\uninstall.exe"><small>Path on the target device. To reuse the download, select Use packaged installer above.</small></label>
    <label data-uninstall-field="registry">Quiet uninstall registry key (HKLM)<input name="uninstallRegistryKey" value="${escape(recipe.uninstallRegistryKey)}"></label>
    <label>Detection folder<input name="detectionPath" value="${escape(recipe.detectionPath)}"></label><label>Detection filename<input name="detectionFile" value="${escape(recipe.detectionFile)}"></label>
    <label>Registry version key (HKLM)<input name="detectionRegistryKey" value="${escape(recipe.detectionRegistryKey)}"></label>
    <label>Installer inside ZIP<input name="archiveInstaller" value="${escape(recipe.archiveInstaller)}" placeholder="x64/setup.msi"></label>
    <label class="full-width">MSIX/APPX dependency packages (JSON)<textarea name="msixDependencies" rows="3">${escape(JSON.stringify(recipe.msixDependencies || [], null, 2))}</textarea><small>For Current user, supply standalone dependencies with an HTTPS uri or a custom-source relative path, and a sha256 for each. Download hosts must be approved in this profile.</small></label>
    </div><p>Automatic removal matches the application’s registered identity. Leave detection overrides empty to use registered application detection for these removal methods. Custom lifecycle scripts take precedence.</p></details></section>`;
}
/** @param {BrowserForm} form @param {import('../types/wire.js').JsonObject} data */
export function readUpdateResilienceField(form, data) {
  if (form.elements.updateResilience.checked) delete data.updateResilience;
  else data.updateResilience = 'off';
  if (!data.installArgsMode) delete data.installArgsMode;
  else if (data.installArgsMode === 'source') data.installArgs = '';
  if (!data.upgradeBehaviorOverride) delete data.upgradeBehaviorOverride;
  const failedUpdateDays = String(data.failedUpdateDays ?? '').trim();
  if (failedUpdateDays) data.failedUpdateDays = Number(failedUpdateDays);
  else delete data.failedUpdateDays;
}
/** @param {BrowserForm} form */
export function bindInstallerFields(form) {
  const mode = form.elements.uninstallMode;
  const argumentsMode = /** @type {HTMLSelectElement | null} */ (
    form.querySelector('[name="installArgsMode"]')
  );
  if (argumentsMode) {
    const updateArguments = () => {
      form.elements.installArgs.disabled = argumentsMode.value === 'source';
      const review = /** @type {HTMLElement | null} */ (
        form.querySelector('[data-install-arguments-review]')
      );
      if (review) review.hidden = argumentsMode.value !== '';
    };
    form.querySelector('[data-follow-install-source]')?.addEventListener('click', () => {
      argumentsMode.value = 'source';
      updateArguments();
    });
    argumentsMode.addEventListener('change', updateArguments);
    updateArguments();
  }
  const update = () => {
    for (const label of /** @type {NodeListOf<HTMLElement>} */ (
      form.querySelectorAll('[data-uninstall-field]')
    )) {
      label.hidden = !label.dataset.uninstallField.split(' ').includes(mode.value);
      // Keep values in the form so a saved override survives switching methods.
    }
    /** @type {HTMLElement} */ (form.querySelector('[data-uninstall-help]')).textContent = {
      automatic:
        'Find the exact application on the device and use its quiet uninstall command. No executable path is needed.',
      installer:
        'Run the EXE included in this package with the removal arguments below. You do not need to know its downloaded filename.',
      executable: 'Run the installed executable specified under Advanced installation settings.',
      registry:
        'Use QuietUninstallString from the registry key specified under Advanced installation settings.',
    }[mode.value];
    if (['executable', 'registry'].includes(mode.value))
      /** @type {HTMLDetailsElement} */ (form.querySelector('[data-installer-advanced]')).open =
        true;
  };
  mode.addEventListener('change', update);
  update();
}
