# Version 0.11.0 — 11 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release adds shared application locks and preserves the 0.10.1 Nextcloud signer, desktop shortcut, MSI version and UTF-8 worker fixes.

- [Version transitions](VERSION-TRANSITIONS.md): reviewed source/target plans, exact assignment settings, staged promotion, incoming/outgoing dependency migration, durable step journals and default-off per-profile automation.
- [Retention and recovery](RETENTION-RECOVERY.md): protected versions, reference-aware cleanup approvals, resumable jobs, assignment snapshots and restore, pause controls and tested manual endpoint repair scheduling.
- [Notifications](NOTIFICATIONS.md): encrypted customer destinations, Graph email, HTTPS/Teams/Slack adapters, durable outbox and retries, operational events, daily digests and quiet hours. Operational sends start disabled.

Shared lifecycle guards protect involved apps and profiles from conflicting assignment, metadata, dependency, publication and deletion operations. Directory changes invalidate old operational data. Deployment preflight now also checks active transitions, cleanup/recovery jobs and notification sends before stopping the service.

Graph and notification provider outcomes were simulated. Installation on devices and real notification delivery were not tested.

## Limits and prerequisites

ESP/category migration is not yet included. Scope tags are copied with supported transition metadata. Retention must read Enrollment Status Page references using `DeviceManagementServiceConfig.Read.All` application permission; missing consent blocks eligibility. Graph email needs `Mail.Send` application permission and an appropriate sender mailbox. This release grants neither permission and enables no production automation.

Assignment restore is configuration recovery. Manual repair requires application-specific current endpoint evidence and a newly recorded exact-version observation. Remote repair execution and downgrade are unsupported. Transition completion does not prove device installation or health; health gates are not yet included. Graph has no cross-app transaction, so external Intune edits during configuration changes still need coordination.

Inventory collection needs `DeviceManagementManagedDevices.Read.All`. Populated deployment reports still need live verification.
