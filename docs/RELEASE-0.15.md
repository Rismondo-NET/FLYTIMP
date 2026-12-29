# Version 0.15 — desired configuration, automation API and customer reports

0.15.0 · 12 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release preserves 0.14, its UX changes, and the September 12 recipe preflight, Adobe variant and native MSI uninstall corrections.

- **Desired configuration:** versioned customer intent, read-only drift snapshots, field/resource ownership, reviewed adopt/restore/unmanaged choices, original assignment deadlines and durable reconciliation. Competing edits, expiry, cancellation and directory changes stop writes. Unrelated assignments, dependencies, categories, scope tags and ESP members are preserved. See [desired configuration](DESIRED-CONFIGURATION.md).
- **Automation API:** customer/action-scoped expiring credentials, revocation, rate limits, OpenAPI/JSON schemas, portable JSON/YAML profiles, a CLI and durable reviewed import jobs. Private scripts, URLs and arguments use explicit bindings. Profile and portable desired imports change local configuration; remote reconciliation requires a separate reviewed plan. See [automation API](AUTOMATION-API.md).
- **Customer reports:** patch-age targets, accountable expiring exclusions, sanitized immutable HTML/PDF/CSV snapshots, optional scheduled delivery, and restricted customer portal viewers. The denominator is observed device/app pairs; eligibility and missing evidence remain unknown. See [customer reports](CUSTOMER-REPORTS.md).

Review corrections include exact transport authorization after token/DNS waits, report expiry/removal checks after PDF rendering, profile preflight and campaign ownership checks before automation commits, and release of unused expired desired-plan locks while uncertain writes retain ownership.

Delayed desired-configuration responses now check that the original dialog and customer are still active before rendering. A failed initial read displays a retry action. Closing a dialog while loading, reviewing, starting or cancelling a plan does not reopen it when the request finishes.

This release does not certify full product parity. Native ARM64 endpoint evidence and maintained catalogue coverage remain separate requirements. No feature is automatically enabled by upgrading.

Graph operations using beta remain documented. Relationship replacement has a residual remote read/write race where Graph offers no conditional update. Report age is earliest retained observation of the required version, not vendor release or vulnerability age; no vulnerability feed is inferred. Scheduled notifications remain off until explicitly configured.

Managed-device reads require `DeviceManagementManagedDevices.Read.All`. The CLI’s default fetch transport was not tested.

Report checks do not establish device outcomes, automation writes, scheduled email delivery or PDF appearance. Reusing an import execution key returns the same completed job.
