# FLYTIMP architecture

[Documentation home](README.md) · [Platform guide](PLATFORM-GUIDE.md) · [Operations](OPERATIONS.md)

FLYTIMP runs one Node.js web console, scheduler and state store on an x64 Windows host. It delegates packaging and certificate operations to fresh Windows PowerShell processes. Operators use HTTPS; the server connects to application sources, customer Microsoft Graph tenants and optional configured services.

WinGet installer downloads are staged by `server/installer-download.js`. Each request validates public DNS answers and pins its HTTPS socket; bounded streaming verifies the selected manifest SHA-256 before PowerShell receives local media. PowerShell rechecks copied bytes and retains publisher, archive and installer validation. The worker records sanitized download evidence and reclaims interrupted staging at startup. [Application sources](APPLICATION-SOURCES.md#trust-and-icons) describes the default and strict host policies.

## Components and data flow

```mermaid
flowchart TD
    Browser[Operator browser] -->|HTTPS| Node[Node.js Express console]
    Node --> Store[(SQLite WAL state and audit)]
    Node --> Jobs[Packaging job worker]
    Node --> Control[Independent single-flight control loop]
    Jobs --> PS[Hidden Windows PowerShell process]
    PS --> Sources[Evergreen, vendor installers and runtime tools]
    Node --> Index[WinGet index and GitHub release metadata]
    Node --> Private[Verified customer-owned uploads]
    PS --> Artifacts[PSADT payload, manifests and intunewin]
    Artifacts --> Upload[IntuneWin32App upload]
    Upload --> Graph[Customer Intune through Microsoft Graph]
    Control --> Graph
    Node --> Graph
    Node --> Optional[Identity provider, notifications and Proxmox lab]
```

| Layer | Main code | Responsibility |
| --- | --- | --- |
| Browser | `public/index.html`, `public/app.js`, `public/workspace-ui.js` and feature UI files | Authenticated views, forms, previews, background jobs and customer navigation |
| Application wiring | `server/index.js` | Constructs services, registers routes, establishes access controls and starts the listener |
| Persistent state | `server/store.js`, `server/record-kinds.js`, `server/report-index.js` | SQLite records, transactions, migrations, audit history and the derived index of device reports |
| Work orchestration | `server/worker.js` | Durable packaging jobs, recovery and the independent control loop |
| Source resolution | `server/catalogue.js`, `server/github-releases.js`, `server/custom-sources.js` | Searchable definitions, selected releases and private content |
| Package generation | `server/bridge.js`, `powershell/Invoke-Factory.ps1`, `powershell/Factory.Core.ps1` and helper scripts | Structured worker protocol, verified downloads, PSADT content and Intune upload |
| Tenant operations | `server/graph.js`, `server/deployment.js`, `server/rollout-assignments.js` | Scoped Graph access, assignments, relationships and live targeting guards |
| Update health/content | Update-health, remediation, resilience and content-refresh modules | Reported failure evidence, guarded fixes, consented scripts and reviewed same-version refresh |
| Lifecycle policy | Update-policy, health-gate, transition, desired-configuration and retention modules | Reviewed intent, evidence gates, handover, cleanup and recovery |
| Reporting | Device-reporting, software-discovery, troubleshooting and customer-report modules | Collected observations, investigations and sanitized artifacts |
| Host maintenance | Platform-update, HTTPS and maintenance modules plus preserved PowerShell launchers | Verified release replacement, certificate renewal, backups and recovery |

The frontend uses classic JavaScript scripts and shared API contracts. TypeScript checks JavaScript and declarations without generating a replacement frontend. See [Node](NODE-TYPES.md) and [browser](BROWSER-TYPES.md) coverage.

## Process and concurrency model

The installed boot task runs the console as SYSTEM. One packaging job runs at a time. A separate single-flight control loop evaluates rollouts, transitions, reporting and notifications while packaging runs. The queue schedules retention before dispatch, and idle server-folder cleanup gets the first opportunity before a new control cycle. Durable SQLite state preserves queued work and step journals across restart; interrupted packaging jobs require review rather than blind replay.

Each packaging or credential operation gets a fresh hidden Windows PowerShell process. This keeps IntuneWin32App's process-global authentication state from crossing customers. The bridge sends structured input over stdin, including sensitive credential material; it does not place secrets in command-line arguments. The protocol uses UTF-8 and records bounded, sanitized errors.

A worker process ends with one `FACTORY_RESULT:` line, which alone decides the outcome. Before it, a build or upload can print `FACTORY_PROGRESS:{"step":"download","done":123,"total":456}` lines. The upload counts the parts that the Intune module names; every other step counts bytes. `server/job-progress.js` only listens: the whole output goes to the check of the result unchanged. It keeps a known step name and two numbers, and a failure in it never reaches the work. The console lists the steps that this attempt reported. A build that no existing package replaces also lists the steps ahead. A reused package or publication, a resumed configuration and a continued package update therefore show only what they do. Progress stays in the memory of the worker: it writes no record, moves no console revision and disappears when the job ends or the service restarts. `powershell/Invoke-Factory.ps1` observes the steps from outside the packaging scripts, so reporting them changes no build key.

Application locks and repeated write guards prevent conflicting deployment operations. Before remote writes, services recheck customer identity, configuration revision, actor scope, cancellation, publication readiness and operation-specific authorization. Group selection caches help the UI; assignment authorization uses live tenant reads.

Graph reads and writes cannot form a cross-app atomic transaction. Another administrator can change state between the last check and the write. Services use step journals, rereads and verification to detect/reconcile partial work. Coordinate external edits during transitions, dependency replacement and cleanup. See [health gates](HEALTH-GATES.md) for population/retry checks and [desired configuration](DESIRED-CONFIGURATION.md) for ownership and drift guards.

Run one console/scheduler instance against an installation. Independent packaging workers, an external database cluster and active-active scheduling are outside the current implementation.

## Identity and isolation

Customer records bind local IDs to Microsoft directory IDs. Credentials, private uploads, settings, builds, publications, jobs and evidence carry customer ownership. Administrator, Operator and Viewer roles combine with explicit customer scopes; shared library administration needs administrator or all-customer operator access. Customer connection credentials and platform identity settings require administrator access.

Local sign-in and optional OIDC/SAML/LDAPS use the same scoped authorization. Portal-only viewers have explicit customer assignments and access to sanitized customer reports. Automation bearer credentials have their own customer/action scopes, expiry and revocation. They do not bypass reviewed-plan requirements.

The protected `data/private/master.key` encrypts stored customer secrets and optional service credentials with AES-256-GCM. Database and key must survive together. Customer certificate keys live in `LocalMachine\My` for the installed identity; retain original PFX enrollment material for restoration. Customer Graph certificates, console HTTPS certificates and package code-signing certificates have separate roles. [Authentication](AUTHENTICATION.md), [app registration](APP-REGISTRATION.md) and [signing](SIGNING-AND-UPDATES.md) explain provisioning.

## Durable application identity

`recipe.id` is the deployment-profile ID and remains the owner of builds, subscriptions, links, publications, enrollment and rollout history. A derived `applicationId` describes source/variant identity; it is not an authorization identifier. Startup migrations retain existing IDs and history.

A build snapshots recipe, source release, installation plan, effective package settings, runtime and signing. Its fingerprint includes material generator inputs. Reuse requires matching inputs and intact verified files. Profile labels alone do not alter package bytes; publication reuse also requires the same customer/profile and purpose. Shared bytes do not grant access to another customer's private validation evidence or uploaded content.

Installation context defaults to SYSTEM for historical records. User enablement binds the destination directory. Guards compare profile, build and live app context, and reject unsupported cross-context relationships. [Named profiles](NAMED-PROFILES.md) and [installation context](INSTALLATION-CONTEXT.md) describe the contracts.

An Evergreen profile is identified by the application id it was created with. When upstream renames an application, `catalog/evergreen-renames.json` records the former id and its successor. The stored id stays the identity in profiles, library entries, catalogue keys, build keys and update markers; only the browsing and discovery requests to upstream use the successor name. Adding an entry causes no rebuild and no content refresh: the file is not a build-key input and changes no stored id, marker or detection. The affected profiles discover again at their next source check. Entries are permanent: removing one would strand the profiles that rely on it. A conformance test fails when the catalogue references an Evergreen id that the bundled definitions do not contain and no rename covers.

## Artifact and publication integrity

Downloads follow approved HTTPS host/redirect, network-address and size policies. Selected checksums and publisher identities remain enforced on retry. Builds record source/payload hashes, package hashes, generated scripts/configuration and signing results. Package generation does not install application media on the packaging server.

Each new build/purpose publication creates its own Intune app. An explicit in-place package update preserves a reviewed app's identity and targeting while replacing content. Install and Update-only remain separate purposes; MSP patches use Update-only. New apps carry `FLYTIMP publication=<id>` notes. Reconciliation also recognizes legacy publication markers without rewriting existing objects.

If an upload loses its response, the platform retains an uncertain publication and blocks duplicate retries until reconciliation. Local receipt, remote marker, committed content and context establish identity. Partial upload resume and automatic deletion of unknown remote apps are outside the recovery contract.

## Deployment and evidence

Direct/ring assignments add individual targets and preserve external assignments. Rollouts establish exclusions before inclusion, reject targets that would bypass stages, and recheck live state during retry. Health policies bind a supported frozen device population and require fresh exact-version outcomes. An assigned stage alone does not establish successful installation.

Readiness binds validation to exact source/package/script hashes, profile revisions, context, architecture, runtime and signing. Manual attestations retain actor and environment; local/mocked checks cannot satisfy endpoint evidence. Publication gates and automation need explicit configuration. Customer reporting distinguishes device outcomes, inventory estimates and unknown populations.

Local artifact deletion, Intune app deletion, profile removal and assignment retirement have separate effects. Protection indexes and live previews retain active/recovery references. Restore plans can recover reviewed configuration where resources still exist; they do not promise endpoint downgrade. See [retention](RETENTION-RECOVERY.md) and [storage](STORAGE-RETENTION.md).

## Integration and operating boundaries

The implementation targets Microsoft's global cloud. Graph v1.0 supplies supported group/assignment operations and several report/mail routes; Win32 uploads, relationships and parts of Intune configuration/reporting use Graph beta. Check the feature guide and code for each route's API version. Consent and reference access are separate prerequisites.

Platform updates run through independent Windows maintenance tasks so the main console restart does not interrupt them. `server/console-certificate.js` replaces the HTTPS certificate inside the running process. The atomic replacement of `data/private/server.json` decides which PFX a start loads. Until a new TLS connection confirms the change, that file also names the previous PFX, so a stop at any point leaves a working certificate. A preserved verified updater/recovery runner provides last-resort recovery when installed code cannot start. The current implementation requires the SYSTEM installation. Offline release signatures are unsupported.

FLYTIMP imports selected metadata from the independent PSPackageFactory project; it generates its own PSADT v4 wrapper. Arbitrary upstream filters/scripts and AllUsers assignments are not imported. [Third-party credits](THIRD-PARTY.md) retain upstream attribution.

## Update health, same-version content and cleanup evidence

Application packages can write outcome markers and run post-install detection verification. The [resilience contract](UPDATE-RESILIENCE.md) separates installer outcome, completed negative detection and skipped verification. The server joins fresh Intune reports with optional device script evidence to classify [update-health issues](UPDATE-HEALTH.md); it does not infer a root cause from an unknown code.

[Same-version fixes](UPDATE-SELF-REPAIR.md) use the existing package-revision service and recheck publication identity, version, changed inputs, readiness, live state and policy scope. [Published content refresh](CONTENT-REFRESH.md) coordinates operator-reviewed replacements across stale same-version publications, with a durable outcome for each app. Both preserve Intune app identity, targeting and relationships; Graph content activation and local journaling are not an atomic transaction.

The [Remediations package](REMEDIATIONS.md) is a separate, fixed, hashed SYSTEM script pair. Tenant writes require verified consent, connected directory and current settings. Its reader covers machine markers; its bounded device action requests agent re-evaluation instead of invoking an installer. [Cleanup history](CLEANUP-HISTORY.md) journals customer-scoped removal results with bounded retention, coalesced non-deletions and incomplete historical backfill.
