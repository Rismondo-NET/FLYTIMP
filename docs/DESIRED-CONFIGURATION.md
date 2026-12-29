# FLYTIMP · Desired configuration and drift reconciliation

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Open a customer's **Applications → Intune apps**, expand an application's **More** menu, then choose **Desired configuration**. **Check current Intune state** creates a read-only snapshot. Viewers can inspect; operators can review changes only in their permitted customers. Missing publications have an **Inspect missing deployment** action. No reconciliation schedule is enabled implicitly.

Each field shows its desired value, live value, ownership/source, collection time and shared revision where available. Resource details include assignment group IDs. Eligible device counts are reported unavailable: an assignment or filter alone does not prove endpoint eligibility. Unavailable permissions and missing apps remain explicit; collection does not invent empty state or recreate an app.

Supported fields include installer restart/uninstall/return-code policies, supported assignment targets and filters, notification/delivery/timing/restart settings, child dependencies, categories, scope tags, ESP selected-app membership and versioned shared profile customer overrides. Unknown assignment settings and relationship types stay outside managed ownership. Existing live settings are not claimed during inspection.

Desired values come from the versioned shared recipe plus customer override paths, customer Intune configuration bindings, successful assignment/ring provenance and completed shared campaign dependencies. Old assignments without an original assignment timestamp remain unowned until explicitly adopted; fresh jobs persist their initial date so retries preserve deadlines. Existing customer bindings remain directory-bound. Snapshot records preserve immutable collected evidence and never mutate a shared baseline. Graph’s default filter and assignment settings compare the same as omitted values. An ESP that blocks on all apps, or a change that would remove the last selected app, requires an edit in Intune.

Choose an action per field and give a reason:

- **Adopt live as customer choice** records current configuration as customer-owned intent. Shared recipe baselines remain unchanged; adopted profile overrides do not advance build, publish or rollout status.
- **Restore desired** changes only the reviewed field. Profile changes use the same known-EXE preflight as normal recipe saves and builds.
- **Leave unmanaged** releases ownership and leaves the actual value unchanged.

The review page shows exact before/after values. Starting it creates durable queued/running/completed steps with actor and reason audit records. A review expires after 15 minutes. Expired unstarted reviews stop owning their profile automatically. A partial or uncertain remote write retains ownership even after expiry: inspect what succeeded, then explicitly cancel the remaining plan and create a fresh review if necessary. Cancellation does not roll back completed steps. Before the execution lease expires, another scoped operator can resume a partial console plan. The response exposes both expiry timestamps and records the resuming operator while preserving the original review actor. Resuming reconciles accepted writes without repeating them.

The service checks customer directory, desired revision, app content version, remote normalized fields, plan expiry, cancellation and automation credential guard before changes and after asynchronous work. A competing edit stops remaining steps. Categories, other scope tags, other ESP apps, unrelated dependencies and supersedence remain intact. Dependencies reuse existing cycle checks and optimistic relationship revisions. `If-Match` is sent where Graph supplies an ETag. Graph's `updateRelationships` operation does not offer a conditional replacement contract; another remote client can still race the final read/write interval. Post-write collection detects discrepancies and stops the plan; this is not a distributed transaction with Intune.

The application permission requirements are the existing ones for those resources: mobile-app reads/writes, configuration reads for filters, service-configuration permissions for ESP and RBAC reads for scope tags. Collection reports each unavailable resource independently. App/relationship/ESP/scope-tag calls use Graph beta where the underlying integrations require it. Microsoft documents the [mobile app properties and relationships](https://learn.microsoft.com/en-us/graph/api/resources/intune-apps-mobileapp?view=graph-rest-beta) and [Win32 assignment settings](https://learn.microsoft.com/en-us/graph/api/resources/intune-apps-win32lobappassignmentsettings?view=graph-rest-1.0). References checked 12 September 2026.

Persistence uses additive `desiredSnapshot`, `desiredConfiguration` and `desiredPlan` record kinds in the existing SQLite store; no destructive migration or default policy rewrite is needed. Include customer desired configuration in backup/integrity snapshots and active queued/running/partial plans in VM deployment preflight. Whole customer rebind/deletion and competing lifecycle operations honor plan ownership. Raw Graph collections remain server-side; the browser receives normalized fields and collection availability.

Portable automation uses the real `exportPortable` and `previewPortable` methods. Exports replace tenant-local resources and potentially private profile values with explicit references. Imports validate customer mappings, preserve a reviewed snapshot/revision and change desired intent only. A separate reconciliation review is needed to change Intune. The automation API supplies its own credential revocation/expiry guard through the service's synchronous `beforeWrite(plan)` seam, which reaches every Graph mutation attempt after token acquisition.

Live Graph behavior depends on tenant permissions and the documented service contracts.

## Resume and expiry API

Open **Reconciliation history** to see when review and execution expire and who last resumed the plan. Before the execution expiry, a scoped operator can choose **Resume reviewed plan** on a partial console plan.

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

- `POST /desired-plans/:id/start` still accepts `{revision}` and returns the desired plan. A scoped second operator can resume an unexpired partial console plan under the same checks. The response keeps the original `actor` and includes `resumedBy` and `resumedAt` for a resume. `GET /deployments/:appId/desired` returns `plans[].expiresAt` and `plans[].executionExpiresAt` as ISO timestamps or `null`. Resuming keeps the original execution expiry. Automation plans retain their separate identity binding.
