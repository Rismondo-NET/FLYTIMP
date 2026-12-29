# FLYTIMP 0.31.0

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release adds guided setup and a GitHub-backed workflow for updating the platform itself. It also completes the FLYTIMP repository and product presentation refresh.

- Fresh installations open a resumable, eight-step administrator guide. It covers the initial password, local readiness checks, customer connection, workspace branding, optional SSO, login policy and review. Existing installations opt in from Settings and retain their configuration.
- Platform administrators can check GitHub, prepare a verified release and explicitly install it during idle time. Installation runs in an independent Windows task with backup, restart verification and attempted rollback on failure. Private repository access needs an optional server credential; there are no automatic installations.
- The repository is now `Rismondo-NET/FLYTIMP`, with branded README artwork, contributor/security guidance and current documentation. Visible product text and new-install defaults use FLYTIMP. Existing paths, scheduled tasks and publication markers remain compatible.

See [guided setup](SETUP-WIZARD.md), [platform updates](PLATFORM-UPDATES.md) and [brand compatibility](BRAND-COMPATIBILITY.md).

External sign-in was not retested. The complete authenticated GitHub-to-console update path remains unverified.
