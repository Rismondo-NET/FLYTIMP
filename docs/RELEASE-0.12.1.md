# Version 0.12.1 — customer onboarding

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

11 September 2026

Customer setup now shows only the selected credential type and validates IDs and thumbprints before saving. Save & test connection gives an explicit result, preserving the saved customer ID for editing or retrying a failed test. Existing secrets can be retained without re-entry; successful saves clear the secret input. The catalogue handoff selects the saved customer. Save without testing remains available. A successful connection test clears the preceding error from stored and public state. The Customers page now has a direct heading and shows connection errors only when the connection is in an error state.
