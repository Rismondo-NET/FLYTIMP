# FLYTIMP capability and validation status

[Documentation home](README.md) · [Platform guide](PLATFORM-GUIDE.md) · [Release history](HISTORY.md)

This page describes the checked-in implementation, whose package version is 0.60.6. Working-tree changes can precede a published release. It records feature scope and the kind of evidence needed; it does not certify a particular installed server, application catalogue or customer deployment. Compare your console version with the [0.60.6 release notes](RELEASE-0.60.6.md). The [release history](HISTORY.md) lists what earlier versions changed.

## Implemented capabilities

| Capability | Implemented behavior | Validation boundary |
| --- | --- | --- |
| [Sources and catalogue](APPLICATION-SOURCES.md) | Evergreen, WinGet, GitHub MSI/EXE assets, manual downloads, verified custom content, constrained ZIP selection and source-issue recovery | Source coverage does not establish tested recipes or vendor installer behavior |
| [Named profiles](NAMED-PROFILES.md) | Independent configurations, cloning, effective defaults, build reuse and per-profile history | Overlap warnings do not resolve complete group membership or prove coexistence |
| [Installation context](INSTALLATION-CONTEXT.md) | SYSTEM default, gated Current user MSI/EXE/MSIX/APPX, scope checks and live context guards | User installation needs standard-user endpoint acceptance; the VM runner tests SYSTEM |
| [Static installer checks](STATIC-INSTALLER-CHECKS.md) | PE elevation manifests and effective MSI structure/properties/transforms | Strong negative findings; plausible media still needs endpoint acceptance |
| [Readiness](READINESS.md) | Exact-build scenario evidence, provenance, publication policies and scoped overrides | Local/mocked checks cannot satisfy endpoint scenarios; manual reports remain attestations |
| [VM validation](VM-VALIDATION.md) | Disposable isolated Proxmox clones, SYSTEM scenarios, exact payload transfer and ownership-checked cleanup | Requires configured lab/token/template privileges; current-user validation is outside this runner |
| [ARM64](ARM64.md) | Architecture verification, native detection and source manifests | Matching native ARM64 endpoint lifecycle evidence remains separate from package creation |
| [Custom/licensed content](CUSTOM-SOURCES.md) | Private immutable uploads, resumable chunks, script bundles, support files and maintained licensed-source matching | No automated vendor entitlement/login acquisition or cross-customer private-byte access |
| [MSP patches](MSP-PATCHES.md) | Update-only patch packages and verified patches applied with custom MSI content | Patch applicability/sequence and actual endpoint behavior need a matching pilot |
| [Running applications](RUNNING-APP-EXPERIENCE.md) | Opt-in runtime identity/root discovery, ownership checks, durable roots, prompt cadence and outcome logs | Physical session behavior needs endpoint tests; the shared policy is disabled for Current user |
| [Assignments/installer controls](ASSIGNMENT-CONTROLS.md) | Filters, priority, timing, restart grace, requirements, portal details and return codes | Intune acceptance, applicability and endpoint behavior are separate outcomes |
| [Dependencies](APPLICATION-DEPENDENCIES.md) | Saved prerequisites for new publications, live relationship editing and context/cycle guards | No arbitrary prerequisite packaging or atomic cross-app relationship transaction |
| [ESP/tags/categories](INTUNE-CONFIGURATION.md) | Customer mappings and reviewed new-publication/transition configuration | Requires corresponding grants/resources and verification of accepted live state |
| [Update policies](MANAGEMENT-AND-UPDATES.md) | Source/build/upload choices, reviewed Install/Update coverage, assignment inheritance and optional supersedence | Review the covered purpose and assignment source; excluded deployments can stay behind |
| [Update health and fixes](UPDATE-SELF-REPAIR.md) | Outcome markers, documented failure classes and guarded same-version content fixes | Auto-apply has policy/evidence gates; an observed recovery does not prove causation |
| [Health scripts](REMEDIATIONS.md) | Consented SYSTEM Remediations reporting and one bounded IME restart when eligible | Requires licensing/permission and enrolled-device acceptance; HKCU markers are outside coverage |
| [Content refresh](CONTENT-REFRESH.md) | Reviewed same-version content comparison/replacement, retained app IDs and relationships | Approve first or Off; refresh affects all assignments and has no automatic mode |
| [Cleanup history](CLEANUP-HISTORY.md) | Customer-scoped confirmed/uncertain/skipped removal evidence with bounded retention | Earlier history is incomplete; filesystem/Graph writes cannot join the local transaction |
| [Version transitions](VERSION-TRANSITIONS.md) | Durable step journals, guarded assignment/reference movement and pause/resume/cancel | Completion establishes configuration movement rather than endpoint installation |
| [Health gates](HEALTH-GATES.md) | Frozen supported device populations, exact-version outcomes, maintenance windows and audited exceptions | Unsupported/dynamic/user/nested membership and filters block automated eligibility |
| [Retention/recovery](RETENTION-RECOVERY.md) | Reviewed cleanup, protections, assignment snapshots/restoration and opt-in schedules | Unknown remote references block deletion; snapshots do not guarantee endpoint downgrade |
| [Storage](STORAGE-RETENTION.md) | Local policy/overrides, customer-wide Intune retirement and server-maintenance controls | Separate authorization and protected references can retain data beyond target ages/counts |
| [MSP campaigns](MSP.md) | Immutable shared revisions, application sets, private customer bindings and durable per-target progress | Customer resource/content mappings and live multi-tenant acceptance need review |
| [Inventory](SOFTWARE-DISCOVERY.md) | Observed installed software, conservative matching, resolutions and enrollment preview | Unsupported/ambiguous records remain visible; inventory does not establish total eligibility |
| [Device reporting](DEVICE-REPORTING.md) | Device/user observations, exports, recurring collection and history | Freshness, partial data, identity and exact versions limit conclusions |
| [Investigation](DEPLOYMENT-TROUBLESHOOTING.md) | Configuration/targeting inspection, linked outcomes and scoped support observations | No automatic endpoint collection/remediation or inferred missing diagnostics |
| [Desired configuration](DESIRED-CONFIGURATION.md) | Versioned intent, ownership choices, drift inspection and reviewed reconciliation | External Graph edits can race between the final read and write |
| [Automation API](AUTOMATION-API.md) | Scoped credentials, OpenAPI, portable documents, dry runs, reviewed import plans and CLI | CI must configure transport/secrets/bindings; importing a profile does not deploy it |
| [Customer reports](CUSTOMER-REPORTS.md) | Targets, exclusions, sanitized HTML/PDF/CSV, schedules and scoped read-only portal | Observation age is separate from vendor release/CVE age; unknown populations stay unknown |
| [Risk insight](RISK-INSIGHT.md) | Opt-in public-feed matching against observed deployed versions with reviewed product identities | Inspect the version's evidence source; incomplete mappings/feeds or unknown versions cannot establish absence of risk |
| [Notifications](NOTIFICATIONS.md) | Graph email/webhooks, branded previews, outbox retries, quiet hours and digests | Provider acceptance needs a configured destination; a lost response can cause duplicate delivery |
| [Identity](AUTHENTICATION.md) | Local accounts, OIDC/SAML/LDAPS, scoped roles, login policy and host recovery | IdP MFA, availability and workstation/server trust remain operational prerequisites |
| [Host maintenance](PLATFORM-UPDATES.md) | Native setup, reviewed release updates, preserved recovery runner, HTTPS renewal and customer certificate import | Requires the supported Windows/SYSTEM installation and verified recovery material |

## Windows Intune deployment and update review

The comparison here covers Windows application management in Patch My PC Cloud and the corresponding FLYTIMP workflows. Patch My PC describes creating the next Intune app, transferring assignments and references, and optionally cleaning up the previous version. Its unassigned deployment option covers both installation and update-only apps. [Windows update behavior](https://docs.patchmypc.com/patch-my-pc-cloud/deployments/manage-deployments/updates) · [Unassigned deployments](https://docs.patchmypc.com/patch-my-pc-cloud/deployments/technical-references/deployment-without-assignments)

| Operator goal | FLYTIMP workflow and verification |
| --- | --- |
| Configure the packaging workspace | Setup applies branding to the selected workspace. Choosing Local packaging switches the customer context before the next step. [Setup](SETUP.md) |
| Discover and package a Windows release | Applications shows the selected installer, source and architecture. WinGet discovery honors index refreshes and preserves version strings. After an upstream error, the previous successful inspection keeps its timestamp. The source guide distinguishes an unavailable feed from an incompatible installer. [Application sources](APPLICATION-SOURCES.md) |
| Verify the packaged installer | The post-install verifier and the VM readiness check treat detector errors on standard error as failures, including when standard output reports the application installed. Readiness binds evidence to the exact build and execution context. [Update resilience](UPDATE-RESILIENCE.md) · [Readiness](READINESS.md) |
| Install once, offer through Company Portal, or patch existing installations | Deploy to Intune offers Required, Available and update-only. A Required update-only companion can keep Available installations current. Installation and update-only apps can also be uploaded without targets. Review identifies the line and proposed future policy. Direct assignment keeps Available intent when the operator changes target type and prevents a screen refresh failure from submitting an accepted job twice. [Quickstart](QUICKSTART.md) |
| Advance the assigned version | Keep up to date uses the reviewed source on each line. It carries targeting, settings, exclusions and installation requirement rules. Detection and update-only applicability follow the new build. Directory checks exclude publications from an earlier customer connection. [Management and updates](MANAGEMENT-AND-UPDATES.md) |
| Preserve dependencies and staged targeting | Use Upload new versions only with automatic Version transitions. Outgoing dependencies are prepared before the pilot. Broad targeting, Uninstall inclusions, incoming references and selected ESP membership move in the final stage. The worker reconciles uncertain writes and raises critical review when it finds lost coverage after retirement. [Version transitions](VERSION-TRANSITIONS.md) · [Patch My PC dependency timing](https://docs.patchmypc.com/patch-my-pc-cloud/deployments/update-rings/dependencies) |
| Change packaging for the same version | Content refresh previews a new build for the retained Intune app ID. Installation requirements set in Intune survive activation. Update-only applicability and detection are supplied by the replacement package. [Content refresh](CONTENT-REFRESH.md) |
| Diagnose, recover and retire | Jobs and Attention distinguish upload, assignment and configuration failures. A lost Graph response directs the operator to check the recorded operation before trying again. Device reports provide a separate view of observed outcomes. Retention checks references before deleting old apps, and recovery records the targeting available for restoration. [Device reporting](DEVICE-REPORTING.md) · [Retention and recovery](RETENTION-RECOVERY.md) |

Patch My PC documents custom requirement copy for base installation apps. The installation paths above merge the source’s registry, file and PowerShell rules with the target’s existing requirements before moving assignments. Device applicability still needs a pilot with matching and nonmatching devices. [Patch My PC requirement-copy scope](https://ideas.patchmypc.com/ideas/PATCHMYPC-I-4194) · [Microsoft Win32 application rules](https://learn.microsoft.com/en-us/graph/api/resources/intune-apps-win32lobapp?view=graph-rest-beta)

The shared generator and packaged detection verifier changed, so the build service reassesses the build key of every package. Rebuilt packages receive the corrected detection and update requirements for their installer and context. Existing Intune content follows its configured refresh and approval workflow. [Update resilience](UPDATE-RESILIENCE.md) · [Content refresh](CONTENT-REFRESH.md)

## Evidence levels

- **Structural/local checks** verify schemas, generated syntax, hashes, state transitions and fixture behavior. They can use inert PowerShell stubs or mocked Graph services.
- **Package evidence** establishes verified source inputs and generated artifacts for a recorded build. It does not prove endpoint installation.
- **Live tenant evidence** establishes accepted reads/writes in a designated tenant at a particular time. It does not establish all devices' results.
- **Endpoint evidence** records scenarios for exact package identity, OS, architecture and execution context. A successful scenario does not imply all applications/environments have passed.

Use [Readiness](READINESS.md) to record endpoint evidence and [Device reporting](DEVICE-REPORTING.md) to interpret collected deployment outcomes.

## Outside the implemented scope

The supported topology uses one Windows console/packaging host and Microsoft's global cloud. Separate worker fleets, active-active scheduling, customer-specific national-cloud endpoints, ConfigMgr migration, macOS packages and the proposed advanced endpoint agent are not implemented. The shared VM runner does not validate Current user packages or replace native ARM64 endpoints.

The platform does not acquire licensed vendor content/entitlements, resume arbitrary failed Intune content uploads, promise endpoint rollback/downgrade or remotely remediate devices without an explicit supported workflow. The standard installation runs as SYSTEM. Dedicated service identities and offline release signatures are unsupported.
