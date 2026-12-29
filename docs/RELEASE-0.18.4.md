# 0.18.4 — Shared installed-application detection

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Automatic detection no longer uses the Brave, draw.io or Thunderbird source-ID/path mapping introduced in 0.18.2. The same generator now discovers installed applications from machine registration metadata for every source. The obsolete mapping file is empty and is not loaded by the application.

## Detection behavior

- Read both HKLM uninstall registry views explicitly. Registry view does not establish application architecture.
- Match product name and publisher from the recipe, selected WinGet AppsAndFeaturesEntries or MSI metadata. Remove dotted version tokens and conventional locale/architecture suffixes from product names; retain channel and edition labels. Product identities are not inferred from source IDs.
- Resolve the matching registration's DisplayIcon as an executable path, never as a command. Check the actual PE architecture and corroborate the binary product name before using its numeric file version. This handles stale DisplayVersion values and changing uninstall keys.
- Retain native MSI UpgradeCode detection and cached MSI architecture checks. Registered executable detection also allows an MSI package's requirement script to find a matching EXE installation.
- Wrong architecture, publisher, product or registered channel does not qualify. An ambiguous matching installation fails closed. Any current/newer matching installation blocks an update even when an older copy exists.
- Explicit file probes, nonstandard registry probes and custom detection scripts remain available. This is machine installation detection; it does not scan other users' profiles. Products without enough usable registration/binary metadata still need an explicit probe. Channel identity comes from registration/source metadata, not private vendor-specific preference files.
- Selected WinGet registration metadata participates in the build fingerprint. Changed generator code invalidates package reuse. Existing built or published scripts are immutable: build and publish a new package to use this detector. Existing assignments are not rewritten by this console release.

The generator follows [Windows uninstall registration metadata](https://learn.microsoft.com/en-us/windows/win32/msi/uninstall-registry-key) and [WinGet AppsAndFeaturesEntries](https://github.com/microsoft/winget-pkgs/blob/master/doc/manifest/schema/1.10.0/installer.md).

## Upload recovery

Open job dialogs now refresh recovery changes even when a job remains failed. They ignore timestamp-only changes and discard responses after changing customer or closing the dialog. Recovery actions are protected from concurrent refreshes.

The generic architecture fix from 0.18.3 remains: publish the configured/evidenced application architecture instead of a feed's neutral installer label. Parameter preparation errors are distinguished from uploads that actually started.

If customer or application settings change, start a new reviewed deployment. The original error stays in the job history.

An x64 update does not qualify an x86 installation. Installation, removal and upgrades on devices were not tested.
