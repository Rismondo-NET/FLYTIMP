# FLYTIMP 0.44.1

[Documentation home](README.md) · [Application sources](APPLICATION-SOURCES.md) · [Platform updates](PLATFORM-UPDATES.md)

WinGet package builds now follow rotating vendor/CDN redirects using the selected manifest's mandatory SHA-256. This release also includes the selected blue-slate gradient navigation and cool light workspace from the latest console design.

## Verified installer downloads

- Existing and new WinGet profiles default to manifest verification. Operators no longer need to approve every rotating CDN hostname. The application editor offers an explicit approved-hosts mode that adds host restrictions to the same checksum verification.
- Every request and retry resolves and checks all DNS answers, then pins the connection to a validated public address. HTTPS/443 and TLS hostname validation remain required. Private/local destinations, embedded credentials, unsafe redirect protocols and unusual ports are refused.
- Downloads are bounded to 2 GiB, eight redirects and 15 minutes. Transient HTTP 429/502/503/504 responses receive at most three attempts. Partial media and disk reservations are cleaned on failure or after packaging; startup recovery reclaims known interrupted/orphan staging files.
- SHA-256 verification finishes before media enters the packaging path. PowerShell rechecks copied bytes; existing publisher/signature checks, ZIP extraction validation and installer inspections still run. A missing or stale manifest checksum requires a fresh source check.
- Build evidence records package identity, version, architecture, actual hash/size and a redirect chain with query strings removed. Fresh WinGet URLs are no longer replaced with historical mirror URLs.
- Explicit SourceForge approval for Evergreen/strict profiles covers its download service and named download mirrors. Other SourceForge subdomains and lookalike hosts remain outside that approval.

## Retained-content previews

WinGet content comparison replays retained EXE and ZIP installers through the same verified handoff used by live builds. It checks the retained bytes against both their recorded evidence and the selected manifest hash, preserves archive extraction, and remains offline. Missing evidence, changed media or a changed manifest hash requires a current build; preview staging is removed on success and failure.

Version 0.44.0 was an unpublished build candidate. Its immutable tag remains available; 0.44.1 includes the preview correction and is the node update release.

## Console design

The latest selected design uses blue-slate gradient navigation, a cool porcelain light workspace, aligned customer controls and updated sidebar/Jobs contrast. Dark mode, compact dialogs and responsive layouts are retained. Browser asset version markers invalidate cached assets.

## Upgrade notes

Update each node through **Settings → Platform updates**, then check the source and retry the failed CrystalDiskMark/CrystalDiskInfo builds. Existing WinGet host lists remain saved; select approved-hosts mode if that restriction is required. Evergreen, manual, custom, GitHub, icons and dependency sources retain their existing controls.

No customer-data migration or published-app reassignment is required. The packaging helper change invalidates cached build identities for future builds; existing published packages remain available. This release does not deploy itself to either node.

## Verification and limits

Installed-server updates and rollback, live Intune behavior and device outcomes remain unverified.
