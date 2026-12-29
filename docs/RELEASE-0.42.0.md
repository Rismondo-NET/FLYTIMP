# FLYTIMP 0.42.0

[Documentation home](README.md) · [Platform guide](PLATFORM-GUIDE.md)

This release adds reviewed bulk actions and saved views for Intune apps, improves
application management, and keeps platform update progress available while the
console is stopped. It also fixes rollout targeting protections and Update health
assignment verification.

## Applications and Intune apps

- Select apps across filtered pages, review their versions and existing assignments,
  then queue shared Required, Available or Uninstall assignments. Update-only apps
  require Required assignments. Existing assignments retain their settings.
- Review bulk deletion through the same revision, relationship and Enrollment
  Status Page protections as individual deletion. Results are reported per app;
  successful apps leave the selection and are never replayed. Changed or blocked
  apps need a fresh review. Deleting an app can stop a shared publishing policy,
  so another selected version of that application can require another review.
- Save search, filters and sorting for the current operator and customer. Selected
  apps are not saved. Views are durable configuration checked during release
  integrity verification.
- Individual Intune deletion uses one confirmation after loading live references.
  Deleted apps are cleared from assignment-inheritance sources; automatic publishing
  is stopped where applicable. Package files, installed software and history remain.
- The application overview shows each Install and Update deployment's latest
  uploaded version, policy coverage and assignment source. Attention items identify
  excluded deployments left behind in either direction.
- Notification settings provide a searchable time zone picker. The server validates
  the selected identifier before saving.

## Rollout and configuration safety

- Rollouts establish shared exclusions before including pilot devices, for every
  configured assignment intent. Live targeting checks reject broad or future-stage
  assignments and require the reviewed exclusions before inclusion writes.
- Health-gated retries and service restart recovery recheck group membership against
  the original frozen population. A changed population pauses the rollout.
- Desired configuration distinguishes exclusion intents, so mixed Required and
  Available rollouts retain separate drift and recovery evidence. Existing customer
  decisions resolve from their saved values or review snapshots. A legacy removal
  decision without intent evidence requires fresh review; it cannot remove a live
  protection by guessing its intent.

## Update health and platform updates

- Remediations assignment verification accepts Graph's empty filter identifier while
  retaining checks for real filter and repair-mode differences. Assignment updates
  preserve their identity when switching between report and repair modes.
- Open issues with no currently failing devices explain the recovery hold and the
  need for fresh evidence instead of presenting another repair as the next step.
- Updates initiated by this version preserve an independent maintenance status
  listener at the console's HTTPS address. Authorized administrator browsers can
  follow progress while the main console is stopped, including after a refresh.
  Authorization is read-only, bound to the update and limited by the administrator's
  session. A brief connection gap can occur when listeners hand over the address.
- Recovery uses the verifier preserved with the update operation when restoring an
  older release, so validation can finish while maintenance progress stays available.

## Upgrade notes

- A first update from an older version uses that version's preserved updater. The
  independent maintenance page becomes available for later updates initiated from
  0.42.0; existing operations retain their previous behavior.
- No package generator or build-key inputs change. Existing packages do not need a
  release-wide rebuild solely because the platform version changes.
- Publishing a release and installing it are separate steps. This source preparation
  does not establish fresh-server, live Intune, device or production acceptance.
