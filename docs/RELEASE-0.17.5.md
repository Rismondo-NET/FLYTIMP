# Release 0.17.5 — available width and delivery status

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Applications, App catalogue and Packages & jobs now use the available workspace width instead of a centered 1,740-pixel limit. Catalogue columns adapt to screen width and cards are shorter. The change retains the existing typography, neutral light/dark palettes and contained scrolling on narrow screens.

Applications shows the latest release, available package version and whether its build fingerprint matches current effective inputs. Removed artifacts are excluded. The catalogue summarizes package presence across matching profiles, and package rows show whether that exact build has a retained publication. These are build records, not endpoint installation claims.

Assignment indicators use a timestamped Intune inventory check. They distinguish Assigned, Unassigned, Not checked, Refresh needed and local-only operation. A manual Refresh status control is available; an absent/stale snapshot is refreshed automatically with a five-minute freshness window and bounded retry frequency. Directory identity is recorded with the snapshot to prevent old-connection results from being treated as current. Unknown Graph assignment flags remain unknown, and historical assignment jobs are never used to infer live assignments. Profile-level assignment status covers published versions; a specific package shows its own publications.

## Current automation and branding behavior

Automatic update publication does not copy an older publication's direct assignments. Its existing assignment mode is upload only or configured Required update rings. The UI now names that mode explicitly. This release does not alter assignment policies or migrate targets. Separately configured version transitions retain their own preview and rollout behavior.

PSADT settings are captured when a build is queued. Saving settings does not rewrite existing packages, queued build snapshots or Intune applications. New builds use effective customer settings plus profile overrides; changed effective inputs produce a different build key and prevent reuse of packages with old settings. Matching packages can still be reused. Automatic updates track vendor versions and skip an already-published version, so a branding-only change requires an explicit rebuild and publication. Existing duplicate-publication review remains in place. The Settings page explains these consequences.
