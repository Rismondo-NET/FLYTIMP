# FLYTIMP · Assignment and installer controls

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Direct assignments, update rings and assignment editing support existing Windows managed-device filters and include/exclude mode, foreground/default content download priority, and Intune notification settings. Exclusion groups remain unfiltered. Filter IDs are checked in the selected directory before writes. Reusing an existing target with different settings requires explicit editing; it is not silently treated as success. Confirmation compares assignments ignoring fields Graph leaves null. The job dialog names differing fields.

For an **Available in Company Portal** direct assignment, choose user groups or **All Users**. **All Devices** is available for Required and Uninstall. Assigning an update-only app requires the update on eligible existing installations. After queuing an assignment, the console opens its job. Use **Device reporting** to check installation outcomes.

## Update policy coverage

An application can have separate Installation and Update-only deployments. **Keep up to date** with one reviewed assignment source updates only that source's deployment purpose, so the other can stay on an older version. The application overview lists each deployment's latest uploaded version, whether the saved policy includes it, and its assignment source. The Applications list marks policies that cover only Install or only Update. **Needs attention** warns when an excluded deployment falls behind the included one in either direction.

To bring both forward, use **Change policy → Keep up to date → Update all existing Install and Update deployments**, review both sets of live assignments, then save. Each deployment copies its own assignments and keeps its purpose. Saving queues a check immediately. An assignment source can be older than the latest upload when the older app is the one carrying the assignments; the overview shows these versions separately.

Inheritance advances only to a version newer than the reviewed source on that deployment line. If a vendor rollback or a restart of its version numbering requires a different baseline, open **Change policy → Keep up to date**, select the intended assignment source for the affected Install or Update-only line, review its assignments and save. **Needs attention** links to that policy when the version comparison prevents inheritance.

### After the architecture of a profile changes

An Intune app keeps its architecture. When a profile changes, for example from x86 to x64, its existing apps stay as they are and an x64 package needs its own app. Use **Deploy to Intune** to publish the current version for the new architecture to the same groups. FLYTIMP does not change the reviewed assignment source by itself, and the old app can stay assigned. Before you remove its assignments, make sure that it is neither a source in the update policy nor the update-only companion of an installation app. **Copy assignments from** in the update policy shows the architecture when the listed apps differ in it, then the upload time for entries that would still read the same, and a copy number if that is equal too.

## Availability, deadline and restart grace

The guided deployment review lists the named included and excluded groups, availability/deadline, time zone, filter, notifications, download priority and restart settings that will be submitted. Use **Back** to correct them before deploying. After Intune accepts the assignment, the application's **Assignments** tab resolves known group names and exposes the saved delivery settings. A GUID remains visible when the directory no longer supplies that group's name; it is not proof that the assignment disappeared.

Direct assignments, guided deployments and ring stages can also set:

- **Available after (days)**: the app becomes available that many days after it is assigned. A deadline then counts from availability, not from the assignment. With a zero deadline, a Required app installs as soon as it becomes available.
- **Time zone**: UTC, or the device's own time zone for both times.
- **Restart grace period**: how long users have before Intune restarts the device (up to two weeks), when the countdown appears, and an optional snooze no longer than the grace period. Intune applies it only when the app's restart behavior is based on return codes or forced.

Times count from the stored assignment time, so a retry writes the same times. Uninstall assignments keep Intune's default availability and restart settings. **Edit assignment** on an existing assignment can add, keep or remove the restart grace period and set start and deadline in the device time zone. Settings left unused are not written, so existing assignments and saved policies are unchanged.

### Timing of versions from Keep up to date

**Keep up to date** copies each version’s assignments to the next, fixed dates included. Once a deadline has passed, every new version gets that past deadline and installs at the next check-in without the grace period users had. Home warns about this when the current version’s deadline has passed; the daily check reads it from Intune.

Tick **Keep the same timing for each new version** in the update policy to count dates from when each new version is assigned instead:

- The time between availability and the deadline is kept exactly.
- An availability delay is kept when it lies within 90 days of the moment the previous version received its assignments. Otherwise the new version is available as soon as it is assigned.
- A deadline with availability *as soon as possible* is measured from that same moment. When it lies before it or more than 90 days after, the date is kept as it is and the review says so.
- That moment is recorded when this console assigns a version. For a version assigned before, its upload time is used.

The policy review lists every dated assignment with both outcomes and the dates a version assigned now would get. The setting is off unless chosen and applies to assignments planned after it is saved; a saved plan keeps its dates when retried. Dates are moved by whole seconds and keep Intune’s own date format, so the confirmation after writing still compares exactly.

Use **Applications → Intune apps → Manage → Installer settings** for an existing app, or **Applications → Configure → Customization → Installer restart, run time and return codes** to capture settings in future builds. The maximum run time (1–1,440 minutes) tells Intune when to stop an installation; a profile that never sets it keeps Intune's default of 60 minutes and its current build key. Existing-app changes preserve unrelated Graph properties and reject stale revisions. Return codes must be unique; 0 remains success and 1618 remains retry. PSADT success/reboot arrays and signed outcome classification use the captured mapping. Update-only apps cannot enable Company Portal uninstall or Available assignments. Direct uninstall assignment is supported for installation apps, including All Devices.

Packages can turn an application's own updater off with a maintained vendor policy (Firefox, Thunderbird, Chrome, Visual Studio Code, Adobe Acrobat and Reader, Notepad++ and Zoom) or with custom settings a profile carries. See [Vendor automatic updates](VENDOR-UPDATERS.md). Running-app deferrals are described in [Running applications](RUNNING-APP-EXPERIENCE.md).

## Company Portal details and device requirements

**Applications → Configure → Customization → Company Portal details and device requirements** holds the description, information and privacy links, developer, owner and the featured flag, plus minimum free disk space, memory, logical processors and processor speed. Adding an application from the catalogue prefills the description, links and developer from the WinGet manifest, or the product website from Evergreen. Only plain http and https links without spaces or commas are accepted.

Every new upload uses these details; an empty description keeps the generated one. Update-only apps are never featured because they are not offered to users. The details are Intune app properties, not package content, so changing them never needs a rebuild and does not invalidate validation evidence. To write them to apps already in Intune, tick **Also update the existing Intune apps** when saving. This updates every live app FLYTIMP uploaded for the application without rebuilding or touching assignments, and reports each app as updated, already current or not updated. **Applications → Intune apps → Manage → App properties** edits the same fields on a single app.

After upload commit, installer settings and Intune metadata are verified before the publication is available for rollout. A failed configuration is visible and retryable without uploading another application. Pending/failed configuration blocks assignment changes, automatic rollouts and version transitions. Shared locks and directory checks apply during recovery.

## APIs and limits

Assignment filters and Win32 download priority/portal properties use Microsoft Graph beta. App changes require the existing DeviceManagementApps.ReadWrite.All permission. Filter lookup requires DeviceManagementConfiguration.Read.All; a missing grant is surfaced explicitly. The console creates no assignment filters. Assignment filters are for Windows managed devices, not managed apps. Verify targeting on pilot devices before wider deployment. Graph writes cannot provide a cross-resource transaction, and updates without an ETag cannot eliminate simultaneous external changes.

Official references checked September 2026:

- [Win32 assignment settings](https://learn.microsoft.com/en-us/graph/api/resources/intune-shared-win32lobappassignmentsettings?view=graph-rest-beta)
- [Assignment filter resource](https://learn.microsoft.com/en-us/graph/api/resources/intune-policyset-deviceandappmanagementassignmentfilter?view=graph-rest-beta)
- [Win32 app properties](https://learn.microsoft.com/en-us/graph/api/resources/intune-apps-win32lobapp?view=graph-rest-beta)
- [Win32 restart settings](https://learn.microsoft.com/en-us/graph/api/resources/intune-apps-win32lobapprestartsettings?view=graph-rest-beta)
- [Win32 app availability and restart grace in Intune](https://learn.microsoft.com/intune/app-management/deployment/win32#set-win32-app-availability-and-notifications)

Running-application deferral, timeout and skip use 1602 (`0x80070642`, user cancelled). That code is deliberately unmapped in the default Intune table, leaving the device to its next normal evaluation rather than the short 1618 retry sequence. Genuine concurrent installers retain 1618. Older packages used 1618 for waiting. Intune treats 1618 as a retry code; after its retries the device reports failed (0x80070652) and Update health raises a transient issue immediately, without the waiting threshold. Older content built before this version keeps raising that issue while an application stays open; rebuilt content waits quietly. These policy waits do not create failed-update markers.
