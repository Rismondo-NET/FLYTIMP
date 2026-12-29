# FLYTIMP 0.37.1

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Evergreen application definitions follow upstream again. 0.37.0 pinned them to one reviewed release, which held back fixes and new applications until a FLYTIMP release shipped, and needed manual commands on the server. This release removes the pin and fixes two faults found in review: a failed definition update could delete the installed definitions, and recovery of an interrupted platform update could start the service with a partly updated packaging runtime. Nothing needs to be run on the server.

## Evergreen definitions follow upstream

The definitions are the scripts and manifests Evergreen uses to find each vendor's latest installer. Most of them ask the vendor for the newest version every time, so application versions were never held back. The pin did hold back:

- **13 Microsoft applications whose version is written into the definition:** FSLogix, SQL Server Management Studio 20, 21 and 22, Power BI Desktop, the ODBC and OLE DB drivers for SQL Server, the Office Deployment Tool, the Aptos font, Scout and Windows App SDK. FSLogix and SSMS were worse off: their download link is resolved live while the version came from the pinned definition, so the two could disagree.
- **Fixes for vendors that change their download sites.** This week, Foxit and Octopus Deploy.
- **Applications added to Evergreen**, such as Windows App SDK and Tenable Nessus Agent.

The daily catalogue sync now runs `Update-Evergreen` again, as it did before 0.37.0. It downloads the latest [EvergreenApps release](https://github.com/EUCPilots/evergreen-apps/releases) and checks the archive and every extracted file against the release's hash list before replacing the installed definitions.

- **Updates run on a copy.** `Update-Evergreen` deletes the old definitions before it moves the new ones in, so a failure at that point left none. FLYTIMP now runs it on a copy of the installed definitions and swaps the copy in only when every file matches the release's hash list.
- **If an update fails** (for example, GitHub is unreachable or a file fails its hash check), the installed definitions stay in use. The **App catalogue** page shows the error as a source refresh notice, and the next sync retries.
- **Discovery** runs the installed definitions directly. The startup verification, the **Repair the Evergreen runtime** alert and the Evergreen gate on builds are gone.
- **`Initialize-Runtime.ps1`** updates the definitions the same way. It fails only when no installed definitions match their hash list and the update fails too; damaged definitions are replaced by a full download. It still accepts `-RefreshEvergreenApps`, so the 0.37.0 updater can install this release.
- **Pins on packaging tools are unchanged:** Node.js, the Content Prep Tool and the Evergreen and IntuneWin32App PowerShell modules.

## Recovery of interrupted updates checks the packaging runtime

The updater replaces the application files first and then brings the packaging runtime up to date: the PowerShell modules, Evergreen definitions, PSADT template and Content Prep Tool. When an update was interrupted after the files were replaced, host recovery found the files intact, marked the update complete and started the service, even if the runtime was only partly updated.

Recovery now restores the runtime from the update backup and initializes it for the installed release before it marks the update complete. If initialization fails, it restores the previous release from the same backup and records the reason in the update history. If the backup holds no runtime copy, the service task stays disabled.

A platform update runs the recovery script of the release installed when the update started, so this applies to updates started from 0.37.1 onwards.

## Updating

Install through **Settings → Platform updates**. The update brings the definitions to the latest upstream release during installation and starts the service again. No commands are needed on the server.

Servers still on 0.36.0 can install 0.37.1 directly. They skip the 0.37.0 Evergreen pin entirely, but should read the other [0.37.0 upgrade notes](RELEASE-0.37.0.md#upgrade-notes).
