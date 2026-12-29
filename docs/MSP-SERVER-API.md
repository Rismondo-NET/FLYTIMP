# MSP and device operations API

[Documentation](README.md) · [MSP operations](MSP.md) · [Device reporting](DEVICE-REPORTING.md)

All routes below use the console session. Send `X-CSRF-Token` on every POST or PUT. JSON errors
use `{ error: string }` and may include a machine-readable `code`. Invalid input is HTTP 400,
insufficient role is 403, missing customer-scoped resources are 404, and stale previews or conflicting
state are 409. UUIDs and revision digests are strings. Times are ISO 8601 UTC strings.

## Customer switcher and fleet boards

`GET /api/msp/customers?search=northwind&tag=pilot&tag=priority&limit=50&offset=0` searches
visible customer names and IDs case-insensitively. Omit `search` or `tag` to leave that filter
off. Search accepts up to 150 characters. Repeated `tag` values match any specified tag and use
the same normalized customer tags as MSP notifications. Console viewers may read their assigned
customers. The response sorts by name, then ID.

```ts
type Page<T> = {
  items: T[]
  total: number
  limit: number
  offset: number
  nextOffset: number | null
  revision: string
}
type Customer = {
  id: string
  name: string
  tags: string[]
  directoryId: string | null
  connectionStatus: string | null
}
```

The switcher returns `Page<Customer>`. All paged fleet routes accept integer `limit` from 1 to
100 (default 50) and nonnegative integer `offset` (default 0). Keep the current session and query
when comparing opaque `revision` values. To change tags as an administrator, send
`PUT /api/msp/notifications/customers/:id/tags` with `{ tags: string[]; expectedDirectoryId: string | null }`.
It returns `{ id: string; directoryId: string | null; tags: string[] }`. Tags are lowercase,
unique and sorted, with up to 50 tags of 1–50 ASCII letters, digits, periods, underscores or
hyphens. A tag starts with a letter or digit.

### Risk and discovered software

`GET /api/msp/fleet/risk` returns `Page<RiskRow> & { enabled: boolean; truncated: boolean }`.
`GET /api/msp/fleet/software` returns `Page<SoftwareRow> & { enabled: true; truncated: boolean }`.
Both allow administrators and console operators, including operators with selected customers.
Portal accounts receive HTTP 403 on these routes and the switcher.

Both accept optional `search` (up to 150 characters, case-insensitive name, publisher or CVE),
exact `key` (up to 2,200 characters), and `customerOffset` (default 0). Each row includes up to
20 customers in name/ID order. To continue a row's customer list, call the same route with its
`key` and `customerOffset=nextCustomerOffset`. Row-level totals still describe all matching
visible customers. The board sorts by severity for Risk, then customer count descending, name
and key. No live collection occurs. `truncated` flags the limit of 5,000 input observations per
customer or 5,000 distinct board rows. Use the exact key when paging a crowded board.

The fleet boards reuse customer projections across summary and drilldown requests. Software
projections follow the customer's revision and the catalogue revision. Risk projections also
recheck time-based feed status each minute. The caches grow to fit the visible customer count,
subject to entry and serialized-size limits.

```ts
type Severity = 'critical' | 'warning' | 'info'
type Observed = { deviceCount: number | null; observationCount: number }
type CustomerObservation = Observed & { tenantId: string; customerName: string }
type FleetRow<T> = Observed & {
  key: string; name: string; customerCount: number; countedCustomers: number
  customers: T[]; customerOffset: number; nextCustomerOffset: number | null
}
type RiskFlags = { severity: Severity; kev: boolean; eol: boolean; incomplete: boolean }
type RiskRow = FleetRow<CustomerObservation & RiskFlags> & RiskFlags & { cve: string | null }
type SoftwareRow = FleetRow<CustomerObservation & { managed: boolean }> & {
  publisher: string; platform: string; architecture: string | null; managedCustomerCount: number
}
```

Risk groups by CVE and also includes product-level entries for lifecycle or uncategorized
findings (`cve: null`). Severity is the highest underlying product-version finding severity.
`kev` reflects version-applicable KEV evidence and `eol` indicates an out-of-support version
contributed to the row. `incomplete` flags missing or stale feed evidence. An off feed returns
`enabled: false` with an empty page. Software groups normalized names with explicit version and
architecture suffixes removed, then by publisher, platform and observed architecture. `managed`
means at least one observation in that customer safely matched a profile under the existing
software-discovery rules. Counts combine the **largest** known observed device count per
customer. They are lower bounds from available observations, with `countedCustomers` identifying
coverage. A count remains `null` when every contributing count is unknown.

### Baselines and drift

`GET /api/msp/fleet/baselines` returns `Page<Baseline>` with the head revision for each set and
older default revisions pinned by visible customers. `GET /api/msp/fleet/baselines/:id` accepts
an optional positive integer `revision` (default set head) and returns
`Page<BaselineCustomer> & Baseline`. Both routes require a console operator or administrator.

```ts
type BaselineStatus = 'current' | 'drifted' | 'missing' | 'unknown'
type Baseline = {
  appSetId: string; name: string; appSetRevision: number; headRevision: number
  counts: Record<BaselineStatus, number>
}
type BaselineCustomer = {
  tenantId: string; customerName: string; status: BaselineStatus
  entryCount: number; missingEntries: number; defaultRevision: number | null
}
```

Counts cover the caller's visible customers on each revision. Drift uses the applied App Set
and shared profile revisions that binding readiness uses. `missing` identifies incomplete or
absent enrollment when there is no known revision mismatch. `unknown` identifies an enrollment
whose applied configuration revision is unavailable. A reviewed customer override still counts
as applied. Use binding readiness for group and filter mappings.

### Customer report API

Report branding, weekly and monthly schedules, risk series, and download links are documented
in the [customer reports API](CUSTOMER-REPORTS.md#customer-reports-api).

## Campaign preview and start

All-customer operators and administrators use `POST /api/campaigns/preview` with this body.

```ts
{
  appSetId: string
  tenantIds: string[]       // unique, 1–200; at most 1,000 total targets
  stage: 'configure' | 'build' | 'publish' | 'rollout'
  overwrite?: boolean     // default false
  replacePaths?: string[]  // default []; up to 100 exact dot paths from a preview
  overrideReason?: string  // required when overwrite is true or replacePaths has entries
  updatesOnly?: boolean    // default true
  automation?: 'manual' | 'build' | 'publish'  // default manual
  assignmentMode?: 'none' | 'rings' | 'inherit'  // default none
  useSharedContent?: boolean  // default false
}
```

A partial replacement uses exact paths from `targets[].overrides[].path` and preserves the other
overrides. Supply `overrideReason` whenever the preview replaces overrides.

The HTTP 200 response contains `{ id, planId, revision, actor, input,
appSetId, appSetName, appSetRevision, appSetDigest, createdAt, updatedAt, expiresAt, targets, valid,
ready }`. `id` and `planId` are equal. `valid` is a boolean and `ready` is a count. Each target
includes its `id`, `tenantId`, `customerName`, `directoryId`, `entry`,
`libraryId`, `libraryRevision`, `libraryDigest`, `recipeId`, `profileName`, `action`,
`errors`, `recipe`, `settings` and `rings`. Successful resolution also exposes
`desiredRecipe`, `overrides`, `diff`, `configurationHash`, `sourceEvidence`, `dependencies`,
`intuneConfiguration`, optional `intuneConfigurationIntent`, `localHash`, `mappingHash` and
`skip`. A target can also include these fields.

```ts
{
  inheritance?: {
    revision: string
    sources: Array<{
      publicationId: string; appId: string; name: string; version: string
      updatesOnly: boolean; assignments: GraphAssignment[]; revision: string
      newerUnassigned: Array<{ publicationId: string; version: string }>
      timing: Array<{
        intent: string; target: object; startDateTime: string | null; deadlineDateTime: string | null
        useLocalTime: boolean; deadlinePassed: boolean; delayDays: number; delayIgnored: boolean
        windowDays: number | null; kept: boolean
        next: { startDateTime: string | null; deadlineDateTime: string | null }
      }>
    }>
    retirePreviousAssignments: true
    supersedePrevious: false
  }
  sharedContent?: {
    origin: { sourceId: string; versionId: string; fingerprint: string; sourcePolicyHash: string; version: string }
    copyRequired: boolean
  }
}
```

`GraphAssignment` carries the Intune `id` when present, `intent`, `target` and `settings`.
Keep up to date requires `automation: 'publish'` and an existing deployment with assignments.
Combining `assignmentMode: 'inherit'` with `stage: 'rollout'` returns HTTP 400.
The campaign previews each existing deployment line using the same assignment-source selection as
Update policy. The commit rereads the source revisions. The option governs future updates.
The requested stage and publication purpose govern the immediate campaign. After commit, automatic
source advances are allowed. An operator pause or policy edit blocks retries while the policy differs
from the reviewed configuration.

`useSharedContent` allows a shared custom source when the target has no explicit customer upload
binding. FLYTIMP checks the selected pinned source, its verified version, the redistribution flag,
and the recorded rights statement. The target's `errors` explain missing, private, or licensed
content. A reviewed commit copies verified content into customer-owned source/version records.
An existing matching customer copy is reused. The preview's origin IDs identify the reviewed
shared content. After commit, `recipe.customSourceId` and `recipe.customSourceVersionId` on a
selected target identify the customer's copy and `sharedContent.copyRequired` is false.

`POST /api/campaigns` accepts `{ planId, revision, operationKey, targetIds }` and returns
HTTP 201 with the saved campaign. Here `targetIds` contains available preview target IDs. The
response contains `{ id, actor, input, appSetId, appSetName, appSetRevision, appSetDigest, createdAt, updatedAt, expiresAt, targets }`
with the campaign's `id`, plus `planId`, `operationKey`, `selectedTargetIds`, `managed: true`
and `status`. These options apply to the Console API. See the [Automation API](AUTOMATION-API.md)
for its separately reviewed campaign flow.

## Managed bulk assignment

`POST /api/msp/bulk/preview` accepts `{ targets: BulkRequestTarget[] }` with 1–200 distinct
deployments. Each target uses the direct assignment schema and is subject to publication and
deployment checks. Update-only apps require Required intent.

```ts
type BulkRequestTarget = {
  tenantId: string
  bindingKind: 'publication' | 'deploymentLink'
  bindingId: string
  expectedDirectoryId: string
  assignment: {
    target: 'groups' | 'allDevices' | 'allUsers'
    intent: 'required' | 'available' | 'uninstall'
    groupIds?: string[]         // default []
    excludeGroupIds?: string[]  // default []
    deadlineDays?: number       // integer 0–90, default 0
    filter?: { id: string; mode: 'include' | 'exclude' } | null
    notifications?: 'showAll' | 'showReboot' | 'hideAll'
    deliveryOptimizationPriority?: 'notConfigured' | 'foreground'
    availabilityDays?: number  // integer 0–90
    useLocalTime?: boolean
    restartGrace?: {
      gracePeriodMinutes?: number
      countdownMinutes?: number
      snoozeMinutes?: number | null
    } | null
  }
}
```

Preview returns HTTP 200 and `{ id, actor, targets, createdAt, expiresAt, revision, updatedAt }`.
Each target extends `BulkRequestTarget` with an `id`, `errors: string[]`, and, as resolved,
`directoryId`, `publicationHash`, `appId`, `recipeId`, `name`, `assignmentRevision` and
`currentAssignments: GraphAssignment[]`. Submit `{ planId, revision, operationKey, targetIds }` to
`POST /api/msp/bulk`. It returns HTTP 201 and `{ id, actor, operationKey, planId, targetIds, status,
createdAt, updatedAt }`. A partially applied All Users assignment is recognized during retry,
using the original assignment timing and checking the target type.

## Retry every failed target

All-customer operators and administrators can preview all failed or blocked targets in a single
operation. Successful, skipped, cancelled and still-running targets are outside that review.
Use the existing per-target routes when only a subset should resume.

| Method and path | Body | HTTP 200 response |
| --- | --- | --- |
| `POST /api/campaigns/:id/retry-preview` | Empty | `RetryPlan<CampaignRetryTarget> & { campaignId: string }` |
| `POST /api/campaigns/:id/resume` | `{ planId, revision }` | `{ targets: CampaignTarget[] }` |
| `POST /api/msp/bulk/:id/retry-preview` | Empty | `RetryPlan<BulkRetryTarget> & { operationId: string }` |
| `POST /api/msp/bulk/:id/resume` | `{ planId, revision }` | `{ targets: BulkTarget[] }` |

```ts
type RetryPlan<T> = {
  id: string; actor: string; targets: T[]; ready: boolean
  revision: string; expiresAt: string; updatedAt: string
}
type RetryTarget = {
  targetId: string; tenantId: string; status: 'failed' | 'blocked'
  targetRevision: string; errors: string[]
}
type CampaignRetryTarget = RetryTarget & { step: string; completed: string[] }
type BulkRetryTarget = RetryTarget & { assignmentAt: string; currentAssignments: GraphAssignment[] }

type CampaignTarget = Omit<CampaignPreviewTarget, 'id'> & {
  id: string; targetId: string; campaignId: string; enrollmentId: string
  input: CampaignPreviewInput; status: 'pending' | 'running' | 'waiting' | 'failed' | 'blocked' | 'completed' | 'cancelled' | 'skipped'
  step: 'configure' | 'discover' | 'build' | 'publish' | 'dependencies' | 'rollout'
  checkpoints: Partial<Record<CampaignTarget['step'], {
    status: string; completedAt?: string; jobId?: string; rolloutId?: string; result?: object
  }>>
  committedLocalHash: string; publicationKey: string; updatedAt: string
  error?: string; completedAt?: string
}
type BulkTarget = BulkPreviewTarget & {
  operationId: string; assignmentAt: string; updatedAt: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'blocked' | 'cancelled'
  jobId?: string; error?: string
}
```

`CampaignPreviewInput`, `CampaignPreviewTarget` and `BulkPreviewTarget` use the bodies and
target records described in the preview sections above.
`targetId` is the durable ID. The retry commit returns the same durable target records used
by `GET /api/campaigns/:id/targets` or in `GET /api/msp/bulk` under `targets`, respectively.
On an initial successful commit their statuses are `pending`. On replay the server returns their
current statuses. The plan expires in 15 minutes and is bound to the reviewing actor. The commit
requires every row to be ready and rechecks the exact target set, target revisions and applicable
remote state. An uncertain upload must be reconciled first. Local requeueing is transactional.
Configuration reconciliation of an existing publication can call Graph during the commit.

## App Set binding readiness

`GET /api/app-sets/:id/binding-readiness?tenantIds=alpha&tenantIds=bravo` takes up to 200
customer identifiers. Omit the query to use all visible workspaces. It requires operator or
administrator access. An explicitly requested customer outside the session's scope yields 403
before tenant data or Graph filters are read.

```ts
type Drift = 'current' | 'drifted' | 'not-enrolled' | 'unknown'
type Mapping = {
  key: string; status: 'ready' | 'missing'; ids: string[]
  suggestions: Array<{ id: string; name: string }>
}
type Readiness = {
  appSetId: string; appSetName: string; appSetRevision: number
  customers: Array<{
    tenantId: string; customerName: string; directoryId: string | null
    groupSnapshotComplete: boolean; filterStatus: 'not-needed' | 'ready' | 'unavailable'
    ready: boolean; drift: Drift; libraryUpdateAvailable: boolean
    entries: Array<{
      entryId: string; libraryId: string; name: string
      pinnedRevision: number; libraryHeadRevision: number; libraryUpdateAvailable: boolean
      appliedRevision: number | null; appliedAppSetRevision: number | null; bindingRevision: number
      ready: boolean; drift: Drift; groups: Mapping[]; filters: Mapping[]
    }>
  }>
}
```

A ready binding has IDs saved for the current directory. Available group and filter catalogues
also detect saved IDs that they no longer contain. With an incomplete catalogue, a saved binding
is shown provisionally. Campaign preview and binding save perform live validation.
Suggestions use normalized whole-word name matches from the cached group directory and supported
Intune assignment filters. They are never saved by this GET. Use the existing
`PUT /api/tenants/:tenantId/msp-bindings/:entryId` with `expectedDirectoryId`, `expectedRevision`
and the complete desired mapping, preserving existing unrelated bindings. Revision drift compares
the pinned and applied local baseline. `libraryUpdateAvailable` indicates a newer library head.
Remote Intune compliance uses separate live evidence.

## Onboarding blueprints

These routes require an administrator. Blueprints contain portable ring keys, notification
preferences, and Update health policy overrides. Customer group and filter IDs go into a
customer's preview. Notification destinations and credentials are configured separately.

| Method and path | Body | Response |
| --- | --- | --- |
| `GET /api/onboarding-blueprints` | None | HTTP 200 `Blueprint[]` |
| `POST /api/onboarding-blueprints` | `BlueprintInput` | HTTP 201 `Blueprint` |
| `PUT /api/onboarding-blueprints/:id` | `BlueprintInput & { expectedRevision: number }` | HTTP 200 `Blueprint` |
| `POST /api/tenants/:tenantId/onboarding/preview` | `{ blueprintId: string; groups?: Record<string, string[]>; filters?: Record<string, string> }` | HTTP 200 `OnboardingPlan` |
| `POST /api/tenants/:tenantId/onboarding/commit` | `{ planId: string; revision: string }` | HTTP 200 `OnboardingReceipt` |

```ts
type BlueprintInput = {
  name: string; appSetId: string
  rings?: Array<Omit<Ring, 'groupIds' | 'excludeGroupIds' | 'filter'> & {
    groupKeys?: string[]; excludeGroupKeys?: string[]
    filter?: { key: string; mode: 'include' | 'exclude' }
  }>
  notificationDefaults?: {
    events: string[]; timezone: string
    digest: { enabled: boolean; time: string }
    quietHours: { enabled: boolean; start: string; end: string }
    criticalOverride: boolean
  }
  policyDefaults?: {
    remediation?: {
      mode: 'off' | 'report' | 'repair'; scope: 'targeted' | 'all'; groupIds: []
      schedule: { kind: 'daily'; interval: 1 } | { kind: 'hourly'; interval: number }
    }
    fixWorkflow?: 'off' | 'approve-first' | 'auto-apply'
    contentRefresh?: 'off' | 'approve-first'
  }
}
type Blueprint = BlueprintInput & { id: string; revision: number; updatedAt: string }
type AppSetPin = { id: string; name: string; revision: number }
type OnboardingPlan = {
  id: string; tenantId: string; directoryId: string; actor: string
  blueprintId: string; blueprintRevision: number; appSet: AppSetPin; rings: Ring[] | null
  notificationDefaults: BlueprintInput['notificationDefaults'] | null
  policyDefaults: BlueprintInput['policyDefaults'] | null
  missing: string[]; ready: boolean; expiresAt: string
  stateRevision: string; revision: string; updatedAt: string
}
type OnboardingReceipt = {
  planId: string; tenantId: string; directoryId: string; blueprintId: string
  blueprintRevision: number; appSet: AppSetPin; appliedAt: string
}
```

`Ring` is the existing ring template body item. It carries the direct assignment controls above
with `target: 'groups' | 'allDevices'` (default `groups`), `intent: 'required' | 'available'`,
`name: string`, `delayHours: number` and `requireApproval: boolean`. The supported notification
event identifiers come from the customer Notifications endpoint. Times for notification defaults
use `HH:mm` and the timezone is an IANA name.

The customer must have a tested connection and no deployment profiles or applied blueprint in
that directory. A missing ring binding appears as `groups.<key>` or `filters.<key>`.
Apply ring defaults only if the customer has no ring template. Notification defaults require no
saved configuration for the current directory. Update health defaults require no saved customer overrides.
Commit uses the returned plan's `revision` and revalidates directory, settings, blueprint
revision, App Set revision, and ring mappings. It saves the app set pin to the customer
as `defaultAppSetId` and `defaultAppSetRevision`, plus the onboarding receipt. The pinned
default is available for subsequent reviewed campaign selection. Launch deployments through a
separate reviewed campaign. If supplied, notification defaults are saved disabled until
destinations are configured.

### Entra application registration script

`POST /api/entra-registration-script` accepts
`{ displayName: string; includeEmail?: boolean; deviceActions?: Array<'syncDevice' | 'createDeviceLogCollectionRequest'> }`
and returns HTTP 200 `{ permissions: string[]; script: string }`. Device actions and email
are opt-in. The permission list comes from the registration and device-action checks. The script
resolves Microsoft Graph app role IDs and creates a single-tenant app and service principal. Save
it as a PowerShell script and run it with `-TenantId` set to the intended Entra directory.
An administrator reviews the configured roles and grants admin consent in Entra. Set up credentials
separately.

## Device lookup and actions

`GET /api/tenants/:tenantId/device-lookup?deviceId=<uuid>` or
`GET /api/tenants/:tenantId/device-lookup?name=<exact-device-name>` accepts exactly one selector.
Any console viewer with customer access can read the results. The managed device name match
is case-insensitive. With multiple matches, HTTP 200 returns `{ tenantId, directoryRevision,
matches: Device[] }`. Repeat the lookup using the selected ID.

```ts
type Device = { id: string; name: string; operatingSystem: string | null; lastSyncDateTime: string | null }
type DeviceInstallStatusRow = {
  schemaVersion: number; tenantId: string; appId: string
  recordId: string | null; deviceId: string | null; deviceName: string | null
  userId: string | null; userName: string | null; userPrincipalName: string | null; subjectKey: string
  state: string; rawState: string | null; rawReportState: string | null; detail: string | null
  errorCode: number | null; errorHex: string | null; reportedAt: string | null; collectedAt: string
  reportedVersion: string | null; installedVersion: string | null; requiredVersion: string | null
  assignment: string; applicability: string; attemptedInstallation: boolean | null
  confirmedInstallation: boolean; source: string; conflicting?: boolean
  freshness: 'fresh' | 'stale' | 'unknown'; waiting?: true
}
type RemediationEvidence = {
  id: string; tenantId: string; directoryId: string; managedDeviceId: string
  azureADDeviceId: string | null; deviceName: string | null
  detectionState: string; remediationState: string
  lastStateUpdateAt: string | null; markersAt: string | null; collectedAt: string; updatedAt: string
  firstFailedAt: string | null; recoveredAt: string | null
  markers: Array<{
    markerId: string; state: 'failed' | 'ok'; phase: 'install' | 'verify'; version: string
    attempts: number; exitCode: number; lastAttemptAt: string | null; lastSuccessAt: string | null
  }>
  env: { ime: 'running' | 'stopped' | 'absent'; gb: number } | null
  re: { n: number; l: string; rb?: 1 } | null
  history: Array<{ at: string; states: Record<string, 'failed' | 'ok' | 'waiting'>; reevalAt: string | null }>
  outcomes: Record<string, { attemptedAt?: string; recoveredAt?: string }>
}
type DeviceLookup = {
  tenantId: string; directoryRevision: string; device: Device
  appOutcomes: Array<{
    appId: string; name: string; version: string | null; collectedAt: string; complete: boolean
    rows: DeviceInstallStatusRow[]
    waiting: { since: string | null; durationMs: number | null; evidenceAt: string | null; reason: string | null } | null
  }>
  remediationEvidence: RemediationEvidence | null
  software: {
    available: boolean; error: string | null
    items: Array<{ id: string; name: string; version: string | null; publisher: string | null; platform: string | null }>
  }
}
```

`DeviceInstallStatusRow` is the existing normalized reporting row, with `state`, `detail`,
`errorCode`, `errorHex`, `reportedAt`, `reportedVersion`, `installedVersion`,
`requiredVersion`, `freshness` and optional `waiting` alongside the device/user identifiers and
collection metadata. `RemediationEvidence` is the current directory's saved managed-device record
with marker timestamps, `markers`, `history`, `outcomes`, and agent and re-evaluation evidence.
Outcomes use the latest stored device-report snapshot for each app that reported this device.
Waiting duration starts at the stored continuous waiting observation when available. Reasons are
reported only when a known code can be associated with the device/app evidence.
Discovered software comes from Intune's device inventory and can lag endpoint state. A software
inventory error leaves the reporting and remediation results available.

`POST /api/tenants/:tenantId/device-lookup/:deviceId/actions` requires customer operator access,
a customer connection token with the matching application permission, and valid CSRF. Send
`{ action: 'syncDevice' | 'createDeviceLogCollectionRequest', directoryRevision: string,
confirmDeviceId: string }`. Use the single-device lookup's revision, and require the operator to
confirm its exact managed device ID. A successful request returns HTTP 202 with
`{ accepted: true, action, deviceId, requestId: string | null }`. Acceptance records submission
to Intune. Sync and predefined log collection complete asynchronously.
[Microsoft Graph device sync](https://learn.microsoft.com/en-us/graph/api/intune-devices-manageddevice-syncdevice?view=graph-rest-1.0) ·
[Microsoft Graph log collection](https://learn.microsoft.com/en-us/graph/api/intune-devices-manageddevice-createdevicelogcollectionrequest?view=graph-rest-1.0)
