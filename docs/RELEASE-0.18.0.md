# Package Factory Console 0.18.0

13 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

## Deployment workflow

Catalogue entries and saved applications now offer **Deploy to Intune**. Complete catalogue recipes go directly to deployment choices; recipes missing installation, uninstall or detection settings still open the configuration editor. Operators choose Required, Available in Company Portal, Update existing installations, or Upload only, then review the targets and start.

The server checkpoints source discovery, package build/reuse, verified upload/reuse, and assignments. Closing the dialog does not abandon the operation. Job history contains the workflow and its individual tasks. Failures retain completed work; resumption does not automatically repeat uncertain uploads. A normal complete recipe with one group takes approximately 6–8 clicks including catalogue search focus, instead of the previous approximately 17-click assignment journey. Typing, waits and exceptional recipe configuration are excluded.

Future-version behavior is explicit: keep current automation, manual updates, automatically build/upload without assignment, or automatically use the selected targets. Saved targets create Required assignments on update-only apps. Later edits made directly in Intune are not copied into this saved policy. Changed or disabled policies block queued automatic assignments. Existing automatic ring behavior remains available.

## Assignment and operational screens

- **All Users** is supported through Graph's native `allLicensedUsersAssignmentTarget`, including Required, Available and Uninstall. It was previously omitted from the local schema and selector. All Devices still rejects Available intent. Exclusions, filters, existing targets and customer boundaries are preserved. Desired-configuration tracking recognizes All Users separately from All Devices.
- Deployments has search, assignment and management filters, sorting, pagination, explicit unknown assignment state, and a direct Assign action.
- Job history has status shortcuts, task/time filters, durations, workflow checkpoints, and live refresh when outcomes change. The jobs tray expands only when requested and is hidden while viewing job history.
- Upload recovery can locate the exact publication marker and verify committed content. Zero or multiple matches stop for review; no replacement upload is created.
- Customer switching disables stale controls and discards late responses from the previous customer.

## Compatibility

Build fingerprints, artifact integrity checks, publication readiness policies, Graph verification, duplicate protection and existing assignments remain in effect. The 0.17.7 upload culture fix is retained. Packaging PowerShell sources are unchanged, so this UI/orchestration release does not itself invalidate existing packages.

Packaging and Intune were simulated for the guided deployment workflow.
