# FLYTIMP · Package storage and deletion

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

For the unified status page, application overrides and server maintenance, see
[Storage & retention](STORAGE-RETENTION.md). The original local-file and Intune deletion
details below still apply; server maintenance is a separately reviewed policy.

Removing an application profile uses a normal confirmation and retains Intune apps, package files and history. If other profiles inherit from it, review the named dependencies and explicitly stop inheritance with removal; existing assignments are left untouched. See [management controls](MANAGEMENT-AND-UPDATES.md#remove-an-application-profile) for the atomic resolution and confirmation policy.

Version 0.9 adds local artifact retention and explicit Intune app deletion. These are separate actions: local cleanup never calls Intune, and deleting an Intune app never removes the local package.

## Retention policy

Administrators open **Applications → Packages & jobs → Storage & cleanup**, or **Settings → Package storage & retention → Manage storage**. The policy applies to the VM across all customers:

| Setting | Default |
| --- | --- |
| Retained versions per customer, recipe and architecture | 2 |
| Older build retention | 30 days |
| Failed / orphan output retention | 7 days |
| Free-space target | 20 GiB |
| Artifact storage budget | 100 GiB |
| Automatic cleanup on a fresh installation / upgrade | Off until enabled |

Review the preview and save with **Enable hourly automatic cleanup** checked to activate retention. Cleanup then runs through the existing worker, once an hour while the service is running, and before a new build when storage targets are exceeded. With retention enabled, a new build fails if eligible cleanup cannot meet the targets, and its message names the missed one. If the application is updated automatically, its next scheduled check can queue a new build. The original PowerShell 10 GiB minimum remains as an additional check.

The newest build for each of the two most recently built distinct versions is retained per application variant. Other successful builds become eligible after 30 days. Under disk pressure, unprotected older builds may be removed earlier, oldest first. Failed and orphan folders always receive the seven-day grace period. The age calculation uses the latest file modification or build/job timestamp, so restored or recently modified files receive a new grace period.

Pins, active downloads, active/paused rollouts, queued/running work and unresolved uploads protect build files. Build reuse may share one physical directory between customers. Automatic cleanup removes that directory only when every remaining build reference is eligible. Unknown or redirected filesystem entries are skipped and reported; recursive deletion cannot leave the configured artifact root or traverse a junction/symlink.

Storage targets are limits on cleanup selection and admission to new builds, not filesystem quotas. A running build can temporarily exceed the artifact budget. Protected files can exceed it indefinitely until an operator intervenes. A low-space notice appears for administrators across the console; the storage view shows protected folders, last-run errors, projected free space and targets that cannot be met. No external email or monitoring alert is sent. Other software can consume the drive; OS disk monitoring is still appropriate.

Only `data/artifacts` is managed. Backups, runtime files, catalogue caches, logs outside artifacts, SQLite and private keys are not deleted by this policy. Database evidence is retained; it will grow more slowly than installers and packages.

## Delete local package files

1. In **Applications → Packages & jobs**, select **Delete local files** beside a build.
2. Review the reclaimable space and any protection reason, then confirm.
3. The removed build disappears from the normal list. Select **Show removed package and publication history** to see its evidence and deletion timestamp.

This removes the complete build directory: installers, sources, wrapper, generated scripts, icon, manifest and `.intunewin`. The database retains the recipe/settings snapshot, hashes and audit trail. Existing Intune publications keep working independently. A fresh build is required for another download or upload. If another build shares the physical directory, deleting this reference releases zero bytes until the last reference is removed. **Pin for recovery** protects a build from both manual file deletion and retention; unpin before removing it.

The API rechecks a revision of the preview before deleting. It rejects deletion during active worker jobs or conflicting edits. Customer-scoped operators can remove their own builds; viewers cannot. Global policy and bulk cleanup require an administrator.

## Delete an Intune app

Use **Delete from Intune** beside a publication in **Applications → Packages & jobs**, or beside a live Win32 app in **Applications → Intune apps**. The latter also covers external and incomplete Win32 app uploads.

The dialog reads the selected app's current assignments and relationships, including parent references, and Enrollment Status Page configurations. Manual deletion does not scan every other app in the tenant. Cancel/finish future rollout rings and let queued work finish first. Remove dependency and supersedence relationships in Intune before deleting an app that has them. Choose **Delete from Intune** to confirm; typing the app ID and additional checkboxes are not required. The delete request rechecks live state and rejects a stale preview.

The implementation uses Microsoft's documented [Win32 app delete endpoint](https://learn.microsoft.com/en-us/graph/api/intune-apps-win32lobapp-delete?view=graph-rest-1.0) with the existing `DeviceManagementApps.ReadWrite.All` application permission. It preserves local package files and records the deletion in publication history. Deleting the app is not an endpoint uninstall operation. Use an Uninstall assignment before retirement when removal from devices is required.

The dialog includes existing assignment removal and, when enabled, stopping automatic publishing for the affected application in its confirmation. That stop is saved before the remote request. A saved assignment-inheritance source does not block manual deletion: after confirmed deletion, references to that publication are cleared while other sources remain. Retention cleanup continues to protect selected inheritance sources and scan all apps for references. Other assignment/property edits and the worker are excluded while the request runs. A failed/uncertain remote deletion keeps the publication record and its inheritance source and blocks further edits for that app: reopen **Delete from Intune → Refresh preview** to retry or record an app that is already absent. A confirmed missing app updates local history without issuing another delete. A matched failed upload job is cancelled when its app is explicitly deleted, releasing its recovery protection.

There is no automatic Intune app retirement. Dependency/supersedence checks use the existing [Graph relationships API](https://learn.microsoft.com/en-us/graph/api/resources/intune-apps-mobileapprelationship?view=graph-rest-beta). The console prevents conflicting local edits and checks live state immediately before deletion; edits made concurrently outside the console remain an external race.

## Upgrading to 0.9.0

Deploy the 0.9.0 application source using the existing upgrade procedure, retaining `data`, `runtime` and the private encryption key. Reload the browser so its 0.9.0 assets match the server. Preview storage before enabling the global policy. No database schema migration is required; existing records are read without deletion flags.

Deletion of live Intune apps and deployment on a VM remain unverified.
