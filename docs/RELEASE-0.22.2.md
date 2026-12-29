# 0.22.2 — verified assignment inheritance safety release

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Includes the assignment inheritance, retirement, retry, recovery, and cleanup fixes documented in [0.22.1](RELEASE-0.22.1.md). It also corrects the HTML release marker, asset cache versions, and displayed version. A regression test now checks all three against package.json in the normal test suite, including the frozen release stage.

The HTML in 0.22.1 still identified 0.22.0.

Installation on devices was not tested. Graph cannot prevent external Intune edits between the final read and write.
