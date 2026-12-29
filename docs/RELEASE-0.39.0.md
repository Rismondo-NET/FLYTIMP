# FLYTIMP 0.39.0

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release adds **installation context**. An application profile can now install for **All users (SYSTEM)**, as before, or for the **Current user**. Current-user installation is off by default. Existing profiles keep installing for all users; the changes that affect them are listed under [Changes for all installations](#changes-for-all-installations) and [Upgrade notes](#upgrade-notes).

## Current-user installations (off by default)

- **Enable deliberately:** platform administrators turn the feature on under **Settings → Installation context → Manage policy**. It needs the platform switch and an entry for each customer, bound to that customer's directory. Local packaging has its own switch. A customer reconnected to another directory stops qualifying until it is added again. Turning the switch off stops new current-user builds and publications; existing deployments, reports and clean-up actions stay available.
- **Profiles:** new profiles choose **All users (SYSTEM)** or **Current user**. The choice is fixed once the profile has a build, publication or linked Intune app; clone the profile to change it.
- **Sources:** discovery reads the installation scope a source declares. WinGet installers declared for the user are shown with the reason instead of being hidden, and Visual Studio Code's Evergreen user and system downloads are told apart. An installer whose scope is not declared is never assumed to support current-user installation.
- **Packages:** current-user packages run PSADT without administrator rights and keep logs, cache and settings in the user's profile (`%LOCALAPPDATA%\FLYTIMP`). MSI arguments are checked against the MSI's own properties during the build, and a per-machine MSI is refused. A package started as SYSTEM or a service stops before any installer runs, with exit code **69041**.
- **Detection and removal:** detection, update requirements and uninstall consider only the signed-in user's installation, never another user's copy or a machine-wide copy. When Intune runs an uninstall with administrator rights (a user who is a local administrator), commands read from the user's registry are refused with exit code **69042**; Windows Installer removal, the packaged installer and custom uninstall scripts still run.
- **Intune:** apps are created with install behavior **User**, and update requirements run as the user. Before replacing an app's content or changing its settings, the console checks the installation context Intune reports and stops on any difference instead of changing it. Linking an existing app records the context Intune reports. Dependencies between contexts and current-user apps in provisioning lists are refused, because Intune does not document support for them.
- **Supported packages:** MSI and EXE installers, including one selected from an archive. Not supported for the current user: MSP patches, MSIX/APPX, script-only sources, custom-source transforms and patches, running-application policies, file-based desktop shortcut clean-up and updater policies that write the registry. The editor explains each disabled option.

## Changes for all installations

- **MSI installation scope:** a build now resolves the MSI's effective installation scope from its own properties and the command line. A system profile whose arguments make the MSI install per user (for example `ALLUSERS=2` with an MSI that sets `MSIINSTALLPERUSER=1`) fails with a message naming the values and the fix, instead of installing into the SYSTEM profile where no user can run it. **Applications → Intune apps → Scan MSI profiles** lists every MSI profile with its resolved scope.
- **Source scope changes:** a WinGet profile saved while the source declared no installation scope keeps working when the source later declares one, and keeps the installer it had before. When only an installer of another family remains, discovery says so instead of switching families.
- **No repeated failing builds:** an automatic build that failed for a packaging reason that cannot change on its own (installation scope, unsupported option, template mismatch) is not queued again until the recipe, release or packaging code changes. Manual builds still run.
- **Clearer failures:** errors carry a code and structured details. Job pages explain installation-context failures and offer the one likely next step.
- **Publishing:** after creating an Intune app, the console verifies the install behavior Intune recorded.
- **Inventory:** Intune apps show their installation context. Apps of the same product installed in another context are listed separately and are never offered for reuse.

## Upgrade notes

- **One-time rebuild:** the package generator changed, so every application with an update policy builds its package once more after the upgrade. Versions already in Intune are not uploaded again.
- **Check MSI profiles:** after upgrading, open **Scan MSI profiles** for each customer. A system profile listed with a mismatch fails its next build with `MSI_SCOPE_MISMATCH`; its current package in Intune is unaffected. Correct its installer arguments as the message describes.
- Current-user installation stays off until an administrator enables it.

## Known limitations

- **VM validation** runs packages as SYSTEM in the disposable guest and does not validate current-user packages.
- Current-user delivery has been verified with automated tests and a system-path check against Intune, but not yet on enrolled devices. Enable it for one pilot customer and a small test group first, with a standard user and a local administrator, and confirm installation, detection, update and removal before enabling it more widely.
