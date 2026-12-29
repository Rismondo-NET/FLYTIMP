<p align="center">
  <img src="public/brand/readme-banner.png" alt="FLYTIMP: Life's too short to repackage Chrome." width="100%">
</p>

<p align="center">
  <strong>Application delivery, from discovery to the next update.</strong><br>
  Self-hosted on Windows. Built for IT teams and managed service providers.
</p>

<p align="center">
  <a href="docs/GET-STARTED.md">Get started</a> ·
  <a href="docs/DEMO.md">Demo</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="docs/PLATFORM-GUIDE.md">Platform guide</a> ·
  <a href="docs/QUICKSTART.md">First application</a> ·
  <a href="docs/SETUP.md">Setup</a> ·
  <a href="docs/RELEASE-0.60.6.md">Release notes</a> ·
  <a href="https://github.com/Rismondo-NET/FLYTIMP/issues">Issues</a>
</p>

# FLYTIMP

FLYTIMP discovers application releases, builds customer-specific PowerShell App Deployment Toolkit (PSADT) packages and delivers them through Microsoft Intune. It gives you one workflow for source selection, verified packaging, pilot delivery, reporting and future updates.

Run it on your Windows infrastructure for one organization or several customer tenants. Each customer has separate credentials, package defaults, branding, private content and deployment history. Named administrators, operators and viewers have role and customer scope controls. **Local packaging** builds packages before you connect Intune.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/overview-dark.png">
  <img src="docs/images/overview-light.png" alt="The FLYTIMP Overview with the next steps for a sample customer" width="100%">
</picture>

Try it with invented customers and devices, without a server or a Microsoft account: `npm ci`, then `npm run demo`. [Get started](docs/GET-STARTED.md) shows the way from the download to the first application on a pilot device.

## From software to managed delivery

| Discover | Package | Deliver | Maintain |
| --- | --- | --- | --- |
| Evergreen, WinGet, GitHub releases, manual HTTPS and custom sources | PSADT v4, verified media, install/uninstall behavior, detection, customer branding and optional signing | Intune Win32 content, Install/Update-only purposes, prerequisites, direct assignments and staged rings | Update policies, health gates, device reports, update health, content refresh, drift review, retention and recovery |

1. **Inspect a source.** Choose architecture, installer family, channel and installation context. Catalogue presence identifies a source; validate the application's deployment behavior.
2. **Configure a deployment profile.** Review installer trust, arguments, detection, requirements and effective customer settings. Clone profiles for independent configurations of the same application.
3. **Build and validate.** Generate the `.intunewin`, inspect its recorded identity and test the exact package. An optional isolated Proxmox lab runs supported SYSTEM scenarios.
4. **Publish and assign.** Create an Installation app for absent applications or an Update-only app for existing older installations. Review prerequisites and targeting, then use a direct pilot or rings with delays, approvals and optional health gates.
5. **Observe and maintain.** Use the [Applications list](docs/MANAGEMENT-AND-UPDATES.md#applications-list) to review device outcomes, investigate failures and choose ongoing update coverage, assignment handover and retention.

Build, upload, assignment and successful endpoint installation have separate meanings. FLYTIMP records each stage and the evidence available for it. The [platform guide](docs/PLATFORM-GUIDE.md) explains the lifecycle, console and scope; the [first application walkthrough](docs/QUICKSTART.md) puts it into practice.

## What you can manage

- **Application configuration:** MSI/EXE, reviewed ZIP-to-installer paths, MSIX/APPX packages and bundles, MSP patches and customer script bundles, subject to source/context restrictions. All users (SYSTEM) is the default; Current user requires administrator enablement.
- **Failure recovery and content refresh:** classify reported update failures, review same-version fixes, opt into bounded health scripts, and refresh stale published content while retaining Intune app identity and targeting.
- **Delivery and updates:** dependencies, Company Portal details, requirements, assignment filters/timing, update policy coverage for Install and Update, supersedence, staged transitions and guarded configuration reconciliation.
- **Customer operations:** immutable shared recipes, application sets, reviewed campaigns, private licensed content and customer-specific resource mappings.
- **Identity and visibility:** local accounts, OIDC/SAML SSO or LDAPS, scoped access, deployment/device reports, installed software, risk insight and a read-only customer report portal.
- **Platform maintenance:** branded operational notifications, local and Intune retention, backups, HTTPS renewal and reviewed FLYTIMP release updates.

## Install

Download the versioned **FLYTIMP-X.Y.Z.zip** asset from [GitHub Releases](https://github.com/Rismondo-NET/FLYTIMP/releases), extract it on an x64 Windows Server 2022 or 2025 host and open **powershell\Setup.cmd** as a local administrator. Desktop Experience provides the native wizard; Server Core uses the documented unattended command. Use the complete release asset with its dependencies and manifest.

Setup configures the installation directory, console hostname, HTTPS port, management networks and certificate, downloads verified isolated runtimes, registers the SYSTEM startup task and checks HTTPS health. Browser setup then guides the administrator password, workspace, branding and optional identity provider. Connecting Intune requires your customer's app registration and consent.

Read [Windows installation](docs/WINDOWS-INSTALLER.md) and [setup and tenant onboarding](docs/SETUP.md). Existing installations use **Settings → Platform updates** and retain their installed path and data.

## Documentation

The [documentation home](docs/README.md) indexes the operator guides and developer references.

| Task | Guide |
| --- | --- |
| Understand the platform | [Platform guide](docs/PLATFORM-GUIDE.md) · [Glossary](docs/GLOSSARY.md) |
| Build and pilot your first application | [First application](docs/QUICKSTART.md) |
| Configure credentials and access | [App registration](docs/APP-REGISTRATION.md) · [Authentication](docs/AUTHENTICATION.md) |
| Configure packages and customer identity | [Sources](docs/APPLICATION-SOURCES.md) · [Installation context](docs/INSTALLATION-CONTEXT.md) · [PSADT branding](docs/PSADT-BRANDING.md) |
| Choose update and delivery behavior | [Updates and management](docs/MANAGEMENT-AND-UPDATES.md) · [Dependencies](docs/APPLICATION-DEPENDENCIES.md) · [Health gates](docs/HEALTH-GATES.md) |
| Investigate failed updates and stale content | [Update self-repair](docs/UPDATE-SELF-REPAIR.md) · [Published content refresh](docs/CONTENT-REFRESH.md) |
| Review removal history | [Cleanup history](docs/CLEANUP-HISTORY.md) |
| Manage customer baselines | [MSP workflow](docs/MSP.md) |
| Run, protect and recover the server | [Operations](docs/OPERATIONS.md) · [Storage and retention](docs/STORAGE-RETENTION.md) · [Platform updates](docs/PLATFORM-UPDATES.md) |
| Understand implementation and evidence | [Architecture](docs/ARCHITECTURE.md) · [Capability status](docs/PARITY-STATUS.md) |

## Development

Use Node.js 24 and Windows PowerShell 5.1 for packaging. From a source checkout:

```powershell
npm ci
.\powershell\Initialize-Runtime.ps1 -Root (Get-Location).Path
npm start
```

The development listener defaults to `http://127.0.0.1:5173`; network listeners require TLS. The initial administrator credential is in `data/private/first-login.txt`. Use synthetic data and isolated fixtures. Runtime downloads and source discovery require network access.

```powershell
npm run docs:check
npm run format:check
npm run check
npm run typecheck
npm test
```

See [Contributing](CONTRIBUTING.md) for runner requirements, fixture isolation, formatting and test resource limits. The [versioning guide](docs/VERSIONING.md) covers release preparation.

## Current scope

The repository declares **0.60.6**. [Release notes](docs/RELEASE-0.60.6.md) cover a new Applications list with columns, an overview beside it and CSV export, vendor release lists as a source and automatic builds that continue after an interruption, with no packaging or build key change. [Release history](docs/HISTORY.md)

FLYTIMP uses one Windows console/packaging host and the Microsoft global cloud. Separate worker fleets, ConfigMgr migration, macOS packaging and a general-purpose endpoint agent are outside the implemented scope. Update health supports a consented, bounded Intune agent restart and guarded same-version package fixes. Catalogue breadth, local tests and successful builds do not establish application-wide endpoint certification. [Capability status](docs/PARITY-STATUS.md) explains the evidence limits.

## Built with

[Evergreen](https://github.com/aaronparker/evergreen), [Windows Package Manager](https://github.com/microsoft/winget-cli), [PSAppDeployToolkit](https://github.com/PSAppDeployToolkit/PSAppDeployToolkit), [IntuneWin32App](https://github.com/MSEndpointMgr/IntuneWin32App) and the [Microsoft Win32 Content Prep Tool](https://github.com/microsoft/Microsoft-Win32-Content-Prep-Tool).

For help, questions and bug reports, see [Support](https://github.com/Rismondo-NET/FLYTIMP/blob/main/SUPPORT.md). See [third-party credits](docs/THIRD-PARTY.md) and [FLYTIMP brand assets](docs/BRAND-ASSETS.md). Third-party software and application artwork retain their own ownership and terms. Report suspected vulnerabilities through [Security](SECURITY.md).

## License

Copyright (C) 2026 Alexander Rismondo (Rismondo.NET)

FLYTIMP is free software under the [GNU Affero General Public License, version 3](public/legal/LICENSE.txt). An [additional permission](public/legal/NOTICE.txt) lets you use and share the packages it builds under your own terms. [Licensing](docs/LICENSING.md) explains both, and the [third-party notices](public/legal/THIRD-PARTY-NOTICES.txt) cover the software and data that come with it.
