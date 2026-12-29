# FLYTIMP 0.54.1

[Documentation home](README.md) · [FLYTIMP 0.54.0](RELEASE-0.54.0.md)

This release fixes a source check that could pick an installer for the wrong architecture, explains
that build failure in plain words, says why a per-user app shows as not installed on devices where
nobody has signed in with a work account, and replaces the dark appearance. Nothing in packaging
changes, so no package gets a new build key.

## Upgrade notes

- Install it like any platform update.
- No package needs a rebuild or content refresh, and no stored record kind is added.
- A profile whose last source check picked an installer for the wrong architecture corrects itself
  at its next source check after the update.

## Source checks pick the profile's architecture

- **The fault.** When an Evergreen profile filtered on an MSIX or APPX package type, the source check
  could lose earlier rejections, so a profile for one architecture could take the installer for
  another. The build then stopped with "MSIX manifest architecture differs from the recipe". The
  check that stopped the build worked: nothing wrong was packaged or published.
- **The fix.** Candidates for another architecture, and candidates that fail any profile filter, are
  rejected in every filter order.
- **The explanation.** A failed build of this kind now names the installer the source check picked
  and its architecture next to the architecture the profile installs, and says what to do next. The
  Details view loads the full job when the list only has a summary.

## Per-user apps on devices without a work account

Intune installs a per-user app only while a user who signed in with a work account is present. When a
device is used with a local account, Intune checks it without a signed-in user and skips per-user
apps, reporting them as not applicable. The console used to show only a count such as "0 / 1".

- **Device reports** label such devices "No signed-in work account" and explain the reason.
- **Installed counts** in Applications, on the application page and in its Versions table add a note
  such as "1 device: no signed-in work account". A device counts only when every deployment of the
  app reported this, and only when the device report is complete.
- **Update health** opens a "No signed-in work account" issue once a device has been skipped for at
  least 24 hours. It stays open while the devices are still skipped and resolves like other issues
  once they are not. Attention, email, Slack, Teams, webhooks and delivery history name the reason
  instead of reporting an update failure. Webhooks carry the class `no-signed-in-user`.
- **What to do.** Sign in to Windows with a work account on the device. For devices that never have
  one, deploy the profile for all users if its installer supports that.

## A new dark appearance

The dark appearance from 0.54.0 is replaced by a calmer "ink" design. The light appearance keeps its
look; a few light-mode details are corrected along the way.

- **Surfaces.** Ink-toned pages, cards and dialogs with rounded cards, and the sidebar uses the light
  appearance's blue-graphite gradient. Lime is kept for primary actions, positive status dots, focus
  and the current page in the sidebar; tab underlines and checked boxes use ink.
- **Controls you can see.** Fields, selects, secondary buttons, segmented switches, filter chips and
  option cards have outlines with at least 3:1 contrast on every surface, including the coloured
  notices. Quiet buttons no longer show a box, also when disabled.
- **Jobs.** The Jobs panel floats over the page and only takes space while it is open. A failed job
  is an outlined card with Details and Acknowledge; "Acknowledge" is the word used from the button
  through the confirmation to the result message, and the bulk action appears from two failed jobs.
- **Platform updates.** The page leads with the installed version and "Up to date"; the update steps
  appear as a short explanation while nothing is in progress, and the offline message no longer
  refers to steps that are not shown.
- **Close is not a primary action.** Dialog buttons that only close a dialog are no longer
  highlighted.
- **High contrast.** With Windows contrast themes, the selected tab, segment, option, filter, list
  entry and current step are marked with the system highlight colour.
- **Light appearance.** Table checkboxes keep their normal size and the sidebar status dot keeps its
  bright green.
