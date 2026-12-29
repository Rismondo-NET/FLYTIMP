# 0.30.0 — Automatic EXE installation settings and removal

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

New application profiles default to automatic EXE removal. The package matches the
installed machine-wide application by product code or exact name and publisher,
verifies its architecture, and uses its registered quiet uninstall command. Native
MSI registrations use silent MSI removal. A manifest-declared Inno, Nullsoft or Burn
installer can supply its documented silent switches when only UninstallString exists.
Missing or ambiguous identity, architecture, or silent commands stop removal.

The Installation page offers **Use packaged installer** for EXEs that also perform
removal. It resolves the package's actual EXE path, including ZIP payloads, and needs
only the documented silent removal arguments. Explicit installed paths and registry
keys remain available. Custom scripts still take precedence. Existing saved commands
retain their behavior; there is no automatic rewrite of customer profiles or packages.

WinGet imports now include inherited and variant-specific Custom switches alongside
silent arguments. An optional WinGet package ID on another source can supply settings
only when version, payload hash and a unique compatible variant agree. Automatic
installation with empty arguments uses the selected release's metadata. Unknown EXEs
without verified silent arguments stop the build and request a documented override;
the factory does not execute installers to guess switches.

Manual command and detection overrides are under Advanced installation settings.
New profiles can use existing registered-application detection without typing paths.
That detection still requires a verifiable installed executable or native MSI identity.
Install/uninstall validation on endpoints remains necessary for vendor-specific behavior.

This release also includes the startup fix: the authenticated identity appears before
workspace loading completes, with a loading indicator and retry for failed requests.

No dependency or database migration is required. Updated behavior applies to new builds.

Live Entra sign-in was not retested.
