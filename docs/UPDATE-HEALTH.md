# FLYTIMP · Update health

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Start with the [Update self-repair operator guide](UPDATE-SELF-REPAIR.md) for settings, rollout and security review.

Open **Rollouts → Update health** in a customer workspace. The Issues tab groups failed devices by application, required version and documented failure class. Only applications with a platform publication and recipe are evaluated. A count describes distinct reporting devices for that application, not all assigned devices or the customer's device population.

Each issue shows waiting time, evidence age and a next step. Review opens an evidence drawer with the raw codes, up to ten sample devices, their last report times, links to device history and the catalogue sources. Reference lists collapse to keep the evidence readable. The Issues filter defaults to Open and includes Needs a decision, Dismissed and Resolved, with counts. Resolved rows show the time and reason for resolution. The reason can be recovered, unpublished, replaced, not assigned or automatic updates paused. A Resolved after fix badge appears when observed recovery followed a fix. The fix did not resolve the failures remains visible for ineffective fixes.

A single Intune app-list read that omits an app does not resolve its issue as replaced or not assigned. Update health keeps evaluating the saved report until the absence is confirmed. After confirmation an open issue resolves as unpublished once it has gone 24 hours without a new sighting. The confirmation rules are described in [Device reporting](DEVICE-REPORTING.md#automatic-retention).

## Evidence and classes

The issue drawer shows affected devices out of reporting devices, first and last
sightings, the recorded install context and retained package marker exit codes when
available. **2 of 2 reporting devices** does not mean every assigned device. Operators
can open the existing structured Troubleshooting support-evidence request for a sample
device. This is scoped offline evidence; opening the form collects nothing remotely.

`0x80070005` is **Access denied (0x80070005)**, requiring investigation.
Intune also reports an installer exit code of 5 in this form. The code alone cannot
say which object was denied or whether an installer aborted, for example because
a file was in use. Permissions, an in-use file or a security block need evidence.
A raw installer exit code `5` remains uncatalogued. The catalogue title is the main
heading; the cause remains **Unknown code**, with unknown confidence and investigation
as its next step. A known code meaning does not establish the underlying cause or
permit an automatic fix.

Every read surface formats the whole stored code set, in a stable order. Long groups
have a bounded title with a **+N more** tail; the drawer retains all raw codes.
An uncatalogued Win32 HRESULT such as `0x80070020` is reported as Windows error 32,
with the hedge that Intune also uses this form for installer exit code 32. Only the
exact `0x8007xxxx` high word and a nonzero low word are decoded. Other facilities and
`0x80070000` are not decoded, and a decoded number is not a diagnosis.

Reading a catalogue explanation leaves the saved incident identity, dismissal and notifications intact. When a report is next evaluated, a newly known failure class can produce a new issue fingerprint.

Saved classifications are the starting point for every read. Only an unknown class
with unknown confidence and no device evidence can gain a catalogue title and
explanation, and only when all stored codes match one unknown-cause entry. Class,
confidence and basis never change at read time; confirmed, probable, marker-based,
mixed and unmatched classifications stay as saved. There is no persisted remap or
migration. Eligible open and dismissed issues show the explanation without an
evaluation pass. The catalogue change causes no
rebuild or content refresh.

The baseline label is **Intune report**, from saved Intune install-status reports. A fresh failed marker for the same device, recipe and required version adds **Device report** with device counts, classes and its latest timestamp. A documented device exit code can upgrade an unknown Intune class or corroborate a probable class; it never downgrades a known class. These reported facts are not laboratory verification. A documented code confirms the meaning of the code, not its underlying cause. A usable collection has an available application and a complete device export without an error, collected less than 24 hours ago and no more than five minutes in the future. Independent user or assignment export failures and timeouts do not prevent evaluation of a complete device export.

A device counts as failing when all its rows report failed, none is conflicting, and its newest status-change timestamp is valid, no more than five minutes ahead of collection, and within 14 days of that snapshot's collection time. Row freshness is not used: a status can remain failed for days without changing. Failures older than 14 days are counted separately as dormant devices in the drawer; they do not open issues alone or appear in the sample list. Retained snapshots use the same window when establishing the first sighting.

Evidence older than 24 hours is flagged. An open issue resolves after a usable collection shows no failing device for its class and at least 24 hours have elapsed since the last failure sighting. Pending retries and unrelated offline or uncertain device rows do not reset that hold. An unusable collection flags stale evidence and records the evaluation time. Stored evidence can independently confirm that an older app has stopped delivering.

During that hold, Home shows **Updates awaiting recovery confirmation** and the issue table shows **Recovery hold** with its earliest confirmation time. For stale or incomplete evidence, Home gives the age of the last report, shows whether collection is scheduled, and opens the app’s device report so an operator can collect from Intune.

Script assignment updates preserve the existing Graph assignment identity and send the assignment's OData type. Verification treats Graph's empty filter GUID as an omitted filter only when the filter type is `none`; real filters, targeting, schedule and report/repair differences still prevent a healthy status.

| Class | Meaning and source | Next step |
| --- | --- | --- |
| Waiting | A package deferred the update (1602); the package log identifies the condition | Review the package log if waiting persists |
| Transient | A temporary condition such as installer contention (1618) or an Intune content request failure (0x87D30065) | Wait for Intune's retry |
| Detection | Intune did not detect the application after installation (0x87D1041C); Microsoft Win32 detection documentation | Review detection and a corrected package revision |
| Installer | An installer, app execution or published rule failed | Investigate with the installer or client log. Review a revision if Intune rejected a malformed rule |
| Environment | A device, policy or deployment condition blocked the operation | Investigate the device or deployment configuration |
| Timeout | An app process exceeded the allowed time (0x87D300C9) | Investigate installer switches and logs |
| Reboot | Successful installation awaiting a restart (3010/1641); Microsoft MSI reference | Restart completion; these codes do not raise failure issues |
| Unknown | No established cause, including a catalogued code meaning such as Access denied | Keep the raw code and investigate; no cause or speculative fix is invented |

Factory verification code 69050 means the package's own post-install check did not detect the target version. Factory codes, including their 16-bit HRESULT forms, apply only when the published build explicitly declares update resilience. Older builds default to no such declaration.

The catalogue records numeric codes observed in Intune Management Extension (IME) 1.108.101.0 and codes from published Windows installation references. For the `client` basis, `clientEvidence` records the IME version. Older stored issues retain their original evidence. The console uses only the version, including when reading older responses. FLYTIMP labels its interpretation of the failure class **Probable**, as it does for Microsoft support answers. Official and factory matches in known classes are **Confirmed**. Unknown-cause entries keep unknown confidence. Installer-specific return codes and codes from newer client versions may still require investigation. [Configuration Manager app error reference](https://learn.microsoft.com/intune/configmgr/tenant-attach/app-install-error-reference) · [Windows Installer](https://learn.microsoft.com/windows/win32/msi/error-codes) · [MSIX and AppX](https://learn.microsoft.com/windows/win32/appxpkg/troubleshooting)

For `0x87D30065`, one observed cause was Intune throttling the content-information request with HTTP 429. Intune controls its retry schedule and can offer a required app again in about 24 hours. An IME log-upload error concerns diagnostic collection. Use the app's separate install result to determine its outcome. [Intune Win32 app deployment](https://learn.microsoft.com/intune/app-management/deployment/add-win32)

Evaluation runs at most every fifteen minutes per connected customer when collection timestamps change, or every six hours when they do not. Evidence remains visible when collection is unavailable; its age continues to increase. Fresh detection failures affecting more than 25% of an application's reporting devices produce critical Home attention. Stale evidence produces a warning to collect fresh evidence. These warnings follow other warnings of the same severity. Automatic status updates prioritize confirmed assignment holders first and then apps with open issues and unknown assignments. Manual report schedules and opt-outs remain in effect. A fresh failing report can queue a notification. The notification remains eligible for delivery during a reporting gap while the same incident stays open and its app remains in scope. Recovery, replacement, confirmed inactivity and a newer incident cancel a queued alert. A new class, version or code fingerprint or a new incident after resolution can send an alert. A change in the device count, a pending retry or a gap in reporting does not send another alert.

The scheduler checks that fifteen-minute throttle before reading telemetry metadata or report bodies. Collection keys use only customer-scoped metadata, cached by the stored telemetry revision. Unchanged polls do not parse device reports; report bodies are loaded only for due evaluations.

The waiting view returns the earliest 100 waiting devices per application with their start timestamps and the full observed count. Device investigations can correlate the same version with the failure catalogue and stored package markers. Attention includes the latest failed fix or a fix that has waited at least 24 hours while its underlying issue is open in the current directory with the same failure fingerprint.

Time that a device spends switched off does not count as waiting. Any silence of more than two days is left out of the waiting time, both while it lasts and after the device returns. This applies to devices in scope of the health scripts that have reported a waiting or failed update before. A device counts as switched off while other devices still run the scripts, or while no device sends Intune anything at all, for example during a holiday shutdown. If only the scripts are silent, or the device left their scope, the full time counts. **Waiting since** still shows when the wait began.

An application skipped because no work account is signed in is shown on Home as information, not as a warning. Every version has its own issue in Update health, but the same skip on the same devices is treated as one condition:

- Home shows it once and sends one notification. When an older version is removed, the item moves to the newer one.
- Dismissing it also dismisses the other versions skipped on those devices. A new version inherits the dismissal if the condition was last seen within the previous 14 days.
- A further device on a continued version, a recurrence after recovery, or **Reopen** starts a new condition.
- The recovery notification follows when the last version recovers. If a newer version has replaced the recovered one, it is held for 14 days from the last sighting, in case the newer version is skipped too.

These rules cover up to 200 skipped devices per version. Above that, every version is reported separately.

## Dismissal and recovery

Operators with customer access and administrators can **Dismiss until the failure changes** or **Reopen**. Viewers read evidence only. Dismissal survives device-count changes and lasts until the class, required version or code fingerprint changes. A dismissed issue stays dismissed when failures disappear. Reopening a resolved issue requires fresh failing evidence rather than a manual state change. Actions are audited, and stale browser fingerprints are rejected.

When the required version changes, the old version's issue is cleared of current failures and resolves under the same 24-hour hold since its last failure sighting, even if the new version fails in the same class. Usable-report resolutions are audited with reason `recovered`. Open issues of applications without a live platform publication also resolve after that hold, with audit reason `unpublished`. An open issue on an older app resolves after the hold when stored evidence confirms the app is unassigned and there is a strictly newer eligible publication for the same application profile and purpose. A publication confirmed missing from Intune cannot establish replacement. The audit reason is `replaced` if the newest eligible app has confirmed or unknown assignments, or `not-assigned` if it is also confirmed unassigned. Home omits these issues during the hold. Installation and update-only apps are evaluated separately. Unknown assignments on the older app leave the issue open, and fresh failure evidence after reassignment starts a new incident using history after the assignment-based resolution. Dismissed issues stay dismissed and remain subject to retention.

Resolved and dismissed issues that have not been seen or changed for more than ninety days are purged. Open issues remain. Reconnecting a customer to another directory hides the earlier issues and returns customer settings to inherited defaults.

Fresh failures after resolution start a new incident, even when class, version and codes are unchanged. The issue row keeps its support reference but gets a new first sighting and independent fix measurement. Earlier observed recovery remains on its durable fix. Recurrence notifications use the incident identity, so an intervening resolution need not be observed by the notification scheduler to recognise the new incident. Existing records without incident fields remain readable; contradictory older recurrence measurements are repaired idempotently.

### Update reaches no device

Home warns when the latest assigned update-only publication on a profile has had at least
24 hours to reach devices and a fresh, complete Intune report shows only **Not applicable**.
Refreshing the published content restarts the 24-hour wait. At least one of the skipped
devices must have reported installing an earlier publication on the same update line.
Intune dates each device row by its last status change, so an unchanged skip keeps an old date.
The age of the collection decides whether the report is current. The device dates only have to
belong to the current content.
FLYTIMP compares the stored builds and names a known change in the package target, such
as Architecture or Installation context. A version change alone is insufficient.

The warning also shows the profile setting to review. **Edit profile** opens that profile.
If only the architecture changed and the profile now builds the architecture of the skipped devices,
the warning says what is left instead: deploy that architecture as its own Intune app to the same groups,
with the purpose **Update existing installations**. Another purpose does not answer this warning, because it
is about updates. The old app can stay assigned. **Open application** opens
the application page. The warning does not check whether the other app exists.
The same target change carries the incident and any dismissal forward to later versions.
Fresh evidence of recovery follows the normal hold. While automatic updates are paused, Home and
notifications omit the warning. The next evaluation resolves it with the reason `updates-paused`,
and resuming continues the same incident without a second notification. The warning needs a
current, complete assignment collection with a Required or Available assignment to a known target.
Uninstall-only assignments, unknown targets, incomplete collections, missing device
observations and missing build evidence cannot confirm a finding or recovery. Intune reports
for deleted apps are purged after seven days. The warning requires installation evidence
that is still retained. This class uses the existing notification settings and offers no automatic fix.
The catalogue entry causes no rebuild or content refresh.

## Settings

Only administrators save customer settings or platform defaults. A customer inherits each top-level field separately: the full Remediations configuration and Fix workflow. Editing a field makes it an override; **Reset to platform default**, an omitted field, or a null API value restores inheritance. Platform changes affect customers that inherit. Writes require the viewed revision and customer directory, and audit both the before and after values.

The code defaults are **Report and repair**, **Devices that receive FLYTIMP applications**, **Daily**, and **Auto-apply**. Remediations can be Off, Report only or Report and repair. Report only runs a reviewed health detection script; repair additionally permits a reviewed, bounded repair script. Targeted scope means devices receiving a customer's FLYTIMP applications with required intent. All devices or selected groups are alternatives. Hourly intervals are 1–23 hours; daily interval is one day.

Fix workflow can be Off, Approve first or Auto-apply. Approve first requires an operator decision. Auto-apply is bounded by the application's publishing automation, rings and health gates, with evidence younger than twenty-four hours. Every action must be audited and notified. It cannot delete, recreate, uninstall, downgrade or change assignment targeting. Enabling repair or auto-apply shows a confirmation describing the effect.

Settings shows live script state, permission and customer admin-consent link, reconcile times, content hash, collection counts and observed recovery. Administrators can **Reconcile now** and, while Off, explicitly remove the platform-created package with a repeated-name confirmation. Operators and administrators can **View scripts** read-only and copy SHA-256 hashes. Report only reads system markers, IME state and disk space. Repair can arrange a restart after two minutes when idle, with a 30-minute failure age, 12-hour cooldown and three actions per failed marker. User-context applications are not covered. Activation needs the consented application permission `DeviceManagementScripts.ReadWrite.All` and a qualifying Remediations licence; the platform never grants consent. See [Remediations](REMEDIATIONS.md) for scope, Graph objects, evidence limits and removal, and [app registration](APP-REGISTRATION.md) for consent. Fix-workflow settings are handled by the separate fix service.

## Reviewing and tracking fixes

The drawer's **Fix** section proposes one reviewed kind: **rebuild and republish**. It replaces the content of the existing Intune application with a package of the same version through the existing package-revision service. The plan lists what changes and what stays. Evidence is labeled **Intune report**, with its collection time and age; it is not endpoint or laboratory evidence. Operators with customer access and administrators can propose, approve, reject or cancel pending work. Viewers read only. Each write is audited and checked against the customer directory, issue fingerprint and durable fix revision. The browser sends the revision it reviewed.

A proposal requires an open issue that still has failing devices, with fresh, complete evidence younger than 24 hours and a detection, installer, timeout or unknown class. The publication, published build key, recipe and checked release must exist. The checked release must have the publication's exact version: if a newer version is available, the normal update policy delivers it. A required discovery check must finish first, since discovery could change the version. When the latest package is current and differs from the published package, the plan only publishes it; when current packaging inputs are missing from the latest build, the plan rebuilds then publishes. A package that is already current has no repair to propose. Unknown causes require investigation. A manual content proposal still requires independently established packaging staleness; it is not a diagnosis or an automatic code-based fix. A detection issue defers to reviewed content refresh when any Install or Update-only publication of the same application version has detection behind, including pending fixes assessed after they were queued. Finishing a build schedules published-content assessment for the next control tick so detection issues can use the new comparison immediately.

**Off** creates and starts no fixes. **Approve first** keeps a proposal for up to fourteen days. **Auto-apply** automatically approves only detection failures under an unpaused **Keep up to date** (`current`) or **Keep up to date with update rings** (`rings`) application policy. Upload, build, check, off and custom policies fall back to a proposal that needs a person to decide. The drawer explains any other reason automatic approval was withheld. Home shows **Fix needs approval** and the Issues filter **Needs a decision** selects proposals.

The target must also be inside that policy's current deployment scope. Selected inheritance follows its reviewed source and purpose; Update-only inheritance preserves the Installation source. Pinned ring policies cover only the chosen Install or Update line. Missing sources and excluded publications require an operator decision. The scope is checked at proposal, approval, execution and activation. A later scope change withdraws automatic approval; approval resumes the saved build/publication job rather than creating another request.

A fix is refused when the profile builds another architecture than the published app, because an Intune app keeps its architecture. Only one active fix exists for an issue, and only one fix job executes per customer. The scheduler proposes at most three automatic fixes per tick. Directory, fingerprint, publication identity, same-version package inputs and settings revisions are checked at each stage. Rollouts, version transitions, deployment flows, retention/recovery locks and queued tasks make a fix wait; approval expires after seven days if work cannot proceed. Readiness, validation, storage and publication review gates are enforced by the package-revision service. Changed inputs fail closed and need another review. Pending automatic approval returns to a proposal if workflow changes to Approve first, and pending work is cancelled if workflow becomes Off. Jobs already building or publishing remain tracked when the Fix workflow changes. Queued fix publications wait for temporary guards, including a paused publishing policy. The existing package guard checks the directory, failure, reviewed inputs and automatic publishing policy again before every content activation attempt. A policy change during upload can stop activation; the stopped package job remains available for operator review through Packages and jobs. Fresh evidence is required before work starts, and ongoing jobs remain tracked even when evidence becomes older.

| Status | Meaning |
| --- | --- |
| Proposed | Review the plan, then approve or reject; automatic approval may have been withheld |
| Approved | Waiting to start with the reviewed inputs |
| Waiting | A temporary guard is blocking progress; its reason is shown |
| Building / Publishing | The stage has a saved job; open its existing job details to review progress |
| Applied | Content replacement succeeded or recovered; the issue stays open while devices retry |
| Failed | A job or safety check stopped the fix; the error and job links remain, and an eligible issue can be proposed again |
| Rejected / Cancelled / Expired | The pending decision or execution ended without another action |
| Superseded | The issue closed or its failure fingerprint changed |

The publish request UUID is created once and reused. The rebuild job and fix state commit together; publication review and the idempotent request are saved before queueing. Restart resumes saved jobs instead of repeating a mutation. A rebuild that produces the published build key stops with **rebuild-produced-no-change**. Automatic scheduling does not repeatedly propose a rejected or failed plan for the same issue fingerprint within an incident; a person can propose again when eligible. A recurrence supersedes an earlier pending decision before accepting a new proposal, while saved jobs remain guarded and tracked.

The live displayed version must match the reviewed publication/build version for platform and adopted bindings. It belongs to the remote review fingerprint and is rechecked immediately before activation. A mismatch stops with a request to review the current publication again.

If reviewed staged content is already active and only verification or local finalisation failed, **Continue package update** performs guarded read-only verification and completion. **Cancel package update** completes an active checkpoint in the same way; otherwise it closes the update in any state that has not finished, before its next write to Intune. **Continue package update** closes an update that stopped 14 or more days ago without switching on its content, and asks for a new review. This works for terminal fixes and stopped jobs written by earlier releases. Directory, installation-context, checkpoint and artifact-integrity checks remain in force; further remote mutations need current authorisation. Publication, fix and job finalise together and release the lifecycle guard.

Fix cycles load and index each customer's issues and fixes once, including earlier issue-ID aliases. Settled records are skipped before planning and unchanged notification observations are skipped. Durable fix history remains available for loop protection and de-duplication.

Automatic fixes never delete, recreate, uninstall, downgrade, change assignments or targeting, alter rings, dependencies or supersedence, or exceed the application's publishing automation. Recreating a deployment remains a guided manual task through the existing deployment flows. There is no new direct Graph write path.

An applied fix blocks another automatic fix for the same application and fingerprint for seven days. If the same issue is still open seven days after application, it is marked **The fix did not resolve the failures**, appears on Home while the app remains in scope, and blocks automatic fixes for that issue. Manual proposals remain possible when packaging becomes stale again. A usable-report recovery after application records **Resolved after fix** and remains visible on Update health. Only observed recovery records device recovery after a fix. These are observed timings, not proof that content replacement caused device recovery; endpoint acceptance is still required to confirm whether a revision gives failing devices a fresh attempt.

A recurrence starts its own measurement and clears the current incident's earlier fix badges. The earlier successful result stays on the durable fix record. The application/fingerprint cooldown remains independent of incident identity; it lasts seven days, while continuous failure in the measured incident continues to block automatic fixes after that interval.

## Published content

Published application versions can retain older catalogue and generator logic. See
[Published content and catalogue changes](CONTENT-REFRESH.md) for the comparison
model, coordinated refresh and customer settings.

## Attention and waiting API

Expand **Waiting devices** on the update health issues tab to see device IDs and the start of their waiting interval. The list shows up to 100 devices and displays the total when more are waiting.

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

- `GET /attention` and the cross-customer `GET /api/attention` return the existing `{items, summary, checkedAt}` response. Additional item IDs are `desired-plan:<id>`, `vm-validation:<id>`, `transition-policy:<id>`, `update-health-fix:<id>`, and `licensed-source:<id>`. They cover partial plans, blocked VM cleanup, enabled policies with planning errors, the latest failed or at least 24-hour waiting fix per issue, and licensed sources waiting for verified media for a discovered release. A fix needs an open issue in the current directory with a matching fingerprint. Existing actions and item envelopes apply.

- `GET /update-health` adds `devices: [{deviceId, since}]` and `devicesTruncated: boolean` to each existing `waiting[]` summary. The 100 earliest waits are returned in ascending order with device ID as the tie breaker. `deviceCount` remains the full count.
