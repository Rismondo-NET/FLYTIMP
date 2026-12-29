# FLYTIMP platform guide

[Documentation home](README.md) · [First application](QUICKSTART.md) · [Glossary](GLOSSARY.md)

**Life's too short to repackage Chrome.** FLYTIMP gives IT teams a repeatable way to turn vendor software into customer-specific Windows deployment packages and maintain those applications in Microsoft Intune. You control the server, package configuration, tenant connections and decisions to build, publish and assign software.

Use it for a single organization's application estate or for several customers as a managed service provider (MSP). Each customer has its own directory connection, package defaults, branding, private uploads, groups and deployment history. Operator permissions determine which customers you can manage. **Local packaging** lets you prepare packages before connecting a tenant.

## The application lifecycle

```mermaid
flowchart LR
    Source[Vendor release or private upload] --> Discover[Discover installer]
    Discover --> Profile[Review deployment profile]
    Profile --> Build[Build PSADT package]
    Build --> Validate[Review exact-build evidence]
    Validate --> Publish[Publish Intune app]
    Publish --> Assign[Assign directly or use rings]
    Assign --> Observe[Collect device outcomes]
    Observe --> Maintain[Updates, retention and recovery]
    Maintain --> Discover
```

| Stage | What you do | What the result establishes |
| --- | --- | --- |
| Discover | Choose a source, architecture, installer family and channel/language filters | The selected source offers an installer with recorded release metadata |
| Configure | Review trust, install/uninstall behavior, detection, requirements, context and customer defaults | The profile describes the package you intend to deliver |
| Build | Download or copy verified media and generate the PSADT wrapper and `.intunewin` | Packaging completed and the artifact has recorded hashes and provenance |
| Validate | Test the package on designated endpoints or an isolated supported lab | The recorded scenarios passed for that exact package and environment |
| Publish | Create an Install or Update-only app, or review an in-place package update | Intune accepted the app content and configuration |
| Assign | Add targets directly or progress through staged rings | Intune targeting exists; installation still depends on device check-in and applicability |
| Observe | Collect deployment reports and inspect failures | Intune reported the recorded outcomes at the displayed times |
| Maintain | Choose update coverage, transition behavior and retention | Future actions follow the saved policy and its prerequisites |

Build, upload, assignment and endpoint success are separate outcomes. Keep that distinction when reviewing jobs, approving a production ring or reporting customer compliance.

## Sources, recipes and profiles

The catalogue combines Evergreen definitions, the WinGet community index and maintained starter recipes. You can also configure a GitHub release source, a manual HTTPS download or verified customer content. FLYTIMP downloads and wraps installers itself; a WinGet profile does not require WinGet on the destination device. Catalogue presence establishes source coverage. Inspect and test the installer before treating it as a supported customer deployment.

A **recipe** holds the packaging configuration: installer selection, trusted hosts and publisher, arguments, detection and customization. A **deployment profile** gives that configuration a name and durable customer identity. For example, Chrome Standard and Chrome Restricted can follow the same vendor release while using different settings and targets. Each profile owns its publications, update policy and history. See [sources](APPLICATION-SOURCES.md) and [named profiles](NAMED-PROFILES.md).

Builds capture the profile and effective customer settings. Changing a logo, script, source or signing policy affects future packages. Existing packages keep their original bytes. A repeat build can reuse an intact artifact only after its configuration fingerprint and file hashes match.

## Install for all users or the current user

**All users (SYSTEM)** is the default context. Use it for machine applications and device provisioning. **Current user** runs with the user's permissions and uses that user's registration and detection scope. An administrator must enable current-user packaging for Local packaging or the selected customer directory first. Choose a matching installer; user execution cannot grant administrator rights to a machine installer.

FLYTIMP supports MSI and EXE packaging, reviewed ZIPs containing one selected MSI/EXE, MSIX/APPX packages and bundles, MSP patches and custom script bundles. The context and source impose restrictions: MSP and script-only sources require SYSTEM, and current-user MSIX needs publisher verification and supported standalone dependencies. See [installation context](INSTALLATION-CONTEXT.md), [patches](MSP-PATCHES.md) and [custom sources](CUSTOM-SOURCES.md).

## Intune delivery and updates

An **Installation app** can install the application on a new device. An **Update-only app** requires an existing older installation; it cannot bootstrap an absent application. Publish both when your delivery design needs both populations. MSP patches always use Update-only.

Direct assignment targets groups or supported broad targets with intent and optional exclusions, filters and timing. Rings add stage delays and approvals. Optional health gates also require a supported frozen device population and fresh evidence for the exact assigned version. Cancelling a rollout stops future steps; assignments that Intune already accepted remain in place.

From **Catalogue**, installer inspection offers **Deploy to Intune** and **Customize application** directly. The guided deployment reviews the customer/profile, named targets and exclusions, assignment timing and delivery settings before preparing, building, uploading/verifying and assigning. New profiles require a deliberate future-update choice; existing profiles retain their current policy unless you change it. Cancelling catalogue setup keeps the saved profile available without starting deployment. Follow [the first application walkthrough](QUICKSTART.md) for the complete path.

The application's **Assignments** tab shows named targets and saved delivery details. Its **Devices** tab offers fresh report collection to operators with write access and keeps collection state separate from installation outcomes. Missing reports cannot establish deployment success.

Choose an update policy per profile:

| Choice | Result |
| --- | --- |
| Don't update automatically | You initiate source checks and delivery |
| Check for new versions only | Scheduled discovery records releases |
| Build new versions only | Scheduled discovery also prepares packages |
| Upload new versions only | New Intune apps remain unassigned |
| Keep up to date | New versions use reviewed live assignment sources and the selected handover options |
| Keep up to date with update rings | New versions follow the saved staged delivery configuration |

Review the update policy's selected **Install** and **Update** assignment sources. A policy with one assignment source covers that source's selected purpose. Choose **Update all existing Install and Update deployments** to review and include both. Upload/ring policies can follow existing purposes or pin one. A purpose excluded by the policy can stay on an older version. [Updates and management](MANAGEMENT-AND-UPDATES.md) explains coverage, timing, supersedence and pausing.

Use saved [profile dependencies](APPLICATION-DEPENDENCIES.md) to configure prerequisites on new publications before assignment. [Version transitions](VERSION-TRANSITIONS.md) provide reviewed movement between older and newer apps. [Desired configuration](DESIRED-CONFIGURATION.md) lets you inspect drift, choose field ownership and execute a reviewed reconciliation plan.

## Recover failures and refresh content

[Update self-repair](UPDATE-SELF-REPAIR.md) connects package outcome markers, saved Intune reports, guarded same-version fixes and optional health scripts. A rebuilt package records installer failures and checks its own detection after success. Code **69050** means that completed post-install detection remained negative; skipped verification is recorded separately and does not establish success.

Open **Update rings → Update health → Issues** to inspect the reported code, affected reporting devices and evidence age. A same-version fix requires fresh failures and changed packaging inputs. The Fix workflow defaults to **Auto-apply**, with automatic approval limited to eligible detection failures inside the current unpaused publishing scope and its gates. Administrators can choose **Approve first** or **Off** instead. A content replacement retains the Intune app ID, assignments and relationships.

The separate health-script setting defaults to **Report and repair**, but tenant writes require administrator-consented `DeviceManagementScripts.ReadWrite.All` and qualifying Remediations licensing. Start with **Report only** and pilot targets to review the evidence. Repair can schedule one Intune Management Extension restart when eligible, subject to installer checks, cooldown and attempt limits; it does not install the application itself. These SYSTEM scripts read machine markers; they do not cover Current user markers. See [Remediations](REMEDIATIONS.md).

A package can also become stale while its application version stays unchanged. **Update health → Published content** compares published content with current catalogue and packaging inputs. [Content refresh](CONTENT-REFRESH.md) offers **Off** or **Approve first**; every replacement needs an operator review, unless an approved or automatic update health fix makes it. While content refresh is on, the next scheduled update check of an application that is kept up to date builds the replacement package, unless **Rebuild outdated packages** is set to **Only when I ask**. Refresh affects all assignments of that app together.

After cleanup or assignment retirement, **Applications → Retention & cleanup → Cleanup history** shows what was removed, kept or uncertain and the selecting rule. [Cleanup history](CLEANUP-HISTORY.md) covers retention limits and incomplete earlier history. Removing assignments, local files, a profile and an Intune app have distinct effects.

## The console

Select the customer before changing application settings or tenant resources. The customer picker in the top bar shows each customer's name, tenant ID and any connection problem. With more than six customers, search it by name or tenant ID. **Find by tag…** below the list filters by notification tags, and administrators add a customer with **Connect customer**. Each tab remembers its customer when you reload it. Views and actions depend on your role and customer scope.

**Overview** sits above three groups. **Software** contains Catalogue and Applications. **Operations** contains Update rings and Devices & reports. **Administration** contains Customers, Automation and Settings.

Select **Search** or press **Ctrl+K** (**⌘K** on Mac). Start typing to find a page, an application in the active customer, another customer or an available action. For example, search for *webhook* to open Notifications. Press **Enter** to open the highlighted result, use the arrow keys to choose another, or press **Esc** to close search. To sign out from search, type **Sign out** in full or select the action. Ctrl-click or Command-click a link to open it in a new tab.

Open the account button next to **Jobs** to check your name and role, choose Light, Dark or System, or **Sign out**. For a local account, **Change password** opens the password form in **Settings → Workspace settings → Access & account**. On a small screen, the customer picker stays in the top bar; open **Menu** for navigation and account controls.

| Navigation | Tasks |
| --- | --- |
| **Overview** | Open application counts, updates and installation results in their filtered views; review items needing attention |
| **Catalogue** | Inspect sources and maintained recipes, select apps for quick add and upload custom content |
| **Applications** | Manage profiles, Intune apps, packages, jobs, retention and cleanup; an application's tabs show Overview, Versions, Assignments, Devices, Settings and History |
| **Update rings** | Configure update rings, health gates and version transitions; inspect update health and published content |
| **Devices & reports** | Inspect device status, installed software, customer reports and risk insight |
| **Customers** | Manage customer connections, app sets, campaigns and cross-customer work; administrators manage operators |
| **Automation** | Configure notifications, Intune settings, test machines and API access |
| **Settings** | Configure package defaults, installation context, running-application defaults, identity/login policy, HTTPS, storage and maintenance, setup and platform updates |

The **Jobs** button opens background progress and failures without leaving the application. Open Details to review a job's evidence and available recovery action. Dismissing a failure hides it from normal attention views while retaining its original record; upload uncertainty still requires reconciliation.

## Shared work for MSPs

Use immutable shared recipe revisions and application sets to define a baseline. Map each customer's groups, Intune resources and private content, then review a campaign with a chosen terminal stage: configure, build, publish or deploy. Customer overrides remain unless you choose a reviewed replacement. One customer's failure does not stop independent targets. Successful steps remain complete during a reviewed retry.

Shared metadata never grants access to another customer's private installer bytes or Intune app IDs. Upload licensed binaries for each customer and configure that directory's bindings. See [MSP workflow](MSP.md).

## Reporting and evidence

Installed software discovery reads Intune's observed inventory and proposes conservative catalogue matches. It can show unsupported or ambiguous records that need review. Device deployment reports describe collected device/user observations. Observation timestamps, coverage and exact version identity determine what you can infer; missing data does not establish success.

Customer reports combine stored evidence with configured patch-age targets and exclusions. Their age measures how long FLYTIMP has observed a release, rather than proving vendor release age or CVE age. Risk insight needs usable deployed-version evidence and feed mappings. Investigations combine targeting, configuration and reports; optional support collection remains scoped to an observed device and application. [Reporting guides](README.md#customers-reporting-and-automation) explain these limits.

## Operating the platform

Run one Node.js console/scheduler instance on an x64 Windows host. Packaging uses a separate Windows PowerShell process for each operation. The installed startup task runs as SYSTEM. SQLite stores durable state; the protected master key decrypts stored credentials. Protect and back up the installation data, artifacts, runtime and original certificate enrollment material together.

Use named Administrator, Operator and Viewer accounts, with customer scope where appropriate. Customer credentials and platform identity settings require administrator access. OIDC/SAML SSO and LDAPS login are optional; configure MFA at your identity provider. Portal-only viewers have explicit customer scope and read-only report access.

Operators and administrators see the complete address of a download, because they edit and deploy it. For everybody else the console replaces credentials in addresses with `[redacted]`, also inside a script. In a field for a download address everything after the question mark is hidden. Automation keys receive complete addresses only with the profiles and profile plans of a customer. Reports, emails and messages that leave the console are shortened in the same way. A package contains the scripts of its profile as you entered them, so only operators and administrators can download packages.

The shipped implementation uses the Microsoft global cloud and one packaging host. A separate worker fleet, ConfigMgr migration, macOS packaging and a general-purpose endpoint agent are outside the implemented scope. The supported update-health scripts can request one bounded Intune agent restart after consent and eligibility checks. The Proxmox runner validates SYSTEM packages; current-user and native ARM64 acceptance need matching test endpoints. See [capability status](PARITY-STATUS.md) for evidence boundaries.

Application updates and **Settings → Platform updates** have separate purposes. The latter updates FLYTIMP itself after an administrator checks, verifies and approves a release. A published GitHub release does not install itself on your server. See [operations](OPERATIONS.md) for backup, monitoring and recovery.
