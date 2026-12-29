# FLYTIMP risk insight

[Documentation home](README.md) · [Device reporting](DEVICE-REPORTING.md) · [Installed software](SOFTWARE-DISCOVERY.md)

Open **Devices & reports → Risk insight** to review what configured public feeds report about versions currently deployed for the selected customer. The view combines deployed-version evidence with reviewed product identities. Source discovery of a newer package is displayed separately; it does not establish which version a device has.

## Current and previous versions

By default, Risk insight lists **currently deployed versions** so administrators triage what is active now:

- On each managed deployment line (`recipeId` and Install vs Update `updatesOnly` purpose), the current copy is the newest live Intune publication holding assignments (not simply the newest uploaded draft). If two copies on a line both hold confirmed live Intune assignments during a staged rollout, both stay current until handover retires the older copy. When no copy on a line holds assignments yet, the newest live copy is shown.
- Versions reported in the latest **Installed software** inventory always remain current because endpoints are still running them, even after their Intune package has been superseded or removed.
- Superseded unassigned versions that are still present in Intune are hidden by default and can be inspected with the **Show previous versions** checkbox. Previous-version rows are labeled clearly and do not offer active remediation workflows.
- Versions that are no longer published or have been cleaned up by policy (`deletedAt`, `appRemoval`, `obsoleteCopy`, pending/failed configuration, or confirmed absent across two trusted Intune app lists taken at least 24 hours apart) stay hidden in both scopes. A newer observation of the app in Intune clears a confirmed absence. An app with no saved report, schedule, or retention record is also hidden while it is missing from a fresh, trusted Intune app list.

Customer reports, MSP fleet risk boards, Home attention items and `risk.finding` notifications follow the same current-version scope.

## Configure feeds and product identities

Risk feeds start **off**. A platform administrator can enable refresh, choose an interval (24 hours by default, supported range 6–336 hours) and optionally supply an NVD API key. The server queries CISA's Known Exploited Vulnerabilities feed, the NVD CVE API and endoflife.date support-cycle data. Requests contain product/CPE identities, rather than customer names, tenant IDs or device data.

Use **Review mapping** for an unsupported or ambiguous product. Maintained identities come from the risk catalogue; reviewed customer mappings remain directory scoped and take precedence over installation-wide overrides managed by MSP operators. An identity can supply an NVD product CPE, CISA vendor/product names and a support-cycle product name. The console binds the reviewed revision and destination; a changed mapping or directory needs a new review. Names alone do not prove a match.

## Read a finding

| Evidence | Meaning |
| --- | --- |
| NVD CVE match | A vulnerability's supported product/version range matches the observed deployed version |
| NVD matched range ends before a version | All applicable ranges for this CVE share that exclusive upper boundary. Verify the fixed version with the vendor before deployment |
| Exploited vulnerability | A CISA entry also matches the assessed version through complete NVD/CPE evidence |
| CISA federal due date | The earliest due date among matched CISA entries. These obligations apply to US federal agencies. Overdue starts after the listed date |
| CISA product context | CISA lists the product, but missing version assessment prevents a version-specific exploitation conclusion |
| Support ended / ending | The mapped release cycle and observed version match the configured support feed |
| Newer source release | Discovery offers another version; it is separate from installed-version evidence |
| Not assessed / assessment incomplete | A usable product identity, deployed version or complete fresh feed is missing |
| Nothing reported | The available assessment has no reported finding; this is not proof that the application has no vulnerability |

Inspect the source of the deployed version and the feed timestamps/errors before prioritizing work. Partial, failed or stale feeds leave assessment incomplete. The server keeps the previous complete feed after a failed refresh rather than replacing it with an incomplete result. Unknown deployed versions cannot be assessed from the latest available source version.

### CVEs without a version range

NVD lists some old CVEs against a product without naming a version. They match every release, so no update can clear them. Once such a CVE is more than 365 days old, it stays listed on the finding but no longer raises its priority to a warning. Exploited CVEs, support dates and CVEs with a version range are not affected.

### When a finding becomes an alert

The Risk page lists every finding. Home and the product risk notification leave out findings that automatic updates are already resolving:

| Situation | Alert |
| --- | --- |
| An exploited vulnerability, or a rollout ring awaiting approval | Always |
| Automatic updates are off, paused or do not upload, cover no deployment, or the source has an unresolved issue, even a dismissed one | Always |
| The deployed version is the newest one the source offers | When its version line is out of support, or when a matching CVE with a CVSS score of 7 or higher, published more than 14 days ago, covers a version range that ends above it: the source then lags behind the vendor |
| The newer version is still being built, published or assigned | No. The [automatic-update watchdog](MANAGEMENT-AND-UPDATES.md#jobs-and-recipes) reports a stall, and the finding then alerts too |
| The newer version is assigned, a complete, current software inventory does not contain the older one, and complete Intune reports for the older apps show no device with it installed | No |
| The newer version is assigned and a device still reports the older one, or this evidence is missing | After 14 days, counted from the publication of the first newer version, not from its assignment |

A software inventory is current for its collection interval plus two days, and for at least three days. The Intune report is the last one collected, whatever its age: collection stops once a package is replaced. The last case usually means that a device is offline or that its copy does not accept the package.

## Use the result

Start with **Act now** to isolate critical findings. The other triage controls narrow the view to exploited versions, versions out of support, incomplete assessments or products that need a mapping. The counts cover current versions, and a version can appear under multiple signals. Use the filters to search by application, publisher, version or CVE, select an evidence source, and sort by priority, device count, highest CVSS or application name.

Select an application name to review evidence for that observed version. The evidence view includes the mapping source, Installed software collection time and release-cycle information when available. It labels incomplete and capped evidence and links other observations of the same version under the same profile. Device counts across observations can overlap. **Known risk** on the application page shows the highest-priority current observation and calls out other affected versions.

**Show previous versions** adds a separate group of superseded copies still in Intune. **Export CSV** downloads the findings currently shown, in the chosen sort order and scope. Mapping coverage has its own list, ordered by highest observed per-version device count. **Feed details** shows the last successful read for each feed and includes feed administration actions for authorized operators.

Each finding has at most one visible remediation action, with secondary actions in its row menu. **Approve pending ring** is available when a due rollout ring is awaiting approval. **Prepare update** reviews a newer package build. You can also publish an exact build after reviewing it or configure a profile for an inventory finding. MSP operators can preview an emergency campaign from an application set using the standard target selection and progress view.

**Installation-wide mappings** is available to MSP operators. Customer-specific overrides take precedence. Select the observed product, review the feed identity, and confirm the change.

Investigate the finding, check the vendor's affected and fixed versions, and validate the replacement package. The [Risk remediation API](#remediation) uses the existing reviewed build, publication, ring approval, recipe and MSP campaign flows. Assignment gates and delays continue to apply. Where notifications are enabled, select the product risk event to receive a deduplicated alert.

Customer patch-age targets and exclusions have their own report semantics. They do not resolve CVEs. Use [Customer reports](CUSTOMER-REPORTS.md) for service evidence and [Deployment investigation](DEPLOYMENT-TROUBLESHOOTING.md) for application/device troubleshooting.

## Risk API

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

- `GET /risk` returns currently deployed versions in `findings` by default (pass `?includePrevious=1` to include superseded versions still in Intune directly in `findings`) and adds `previousFindings`, `previousCount`, and current-version `summary` counts. Each finding includes `id` (an opaque product/version key scoped to the customer and directory), `deviceCount` (a number from installed software inventory or `null`), `current`, `superseded`, `versionStatus` (`"current"` or `"previous"`), `assigned` (`true`, `false`, or `null`), `mappingSource`, `cveCount` (the total applicable CVE count even when `cves` is capped at 20), `maxCvss`, `incompleteReasons` (`missing-version`, `kev-stale`, `nvd-incomplete`, `nvd-stale`, `eol-stale`), and `pendingRingApprovals`. Entries in `products` add current-version `deviceCount` (maximum per version, never summed across overlapping versions), `versions`, and `sources`. Rows sort by current status, then severity, then observed device count descending, then application. Counts for different versions can overlap.

Findings also include `softwareObservedAt` and `softwareInventoryStale` (more than 24 hours since the Installed software collection), `kevFederalDue` (earliest matched federal date and overdue status), and an optional `cves[].affectedBefore` exclusive NVD upper boundary. These fields describe the evidence and do not determine severity.

The finding’s `recipeId` can identify a managed profile for a different installed version of the same product. Intune inventory uses the customer’s publication or deployment link even when the display name differs from the profile’s application name. An unmapped display name uses the bound profile’s risk identity when available and keeps its observed name and version. A finding using this fallback reports `mappingSource: "profile"`. Its product entry keeps `mappingSource: null` and `mappingUpdatedAt: null` so an operator can create a mapping for the display name. Other explicit profile IDs must match the product in the same customer. Inferred matches check the exact product identity, then the maintained catalogue identity, preferring the default profile and breaking ties by profile ID.

- `GET /api/risk/mappings` and `PUT /api/risk/mappings` are installation-wide and require MSP access. Both return `{choices: [{id, label, cpe?, eol?, kev?}], overrides: [{key, identity, updatedAt}]}`. PUT accepts `{key, identity, expectedUpdatedAt, confirm: true}`. An identity is `{label, cpe?, eol?, kev?}`, where each `kev` entry is a `[vendor, product]` pair. Use `identity: null` to remove an override and `expectedUpdatedAt: null` to create one. Customer mappings take precedence over global mappings, followed by the catalogue. On the existing customer PUT `/risk/mapping`, `expectedDirectoryId` remains required. In a customer view, a product using an inherited global override reports `mappingSource: "global"` and a null `mappingUpdatedAt` for creating a customer override.

### Remediation

Send `POST /risk/findings/:id/remediation` with one of the following bodies. The finding must still exist in the selected customer with a severity. An unavailable or foreign finding returns 404. Start each action with its review request.

| Request body | Review or result |
| --- | --- |
| `{action: "update-now"}` | 200 `{action, preview}`. The existing rebuild preview describes the linked profile and latest discovered version. |
| `{action: "update-now", revision}` | 202 existing build or discovery job. Use the preview's 64-character `revision`. |
| `{action: "update-now", publication: {buildId, updatesOnly, confirm: true, overrideId?, allowDuplicate?}}` | 202 existing publication job or 200 a reused publication with `reused: true`. Present the standard publication review for the exact build of the current discovered version. The same duplicate, readiness, override, and lifecycle checks apply. |
| `{action: "accelerate-ring"}` | 200 `{action, choices: [{rolloutId, version, index, ring, expectedUpdatedAt}]}`. Choices are due, pending approvals for a newer publication of the same profile. `ring` is the existing rollout-ring record, including targeting. |
| `{action: "accelerate-ring", approval: {rolloutId, index, expectedUpdatedAt}}` | 200 existing rollout record after the normal approval action. Its current stage, targets, delay and health gates still control assignment. |
| `{action: "onboard"}` | 200 `{action, application, publisher}` for an unlinked finding. Select and review a source for that product using the existing recipe workflow. |
| `{action: "onboard", recipe}` | 201 the created recipe or 200 the existing recipe with `reused: true`. `recipe` has the existing recipe-create shape accepted by `POST /recipes`, including optional `dependencyPolicy`. Product name and publisher must match the finding. The ordinary recipe gates and discovery apply. |
| `{action: "emergency-msp-campaign"}` | 200 `{action, customerId}`. Requires MSP access. |
| `{action: "emergency-msp-campaign", campaign}` | 200 the standard campaign preview. Use the same `campaign` body as `POST /api/campaigns/preview`, including the finding's customer in `tenantIds`. Submit the resulting plan to `POST /api/campaigns` through the normal MSP review flow. |

The campaign preview body is `{appSetId, tenantIds, stage, overwrite?, replacePaths?, overrideReason?, updatesOnly?, automation?, assignmentMode?}`. Stages are `configure`, `build`, `publish`, and `rollout`. Automation values are `manual`, `build`, and `publish`. Assignment modes are `none` and `rings`. The preview returns the existing `{id, planId, actor, input, appSetId, appSetName, appSetRevision, appSetDigest, targets, revision, expiresAt, createdAt, updatedAt, valid, ready}`. Review the targets and their errors before sending `{planId, revision, operationKey, targetIds}` to `POST /api/campaigns`. The normal campaign commit validates the reviewed plan and permissions again.
