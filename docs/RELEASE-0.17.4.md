# Release 0.17.4 — application browsing and contextual controls

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Applications now opens as a compact, paginated list. Search by application, publisher or profile; combine source and automation filters; sort by application name, publisher or most recent check. Names use numeric ordering. Filters are isolated by customer and directory, and the list no longer inherits an invisible deployment-profile selection from another page.

Manage or the application name opens a side panel containing configuration, application actions and automation. These controls retain their existing handlers and server authorization. Automation changes keep the panel open with refreshed values; opening a configuration dialog closes the panel. Escape closes the panel and restores keyboard focus.

App catalogue supports grid and list views. Each card is a single keyboard-accessible control rather than a card containing another button. Name sorting happens across the complete catalogue before pagination, alongside search and source/setup filters. Logos use neutral placeholders when unavailable. The source refresh command remains below the results.

The repeated red “build(s) need evidence review” labels have been removed. That count included historical packages that no longer matched current inputs, even when publication validation was optional. Historical package status is explained only in the selected app’s panel. Exact evidence, invalidation reasons and required publication validation remain available and enforced; this change does not approve evidence, relax publication policy or relabel packages as endpoint-tested.

Light and dark views retain the existing neutral palette and type scale. On browsing pages the jobs dock stays hidden while idle unless the user explicitly expanded it; active work and undismissed failures bring it back. Low-storage notices remain visible in a compact form. Mobile filters use two columns, and wide application tables scroll within their own container.
