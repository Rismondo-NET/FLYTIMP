# 0.27.1 — verified FLYTIMP release

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Includes the [FLYTIMP application rebrand](RELEASE-0.27.0.md) and corrects a test that assumed
the first returned assignment was the Available assignment. Production sorts assignments by
a hash of their content; random fixture group IDs can put an exclusion or uninstall assignment
first. The test now edits the Available assignment explicitly and still verifies that a fresh
snapshot observes its updated settings. Application behaviour is unchanged from 0.27.0.
