# Version 0.10.0 — 11 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

- Installed-software inventory: paginated Intune snapshots, matching evidence, manual resolution, management previews, device lists and optional schedules.
- Deployment reports: supported Graph report exports, device/user observations, errors, freshness, filters and history.
- Included named profiles, package-readiness evidence and existing storage/removal features.
- Fixed default-profile enrollment after cloning into another application identity, rollout pause/cancel races, and report isolation when changing a customer's Entra directory.

Populated report states still need verification. Installed-software collection requires the **DeviceManagementManagedDevices.Read.All** application permission and administrator consent.

Automatic version transitions, full application recovery, notifications and health-based ring promotion are outside this release. Reports do not establish the full eligible device population or certify endpoint installation outcomes.
