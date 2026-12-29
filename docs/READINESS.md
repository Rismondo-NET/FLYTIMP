# FLYTIMP · Recipe and build readiness

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Readiness describes specific inputs. The full Evergreen/WinGet catalogue remains a source index, not a validated application catalogue. **Curated applications** links Chrome, 7-Zip, Firefox, VS Code and Greenshot to their existing catalogue records and maintained starter/override defaults. Inspect uses the existing variant/enrollment flow; upgrading does not modify customer recipes.

## States

| State | Meaning |
| --- | --- |
| Not discovered | No current installer variant recorded. |
| Source discovered | Discovery recorded a variant and timestamp; recipe fields may be incomplete. |
| Recipe complete | Parsed recipe and variant have required structural fields. MSI metadata and script syntax still need build checks; this is not a behavioral test. |
| Package built | A build record exists. Old builds retain this historical level even with missing provenance or removed files. |
| Endpoint lifecycle tested | The exact build has passing endpoint evidence for clean install, upgrade, uninstall, detection, and update applicability with absent, older, equal and newer versions. This describes the recorded test environments, not every OS or every scenario. |

Repair, running-app, reboot, desktop-shortcut and signed-execution scenarios are shown separately and never inferred. Update applicability passes mean only older installed versions qualify; absence, equal and newer versions must not qualify. A successful build never acquires an endpoint label automatically.

Open **Applications → Packages & jobs → Readiness & evidence** for scenarios, timestamps, history, invalidation reasons and exact identity. **Applications** shows recipe readiness and flags builds needing evidence review. The latest endpoint observation by test timestamp controls each scenario; a later failed, blocked or not-tested result removes a pass. Simulated/local checks cannot satisfy endpoint requirements; all observations remain visible.

Administrators and customer-scoped operators can attach scenario results with original test timestamps, environment/OS/execution context, observed behavior and optional text logs (200 KB in the UI). Choose `simulated`, `local`, or `endpoint` honestly. Submissions are authenticated attestations; the console does not independently prove human test execution. Actor, receipt time, complete identity and the SHA256 of attached UTF-8 text are recorded. Logs and filenames are untrusted text, never executed or fetched. Avoid secrets in evidence: these are customer-scoped audit records, not a credential vault.

## Identity and invalidation

The identity binds installer SHA256 (archive SHA256 for ZIP), payload installer SHA256, package SHA256, architecture/version, recipe content revision, effective profile revision, build/runtime fingerprint, final generated script/config hashes, actual PowerShell version/runtime lock and signing result/configuration. Script hashes are recorded after signing. Existing package and signature checks remain enforced.

Revisions are SHA256 content revisions. Profile display names are metadata; effective settings, hooks, shortcut configuration and signing are material. Readiness uses the existing `buildKey` and deployment profile `effectiveSettings` APIs. Source/version/hash, recipe, effective settings, runtime, script or signing changes prevent old evidence approving the changed package. Reverting to identical inputs can make matching evidence current again. Different package bytes always need matching evidence.

Build snapshots stay immutable. Invalidation is computed against current recipe/profile/source/runtime inputs on reads and publication checks. Package and final script files are rehashed on evidence attachment, validation-request export and before gated uploads. Removed artifacts retain history but cannot qualify. Legacy builds missing runtime/script provenance require rebuilding; migrations do not invent hashes or promote levels.

Package reuse shares verified bytes only. Each customer has independent evidence records. Matching hashes and shared recipe-library access do not grant access to another customer's private evidence. An administrator may explicitly **Share this evidence**, specify the target customer and identical target build, and record a reason. This copies the complete report/log, retaining original level, timestamp and source actor. Both audit trails record the disclosure. Shared copies remain in recipient history.

## Publication policy and overrides

Administrators configure **Settings → Publication validation** per customer. It defaults off for new and existing customers. Upgrades change no subscriptions, assignments or customer settings. Enabled policies require selected scenarios to have passing endpoint evidence for the exact build. Checks run before queueing and in the worker for manual, scheduled and campaign uploads, including after asynchronous inventory checks. Publication records retain the policy revision and scenario evidence IDs.

Missing/failed scenarios block before upload with `uploadAttempted: false`. After attaching evidence, request publication again. Existing duplicate prevention, update-only eligibility, signing and committed-content verification still apply. Already-attempted uploads use the existing reconciliation workflow; reconciling an existing app is recovery, not a new validation claim. Policies do not retroactively remove published apps or assignments.

For an exception, an administrator records a scoped override in the build readiness dialog, with a reason of at least ten characters. Paste its ID into the publication form. It applies to one customer, exact build, policy/evidence decision, installation/update purpose and publication key. Input/policy changes invalidate it. Overrides cannot bypass changed/unknown provenance, file integrity, signing, update-only eligibility or duplicate/reconciliation checks. They never change scenario results or endpoint labels.

## Historical records and VM validation

The console imports historical build reports from `catalog/curated.json` into separate `curated` records. They retain the original evidence level and date precision. Build results, simulated removal and partial detector observations lack complete revision binding and cannot approve current builds. Maintained defaults are read from existing `catalog/recipes.json` and `catalog/overrides.json` and given a content revision. The initial import leaves existing observations unchanged.

The UI can import an exact-build JSON result using the contract below, preserving `level`, `identityDigest` and `testedAt` and setting `origin: "historical"`. Unbound reports cannot become qualifying results. A simulated import never automatically becomes an endpoint result.

The runner integration is a contract, not a VM execution service:

1. Authenticate with an existing scoped operator account and the normal session/CSRF flow. There is no anonymous webhook or new credential type.
2. `GET /api/tenants/:tenantId/builds/:id/validation-request` rehashes artifacts and returns schema version 1, exact identity, scenarios and scoped package download URL. Independently verify hashes on an isolated endpoint before execution.
3. `POST /api/tenants/:tenantId/builds/:id/validation-runs` with `{}` creates an `awaiting-results` correlation record. No installer job is started.
4. `POST /api/tenants/:tenantId/validation-runs/:runId/results` appends one scenario result. Manual attachment uses `POST /api/tenants/:tenantId/builds/:id/evidence`. Foreign customer runs and mismatched digests are rejected. Receipt actor/time are server-assigned.

```json
{
  "identityDigest": "<64-character digest from validation request>",
  "scenario": "clean-install",
  "result": "passed",
  "level": "endpoint",
  "testedAt": "2026-09-11T10:00:00Z",
  "environment": "Isolated VM, Windows build, architecture, SYSTEM context",
  "notes": "Actual exit code, detection result and limitations",
  "attachment": {"name": "install.log", "text": "Sanitized log"},
  "origin": "manual"
}
```

Results: `passed`, `failed`, `blocked`, `not-tested`. Levels: `simulated`, `local`, `endpoint`. Timestamps need an ISO timezone and cannot be future-dated. The strict schema rejects extra fields such as actor/tenant/build IDs. Attachments are optional. Preserve the original validation level when importing.

## Setup and verification

The repeatable `readiness-v1` transaction seeds only missing curated records and a migration marker. Evidence, policy, overrides and run requests use tenant-scoped kinds in existing SQLite storage. Include them in the normal protected-data backup. No new service, permission, certificate or secret is needed for the API/UI. New builds need the existing pinned packaging runtime. Actual endpoint validation needs disposable Windows lab VMs; signing tests additionally need a trusted signing certificate and timestamp service. Intune delivery tests need a test tenant and enrolled devices.

Official references checked 11 September 2026: [Microsoft Win32 app rules](https://learn.microsoft.com/en-us/intune/app-management/deployment/add-win32), [msiexec](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/msiexec), [PSADT 4.1 structure](https://psappdeploytoolkit.com/docs/4.1.x/deployment-concepts/deployment-structure), [Mozilla MSI behavior](https://firefox-source-docs.mozilla.org/browser/installer/windows/installer/MSI.html), [Chrome deployment testing](https://support.google.com/chrome/a/answer/7650247?hl=en), [7-Zip FAQ](https://7-zip.org/faq.html), [VS Code setup](https://code.visualstudio.com/docs/setup/windows), [Greenshot source](https://github.com/greenshot/greenshot), [Inno switches](https://jrsoftware.org/ishelp/topic_setupcmdline.htm). No Graph API was added. Existing IntuneWin32App upload and [install summary](https://learn.microsoft.com/en-us/graph/api/intune-apps-mobileappinstallsummary-get?view=graph-rest-beta) dependencies include **Graph beta**. App-wide install summaries never substitute for scenario evidence.

## Active publication overrides API

Routes are relative to `/api/tenants/:tenantId` unless written with `/api`. Customer routes require access to the selected workspace. Writes also require a console operator or administrator and a valid CSRF token.

- `GET /builds/:id/validation-overrides?purpose=install|update` returns `{overrides: [{id, buildId, updatesOnly, reason, createdAt}]}` for the selected build and optional purpose. The list includes unclaimed overrides matching the current blocked readiness decision. Operators may use them in the existing delivery request's `overrideId`. Creating an override retains its administrator requirement.
