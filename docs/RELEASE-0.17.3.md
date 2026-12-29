# Release 0.17.3 — usable package and publication lists

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Packages & jobs previously offered long, unsortable package/publication tables. Both lists now have combined search, filters, clickable sort headers, result counts and 10/25/50-row pagination. Search covers application, publisher, profile, version and record/app IDs. Publications filter by purpose and publication status; builds filter by publisher check and file availability. Selecting Removed includes the relevant retained history. Numeric version comparison sorts 9.x before 10.x; unknown dates remain last.

Compact rows display application icons and profile identity, aligned versions, purpose labels and timestamps. Intune app IDs move into Publication details while remaining searchable. Configuration failures remain visible beside the application with Retry configuration immediately available. Existing action nodes are retained through sorting and paging, preserving assignment, reporting, publishing and permission handling. A published record is not labelled as an installed endpoint.

Each customer's list choices remain separate, and switching activity tabs retains search/filter/sort/page state during the session. Job history adds explicit newest/oldest/application/status sorting alongside its existing search and status filters. Without a saved preference, the jobs dock starts collapsed when no jobs are active or need attention; explicit user preferences are preserved.

Failure text has more room. All 0.17.2 functionality and data protections are preserved.
