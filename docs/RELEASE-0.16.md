# Release 0.16

0.16.0 · 12 September 2026

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Customer settings now support separate PSADT light/dark logos, a Classic banner, dialog style and Fluent accent color. Application profiles can independently override install and uninstall UI modes while inheriting other customer settings. See [setup and behavior](PSADT-BRANDING.md).

This release also includes the download-source history selector and the existing HTTPS transport, automatic publication and MSI detection/uninstall fixes. Source reuse requires the same release identity and verified trust constraints; it does not broaden customer allowlists.

The disposable validation runner corrections preserve Windows PowerShell 5.1 process exit codes and encode Proxmox DELETE options as query parameters. The earlier failed run is retained as failed evidence; it is not a passing endpoint acceptance result.

Endpoint behavior still needs verification.
