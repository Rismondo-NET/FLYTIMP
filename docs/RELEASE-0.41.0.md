# FLYTIMP 0.41.0

> Historical release, validation or design record. Use the [current documentation](README.md) for operating instructions; dated claims describe the recorded environment and evidence.

This release adds update self-repair end to end. Installers are inspected before
packaging, packages record update outcomes on devices and verify the result, the
console groups failed updates into **Update health** issues, offers reviewed
same-version package fixes, and publishes a consent-gated Intune Remediations package
for device evidence and bounded agent restarts. A failed update can remain
applicable even after its installer removed the old version, and a successful
installer now receives a detection check. The package generator changed, so every
package needs one rebuild; see [Upgrade notes](#upgrade-notes). Start with the
[Update self-repair operator guide](UPDATE-SELF-REPAIR.md), and read it before
granting consent or enabling a pilot.

## Static installer verification

- **EXE elevation:** builds inspect the PE manifest without executing the installer.
  A current-user build fails when it requests administrator rights. Other manifest
  levels, an absent manifest or an unreadable file do not prove that a standard user
  can install it. SYSTEM builds record the finding.
- **MSI per-user structure:** read-only inspection checks the six ICE105 structural
  rules: elevated custom actions, system folders, GAC assemblies, ODBC data sources,
  services and HKLM registry rows. A current-user MSI resolved to per-user scope
  fails when these checks find a blocker. A plausible result is a possibility, not
  proof of successful installation.
- **Transforms and arguments:** builds apply supported transforms in memory before
  inspecting effective scope and public property use. Unrecognized properties are
  build notes, not errors: custom actions can read them without table references.
  Failed or incomplete inspection says unknown or requires validation.
- **Evidence:** the installation plan and MSI scope scan show the **static** label.
  Findings must match the payload and relevant arguments. Static checks do not
  establish actual property effects, bootstrapper behavior or endpoint installation.
  See [Static installer checks](STATIC-INSTALLER-CHECKS.md) for the bounds and refusals.

## Package resilience

- **Install marker:** new enabled packages record failed Install outcomes, phase,
  target version, attempt count and original exit code. Success records `ok` and
  resets attempts; successful Uninstall removes the marker. Retry, cancellation
  and configured deferral outcomes leave it unchanged. Registry failures cannot
  replace the installer exit code.
- **Application identity:** `updateMarkerId(recipe)` derives the marker identity
  from the application's source identity, architecture, filters, archive installer
  and installation context. Two profiles of one application on a device share a
  marker, and builds stay shared between customers whose build keys are equal. It
  does not use the recipe record ID; the registry value name remains `RecipeId`
  and the device JSON key remains `r`.
- **Detection after installation:** successful non-reboot installs run the generated
  detection in a child 64-bit PowerShell process. Negative results retry at 0, 5,
  15 and 30 seconds within a 120-second budget. Four negative results set **69050
  (DETECTION_AFTER_INSTALL)** and record phase `verify`. A missing or unstartable
  verifier, or exhausted budget, logs `verification-skipped` and records success
  without claiming detection passed. Reboot outcomes keep their codes and defer
  verification. The default Intune return-code list stays unchanged.
- **Update-only applicability:** the generated requirement accepts a matching
  failed marker when the old installation disappeared. An equal or newer detected
  version still blocks the update. Detection rules and custom requirements stay
  as before; Intune controls retry timing.
- **Profile option:** advanced installation settings include **Record update failures
  on the device and verify the install (recommended)**. It is enabled when
  `updateResilience` is absent; unchecking it saves `updateResilience: 'off'`.
  Opted-out packages retain their earlier deployment and requirement behavior and
  omit the support scripts. See [Package update resilience](UPDATE-RESILIENCE.md).

## Update health

- **Customer page:** open **Rollouts > Update health**. Issues group distinct
  reporting devices by application, required version and failure class. The
  catalogue covers transient, detection, installer, environment, timeout, reboot
  and unknown codes; reboot success does not raise an issue. Unknown codes retain
  their raw value, with no invented cause or speculative remedy.
- **Evidence:** saved installation exports carry **intune-reported**. Fresh valid
  markers from the update health scripts add **device-reported** facts. The
  collector matches markers through `updateMarkerId(recipe)`, not recipe record
  IDs; two profiles of one application on a device share the same marker. Static
  inspection and lab execution remain separate evidence levels.
- **Issues and history:** Open is the default filter; Needs a decision, Dismissed
  and Resolved include counts. Resolved rows show time and reason (`recovered` or
  `unpublished`), plus **Resolved after fix** for an observed recovery following a
  fix. Dismissal lasts until class, version or codes change, regardless of device
  counts. Recovery needs a complete report younger than 24 hours and 24 hours
  since the last failure sighting; incomplete evidence cannot confirm it.
- **Attention:** Home links open issues and fixes needing approval to Update health.
  Detection failures on more than 25% of reporting devices raise critical attention.
  Subscribed notifications report new issue fingerprints, pending fixes, applied
  fixes and blocked script states. Emails and notification text use the same terms
  and distinguish content replacement from device recovery. See
  [Update health](UPDATE-HEALTH.md) and [Notifications](NOTIFICATIONS.md).

## Fixes

- **One reviewed action:** rebuild if packaging is stale, then replace the existing
  Intune app's content with a package of the same version. If a current replacement
  package already exists, publish it without rebuilding. The drawer shows evidence,
  the change, retained configuration and saved job progress.
- **Workflow:** Off creates and starts no fixes. Approve first requires a scoped
  operator or administrator decision. Auto-apply approves only detection failures
  under an unpaused Keep up to date or Keep up to date with update rings policy;
  other eligible cases need a person to decide. Proposals expire after 14 days;
  approved work waits up to seven days without progress.
- **Guards:** current failures, fresh complete evidence, same version, changed
  packaging inputs, directory, policy/fix revisions and issue fingerprint are
  checked again at execution. Readiness, validation, rings, health gates and
  deployment/transition/retention/recovery locks remain enforced. Automatic
  publication never exceeds the application's own publishing policy. Every fix
  action is audited; subscribed notifications observe decisions awaiting approval
  and successful application.
- **Measurement:** content replacement leaves the issue open while devices retry.
  The same failure still open seven days later shows **The fix did not resolve the
  failures** and blocks further automatic fixes. Another automatic fix for the same
  application and fingerprint is blocked for seven days after application.
  Observed recovery after a fix does not prove causation.
- Fixes never delete, recreate, uninstall, downgrade, change assignments/targeting,
  or alter rings, dependencies or supersedence. Manual recreation uses existing
  deployment flows; fixes use the existing package-revision service.

## Remediations and update health scripts

- **Customer consent:** the application registration needs administrator consent
  to **DeviceManagementScripts.ReadWrite.All**. Every customer must grant it and
  the console must verify its token role before Remediations writes a package or
  assignment. The platform cannot grant consent. See the updated
  [app registration checklist](APP-REGISTRATION.md).
- **Package:** **FLYTIMP update health**, publisher **FLYTIMP**, runs fixed,
  release-hash-pinned detection and remediation as SYSTEM in 64-bit PowerShell.
  Operators and administrators can inspect source and SHA-256 read-only. Signature
  enforcement is off. Detection reads system markers, IME state, disk space and
  cooldown facts; the scripts make no network calls and download no payloads.
- **Content verification:** every reconcile verifies the published script contents.
  Changed scripts are overwritten with the fixed templates and audited as
  `remediation.updated` with reason `content-drift`. If Graph supplies no script
  content, Settings says the content could not be read back; a stored hash does
  not establish live content integrity.
- **Modes and targeting:** Off unassigns but retains the package. Report only runs
  detection. Report and repair also permits one bounded action: schedule an IME
  restart two minutes ahead when eligible and idle. It requires a failure strictly
  older than 30 minutes, a 12-hour device cooldown, fewer than three actions per
  failed cycle and trusted local facts. Targeted scope derives required application
  assignments; All devices and Selected groups are alternatives. Schedules are
  daily or every 1-23 hours. Settings explains scope widening and missing targets.
- **Evidence and removal:** collections are bounded; device records unseen for
  14 days are pruned. A separate hashed outcome ledger supports a 30-day observed
  recovery window, with no rate below five attempted device/marker pairs. An
  administrator can save Off, then remove the platform-created package by repeating
  the customer name. Devices retain marker/cooldown/log facts and any restart task
  already scheduled. See [Remediations](REMEDIATIONS.md) for the limits and removal.

## Settings and defaults

Only administrators change customer settings or platform defaults in
**Update health > Settings**. Customers inherit Remediations configuration and Fix
workflow separately unless overridden. Reconnecting a customer to a different
directory hides earlier overrides and evidence.

The out-of-the-box defaults are **Report and repair** (`repair`), **Devices that
receive FLYTIMP applications**, **Daily**, and **Auto-apply** (`auto-apply`). They
are design defaults; enrolled-device effectiveness is not yet verified. Script
publication and assignment remain consent-gated. Fixes use existing application
permissions and their separate review and automation guards.

## Upgrade notes

- **One-time rebuild:** changed generator inputs invalidate every package once.
  Applications with update policies rebuild after upgrade; manual-only packages
  need a manual rebuild. Versions already in Intune are not uploaded again.
- **Marker arrival:** rebuilding does not change a device. Devices get the marker
  at their next real update using rebuilt content. A reviewed fix can republish
  changed same-version content without waiting for a new application version.
- **Review current-user profiles:** manifest and structural MSI blockers can stop
  a new build. Review the installation plan and correct context or installer choice.
  Existing Intune content remains deployed until you publish a replacement.
- **Visible permission warning:** package resilience and static inspection need no
  new tenant permission, but because Remediations defaults to `repair`, every
  customer whose app registration lacks `DeviceManagementScripts.ReadWrite.All`
  shows the Home warning **Intune permission missing: DeviceManagementScripts.ReadWrite.All**
  (feature: **Update health scripts**) after upgrade once permissions are checked.
  Nothing is written by Remediations until the tenant administrator grants the
  permission and the token verifies it. To silence the warning for a customer,
  set its Remediations to Off, or change the platform default to Off.
- **Licence and approval:** confirm an Intune licence and Windows Enterprise E3/E5,
  Education A3/A5 or Windows VDA per user eligibility in the Intune Remediations
  blade. Check multi-admin approval for script changes. Pilot one customer and a
  small group before widening scope. See the operator guide's rollout checklist.
- **Notifications:** existing saved event selections stay intact; review new Update
  health and blocked-script events before subscribing. Notifications remain off
  until enabled and follow the saved digest and quiet-hour policy.

## Known limitations

- System-context packages write an HKLM marker. Current-user packages write HKCU;
  the SYSTEM update health scripts do not read those markers.
- Abrupt termination before the PSADT closing callback can leave no new marker.
  A verifier skipped or deferred for a reboot does not establish detection success.
  Slow registration after the last negative retry can produce 69050 before Intune
  performs its own later detection.
- An application identity change leaves the earlier marker on the device; the
  console ignores it and cooldowns bound its repair eligibility. Opting out does
  not erase an existing marker.
- Static inspection gives known blockers and hints. It cannot certify that an MSI
  installs per user or that an install argument changes behavior.
- Reporting scope can be wider than filtered application assignments; a supported
  failed system marker still gates repair. With no required targets, an active
  package can have zero assignments and no device results.
- Device evidence establishes reported facts and observed timing. It does not
  prove that the delayed task ran or that an IME restart caused recovery. Cooperative
  script budgets cannot interrupt a blocked native API call.
- Graph beta managed-device expansion, licensing refusals, multi-admin approval,
  reporting latency and endpoint retry behavior need live acceptance. When device
  identity is unavailable, collections give aggregate counts rather than invented
  device matches. Truncated collections identify their limit.
- An upgrade does not grant consent. Off/removal cannot retract a task already
  scheduled on a device, and Fix workflow Off leaves existing running jobs tracked.

## Verification status

Simulated Graph responses cannot establish live tenant behavior. Intune agent execution, per-user installation with a signed-in user, retry timing and administrator elevation still need verification.

**Acceptance on enrolled devices: pending.** Check the following items.

1. Intune's representation of 69050: raw, 16-bit HRESULT or another form.
2. Whether a new content revision gives failed devices a fresh attempt.
3. `deviceRunStates` managed-device expansion, page sizes and latency.
4. Whether restarting IME triggers useful re-evaluation of failed applications.
5. Graph behavior without a Remediations licence.
6. Multi-admin approval behavior for script uploads.
7. Current-user marker and health-script behavior, gated with user installations.

Verification also calls
for disposable-guest coverage of per-user installation and enrolled-device retry
timing, no-user-signed-in and administrator elevation checks. Neither Report and
repair nor Auto-apply is described as verified on enrolled devices.
