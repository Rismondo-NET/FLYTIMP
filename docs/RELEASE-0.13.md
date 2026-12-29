# Version 0.13: package validation and lifecycle automation

0.13.0 · 11 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release batch adds disposable package testing, architecture verification, scheduled reporting and automatic retention. It preserves the verified 0.12.2 assignment interface and customer forms and adds the reviewed ring editor. Full parity remains tracked in [PARITY-STATUS](PARITY-STATUS.md).

- ARM64: installer PE/MSI metadata is checked before packaging; generated detection rejects a different native architecture. Complete source manifests bind all packaged bytes to validation evidence. Explicit bootstrapper architecture declarations remain separate from the target application architecture.
- VM validation: registered disposable Proxmox templates, per-scenario clones, offline payload transfer, SYSTEM execution, result collection and ownership-checked cleanup. Runs require explicit requests and a configured lab. Simulated transport never qualifies as endpoint evidence.
- Reporting: independent device and user exports, scoped histories, durable optional schedules, interrupted export recovery and retry backoff. App-wide results do not establish ring eligibility.
- Automatic retention: disabled by default, explicit future-deletion authorization, separate install/update version retention, replacement-content and rollout checks, and authorization revocation before subsequent operations. Changed policies or customer directories invalidate authorization. Unknown references prevent cleanup.

The ring editor now presents one stage at a time and a separate target/timing review before saving. The overview distinguishes template settings, captured rollout stages and endpoint installation evidence.

## Limits and permissions

[ARM64](ARM64.md) packaging was checked, but the native ARM64 endpoint lifecycle remains unverified.

Filter lookup needs `DeviceManagementConfiguration.Read.All`, ESP management needs `DeviceManagementServiceConfig.ReadWrite.All`, and scope-tag lookup needs `DeviceManagementRBAC.Read.All`. Automatic schedules and retention remain disabled for existing customers.

Live publishing, assignments, deletion, VM validation and notification delivery were not tested.
