# FLYTIMP · Deployment investigation

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

## Deployment lines

The application page shows the vendor release, the newest configured Intune upload and the version that holds assignments for each line. The Applications list shows when a line first fell behind, even if a later vendor release arrives before the line catches up. The deployment watchdog uses the same saved evidence after 48 hours on covered automatic lines. For upload-only policies, the watchdog checks whether the Intune upload is overdue.

## Device investigation

Open **Deployment reporting → Device report → device History → Why has this device not updated?** The investigation reads the selected customer's existing app/device evidence. Every conclusion opens its supporting record, timestamp and payload. It distinguishes confirmed source observations, hypotheses requiring diagnosis and unavailable evidence. A confirmed control-plane condition is not automatically a confirmed cause on this device.

The initial view uses saved evidence. **Refresh Intune configuration** performs read-only app, dependency and assignment requests, then saves a scoped snapshot. It does not collect a new device export. Return to the existing app report to collect device and independent user reports. Configuration requests reuse Graph beta Win32 app/dependency APIs and v1.0 assignment APIs. Existing app read permissions are required; denied or failed reads remain explicit gaps. No additional endpoint agent, credential, remote shell or Graph write permission is introduced.

## What the investigation establishes

- Device outcomes, exact reported-version differences and known error observations are timestamped. Stale, undated, future-dated or conflicting evidence cannot become a confirmed current outcome. Version differences do not imply an ordering for vendor version formats.
- Independent user counts have different scope and no observation timestamp. They cannot establish this device's outcome, even when totals disagree with device rows.
- Assignment evidence retains all intents, inclusions, exclusions and filters. Membership and filter evaluation are not collected, so an exclusion's presence never proves that this device is excluded. A complete empty snapshot is distinguished from unavailable assignments.
- Rollout approval, pause and delay conditions come from the actual local rollout records. Delay uses rollout creation for the first stage and the preceding stage's actual assignment time thereafter. These conditions do not assert membership.
- Dependencies are read from Intune and correlated with saved dependency app reports for the same device. A failure is a hypothesis until its timing and the parent attempt are correlated.
- The exact publication's build hashes, release architecture, PSADT version and factory jobs provide package provenance. Factory job success does not prove endpoint success. Legacy local publication/rollout records do not have a directory identity; the evidence labels legacy publication binding and should be read as local history.
- Installed-software evidence is included only for a selected matching recipe and an actual cached device-list membership with the same inventory fingerprint and directory. Inventory delay, matching confidence and unknown installed architecture remain visible.
- Endpoint processes, files, registry values and unobserved attempts are never inferred.

The small deterministic error map identifies post-install detection failure (`0x87D1041C`) and the generic fatal installer failure (`0x80070643`). The underlying cause remains unproven. Other codes retain their raw value without invented descriptions or speculative automatic fixes. [Win32 detection rules](https://learn.microsoft.com/en-us/intune/intune-service/apps/apps-win32-add#step-4-detection-rules), [Windows Installer error reference](https://learn.microsoft.com/en-us/windows/win32/msi/error-codes).

## Optional scoped offline support evidence

An administrator or operator can prepare a request for exactly one customer directory, Intune app and observed device. The operator explicitly confirms the scope and expiry (1–168 hours, default 24). This creates a request only. The designated collection mechanism is **manual review of app-specific IME, PSADT, installer or lab-validation evidence on that device**. It does not initiate a remote action or silently install an agent. [Microsoft app diagnostics guidance](https://learn.microsoft.com/en-us/troubleshoot/mem/intune/app-management/troubleshoot-win32-app-install).

The request presents a JSON template. Replace it with actual structured observations. Accepted fields are schema version, request/app/device IDs, collection time and up to 100 observations. Each observation includes its kind, time, source and passed/failed/unknown result, with optional error code, installer exit code, version and artifact SHA256. Do not paste raw logs or personal data. Input is bounded to 64 KiB. Archives, files, paths, registry values, commands and arbitrary attachment content are not accepted as evidence; unknown JSON fields are discarded.

**Preview retained fields** shows exactly the allowlisted data that will be stored. Review timestamps, identifiers, source context and any remaining sensitive information. Then explicitly confirm **Store reviewed evidence**. Changing the input invalidates the preview. Server validation binds the preview hash to the exact request, directory, device, app and expiry. The operator's identity and digest are audited. Each request accepts one bundle; another collection requires a new request. Uploaded observations are clearly identified as operator supplied and remain hypotheses, not independently verified endpoint facts.

Requests and observations disappear after expiry and are purged during the worker schedule and when accessed. Removing a request removes its associated bundle. Audit metadata remains. SQLite backups may retain old records according to backup retention; expiry is not secure erasure of backups. At most 50 live requests per customer are allowed. Reconnecting a customer to a different directory invalidates prior configuration and support evidence.

There are no remediation buttons in this view. The next-step guidance points to existing reporting, rollout, packaging and Intune diagnostic workflows. Any later assignment, publication, repair or retry retains its existing explicit workflow and checks.

## Limits

Live endpoint diagnosis and remote log collection remain unverified. A saved investigation does not establish that Graph writes, installations or notifications succeeded.

Official sources reviewed 11 September 2026: [assignment inclusion/exclusion semantics](https://learn.microsoft.com/en-us/intune/app-management/deployment/configure-assignment-scope), [Win32 diagnostics](https://learn.microsoft.com/en-us/troubleshoot/mem/intune/app-management/troubleshoot-win32-app-install), and the error/detection references above.

## Investigation evidence API

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

- `GET /troubleshooting/:appId/devices/:deviceId` and its `POST .../inspect` counterpart retain the investigation envelope. The inspect body remains `{expectedDirectoryId}`. New `evidence[].kind` values are `failure-class`, `remediation-marker`, and `update-waiting`. Each uses the existing `{id, kind, recordId, at, freshness, data}` envelope. Failure classification data includes `class, confidence, entryId, title, explanation, remedy, basis, sources` and, for unknown codes, `rawValue`. Marker data contains `state, phase, version, attempts, exitCode, lastAttemptAt, lastSuccessAt, classification` when observed for the exact package. Waiting data contains `{since, version, reason}`. The `package-marker` and `update-waiting` findings reference these evidence IDs. A missing exact reason is `null`.
