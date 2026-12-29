# FLYTIMP 0.43.0

[Documentation home](README.md) · [Platform guide](PLATFORM-GUIDE.md)

This release gives the console a consistent visual identity: graphite navigation,
a warm light workspace, shared typography and compact layouts across application
management, delivery, reporting and settings. Dark mode uses the same layout and
control roles.

## Console and Jobs

- Navigation and the Jobs launcher share the same font stack and text size.
  Controls, status chips, empty states and overlays use shared spacing and type
  roles. Status colors retain their success, warning and failure meanings.
- Overview prioritizes the first five attention items. Secondary information and
  job history use expandable sections to keep the main workspace focused.
- Jobs show compact rows, with narrative and recovery actions revealed when a job
  is selected. Closing the panel returns keyboard focus to its launcher.

## Applications, delivery and settings

- Application sections use native links with a current-section indicator. Facts
  use compact rows, and the editor groups identity and source verification while
  retaining entered values when moving between sections.
- Policy, deployment, assignment, dependency and rollout dialogs share a scrolling
  content area and persistent action footer. Policy assignment settings and the
  assignments-to-copy preview use disclosures; the preview shows an assignment
  count for the selected deployment scope.
- Reporting, customer management, automation and settings use aligned filters,
  consistent panel insets and responsive form groups. Phone layouts keep dialog
  actions visible and allow wide tables to scroll within their own regions.
- The browser inheritance-preview type now describes each source as preview data,
  matching the API response used to count assignments.

## Upgrade notes

- No customer-data migration, API behavior or package-generator change is required.
  Existing packages do not need a release-wide rebuild.
- Existing deployment coverage, older-assignment protections, rollout guards,
  customer permissions and platform-update recovery behavior are retained.
- Browser asset version markers are updated to invalidate cached console assets.
- Publishing this release does not install it on an existing server.

## Verification and limits

Fresh installed-server, update/rollback, live Intune, enrolled-device and mailbox
acceptance were not performed for this console pass. Fixture UI checks and offline
archive verification do not establish those outcomes.
