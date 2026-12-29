# FLYTIMP 0.47.0

[Documentation home](README.md) · [Intune configuration](INTUNE-CONFIGURATION.md) · [Management and updates](MANAGEMENT-AND-UPDATES.md#jobs-and-recipes) · [Application sources](APPLICATION-SOURCES.md) · [Operations](OPERATIONS.md#console-responsiveness) · [Platform updates](PLATFORM-UPDATES.md)

This minor release adds automatic recovery of stalled Intune hand-over operations and a one-time re-queue of the jobs they blocked, a smaller and quieter console read path, security hardening of sign-in and request handling, discovery that tolerates harmless Evergreen errors, Evergreen application renames driven by catalogue data, and a cause and next step for failed jobs in Jobs.

**Installing this release marks every existing package build stale and causes a one-time rebuild wave on the next refresh.** One packaging script that is part of every build key changed (see [Packaging and rebuild wave](#packaging-and-rebuild-wave)). The first database opening after the update also migrates stored images (see [Stored data](#stored-data)).

## Why this release

- An Intune hand-over (the configuration steps that follow an application version change) could stop part-way after a timeout or network failure. The unfinished operation then blocked later removal and upload jobs, and the platform could not be updated while it was open, until an operator cancelled it.
- Customer records carry copies of the branding images, and an open console reloaded its full state on a fixed timer whether or not anything had changed.
- Discovery failed on Evergreen errors that do not stop the release list from being read, and an empty result had no type, so it was never retried.
- A failed job showed little about its cause or its next step.
- A review of sign-in limits, request handling and API responses found hardening work.

## Intune hand-over recovery and job re-queue

Unplanned hand-over operations record their owning job when known and classify a failure as transient, guard, permanent or unknown. A timeout, network failure, Graph server error or exhausted 429/503 response is transient, including when the Graph read fails inside the pre-write guard. A transient configuration failure closes the attempt and keeps its completed steps and original error. Pause, policy change, cancellation, directory change or changed assignments are guard failures and keep the attempt open. Other client errors are permanent. Only a real Graph authorization denial permits the existing optional-configuration skip; a non-JSON Graph response never does.

At service start, after interrupted jobs are recovered, and on every worker tick, an unowned hand-over operation that has been idle for at least five minutes closes automatically if its failure class is transient or absent. An absent class covers records from earlier releases and attempts left running by a crash. Guard, permanent and explicitly unknown failures stay open until an operator cancels them or a new attempt for the same application pair replaces them. Recovery needs the current customer directory, no relevant configuration or application lock and no queued or running hand-over or retire job for that pair. Publication-owned and version-transition-owned operations keep their normal recovery controls. Closing keeps applied changes, the error and the step history, records a reason and an audit entry, and releases the lifecycle and platform-update protection. No Intune change is undone; the next attempt previews live Intune state again.

Blocked jobs are re-queued once. Within 14 days of a job finishing, eligible failed automatic retire jobs and automatic uploads that the operation blocked receive one re-queue when it closes, **however it was closed**: by this recovery, by a new attempt, by an operator, by the worker, or by an earlier release that recorded no closure reason. The failed owning retire or hand-over job is re-queued only after a transient or orphan closure for a transient failure. Cleanup sweeps, non-automatic jobs, guided and managed workflow jobs and jobs older than 14 days are excluded. An upload is re-queued only if it recorded `uploadAttempted: false` and passes every check an operator Retry applies; attempted or uncertain uploads are never republished by this recovery. A retry chain shares one recovery opportunity, so a chain with a recovery marker or queued or running work is not re-queued again. This is not a general retry loop. [Intune configuration](INTUNE-CONFIGURATION.md) and [Management and updates](MANAGEMENT-AND-UPDATES.md#jobs-and-recipes) give the full rules; this release changes no assignment itself.

Limits: the recovery acts on the records of one installation and has no knowledge of the Intune tenant beyond them. Whether Intune has since changed independently is only discovered by the next preview.

## Cause and next step in Jobs

Job history shows the complete failure message, and expanding a Jobs sidebar row shows the same message in one click. Known failure codes (a pending configuration operation, Graph timeout, Graph network failure and an unconfirmed assignment copy) add a short cause and next step. A failed job that carries source-failure facts shows the failure catalogue's summary as its cause, and its next step follows the failure class. **Details** shows the saved code, structured fields and the hand-over phase, and a pending-configuration failure names its blocking operation and owning job and can open that job when it is in the loaded list. Graph timeout and network details contain the HTTP method and a route template, with no identifiers or query values. The guidance is hidden on resolved and dismissed jobs. It does not name a retry action, because the way to retry differs by workflow.

## Console read path and stored images

The console now reads compact metadata for workspace job and build lists, activity polling and removal reference checks, and reads full package settings only for detail views and packaging. **App sets & campaigns → Edit set** loads revision numbers and profile names in one request.

Saved images are stored once per customer or shared scope, and record JSON holds an internal reference. Full-snapshot reads restore the original values, so detail views, builds, retries, exports and the API return the same content as before.

An open console no longer reloads on a timer. Every 10 to 15 seconds it reads a small revision (`GET /api/tenants/:tenantId/console-revision`: a per-start identifier plus an installation-wide counter that moves when a stored record is written or removed, and not on session refreshes or platform-level audit entries). The counter is shared by all customers of the installation, so a write for one customer also refreshes idle consoles of the others. It downloads the workspace or job list only when that revision moved. A full refresh also runs at least every 120 seconds, after any failed or timed-out (4 seconds) revision read, and once when a hidden tab becomes visible; hidden tabs do not poll. The endpoint is authenticated and customer-scoped like the state read.

Status that changes without a stored write (a group or software-discovery sync starting, free disk space, platform-update progress written by the update task) can appear up to 120 seconds late on an otherwise idle console.

Readiness still assesses full build provenance and some worker paths still scan full job history; the compact views reduce repeated work but do not remove it.

## Security hardening

- **Sign-in limits.** Password sign-in is limited to 10 failures per 15 minutes per account and source network, 100 per account and 100 per source address; a trusted device has its own limit of 10 in place of the account-and-network limit. A successful sign-in clears the account-and-network and device counters and gives one count back to the account and the source address. Changing the current password is limited to 5 failed checks per 15 minutes. LDAP directory checks are limited to 10 per 15 minutes per provider, counting successful checks as well. `recover-auth` also clears the running server's in-memory limits, so recovery still needs no restart.
- **LDAP filter.** A user name can no longer inject `$` replacement patterns into the configured user filter.
- **Request handling.** Compressed request bodies are refused. The server sets header, request and keep-alive timeouts and limits on headers and connections, and sends HSTS (`Strict-Transport-Security` with a one-year lifetime) on secure requests. See [Upgrading](#upgrading) for what that means for the console certificate. The request-token comparison is constant-time.
- **API responses.** Build and job responses no longer carry server file-system paths, and system errors return generic messages. The console reads a `hasIcon` flag instead of an icon path.
- **Script text.** The text `##`, the prefix of script-template markers, is reserved in these recipe fields: name, publisher, install arguments, uninstall file and arguments, uninstall registry key, the desktop-shortcut MSI and EXE arguments, manual version, the archive installer path, MSIX dependency paths and updater install arguments. Custom install, uninstall and repair scripts are not covered by this rule. Saving or importing a recipe that contains it is rejected.
- **Stored secrets.** Decryption now requires a 16-byte authentication tag.

A recipe or build stored by an earlier release may already contain the reserved text. Such records still load: the readiness list, status and build keys of every recipe keep working. The affected recipe is shown as needing an edit, with the field named. Until it is edited and saved, its build produces nothing and fails once per source version with the code `RECIPE_TEMPLATE_TEXT`, and the content-refresh assessment for it is recorded as unknown with the same code. An existing build whose stored recipe contains the text is not current, cannot be published and is not queued for automatic upload; published content already in Intune is not touched. Server-side changes to such a recipe (applying a desired-configuration profile field, switching to an installer-family alternative, resuming a managed or campaign target) are refused until it is edited. After the edit the recipe builds normally. No check is needed before upgrading; affected recipes are shown for editing afterwards.

One limit predates this release and remains: install arguments taken from upstream release data are not checked for the reserved text before generation.

The limits listed above are code behaviour. No build-key input is involved in this change.

## Discovery and Evergreen renames

Evergreen reports some problems, such as an unparsable release date, as non-terminating errors while still returning releases. Discovery and the variants read now tolerate only errors raised by a value-conversion helper (a command named `ConvertTo-*`), identified by the command that raised them and never by message text. Any other reported error, such as a failed request, fails the read with the first such error and its original exception, even if releases were returned, so a partial result is never selected. A read that leaves no usable installer fails with the typed code `NO_COMPATIBLE_VARIANT` and the number of candidates Evergreen returned. Zero candidates is classified as upstream content and is retried after a catalogue refresh; candidates that were all filtered out are classified as a decision for the operator. The count is stored with the failure so a later re-read classifies it the same way. See [Application sources](APPLICATION-SOURCES.md#refresh-and-source-recovery).

When upstream renames an Evergreen application, `catalog/evergreen-renames.json` records the former id and its successor. The stored id stays the identity in profiles, library entries, catalogue keys, build keys and update markers; only browsing and discovery requests use the successor name. Affected profiles discover again at their next source check. The file is not a build-key input, so adding an entry causes no rebuild or content refresh. This release carries one entry. A conformance test fails when the catalogue references an Evergreen id that neither the bundled definitions nor a rename cover.

## Packaging and rebuild wave

All 28 build-key inputs listed in `buildKeySourceFiles` (`server/reuse.js`) were compared between v0.46.5 and this release. Exactly one differs: **`powershell/Factory.Core.ps1`**, changed for the discovery work above (the `NO_COMPATIBLE_VARIANT` error carrying a candidate count, and the Evergreen error-stream handling in `Get-FactoryRelease`). The other 27, including `catalog/desktop-shortcuts.json`, `catalog/updater-policies.json`, `catalog/registered-products.json`, `catalog/installer-failure-signatures.json` and `powershell/runtime-lock.json`, are byte-identical.

Every package build key includes the raw bytes of that file. **Installing this release therefore marks every existing package build stale, and the next content refresh rebuilds them (a one-time rebuild wave).** Plan the refresh window accordingly. `powershell/Catalogue.ps1` and `powershell/Invoke-Factory.ps1` also changed (discovery and failure reporting); neither is a build-key input. `catalog/evergreen-renames.json` is new and is not a build-key input. This release does not otherwise change generated package content.

## Stored data

- **Stored images (migration).** The first database opening after the update, which happens inside the update's install step while the console is stopped, migrates legacy inline images into immutable, customer-scoped image tables in the existing SQLite database, in checkpointed batches of at most 20 records. It checks the exact reconstructed JSON bytes before committing each batch, preserves record identities and timestamps, and resumes from the last committed checkpoint after an interruption. The step has no time limit and its duration on a large database is not recorded in the repository. Image strings are retained after individual records are removed, so the database file does not shrink on its own. A format marker per record distinguishes real references from old strings that resemble them.
- **Derived metadata.** A derived `record_overviews` table and its triggers are created and backfilled when the database is opened and kept in step with every write in the same transaction.
- **Additive fields.** Hand-over operations may carry a failure class, an owning job and closure fields; re-queued jobs carry a recovery marker; stored source failures may carry the candidate count; jobs may carry a failure code and details. Older records without them remain valid.
- **Backups.** Complete database backups retain the new tables. A legacy backup restored into this release migrates automatically.

**Reversibility.** The migration is one-way in place. The repository code has no step that returns migrated records to inline images, and [Operations](OPERATIONS.md#image-snapshot-storage) states that an older binary cannot read a migrated database without restoring the matching application and database backup. What the update does if something fails depends on the stage, as read from the updater scripts (`tools/Deploy-Release.ps1`, `powershell/Platform-UpdateSupport.ps1`); none of these paths was exercised for this release:

- **The migration itself fails** (for example a record whose reconstructed bytes differ): the update fails and restores the previous files and the pre-update database automatically. Migration progress is discarded with the restored database.
- **The new version does not answer its private validation check** after migrating: the same automatic restore happens.
- **The final service restart fails** after a successful migration and validation: there is no automatic restore. The new files and the migrated database stay in place, and the console recovery path is needed to restore the previous version.

No updater script changed since 0.46.5, so this upgrade runs the same updater behaviour as before. An older version reading a migrated database was not tested; from the code it would read image references as image values.

## Upgrading

- **Close an open Intune configuration operation first.** A platform update cannot be installed while an Intune configuration operation is open (the `Finish pending Intune configuration` blocker in `updateBlockers`; this is also true in the previous release). An installation with an open hand-over operation must close it in the installed console before updating: **Cancel remaining steps** on the Intune configuration page, or retry the owning removal job. Cancelling keeps already applied Intune changes.
- **Blocked jobs recover after the upgrade.** Once this release runs, blocked automatic removal and upload jobs are re-queued once however the operation was closed, within 14 days of the job finishing. Nothing else is needed from the operator.
- **The update migrates stored images** during its install step, while the console is stopped, so this update can keep the console unavailable for longer than usual. A failed migration rolls the update back automatically; see [Stored data](#stored-data) for the one case that needs console recovery.
- **Keep the console certificate valid.** After a browser has opened the console over HTTPS on this release, it refuses for one year to open that host name with an invalid certificate (expired, failed renewal or name mismatch) and offers no way to continue. Downgrading does not remove that from the browser.
- **Expect a rebuild wave** on the next refresh, as described above.
- **Keep a database backup** until the installation has been confirmed healthy, because the image migration cannot be undone in place.

## Downgrade note

A downgrade to 0.46.5 is not a simple file swap. The stored-image migration needs the matching application and database backup to be restored together, and a downgrade also marks packages built by this release stale again because the build-key input changes back. A live downgrade was not performed.

## Open items

- No fresh-server upgrade, downgrade, live-tenant, live-source or enrolled-device verification exists for this release.
- The behaviour of an older binary on a migrated database was not tested.
- Migration time on a large production database is not recorded.
