# Release 0.41.2

> Historical release, validation or design record. Use the [current documentation](README.md) for operating instructions; dated claims describe the recorded environment and evidence.

This corrective release applies the current catalogue installer rule to every build
and gives operators a clearer platform update page with progress, interruption and
recovery states. A detection issue now defers to the reviewed content refresh when
any publication of that application version is behind, and a finished build requests
an immediate comparison. Rebuild previews compare packages within their own application
version. No package generator inputs changed, so there is no universal rebuild wave;
see [Upgrade notes](#upgrade-notes). Read the
[content refresh guide](CONTENT-REFRESH.md) and
[platform update guide](PLATFORM-UPDATES.md) for the operator steps.

## Current catalogue rules at every build

- **Every build route:** direct **Build package**, rebuilds and build jobs queued
  before an upgrade re-apply the current catalogue's reviewed installer rule when
  building. The rule describes which architectures the installed application has;
  generated detection depends on that evidence. A stored release discovered before
  a matching rule existed now builds with the current rule instead of retaining
  the earlier discovery assumptions.
- **Build identity and comparison:** the build key reflects the applied rule, and
  published-content comparison uses the same current catalogue rule for the
  publication's application version. Operators can rebuild and review a
  same-version content refresh without waiting for another source check.
- **Version-scoped rebuild preview:** the preview compares with the latest build
  of the release's own version. Building an older version does not make the current
  version's package look outdated or disturb a self-repair fix for that latest
  version. Retained older-version publications still rebuild their own version.

## Detection issues follow the stale publication

- **Any publication of the version:** an Update health detection issue is attached to
  one publication, but Intune reports failures per app and an application version has
  an Install and an Update-only publication. A reviewed fix could therefore be applied
  again and again to an Install publication that was already current while the stale
  Update-only publication, the app the failing devices evaluate, never changed and the
  issue never resolved. The fix engine now defers to the reviewed content refresh
  whenever any publication of the same application version is behind with a detection
  difference; another version or another application never defers a fix. Proposals,
  queued fixes and activation attempts all use the same rule, and the issue drawer
  says whether the Install or the Update-only publication is behind.
- **Prompt comparison after a build:** a finished build requests the next published
  content comparison on the following control tick instead of waiting for the periodic
  five-minute pass, so Review refresh appears soon after the build completes.

## Platform update progress and recovery

- **One clear state:** **Settings > Platform updates** distinguishes Ready to check,
  Up to date, Update available, Preparing, Ready to install, Installing, Recovering,
  Recovery required, Update interrupted, Update failed, Update complete and Could
  not check. An unavailable release check does not imply that the platform is up to
  date. Review release notes, select **Download & verify**, then **Review
  installation** and **Install & restart** when ready.
- **Reported progress:** the six steps are **Download**, **Verify**, **Back up**,
  **Install**, **Health check** and **Restart**. The updater records its progress in
  the operation's state, and the page distinguishes complete, active, pending and
  stopped steps. A platform update always runs the previously installed updater:
  the new page works as soon as 0.41.2 is installed, but detailed updater step
  reporting starts with the update **after 0.41.2**. Until then an installing update
  without reported steps shows: "Installation is in progress. Detailed steps will
  appear when reported by the updater."
- **Maintenance and recovery:** the page distinguishes a running maintenance task,
  a stopped task and an unknown task state. Failure details include the phase,
  message, rollback outcome and sanitized log excerpt. **Recover operation** stays
  paused while a task runs or its state is unknown, and active-work blockers and
  fresh-status checks still apply. A stopped installation requires recovery when
  matching evidence is available; without it, Update interrupted keeps new update
  actions blocked for review. Active recovery has its own state and explanation.
- **Service restart:** a temporary connection interruption keeps the last confirmed
  operation visible, explains that the service may be restarting and reconnects
  automatically. Actions pause until status returns. Connection loss alone does
  not establish failure; permission and application errors retain their actual
  message. **Reload console** loads the new browser assets after completion.

## Upgrade notes

- **No universal rebuild wave:** nothing under the package generator or catalogue
  and no build-key input definition changed in 0.41.2. A profile whose stored
  release lacks the catalogue's matching installer rule gets a new build key once,
  at its next build or discovery, and rebuilds then. Other packages do not need a
  release-wide rebuild merely because the platform version changed.
- **Review affected publications:** rebuilding does not replace existing published
  content or change a device. Review and apply any affected same-version content
  through the existing content refresh workflow; publication success alone does
  not establish detection recovery.
- **Updater reporting transition:** the update that installs 0.41.2 uses the older
  updater. Expect the new page after installation and detailed updater steps from
  the following update. Existing operations without step fields remain readable
  with the installation-in-progress explanation above.

## Verification and limits

- **Evidence limits:** progress describes steps reported by the updater, not device
  installation or detection results. An unconfirmed rollback stays explicit;
  an unreachable installation or unusable backup still requires the existing
  disaster-recovery process. The release does not establish live update acceptance.
- **Device acceptance remains pending:** repository tests and publication read-back
  do not verify endpoint installation, detection recovery or useful self-repair
  after a content revision. Live platform replacement, health checks, rollback and
  service restart also need acceptance on an isolated installation.
