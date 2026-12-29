<p align="center">
  <img src="../public/brand/readme-banner.png" alt="FLYTIMP: Life's too short to repackage Chrome." width="100%">
</p>

# FLYTIMP documentation

FLYTIMP is a self-hosted Windows platform for discovering application releases, building PowerShell App Deployment Toolkit (PSADT) packages and delivering them through Microsoft Intune. IT teams can manage one organization; managed service providers can manage several customer tenants with separate credentials, settings, content and access.

Start with the [platform guide](PLATFORM-GUIDE.md) to understand the purpose, workflow and console. Use the [first application walkthrough](QUICKSTART.md) to build a package and run a pilot. The [glossary](GLOSSARY.md) explains recipes, profiles, publications, assignments and other terms used throughout the guides.

## Choose a starting point

| Your task | Read |
| --- | --- |
| Start here: from the download to the first application | [Get started](GET-STARTED.md) |
| Explore the console with sample data | [Offline demo](DEMO.md) |
| Understand the platform and decide how to use it | [Platform guide](PLATFORM-GUIDE.md) |
| Install a fresh server | [Download and verify](INSTALL-DOWNLOAD.md), [Windows installer](WINDOWS-INSTALLER.md), then [Setup and tenant onboarding](SETUP.md) |
| Build your first application | [First application walkthrough](QUICKSTART.md) |
| Connect Microsoft Intune | [App registration and permissions](APP-REGISTRATION.md) |
| Run or recover an existing installation | [Operations](OPERATIONS.md) and [Platform updates](PLATFORM-UPDATES.md) |
| Manage several customers | [MSP workflow](MSP.md) |
| Develop or contribute | [Contributing](../CONTRIBUTING.md) and [Architecture](ARCHITECTURE.md) |

## Installation, identity and branding

- [Setup and tenant onboarding](SETUP.md): host preparation, customer credentials and delivery configuration.
- [Windows installer](WINDOWS-INSTALLER.md): native wizard, dependencies, unattended setup and certificate trust.
- [Browser setup wizard](SETUP-WIZARD.md): administrator password, workspace, customer connection and login policy.
- [Intune app registration](APP-REGISTRATION.md): Graph permissions, consent and certificate or secret authentication.
- [Authentication](AUTHENTICATION.md): local accounts, OIDC, SAML, LDAPS, access rules, sessions and recovery.
- [Customer PSADT branding](PSADT-BRANDING.md): package logos, dialog appearance, email identity and interaction modes.
- [FLYTIMP brand assets](BRAND-ASSETS.md), [styling](BRAND-STYLING.md) and [upgrade compatibility](BRAND-COMPATIBILITY.md).

## Discover and package applications

- [Application sources and catalogue](APPLICATION-SOURCES.md): Evergreen, WinGet, GitHub, manual downloads, archives and source recovery.
- [Named deployment profiles](NAMED-PROFILES.md): independent configurations of one application.
- [Installation context](INSTALLATION-CONTEXT.md): All users (SYSTEM), Current user, enablement and supported packages.
- [Package customization](PACKAGE-CUSTOMIZATION.md): generated/custom detection, lifecycle hooks and package reuse.
- [Static installer checks](STATIC-INSTALLER-CHECKS.md): executable elevation, MSI structure, transforms and evidence limits.
- [Recipe preflight](RECIPE-PREFLIGHT.md): required fields and the limits of configuration checks.
- [Custom and licensed sources](CUSTOM-SOURCES.md): private uploads, script bundles, licensed binaries and resumable transfers.
- [Windows Installer patches](MSP-PATCHES.md): MSP update packages and patches applied alongside an MSI.
- [Readiness and evidence](READINESS.md): exact-build validation, publication policy and scoped overrides.
- [Disposable VM validation](VM-VALIDATION.md): Proxmox lab setup, SYSTEM test scenarios and cleanup.
- [ARM64](ARM64.md): architecture verification and native endpoint validation limits.
- [Registered product detection](REGISTERED-PRODUCT-DETECTION.md): reviewed exceptions to executable version detection.
- [Signing and update-only apps](SIGNING-AND-UPDATES.md): package signatures, endpoint trust and update requirements.
- [Running applications](RUNNING-APP-EXPERIENCE.md): runtime discovery, ownership checks, daily prompt cadence and unattended execution.
- [Desktop shortcuts](DESKTOP-SHORTCUTS.md), [vendor updaters](VENDOR-UPDATERS.md) and [installer logging](INSTALLER-LOGGING.md).

## Deliver and maintain applications

- [Updates and management](MANAGEMENT-AND-UPDATES.md): update policy choices, deployment coverage, jobs and removal.
- [Assignments and installer controls](ASSIGNMENT-CONTROLS.md): filters, availability, deadlines, restart grace, portal details and requirements.
- [Application dependencies](APPLICATION-DEPENDENCIES.md): saved profile prerequisites and edits to published apps.
- [Intune configuration](INTUNE-CONFIGURATION.md): Enrollment Status Page, scope tags and categories.
- [Version transitions](VERSION-TRANSITIONS.md): reviewed movement from an older Intune app to its replacement.
- [Health gates](HEALTH-GATES.md): frozen device populations, fresh outcomes, maintenance windows and progression.
- [Update self-repair](UPDATE-SELF-REPAIR.md): operator workflow for package resilience, failed updates, fixes and health scripts.
- [Update health](UPDATE-HEALTH.md): issue classes, reported evidence, settings and recovery observations.
- [Package resilience](UPDATE-RESILIENCE.md): install outcome markers, detection verification and failed update applicability.
- [Update health scripts / Remediations](REMEDIATIONS.md): consent, scope, schedules, system markers and bounded agent restart.
- [Published content refresh](CONTENT-REFRESH.md): compare and review same-version replacements without changing app identity.
- [Cleanup history](CLEANUP-HISTORY.md): customer-scoped removal outcomes, rules, protections and retained history.
- [Retention and recovery](RETENTION-RECOVERY.md): protected versions, cleanup plans and assignment restoration.
- [Storage and retention](STORAGE-RETENTION.md): local artifacts, customer-wide Intune retention and server maintenance.
- [Storage and deletion contract](STORAGE-AND-DELETION.md): protections and separate local/Intune deletion actions.
- [Desired configuration](DESIRED-CONFIGURATION.md): field ownership, drift inspection and reviewed reconciliation.

## Customers, reporting and automation

- [MSP workflow](MSP.md), [MSP state contract](MSP-STATE-CONTRACT.md), and [MSP and device operations API](MSP-SERVER-API.md) cover shared revisions, onboarding, campaign reviews and device actions.
- [Installed software discovery](SOFTWARE-DISCOVERY.md): observed inventory, conservative matching and enrollment.
- [Device deployment reporting](DEVICE-REPORTING.md): device/user observations, collection and history.
- [Deployment investigation](DEPLOYMENT-TROUBLESHOOTING.md): configuration, outcomes and scoped support evidence.
- [Customer patch reports](CUSTOMER-REPORTS.md): observation age, targets, exclusions, downloads and the customer portal.
- [Risk insight](RISK-INSIGHT.md): observed deployed versions, reviewed identities, public feeds and incomplete assessments.
- [Notifications](NOTIFICATIONS.md): operational events, mail server (SMTP), email/webhooks, previews, retries and digests.
- [Automation API](AUTOMATION-API.md): scoped credentials, portable configuration, dry runs, CLI execution, and platform releases installed by an agent through the MCP server. See the [OpenAPI export](automation-openapi.json), [profile schema](portable-profile-v1.schema.json) and [desired-configuration schema](portable-desired-v1.schema.json).

## Operations and development

- [Operations](OPERATIONS.md): startup, backups, upload reconciliation, troubleshooting and capacity.
- [Platform updates](PLATFORM-UPDATES.md): release verification, installation, rollback and recovery.
- [Architecture](ARCHITECTURE.md): components, state, trust boundaries and concurrency.
- [Node type coverage](NODE-TYPES.md) and [browser type coverage](BROWSER-TYPES.md).
- [Generated-script hardening](SCRIPT-GENERATION-HARDENING.md): runtime verification, signer trust and generator constraints.
- [Installation-context UI fixture](installation-context-fixture.md): isolated developer verification.
- [Versioning](VERSIONING.md), [licensing](LICENSING.md), [third-party credits](THIRD-PARTY.md), [security reporting](../SECURITY.md) and [support](https://github.com/Rismondo-NET/FLYTIMP/blob/main/SUPPORT.md).
- [Capability and validation status](PARITY-STATUS.md): implementation scope and evidence limits.

## Current guidance and historical records

These guides describe the checked-in implementation. `package.json` declares version **0.60.6**; a working tree can include changes awaiting a release. Check the version shown in your console and the matching release notes before assuming an installed server has a newer control. A feature described here still needs its permissions, configuration and any required endpoint evidence.

[FLYTIMP 0.60.6 release notes](RELEASE-0.60.6.md) cover a new Applications list with columns, an overview beside it and CSV export, vendor release lists as a source and automatic builds that continue after an interruption, with no packaging or build key change. See [release history](HISTORY.md) for earlier versions.

Run `npm run docs:check` from the repository root after `npm ci` to check local links, Markdown heading references, index coverage, text encoding, exported API/schema contracts and one version in every place that states it. The check runs in CI and does not fetch external websites.

GitHub-hosted CI selects tests and checks documentation on Ubuntu. Edits to existing Markdown normally run tests mentioning documentation on Windows. Changes to the operations guide run the full suite because the server delivers it. The [tag build](VERSIONING.md#tag-build-and-artifacts) runs the full Windows suite before packaging.
