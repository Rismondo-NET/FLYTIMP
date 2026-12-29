# FLYTIMP · Version retention and recovery

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Retention & cleanup provides reviewed per-profile cleanup and durable recovery jobs. Existing profiles retain manual retention until an operator enables a policy. A policy alone does not authorize deletions: review a current preview and approve concrete targets, or explicitly enable automatic retention for that reviewed policy. The worker executes approved jobs and can resume them after a restart. Operator-approved cleanup and recovery plans can pause on failure. Review the reason before resuming or cancelling a paused plan. When a plan blocks a job, choose **View retention plan** in the job details or Jobs sidebar to find it in **Cleanup & recovery jobs** for the selected customer.

For customer-wide Intune retirement, use **Customer Intune retention default** here,
or **Settings → Storage & maintenance → Intune apps**. One reviewed default covers
existing and future applications without Intune overrides. Local package cleanup
remains separate. See [Storage & retention](STORAGE-RETENTION.md#intune-objects) for
inheritance, overrides and revocation behavior.

Open **Applications → Retention & cleanup → Cleanup history** to read the selected customer's
item-by-item deletion, protected skip and failure history, with policy/approval
context, paging, filters and known space freed. Viewers can read it. The journal
keeps up to 365 days and 10,000 items per customer; history before this release is
incomplete. [Cleanup history](CLEANUP-HISTORY.md) describes coverage, backfill and
the distinction between app deletion, assignment retirement and profile removal.

## Retention workflow

1. Open **Applications → Retention & cleanup → Policies & recovery → Policy & preview** for a deployment profile.
2. Choose the number of versions to keep (including the newest), minimum age, local files and/or unassigned Intune apps, and explicitly protected version strings.
3. Save and inspect every eligible or blocked target. Local, installation-app and update-only publication version counts are computed separately so an unpublished new build cannot retire the last published app.
4. Approve the displayed targets. Watch job details for progress or an error. Cancellation stops remaining work; it does not restore removed binaries or Intune records.

Cleanup approvals bind the exact artifact bytes and resolved paths, plus live Intune reference/content revisions. Changes require a fresh preview. Cleanup preserves build, publication and audit records. Shared physical folders remain until their final reference is removed. Local filesystem resolution, artifact-root checks and symlink/junction rejection reuse the existing Storage service. Missing content can be recorded as removed without deleting an unrelated path.

Explicitly protected versions, recovery procedure packages, active or unresolved version transitions (including failed transitions), pending validation, active recovery/cleanup plans, downloads, unresolved uploads and rollouts protect local content. Live assignments, outgoing/incoming dependency or supersedence relationships and Enrollment Status Page references protect published versions and their linked local content. Failed reads and incomplete scans block cleanup. Reference scans are bounded at 2,000 apps and read all app relationships to find incoming references. A large tenant may need a more efficient indexed reference collector before retention can run.

Intune cleanup checks references again immediately before deletion. It shares deployment locks with transitions and checks customer-directory identity before remote writes. Graph does not supply a transaction across a tenant-wide reference scan and app deletion; another external administrator could still change relationships between the final read and delete. Coordinate external administration during approved cleanup. Direct/manual Intune cleanup requires automatic publishing to be disabled. Automatic retention may preserve publishing only when its active approved job proves a newer committed publication of the same purpose exists and its rollout/transition has completed. Intune deletion removes the app object and its assignments; it does not uninstall software from endpoints.

## Recovery workflow

**Capture assignments:** choose a published app in the recovery wizard and capture its live assignments. The snapshot contains settings, filters, exclusions and intent, plus an app-content fingerprint and directory identity. Capture snapshots before beginning changes that might require recovery.

**Pause:** queued or running publication/assignment jobs for the profile must first finish or be explicitly resolved. Recovery does not silently cancel them. Approve a plan to pause future rollout rings, active version transitions and automatic publishing for the profile. Assignments already delivered to endpoints remain. Review these paused controls before returning to normal operation.

**Restore assignments:** choose a snapshot and review current assignments beside the complete restored configuration. Approval authorizes replacing this app's assignment configuration, including removing assignments absent from the snapshot. The worker rejects an app whose committed content, commands, detection/requirement rules or version changed since the snapshot. It rejects assignment drift after approval. If Graph accepts the restore but the response is lost, resuming compares live assignments with the intended result and records completion without repeating a confirmed write.

**Tested repair:** configure an application-specific manual endpoint procedure under **Tested procedure**. It must reference a current exact build and passing endpoint `repair` evidence, describe data effects and uninstall/reinstall behavior, and require exact installed-version verification. Scheduling pauses automation and creates an `awaiting-endpoint-evidence` job. An operator executes the documented procedure on the intended endpoint, attaches new passing endpoint repair evidence through **Readiness & evidence**, then supplies that evidence ID, endpoint identity and exact observed version to complete the job. This is a manual endpoint procedure workflow, not remote script execution. The console does not run arbitrary repair scripts on its own VM.

**Downgrade:** unsupported until there is dedicated downgrade execution and validation support. Existing default detection accepts equal or newer versions; that result cannot prove that an older version was installed. Ordinary repair or installation evidence cannot enable downgrade. Unsupported modes are shown in the wizard and fail closed on the backend.

Customer-directory changes invalidate operational snapshots, approvals and capabilities. Historical job listings show that a job belongs to a different directory without exposing its old app/assignment details. Policies remain attached to recipe/profile identity. Protected history can be reviewed through appropriate backups and audit records.

## Permissions and APIs

Normal app reads and writes use the existing Intune application permissions. Enrollment Status Page reference checks additionally require the **application** permission `DeviceManagementServiceConfig.Read.All` with administrator consent. The console does not add consent automatically. Missing permission prevents remote retention and deletion previews from declaring eligibility; it does not silently ignore ESP references. [Microsoft: list enrollment configurations](https://learn.microsoft.com/graph/api/intune-onboarding-deviceenrollmentconfiguration-list?view=graph-rest-beta).

App assignments use Graph v1.0. Explicit assignment restore uses the `assign` action with the approved complete `mobileAppAssignments` snapshot. [Microsoft: assign action](https://learn.microsoft.com/en-us/graph/api/intune-apps-mobileapp-assign?view=graph-rest-1.0).

Win32 relationship and ESP selected-app inspection depend on Graph beta. ESP `selectedMobileAppIds` is read from Windows enrollment completion configurations. [Microsoft: ESP resource](https://learn.microsoft.com/en-nz/graph/api/resources/intune-onboarding-windows10enrollmentcompletionpageconfiguration?view=graph-rest-beta), [Microsoft: Win32 app relationships](https://github.com/microsoftgraph/microsoft-graph-docs-contrib/blob/main/api-reference/beta/resources/intune-apps-win32lobapp.md).

The reference product retains current and earlier versions according to a deployment policy; this console currently adds operator approval and explicit reference blockers to every cleanup batch. [Patch My PC retention policy](https://docs.patchmypc.com/patch-my-pc-cloud/deployments/deploy-app/configurations-tab/additional-tools/retention-policy).

## Limits

Live endpoint repair and destructive cleanup still need customer-specific validation. Verify them in an isolated environment with approved test content before relying on them. Publication alone cannot confirm installation.


## Automatic retention

Queued uploads and assignment work wait while an automatic cleanup plan for their profile is approved or running. When cleanup encounters queued or running work for the profile, it cancels the remaining steps so delivery can proceed. Completed steps and the reason stay in the job record. Existing paused automatic plans close on the next scheduler pass.

Temporary conditions such as queued work, an application lock or unfinished rollout, transition or configuration work trigger a fresh check within an hour. An early retry keeps the replacement's full hold interval. Other failures show as **Blocked** in Overview with the reason and retry at the configured interval while cleanup remains enabled.

Open **Automatic retention** after saving an enabled policy. Review eligible and protected targets, set the interval (1–168 hours) and maximum deletions per run (1–100), then explicitly authorize future deletion under the policy. Existing customers have no automation record. The first review waits a full interval. A publication created since the previous review is retained until the following interval; failed new packaging or unfinished configuration/rings cannot retire the existing version.

Automation stores the customer directory, policy revision, authorization generation, actor, interval and next run. Editing the policy or disabling automation invalidates already queued automated work. Each run journals exact targets and replacement content evidence, then reuses the reviewed cleanup executor with live reference checks and resolved artifact paths. It never grants the public deletion API a publishing bypass. A disabled schedule cannot continue deleting through a previously queued job. Restart resumes approved work. Operator-approved plans pause on failure for review. A blocked profile cannot accumulate overlapping jobs. Unpublished local builds retain the latest available artifact version; installation and update-only publications each retain their configured number of versions.

The policy's **versions to keep includes the current version**, unlike the vendor's additional-version count. A count of 2 retains current plus previous. Minimum age may be zero, while interval and reference checks still apply. Automatic retention retains already assigned versions, incoming dependencies, ESP references, unfinished validation and recovery packages. It deletes no customer files during installation or migration.

Reference: [Patch My PC retention behavior](https://docs.patchmypc.com/patch-my-pc-cloud/deployments/deploy-app/configurations-tab/additional-tools/retention-policy). Endpoint repair/downgrade execution remains a separate capability and must have exact application-specific evidence.

## Policy dialog feedback

**Save & review automatic cleanup** confirms the policy save before loading its live review. While saving, repeat submissions are disabled. A saved policy remains saved if the Intune preview fails; the review shows an inline error and a retry button. Retrying the preview does not save again or enable cleanup.

**Preview saved policy** checks the current saved rule, not unsaved form edits. It immediately shows a loading view while the server reads package and Intune protections. Closing the view prevents a delayed result from reopening it. Previewing alone never approves deletion; automatic cleanup still requires the separate reviewed confirmation.

Graph checks during cleanup and recovery run while other customers can continue working. Cleanup rechecks the affected deployment’s publications, policy and active work after those reads and before recording or sending a deletion. Scheduler timestamps and work for unrelated profiles leave the review valid. Assignment recovery also rechecks its reviewed application and assignments at the write boundary.
