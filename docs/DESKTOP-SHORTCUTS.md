# FLYTIMP · Desktop shortcut suppression

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Open **Applications → Edit → Desktop shortcuts**, enable **Suppress desktop shortcuts**, and save. The option is per recipe, defaults off, and is preserved in shared-library recipes and customer enrollments. Build a new package to apply it; saving a recipe does not rewrite or assign existing Intune apps.

## Method selection

Current user profiles permit documented installer switches, but reject file-based shortcut cleanup and configured shortcut targets. The cleanup behavior below applies to SYSTEM packages; see [Installation context](INSTALLATION-CONTEXT.md).

1. Custom suppression arguments for the actual MSI or EXE installer type, if supplied.
2. Otherwise a matching catalogue profile's documented vendor switch.
3. Otherwise targeted PSADT cleanup using the configured executable targets. If none are entered, an EXE detection filename plus detection folder supplies the target.
4. If none is available, the build fails with a configuration message. Custom install overrides always require cleanup targets because generated arguments cannot control an arbitrary script.

Initial profiles cover **Firefox** (MSI `DESKTOP_SHORTCUT=false`, EXE `/DesktopShortcut=false`) and **VS Code** (EXE `/MERGETASKS` excluding `desktopicon`). Firefox's conflicting desktop setting is replaced while other flags remain. VS Code tasks are merged, preserving existing choices such as `!runcode`. Custom arguments are appended as entered: remove conflicts from Install arguments and verify vendor documentation.

There is no universal MSI property or EXE switch. Inno Setup task names are chosen by each application author, so the platform does not assume every Inno installer has a `desktopicon` task. MSI bytes and vendor signatures remain untouched.

Version 0.10.1 adds **Nextcloud Desktop** for both catalogues using MSI `NO_DESKTOP_SHORTCUT=1`, preserving other installer properties. [Nextcloud documents](https://docs.nextcloud.com/server/stable/admin_manual/desktop/massdeployment.html) that this choice is remembered across upgrades. It does not retroactively remove the shortcut feature from existing installations; changing installed features requires a separate, tested maintenance configuration. The platform does not inject `REMOVE=DesktopShortcut` during initial installation.

## Cleanup behavior and limits

PSADT snapshots desktop `.lnk` files before pre-install/pre-repair hooks and removes matching new or changed links after post-install/post-repair hooks. It compares full resolved executable targets, not shortcut names, and logs removal to the configured PSADT log.

- Covers the Public desktop and, for a non-SYSTEM deployment, the installing user's resolved Desktop. Normal Intune SYSTEM packages cover the Public desktop only.
- Keeps unchanged pre-existing shortcuts, unrelated shortcuts, documents and Start menu entries. The Intune/Company Portal logo is unaffected.
- No recursion, deletion wildcards, `.url` processing or deletion of `.lnk` reparse points. Only exact executable targets are accepted. Avoid shared launchers such as `cmd.exe` as an application target.
- Does not sweep every user profile, create a logon task or continuously enforce the setting. Other user profiles, advertised shortcuts without resolvable executable targets, and icons created later by vendor updaters may need custom deployment/remediation scripts.

Vendor flags prevent creation where supported. Cleanup removes qualifying shortcuts afterwards, so an icon may briefly appear during setup. This option does not remove every existing desktop icon for an application.

## Expanding support

Maintain profiles in `catalog/desktop-shortcuts.json`, keyed by Evergreen/WinGet IDs. Installer types have an argument key/value or Inno task exclusion. Include a primary source and test clean installation and update. The UI loads profiles from the server; the worker selects the method for the actual installer, including the inner MSI/EXE in a ZIP.

Custom arguments and targets are editable in the web console without modifying the catalogue. Shared recipes let an MSP reuse them across customers. Policy, profile and helper changes participate in the package fingerprint, preventing reuse with different shortcut behavior. Cleanup helpers are included in optional PSADT script signing.

Sources: [Firefox MSI](https://support.mozilla.org/en-US/kb/deploy-firefox-msi-installers), [Firefox EXE](https://firefox-source-docs.mozilla.org/browser/installer/windows/installer/FullConfig.html), [VS Code installer](https://github.com/microsoft/vscode/blob/main/build/win32/code.iss), [Inno command-line options](https://jrsoftware.org/ishelp/topic_setupcmdline.htm).
