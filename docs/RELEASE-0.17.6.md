# Release 0.17.6 — Evergreen catalogue attribution

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Evergreen manifests generally provide a product name and website, without a publisher. The catalogue previously displayed “Publisher not listed” for 549 of 571 entries.

Catalogue browsing now displays publishers from maintained recipes, explicit overrides and available source metadata. Where a publisher is absent, it shows the application website supplied by Evergreen (identified as “Application website” on hover). All 571 bundled entries have useful attribution. Publisher and website text is searchable in both grid and list views.

Display metadata is separate from package signer defaults. No publisher is guessed from an application name or domain; signing checks, existing packages, assignments and customer configuration are unchanged.

Upstream data contract: https://eucpilots.com/evergreen/api-usage
