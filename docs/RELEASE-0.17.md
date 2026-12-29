# Release 0.17

0.17.0 · 12 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Adds platform application-profile removal, local operator deletion with session revocation and last-full-administrator protection, and saved deployment report/history/schedule deletion. Mutations are customer scoped, reject stale previews and respect active work and retained evidence. Existing packages and Intune apps are preserved when a profile is removed.

A persistent collapsible jobs panel is available on every workspace page. It refreshes independently of forms, shows the current customer's work and opens existing job detail/history views. Desktop and mobile browser checks cover customer switching, job details, collapse persistence and all three removal actions against isolated fixture data.

Intune reference checks now identify `DeviceManagementServiceConfig.Read.All` and administrator consent when Enrollment Status Page access is denied. Graph 403 responses evict cached tokens so a retry can observe newly granted permissions. No permissions are granted automatically and no reference check is bypassed.

See [workflow and management instructions](MANAGEMENT-AND-UPDATES.md). This release contains no application-specific download/source changes and preserves the generic automatic-publication and download fixes in 0.16.
