const scriptFields = [
  [
    'detectionScript',
    'Custom detection',
    'When the target version or newer is installed, exit 0 with a message on standard output and leave standard error empty. Otherwise exit 1. Intune treats any output, even False, as detected on a clean exit.',
  ],
  [
    'requirementScript',
    'Custom update requirement',
    'Exit 0 and output only True for an eligible older installation or False to skip it. Leave this blank to use the generated requirement when available.',
  ],
  ['preInstallScript', 'Pre-install'],
  ['postInstallScript', 'Post-install'],
  ['preUninstallScript', 'Pre-uninstall'],
  ['postUninstallScript', 'Post-uninstall'],
  ['preRepairScript', 'Pre-repair'],
  ['postRepairScript', 'Post-repair'],
  ['installScript', 'Install override'],
  ['uninstallScript', 'Uninstall override'],
  ['repairScript', 'Repair override'],
];
function downloadPolicyFields(recipe) {
  return `<label class="full-width" ${recipe.source === 'winget' ? '' : 'hidden'}>WinGet download verification<select name="downloadPolicy"><option value="source-verified">WinGet manifest and SHA-256</option><option value="approved-hosts" ${recipe.downloadPolicy === 'approved-hosts' ? 'selected' : ''}>Manifest SHA-256 and approved hosts</option></select><small>Verify the selected manifest's checksum before packaging. Choose approved hosts to restrict every redirect destination as well.</small></label>`;
}
function bindDownloadPolicy(form) {
  const source = form.elements.namedItem('source'),
    policy = form.elements.namedItem('downloadPolicy'),
    hosts = form.elements.namedItem('allowedHosts');
  if (!source || !policy || !hosts) return;
  const update = () => {
    const winget = source.value === 'winget',
      verified = winget && policy.value !== 'approved-hosts';
    policy.closest('label').hidden = !winget;
    hosts.required = !['custom', 'vendor'].includes(source.value) && !verified;
    const helper = form.querySelector('[data-download-host-help]');
    if (helper)
      helper.textContent =
        source.value === 'vendor'
          ? 'The vendor feed specifies its own download hosts.'
          : verified
            ? 'WinGet follows public HTTPS redirects and verifies the manifest SHA-256. This list applies when you choose approved hosts.'
            : "Comma-separated hostnames. Include the vendor's redirect destinations.";
  };
  source.addEventListener('change', update);
  policy.addEventListener('change', update);
  update();
}
function recipeScriptFields(r) {
  return `<details class="script-editor"><summary>Detection and PowerShell scripts${scriptFields.some(([k]) => r[k]) ? ' · customized' : ''}</summary><label>Detection mode<select name="detectionMode"><option value="automatic">Generated version detection</option><option value="custom" ${r.detectionMode === 'custom' ? 'selected' : ''}>Custom PowerShell detection</option></select></label><p>Generated detection checks whether the target version or newer is installed. The update-only requirement checks whether an existing installation needs this version.</p><p>Scripts receive <code>$FactoryTargetVersion</code>, <code>$FactoryArchitecture</code> and <code>$FactoryAppName</code>. Hooks also have the PSADT session and functions. They run on the endpoint in the app’s installation context. Use <code>throw</code> to fail a hook. Install/uninstall overrides replace the generated installer command.</p>${scriptFields.map(([key, label, help]) => `<details><summary>${label}${r[key] ? ' · configured' : ''}</summary><label>${label} PowerShell${help ? '<small>' + help + '</small>' : ''}<textarea class="code-editor" name="${key}" rows="9" spellcheck="false" maxlength="50000">${esc(r[key])}</textarea></label></details>`).join('')}<button type="button" id="validate-recipe-scripts">Check PowerShell syntax</button><p id="script-validation" role="status"></p><p class="muted">Optional code signing includes these custom files. Rebuild to include script changes. Existing Intune apps receive them through content refresh.</p></details>`;
}
function bindRecipeScripts(base) {
  $('#validate-recipe-scripts').onclick = async () => {
    const form = $('#application-form'),
      button = $('#validate-recipe-scripts');
    button.disabled = true;
    try {
      const value = {
        ...base,
        .../** @type {import('../types/wire.js').JsonObject} */ (
          /** @type {unknown} */ (Object.fromEntries(new FormData(form)))
        ),
        filters: JSON.parse(form.filters.value),
        allowedHosts: form.allowedHosts.value
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        requireSignature: form.requireSignature.checked,
        msixDependencies: JSON.parse(form.msixDependencies.value || '[]').length
          ? JSON.parse(form.msixDependencies.value)
          : undefined,
        ...readRecipeShortcutFields(form),
      };
      for (const k of [
        'manualUrl',
        'manualVersion',
        'manualSha256',
        'wingetId',
        'archiveInstaller',
        'detectionRegistryKey',
        'uninstallRegistryKey',
      ])
        if (!value[k]) delete value[k];

      const result = await scoped('/scripts/validate', 'POST', value);
      $('#script-validation').textContent = result.message;
    } catch (caughtError) {
      const e = /** @type {BrowserServiceError} */ (caughtError);

      $('#script-validation').textContent = e.message;
    } finally {
      button.disabled = false;
    }
  };
}
