# FLYTIMP 0.40.0

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release stops a source problem from failing every day and gives it a way out. A profile whose source no longer offers a compatible installer now raises **one** issue instead of a failed check each day, and a WinGet profile can be switched to the installer family that still works, keeping its assignments. ZIP downloads are offered only when the source names the installer inside them, and MSIX/APPX packages can install for the current user. The package generator changed, so every application builds its package once more; see [Upgrade notes](#upgrade-notes).

## Source problems

- **One issue, not a daily failure:** when a scheduled check fails because no installer variant fits the profile (`NO_COMPATIBLE_VARIANT`) or the profile's scope filter contradicts its installation context, the console records one **Source needs review** issue for the profile. While the source and the profile stay the same, later scheduled checks record nothing new: no failed job and no new Home item. Checks continue on schedule, and **Check now** still reports its result. When the source or the profile changes, the issue is evaluated again. Pausing a profile's updates still does not stop its source checks.
- **Dismiss until the source changes:** the issue can be dismissed from Home. It stays hidden until the source or the profile changes, then appears again.
- **Switch this profile's installer family:** when a WinGet source no longer offers a compatible installer of the profile's family but offers another one (for example draw.io, whose MSI is now declared per user while its EXE installs for all users), the issue and the failed job offer **Review installer-family switch**. The review shows the current and new installer type, arguments, detection and uninstall method, and what happens on devices. Confirming changes **this** profile: its assignments, rings, update policy and history stay. Custom install, detection and uninstall settings are reset to the new family's defaults, which the review lists. The installation context never changes.
- **Devices move to the new family:** the first app published after a switch supersedes the profile's earlier Intune apps and uninstalls them before installing the new family. Devices keep the old family until the new app reaches their assignments. A switch is refused while a build or publication of the profile is running, and when more than ten earlier apps would have to be superseded.

## ZIP downloads

- **WinGet:** a ZIP is offered only when its manifest names exactly one MSI or EXE inside the archive with a safe relative path. The path is filled in for new profiles, and the named installer's type and silent switches apply. Portable ZIPs, and ZIPs that name no installer or several, are listed with the reason and cannot be selected.
- **Evergreen:** Evergreen does not describe what its ZIP downloads contain, so they are listed but disabled unless a reviewed catalogue entry supplies the installer path.
- **Existing profiles:** profiles that already have an installer path inside a ZIP keep working unchanged. A ZIP never replaces the direct installer an existing profile uses.

## Current-user MSIX/APPX

- MSIX and APPX packages have no installation scope of their own, so both contexts accept them: **All users** provisions the package for every user as before, and **Current user** registers it for the signed-in user only (`Add-AppxPackage`). Detection, update requirements and removal consider only that user's registration. The package never provisions and never changes other users.
- Current-user packages need a valid publisher signature and publisher verification in the profile. Packages that need a Store license or depend on bundle-only packages are refused before packaging, with the reason. Dependency packages must be standalone MSIX/APPX files, pinned by SHA-256 and signed by their manifest publisher. Custom sources accept a standalone MSIX/APPX as their installer.
- When registration fails on a device, the error says to enable app sideloading and to make sure Windows trusts the package's publisher.
- Current-user installation stays off until a platform administrator enables it, as in 0.39.0.

## Maintenance

- JavaScript is type-checked (Node and browser), syntax checks find every source file automatically, and formatting covers the maintained catalogue and type files. Continuous integration runs these checks.
- Pushing a stable version tag builds and verifies the release package on the designated build machine. Publishing a release stays a separate, reviewed step.

## Upgrade notes

- **One-time rebuild:** the package generator changed, so every application with an update policy builds its package once more after the upgrade. Versions already in Intune are not uploaded again.
- **Home:** existing daily failures of the same source problem collapse into one **Source needs review** item.
- **ZIP profiles:** a WinGet or Evergreen profile that selected a ZIP without an installer path could not build before. It now reports the ZIP as unavailable, with the reason, until a path is supplied or its installer family is switched.

## Known limitations

- Installer-family switches are offered for WinGet profiles only.
- A WinGet ZIP profile keeps the installer path it was created with. If a later version of the archive names a different file, its build fails until the path in the profile is corrected.
- Current-user MSIX has been verified with automated tests, not yet on enrolled devices. VM validation still runs packages as SYSTEM and does not validate current-user packages.
