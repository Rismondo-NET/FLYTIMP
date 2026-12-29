# FLYTIMP release history

[Documentation home](README.md) · [Capability status](PARITY-STATUS.md)

These notes describe changes, upgrade steps and known limits for each release. Use the current operator guides for instructions.

Older releases use earlier product names. Compatibility contracts retain their original identifiers.

## Release notes

The package currently declares 0.60.6. Releases are listed newest first.

- [FLYTIMP 0.60.6](RELEASE-0.60.6.md): a new Applications list with columns, an overview beside it and CSV export, vendor release lists as a source and automatic builds that continue after an interruption, with no packaging or build key change.
- [FLYTIMP 0.60.5](RELEASE-0.60.5.md)  dialogs that report refused changes and keep your entries, warnings that survive a pause, passwords hidden in error texts and a new sign-in picture, with no packaging or build key change.
- [FLYTIMP 0.60.4](RELEASE-0.60.4.md)  a setup that checks the server first, alerts that survive long outages, clean removal and an offline demo, with no packaging or build key change.
- [FLYTIMP 0.60.3](RELEASE-0.60.3.md)  app reports that keep unsaved entries when a collection ends, with no packaging or build key change.
- [FLYTIMP 0.60.2](RELEASE-0.60.2.md)  email through your own mail server (SMTP) and a new Notifications page and hub that show whether each destination works, with no packaging or build key change.
- [FLYTIMP 0.60.1](RELEASE-0.60.1.md)  outdated packages that are rebuilt by themselves, a new API access page with credentials that need not expire, a check for installers that a vendor replaced, and clear next steps after an application changes its architecture.
- [FLYTIMP 0.60.0](RELEASE-0.60.0.md)  app reports with one next step for each problem, the current action of running jobs, sign-in with work accounts in one form and new client secrets that are tried before they are saved.
- [FLYTIMP 0.59.0](RELEASE-0.59.0.md)  stopping a bad update between stages, a customer picker with search, a faster Overview, cancelling waiting jobs and plainer build errors.
- [FLYTIMP 0.58.1](RELEASE-0.58.1.md)  how Review publisher and other warning buttons open the place where the work is done, with no packaging or build key change.
- [FLYTIMP 0.58.0](RELEASE-0.58.0.md)  the grouped menu with search and account menu, the warning about updates that reach no device, UTC device times in reports and credentials removed from error texts, with no packaging or build key change.
- [FLYTIMP 0.57.1](RELEASE-0.57.1.md)  confirmed skips no longer appear as failed uploads or assignment copies, with no packaging or build key change.
- [FLYTIMP 0.57.0](RELEASE-0.57.0.md)  replacing the console's HTTPS certificate through the automation API and Settings without a restart, with no packaging or build key change.
- [FLYTIMP 0.56.1](RELEASE-0.56.1.md)  alerts that appear only when a person has to act: installer locale and type changes, vulnerabilities that updates are already resolving, switched-off devices and skipped per-user apps, with no packaging or build key change.
- [FLYTIMP 0.56.0](RELEASE-0.56.0.md)  Windows detection and update eligibility, customer isolation and job recovery. Every package build key changes.
- [FLYTIMP 0.55.2](RELEASE-0.55.2.md)  one clear order for the work that changes an application, so no two kinds of work wait for each other, waits that show who can end them, configuration work without an owner closed or handed back, and signed URLs redacted in every field shown, with no packaging or build key change.
- [FLYTIMP 0.55.1](RELEASE-0.55.1.md)  a release-build test fix that lets the 0.55.0 changes ship, with no server, packaging or build key change; it is the first build that contains the 0.55.0 changes.
- [FLYTIMP 0.55.0](RELEASE-0.55.0.md)  platform automation through the API and a bundled MCP server, ring and transition writes that are safe to repeat, waits that keep their clock and reason, and the console design review with a docked Jobs sidebar; no packaging or build key change.
- [FLYTIMP 0.54.2](RELEASE-0.54.2.md)  automatic updates that repair themselves when another operation holds the application, and one Jobs panel layout in light and dark; no packaging or build key change.
- [FLYTIMP 0.54.1](RELEASE-0.54.1.md)  a source-check fix for installers of the wrong architecture, a plain explanation of that build failure, the reason per-user apps show as not installed on devices without a signed-in work account, and a new "ink" dark appearance; no packaging or build key change.
- [FLYTIMP 0.54.0](RELEASE-0.54.0.md)  redesigned reporting and Risk insight that show only the versions in use, a graphite dark mode with visible depth, and clearer background work and deferred jobs; no packaging or build key change.
- [FLYTIMP 0.53.3](RELEASE-0.53.3.md)  a faster first page after sign-in, and a redesigned target choice with excluded groups for the update-only companion; no packaging or build key change.
- [FLYTIMP 0.53.2](RELEASE-0.53.2.md)  running-app checks that never stop an unrelated process with the same name, a target choice for the update-only companion, a known meaning for every Intune Management Extension error code, and clearing finished platform updates from Jobs; a build key change for every package that checks for running applications.
- [FLYTIMP 0.53.1](RELEASE-0.53.1.md)  corrections on the application page for applications with both an Installation and an Update-only deployment; no packaging or build key change.
- [FLYTIMP 0.53.0](RELEASE-0.53.0.md)  automatic delivery that recovers by itself, one write check before every automatic Intune write, Company Portal installations kept up to date, deployment line status, a ring failure breaker and device-side fixes; every package build key changes once.
- [FLYTIMP 0.52.3](RELEASE-0.52.3.md)  the Catalogue, Find customer, Applications list and Jobs panel reworked for large data sets: a delivery lane, row menus and fewer repeated labels; no rebuilds.
- [FLYTIMP 0.52.2](RELEASE-0.52.2.md)  a redesign of every console page and dialog from three design audits, deployment and platform update progress views, and Risk insight "Act now" reserved for known-exploited or end-of-support versions; no rebuilds.
- [FLYTIMP 0.52.1](RELEASE-0.52.1.md)  a console design pass: graphite shell in both appearances, Overview tiles, a quieter Applications header and wrapping policy labels; no rebuilds.
- [FLYTIMP 0.52.0](RELEASE-0.52.0.md)  the review findings of 0.51.1: correctness fixes, store performance, operator feedback loops, an MSP notification hub, reviewed automation, MSP fleet and onboarding tools, a reorganised console, a two-lane worker and recipe-scoped build keys that change every package key once.
- [FLYTIMP 0.51.1](RELEASE-0.51.1.md) — a source inspection shows the last successful read and offers a retry when a vendor source does not answer; a package bundle is no longer offered as a packageable installer; a build that fails because Windows cannot verify an installer signature states the reason and the certificate chain, after reading the signature again; the sign-in page shows the FLYTIMP artwork; no rebuild wave.
- [FLYTIMP 0.51.0](RELEASE-0.51.0.md) — an administrator can trust a changed installer publisher from the failed build, and the decision continues the deployment, campaign or automatic update it belongs to; saved device reports of apps gone from Intune are removed after seven days when a trusted app list confirms the absence; update issues of replaced or unassigned apps resolve and stale reports are no longer shown as current failures; automatic cleanup plans that cannot continue are closed and deployment work waits for running cleanup; finished jobs leave the lists after a configurable period; the Applications table has a column chooser with optional state columns; no rebuild wave.
- [FLYTIMP 0.50.0](RELEASE-0.50.0.md) — customer reports keep the date an update was first outstanding; automatic version transitions and device reporting follow the app that holds the assignments; the job queue runs operator work first, keeps each application's jobs in order and cannot starve automatic work; a ring template that would stop automatic rollouts is refused and a blocked rollout is shown; programming errors are logged with a reference; console statements corrected; one new stored record kind, no package rebuild wave.
- [FLYTIMP 0.49.0](RELEASE-0.49.0.md) — reworked operator workflows in the console (Jobs, Deploy to Intune, Add application, page consistency); automatic uploads reach every deployment line the update policy covers, including when the current build came from an operator rebuild; assignment warnings are held back while the Intune app list lags behind a change; no package rebuild wave or stored-format change.
- [FLYTIMP 0.48.0](RELEASE-0.48.0.md) — a running-application check that waits, for at least 24 hours, when the device-side process check is incomplete and the application is installed; reserved script text refused in source-provided values and MSI codes checked as GUIDs; failed jobs of removed applications and superseded retries clear themselves; the application editor clears fields, removes an uploaded icon and detects concurrent edits; installing causes a one-time package rebuild wave.
- [FLYTIMP 0.47.0](RELEASE-0.47.0.md) — automatic recovery of stalled Intune hand-overs and a one-time re-queue of blocked jobs; stored-image migration and quieter console polling; security hardening; Evergreen discovery that tolerates harmless errors; Evergreen application renames from catalogue data; cause and next-step guidance in Jobs; installing causes a one-time package rebuild wave.
- [FLYTIMP 0.46.5](RELEASE-0.46.5.md) — faster console startup through fewer customer-record reads, shared readiness and content assessments, and bounded branding-image validation reuse; no stored-format change, package rebuild wave, content refresh or assignment change.
- [FLYTIMP 0.46.4](RELEASE-0.46.4.md) — bounded automatic retries of structured build download failures; warnings for unexplained automatic-update publication stalls; no package rebuild wave, content refresh or assignment change.
- [FLYTIMP 0.46.3](RELEASE-0.46.3.md) — installer version checks that block publishing and future assignments when embedded and download file-name versions agree with each other and contradict the source; bounded checks of retained old installers; no package rebuild wave, content refresh or assignment change.
- [FLYTIMP 0.46.2](RELEASE-0.46.2.md) — automatic resolution of stale build alerts after a later successful build and Applications bulk Retry skipping resolved failures; no package rebuild wave, content refresh or assignment change.
- [FLYTIMP 0.46.1](RELEASE-0.46.1.md) — source certificate classification, reliable failure evidence and superseded platform-update history, plus quota-scope hardening for callers that vary representation headers and clock hardening for callers that construct the catalogue without a shared upstream client; neither hardening change is expected to affect normal server operation; no package rebuild wave, content refresh or assignment change.
- [FLYTIMP 0.46.0](RELEASE-0.46.0.md) — architecture-neutral detection, safe running-application defaults, bounded failure recovery and waiting-device reporting; one package rebuild wave.
- [FLYTIMP 0.45.2](RELEASE-0.45.2.md) — inherited assignment confirmation ignores null-only Graph differences, affected failed jobs recover read-only within 30 days and Jobs pane actions refresh faster; no package rebuild, republish or content refresh.
- [FLYTIMP 0.45.1](RELEASE-0.45.1.md) — Intune assignment confirmation and Update health script read-back fixes, paced source checks with automatic recovery, one job attention rule, delivering-only content refresh scope and clearer failure evidence; bounded upgrade repair preserves dismissals.
- [FLYTIMP 0.45.0](RELEASE-0.45.0.md)
- [FLYTIMP 0.44.4](RELEASE-0.44.4.md)
- [FLYTIMP 0.44.3](RELEASE-0.44.3.md)
- [FLYTIMP 0.44.2](RELEASE-0.44.2.md)
- [FLYTIMP 0.44.1](RELEASE-0.44.1.md)
- [FLYTIMP 0.44.0](RELEASE-0.44.0.md) — unpublished candidate, superseded by 0.44.1
- [FLYTIMP 0.43.0](RELEASE-0.43.0.md)
- [FLYTIMP 0.42.0](RELEASE-0.42.0.md)
- [FLYTIMP 0.41.3](RELEASE-0.41.3.md)
- [FLYTIMP 0.41.2](RELEASE-0.41.2.md)
- [FLYTIMP 0.41.1](RELEASE-0.41.1.md)
- [FLYTIMP 0.41.0](RELEASE-0.41.0.md)
- [FLYTIMP 0.40.0](RELEASE-0.40.0.md)
- [FLYTIMP 0.39.0](RELEASE-0.39.0.md)
- [FLYTIMP 0.38.0](RELEASE-0.38.0.md)
- [FLYTIMP 0.37.1](RELEASE-0.37.1.md)
- [0.37.0 — Customer retention, publishing and review hardening](RELEASE-0.37.0.md)
- [FLYTIMP 0.36.0](RELEASE-0.36.0.md)
- [FLYTIMP 0.35.0](RELEASE-0.35.0.md)
- [FLYTIMP 0.34.0](RELEASE-0.34.0.md)
- [FLYTIMP 0.33.3](RELEASE-0.33.3.md)
- [FLYTIMP 0.33.2](RELEASE-0.33.2.md)
- [FLYTIMP 0.33.1](RELEASE-0.33.1.md)
- [FLYTIMP 0.33.0](RELEASE-0.33.0.md)
- [FLYTIMP 0.32.2](RELEASE-0.32.2.md)
- [FLYTIMP 0.32.1](RELEASE-0.32.1.md)
- [FLYTIMP 0.32.0](RELEASE-0.32.0.md)
- [FLYTIMP 0.31.5](RELEASE-0.31.5.md)
- [FLYTIMP 0.31.4](RELEASE-0.31.4.md)
- [FLYTIMP 0.31.3](RELEASE-0.31.3.md)
- [FLYTIMP 0.31.2](RELEASE-0.31.2.md)
- [FLYTIMP 0.31.1](RELEASE-0.31.1.md)
- [FLYTIMP 0.31.0](RELEASE-0.31.0.md)
- [0.30.0 — Automatic EXE installation settings and removal](RELEASE-0.30.0.md)
- [0.29.0 — Reporting investigations and compact status chips](RELEASE-0.29.0.md)
- [0.28.0 — FLYTIMP product refinement](RELEASE-0.28.0.md)
- [0.27.1 — verified FLYTIMP release](RELEASE-0.27.1.md)
- [0.27.0 — FLYTIMP](RELEASE-0.27.0.md)
- [0.26.2 — every MSI installs for all users](RELEASE-0.26.2.md)
- [0.26.1 — Intune updates name the type they change](RELEASE-0.26.1.md)
- [0.26.0 — a new version takes over from the one it replaces](RELEASE-0.26.0.md)
- [0.25.1 — Microsoft Entra SAML groups are read under the default attribute](RELEASE-0.25.1.md)
- [0.25.0 — a deployment is copied from the app that carries its assignments](RELEASE-0.25.0.md)
- [0.24.0 — every deployment of an application gets the new version](RELEASE-0.24.0.md)
- [0.23.3 — sign-in loads a summary instead of the whole customer](RELEASE-0.23.3.md)
- [0.23.2 — an identity provider can be registered before it is saved](RELEASE-0.23.2.md)
- [0.23.1 — SAML configuration screen states where each value comes from](RELEASE-0.23.1.md)
- [0.23.0 — directory check, and authentication errors that stay visible](RELEASE-0.23.0.md)
- [0.22.2 — verified assignment inheritance safety release](RELEASE-0.22.2.md)
- [0.22.1 — assignment inheritance recovery and retirement safety](RELEASE-0.22.1.md)
- [0.22.0 — Updates for every deployment and separate Intune retention](RELEASE-0.22.0.md)
- [0.21.0 — Risk insight across Intune inventory](RELEASE-0.21.0.md)
- [0.20.1 — Deployment verification compares every customer record again](RELEASE-0.20.1.md)
- [0.20.0 — Per-deployment updates, one retention setting, bulk actions and risk insight](RELEASE-0.20.0.md)
- [0.19.0 — Home, application page and update policies](RELEASE-0.19.0.md)
- [0.18.8 — Clear application removal blockers](RELEASE-0.18.8.md)
- [0.18.7 — Inheritance recovery and retries](RELEASE-0.18.7.md)
- [0.18.6 — Current Intune assignment inheritance](RELEASE-0.18.6.md)
- [0.18.5 — Rebuilds and publication updates](RELEASE-0.18.5.md)
- [0.18.4 — Shared installed-application detection](RELEASE-0.18.4.md)
- [Package Factory Console 0.18.3](RELEASE-0.18.3.md)
- [Package Factory Console 0.18.2](RELEASE-0.18.2.md)
- [Package Factory Console 0.18.1](RELEASE-0.18.1.md)
- [Package Factory Console 0.18.0](RELEASE-0.18.0.md)
- [Release 0.17.7 — Intune upload locale fix](RELEASE-0.17.7.md)
- [Release 0.17.6 — Evergreen catalogue attribution](RELEASE-0.17.6.md)
- [Release 0.17.5 — available width and delivery status](RELEASE-0.17.5.md)
- [Release 0.17.4 — application browsing and contextual controls](RELEASE-0.17.4.md)
- [Release 0.17.3 — usable package and publication lists](RELEASE-0.17.3.md)
- [Release 0.17.2](RELEASE-0.17.2.md)
- [Release 0.17.1](RELEASE-0.17.1.md)
- [Release 0.17](RELEASE-0.17.md)
- [Release 0.16](RELEASE-0.16.md)
- [Version 0.15 — desired configuration, automation API and customer reports](RELEASE-0.15.md)
- [Version 0.14 — MSP delivery, health gates and investigations](RELEASE-0.14.md)
- [Version 0.13: package validation and lifecycle automation](RELEASE-0.13.md)
- [Version 0.12.2 — direct assignments](RELEASE-0.12.2.md)
- [Version 0.12.1 — customer onboarding](RELEASE-0.12.1.md)
- [Version 0.12: deployment controls and custom sources](RELEASE-0.12.md)
- [Version 0.11.7 — job history and recovery](RELEASE-0.11.7.md)
- [Version 0.11.6 — delivery workflow refinement](RELEASE-0.11.6.md)
- [Version 0.11.5 — appearance refinement](RELEASE-0.11.5.md)
- [Version 0.11.4 — light and dark modes](RELEASE-0.11.4.md)
- [Version 0.11.3 — neutral surfaces and simpler package activity](RELEASE-0.11.3.md)
- [Version 0.11.2 — Earlier company palette and larger text](RELEASE-0.11.2.md)
- [Version 0.11.1 — UX refresh](RELEASE-0.11.1.md)
- [Version 0.11.0 — 11 September 2026](RELEASE-0.11.md)
- [Version 0.10.0 — 11 September 2026](RELEASE-0.10.md)

## Earlier operating instructions

- [Operations and recovery](OPERATIONS-HISTORY.md)
