# 0.20.1 — Deployment verification compares every customer record again

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

0.20.0 taught the deployment record comparison to skip rows the console maintains itself, so the report schedules that status collection creates no longer read as a change to customer configuration. That rule was too broad: it skipped **any** record with an `automatic` flag, and a publication carries that flag to record that automatic publishing created it.

The comparison now names the kinds whose rows the console maintains — today only report schedules created by status collection — and compares everything else exactly as before, including automatically created publications, builds and jobs.

No runtime behaviour changes. This release only corrects `tools/verify-release-integrity.mjs`, which runs during a deployment.
