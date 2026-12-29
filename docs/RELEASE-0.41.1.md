# Release 0.41.1

> Historical release, validation or design record. Use the [current documentation](README.md) for operating instructions; dated claims describe the recorded environment and evidence.

This corrective release lets operators resolve assignment-inheritance blockers when
removing applications, adds customer cleanup history, hardens update self-repair,
and finds published content that trails the catalogue or generator for the same
application version. Reviewed content refresh updates existing publications in
place. The package generator changed, so every package needs one further rebuild,
as it did for 0.41.0; see [Upgrade notes](#upgrade-notes). Read the
[content refresh guide](CONTENT-REFRESH.md) and
[Update self-repair operator guide](UPDATE-SELF-REPAIR.md) before enabling automation.

## Removing applications

- **Resolve inheritance:** the removal dialog lists dependent profiles, their
  selected source publications and existing publications, with links. Choose
  **Stop automatic inheritance for these and remove** to clear all selected
  inheritance sources for those profiles and switch them to **Upload new versions
  only**. Existing Intune assignments remain untouched. Checks, builds, publishing
  and pause settings stay configured; future automatic uploads are unassigned.
  Disabled and paused subscriptions are included.
- **Reviewed removal:** stopping inheritance and removing the profile commit
  together, with an audit entry for each changed subscription. A changed preview
  requires review again. Active work, unresolved uploads and other protections
  still block removal. Packages, publications and historical evidence remain.
- **Confirmation and transfer:** profile removal uses a normal confirmation button;
  typing the profile name is no longer required. Package ownership transfer refuses
  while other profiles inherit from the application: review their update policies
  before moving it. See [Management and updates](MANAGEMENT-AND-UPDATES.md).

## Cleanup history

- **Customer journal:** open **Applications > Cleanup history** to see what package
  retention, Intune retention and manual removal deleted, skipped or failed, with
  reasons, saved rules, authorizing actor/job and known bytes freed. Previous-version
  assignment retirement and profile removal are included. Readers with customer
  access can filter by kind, outcome, application and UTC period, and page results.
- **Recurring observations:** identical skips and failures share first/last-seen
  times and an occurrence count. Different reasons or rules remain separate.
  Counts describe distinct retained items and recorded occurrences; shared-folder
  bytes count once. Unknown sizes and uncertain remote deletion outcomes stay
  explicit. Profile removal records zero bytes and retains packages and Intune apps.
- **Limits and privacy:** history retains at most 365 days since last occurrence and
  10,000 items per customer. Skips and failures together use at most 25% of that
  ceiling and are pruned before confirmed deletions under capacity pressure.
  Descriptive fields are bounded, sensitive error fragments are redacted, and
  credentials, command lines, installer URLs and absolute artifact paths are excluded.
- **Incomplete earlier history:** a bounded, idempotent first-start backfill reuses
  confirmed legacy evidence. Overwritten runs and missing detail cannot be recovered.
  A crash between an external deletion and its local record, or a journal write
  failure, can leave a gap. Cleanup selection, protections and schedules are unchanged.
  See [Cleanup history](CLEANUP-HISTORY.md) and [Storage and retention](STORAGE-RETENTION.md).

## Update self-repair review fixes

- **Consent and ownership:** Remediations consent is bound to the current connection
  identity. Changed connections invalidate earlier permission evidence, and writes
  recheck connection, consent, directory and settings. Package removal requires
  durable proof of creation for the recorded object; a matching name or legacy
  ownership flag alone cannot authorize deletion. Recorded package identities are
  resolved before discovery, preserving references when reads fail or identities drift.
- **Read-back and retry:** after creating or patching the script package, the service
  verifies its identity, execution settings and readable pinned content before
  assignment. A readable mismatch fails; unreadable content remains explicitly
  unverified. Target polling records attempts before remote reads, and failures enter
  persisted backoff. Off, removal, unassignment and proven exposure reductions bypass
  that delay while retaining their authorization and read-back guards.
- **Fix scope and recovery:** automatic fixes stay inside the application's current
  publishing scope, checked again through activation. Recurring failures have their
  own incident measurement, retaining earlier observed recovery and the independent
  seven-day cooldown. **Continue package update** and **Cancel unactivated update**
  can verify and finish already-active reviewed content after a stopped fix; inactive
  content alone is cancelled. Directory, context and artifact-integrity checks remain.
- **Live version and notifications:** content replacement refuses live version drift
  from the reviewed package. Every notification transport rechecks authorization
  immediately before writing, including retries. Update health checks its evaluation
  throttle before loading telemetry metadata or report bodies.
- **MSI arguments and transforms:** SYSTEM defaults come from parsed public property
  assignments. Private names and quoted text in unrelated values cannot suppress
  those defaults. Public and private property names stay distinct, and default MSI
  deployment uses the same ordered transform sequence that static inspection reviewed.
  Static findings still do not prove actual installation or property effects.
- **Verification completion:** an unavailable detection script or missing completion
  token skips post-install verification, preserving the installer result and logging
  `verification-skipped`. Completed negative detection keeps the existing 69050
  behavior. Verifier diagnostic capture is bounded to 4,096 bytes across attempts,
  and its private completion token is hidden from the log. Skipped verification is
  not detection success. See [Update self-repair](UPDATE-SELF-REPAIR.md),
  [Remediations](REMEDIATIONS.md) and [Update health](UPDATE-HEALTH.md).

## Published content refresh

- **Same-version comparison:** each Installation and Update-only publication is
  compared with current catalogue and generator output for that same application
  version. Reasons distinguish detection, update eligibility, commands, payload and
  cosmetic changes. A changed build key alone does not prove changed behavior;
  missing build or installer evidence remains unknown.
- **Operator review:** **Update health > Published content** lists affected
  publications; the application overview shows the comparison, and Home groups
  detection and requirement differences by customer. Rebuild when current content
  is unavailable, then review one application's publications or a bulk refresh
  across applications with current builds.
- **Refresh in place:** each publication receives its own live review and updates
  through the package-revision service. App IDs, assignments, dependencies and
  supersedence remain in place. Readiness, validation, live version, locks, rollout
  and transition guards still apply. Progress retains per-publication jobs and
  outcomes; partial work needs review and cancellation does not undo completed updates.
- **Customer policy:** `contentRefresh` offers `off` and `approve-first`, independent
  of Fix workflow and Remediations. **Approve first** is the default. Automatic
  content refresh is not part of 0.41.1; the API refuses `automatic`, and stored
  automatic values read as Approve first. Every change needs operator review.
  An in-place refresh affects all existing assignments at once; it cannot refresh
  just one pilot ring of the same app.
- **Catalogue-driven detection:** published detection now follows catalogue
  changes through reviewed content refresh. There are no application-specific fixes in
  this release; the catalogue drives behavior, without per-application workarounds.
  Detection issues with confirmed catalogue lag open the same refresh path. The reviewed
  installer rule of the current catalogue (which architectures the installed application
  has) is re-applied to a stored release whenever a package is rebuilt and whenever
  published content is compared, so a catalogue change reaches content without waiting
  for the next source check.
  Publication success alone does not establish device recovery.
- **Notifications:** review-needed, refreshed and stopped events use the existing
  destinations, event selection, digest and quiet-hour settings. Existing selections
  stay intact. See [Published content and catalogue changes](CONTENT-REFRESH.md).

## Upgrade notes

- **One-time rebuild:** generator changes to MSI argument/transform handling and
  post-install verification invalidate every package once more after this upgrade.
  Applications with update policies rebuild; manual-only packages need a manual
  rebuild. This repeats the rebuild wave from 0.41.0. A rebuild alone does not
  republish versions already in Intune or change a device.
- **Review published content afterward:** Home and Update health may list
  publications whose recorded content trails the current catalogue or generator.
  Review and apply the same-version refresh after rebuilding. A verifier-only
  payload change remains visible in Published content and requires approval; it
  does not add Home detection/requirement attention.
- **New setting:** `contentRefresh` defaults to `approve-first`, inherited from the
  platform unless a customer overrides it. An operator reviews and applies each
  refresh, individually or through a bulk review. Automatic content refresh is not
  part of 0.41.1; only Off and Approve first are available. Off keeps comparisons visible. Administrators manage the setting in Update health.
  Existing Remediations and Fix workflow settings retain their values; their code
  defaults remain Report and repair and Auto-apply, with their existing guards.
- **Removal dialog:** review the listed dependents before using the explicit
  stop-inheritance action. Profile-name typing is gone. Current Intune assignments
  and retained package/publication evidence are preserved.
- **Existing records:** no operator-run migration is needed. New fields are optional;
  legacy content evidence is populated lazily, cleanup history backfill is bounded
  and idempotent, and earlier records remain usable. Legacy Remediations consent may
  need a fresh connection check. Packages without durable creation proof need portal
  review for deletion; Off can still unassign a recorded non-global package.

## Verification and limits

- **Content and journal limits:** comparison describes content recorded by the
  console, not arbitrary edits made directly in Intune. Missing/pruned evidence
  cannot establish current content. Cleanup history cannot reconstruct every
  earlier deletion or guarantee a record across an external-operation crash.
- Content views read each referenced build, so views are slower for customers with
  thousands of publications.
- After a lost activation response, cancel the refresh and start a new review;
  Continue refresh does not yet reconcile a recovered publication job.
- Many simultaneous manual reviews are not globally throttled.
- A stale publication for an older vendor version than the current one is rebuilt
  from the release its own build retained, so the package has the publication’s version.
  The build fails visibly if the vendor no longer serves that installer or the
  application’s source settings changed since; then publish the current version.
- A detection fix that was proposed, approved or queued before the content assessment
  confirmed catalogue lag is retired (or its publish job refused) with the reason
  `published-detection-behind`; the reviewed content refresh owns that repair.
- **Device acceptance remains pending:** tests and publication read-back do not
  verify endpoint installation, detection recovery or useful retry after a content
  revision. Actual MSI property effects, per-user installation, Intune-hosted script
  execution, licensing/approval responses, retry timing and restart effectiveness
  still need acceptance. SYSTEM health scripts do not cover current-user markers.
  Observed recovery does not prove that a refresh or restart caused it.

Start with [Content refresh](CONTENT-REFRESH.md), [Update self-repair](UPDATE-SELF-REPAIR.md),
[Cleanup history](CLEANUP-HISTORY.md), [Remediations](REMEDIATIONS.md),
[Update health](UPDATE-HEALTH.md), [Management and updates](MANAGEMENT-AND-UPDATES.md)
and [Storage and retention](STORAGE-RETENTION.md).
