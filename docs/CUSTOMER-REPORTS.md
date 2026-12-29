# FLYTIMP · Customer patch service reports

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Open **Devices & reports → Customer reports** to review stored Intune device reports, installed-software inventory, patch-age targets, approved exclusions and completed service transitions. This page performs no Graph collection or deployment writes. Collect deployment reports and inventory through their existing workflows first.

An operator can save customer branding, an accent color, a time zone and evidence freshness in hours. Define classes such as `Critical = 7` and `Standard = 30`, then choose a class for each current application in **Assign application classes**. The first class is the default. Settings save requires the current directory and configuration revision. Customer names, application metadata, device names and exception text are treated as untrusted data; report fields are allowlisted, HTML escaped and CSV formula prefixes neutralized. Installer URLs, raw errors, scripts, credentials, user principal names and technician configuration are not included. HTTP URLs in free text are replaced with `[link omitted]`.

## Interpreting age and totals

Patch age measures elapsed time from the **first Intune report collection that observed this app's exact required version** to the selected period end, or to now for today's reports. FLYTIMP retains that observation when older collections expire. For existing report history, it starts with the earliest available collection and displays **at least N days** if earlier snapshots may have been pruned. A missing required version makes age unknown. Patch age measures observed deployment progress. It cannot establish the vendor's release date or vulnerability age.

The denominator is observed distinct **device/app pairs**, with distinct observed devices reported separately. It is not the entire customer population or resolved assignment eligibility. Installed requires fresh, non-conflicting, complete device evidence at the required version. Not applicable, missing dates, conflicting rows, partial exports and unknown states never count as successful installations. The unobserved population remains unknown. Application/version device counts from discovered-app inventory are displayed separately and never summed into a distinct-device denominator.

Reports use the latest retained snapshot collected no later than the reporting period end. Period boundaries and presets follow the selected IANA time zone, including DST. Reports apply the current saved targets and deployment lines to that evidence. Every live version holding assignments is included during a ring rollout. If no version holds assignments, the newest live version represents that line. Superseded, unassigned predecessors and removed versions are outside active totals. Saved report downloads retain the evidence and scope used when generated. Historical inventory is unavailable when its single current snapshot is newer than the selected period. Completed version transitions are listed as service changes, separately from installed device observations. Installed observations in a period do not prove the installation happened in that period.

Use the seven-day, 30-day, previous-month or previous-quarter preset to set the reporting period. **Application targets** shows observed and installed counts and opens the corresponding app report. Search **Outstanding actions** by application or device and filter by outcome.

## Exclusions

An operator may approve a customer-facing exception for a current application with a saved report, optionally for one device ID. An accountable owner, reason and future expiry are required. Exceptions expire within 366 days and may be revoked. They appear explicitly in reports, retain the underlying outcome, and never increase installed totals. Expired/revoked exceptions remain visible. Saved reports are immutable and keep the decision as it was when generated.

## Downloads and delivery

Save a downloadable report to create an immutable sanitized snapshot. HTML includes its complete application, device and inventory rows; CSV contains all observed device/app pairs with reporting period, timestamps, target and age origin. PDF includes the summary, up to 500 application rows, the first 500 outstanding device/app pairs and up to 200 exception records; truncation is explicitly stated and the full HTML/CSV remains available. Reports accept at most 2,000 applications and 50,000 observed device/app pairs. Each customer retains at most 120 snapshots for 90 days; oldest snapshots are removed when the cap is reached. Backups may retain older records.

PDFKit **0.20.2** is pinned and bundled. Liberation Sans regular/bold fonts are embedded and shipped with their SIL Open Font License in `public/report-fonts`. Latin, Greek and Cyrillic text is supported by this font; use HTML/CSV for scripts outside its coverage. The reports are operational evidence and do not assert legal compliance.

Scheduled delivery is **off by default**. Configure and enable an existing notification destination first. A destination that needs a mail server can be selected once the [mail server](NOTIFICATIONS.md#your-own-mail-server) is set up. Choose daily, weekly or monthly delivery under **Customer reports → Reporting settings → Scheduled report delivery**. Daily schedules use the rolling window set by `periodDays`. Weekly and monthly QBR schedules deliver the previous complete local calendar week (Monday through Sunday) or calendar month. Enabling a schedule or changing its cadence starts delivery in the next cycle. Other policy edits preserve the last scheduled date and any pending generation retry. An interrupted service catches up in the current cycle at or after the configured local time. If none of the selected destinations can send when a report is due, no report is created and the date stays open. **Reporting settings** shows the reason, and the scheduler checks again every hour within the current cycle. If at least one can send, the report is delivered there; a selected destination without a mail server shows a failed delivery in the notification history. Existing quiet hours and delivery retries apply. Changing the report policy cancels undelivered outbox rows authorized by the previous revision. A provider can still deliver a message it already accepted.

Email goes through your own [mail server](NOTIFICATIONS.md#your-own-mail-server) or Microsoft Graph v1.0 `sendMail`, as the destination says, and attaches PDFs of up to 2 MiB. For larger PDFs it sends a console link identifying the saved report and shows its expiration time. The console signs the recipient in before the authenticated download. The download becomes unavailable when the report expires or is removed. If the console HTTPS address is missing, the delivery stays pending in Notifications history with an error pointing to Authentication settings. The outbox checks again after an hour and makes the delivery eligible on the next notification tick when a valid address is saved. Waiting for the setting uses no delivery attempts. Other destinations receive a report/customer reference and sign-in instructions. Provider acceptance is at least once, so an uncertain response can result in duplicate delivery. Snapshot, directory, destination revision and schedule authorization are rechecked before sending. Email through Microsoft 365 uses the existing `Mail.Send` authorization and sender mailbox.

## Customer portal

In **Operators**, an administrator can select **Customer portal only** for a Viewer with explicit customer assignments. Wildcard customer scope is rejected. This is opt-in: existing technician viewers retain their current access. Portal users are redirected to `/customer-portal.html`, which shows only assigned customer names, sanitized reports, periods and artifact downloads. Every API request is checked server-side; the portal cannot access technical state, credentials, notification configuration, MSP endpoints or any write action. Artifact access also checks customer directory and expiry. Federated sign-in preserves portal-only status and rejects provider mappings broadened to wildcard scope or a non-Viewer role.

In **Customer reports**, administrators can set one **MSP report logo**. Customer operators can upload a **Customer report logo** or clear their override to inherit the MSP logo. Logos use the existing image store and PNG validation. Saved HTML and PDF exports keep the logo selected when the report was saved. The portal API returns the effective logo for the selected customer.

When [Risk insight](RISK-INSIGHT.md) feeds are enabled, reports summarize cached product/version matches and their feed coverage at generation time. The scheduler keeps up to 368 daily observations per connected customer directory using UTC days. The trend includes observations in the selected local reporting period and includes the current point when it falls in that period. Missing days have no sample. The console, customer portal, HTML and PDF render the severity trend. Product/version findings do not establish exposure on individual devices.

## References and limits

- [PDFKit document and stream API](https://pdfkit.org/docs/getting_started.html), checked 11 September 2026.
- [Microsoft Graph v1.0 sendMail and file attachments](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0), checked 11 September 2026. `202 Accepted` is provider acceptance, not proof of recipient delivery.
- Data comes from the existing [device reporting](DEVICE-REPORTING.md) and [software discovery](SOFTWARE-DISCOVERY.md) implementations. Their collection limits and existing Graph beta Win32 metadata dependency still apply.

Report previews do not verify live notifications, Graph writes or software installation.

## Customer reports API

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

### Branding

| Route | Request | Success response |
| --- | --- | --- |
| `GET /api/msp/report-branding` | Administrator session | HTTP 200 `LogoSetting` |
| `PUT /api/msp/report-branding` | Administrator session, JSON `LogoSetting` | HTTP 200 `LogoSetting` |
| `GET /customer-reports/branding` | Customer session, including portal | HTTP 200 `Branding` |
| `PUT /customer-reports/branding` | JSON `LogoSetting & { expectedDirectoryId: string \| null }` | HTTP 200 `Branding` |
| `GET /customer-reports/branding/logo` | Customer session, including portal | HTTP 200 `image/png` bytes, or HTTP 404 without a configured logo |

```ts
type LogoSetting = { revision: number; logoBase64: string | null }
type Branding = {
  revision: number
  source: 'customer' | 'msp' | 'none'
  logoUrl: string | null  // same-origin customer-scoped path
}
```

Initial revisions are zero. Updates return HTTP 409 if the revision or expected directory has
changed. Send a raw base64 PNG up to 256 KiB and 2048 × 2048 pixels. `null` or `''` clears the
setting. A customer override is bound to the directory. `Branding.revision` represents the
customer override, including when the effective logo comes from the MSP. Keep the portal's
existing logo when `logoUrl` is `null`.

### Report configuration and schedule

`GET /customer-reports/manage` returns `ReportManagement`. `PUT /customer-reports/config`
accepts `ReportConfig & { expectedDirectoryId: string | null; revision: number }` and returns
HTTP 200 `ReportManagement`. The expected directory and revision come from the current
`policy`. Both routes require a console operator or administrator.

```ts
type ReportConfig = {
  brand: string; accent: string; timezone: string; freshHours: number
  targets: { name: string; days: number }[]
  classes: { appId: string; className: string }[]
  schedule: {
    enabled: boolean; time: string; periodDays: number; destinationIds: string[]
    cadence?: 'daily' | 'weekly' | 'monthly'
  }
}
type ReportManagement = {
  policy: ReportConfig & {
    id: string; tenantId: string; directoryId?: string | null; revision: number
    updatedAt?: string; configuredAt?: string; lastScheduledDate?: string
    retryAt?: number; lastScheduleError?: string
  }
  exceptions: (Omit<ReportException, 'active' | 'revoked'> & {
    tenantId: string; directoryId?: string | null; createdAt: string; updatedAt: string
    actor: string; revokedAt?: string; revokedBy?: string
  })[]
  destinations: { id: string; name: string; type: 'smtp' | 'email' | 'slack' | 'teams' | 'webhook'; enabled: boolean; configured: boolean }[]
  reports: ReportMeta[]
}
```

Use `HH:mm` in the policy's IANA time zone for `time`. Omitted `cadence` preserves the saved
cadence, with daily behavior for older policies. `periodDays` (1–366) controls daily delivery and
the default preview window. Supply at most 10 destination IDs and choose enabled destinations
that are `configured` when the schedule is enabled; one that was already selected may lose its
mail server later. `retryAt`, when present, is Unix time in milliseconds.

### Report preview and artifacts

`GET /customer-reports` accepts all three `Period` fields as query parameters or an empty query
for the default. It returns `{ report: Report; reports: ReportMeta[] }`. `branding` is the current
effective logo metadata. `risk.summary` describes current observations and `risk.trend` describes
retained observations in the requested period, in time order. The first 100 cached severity
findings are included independently of the requested period. An off feed returns zeroed counts
and empty findings and trend arrays.

```ts
type Period = { startDate: string; endDate: string; timezone: string }
type Status = 'installed' | 'overdue' | 'outstanding' | 'excluded' | 'notApplicable' | 'unknown'
type Counts = Record<Status, number>
type Totals = Counts & {
  observedDeviceAppPairs: number; observedDistinctDevices: number
  observedApps: number; unidentifiedRows: number
}
type ReportMeta = { id: string; createdAt: string; expiresAt: string; period: Period; totals: Totals }
type RiskSummary = {
  totalFindings: number; critical: number; warning: number; info: number
  kev: number; eol: number; incomplete: number; assessed: number; unassessed: number
}
type Risk = {
  enabled: boolean; totalFindings: number; summary: RiskSummary
  trend: (RiskSummary & { at: string })[]
  findings: {
    application: string; version: string; severity: 'critical' | 'warning' | 'info'
    deviceCount: number | null; cves: string[]; outOfSupport: boolean
    incomplete: boolean; checkedAt: string | null
  }[]
}
type ReportException = {
  id: string; appId: string; deviceId: string | null; owner: string
  reason: string; expiresAt: string; active: boolean; revoked: boolean
}
type Report = {
  schemaVersion: 1; customer: { id: string; name: string }; brand: string; accent: string
  branding: Branding; period: Period; generatedAt: string; asOf: string
  configurationRevision: number; configurationApplied: string
  semantics: { ageOrigin: string; denominator: string; outcomes: string; vulnerabilities: string }
  risk: Risk; totals: Totals; unknownPopulation: true; eligibleDeviceCount: null
  apps: {
    appId: string; installContext: string; contextSource: string; name: string
    requiredVersion: string; className: string; targetDays: number; ageDays: number | null
    ageOriginAt: string | null; ageIsLowerBound: boolean; collectedAt: string
    complete: boolean; counts: Counts; observedDevices: number
  }[]
  devices: {
    appId: string; application: string; deviceId: string; device: string
    requiredVersion: string; reportedVersion: string; status: Status; underlyingStatus: Status
    reportedAt: string | null; collectedAt: string; ageDays: number | null
    targetDays: number; exceptionId: string | null
  }[]
  exclusions: ReportException[]
  completed: { appId: string; application: string; device: string; observedAt: string; outcome: string }[]
  completedChanges: { reference: string; fromVersion: string; toVersion: string; completedAt: string; outcome: string }[]
  inventory: {
    collectedAt: string | null; fresh: boolean; applicationVersionRows: number; coverage: string
    apps: { name: string; version: string; observedVersionDeviceCount: number | null }[]
  }
}
```

Report period dates are `YYYY-MM-DD`. Risk counts refer to product-version observations.
`kev` counts findings with at least one version-applicable KEV; `eol` counts out-of-support
observations. `assessed`, `unassessed` and `incomplete` include observations without a severity.

`POST /customer-reports` accepts `Period & { expectedDirectoryId: string | null }` and returns
HTTP 201 `ReportMeta`. `GET /customer-reports/:id/artifact/:format` serves the immutable saved
report with `Content-Disposition: attachment` and `Cache-Control: no-store`. Allowed formats
are `pdf` (`application/pdf`), `html` (`text/html; charset=utf-8`) and `csv`
(`text/csv; charset=utf-8`). It requires
a session (HTTP 401) and an accessible customer and unexpired snapshot in the current directory
(HTTP 404 otherwise). Portal accounts may read reports and download artifacts for their assigned
customers. They have no delegated report or operator actions.

### Console integration for report email links

An oversized PDF email opens `/?customer=<customerId>&notification=1&report=<reportId>#customer-reports`
on the configured HTTPS console origin. `report` is the saved `ReportMeta.id`. The server uses
this console landing page because a navigation from webmail can arrive without the
`SameSite=Strict` session cookie.

The console preserves the validated report ID through sign-in and customer portal redirection.
After matching the customer to the signed-in account’s available workspaces, it opens
**Customer reports** and starts the authenticated same-origin PDF download.
The saved report panel shows an unavailable message if the artifact has expired or was removed.
The download endpoint checks the account, customer directory and expiry again.

In `GET /api/tenants/:tenantId/notifications`, history rows waiting for the address have
`status: 'pending'`, `waitReason: 'REPORT_CONSOLE_URL_REQUIRED'`, a `nextAttemptAt` timestamp
in Unix milliseconds, and an `error` that points to the Authentication setting.
