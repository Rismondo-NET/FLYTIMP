# Package Factory Console 0.18.2

13 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Update requirements for Brave, draw.io and Thunderbird use stable, architecture-checked executables rather than release-specific uninstall keys. The shared catalogue detection profiles apply to new drafts and to existing automatic recipes with recognizable generated registry keys and no custom file probe. Explicit custom paths, unrelated registry keys and custom detection scripts are preserved.

Brave can register a 64-bit installation in the 32-bit registry view. draw.io EXE installations do not have the MSI UpgradeCode used by an MSI package. Thunderbird uninstall keys include version, architecture and language. These identities previously missed otherwise installed applications. Known profiles now use the executable file version and do not combine it with stale MSI registration versions. Thunderbird profiles with an explicit ESR/current channel also verify the installed channel file.

Generated requirement and detection scripts accept `-Explain` for interactive troubleshooting. It shows the probed path, expected architecture, installed/target versions, and eligibility or failure reason. Normal Intune execution still produces only its expected Boolean requirement or detection output. An absent, incompatible, unreadable or equal/newer installation is never made eligible for an update merely to work around a failed check.

Program Files paths resolve consistently under 32-bit and 64-bit PowerShell. Architecture restrictions remain: an x64 package does not qualify an x86 installation. A separate x86 profile/package is required to update an existing x86 application; architecture migration is not implicit.

## Existing packages

Changed generator sources and detection-profile data invalidate build reuse. Build again to generate corrected scripts. Existing package artifacts and already published Intune scripts are immutable in this release and are not rewritten automatically. Rebuilding the console does not silently patch a published application or change its assignments. Review and publish the rebuilt application through the existing deployment workflow.

An x64 update does not qualify an x86 installation. Installation on devices was not tested.

The health endpoint now reads the version from `package.json`.
