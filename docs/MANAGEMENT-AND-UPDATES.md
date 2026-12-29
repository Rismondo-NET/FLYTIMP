# FLYTIMP · Updates and management controls

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

## Applications list

Use **All**, **Update available**, **Up to date** or **Paused** to narrow the list. Counts include every application matching your search and any **Source** or **Updates** filters. Choose **Add filter** to apply one, or select its label to remove it. Choose **View** to change row height, sort the list or recall a saved view.

The list shows 50 applications at a time and adds more as you scroll. The header checkbox selects every matching application, including those below the visible rows. Apply bulk actions to at most 100 applications at a time.

Click a row or press Enter on the application name to open its overview beside the list. You can copy the name, check deployment and installation status, and review the update policy. Operators can act on issues and change the policy. Close the drawer with **Close** or Escape, or click beside it, to return to the same position, filters and selection.

Choose **Open application page** for the full overview, or go straight to **Versions**, **Assignments**, **Devices**, **Settings** or **History**. To open the full page in a new tab, Ctrl-click or Cmd-click the name.

Choose **Export → Applications as CSV** to download every matching application for the open customer in the current sort order, including rows you have not scrolled to. Viewers can also export. Selection has no effect. The menu counts matching rows and actual CSV columns. The default list produces 14 CSV columns. The file name uses your local date.

The CSV follows the enabled columns in order, including fields shown under the name on narrow screens. It excludes **Actions**. Each field below gets its own CSV column. **Architecture** and **Failed devices** appear only once, at their first position.

| List column | CSV fields |
| --- | --- |
| Application | Application, Publisher, Profile, Architecture |
| Version | Version, Version status, Delivery |
| Update policy | Update policy, Policy notes |
| Installations | Installed devices, Reporting devices, Failed devices, Unknown devices, Installation status |
| Failed devices | Failed devices, Failed devices report date |
| Needs attention | Open items, Most important item |
| Other enabled columns | One field with the list heading |

Dates in the file use ISO 8601. Missing values are empty. Device counts are numbers, so you can total them. When there is no report, the counts stay empty. **Installation status** shows **Local only**, **Not reported yet** or **No devices reported** when applicable and otherwise stays empty.

If optional column data fails to load, choose **Retry** and export again. If the list changes while loading, check the new results and export again. Changing customer or signing out cancels the download.

**Version** includes delivery evidence. An assigned version can be behind even when a newer upload exists. **Current** describes the assignment holder. **Installed** means every reporting device reported installation. Check **Installations** for the reported device count and failures.

Open **Columns** to add or remove fields. Drag a field or use its arrows to change the order, then choose **Apply**. Drag a divider in the header or focus it and use the arrow keys to change the width. Double-click the divider or press Enter to restore automatic width. **Application** stays visible. Operators also see **Actions**. Select **Reset to default** to restore the original columns. The browser remembers your choice for your signed-in account. **Save this view** also saves the columns with the search, filters and sorting for the current customer. Older saved views use the default columns.

**In Intune** shows the newest version confirmed to hold assignments for each deployment purpose and the latest uploaded version when they differ. If the newest upload is still being configured, the column shows its configuration status. **Assignments** shows stored targets when available. **Unknown** means the stored evidence cannot confirm assignments for an uploaded app. Applications without a connection or an upload show a dash. **Vendor version** and **Last checked** come from the last stored source result. **Last upload** comes from the most recent publication in the connected directory.

**Rollout** shows update-ring or version-transition progress. **Failed devices** shows the failed devices of the **Installations** column with the age of the report: every device once over the current deployments of the application, as in App reports. Reports older than 24 hours are marked **old report**. **Jobs** shows queued and running builds and uploads, or their latest unresolved failure. **Needs attention** shows the number of open Overview items and links to the highest-priority one. These columns use stored data. When space is limited, extra fields appear with their labels under the application name.

## Automatic updates

In **Applications**, select profiles and choose **Set the update policy → Keep up to date**. Review the current assignment sources for each application and select only the profiles you want to enable. This bulk mode covers all reviewed deployment lines, preserving each line’s purpose and assignment intents.

Open **Applications → application → Overview → Change policy** to choose ongoing behavior. The customer's discovery interval controls checks (24 hours by default), and the service must be running. **Check now** runs discovery immediately; enabled automation settings can also cause a build/publication after that check.

An open **Deploy to Intune** or **Add update-only companion** workflow protects its reviewed update policy. Finish the workflow or cancel its remaining work in **Deployment progress** before changing the policy, pausing or resuming updates, or editing the application’s own rings.

The guided **Deploy to Intune** flow starts with **Keep up to date** for a new profile. You can choose **This version only** to deploy the reviewed release and turn automatic updates off. If discovery finds a different release, review it again before building. Deployments that follow the latest release continue to follow the vendor, including Evergreen. Existing profiles default to keeping their saved policy. A new Keep up to date source applies to the selected line and retains the other line’s saved source by default. The final review shows the current targets and what happens to each line.

| Policy | Behavior |
| --- | --- |
| Don't update automatically | No scheduled source checks; manual actions remain available |
| Check for new versions only | Discover releases without building or uploading |
| Build new versions only | Discover and package without publishing to Intune |
| Upload new versions only | Discover, build and upload without assignments |
| Keep up to date | Review live assignment sources and hand over to each replacement |
| Keep up to date with update rings | Discover, build, upload and use reviewed staged delivery |

Choose **Upload new versions only** plus automatic **Version transitions** when other Intune apps depend on this app and their references should move to each new version. After saving the upload policy, choose **Configure version transitions** on the application Overview. The editor opens on that profile and deployment purpose. The transition prepares outgoing dependencies before the pilot and repoints dependents after the final stage. For ordinary **Keep up to date**, the reviewed assignment source supplies the next version’s targeting. On an installation app, inheritance also copies file, registry and PowerShell requirements before assigning it. The new app keeps its own detection and any additional requirements. Update-only apps use their own generated applicability rule. See [Version transitions](VERSION-TRANSITIONS.md).

When you set up stages from **Change policy**, saving the stages returns you to the same application with the rings policy selected for review. Choose **Save policy** to enable it. Editing Intune retention from this dialog also returns you to the policy choices you were reviewing.

Automatic rollouts require every ring to use the Required intent. The customer template allows other intents when no enabled automatic rings policy inherits it. Enabling an automatic rings policy validates its application-specific rings or the customer template. When invalid rings and another condition hold up the same upload, Home lists both in one item.

**Pause updates** keeps enabled source discovery running while holding automatic builds, uploads and assignments. Review the policy's current status and resume it when ready. Disabling automatic updates removes scheduled checks instead.

Discovery selects the configured source, architecture and installer variant. An existing verified update publication for the same customer, profile, source and version finishes as **Already up to date**. Otherwise, automatic builds use the source and package configuration fingerprint, reusing a matching intact artifact where possible. Downloads require approved hosts and verified integrity/signature according to the profile. Publication also respects validation and configuration gates, and rechecks for an existing publication before uploading.

Each source check also uploads the current release to every deployment line covered by the policy that does not have it yet, such as an installation app added to a Keep up to date policy that already covers the update-only app. It uses the existing build of that release when the build matches the current build fingerprint, its files are intact and its installer version is not contradicted, whichever job produced it: an automatic build, a build that finished while updates were paused, an operator rebuild or a content-refresh build. Builds from guided deployments and campaigns are left to those workflows. A line that already has an upload attempt or publication of the same package is not uploaded again, and a paused policy, a policy without automatic publishing or a line the policy does not cover gets nothing. Before an automatic upload starts, FLYTIMP compares it with the latest discovered release. It drops the upload when that release is another version, or when it offers another installer under the same version number: its SHA-256 differs from that of the packaged installer, the file record of a GitHub release changed, or the application profile now selects another source, architecture or installer. A later source check can then package and upload the current release under the policy. An app that already has its content is finished after a change of the installer under the same version.

Automatic publication can create **Installation** or **Update-only** apps. Upload-only and ring policies can follow every existing purpose or pin **Installation app** / **Update-only app**. With no existing deployment, following the profile starts with an Installation app. MSP patches always require Update-only. An Update-only requirement targets an existing older installation; it cannot install an absent application.

**Keep up to date** uses its reviewed assignment sources to determine coverage. A selected source covers one purpose, even if the profile also has the other purpose in Intune. To advance both, choose **Update all existing Install and Update deployments**, review each source and save. The application's Overview lists each purpose's latest uploaded version, coverage and assignment source; a source can be older than the newest upload because it carries the current assignments. [Assignment controls](ASSIGNMENT-CONTROLS.md#update-policy-coverage) explains the review.

For Keep up to date, review **Remove the previous version's assignments**, **Supersede the previous version in Intune** and **Keep the same timing for each new version**. Retirement waits for the replacement's accepted assignments and reference transfer. ESP profiles, categories and scope tags move through guarded configuration steps. Timing can shift relative availability/deadline intervals to the new assignment or preserve fixed dates. [Assignment timing](ASSIGNMENT-CONTROLS.md#timing-of-versions-from-keep-up-to-date) describes the behavior. Saved [profile dependencies](APPLICATION-DEPENDENCIES.md) apply to new publications when enabled.

Upload-only leaves the app unassigned. Rings apply configured stage intents, delays, approvals and enabled health gates. Installation results come from Intune device reporting, separately from successful server jobs. Old app objects and local bytes are removed only through separately configured retention or reviewed deletion.

For an Available deployment, Keep up to date recommends a Required update-only companion. The Available app stays in Company Portal, and the companion updates only devices that already have the app. Choose the companion's targets under **Also keep Company Portal installs up to date** in guided deployment, or open **Add update-only companion** from the application page or its Home item. Check the target, Required intent and exclusions in **Assignment summary**, then choose **Add companion** in the standalone dialog. An existing companion's target choice can't be changed in the console yet. Once the companion is in place, Home no longer reports that the Available app still installs an older version.

- **Same targets as Available** is recommended. The summary shows the targets and exclusions it will follow. This choice also follows Available assignment filters.
- **All devices** can update devices without a signed-in user, including copies installed another way. Intune evaluates per-user apps only when a user signs in.
- **All users** can update devices a targeted user uses after they sign in.
- **Specific groups** targets 1 to 50 Entra groups. Search the synced groups by name or ID. Select a group to add it, or use its remove button to take it out of the selection.

For **All devices**, **All users** or **Specific groups**, open **Exclude groups** to select up to 50 Entra groups. Match user exclusions to user targets and device exclusions to device targets. A group can appear only once across the included and excluded lists. These three choices use fixed targets without assignment filters. Each new companion version uses the saved choice, even if an administrator edited assignments on an older companion in Intune. The Available app remains the companion's source. When adding a companion to an existing Available app, the first publish stops with `REVIEW_STALE` if it finds Available targets that differ from the review. Later versions still require the Available app to have Available targets. If that source needs review or a retry, the current companion keeps its assignments.

When retiring a fixed-target companion's previous version, FLYTIMP checks that its live assignments and exclusions match the verified plan. If those assignments changed or cannot be verified, FLYTIMP records `updateCompanion.retirementSkipped` and keeps them until the catch-up sweep finds that the current version covers them and the remaining retirement checks pass. A failed read of those assignments (`previousAssignmentsUnavailable`), for whatever reason, also leaves retirement to the catch-up sweep.

FLYTIMP checks for changes to followed Available targets during source discovery. Home prompts for review when the source needs intervention and shows an informational item once when following a change adds All users or All devices. The audit records the initial choice and its exclusions as `updateCompanion.targetsChosen` and later followed changes as `updateCompanion.targetsFollowed`. Accept the review before FLYTIMP queues the companion.

Queued Intune delivery stays bound to the reviewed customer directory. A changed directory requires a new review. A paused policy holds work and switching it off cancels pending automatic delivery. A vendor release below the version being assigned on a covered line raises a source item and holds that line. An active rollout finishes before the next version starts.

After the final automatic ring is confirmed, FLYTIMP checks the successor content and assignments before each deletion of a previous ring assignment. Changes to the replacement or previous assignments leave the previous app in place for review. Supersedence hand-over removes links that FLYTIMP can attribute to itself and preserves administrator relationships.

Home warns when a new version is uploaded but not assigned while an older version of the same deployment still is (Upload new versions only), and when new versions of a Keep up to date line arrive without assignments because its assignment source has none. Both warnings come from the stored Intune app list, and Intune shows assignment changes there with a delay. While any successful assignment job for the application (an assignment copy, a direct or ring assignment) or retirement of previous assignments finished after that list was read, or less than 30 minutes before, the list cannot be trusted for that application and neither warning is raised. When status automation is turned on for the customer, it reads the Intune app list again once, 30 minutes after such a change, without waiting for its normal interval and within its usual retry limit. When it is off, the list is read again only when Deployments is opened or the assignment status is refreshed, and both warnings stay held back for that application until then. If the fresh list still shows the source unassigned, the warning appears then.

## Update health and published content

For a failed deployment, open **Rollouts → Update health → Issues**. [Update self-repair](UPDATE-SELF-REPAIR.md) explains package outcome markers, documented error classes, guarded same-version fixes and optional consented health scripts. These controls are independent of the application update policy.

Open **Update health → Published content** when the application version is unchanged but packaging inputs have changed. [Content refresh](CONTENT-REFRESH.md) compares the published content with the current catalogue and package, then lets an operator review an in-place replacement. Content refresh defaults to **Approve first**; it has no automatic mode.

## Remove an application profile

Use **Applications → More options → Remove from platform**, review the consequences and choose **Remove application**. No profile-name typing is required because existing Intune apps and package evidence stay in place. This removes the configured profile from the active list and disables its source checks, builds, publication and retention/transition automation. Source catalogue entries remain available for other customers and profiles.

Package files, package and job history, Intune publications and audit evidence remain. A removed configuration snapshot supplies historical application names. Removing a platform profile does not uninstall software or delete an Intune app. Active work, unresolved uploads, recovery plans and validation references must be resolved first. The server rechecks the preview before removal. References from this profile’s own subscriptions and policies do not block the operation: those policies are disabled together with the profile. They still protect separate package-file and Intune deletion operations.

If another profile inherits assignments from a publication of this application, the dialog lists the dependent profiles, all their selected sources and their existing publications with links. Normal removal stays disabled until you choose **Stop automatic inheritance for these and remove**. This explicitly clears all selected inheritance sources for each listed subscription and changes its assignment mode to **Upload new versions only**. Current Intune assignments remain exactly as they are: the action makes no Intune read or write and never chooses a replacement source. Scheduled checks, builds, publishing and pause settings stay as configured; any future automatic uploads are unassigned. Disabled and paused subscriptions are included so resuming them cannot revive the old reference.

Each dependent subscription gets an audit entry recording its name, old sources, new mode and the reason. These changes and profile removal commit in one store transaction. The resolution flag must accompany the exact reviewed revision; changed profiles, subscriptions, publications or customer directory require **Refresh preview**. Repeating the same successful request returns success without applying changes or writing audit entries again. Running or unresolved work still blocks removal, including work on a dependent profile whose policy would change.

## Delete an Intune app

Use **Applications → Intune apps → More → Delete from Intune**, or the publication action in **Packages & jobs**. The dialog checks the selected app's assignments, relationships and Enrollment Status Page references, then offers a single **Delete from Intune** confirmation. Saved assignment-inheritance sources are cleared after deletion; automatic publishing is stopped when enabled. Use **Delete local files** separately to remove a package from server storage.

The customer's app registration needs Microsoft Graph **Application** permissions with administrator consent:

- `DeviceManagementApps.ReadWrite.All` for app deletion.
- `DeviceManagementServiceConfig.Read.All` for the Enrollment Status Page reference check before deletion.

The second permission is needed by the platform’s reference check even though it is not required by the app DELETE endpoint itself. A failed reference check blocks deletion and identifies this permission explicitly. After granting consent, reload the preview. A Graph 403 clears the cached application token so the next request obtains fresh grants. The platform does not bypass unknown references or grant itself permissions.

References: [delete Win32 app](https://learn.microsoft.com/en-us/graph/api/intune-apps-win32lobapp-delete?view=graph-rest-1.0), [list enrollment configurations](https://learn.microsoft.com/en-us/graph/api/intune-shared-deviceenrollmentconfiguration-list?view=graph-rest-beta).

## Bulk actions for Intune apps

Open **Applications → Intune apps** and select apps with the row checkboxes. The header checkbox selects all apps matching the current filters, including other pages. Changing filters, customers or the connected directory clears the selection. **Saved view** stores search, filters and sorting for the current operator and customer; it does not store selected apps.

**Assign to groups** applies a shared Required, Available or Uninstall assignment to the reviewed apps. Choose included groups, optional exclusions and delivery settings, then review the exact app versions and existing assignment counts before queuing. Update-only apps support Required assignments. Apps with an unverified bound installation context or unfinished uploads require individual attention. Existing assignments retain their settings.

**More actions → Delete from Intune** reads each app's current deletion preview, including assignment counts, reference protections and effects on automatic publishing or assignment inheritance. Confirm the eligible app count to proceed. Each deletion uses its reviewed app ID and revision through the same server protections as individual deletion. Changed or blocked apps remain available for a fresh review; successful deletions are not retried. Package files, installed copies on devices and history remain.

Results are reported per app. Successful apps leave the selection; failed or skipped apps remain selected for review. Closing the review or changing customer stops further submissions, while a request already sent may finish. A queued assignment is server work, not proof of installation; follow **View job** and the device results separately. Viewers cannot select apps or apply bulk actions.

## Operators and reports

**Operators → Delete operator** removes a local account and revokes its sessions while retaining audit history. Confirmation uses the username and rejects concurrent edits. Deleting, disabling or demoting the last enabled full administrator is blocked. Administrators without an enabled sign-in method do not count as a replacement. The recovery administrator and self-deletion are also protected. For federated accounts, disable access and remove the corresponding identity-provider access rule; otherwise a deleted account could be recreated at sign-in.

**Deployment reporting → Delete saved report**, or **Device report → Delete saved report**, removes that app’s saved device/user observations, history, collection run records and recurring schedule for the current customer directory. It leaves Intune data and previously generated customer-report artifacts intact. Active collections and active/paused rollouts using the report block removal. Collecting again creates a fresh report but cannot recreate its past observations exactly; saved report deletion requires typed app-ID confirmation.

## Removal confirmation policy

The shared UI helper `public/removal-confirmation.js` classifies the impact: platform configuration and rebuildable files use a normal confirmation button; Intune objects, accounts and irreplaceable history or credentials keep named confirmation. Unknown impacts keep typing. Server protections, authorization and revision checks always apply. Profile removal no longer asks for a name. Saved reports, operators and Intune app deletion retain their existing typed checks. Package moves retain their separate named review because they change ownership and private source bindings.

The inventory below describes current controls. “Text only” means that resolving the blocker requires opening its owning view separately. These existing gaps are not bypasses.

| Flow | Possible blockers | Resolution offered in the dialog | Typed confirmation |
| --- | --- | --- | --- |
| Application/profile removal | Active guided deployments, jobs, rollouts, transitions, campaigns, bulk/API work, desired plans, Intune configuration; unresolved uploads/inheritance; dependency, cleanup/recovery and validation references | External inheritance: named links and explicit stop-and-remove; main active-work records: Open actions; other protection references: text only | No |
| Deployment/publication/Intune app deletion | Active rings/jobs; inheritance/dependency/configuration/transition/recovery/validation references; live dependency/supersedence/ESP references; unreadable or unknown live state | Reload preview and consent to stop publishing/remove assignments; other references: text only, resolve in the owning view or Intune | App ID |
| Individual Intune assignment removal | Active rollout/jobs, deployment/lifecycle locks, stale live assignments, missing assignment | Second click confirms removal; Back/reload for drift; active work is resolved outside editor | No |
| Intune retirement / per-profile cleanup | Replacement not confirmed, latest/retained versions, age, assignments, live references, unfinished work and unknown state | Preview reasons and reviewed targets; cleanup job details/resume/cancel; protection resolution generally outside the dialog | No typing; reviewed approval/authorization |
| Package ownership move | Removal blockers, other profiles’ inheritance, duplicate destination, private/licensed sources or repository credentials, shared recipe references, protected/corrupt files and busy storage/worker | Named preview reasons; change the dependent update policies before moving; no implicit inheritance resolution | Profile name |
| Build-file deletion / storage cleanup | Pins, downloads, shared references, active jobs/flows/rings, unresolved uploads, recovery/validation/policy protections; unsafe paths | Preview reasons; unpin in package list; other blockers outside dialog | No; rebuildable files |
| Saved device/user report deletion | Active collection or active/paused rollout/transition evidence; stale report or directory | Text only; wait or resolve work in its view | App ID; historical observations |
| Operator deletion | Recovery administrator, self, last reachable full administrator, federated account, stale account | Text/error only; add a working administrator or change access in Operators/Authentication | Username |
| Update-ring template deletion | Enabled automatic ring subscriptions using the template | Names and instructions; configure application stages or stop ring automation outside dialog | No |
| Rollout deletion / cancellation | Deletion requires completed/cancelled state; stale record | Cancel future stages in Update rings, outside deletion dialog; existing assignments/evidence retained | No |
| Update/transition policies | No delete control; policies are disabled or replaced | Policy editor; profile removal disables its own policies | No |
| Retention override removal / automation stop | Stale policy, directory or preview; invalid scope | Reviewed Follow server/customer default; stop automation directly | No; effect checkbox for changing defaults |
| Custom source / verified version / staging upload | Source itself is disabled; version deletion blocked by recipe/build/job/publication/campaign/enrollment/library references; completed uploads cannot be cancelled; unsafe paths | Version lists reference names without links; unfinished uploads have Cancel | No |
| Groups / application sets / shared library recipes | No delete control; groups are a synchronized directory cache | Group refresh; set editing and campaign cancellation are separate actions | Not applicable |
| Saved application views | Owner/customer mismatch, viewer or stale customer selection | No blocker-resolution dialog | No |
| Identity provider / repository connection | Provider must be disabled; repository connection still used by recipes | Authentication/recipe editing outside confirmation | No in existing controls |
| API credentials / report exceptions / support evidence | Authorization and scope; stale exception/directory checks | Revoke/remove controls; no dependency-resolution dialog | No |
| Customers | No delete control; changing the directory retains stored evidence and hides it from the new directory | Directory-change preview is a separate connection action | No deletion; directory change retains its directory-ID confirmation |
| Update-health script package | Mode must be Off; connected directory, operation/identity/content verification and live-write guards | Status/Off control and retry outside confirmation | Customer name |

## Jobs and recipes

An installer version mismatch appears immediately as one source issue on Home and Applications, with the same explanation in job details. EXE file/product versions, MSI ProductVersion, MSIX/APPX Identity version and the download file name supply evidence: two agreeing contradictions block publishing, content refresh and future assignments. Unavailable evidence fails open and suspect evidence only warns. A later passing build of the current release clears the issue automatically; existing published apps and assignments stay in place. See [source recovery](APPLICATION-SOURCES.md#refresh-and-source-recovery).

Home and Applications report an automatic-update stall when a discovered newer version stays behind on a covered deployment line for more than 48 hours. Repeated checks retain the earliest reliable discovery time. The warning names the version, its age and each covered line still behind. For Keep up to date, the line catches up when the newer version holds its assignments. For upload-only, the line catches up when the newer version is published.

A known cause, such as a queued job, paused policy, workflow hold or connection problem, changes the wording and recovery action. The stall remains visible until the line catches up. Current source failures retain their own attention items. The watchdog requires reliable version ordering, discovery history and policy coverage. Where the evidence is ambiguous, the existing **Update available** notice appears after source checks have been quiet for 24 hours and no job is queued or running.

The **Jobs** button in the workspace header opens a right-hand sidebar on every workspace page. Its badge counts jobs needing attention and pending platform approvals, or active work when neither needs review. The sidebar polls the selected customer every ten seconds, groups attention items before active work, shows short outcomes, elapsed time and the current action of a running job, and keeps recent completions under **Recent jobs**. Expand a row for **Details** and, where a package exists, **View package**. **Job history** opens the full history. The sidebar remembers whether it is open; the close button or Escape while focused in the sidebar closes it. Wide screens keep the application workspace beside Jobs; smaller screens use an overlay. Platform work is labelled separately. Pending platform approvals appear under **Awaiting approval**, separately from failed jobs. The Job history **Needs attention** filter includes both job failures and pending platform approvals. Home, Jobs, Job history, Applications, customer delivery views and platform updates use the same job attention decision: an unresolved, undismissed failure that is not owned by a source issue, waiting to retry or an assignment cleanup sweep. A queued source retry reads **Waiting to retry - next try** with its next attempt time. A verified later source check reads **Recovered automatically - a later source check succeeded.** Source issues appear once on Home when their visibility threshold is met; their owned jobs remain in history without a second attention item.

A **recipe** is the platform’s name for the application’s packaging configuration: source, variant, download trust, install/uninstall commands, detection, requirements and customization. A deployment **profile** is a named customer configuration of that recipe. Multiple profiles allow different installation settings and targeting for the same application.

Test profiles follow the same removal safeguards as other customer profiles. Removing a profile preserves its evidence.

### Waiting for Intune assignment confirmation

Intune can take tens of minutes to report assignments after accepting a write.
Assignment inheritance checks every five seconds for about one minute first.
If the saved plan is still not visible, Jobs shows **Waiting for Intune to confirm**:
Intune accepted the assignments but has not reported them yet. FLYTIMP checks
again automatically until the displayed time.

These jobs remain in progress, without a Needs attention entry or failure
notification. They release the app locks while waiting and block inheritance of
the next version until this one is resolved. Automatic checks only read Intune;
they never resend the assignments. Checks run after 1, 2, 5 and 10 minutes,
then every 10 minutes, up to a saved deadline 90 minutes after the write.
The deadline and next check survive a service restart.

Open **Jobs -> Details** for the assignment plan and **What Intune returned**:
the last check time, number of checks, expected and returned assignment counts,
and up to 20 returned intents, targets, group IDs and filter modes. An empty list
means Intune has not reported assignments yet. A differing list is retained as
evidence and is never overwritten by automatic verification.

When Intune reports the planned assignments, the job completes and advances the
subscription source. Any earlier failed attempts are recovered, and configured
previous-version retirement is queued once. At the deadline, an unconfirmed job
fails with its elapsed time and observed count (or **none found**). If no check
succeeded, it reports that no confirmation read succeeded. **Retry inheritance**
remains available with the existing conflict checks.

The worker also repairs recent confirmation failures automatically. Once every
five minutes it considers at most three eligible failed inheritance jobs, within
an eight-Graph-list-call budget. The job must have attempted the write, be within
the last 30 days, have no newer assignment job for that publication, and point
to a publication that has not already inherited. Both the former **Intune has not
confirmed the inherited assignments...** error and the confirmation timeout code
qualify. Dismissed failures are included because dismissal only hides the job.
Unconfirmed observations and successful confirmation retain the operator’s
dismissal. Deleted jobs are never recreated. This pass only reads Intune.
Matching assignments complete the same
success transaction and queue retirement once; differing assignments retain the
failed job and its evidence. Policy, directory, connection, application context
and availability checks still apply.

<a id="clear-failed-jobs"></a>

## Acknowledge failed jobs

Builds with a structured, retryable transport failure wait and retry after minutes, within a six-hour window. Jobs shows **Waiting to retry - next try** and the reason for waiting: a network interruption, a source request to wait, temporary source unavailability or a service restart; a successful continuation records recovery and can continue automatic publication. The Node-based WinGet and GitHub download paths preserve these facts. Legacy Evergreen/manual downloader failures with message text alone stay failed and wait for the next scheduled source check or operator retry. See [automatic retry limits](APPLICATION-SOURCES.md#refresh-and-source-recovery).

Failed builds leave **Needs attention** automatically when a build for the same customer and deployment profile, of the same or a newer version, succeeds or recovers with a strictly later finish time. Both versions and finish times must be recorded. A build retry interrupted by a service restart returns to its next retry slot while its budget and deadline allow; otherwise it becomes an interrupted job needing attention. An interrupted automatic build can also resume. Inspect other interrupted builds and explicitly retry or dismiss them. This applies to existing history without changing records. **All jobs**, **Recent jobs** and details retain the failed outcome and error and show **Resolved: a later build of version [version] succeeded [time].** using local time. Home counts only unresolved attempts; Jobs and MSP agree. **Acknowledge failed jobs** skips resolved jobs, including after confirmation opens; explicit dismissal/restore still works, and **Dismissed jobs** remains human-dismissed history. An unresolved upload or assignment write stays visible through acknowledgement until its outcome is verified.

When a job succeeds, every failed or interrupted job of the same kind in its whole retry chain, meaning the connected group of retries linked in either direction, becomes **Recovered**, not only its direct ancestors. Uploads that may have started are excluded. The same check runs in the background at most once every five minutes, so existing failed retries with a later success in their chain clear themselves without any operator step. A job with a recorded finish time is recovered by a success that finished later. An interrupted job without a finish time, as left by a service restart, is recovered only when the success is its retry descendant or was created after the interrupted job's last recorded change; otherwise it stays open.

Failed or interrupted jobs of an application that was removed from the platform no longer need attention. This requires the removal record of that customer and application; a missing profile alone does not count, so failed assignments to Intune apps that FLYTIMP does not manage keep needing attention and keep their retry action. Jobs, the Jobs sidebar, MSP and Home agree. The job keeps its status, error and history and shows **Resolved: the application was removed from the platform. This job is kept in the history only.** in its details. If a profile with the same ID is added again, its earlier failures count again. A source issue of a removed application is removed with the application, and the background check removes older leftovers that have a removal record. Failures of applications removed without a record stay visible; dismiss them.

Work started from the console or API and its follow-up jobs give that application priority over scheduled work. Eligible jobs for the same application still run in arrival order, so a rebuild waits for earlier eligible assignment work. The queue rotates across customers within each priority. Automatic work joins the operator priority after 30 eligible minutes and takes its place based on when it reached that priority. Background source rechecks can also earn priority after 30 eligible minutes so an active queue cannot keep them waiting indefinitely. Jobs already running finish their current attempt.

Job history shows the complete wrapped failure message. Expanding a Jobs sidebar row exposes the same full message in one click. Known failure codes add a short cause and next step. **Details** shows the saved code, structured fields and hand-over phase (scope tags, category, Enrollment Status Page or supersedence). Graph timeout/network details contain the HTTP method and a route template, without identifiers or query values. A pending-configuration failure identifies its blocking operation, status, update time, failure class and owning job when known; open that job directly when it is in the loaded list.

Unplanned hand-over configuration failures caused by timeout, network, server errors or exhausted 429/503 responses are transient, including Graph reads inside the pre-write guard. They close the attempt while retaining applied changes and diagnostics. At service start and on worker ticks, an orphan idle for at least five minutes can also close if its failure class is transient or absent, the customer directory still matches, and no relevant lock or queued/running hand-over or retire job for its app pair remains, including delayed retries. Guard, permanent and explicitly unknown failures stay open until operator cancellation or replacement by a new attempt for the same pair. Publication and version-transition operations retain their normal recovery controls. Only a real Graph authorization denial permits optional configuration to be skipped; non-JSON responses fail.

Publication configuration and transient automatic delivery failures retry on a bounded schedule. A temporary lifecycle, lock or policy guard gives the job a next-attempt time. Before the first Intune write, Publish retries bridge and service failures with the same bound and reports known permanent package validation failures immediately. Normal delivery retries use up to five retries with jittered backoff, starting at about one minute. Rings pause after that budget is exhausted or Intune rejects refreshed credentials. Before sending an automatic upload, the worker checks that its version is still current. If a newer release arrives during verification, the committed app is retained and inheritance follows version order.

Recovery of interrupted retire and hand-over work and historical before-write failures is limited to 14 days. Retry chains retain earlier attempts and diagnostic history. Uncertain uploads are checked automatically using the exact Intune marker for up to six attempts. **Find upload** can still check an open case. See [Intune configuration recovery](INTUNE-CONFIGURATION.md) for the visibility windows and the conditions for removing incomplete, unassigned apps.

For an orphaned hand-over journal, a retry chain shares one recovery opportunity across ancestors, descendants and siblings. Any recovery marker or queued/running member prevents another re-queue, with a durable skip when active work blocks recovery even if that work later fails for another reason. An automatic upload blocked by queued/running work records a durable skip only for its own retry chain or the same build and deployment purpose. An upload for another build or purpose outside the chain leaves the blocked job eligible for a later pass after the active upload finishes. Active retire work outside the chain also defers recovery without a durable skip.

Use **Acknowledge [count] failed jobs** in the Jobs sidebar or in **Applications → Packages & jobs → Job history** to dismiss the selected customer’s failed or interrupted jobs that need attention in batches of up to 1,000. For one job, open **Details → Dismiss failed job**. The confirmation lists the customer and the jobs selected when it opened. **Clear [count] finished jobs** in the Jobs sidebar immediately hides succeeded, recovered and cancelled jobs for the selected customer, along with failed or interrupted jobs that no longer need attention. A failure that needs attention when the server receives the request stays visible.

Cleared jobs disappear from normal job history, the Jobs sidebar and dashboard attention counts. Choose the **Dismissed jobs** chip in Job history to inspect them, or **Details → Restore to jobs** to show one again. Original status, error, payload, package and upload identity remain recorded. Dismissal does not resolve an uncertain Intune upload or release its recovery protection. It does not change automation settings, and new failures remain visible. Viewers cannot clear or restore jobs.

While a job runs, its **Details** show the same current action, amounts, elapsed time and usual duration as **Deployment progress**, and follow the job until it ends. A queued job names the application that the packaging worker is busy with; the name is shown only to accounts that can read that customer. After a server restart a running job no longer has a current action.

A deferred delivery job shows **Waiting**, its reason and the next retry time when available. Jobs owned by an open deployment workflow continue from **Deployment progress**. If the workflow was cancelled, **Details** retains why it stopped when the reason is known. When the upload never started and the same deployment line later received that version or a newer one, **Details** names the later delivery and offers **Dismiss failed job**.

Under **Settings → Storage & maintenance → Server maintenance → Records**, administrators can choose how many days finished jobs stay visible for all customers. The default is 30 days and the range is 7 to 365 days. The Jobs sidebar, Job history and application history apply the current setting each time the list is read. The period starts when the job last finished, recovered or was dismissed. Acknowledging a failure counts as dismissal. This rule also covers platform update jobs. Active jobs, failures that need attention and jobs without a usable outcome time stay visible. Manually dismissed jobs can be restored from **Dismissed jobs** within the period. Job details and audit records remain available.

## Catch-up removal of older assignments

When **Keep up to date** has **Remove assignments from the previous version once the new version has them** enabled,
a background sweep also checks older versions whose assignments were left behind,
including versions published before that option was enabled. It removes only
assignments covered by the current source of the same managed Installation or
Update-only deployment line. Groups, inclusion/exclusion targets, assignment
filters and intent must match; notification settings, availability and deadlines
can differ because inherited timing can shift them.

The policy must be enabled, unpaused, automatically publishing with assignment
inheritance, and bound to the customer's connected directory. The current source
must be live, fully configured and have confirmed inherited assignments. Older
candidates must also be live and fully configured. Each job checks the policy,
source, committed replacement content and live assignments again before every
removal; inclusions are removed before exclusions. An empty or missing older app
is recorded as having no remaining assignments without creating a job.

The sweep never removes the current holder or policy source, any app another
policy uses as an inheritance source, an app shared with another profile, a newer
publication, or an Installation app feeding an Update-only line. It never touches
lines the policy does not manage, runs while the option is off or the policy is
paused, or removes rows the current version does not cover. It never creates
supersedence. It preserves the current version's hand-over bookkeeping and changes
only the older app's assignments. If carrying over scope tags, categories or
Enrollment Status Page membership would require another Intune configuration
write, that candidate is kept with an explanation instead.

Checks run at most once per five minutes, evaluating up to 25 application profiles
in rotation, with at most three jobs and eight Graph list calls per pass. Only one
catch-up job per application line can be unfinished at a time; the oldest eligible
candidate is considered first. Busy checks retry on the next pass. Other outcomes
wait six hours before another live check. Optional catch-up failures do not block
a new version's inheritance, guided deployment, profile removal or retention.
Failed/interrupted catch-up attempts are marked recovered after the cooldown
before a fresh proof is planned. Succeeded no-op jobs are reused for the next
attempt rather than accumulating during contention. Catch-up retries are automatic;
normal previous-version retirement jobs keep their existing retry behaviour.

See progress in **Jobs**, the `assignments.sweep.queued` and `assignments.retired`
audit events, **Cleanup history**, and the update policy panel's compact list of
older versions. The list uses saved publication records; the sweep reads Intune
before acting. It explains versions kept because their targeting differs or
configuration still references an older app. Turn off **Remove assignments from the previous version once the new version has them** or pause the update policy to stop further removals,
including queued jobs when they next check the policy.

## Assignment policy and guided preview APIs

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

- `PUT /recipes/:id/update-policy` and `PUT /version-transitions/policy` keep their existing request and success shapes. The second save returns a 409 with instructions to disable the competing policy when Keep up to date or automatic Update rings and an enabled Version Transition policy would own the same profile. Disabled transition policies can still be saved. Guided deployments and MSP campaign settings enforce the same conflict when saving automatic assignment policy.

- `POST /applications/bulk` accepts `{action: "policy", mode: "current", recipeIds, uploadAs?, currentReviews}`. Each `currentReviews[]` is `{recipeId, expectedUpdatedAt, deploymentScope?, sourcesRevision?, sourcePublicationId?, inheritanceRevision?, behavior?, retirePrevious?, supersedePrevious?, keepTiming?}`. Use the all-deployments inheritance preview's revision as `sourcesRevision` for scope `all`. For scope `selected`, use the selected publication's ID as `sourcePublicationId` and its preview revision as `inheritanceRevision`. The response remains `{action, results, changed, failed}`. A request with no reviews returns 400. In a reviewed batch, an application with a missing or stale review receives its own failure result.

- `GET /deployment-flows/preview/:recipeId` returns the review revision, the known release as `{version, sourceIdentity}`, `coverage` keyed by `install` and `update`, and `currentTargets` for the selected line. Each coverage entry has `currentSource` (a publication summary or `null`) and `effect`. Optional `purpose` selects `required`, `available`, `update`, `upload` or `uploadUpdate`. The two upload purposes take no assignments. Use `uploadUpdate` for an unassigned update-only app or `upload` for an unassigned installation app. For an MSP, either upload purpose creates an unassigned patch. Optional `future` accepts `keep`, `manual`, `same`, `upload`, `inherit` or `inheritUpdate`, and `replaceOtherLines=true` previews dropping the other saved source. With no saved policy the response includes `defaultFuture: "keep-up-to-date"`. This console hint maps to `future: "inherit"` when starting a deployment. If Graph cannot read a line’s assignments, its coverage entry has `currentSource: null` and a `reason`. For the selected line, the response also has `currentTargets: null` and `currentTargetsReason`. When `future` is omitted, `futureConflicts: {inherit, inheritUpdate}` gives a message or `null` for each inheritance choice. With an explicit choice, `deploymentBlocker` includes the conflict for that choice.
- `POST /deployment-flows` returns 202 and the saved flow. The revision binds a one-time deployment to its reviewed release. If the request includes `releaseVersion`, it must match that release. Include `replaceOtherLines: true` only after reviewing the removal of other saved sources. A refused start returns `{error, code, created: false}`. Replay the same `requestId` and choices to retrieve the existing flow.
- An Available preview includes `companion: {recommended, present, targets, reason?}`. POST accepts an optional boolean `companion` and defaults to `false` when omitted. When `companion` is true, use `companionTargets: {mode, groupIds?, excludeGroupIds?}` to choose its targets. The preview accepts `targetMode` and comma-separated `groupIds` or `excludeGroupIds` where the mode allows them. Use the resulting revision with the same choice. Resolved targets are returned as `{target, groupId, intent}`.

- `GET /update-companion/:recipeId` accepts the same `targetMode`, `groupIds` and `excludeGroupIds` query parameters and returns `{applicable, present, revision, targets, effect, blocker?}`. POST accepts `{revision, targets?: {mode, groupIds?, excludeGroupIds?}}` and returns 202 with `{flowId, jobIds}`. The same revision and choice replay the accepted result. Validation, stale reviews and blocked deployments return `{error, code, created: false}`.

- Both POST endpoints default an omitted target choice to `{mode: "available"}`. When `targetMode` is omitted, `GET /update-companion/:recipeId` returns the saved choice's resolved targets and defaults to Available targets when there is no saved choice. The fixed modes are `allDevices`, `allUsers` and `groups`. Only `groups` accepts `groupIds`, with 1 to 50 Entra group GUIDs validated in the selected customer. Each fixed mode accepts up to 50 optional `excludeGroupIds`. Exclusions are validated in the selected customer, deduplicated and must be disjoint from included groups. The `available` mode follows its source's exclusions. The subscription stores the choice in `updateCompanion.targets`.

- `GET /deployment-flows/:id` returns the flow with `jobs` and a `tasks` array containing each job’s ID, kind and status when available. `GET /deployment-flows` returns flow summaries newest first with stored job IDs and a recovery hint. Pass `limit` (1–200) and the last flow’s ID as `before` to page through the history. With no limit the list includes all summaries.
