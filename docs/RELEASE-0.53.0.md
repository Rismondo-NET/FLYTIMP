# FLYTIMP 0.53.0

[Documentation home](README.md) · [FLYTIMP 0.52.3](RELEASE-0.52.3.md)

This release makes automatic delivery to Intune recover on its own. A failed step no longer blocks the
versions behind it. Writes go only where the operator's review said they would. Company Portal
installations are now kept up to date. It also changes how packages behave on devices, so every
package's build key changes once.

## Upgrade notes

- **Every package's build key changes once.** The package generator, detection, requirement and
  update-recovery scripts changed.
  - A new vendor version is built with the new generator automatically.
  - A version that is already published gets the new package through a content refresh, which an
    operator approves in Update health, as before.
  - Stored WinGet MSI releases recover their own MSI properties automatically before they are rebuilt.
- **Stuck work from earlier versions is settled automatically.**
  - The first start after the upgrade settles it in one pass.
    - Failed Intune configuration older than 14 days is marked for operator review, without any
      Intune write.
    - Uncertain uploads are settled by reading Intune. A complete match is linked; when there is no
      match, the upload is marked as not started. An upload that cannot be settled by reading goes to
      operator review.
    - For uploads older than 14 days, a linked match gets its configuration reviewed by an operator,
      not applied automatically.
  - Old work is never re-uploaded or deleted. A failed retire or hand-over no longer blocks newer
    versions.
- **Customers without a connection.** For a customer that is disconnected, has no directory or was
  reconnected to a different directory, an uncertain upload moves to operator review after 7 days.
  An operator can then acknowledge it. It only ever blocks a new upload of that same build.
- **Supersedence links FLYTIMP created before 0.53.0** are recognised from its own hand-over records.
  A link that cannot be attributed is kept, and Needs attention asks you to review it in Intune.
- **Update rings.** After the last ring, older versions keep their assignments, as in 0.52.3.
  Automatic retirement of those assignments is not part of this release.
- **Imported MSIX and APPX apps** get their package format recorded once, on the first start after the
  upgrade. The audit log lists each one.
- **Rollouts started by an operator** before the upgrade are treated as operator rollouts.
- **WinGet upgrade behaviour.**
  - A WinGet manifest that asks for "uninstall previous" is now honoured when update recovery is on.
    When update recovery is off, the package installs in place and the build notes why.
  - A manifest that denies in-place upgrades stops the build until an operator chooses "Uninstall
    previous" for that profile. "Uninstall previous" needs update recovery and is not available for
    profiles with custom detection, a custom install or uninstall script or the packaged installer as
    uninstaller. Such a profile
    needs another source or a changed uninstall setting.
- **Installer-version verdicts are reassessed once.** The comparison is now exact (see below). A
  publication whose recorded verdict changes is listed in the audit log.
- **Planned version transitions older than 24 hours expire** on the first check after the upgrade.
  Each expiry is recorded in the audit log.
- **Cleanup plans approved before the upgrade** need one fresh preview before they run.
- **Existing update rings keep running without the new failure breaker.** New rollouts have it on.
- **Nothing is added to existing Company Portal lines on its own.** Where an Available line is kept up
  to date without an update-only companion, Overview offers to add one, through a review.

## Delivery that recovers by itself

- **One rule for every step.**
  - A guard that means "not now" leaves the job waiting with a next-attempt time instead of failing it.
  - Temporary Graph, network and packaging-bridge failures are retried a bounded number of times, then
    reported.
  - Only an Intune write whose outcome is unknown can hold a deployment line. It is settled
    automatically by reading Intune.
- **Failed clean-up no longer blocks the line.** Retire and hand-over are retried automatically. A
  restart re-queues them. Dismissing a job never hides something that still blocks a line.
- **Uploads.** These are retried automatically:
  - a failure before anything reaches Intune, for example an expired sign-in or a 5xx on the lookup;
  - an upload that failed before it started.

  Uncertain uploads are reconciled automatically. The three upload states in the console are
  distinct, and each has the one action that works for its cause.
- **Intune configuration** is retried on a schedule. A failure holds only the publication being
  configured, not the application's later versions. The per-customer configuration lock now waits
  instead of failing.
- **Graph.**
  - Reads are retried on 5xx responses, timeouts and network errors.
  - An expired token is refreshed once.
  - Longer Retry-After values are honoured.
  - Writes are still sent once and read back.
- **The update watchdog** reports any deployment line that is behind, whatever explains it.

## Stops and reviewed scope are honoured

- **One write check** runs before every automatic Intune write. That covers guided deployment, direct
  assignment, Keep up to date, hand-over and retire, update rings, version transitions, and uploads.
  It checks:
  - the directory that was reviewed;
  - the policy that started the work: Pause holds it, and Off or a changed purpose cancels it;
  - the version order;
  - the installer-version verdict.
- **Version order.**
  - A vendor release older than the version holding the assignments is reported and not built.
  - Automatic uploads, hand-overs, ring promotions and transitions only move a line to a newer
    version. A rollout that is already under way finishes its rings before the next version starts.
    A manual rollback through a version transition is still possible.
  - GitHub releases are chosen by version, not by date.
  - Only an inclusion assignment makes a version the holder of a line. An exclusion alone never does.
  - Before an older version is assigned, a newer assignment whose outcome is still unknown is read in
    Intune first: if it exists, the older write is refused; if Intune cannot be read, the write waits.
- **Installer versions are compared exactly.** For example, 3.7.0 no longer satisfies 3.7.4. Stub
  versions such as 1.0.0 count as ambiguous.
- **Guided deployment.**
  - "This version only" deploys the release shown in the review.
  - Choosing Keep up to date for one line keeps the other line unless you choose to replace it.
  - Refusals return to the review with your choices intact.
  - "Keep up to date" is preselected for new profiles.
- **Supersedence.** A hand-over removes only the links FLYTIMP created. Links added by an
  administrator are kept; so are links that cannot be attributed, with a review item.
- **Enrollment Status Page.**
  - A profile that blocks on all apps is never turned into a selected-apps list.
  - The last selected app is never removed by an empty update.
- **Removal and retention** read Intune without holding the global storage lock, so other customers'
  changes are no longer refused while a scan runs.

## Company Portal installations kept up to date

An Available line kept up to date can have an update-only companion. The companion is Required on the
same groups and updates only devices that already have the app. The Available app stays in Company
Portal. Guided deployment offers the companion. For existing lines, the application page offers it
through a review.

## Deployment line status and update rings

- **Line status.**
  - Each deployment line shows the vendor version, the version in Intune, the version holding the
    assignments, and since when it has been behind, with one action.
  - The watchdog uses the same facts.
- **Ring default.** Setting up Required rings starts from Pilot, then Everyone else two days later.
  You choose the groups; nothing is saved until you save.
- **Failure breaker.** In the first 48 hours after a ring's first assignment is written, the remaining
  rings are held when failed installs reach 3 devices or 10% of reporting devices, whichever is higher.
  Only devices whose result changed since the ring started count. The breaker is checked again before
  every assignment write. You can resume or stop. Missing device data never trips it.
- **A failed assignment write recovers.** When Intune does not confirm an assignment, FLYTIMP reads the
  exact target and writes it again once it is confirmed missing. If Intune still cannot be read after
  two hours, the ring shows an error; Resume continues once Intune can be read again.
- **Previous version's assignments** stay in place after the last ring.

## Settings → Storage & maintenance

- **One disk bar** shows package files, backups and staging, other files and free space against the
  target. Each entry links to its tab and says what needs doing.
- **Each tab groups applications** into "Needs a decision", "Own rule" and those that follow the
  policy. The rule is shown once instead of on every row, and actions sit in row menus.
- **Legacy maintenance folders** from versions before completion records can be accepted in the
  console as completed upgrades. Accepting records the missing evidence and deletes nothing; the
  normal maintenance rules then decide what is kept.
- **Dialogs** use wide layouts where they show tables, always have Cancel, and require a confirmation
  before anything is deleted. Sizes use binary units (KiB, MiB, GiB) in the console's standard
  number format, whatever the browser language.
- **Across the console,** disabled buttons look clearly disabled and tab focus rings are no longer
  clipped.

## On devices

- **MSIX and APPX bundles.** Bundles from WinGet, Evergreen, manual addresses and licensed uploads can
  be packaged for all users or for the current user. FLYTIMP keeps the signed bundle intact and
  Windows chooses the right package for the device. An x86 profile is limited to 32-bit Windows when
  the bundle also contains an x64 app. Standalone MSIX and APPX packages behave as before.
  Published profiles keep their package format. If the source changes format, create a new profile
  from that installer, then remove the former profile. Switching between MSIX and another installer
  type still works through the installer-family review.
- **Install arguments.** Profiles can follow the source's own install arguments for each release
  instead of keeping switches copied once. WinGet upgrade behaviour, success and return codes, and
  dependencies are used.
- **Uninstall previous.**
  - A recovery marker is written before anything is removed.
  - Only the installed copy is removed, and only when it can be identified.
  - Otherwise the package installs in place.
  - For a profile with a custom requirement, the recovery marker belongs to that profile. Only that
    profile's packages change it, and the device stays eligible for repair across its later versions.
- **Detection checks** count an app as installed only when the detection script exits with 0 and writes
  output, as Intune does.
- **Multi-product patches** are checked per product.
- **Detection.** A broken second Uninstall entry no longer fails detection. Installed versions with
  suffixes are read correctly. Package versions must still map exactly to the detection target.
- **Repair after a failed update.**
  - After an ordinary failed update, the update-only app may reinstall a missing app for 7 days from
    the first failure. Within those 7 days, that also applies to an app removed outside Intune; after
    them, it no longer does.
  - When FLYTIMP itself removed the previous version, the device stays eligible until a version is
    installed and detected, so it is never left without the app.
  - A restart after such a replacement no longer leaves a lasting failure marker.
- **Running apps.** A running application with no learned location now waits as intended instead of
  failing.

## Limitations

- **Settings on exclusion assignments are unchanged.** Whether Intune keeps those settings was not
  confirmed.
- **The recovery mechanisms of earlier releases remain.** These are the confirmation wait, the
  catch-up sweep and hand-over recovery. With the new rule they no longer block a line. Merging them
  into one mechanism is left for a later release.
- **The failure breaker uses the device reports FLYTIMP already collects.** With few reporting
  devices it does not protect.
- **Update health has no separate label for a device whose previous version FLYTIMP removed.** It
  shows such a device as a failed update until the new version is installed.
- **Lines whose vendor versions are not numeric** show "Vendor version not tracked". The watchdog
  does not report them as behind.
- **Older versions' ring assignments are not retired automatically.** They stay in place, as in 0.52.3.
- **A rollback snapshot is discarded once the native installer reports success.** If the app is then
  not detected, Intune's normal retry repairs the device.
- **A changed package format is not switched in place.** Create a new profile from the other installer.
- **Mixed releases.** While another profile of the same app still runs a 0.52.3 package, that package
  can overwrite the recovery marker of a profile with a custom requirement.
- **Recovery markers bound to a profile** are released only by that profile's own packages. If the
  custom requirement is removed, or another profile of the same app takes over the device, Update
  health keeps showing a failed update until the original profile runs again. While such a marker is
  set, an "Uninstall previous" install of the other profile stops before removing anything.
- **A ring whose groups already held the version before the rollout started** is not watched by the
  failure breaker for that ring. Intune does not report when an existing assignment was written.
- **The breaker window starts at the first assignment attempt.** If Intune could not be read for so
  long that the assignment is only written again near the end of the 48 hours, the breaker watches
  that ring for the rest of the window only.
- **A version assigned in the Intune portal** counts as holding its line only once a device report
  with its assignments has been collected.
- **Bundles installed for all users** are detected by the bundle's provisioned name. That name format
  has not yet been confirmed on a device.

## Testing

Live tenant and device behaviour remain unverified.
