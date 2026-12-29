# FLYTIMP operations and recovery

[Documentation home](README.md) · [Setup](SETUP.md) · [Platform updates](PLATFORM-UPDATES.md)

Operate one console/scheduler instance for the installation. Packaging, tenant delivery, reporting and maintenance share durable state; check Jobs and active lifecycle work before restarting, backing up or moving the host. The [architecture guide](ARCHITECTURE.md) explains the components and boundaries.

## Routine checks

| Check | Where to look | Action |
| --- | --- | --- |
| Failed/interrupted work or source issues | **Overview** and **Jobs → Details** | Review the recorded error and use the offered retry, source review or reconciliation action |
| Customer connection and feature grants | Customer connection test | Resolve expired credentials, missing consent or changed directory before tenant writes |
| Application update coverage | Application **Overview → Update policy** | Check Install and Update purposes, assignment sources, excluded deployments and paused state |
| Pilot/install outcomes | **Devices & reports** and application **Devices** | Collect reports and review timestamps, exact versions and unknown coverage |
| Capacity and retention | **Settings → Storage & maintenance** | Review disk, protected artifacts, schedules and blocked cleanup |
| Console certificate | **Settings → HTTPS** | Renew before expiry and preserve workstation trust |
| FLYTIMP releases | **Settings → Platform updates** | Check, download/verify and review installation when work is idle |
| Backups | Your protected backup destination | Confirm database/key, private content, artifacts, runtime and certificate enrollment material can be restored |

Scheduling requires the service to run. Queued work persists, but offline periods can delay checks and delivery. Feature guides document catch-up behavior and interval limits. Use normal host monitoring for disk, memory, service health, certificate expiry and outbound API failures.

**Overview** shows the first five prioritized attention items, each with its next action.
Expand **Show N more** to reach the remaining items and an item's **Details** for its recorded
context. **Jobs** in the header shows active work first; expand a job row for its outcome and
troubleshooting actions. **Job history** retains the full searchable history.
A source check or build that you start yourself offers **Cancel job** in its details until it begins or
other work starts to rely on it. A cancelled job never runs. The button is not offered for an application
with an earlier check or build that failed because it waited too long for other work. Automatic updates,
deployments and campaigns are stopped where they are managed, and the job's details open that place.

Installer version contradictions are immediate source issues: two independent signals—the embedded container version (EXE file/product fields, MSI ProductVersion or MSIX/APPX Identity version, counted together as one signal) and the download file-name version—that agree with each other and contradict the release block publishing and future assignments. Unavailable evidence fails open; suspect evidence only warns. A later passing build of the current release clears the issue automatically, without editing existing apps or assignments. See [source recovery](APPLICATION-SOURCES.md#refresh-and-source-recovery).

## Startup, shutdown and updates

Fresh installations register the `FLYTIMP` boot task under SYSTEM. Legacy installations can retain their original task name; inspect the task belonging to the actual installation root. The web server and packaging worker run together, with a separate control loop for lifecycle/reporting work. Do not start a second scheduler against the database or the same restored customer state.

Wait for active jobs and lifecycle operations to finish before a planned shutdown. Interrupted packaging jobs become `interrupted` and require review. Queued jobs remain. Failed/interrupted discovery and builds can be retried as new work. **Check source & retry** discovers current metadata and rebuilds with the current configuration; a successful replacement marks the old attempt recovered while retaining its error and replacement identity.

Use **Settings → Platform updates → Check GitHub → Download & verify → Review installation** for FLYTIMP releases. Independent Windows maintenance tasks manage backup, restart, health verification and recovery. Configure private GitHub access in the page's write-only credential field if required. Keep the installed path and data. Publishing a release does not deploy it to your host. See [Platform updates](PLATFORM-UPDATES.md) for active-work blockers, receipts, rollback and the preserved host recovery script.

FLYTIMP 0.58.1 and earlier do not know the [check between update stages](HEALTH-GATES.md#default-stages-and-the-check-between-them). If you return to one of them, an update that waits for device reports starts its next stage as soon as its delay has passed. Pause such updates first if they should wait. A stopped update stays paused until you resume it, and its next stage shows the reason as an error. If you resume it there, that ends the stop. After the next update to a version with the check, the rollout then shows why it is paused now, and **Resume rollout** checks the results of the stage again. A stage that the earlier version started has no saved devices, so the check ends with it and only the failure breaker watches the rollout. Finished updates show no old stop or wait.

On first start the worker downloads the WinGet list from Microsoft in the background and verifies the signature before indexing it. Each installation keeps its own `data/catalogue/winget.json` across platform updates. If the file is absent or damaged, scheduled WinGet checks stay due without creating jobs while the worker retries after one minute, doubling the delay up to one hour. Catalogue search shows the next attempt. Other sources remain available unless a profile specifies a WinGet ID for installer details. You can save profiles and update policies while the list loads. Scheduled checks, guided deployments and campaigns continue automatically when it arrives. Once the list is available, the worker checks for a daily refresh and leaves at least an hour between automatic attempts.

The daily catalogue refresh updates searchable indexes and verified Evergreen definitions. A failed refresh retains the previous usable definitions/index and reports the error. Vendor application release discovery has a separate purpose from a FLYTIMP platform update.

The packaging worker has two lanes. The heavy lane runs one job at a time and handles packaging, publishing and discovery that needs PowerShell or local content. The light lane runs network-only GitHub and WinGet discovery in parallel. Set `FACTORY_LIGHT_CONCURRENCY` to 1–4 slots (default 3).

Each dispatch admits jobs for up to five minutes. After that window, queued light jobs wait for the active heavy job and any other jobs already running to finish. The worker can then run maintenance and open another dispatch window.

## Console responsiveness

The console uses compact database metadata for workspace job/build lists, activity polling and
removal reference checks. Full package settings and recipe snapshots remain available to detail
views and packaging. These snapshots include PSADT branding images and grow with build/job history;
list views must not repeatedly decode or transfer those images.

An open console does not download state on a timer. Every 10 to 15 seconds it reads a tiny
console revision (`/api/tenants/:tenantId/console-revision`: a per-start identifier plus a change
counter that moves when any record the console shows is written or removed, and never on session
refreshes or platform-level audit entries) and fetches the workspace or the job list only when it
moved. A full refresh also runs at least every 120 seconds so time-dependent content ages, after
any failed revision read, and once when a hidden tab becomes visible; hidden tabs do not poll.
Status that changes without a stored write (a group or software-discovery sync starting, free disk
space, platform-update progress written to disk by the update task) can therefore appear up to 120
seconds late on an otherwise idle console.

The database creates and backfills the derived metadata automatically when opened. Inserts,
updates and deletes maintain it in the same SQLite transaction, including rollbacks. This adds a
derived table while preserving logical record values and build keys. The first opening of an older
database performs the one-time backfill. Normal complete
database backups retain the derived table too.

**Customers → App sets & campaigns → Edit set** loads revision numbers and profile names in one metadata
request. Historical pinned revisions stay selected. **Remove from platform** checks current job
references and reads full build snapshots only for the selected profile; it still rechecks the
reviewed revision and every removal protection when confirmed. Activity polling returns job
summaries; opening job details reads the full job.

Readiness still assesses full build provenance, and some worker paths still scan full job history.
The compact views reduce repeated work. Browser network timing and host CPU/disk observations
remain necessary when investigating a slow production console.

### Image snapshot storage

Saved image fields are deduplicated within their customer or shared scope. SQLite holds each exact
serialized image encoding once, and record JSON holds internal references. Full snapshot reads
restore the original image values; detail views, builds, retries, transfers and exports receive
the same content as before. Changing current branding does not change a historical snapshot.
Identical images owned by different customers remain separately scoped.

The first database opening after an upgrade automatically migrates legacy inline images in
checkpointed batches of at most 20 records, reading one full record at a time. It checks the exact
reconstructed JSON bytes before committing each batch, preserves record identities and timestamps,
and resumes from the last committed checkpoint after interruption. The first startup can therefore
take longer. A separate per-record format marker distinguishes real references from old strings
that merely resemble them. Internal metadata rewrites maintain this marker transactionally.

The image data, format markers and migration checkpoint are tables in the existing SQLite database.
Complete database backups retain them together; restored legacy backups migrate automatically.
Release-integrity verification compares the reconstructed original bytes and still detects changes
to customer content. Upgrade rollback restores the matching application and database backup together;
older binaries cannot read a migrated database without restoring that matching backup.

Image strings remain immutable and retained even after individual records are removed. Garbage
collection of unused images is deferred to protect retained history. Freed SQLite pages are reusable;
the database file does not necessarily shrink immediately. The in-process image cache is bounded to
32 entries and 8 MiB of string storage. Missing or damaged image references stop full snapshot reads
rather than substituting current branding or empty images.

The migration leaves build keys unchanged and causes no package rebuild wave.

## Backup and restoration

Use an encrypted, access-controlled destination. Finish work, stop the console and copy the complete installation needed for recovery, including:

- Application source, lockfile, release manifest and bundled dependencies.
- The full `data` directory, including `factory.sqlite`, any WAL/SHM sidecars, `private/master.key`, HTTPS material/configuration, customer uploads, artifact folders, evidence and maintenance receipts/backups.
- The `runtime` directory with its exact PSADT template, modules, tools, Evergreen definitions and generated runtime lock.
- Original customer authentication and code-signing certificate enrollment material, with passwords/private keys protected through your certificate process. Retain original PFX material before importing non-exportable keys.

For full recovery, keep a coordinated copy of the database, encryption key, private content and artifacts. Online SQLite snapshots contain the database and its committed records. Keep the key and remaining recovery materials in your protected backup destination. New build records store managed artifact paths relative to the data directory. Older records retain their existing absolute paths until saved again. See [database maintenance](STORAGE-RETENTION.md#database-maintenance) for snapshot scheduling and retention. Treat backup files and logs as customer data.

Do not copy `factory.sqlite` while the console is running: committed data can still be in its WAL file, so a plain copy can be incomplete or damaged. Use a SQLite snapshot made by FLYTIMP, or stop the startup task first and copy the database with its WAL/SHM sidecars.

### Restore steps

1. Install the same FLYTIMP release in the original installation path. Then stop and disable its startup task, so that a restart of the server does not start it early.
2. Delete `factory.sqlite`, `factory.sqlite-wal` and `factory.sqlite-shm` from the `data` directory of the new installation. SQLite would otherwise apply leftover files of the new database to the restored one.
3. Copy the saved `data` and `runtime` directories into the installation. If the saved database has its own WAL/SHM sidecars, they belong to it and are copied with it. To use a SQLite snapshot instead, copy the rest of `data` without the three database files and save the snapshot as `data/factory.sqlite`, without sidecars.
4. Check that `data/private/master.key` belongs to this database. Saved secrets cannot be read with another key.
5. Import the customer authentication certificates again. Their private keys are in the Windows certificate store `LocalMachine\My` and are not part of the `data` directory. Do the same for the code-signing certificate. On the same server they are usually still there.
6. Start FLYTIMP by hand without its background work. In an elevated PowerShell window in the installation path (the startup task of early installations is called `PackageFactoryConsole`):

   ```powershell
   $env:FACTORY_DISABLE_WORKER = '1'
   & (Get-ScheduledTask -TaskName 'FLYTIMP').Actions[0].Execute server\index.js
   ```

   The console opens at its usual address. Nothing that was queued or scheduled in the backup runs.
7. Sign in and test each customer connection. For a certificate that is missing, use **Customers → Edit connection → Import a customer certificate**.
8. Compare the restored records with Intune: the backup can be older than uploads, assignments and deletions that Intune already accepted. Settle uncertain uploads as described under [Upload uncertainty](#upload-uncertainty). Then look at the queued jobs. Cancel updates of published packages in the job details, and the remaining work of a deployment or campaign in that deployment or campaign. Source checks and builds can be cancelled where their details offer **Cancel job**. Single uploads and assignments cannot be cancelled in this release. All other queued work continues after step 9 and may be tried again. If a job that you cannot cancel must not run, do not go on: leave the startup task disabled and restore a newer backup that does not contain it.
9. Press Ctrl+C, close the window, enable the startup task and start it. From now on queued and scheduled work continues.

Keep the original installation path on a replacement VM because build records contain absolute artifact paths. A path change requires an explicit reviewed migration. Recreate the installed task/firewall/TLS environment through the supported installation/recovery workflow. Import customer keys for the installed identity, restore signing trust/private-key access, and validate enabled policies before building again. Renew HTTPS for the configured hostname when needed.

Start only the restored instance. A backup can predate accepted uploads, assignments and deletions: reconcile remote publications and active lifecycle journals before the startup task runs again (steps 6 to 9). Verify customer connections and permissions, local artifact integrity, HTTPS, operator access and a designated test build. Backups do not roll back actions that Intune or a notification provider already accepted.

## Upload uncertainty

Intune can accept an upload even when the console loses the response. A failed/interrupted attempted upload blocks a new publication of the same identity until reviewed. Dismissing the job does not remove that protection.

1. Open the job and find its persisted publication key or upload receipt.
2. Inspect the matching Intune app. New apps use the exact note `FLYTIMP publication=<publicationKey>`; reconciliation also accepts the legacy `PackageFactoryConsole publication=<publicationKey>` marker.
3. If the app has the expected context and committed published content, choose **Reconcile** and supply its app ID. The server verifies remote identity and content before recording success.
4. Resolve a partial/non-published app through the offered/manual Intune review before attempting another upload. Keep the local receipt and evidence.

The worker retains a successful upload receipt beside the package. The platform does not resume arbitrary broken content uploads or delete uncertain remote objects as an automatic retry strategy. An explicit reconciliation establishes which app belongs to the attempt.

## Source, detection and package recovery

| Symptom | Review | Next step |
| --- | --- | --- |
| **Source needs review** | Context, architecture, source filters and available variants | Review the issue; for an eligible WinGet profile, review the offered installer-family switch |
| Checksum/signature failure | Recorded URL, expected/actual hash, verified publisher and redirect hosts | Correct the source or reviewed trust configuration, then retry with checks intact |
| Missing EXE configuration | Install/removal arguments and detection/update probe | Edit the recipe; source/build preflight will reject incomplete configuration |
| Intune `0x87D1041C` | Endpoint PSADT/native logs and the published detector | Verify installer success and application registration; wrapper MSIs can require app-specific detection |
| MSI uninstall exit `60001` on old content | The package's generated uninstall command | Rebuild with the corrected generator; native MSI removal uses `-ProductCode` |
| User context disabled/contradictory | Destination policy, source scope, MSI properties/transforms and locked profile history | Follow [Installation context](INSTALLATION-CONTEXT.md); clone if the context is locked |
| Built package differs from current settings | Immutable snapshot, build key, generated scripts and effective settings | Create a fresh build and review publication or an in-place content update |

Generator corrections affect future builds. Use a new publication or **Update package in Intune** on the reviewed existing app to deliver changed content. Updating the server, reassigning an old app or recollecting a report does not replace its package bytes. Confirm endpoint reevaluation and collect a new report afterward.

The generator checks MSI identity/version and reviewed registration exceptions. Some vendor wrapper MSIs run an EXE and do not leave native MSI registration. [Registered product detection](REGISTERED-PRODUCT-DETECTION.md), [sources](APPLICATION-SOURCES.md), [preflight](RECIPE-PREFLIGHT.md) and [installer logs](INSTALLER-LOGGING.md) describe the checks. Dated application-specific incidents remain in [historical operations](OPERATIONS-HISTORY.md).

## Deployment controls and prerequisites

A selected group snapshot supports selection; live validation authorizes writes. A complete directory refresh follows Graph continuation pages and retains the previous complete result after failure. Refresh stale groups before reviewing a plan.

Direct assignments preserve existing targets/settings and reconcile missing targets on retry. Finish/cancel an active conflicting rollout before direct assignment or deployment edits. Removing an assignment stops targeting; it does not uninstall software already installed. Review intent, filters, availability, deadlines, notifications and exclusions in [Assignment controls](ASSIGNMENT-CONTROLS.md).

Ring exclusions are established before inclusion. Review existing Intune assignments before starting a rollout, since external targeting can already expose the app beyond the intended ring. Delay and approval have separate requirements; enabled health policies also require unchanged frozen membership and fresh outcomes before promotion. Cancelled work can leave accepted assignments in Intune. See [Health gates](HEALTH-GATES.md) and [Version transitions](VERSION-TRANSITIONS.md).

Saved profile prerequisites apply to new publications when enabled. Editing **Dependencies** on a published app changes that app's relationships. In-place content updates retain current dependencies. Directory changes require new review. See [Application dependencies](APPLICATION-DEPENDENCIES.md).

**Keep up to date** reviews the live assignment sources and can hand over ESP references, categories and scope tags, retire prior assignments and create supersedence. Check Install/Update coverage and timing in the application Overview; one reviewed source can cover only one purpose. Configuration completion and device installation have separate meanings.

## Update health and stale published content

Review **Rollouts → Update health** for classified failed-device reports, fix progress and evidence age. [Update self-repair](UPDATE-SELF-REPAIR.md) distinguishes package verification failures, same-version fixes and optional agent re-evaluation. A completed fix or scheduled restart does not establish device recovery; inspect subsequent reports. Administrators review Fix workflow and health-script settings separately. Script activation requires verified tenant consent and licensing, and the SYSTEM reader does not cover Current user markers.

Use **Update health → Published content** to review stale same-version packages. [Content refresh](CONTENT-REFRESH.md) defaults to **Approve first**, retains Intune identity and targeting, and affects all current assignments together. By default, the scheduled update check of an application rebuilds its outdated package when it finds nothing new; an administrator can change this under **Settings → Rebuild outdated packages**. Replacing published content with a rebuilt package stays a reviewed step, unless an automatic policy already covers it. Failed refreshes retain per-publication progress; completed replacements are not reversed by cancellation.

## Storage, cleanup and removal

Build artifacts live under `data/artifacts/<build-id>`. They include source media, generated PSADT payload, scripts, icon, manifest and `.intunewin`. Customer uploads live in protected private source storage. Client log paths are embedded in each package; native installer logs stay on the endpoint until collected through a scoped support process.

Builds need at least 10 GiB free at start. Ordinary installer downloads cap at 2 GiB, icons at 1 MiB and ZIP expansion at 4 GiB; [custom uploads](CUSTOM-SOURCES.md) have separate file/version/customer quotas. Plan for retained payloads and backup copies, not just the final `.intunewin`.

The local server policy starts disabled. Its defaults keep two versions, age older builds after 30 days, keep failed/orphan output for seven days, target 20 GiB free and budget 100 GiB for artifacts. These are policy inputs rather than capacity promises. Review the actual preview and protection reasons before enabling cleanup. Customer/app Intune retirement and server-backup maintenance have separate policies and authorizations.

| Action | Effect |
| --- | --- |
| Remove profile from platform | Removes active configuration and stops its automation; preserves package/job/publication/audit history |
| Dismiss failed job | Hides the job from ordinary history/attention; preserves its status, identity and uncertainty protections |
| Delete local files | Removes eligible artifact bytes; retains historical records and does not remove Intune content |
| Retire previous assignments | Stops old app targeting after a verified handover; does not delete the app |
| Delete from Intune | Removes the reviewed app object after live reference checks; does not uninstall existing endpoint software |
| Cancel rollout/transition/campaign | Stops future authorized steps; remote writes already accepted can remain |

Open **Applications → Retention & cleanup → Cleanup history** to inspect customer-scoped removal outcomes and selecting rules. [Cleanup history](CLEANUP-HISTORY.md) retains bounded evidence; old records and external writes can leave gaps. When assignment retirement is enabled on an active publishing policy, the [catch-up sweep](MANAGEMENT-AND-UPDATES.md#catch-up-removal-of-older-assignments) can remove covered older assignments without deleting app objects.

Use [Storage and retention](STORAGE-RETENTION.md), [Storage/deletion contract](STORAGE-AND-DELETION.md) and [Retention/recovery](RETENTION-RECOVERY.md). Active work, validation references, pinned versions, shared artifacts and recovery plans can protect data. Unknown live reference state blocks deletion. Restore plans recover supported configuration when its resources remain; they do not promise endpoint rollback or downgrade.

## Authentication and automation

Use named accounts and customer scope. Configure OIDC/SAML or LDAPS through [Authentication](AUTHENTICATION.md), with MFA at the provider. Test sign-in and review local recovery before requiring provider-only access. To recover locally on the host, use the documented bundled-Node `tools/recover-auth.mjs --confirm-local-recovery` procedure; it restores local sign-in and revokes sessions.

Administrators create expiring customer/action-scoped API credentials under **Automation → API access & reviews**. Store the one-time bearer value in a CI secret store, preserve TLS verification and grant only the actions the pipeline uses. Profile imports change local configuration; Intune reconciliation requires a separate reviewed desired plan. See [Automation API](AUTOMATION-API.md) and [Desired configuration](DESIRED-CONFIGURATION.md).

## Reporting and notifications

Collect device reports and installed-software snapshots before relying on dashboard/report totals. Review collection and observation time, partial exports, exact required versions and unknown populations. Report success is independent of server job completion. [Customer reports](CUSTOMER-REPORTS.md) use observed device/app pairs and observation age; their portal access stays authenticated and customer scoped.

Configure destinations under **Automation → Notifications** and preview branded email before an explicit destination test. Email goes through your own [mail server](NOTIFICATIONS.md#your-own-mail-server), or through Microsoft 365 with the customer's `Mail.Send` grant and an allowed sender mailbox. Quiet hours, digests and schedules need saved choices. Provider acceptance can produce duplicate delivery after a lost response. Revocation stops future authorized sends; it cannot recall an accepted message.

## HTTPS and customer certificate maintenance

Open **Settings → HTTPS → Renew certificate**, upload a PFX/P12 of at most 1 MiB, enter its password and confirm the exact console hostname. The PFX must contain the private key and the issuing certificates. FLYTIMP checks it, uses it for new connections without a restart and confirms it with a new TLS connection. Running work continues. If the check fails, the previous certificate stays in use. If the console does not start, use **powershell\Manage-HTTPS.cmd** on the server. A certificate manager can do the same through the [automation API](AUTOMATION-API.md#console-certificate). Keep workstation trust and SSO callback origin aligned; renewing a certificate does not change the console address.

An administrator can import customer authentication PFX/P12 under **Customers → Edit connection → Import a customer certificate**. The bridge checks private-key access and validity, imports a non-exportable key into `LocalMachine\My` and fills the thumbprint. Save and test the connection afterward. Passwords are not logged/persisted; retain the original PFX for disaster recovery.

The shipped task uses SYSTEM. A restricted service identity and offline release-manifest signatures are unsupported. Use [capability status](PARITY-STATUS.md) to review current implementation boundaries and evidence.
