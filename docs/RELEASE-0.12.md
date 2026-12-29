# Version 0.12: deployment controls and custom sources

0.12.0 · 11 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release preserves the 0.11.7 job-history and workspace improvements. This release advances the parity goal; [remaining gaps](PARITY-STATUS.md) include endpoint validation, ARM64 identity, reporting coverage and retention automation.

- [Running application policies](RUNNING-APP-EXPERIENCE.md): distinct install/update/uninstall behavior, prompts, deferrals, localization, unattended safeguards and signed outcome logging.
- [Assignment and installer controls](ASSIGNMENT-CONTROLS.md): filters, download priority, return codes, restart behavior, Company Portal uninstall and maintained Firefox updater policy.
- [Intune configuration](INTUNE-CONFIGURATION.md): ESP, scope tags, categories, durable apply/recovery, version transition integration and per-customer shared-template name mapping.
- [Custom and licensed sources](CUSTOM-SOURCES.md): private resumable uploads, verified immutable versions, script-only packages and licensed binary checks against maintained vendor evidence.

Existing profiles retain conservative defaults. New publication configuration is verified before rollout; failed or interrupted configuration can be resumed without duplicate upload. Customer configuration bindings follow same-directory profile clones. All source bytes remain customer-private, including when redistribution rights are recorded.

Interactive PSADT behavior and end-to-end endpoint outcomes remain unverified. ESP and category operations depend on Graph beta. See the feature guides for permissions and external concurrency limits.

Filter lookup requires `DeviceManagementConfiguration.Read.All`, ESP management requires `DeviceManagementServiceConfig.ReadWrite.All`, and scope-tag lookup requires `DeviceManagementRBAC.Read.All`.
