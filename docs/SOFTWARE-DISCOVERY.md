# FLYTIMP · Installed software discovery

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Installed software is a customer-scoped snapshot of applications reported by Intune devices. It is separate from **Catalogue**, which discovers vendor releases, and **Applications → Intune apps**, which lists published Intune app objects.

Select a connected customer, open **Installed software**, and refresh. The first snapshot requires consent to the read permission below. Scheduling is disabled by default; an operator can enable a 1–168 hour interval. Opening the page reads the saved snapshot. Refresh collects every application page before atomically replacing the prior complete snapshot. Repeated/incomplete pagination, consent errors and service failures preserve the previous data and its collection time. The UI displays the failure separately. Concurrent scans for one customer share a request; automatic failed attempts back off for five minutes. Graph's existing request helper handles 429 and 503 retries using Retry-After with bounded waits. Runs are in the existing single-process scheduler; do not run multiple schedulers against one database.

Inventory is sorted by reported device count. Use the management totals, Platform and Architecture filters, or search for a name, publisher or version. **Group by software name** combines rows with the same reported name, publisher, platform and architecture. The grouped device count adds observations that can overlap across inventory rows. Open the version group or select a device count to inspect the specific inventory row, then choose **Look up device**.

## Consent and API contract

Add **Microsoft Graph → Application permissions → DeviceManagementManagedDevices.Read.All**, then grant administrator consent in each customer directory. Keep existing packaging permissions. No new write permission is needed, and this feature never grants consent or changes device/app resources. The customer needs an active Intune license. The implementation uses the existing encrypted secret/certificate authentication flow and public Graph cloud endpoint.

The connection probe records this permission independently; missing inventory consent should not disable existing packaging connections. HTTP 401/403 is shown as denied; other read failures are shown as unknown with the error. A successful collection records granted. A successful permission probe establishes access only, not successful inventory collection.

The following documented **v1.0** APIs are used, with all `@odata.nextLink` pages followed. This feature has no beta API dependency:

- [`GET /deviceManagement/detectedApps`](https://learn.microsoft.com/en-us/graph/api/intune-devices-detectedapp-list?view=graph-rest-1.0): ID, display name, publisher, version, reported device count and platform.
- [`GET /deviceManagement/detectedApps/{id}/managedDevices`](https://learn.microsoft.com/en-us/graph/api/intune-devices-manageddevice-list?view=graph-rest-1.0): loaded on demand for drill-down. Stores only ID, device name, operating system, ownership and last check-in; a complete result is cached for 15 minutes. Failed refresh returns the preceding complete result with a stale/error label.
- [`detectedApp` resource](https://learn.microsoft.com/en-us/graph/api/resources/intune-devices-detectedapp?view=graph-rest-1.0): the API does not expose application architecture or per-record inventory collection time. Architecture is inferred only from an explicit architecture suffix/name token; otherwise it remains unknown.

Documentation checked on 11 September 2026. Intune's [discovered-apps documentation](https://learn.microsoft.com/en-us/intune/app-management/discovered-apps) describes collection delays and platform/ownership limits. Personal devices omit unmanaged applications; Windows Win32 discovery requires appropriate IME coverage. Inventory is generally collected every seven days, with eligible Win32 IME inventory every 24 hours, and new/co-managed devices can lag. Microsoft now identifies enhanced Windows App inventory as its longer-term replacement; that newer data source is not integrated here.

Console refresh time is not device inventory collection time. Device check-in is not app inventory time. Version counts may overlap and are never summed into a claimed unique-device total. Empty results do not establish absence of installed software. The report is neither an installation-success report nor a compliance or vulnerability assessment.

## Matching and enrollment

Matching considers normalized application names and known catalogue aliases, exact normalized publishers, installed version metadata and architecture where available. It can remove an explicitly reported trailing version/architecture from a name. It does not use fuzzy name similarity to enroll software. Publisher conflicts and known architecture conflicts are rejected. Missing publishers, competing recipes/profiles and ambiguous identities require review. Catalogue versions contribute evidence but are not treated as Windows version ordering or update eligibility.

- **Waiting** means the WinGet list is still loading. Exact matches to managed profiles remain visible. Other unreviewed Windows applications receive no source suggestion until the list is available. Saved reviews remain in place.
- **Managed:** a matching recipe exists in this customer; this does not assert publication or endpoint deployment.
- **Unmanaged:** a catalogue identity matches, but no selected customer recipe does.
- **Ambiguous:** review missing identity evidence or choose among competing matches.
- **Unsupported:** no safe match or a platform the Windows factory cannot package. Operators can search the catalogue or select a customer recipe to resolve an unknown Windows identity.

Open **Manage software** from the row menu to review identity evidence, or choose **Review software match** for a managed entry. Search can add an Evergreen/WinGet target; customer recipes include custom manual applications. Saving a reviewed match requires an explanation and records the actor. Decisions are scoped to the customer directory and the exact observed name/publisher/version/platform/architecture fingerprint. Changed identity requires another review. Deleted recipe targets are not silently retained as managed.

**Preview management** shows the effect before opening the existing source inspector and recipe editor. Creating a recipe uses the normal recipe API and vendor-release discovery, with existing signature, detection and allowed-host validation. Preview itself creates no recipe, job, publication or assignment. Existing recipes open for review. Scheduling, package builds, publishing and assignment are not enabled by this flow. Saving a match is independent from saving a recipe.

All API routes sit behind existing customer access and CSRF checks. Viewers can inspect snapshots and device lists; refresh/configuration/resolution/enrollment-preview mutations require operator or administrator rights. No cross-customer recipe search occurs. Reconnecting a customer record to another directory invalidates visibility of the old snapshot, matches and device cache. Stored data remains subject to normal installation backups and retention; no autonomous deletion of historical records is introduced.

## Persistence

Records are lazy-created through the existing Store: `softwareDiscoverySnapshot`, `softwareDiscoverySync`, `softwareDiscoveryConfig`, `softwareDiscoveryResolution`, and `softwareDiscoveryDevices`. No schema migration or history rewrite is required. Successful snapshot replacement is transactional; in-progress work is memory-deduplicated and a process restart leaves the last completed snapshot intact. No worker job or PowerShell action is added.

The worker checks the refresh schedule. The customer state response includes `softwareDiscoverySync`.

## Limits

Matching against real publisher names and the freshness of a real Intune inventory were not tested.
