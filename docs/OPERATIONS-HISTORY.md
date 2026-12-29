# Operations and recovery

> **FLYTIMP historical record.** These instructions describe earlier releases. Features and limits may have changed. Use the [current guides](README.md), [capability status](PARITY-STATUS.md) and [history index](HISTORY.md).

## MSI wrappers and error 0x87D1041C

This Intune status means the installer returned success but detection did not find the application. Check the PSADT/MSI logs and the published detection script before retrying installation.

Firefox's MSI launches Mozilla's EXE and does not retain MSI product registration. The generator recognizes Mozilla's `WrappedExe` custom actions (including packages with a dummy component) and MSIs without components. These wrappers require file/registry version detection or a custom detector, and the application's uninstaller. Other vendor wrappers may require a custom recipe after inspecting their behavior.

The 10 September 2026 hotfix retains MSI downloads and PSADT packaging. Firefox uses `firefox.exe` version detection and `uninstall\helper.exe /S`. Equal/newer versions are detected; Update deployments qualify only for an older installed version. Existing published apps retain their rules until explicitly repaired; installing the hotfix alone does not rewrite customer apps.

After applying a detection correction, use Company Portal **Settings → Sync** on the affected device. Portal reports can lag behind endpoint evaluation.

## Startup, shutdown and updates

Fresh installations use `FLYTIMP`; existing installations may retain their legacy task name (see [compatibility](BRAND-COMPATIBILITY.md)). `FLYTIMP` is a scheduled task that starts at boot under SYSTEM. The web server and worker run together.

The installed task starts the service automatically. Update and certificate actions manage their own service restart and report completion in the console.

Wait until no job is running before a planned shutdown or backup. A job interrupted by a restart is marked `interrupted`; it is not blindly replayed. Queued jobs persist. Failed/interrupted discovery and build jobs can be retried as new jobs. **Check source & retry** discovers current release metadata and rebuilds with the current recipe and customer settings. A successful rebuild marks the original attempt `recovered`, retaining its error and the replacement build ID.

To update the application, use **Settings → Platform updates → Check GitHub → Download & verify → Review installation**. The console checks idle work, backs up the installation and performs the restart and health verification. Configure private release access through the write-only token field on that page; no environment edit or manual restart is required. Failed operations show sanitized diagnostics and rollback status, with **Recover operation** where applicable. See [Platform updates](PLATFORM-UPDATES.md). Do not run multiple web/scheduler instances against the same database.

Evergreen application definitions follow the latest upstream EvergreenApps release. The daily catalogue sync runs `Update-Evergreen` on a copy of the installed definitions, which checks the release archive and every extracted file against the release's hash list. The copy replaces the installed definitions only when every file matches that list. If an update fails, the installed definitions stay in use and the catalogue shows the error; the next sync retries. Most applications look up their newest version from the vendor at discovery time, so new application versions never wait for a FLYTIMP release. See [runtime and signer trust](SCRIPT-GENERATION-HARDENING.md) for signer migration and network limitations.

## Backup and moving to another VM

Use an encrypted, access-controlled backup destination. Stop the console after its running jobs finish and copy:

- The complete application source and package lock.
- `data`, including `factory.sqlite`, any `-wal`/`-shm` files and `private\master.key`.
- `runtime`, including the exact PSADT template, module versions, Evergreen definition cache and `runtime-lock.json`.
- The original customer authentication PFX files and their passwords, retained separately through your certificate-management process. Keys imported through the console are non-exportable; retain the original enrollment material.

Keep the original installation path on the replacement VM: build records contain absolute artifact paths. A different path requires an explicit database path migration. Preserve the encryption key and use the installation workflow for the replacement host. Once its console is available, import the original customer PFX files through each customer's connection form. Renew the console certificate through **Settings → HTTPS** for its configured hostname. The task name and firewall rule belong only to this console.

Never run both the original and restored scheduler against the same customer at once. A restored backup may predate assignments made after the backup; reconcile active rollouts/publications before enabling scheduling. One running instance is supported.

## Upload uncertainty

An upload can succeed remotely even if the local process loses its response. The console blocks a fresh publication of the same build/purpose while a prior upload is failed/interrupted.

1. Open the failed job. Its `publicationKey` is in the job's persisted payload.
2. Find the corresponding app in Intune. Its notes must be exactly `FLYTIMP publication=<publicationKey>`.
3. If Intune has a published app with committed content, choose **Reconcile** on the job and enter the Intune app ID. The server validates the marker, publication state and content before recording success.
4. If it is a partial/non-published app, resolve it in Intune first. This version does not automatically delete partial apps or resume a broken content upload. Do not repeatedly create new jobs hoping the error disappears.

The PowerShell worker also stores a successful upload receipt alongside the package. Operators can use that app ID for reconciliation. It does not automatically replay an uncertain upload.

## MSI uninstall failure with exit code 60001

The 11 September 2026 uninstall correction generates `Start-ADTMsiProcess -Action Uninstall -ProductCode '{GUID}'` for native MSI packages. Older builds passed the product GUID to `-FilePath`; PSADT 4.1.8 rejects that argument with `InvalidFilePathParameterValue` and "The specified input has an invalid file extension" before starting Windows Installer. Required uninstall targeting can therefore reach the endpoint while leaving the application installed. MSI wrappers retain their application-specific uninstall commands.

Install the corrected generator on the packaging host, then create a fresh build and publish its corrected content. Reusing an older build or retrying its assignment retains the faulty script. Existing Intune content and endpoint cache files are not modified by a source update. Validate the fresh package's uninstall under SYSTEM and independently check that the target product is absent before recording endpoint success.

## Discovery and installer integrity

Automatic detection uses the package's registration identifiers as well as its product name. An exact uninstall product code or a manifest-provided bundle upgrade code can establish identity when catalogue and installed publisher names differ. Without such an identifier, both product and publisher must match. Edition/channel matching, installed architecture and version checks still apply.

For WiX Burn bundles, the cached setup executable is not the installed application. Detection follows the bundle's machine-level dependency registrations to its MSI products, then requires an installed, per-machine product with the bundle's product name and publisher, the requested architecture and a readable cached MSI. Driver/runtime dependencies, absent or advertised products, and per-user installations do not satisfy detection. The version comes from the installed application MSI. Bundles with no verifiable matching MSI are not detected by this mechanism; registration or setup-file presence alone is insufficient. This uses the [WiX dependency registry format](https://github.com/wixtoolset/wix/blob/main/src/libs/dutil/WixToolset.DUtil/deputil.cpp).

Generator fixes apply to newly built packages. After updating the packaging host, rebuild affected packages and use **Update existing Intune app** to deliver the corrected scripts while retaining app IDs and assignments. Existing immutable packages and historical device reports are not rewritten; success requires endpoint reevaluation and a subsequent report collection.

Adding an application to a customer queues discovery automatically, including configure-only campaigns. Changing its source, architecture or installer filters invalidates old discovery and queues a new check. **Check now** is an optional immediate refresh. **Build package** first discovers when metadata is missing or older than the customer's configured discovery interval. Automated ongoing discovery/build/publish remains controlled by the application's subscription settings.

The catalogue selects an available installer architecture. Greenshot currently supplies an x86 EXE; x86 packages can target both x86 and x64 Windows. Installer selection does not establish that EXE quiet installation, uninstall or endpoint behavior has been tested.

Version 0.4.1 supplies Greenshot's machine-wide silent recipe for both catalogue providers. The valid signer is **Thomas Braun**, not the application display name. Signature and source SHA256 validation remain enabled. Its registered `Greenshot_is1` uninstall entry supplies DisplayVersion detection and the uninstall location; additional quiet uninstall arguments are included. Missing EXE installation, uninstall or detection settings fail before downloading. Publisher errors show the actual signer and expected pattern separately from signature validity.

The Greenshot installer runs in native 64-bit installation mode on x64 Windows despite the x86 catalogue architecture. It also contains a vendor thank-you URL action. The recipe uses `/ALLUSERS` and `/NORUN`; validate installation, running-app handling, update and uninstall under SYSTEM on pilot devices. Sources: [Greenshot installer source](https://github.com/greenshot/greenshot/blob/v1.3.315/installer/innosetup/setup.iss), [installer options](https://github.com/greenshot/greenshot/blob/v1.3.315/installer/additional_files/installer.txt), [WinGet manifest](https://github.com/microsoft/winget-pkgs/blob/master/manifests/g/Greenshot/Greenshot/1.3.315/Greenshot.Greenshot.installer.yaml).

The unsigned 7-Zip MSI uses its published SHA256. Its catalogue recipe does not require an Authenticode signature; checksum checks remain mandatory. For PDF-XChange Editor, the console can use a version-specific vendor URL from WinGet when its version, architecture, installer type, SHA256 and host agree with Evergreen. Mismatches remain failures. A retry never accepts a different hash merely because a download completed.

Known upstream logo corrections are stored in `catalog/overrides.json`. Recipes without a source logo default to installer extraction; successful build icons are also available to the customer UI. An installer without a usable icon requires a supplied PNG. Catalogue membership does not guarantee a logo or a validated deployment recipe.

An icon URL is downloaded from the host the recipe names, under the same transport policy as the installer: HTTPS on port 443, no credentials in the URL, no private network addresses, a redirect limit, and at most 1 MiB, which must then be a PNG of at most 2048 pixels. A redirect to any other host is refused, apart from the catalogue's own GitHub icon hosts. Earlier releases approved only those GitHub hosts, so a catalogue icon hosted anywhere else failed the build after the installer had already been downloaded.

MSI packages install for all users. Intune runs a package as the SYSTEM account, and an MSI that defaults to a per-user installation (`ALLUSERS=2` with `MSIINSTALLPERUSER=1`, or no `ALLUSERS`) would otherwise install into the SYSTEM profile, where no user can start it while it still counts as installed. The install command therefore passes `ALLUSERS=1` unless the recipe's installer arguments set `ALLUSERS` themselves. The install step first removes a copy of the product family that Windows Installer records as installed for SYSTEM only, and detection does not count such a copy.

A download host that answers 429 (too many requests) or 502–504 is asked again after the delay it names in `Retry-After`, otherwise after 5 and then 10 seconds: three attempts at most, and never more than a minute per wait. This applies to installers and icons alike, and a failure names which of the two it was. When a recipe's icon URL still cannot be downloaded, or does not deliver a usable PNG, the build uses the installer's own icon and the build job says so; the next build downloads the icon again. A script package has no installer icon, so its build stops and names the icon.

## Group directory freshness

Each connected customer has a complete group snapshot, refreshed after 15 minutes and when a stale selector is opened. All Graph continuation pages are followed. The UI shows the count, last successful refresh, page completeness and any refresh failure, and supports group search and an immediate refresh. A failed refresh preserves the last complete snapshot. Selected group IDs are checked against Graph before assignment; the snapshot is for selection, not assignment authorization.

## Ring behavior

Rings are optional. From **Packages & jobs → Published to Intune**, choose **Assign directly** to add Required or Available group targets, or Required All Devices, with optional exclusions and a deadline for new Required assignments. Existing Intune assignments and their settings are preserved. This is an additive assignment flow, not an editor for existing assignment settings. The queue records partial failures; **Retry assignment** checks existing targets before adding missing ones. Finish or cancel an active rollout for the same application before direct assignment, so a new target cannot silently bypass its ring gates.

Every inclusion/exclusion picker has its own name/ID search and selected count. Selections persist through filtering and directory refresh; a previously selected group missing from the directory remains visible for review and will fail live validation if deleted. Refresh the browser after upgrading. Assets carry release versions, and future upgrades show a reload banner.

Automatic publishing can run without rings. Select **None — upload only** under Automatic assignments. Existing subscriptions that used rings retain that behavior; newly configured automation defaults to upload only. Campaigns also choose whether future automatic publications use customer rings. Manually published apps remain unassigned until an operator chooses a delivery method.

Pause/cancel prevents future assignments; it cannot recall an assignment already sent to Graph. It does not uninstall applications or reverse installations. Assignments already in flight may complete as a pause is recorded.

If a ring partially assigns before Graph fails, the scheduler pauses it. Resume checks individual assignments and adds only missing targets. Approval and delay must both pass. The operator is responsible for reviewing pilot health before approval; Intune's app-wide summary is not a per-ring health gate.

Intune group exclusions apply across an app, so the same group cannot be excluded in one ring and included in another. The validator rejects exact group conflicts; it cannot guarantee disjoint nested/dynamic membership. Use deliberate, disjoint device groups for predictable staging.

Vendor self-updaters can bypass your intended ring timing. Build packages that turn the application's own updater off where controlled version rollout is required; see [Vendor automatic updates](VENDOR-UPDATERS.md). The console only changes the documented setting of each application it packages and does not disable vendor update services globally.

## Native Intune dependencies

Open **Dependencies** beside a published app. The picker reads all pages of this customer's published Win32 apps and searches by name, version, publisher or app ID. **Automatically install** installs a prerequisite before the parent; **Require already installed** only checks that prerequisite's detection. Update-only publications from this platform cannot be selected for automatic prerequisite installation because they cannot install an absent app.

Saving replaces the selected app's outgoing dependency list and preserves outgoing supersedence relationships. Removing a checked item removes that dependency when saved. Existing assignments are affected by the new dependencies. Changes are tenant-scoped, audited and reread after saving. The server rejects self-dependencies, cycles, stale edit revisions, unsupported relationship types and chains exceeding 100 dependencies. Concurrent edits from this console are serialized; Graph does not provide an atomic cross-application transaction, so avoid concurrent relationship edits in Intune during saving.

Dependencies are attached to the specific published Intune app, including any existing dependency chains of the selected prerequisites. They are not copied automatically to later publication objects or other customers. Configure dependencies for a new publication before assigning it. Prerequisites must already be published Win32 apps; Store apps, legacy MSI LOB apps and automatic prerequisite packaging are not supported.

This integration uses Microsoft's documented Intune Graph beta [updateRelationships action](https://learn.microsoft.com/en-us/graph/api/intune-apps-mobileapp-updaterelationships?view=graph-rest-beta) and [dependency types](https://learn.microsoft.com/en-us/graph/api/resources/intune-apps-mobileappdependencytype?view=graph-rest-beta), with the existing DeviceManagementApps.ReadWrite.All permission.

## Storage and logs

Each build stores source media, the PSADT wrapper, detection/requirement scripts, icon, manifest and `.intunewin` under `data\artifacts\<build-id>`. Client log paths are configured in Settings and embedded in future packages. Server job outcomes/audit events are in SQLite, with build evidence in manifests.

Builds require at least 10 GiB free disk at start; installer downloads are capped at 2 GiB, icons at 1 MiB, ZIP expansion at 4 GiB. Version 0.9 adds configurable retention and deletion previews under Packages & jobs → Storage & cleanup. Defaults keep two versions, expire older builds after 30 days and failed/orphan files after 7 days, target 20 GiB free and budget 100 GiB for artifacts. Enable automatic cleanup after reviewing the preview; it starts disabled on upgrade. Active work, recovery pins and shared references are protected. See [Storage and deletion](STORAGE-AND-DELETION.md).

## Limits in earlier releases

- A successful upload alone does not verify code signing, assignment or installation and removal on devices.
- Named local administrators, operators and viewers with customer scopes are supported. Configurable OIDC/SAML/LDAPS authentication is available; enforce MFA at the identity provider. See [Authentication](AUTHENTICATION.md).
- Operator approval and elapsed-time gates; no per-ring device health thresholds, failure-based automatic promotion, emergency rollback or maintenance calendars.
- Keep up to date moves assignments, Enrollment Status Page membership, scope tags and categories to each new version and can make it supersede the previous one. It can also keep the same availability and deadline timing for each new version instead of copying fixed dates; see [Assignment and installer controls](ASSIGNMENT-CONTROLS.md). Dependency selections are not migrated to new publications. Explicit app deletion is available with live previews and confirmation. Old version-aware detection helps avoid downgrade loops but is not a complete app retirement policy.
- No content-upload resume or automatic cleanup of failed Intune apps.
- MSI/EXE and an explicit ZIP-to-MSI/EXE path are supported. MSIX, MSP-only patch sequences, licensed download portals, custom script bundles and all upstream PSPackageFactory recipes need dedicated adapters.
- The searchable catalogue ships with 571 Evergreen and 14,779 WinGet entries. These are source definitions, with overlap between providers. They are not all validated deployment recipes. Inspect variants and build/endpoint-test the applications used by your customers.
- No automated VM install/uninstall sandbox. A package that builds must still be validated on test endpoints.
- Global Microsoft cloud only; customer-specific national cloud endpoints are not implemented.
- Source URLs may be mutable. MSI metadata is compared to discovery; supplied checksums are enforced. For repeatable manual/ZIP packaging provide a version-specific URL and independent SHA256.
- Full disk, identity provider outages, certificate expiration and API throttling need normal operational monitoring.

Catalogue updates run daily; **App catalogue → Refresh sources** runs an explicit refresh. The Microsoft-signed WinGet index is verified before extraction. A failed refresh retains the previous index. Campaign cancellation stops queued jobs and future pipeline steps; an already-running job can finish. Customer overrides are preserved by default when reapplying a shared application set.

## Code signing and update-only targeting

See [Signing and updates](SIGNING-AND-UPDATES.md) for certificate provisioning, client trust, certificate renewal/migration, native All Devices assignment, and an endpoint test matrix. Signing is disabled by default. New builds capture the selected signing policy; old artifacts must be rebuilt to adopt it.


## Package reuse and recipe identity (0.6)

Adding the same catalogue source, architecture and filter combination returns the existing recipe and preserves its customizations. The shared library and MSP enrollment use the same identity. To change an existing recipe, edit it; adding the same source again does not overwrite it.

Build identity includes the parsed recipe (including scripts and logo), installer URL/version/architecture/type/SHA256, PSADT settings, signing profile, runtime lock and build implementation. Queued builds for the same recipe coalesce. Before reusing an artifact, the worker rehashes the package, icon, detection and requirement files. Identical configurations can reuse bytes across customers, with customer-scoped build references; different customer settings produce different packages. Repeating a successful build for the same recipe records a reuse job without adding another artifact row. Missing or changed files force a rebuild. Older builds without a build fingerprint are retained but cannot qualify for the new cache; the first build after upgrading establishes its provenance.

Publishing checks existing publication identity and verifies the live Intune app. It also reads the tenant inventory before upload and blocks possible same-publisher/name/version duplicates. A possible name match is not proof of identity. Review or link the app under Deployments, or explicitly select a separate publication in the upload dialog. Unattended publishing stops on an ambiguous duplicate. Linking an external app records its recipe and purpose; it does not replace content or claim its existing package is identical. Existing Intune content is not overwritten by this release.

## Tenant deployment inventory and editing (0.6)

**Deployments** reads all pages of the customer's Win32 app inventory, including externally created apps. Search by name, publisher, version or Intune ID. The view distinguishes platform publications, linked external apps and unlinked Intune apps, and reports recorded publications missing from the tenant. Refresh reads Graph again; a failed read does not replace the last complete server snapshot.

**Edit deployment** can change app display name, description, publisher and install/uninstall commands; inspect current rules; manage dependencies; add assignments; or edit/remove individual assignments. Assignment edits support intent, notifications and UTC start/deadline, with an option to keep existing timing. The original group target, assignment filters, delivery optimization and untouched settings are preserved. Add a new target and remove the old assignment to change groups. Removing an assignment does not uninstall software already delivered. An active or paused ring rollout must be completed/cancelled before deployment edits, and queued assignment work must finish first. Optimistic revisions reject stale edits; Graph does not offer a transaction spanning external administrators' simultaneous changes.

These operations use Microsoft's [assignment update](https://learn.microsoft.com/en-us/graph/api/intune-apps-mobileappassignment-update?view=graph-rest-1.0) and [assignment delete](https://learn.microsoft.com/en-us/graph/api/intune-apps-mobileappassignment-delete?view=graph-rest-1.0) APIs. Customer access, viewer restrictions and audit logging apply.

## Custom detection and lifecycle scripts (0.6)

Under **Applications → Edit → Detection and PowerShell scripts**, choose generated or custom PowerShell detection. Custom detection must exit 0 and write output when installed, otherwise exit 1. A custom update requirement must exit 0 and write True only when the app is installed at an older version. Leaving the requirement empty retains generated version checks if an MSI UpgradeCode, registry DisplayVersion or versioned file is available. If none exists, Update publishing is blocked until a custom update requirement is provided.

Optional pre/post scripts cover installation, uninstallation and repair. Install/uninstall overrides replace generated installer commands; a repair override can supply repair behavior. Hooks are packaged in SupportFiles/FactoryScripts, run in their corresponding PSADT phase, and receive the PSADT session/functions. All scripts receive `$FactoryTargetVersion`, `$FactoryArchitecture` and `$FactoryAppName`. Use `throw` to fail a hook; `exit` can terminate the deployment host. Hook changes apply to future packages, not already published content.

**Check PowerShell syntax** parses scripts without executing them. Customer recipe saves and builds validate syntax, and builds also parse generated scripts. This does not prove script correctness on an endpoint. When code signing is enabled, custom hook files are signed and verified along with the deployment and Intune scripts. Scripts are administrator/operator-authored executable configuration; don't embed credentials in recipes or packages. The implementation follows PSADT's [deployment phases](https://psappdeploytoolkit.com/docs/4.1.x/deployment-concepts/deployment-structure).

## Authentication and host recovery (0.7)

See [Authentication](AUTHENTICATION.md) for OIDC, SAML, LDAPS, role/customer access, session expiry and external-only login. Provider settings and encrypted credentials follow the database/master-key backup. Run `tools/recover-auth.mjs --confirm-local-recovery` using the bundled Node runtime on the host to restore local-only sign-in and revoke sessions. No new identity provider is enabled by an upgrade.

## Readiness and publication validation

Use **Packages & jobs → Readiness & evidence** for the exact-build scenario matrix, manual text-log attachment, historical import, explicit sharing and scoped overrides. Administrators may opt into required scenarios under Settings. Existing customers default to policy off. A blocked job with `uploadAttempted: false` can be submitted again after recording evidence; attempted uploads still require normal reconciliation. Legacy builds missing exact provenance require a new build before evidence can approve publication. Curated historical reports never imply catalogue-wide or full endpoint validation. See [Readiness operations and runner contract](READINESS.md).

## Named deployment profiles

See [Named profiles](NAMED-PROFILES.md) for migration, clone/rename/selection, profile package overrides, independent automatic rings, duplicate protection and targeting warnings. Publication reuse is scoped to the customer/profile/purpose; identical verified package bytes can still be shared. Existing recipes remain the default enrollment targets after renaming. Use Platform updates for the backup, upgrade and service restart, then refresh the browser and review any Imported profile names. No tenant write is performed by migration.

## Inventory and reporting (0.10)

Select a customer and open Installed software to refresh its Intune inventory, review identities and inspect reporting devices. Use Deployments → Device report → Collect from Intune to save a deployment observation. Report exports do not change application assignments. Unknown or absent telemetry is not success; these observations do not yet promote rings. See [Software discovery](SOFTWARE-DISCOVERY.md) and [Device reporting](DEVICE-REPORTING.md).

Use **Settings → Platform updates** for a verified release upgrade. The console checks idle work, verifies the archive, backs up files and configuration, applies migrations and performs the restart and health checks. Keep the backup until the new release is accepted.


## Deployment controls and private sources (0.12)

See [running applications](RUNNING-APP-EXPERIENCE.md), [assignment controls](ASSIGNMENT-CONTROLS.md), [Intune configuration](INTUNE-CONFIGURATION.md) and [custom sources](CUSTOM-SOURCES.md). Back up private source storage together with SQLite and its encryption key. Resolve unfinished publication configuration before deployment; the release preflight checks its journal alongside jobs, rollouts and notifications. A failed configuration can be retried from Packages & jobs without re-uploading. Cancelling remaining Intune steps retains already applied changes. Existing profiles do not enable new policies automatically.

## Validation and scheduled lifecycle work (0.13)

[VM validation](VM-VALIDATION.md) runs only in registered disposable guests and binds exact source manifests. Cancellation and restarts clean up owned clones; unresolved cleanup prevents connection changes and release deployment. Current and comparison packages stay protected until terminal cleanup. Failed terminal validation does not permanently pin artifacts.

[Automatic retention](RETENTION-RECOVERY.md) is optional and starts disabled. Enable it only after reviewing the policy and future-deletion authorization. Disabling it revokes pending automatic work, including while Graph reads are in progress. The latest install and update-only publications are retained separately, and replacement content/ring state is verified before deletion.

[Deployment reporting](DEVICE-REPORTING.md) supports separate device/user exports and per-app schedules. Save the interval in the app report. Interrupted exports resume using a lease; failures back off. Missing timestamps or device eligibility remain unknown.

## Evidence-based device investigation

Open a device’s reporting history and choose **Why has this device not updated?** Review timestamps and evidence gaps before selecting a remedy. Configuration refresh is read-only. Optional structured support requests require explicit scope/expiry confirmation and a reviewed upload; they do not run endpoint commands. See [deployment troubleshooting](DEPLOYMENT-TROUBLESHOOTING.md).

## Rollout health and maintenance

Administrators can configure [health gates](HEALTH-GATES.md) under Automation. The default is off. New rollouts snapshot the policy, freeze supported device populations and require fresh current-version outcomes before promotion. Unknown or changing populations block progression. Manual approval, ring delays, maintenance windows and health decisions remain separate requirements. Emergency exceptions have a scope, expiry and audited reason.

## Automation from CI

Administrators can create expiring, customer-scoped credentials under **Management → API credentials**. Start with `profiles:read` and `jobs:read`; grant planning and application actions only to reviewed pipelines. Store the one-time bearer value in the CI secret environment, retain TLS verification, and revoke credentials when retiring or rotating a pipeline.

The [Automation API guide](AUTOMATION-API.md) documents the OpenAPI contract, versioned JSON/YAML profiles, explicit private bindings, dry-run validation and exact reviewed plan execution. Profile imports apply local configuration only. Intune reconciliation requires a separate desired plan. Failed or partial operations must be reviewed before another execution; a revoked credential cannot resume them. Credentials can still be revoked during storage maintenance.

## Customer patch service reports

See [Customer reports, patch-age targets, exclusions and portal access](CUSTOMER-REPORTS.md). Reporting reads stored evidence; daily delivery starts disabled. Portal-only Viewer accounts require explicit customer scope, and every artifact is authenticated and directory scoped.

## Desired configuration reconciliation

See [Desired configuration](DESIRED-CONFIGURATION.md) for read-only drift inspection, reviewed field ownership choices and guarded reconciliation. Existing desired and live values are never silently adopted.

## Operational email and HTTPS maintenance

Configure delivery destinations under **Notifications** and preview each [branded email](NOTIFICATIONS.md) before sending an explicit destination test. Links require a saved console HTTPS address and retain normal authentication and customer access checks.

Inspect the public certificate under **Settings → HTTPS**. Choose **Renew certificate**, upload a PFX/P12 of at most 1 MiB, enter its password and confirm the exact console hostname. The independent maintenance task validates it, restarts HTTPS, verifies health and attempts rollback on failure. The console reports the renewal outcome. Pending renewal inputs are encrypted and removed when consumed; operators do not need host commands or a manual restart.

For customer authentication, an administrator opens **Customers → Edit connection → Import a customer certificate**, selects a PFX/P12 of at most 1 MiB and confirms the named customer and file. The PowerShell bridge validates the private key and certificate validity, imports into `LocalMachine\My` with a non-exportable private key and fills in the thumbprint. Save and test the customer connection afterward. The PFX password is never persisted or logged; audit records contain only the outcome and thumbprint. Retain the original PFX securely for disaster recovery. This currently uses the installed SYSTEM identity.

Apply published releases through **Settings → Platform updates**. Release publication does not deploy automatically.
