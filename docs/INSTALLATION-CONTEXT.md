# FLYTIMP installation context

[Documentation home](README.md) · [Application sources](APPLICATION-SOURCES.md)

Installation context determines which Windows identity runs the package and where detection looks for the installed application. Existing profiles and historical builds default to **All users (SYSTEM)**. Current-user installation starts disabled and needs explicit administrator enablement for the destination.

| Choice | Execution and detection | Typical use |
| --- | --- | --- |
| All users (SYSTEM) | Intune runs as SYSTEM; generated detection checks machine registration and matching payloads | Machine-wide MSI/EXE installation, MSP patches, script bundles and MSIX provisioning |
| Current user | Intune runs with the user's permissions; generated detection/requirements check that user's application registration | An installer supporting per-user MSI/EXE installation or MSIX/APPX package or bundle registration |

Execution context and assignment target have separate meanings. Targeting a user group does not convert a SYSTEM package into a user installer. Choosing Current user does not elevate a machine installer.

## Enable a destination

1. As a platform administrator, open **Settings → Package defaults → Installation context → Manage policy**.
2. Enable **user installations on this platform**.
3. Enable **local user packaging** for Local packaging, or add the intended connected customer.
4. Save the reviewed policy. Customer enablement binds both the customer ID and its current directory ID.

If the directory changes, review and enable the new destination. An unreadable or invalid policy leaves user installation disabled. Turning the policy off blocks new user packaging/publication actions; it does not undo apps or assignments already accepted by Intune.

## Create the profile

In the application editor, choose **Installation context → Current user** and select compatible media. An MSI/EXE source must support the intended scope. FLYTIMP reports a user-only, machine-only or undeclared scope mismatch rather than treating it as compatible. Manual and custom media need reviewed installer configuration and scope evidence through the supported workflow.

Once the profile has build or deployment history, its context is locked. Choose **Clone as new profile** to change it, then review source, detection, requirements, customization and target population. The original build and Intune app keep their context. In-place package updates cannot change an existing Intune app's run account.

Inspect the build's **Installation plan** before publishing. It records the context, registration scope, source variant and engine. Publication and lifecycle guards compare the saved profile, build and live Intune context; unknown or changed live context blocks the action until reviewed.

## MSI and EXE behavior

Machine MSI generation supplies `ALLUSERS=1` unless reviewed arguments already specify `ALLUSERS`. The generator checks the resolved arguments and transforms: a per-user outcome under SYSTEM fails before packaging. Machine detection excludes an installation registered only to SYSTEM's user profile. Wrapper MSIs need the wrapped application's detection and removal behavior.

For Current user, use media and arguments that install without administrator privileges and detection scoped to that user. Do not use a machine registry/file probe as evidence of a per-user installation. Test with a standard user, including a second user whose registration should remain untouched.

## MSIX and APPX packages and bundles

An MSIX/APPX source can support either context. SYSTEM provisioning makes the package available to users through device provisioning. Current-user generation uses `Add-AppxPackage` for that user's registration; detection, update applicability and removal use the same user scope.

Current-user MSIX/APPX requires a valid signature matching the verified publisher. Supported dependency packages must be standalone MSIX/APPX files pinned by SHA256 and signed by their manifest publisher. Store-license requirements and bundle-only dependencies block this workflow. Intune Win32 prerequisites and MSIX framework dependencies are separate controls.

If endpoint registration fails, check sideloading policy and trust for the primary and dependency publishers. Do not treat a completed build as endpoint registration evidence.

## Restrictions and relationships

- MSP patches and script-only sources require All users (SYSTEM).
- Current-user packages disable the shared running-app policy. File-based desktop-shortcut cleanup and configured shortcut targets are unavailable; a documented installer switch can still suppress shortcuts.
- Updater policies that write machine registry settings are unavailable for Current user. Review installer-argument-only policies where supported.
- Dependencies and version relationships require observed compatible contexts. The platform blocks cross-context Win32 dependencies and context changes during assignment handover, transition, recovery and content replacement.

Custom hooks execute in the package's chosen context. Review paths and permissions before reusing SYSTEM-oriented scripts in a user profile. Company branding does not alter execution privileges.

## Validate and recover

The Proxmox VM runner executes scenarios as SYSTEM and cannot establish Current user lifecycle success. Use designated standard-user endpoints for clean install, upgrade, detection, applicability, uninstall, publisher trust and isolation from other users. Native ARM64 user packages need a matching endpoint too.

For **User installations disabled**, ask the platform administrator to review destination enablement. For **Installation context locked**, clone the profile. For **Conflicting installation settings**, correct source scope, MSI properties/transforms or customization. For a changed or unknown live context, refresh and review the existing Intune app before choosing a fresh publication. Rebuilding cannot change the context of a previously created app.

Current-user builds also undergo [static installer checks](STATIC-INSTALLER-CHECKS.md): a known EXE elevation requirement or effective MSI machine structure blocks incompatible user packaging. A plausible result is not endpoint proof. [Update resilience](UPDATE-RESILIENCE.md) can write HKCU markers, but the optional SYSTEM [health scripts](REMEDIATIONS.md) do not read them.

See [0.39.0](RELEASE-0.39.0.md) and [0.40.0](RELEASE-0.40.0.md) for release boundaries.
