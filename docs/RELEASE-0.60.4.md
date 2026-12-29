# FLYTIMP 0.60.4

[Documentation home](README.md) · [FLYTIMP 0.60.3](RELEASE-0.60.3.md)

Setup checks the server before it changes anything, alerts survive long outages, and FLYTIMP can be removed cleanly.

**No packaging or build key change.** This release makes no package outdated.

## Installing and removing

- Setup checks the server first and names each problem and what to do.
- `Get-FLYTIMP.ps1` downloads a release, compares its checksum and opens setup. [Download and verify](INSTALL-DOWNLOAD.md)
- An interrupted setup can be tried again in the same folder and keeps your answers.
- `Remove.cmd` removes FLYTIMP from a server. Your data stays unless you ask for its deletion and confirm it. [Remove FLYTIMP](WINDOWS-INSTALLER.md#remove-flytimp)

## Notifications

- A failed alert is retried for 24 hours. The alert that has waited longest goes first, so one broken destination does not hold up the others.

## Console

- The navigation can be narrowed to icons and stays that way. On small windows it opens as a menu.
- When one user of a device reports a failure and another a postponed installation, the device counts as unknown on every page.
- **Local packaging** names the customer that can upload the package.
- New slogan: Life's too short to repackage Chrome.

## Documentation and demo

- [Get started](GET-STARTED.md) leads from the download to the first application on a pilot device, with pictures.
- `npm run demo` starts the console with invented customers, without a server or Microsoft account. [Demo](DEMO.md)

## Verification and limits

Setup, the removal and the changes to the console were not tested on a production server or with a live customer tenant.
