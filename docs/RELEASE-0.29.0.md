# 0.29.0 — Reporting investigations and compact status chips

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This version was not tagged as a release.

Refines the real reporting overview and report detail dialog while retaining the existing
FLYTIMP identity, collection APIs, customer boundaries and stored observations.

- Shared status chips use a 22px height, 6px corners, a small semantic dot and tinted
  surfaces. Success, warning, error, information and neutral/stale states share the
  existing accessible light/dark theme colours across tables, cards and the customer portal.
- Reporting shows fresh, stale, failed and needs-review report counts, composable search,
  collection/status and freshness filters, and prioritised rows. Counts can overlap.
  Application identity, observed devices, installed/failed counts and collection time
  lead the table. Open report is the primary row action; deletion is in a secondary menu.
- The large report dialog separates Overview, Devices, User outcomes, Errors / issues
  and History / technical details. Its header retains application/version, overall status,
  freshness and collection time. Overview presents five metrics and contextual confidence
  warnings; device filters and error details support investigation without a long text dump.
- Independent user outcomes remain separate from device observations. Missing counts remain
  unavailable, install/uninstall failures are combined, and stale/conflicting/partial data
  cannot receive a clear health assessment. Fresh collection does not imply fresh device
  observations or complete assigned-device coverage. No success rate is inferred.
- Collection, saved-report reload, device/user history, troubleshooting, deletion and
  schedule editing retain their existing APIs and permission checks. Viewers can open
  saved reports. Late detail responses cannot reopen a closed loading dialog.

## Application files

| Files | Purpose |
| --- | --- |
| `public/status-chips.css` | Shared compact semantic chips, including existing badge consumers. |
| `public/reporting.css` | Reporting table, filters, responsive modal, tabs and metric layout. |
| `public/device-reporting-ui.js` | Real overview, health/freshness assessment and structured investigation controls. |
| `public/app.js` | Reset report-specific modal sizing and accessible labels between workflows. |
| `public/msp-ui.js` | Permit viewers to open saved reports through the existing action allowlist. |
| `server/device-reporting.js` | Expose latest attempt status and independent user conflict count in the existing dashboard response. |
| `public/index.html`, `public/customer-portal.html`, `public/style.css` | Load production shared styles and refresh versioned asset references. |
| `test/reporting-ui.test.js`, `test/device-reporting.test.js` | Health accuracy, filtering, escaping, viewer access and dashboard metadata regressions. |
| `package.json`, `package-lock.json`, `README.md` | Release version and summary; dependencies unchanged. |

There is no database migration or dependency change. Collection confidence is derived from
available observations. Assigned-device coverage remains unknown.

Authenticated endpoint verification remained pending. A local administrator cannot sign in when the login policy requires an external provider.
