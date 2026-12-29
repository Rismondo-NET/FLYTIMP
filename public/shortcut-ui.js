function recipeShortcutFields(r) {
  return `<details class="script-editor" ${r.suppressDesktopShortcut ? 'open' : ''}><summary>Desktop shortcuts${r.suppressDesktopShortcut ? ' · suppressed' : ''}</summary><label><input type="checkbox" name="suppressDesktopShortcut" ${r.suppressDesktopShortcut ? 'checked' : ''}>Suppress desktop shortcuts</label><p id="desktop-shortcut-status" role="status"></p><div class="field-grid"><label>Custom MSI suppression arguments<input name="desktopShortcutMSIArgs" value="${esc(r.desktopShortcutMSIArgs)}" maxlength="2000" placeholder="Vendor property, if documented"><small>Optional. Overrides the catalogue method for MSI installers; appended to Install arguments.</small></label><label>Custom EXE suppression arguments<input name="desktopShortcutEXEArgs" value="${esc(r.desktopShortcutEXEArgs)}" maxlength="2000" placeholder="Vendor switch, if documented"><small>Optional. Overrides the catalogue method for EXE installers; remove conflicting Install arguments.</small></label><label class="full-width">Executable targets for shortcut cleanup<textarea name="desktopShortcutTargets" rows="3" spellcheck="false" placeholder="%ProgramFiles%\\Vendor\\App\\app.exe">${esc((r.desktopShortcutTargets || []).join('\n'))}</textarea><small>One exact executable path per line, no wildcards. Empty uses the recipe’s detection folder and EXE filename.</small></label></div><p class="muted">Cleanup covers the Public desktop and the installing user’s desktop. Intune SYSTEM installs cover the Public desktop only. It removes new or changed .lnk shortcuts pointing to the configured executables; unchanged shortcuts remain. Start menu entries and the Intune/Company Portal app logo are unaffected. Later vendor updates or other user profiles may need a custom script.</p><p class="muted">Optional and off by default. Applies to new builds; existing deployments are not changed by saving this recipe.</p></details>`;
}
function readRecipeShortcutFields(form) {
  return {
    suppressDesktopShortcut: form.suppressDesktopShortcut.checked,
    desktopShortcutTargets: form.desktopShortcutTargets.value
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
function bindRecipeShortcuts(profiles) {
  const form = $('#application-form'),
    status = $('#desktop-shortcut-status');
  const update = () => {
    if (!form.suppressDesktopShortcut.checked) {
      status.textContent = 'Installer default: no shortcut suppression is added.';
      return;
    }
    const identity =
        form.source.value +
        ':' +
        (form.source.value === 'winget' ? form.wingetId.value : form.evergreenName.value),
      profile = profiles.find((p) =>
        p.ids.some((id) => id.toLowerCase() === identity.toLowerCase()),
      );
    const native = profile
      ? ['msi', 'exe']
          .filter((type) => profile[type])
          .map((s) => s.toUpperCase())
          .join(' / ')
      : '';
    const targets =
      form.desktopShortcutTargets.value.trim() ||
      (/\.exe$/i.test(form.detectionFile.value) && form.detectionPath.value.trim());
    const override = form.installScript.value.trim();
    status.textContent = override
      ? targets
        ? 'Custom install override: targeted desktop cleanup will run after installation.'
        : 'Custom install override: enter an executable target for desktop cleanup.'
      : form.desktopShortcutMSIArgs.value.trim() || form.desktopShortcutEXEArgs.value.trim()
        ? 'Custom installer arguments will be used for the configured installer type. Other types use a catalogue method or targeted cleanup.'
        : native
          ? `${profile.name}: documented ${native} installer method available. The build selects the method for the actual installer.`
          : targets
            ? 'No catalogue switch for this app. PSADT will clean up shortcuts created or changed during installation that point to the target executable.'
            : 'Configuration needed: supply documented MSI/EXE arguments or an exact executable target. Suppression will not silently proceed without a method.';
  };
  form.oninput = update;
  form.onchange = update;
  update();
}
