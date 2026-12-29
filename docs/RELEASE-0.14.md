# Version 0.14 — MSP delivery, health gates and investigations

0.14.0 · 12 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release preserves the 0.13 VM validation, ARM64 packaging, reporting and retention behavior. Full parity remains unverified.

## Behavior

- **MSP application sets:** immutable shared revisions, pinned entries and named customer profiles; private uploaded content stays bound to its customer. Reviewed plans expose missing mappings and preserve customer overrides. Durable per-target checkpoints distinguish configuration, build, publication and rollout completion. Existing customer deployments support reviewed bulk assignment and recovery of incomplete targets. See [MSP management](MSP.md).
- **Health gates:** disabled by default, with supported static device populations frozen before assignment. Promotion checks exact-version device outcomes, sample size, coverage, failure rate, freshness and observation duration. Delays and manual approvals remain independent. Maintenance windows, blackout dates and temporary reasoned exceptions are supported. Unsupported populations block automation. See [health gates](HEALTH-GATES.md).
- **Investigations:** device history links to source-backed observations, hypotheses and evidence gaps. Current Intune configuration reads and bounded, expiring offline support observations help diagnose issues without guessing endpoint state. See [troubleshooting](DEPLOYMENT-TROUBLESHOOTING.md).
- **Interface:** settings categories, keyboard navigation, compact operational guidance, consistent table actions, visible loader errors and retry controls. Existing customer, direct assignment and ring editors are preserved.

## Review corrections

Graph write guards run after token acquisition and before every throttling retry. Duplicate assignment identities block reconciliation. Campaign cancellation cannot be undone by late responses; routine scheduler bookkeeping does not invalidate a reviewed configuration. Health populations follow actual transition assignments and app-wide exclusions are established before health-gated inclusions. Partial ring retries retain original assignment deadlines.

Concurrent campaign commits now recheck profile exclusivity, lifecycle locks and review expiry inside their final transaction. Bulk commit and resume also recheck expiry after asynchronous validation. A health permit binds one exact telemetry snapshot across every population read; new telemetry invalidates that evaluation and any previous permit.

The release preserves the September 12 recipe preflight and installer-trust updates, and the native MSI uninstall correction using PSADT's ProductCode parameter. Existing customer packages, repaired publications and endpoint evidence are retained.

Native endpoint behavior and populated live Intune reports still need verification. No health policy or other automation is enabled by upgrading. Missing permissions produce unavailable evidence or blocked progression. Dynamic groups, user groups and assignment filters are not approximated as eligible health populations.

Live publication, assignment, deletion and notification delivery were not tested.
