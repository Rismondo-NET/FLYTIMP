# FLYTIMP · Update self-repair

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

## What it does and does not do

Open **Rollouts > Update health** in the customer workspace. The console groups failed
Intune device reports into issues, explains documented error codes, and offers a
same-version package fix when packaging inputs have changed. It observes subsequent
reports to measure recovery. Unknown codes keep their raw value.

| Part | Purpose | Prerequisite |
| --- | --- | --- |
| Package resilience | Record install outcomes, verify detection and keep failed update-only apps applicable | Rebuilt package with resilience enabled; no new tenant permission |
| Update health | Classify saved Intune reports, raise issues, show evidence and Home attention | Connected customer, platform publication and complete device reports |
| Fixes | Rebuild if needed and replace an existing app's content with the same version | Enabled Fix workflow, fresh failures, changed packaging inputs and publication gates |
| Remediations | Run our update health scripts for device evidence and a bounded agent restart | Customer consent, qualifying licence, scope and schedule |

Remediations is the Intune feature; **update health scripts** is our package. A fix
changes package content, not the application version. The scripts request evaluation;
they do not install software. Applied fixes and observed recovery do not prove what
caused a device to recover. See [package resilience](UPDATE-RESILIENCE.md),
[Update health](UPDATE-HEALTH.md), [Remediations](REMEDIATIONS.md) and
[static installer checks](STATIC-INSTALLER-CHECKS.md) for the detailed contracts.

## What happens on a device

An Install deployment records a small marker in the 64-bit HKLM registry for a
system package, or HKCU for a current-user package. A failed installer records
`failed`, phase `install`, its original exit code and a consecutive attempt count.
Retry, cancellation and configured deferral outcomes leave the marker unchanged.
Registry failures log a warning and do not alter the exit code.

After installer success, the package runs its generated detection in a child
64-bit PowerShell process, retrying negative detection at 0, 5, 15 and 30 seconds
within a nominal 120-second budget. Four completed negative results record phase `verify` and exit code
**69050 (DETECTION_AFTER_INSTALL)**. Successful detection records `ok` and resets
attempts. Reboot outcomes preserve the reboot code and defer verification. Missing,
unreadable, locked or unparseable detection, an unstartable child, missing completion
token or an exhausted budget records `ok`, preserves the installer code and adds a
`verification-skipped` log entry; this is not proof of detection. Repair deployments
do not write markers; successful Uninstall deletes the application's marker.

An update-only requirement accepts the usual older-version rule **or** a matching
failed marker when the old installation disappeared. An equal or newer detected
version still blocks the update; custom requirement scripts remain the operator's
responsibility. Detection itself is unchanged. Microsoft documents retry codes as
three attempts five minutes apart and global re-evaluation on a 24-hour cadence.
These timings do not guarantee a particular device's next attempt. See
[Win32 app retry behavior](https://learn.microsoft.com/en-us/intune/app-management/deployment/add-win32).

Markers use **marker identity** `updateMarkerId(recipe)`, derived from application
identity, not the recipe record ID. The registry value keeps the name `RecipeId`
and the device JSON key keeps `r`. Two profiles of one application on a device
share a marker. Changing identity fields creates another marker identity; the
console ignores the old marker and device cooldowns still bound its actions.

Scheduled Remediations detection reads system markers and local environment facts.
In Report and repair, an eligible failed marker can arrange one agent restart two
minutes ahead. The running script exits before the scheduled task restarts the
Intune Management Extension service. Detection-only assignments report without
repair. HKCU markers are outside the SYSTEM scripts' coverage.

## Settings and defaults

Administrators change customer settings in **Update health > Settings > Customer
settings**, and expand **Platform defaults** on the same page to change inherited
defaults. Operators and viewers read settings. Each customer can override the
whole Remediations configuration and Fix workflow separately; **Reset to platform
default** restores inheritance. Changing customer directory hides old evidence and
overrides and returns the customer to inherited defaults.

| Setting | Choices | Out-of-the-box default |
| --- | --- | --- |
| Remediations | Off (`off`), Report only (`report`), Report and repair (`repair`) | Report and repair |
| Scope | Devices that receive FLYTIMP applications (`targeted`), All devices (`all`), Selected groups (`groups`) | Devices that receive FLYTIMP applications |
| Schedule | Daily, or every 1-23 hours | Daily |
| Fix workflow | Off (`off`), Approve first (`approve-first`), Auto-apply (`auto-apply`) | Auto-apply |

Targeted scope derives required assignments of live platform publications; available
and exclusion assignments supply no targets. Filters are omitted, so script reporting
can reach a wider population; repair still requires a valid system marker. An
all-device target or more than 100 distinct required groups collapses to all devices
with a visible note. Above 200 applications, select an explicit scope. No required
assignments means no script assignments. Daily runs once at a deterministic
customer-specific time between 01:00 and 05:00 in device local time.

Remediations writes nothing to the tenant until its administrator grants the
application permission **DeviceManagementScripts.ReadWrite.All** and a fresh
customer token verifies it. An upgrade never grants consent or authorizes script
changes by itself. The platform cannot grant the permission. Fixes use the existing
application publication permissions and separate guards. See
[app registration](APP-REGISTRATION.md) for the permission checklist.

## What is automatic and what needs a person

The two settings control independent paths. Below, "enabled" Fix workflow means
Approve first or Auto-apply. Operators need access to the customer; only
administrators change script settings or request script reconciliation.

| Action | Trigger under the settings | Guards | Audit or evidence |
| --- | --- | --- | --- |
| Classify | Scheduler in every mode, including Off | Connected directory, live platform publication, complete device export younger than 24 hours | Classification and labeled evidence in the issue; evaluation failures: `updateHealth.tick.failed` |
| Raise an issue | Scheduler in every mode | Current failed devices and class/version/code fingerprint | `updateHealth.issue.raised`; Home and subscribed `update-health.issue` notifications |
| Propose a fix | Enabled: scheduler or scoped operator/administrator; Off: none | Open issue, current failures, eligible class, same version, fresh evidence, packaging staleness | `updateHealth.fix.proposed` |
| Approve | Approve first: scoped operator/administrator; Auto-apply: scheduler for eligible detection failures, otherwise a person; Off: none | Reviewed directory, incident, fingerprint, fix revision and plan; automatic approval also requires the target publication inside the current unpaused current/rings publishing scope and no conflicting work | `updateHealth.fix.approved`; automatic approval is recorded on `updateHealth.fix.proposed` |
| Rebuild | Scheduler after approval if latest package inputs are stale; Off starts no new work | Reviewed inputs, directory/settings revision, fresh evidence before starting, job/transition/retention locks | `updateHealth.fix.building`, saved build job |
| Republish | Scheduler after approval, or after rebuild; already current replacement content needs only publication | Live and reviewed publication/build versions must match, changed build key, package-revision readiness/validation/storage gates, rings/health gates; automatic publication rechecks its policy and scope before activation | `updateHealth.fix.publishing`, `updateHealth.fix.applied` or `updateHealth.fix.failed`, saved publication job |
| Publish scripts | Report only/Report and repair: worker, or administrator's Reconcile now; Off creates none | Verified consent, directory/settings revision, fixed content, unique package identity, tenant acceptance | `remediation.published`, `remediation.updated`; content replacement after drift uses reason `content-drift` |
| Assign scripts | Worker or administrator's Reconcile now; report: detection only; repair: detection and repair; off: empty assignments, package kept | Same consent/directory/revision checks; derived or validated targets, schedule, read-back equality | `remediation.assigned`, `remediation.unassigned` |
| Restart Intune agent | Repair assignment only: eligible device script schedules the fixed task; report/off: no new restart | Failure strictly older than 30 minutes, IME running, no blocking installer host, trusted log/cooldowns, no pending task, 12-hour device cooldown, at most three actions per failed cycle | Device JSON, cooldown records and rotated remediation log; no console claim that restart executed |

Fixes never delete, recreate, uninstall, downgrade, change application assignments
or targeting, or alter rings, dependencies or supersedence. The scripts do none of
those actions either. Explicit administrator removal deletes only the platform-owned
script package. Recreating an application remains a manual task through existing
deployment flows. Notifications do not approve or execute a fix; see
[notifications](NOTIFICATIONS.md).

Automatic scope follows the application's current publications. A selected Update
inheritance source or a policy pinned to Update does not authorise an Installation
fix. Missing or excluded sources retain a proposal with a reason and require an
operator decision. Scope is checked again at execution and activation; a later
scope change withdraws automatic approval and holds the existing job for review.

## Waits that resolve themselves

Every wait has a clock, a visible reason after 6 hours and an exit. These rules
apply to jobs, rollouts, campaigns, content refreshes and fixes:

- **Ownership changes keep the clock.** When the work a job waits for changes
  between running by itself and needing an operator, the 6-hour attention item
  keeps counting from the start of the wait. The 14-day limit still applies only
  to time spent waiting on work the platform runs by itself, and never to a wait
  for a rollout, directly, through the work it waits for, or through a campaign
  target in its rollout step. A blocker that finishes while the work waits for
  something that waits for it keeps the wait's owner and clock.
- **Held jobs belong to an operator.** A queued package update whose fix is
  proposed or waiting counts as operator-owned, whatever the fix waits for, and so
  does an automatic upload held by paused updates. Newer work keeps waiting behind
  it instead of ending its wait after 14 days.
- **Cancel states only confirmed facts.** Cancel always closes the package update.
  It records what Intune showed, such as a missing app, only after two matching
  reads at least 5 minutes apart. A single read is recorded as an unconfirmed
  observation with a notice to check the app.
- **Companion target reviews wait with a clock.** A companion waiting for a review
  of the Available app targets backs off like other waits and raises one attention
  item after 6 hours that links to the deployment review.
- **Publication configuration locks are always released**, also when the local
  store fails before configuration starts.
- **A lost staging response is reused.** Continue resumes the recorded content
  version and file. A file whose POST response was lost is not posted again within
  the 5-minute settle window. The files are listed again before commit and before
  the staged content is handed on for activation, also when committed content is
  resumed; if the lost file appears after a second POST, the run stops there with
  "Multiple staged files found" for review.
  A file that appears only after staging has finished is not checked again.
- **Error text never carries a storage signature.** URL query strings and SAS
  signatures are removed from PowerShell error text before it is stored or shown.
- **Resume and approve never fail on a waiting update.** A rollout keeps its own
  place in line, and a package update that waits for the rollout never holds it
  back. Other conflicts make the rollout wait with the standard clock and raise a
  "Rollout is still waiting" attention item after 6 hours.
- **A fix approval is paused, for up to 14 days, while an operator owns the
  wait.** Time spent waiting for paused updates or a reconnected customer is added
  back to the approval, at most 14 days in total per fix, and the API returns the
  resulting `effectiveExpiresAt`. After that the approval expires as before
  ("approval-expired"), also during the wait. Cancel works on a waiting or
  unstarted fix, also after its approval expired, unless its own build or publish
  job is still queued or running; that job is cancelled from the package update in
  Job history. A fix whose own build or publish job failed, was interrupted or was
  cancelled is settled as failed, also during an operator wait. A fix whose own
  publish has succeeded is always recorded as applied, even when it is cancelled
  or its approval expires afterwards.
- **A waiting job never holds back the work it waits for.** A desired
  configuration plan keeps its place in line from its review: earlier work goes
  first until the plan starts writing, and an assignment queued because of the plan
  never stops it. Against a queued job that has not written, the older of plan and
  job goes first, on both sides. A plan that has to wait stays queued with the
  standard back-off and its reason instead of stopping as partial, also when an
  operator starts it behind earlier work: the start succeeds and says why the plan
  waits. Its execution lease still ends the wait. A partial plan that never wrote a step holds nothing
  back as if it were writing. A started plan and an active rollout compare their
  places in line the same way: an earlier rollout, including one created by a job
  the plan was already waiting for, makes the plan wait with a clock, and a later
  rollout's ring goes ahead of a plan that has not written. An active version
  transition meets a plan the same way, and a plan that never wrote also waits for
  an active Intune configuration operation or retention plan, which never yield to
  it. A plan that never wrote never turns partial because of other work. A guided deployment and its jobs keep the deployment's place in
  line, so a package update waiting for the deployment never holds those jobs back.
- **A version transition waits for earlier work with a clock.** Starting or
  resuming a reviewed transition behind an older queued job, or meeting a rollout
  with an earlier place in line, makes the transition wait with the standard
  back-off and a "Version transition is still waiting" attention item after 6
  hours. After 14 days waiting on other platform-run work it stops for review and
  changes nothing. A wait for an earlier rollout has no 14-day limit, because rings
  with long delays legitimately run longer: the rollout finishing or being
  cancelled ends it, and a rollout that needs a person makes the item critical. A
  rollout has one place in line, used everywhere: its campaign target's, else that
  of the job or guided deployment that created it, else its own. Only the order decides
  between a transition and a rollout: an older rollout makes the transition wait
  with a clock, and a younger rollout waits for the transition in ring dispatch.
  A transition is never cancelled or failed because a rollout exists; only the
  assignment scope check (the deployment's assignments changed since the
  transition was reviewed) stops it for review. A reviewed transition also waits
  with a clock for an Intune configuration operation and for the new version's
  publication configuration; one handed back to an operator makes the wait
  critical but never cancels the transition. A new transition still cannot be
  created while a rollout of the profile is active, or while a desired
  configuration plan owns the application. Ring dispatch compares the same
  two places in line, so the earlier rollout's ring goes ahead instead of waiting
  for the transition; a transition that has started writing always goes first,
  and the rollout waits for it with a clock.
- **A long wait shows who can end it.** The "still waiting" attention items for
  delivery jobs, rollouts, version transitions, guided deployments and campaign
  targets follow the blocker's live owner. Platform-run work keeps a warning that says the wait
  continues automatically. A blocker only a person can end, such as a paused
  rollout or a ring waiting for approval, makes the item critical and names the
  step: resume, approve, retry or cancel. A rollout or version transition that is
  itself waiting counts only as what it waits for: when that is work only a person
  can end, the work behind it is shown as waiting for a person, a guided deployment
  behind it stops for attention at once, and a version transition behind it is
  never stopped by the 14-day limit. A guided deployment that blocks other work
  counts the same way: platform work while it advances by itself or waits for
  platform work, a person's once it stopped for attention or waits for a person.
- **Configuration work without an owner is closed or handed back.** Every Intune
  configuration operation records who started it: the automatic publication
  configuration, an operator, a version transition or a hand-over. A running or
  transiently stopped operation that the automatic publication configuration
  started is closed after 5 idle minutes once its publication has finished or no
  longer exists, keeping its applied changes. One an operator started, or one whose
  starter earlier releases did not record, is never closed: it goes back to an
  operator with a critical attention item. An earlier-release operation that its
  publication's configuration still owns is left to that work. A handed-back
  operation is never resumed automatically: the upload job and the configuration
  retry stop the publication's configuration for review instead. An operator
  resumes it by applying the publication's configuration or retrying it from the
  console; one such action ends the hand-back. When a resume from the configuration
  page completes the operation, the publication's full configuration runs next,
  every stage as its configuration retry runs them, so one action unblocks the app
  when nothing else is wrong. The publication is completed only when every stage
  succeeds; otherwise it keeps the error of the stage that failed. The
  hand-back ends only once the resume holds the configuration lock, has read the
  target app and starts its first step, just before that step writes; a resume that
  fails before that leaves the operation handed back. A
  publication configuration started from any console request, such as publishing
  a build whose upload is reused, is recorded as started by an operator. An
  operation that does not belong to a publication, or whose publication was
  deleted, cannot be resumed: its item offers only to review and cancel it, and
  the configuration view marks it as not resumable. Hand-over journals keep their own recovery and a version transition
  closes its own operations. A pending publication configuration that no automatic
  step can finish (no package, or its attempts used up) goes to an operator for
  review with a critical attention item, and paused automatic updates make such a
  wait operator-owned. Package cleanup removes only package files, never the build record a
  configuration retry needs. A version whose build record is missing cannot be
  retried: its item says to remove the version or publish the application again,
  and the retry refuses with the same advice.
- **A guided deployment waits for earlier work with a clock.** When earlier
  platform-run work on the application goes first, the deployment stays active and
  waits with the standard back-off and its reason, raises a "Guided deployment is
  still waiting" attention item after 6 hours, and continues by itself once that
  work is gone. After 14 days it stops for review and changes nothing, unless it
  waits for a rollout, directly or through the work it waits for. A queued or
  running desired configuration plan, also one that is itself waiting, counts as
  platform-run work, because its execution lease ends it. Work only a person can
  move on, such as the deployment's own failed configuration or a desired
  configuration plan in review or partially applied, still stops the deployment
  for attention straight away.
- **A long-held application lock is visible.** Work waiting behind the per-app lock
  keeps one attention clock while different operations take turns holding it; the
  back-off and the 14-day limit still start again for each holder. When one holder
  keeps the lock for more than 6 hours, a critical attention item names the
  application and its holder (the job, version transition, rollout, retention
  plan, publication configuration retry or the operator whose console request
  holds it) with a link to it. A version transition also holds the customer's
  Intune configuration lock while its steps run. A job that belongs to a guided deployment or campaign is named as the job. The lock is never released, taken over or expired
  automatically, and the item clears when the holder releases it.
- **Ring group validation runs outside the per-app lock.** Only the group and
  filter validation of a rollout ring runs before the lock; every other step runs
  under it. Ring targets changed during validation are validated again on the next
  pass, and a pass skipped because the lock is held changes nothing. A successful
  validation is reused for the same targets for 15 minutes, so a ring waiting for a
  health gate or maintenance window does not read Graph on every pass; the write
  is still guarded under the lock. While the customer's write gate is closed (the
  customer is disconnected or its directory changed), validation is skipped and
  reads nothing from Graph; the ring waits for the gate under the lock as before. A transient validation failure retries on the
  delivery back-off without counting as a delivery attempt and keeps the ring's
  wait clock. A ring whose write is still unconfirmed skips this validation, which
  ran before that write, and a validation failure while a write is unconfirmed
  never counts, so expiry reconciliation can still settle the write. Validation
  failures have their own count of consecutive failures,
  which a successful validation resets; six in a row pause the ring with the usual
  "Delivery retries were exhausted" message, as before. An authentication failure
  keeps its token-refresh retry.
- **Stored error text is redacted when shown.** Job details (including earlier
  attempts), the automation job reads, the activity list, attention items
  (including stalled-update details, which are never shortened) and notification
  history follow one rule for every stored string, including strings in lists and
  every field of an attention item, such as a source issue's message or an item's
  detail. A signed URL (a query with a parameter named for a signature, such as
  `sig`, `api_sig` or `oauth_signature`, also as its first parameter) and a loose
  signature (also in a fragment or after an encoded `&amp;`) are redacted everywhere. Fields named for an error or a failure also lose every
  other URL query, because error text can quote a credential without a signature
  name. Error text also hides command-line password values, Digest credentials,
  password element contents and token assignments. This includes passwords
  passed to `net user`. After a password option, a following switch,
  `$variables`, `(…)`, `*` and a few ordinary words such as `is` and `must` stay
  visible. A password argument, a Digest
  credential or a quoted token hides the rest of that line, including any later
  switches or diagnostics. A password element ends at its closing tag on the same
  line. An unquoted token ends at whitespace, an ampersand or a semicolon.
  In JSON logs up to 256 KiB, these rules apply inside strings and a password
  option in an argument list hides the next item. Larger logs use the line rules.
  Every other field, including a job's message, its result, its stored
  request and an attention item's detail, keeps an unsigned URL readable, such as
  a vendor download link with a query. Only the presentation is redacted; stored
  records are not rewritten.

### Who waits for whom

Work on one application takes its place in line when it is reviewed or queued.
Earlier work goes first, and work that has started writing always goes first.
What happens to the work behind it depends on who can end the blocking work.

**Who can end the blocking work**

| Blocking work | The platform ends it by itself | Only a person can end it |
|---|---|---|
| Job | Running, or queued without a hold. A failed or interrupted job only while a guard still counts it: an upload whose outcome is still being checked, an assignment that attempted a write while its read-back is checked, or a package update Intune may still activate | A package update whose fix is proposed or waiting, an automatic upload held by paused updates, a failed upload or assignment write whose check was handed to an operator, or a job that waits for work only a person can end |
| Rollout | Active, with no ring waiting for approval or in error | Paused, a ring waiting for approval or in error, or waiting for work only a person can end |
| Version transition | Active | Planned, in review, paused, failed or partially applied, a ring waiting for approval or in error, or waiting for work only a person can end |
| Desired configuration plan | Queued or running, also while it waits | In review or partially applied |
| Guided deployment | Active, advancing by itself or waiting for platform work | Stopped for attention, or waiting for work only a person can end |
| Campaign target | Pending, running or waiting for platform work, including its own rollout while that runs | Stopped (failed or blocked), its campaign partially done, its current step job failed, interrupted or cancelled without a retry of that step, or waiting for work only a person can end |
| Intune configuration operation | Running, or stopped by a temporary error (partially applied with a transient failure class) | Partially applied with any other failure class: handed back to an operator, started by an operator, or without an owner, including one whose publication configuration was handed to an operator |
| Retention plan | An approved or running automatic cleanup | Any other retention plan |
| Publication configuration | Pending | Failed, handed to an operator, or held by paused updates |
| Application lock | Always; a lock held for more than 6 hours raises its own critical item | — |

A blocker that has finished, been cancelled or no longer exists holds nothing.
A failed or interrupted job that no guard counts any more has finished too.
Work that waits for a record which itself waits for such a blocker keeps
waiting as platform work, on the same clock and without a critical item, until
the record in the middle checks again and passes it. Only a chain of waits that
leads back to a record already on it counts as waiting for a person. When a
chain does end at work only a person can end, the critical item names and
links the record at the end of the chain, such as a paused version transition
behind the rollout that a campaign target waits for, with its next step.

**What the waiting work does**

| Waiting work | Behind work the platform ends | Behind work only a person can end | How the wait ends |
|---|---|---|---|
| Job (assignment, upload, package update) | Waits with a clock; "Delivery is still waiting" warning after 6 hours | Waits; "Delivery is waiting for a person" critical item after 6 hours that names the step | Continues once the blocker is gone. After 14 days behind platform-run work it stops for review; never while it waits for a rollout or for a person |
| Rollout (ring dispatch) | Waits; "Rollout is still waiting" warning after 6 hours | Waits; "Rollout is waiting for a person" critical item | Continues once the blocker is gone; no 14-day limit |
| Version transition (start, resume, each ring) | Waits; "Version transition is still waiting" warning after 6 hours | Waits; critical item; never cancelled | Continues once the blocker is gone. After 14 days behind platform-run work other than a rollout it stops for review and changes nothing |
| Desired configuration plan that has not written (no Graph write dispatched) | Stays queued with its reason | Stays queued with its reason | Continues once the blocker is gone. Its 2-hour execution lease ends the wait; the plan is then partial for review, with nothing written |
| Guided deployment | Waits; "Guided deployment is still waiting" warning after 6 hours | Stops for attention at once ("Deployment needs attention") | Continues once the blocker is gone. After 14 days behind platform-run work other than a rollout it stops for review. A stop ends the wait; after a resume, a new wait starts a new clock |
| Campaign target (its rollout step) | Waits; "Campaign target is still waiting" warning after 6 hours | Waits; "Campaign target is waiting for a person" critical item | Continues once the blocker is gone; no 14-day limit |

**Where a pair behaves differently**

- A direct assignment while a ring rollout is active fails at once, so that an
  operator decides. This is unchanged since 0.54.2.
- An open guided deployment or campaign target holds back automatic uploads
  only. Direct assignments, rollouts, version transitions and desired
  configuration plans are not held by it; its own jobs wait like any job. An
  upload held by a campaign target in its rollout step has no 14-day limit: the
  rollout is the exit.
- Jobs do not wait for other jobs by their records; a job that writes holds the
  application lock. Of all jobs, only package updates hold a ring dispatch back
  by their record: one ahead in line, writing, or awaiting its activation.
- A campaign target starts its rollout while the application lock is held:
  starting it writes nothing to Intune, and the rollout's ring dispatch then
  meets the lock.
- While the application lock is held, ring dispatch and version transitions skip
  a pass and try again; the lock's own item covers a lock held for more than 6
  hours. While an automatic cleanup runs, ring dispatch and guided deployments
  pause the same way. Nothing is recorded as a wait in either case.
- A desired configuration plan writes no step while another writer holds the
  application lock: it waits with its reason, and its execution lease ends the
  wait.
- A version transition cannot be reviewed while a desired configuration plan owns
  the application, and a plan cannot be reviewed while a transition does. A plan
  and a transition both active from before this release meet by order: the
  earlier one, or the one that has written, goes first.
- A waiting record never blocks the work it waits for. A transition, plan,
  rollout, guided deployment or job that has not written never refuses the work
  its own wait names, directly or through the wait of the record it waits for.
  The publication configuration retry, an operator's configuration retry and an
  operator's resume of a handed-back operation act for their publication and
  operation, so they go ahead while a transition or plan waits for them; the
  waiting record then continues.
- A version transition that has written and publication configuration follow one
  rule, in the transition's own wait and in the guard alike: the configuration of
  the transition's own source and target publications (and their Intune
  configuration operations) goes ahead and the transition waits for it; any other
  publication configuration waits for the transition. A configuration retry that
  is refused before it starts leaves a completed publication, or one handed to an
  operator, exactly as it was, so the automatic retry never takes it over.
- The same rule covers an assignment job whose write was already sent: its
  read-back and settlement are not a new write, so a transition that has written
  lets them through and waits for them. Once the read-back shows the write did not
  land, a new write of that job waits for the transition instead.
- A desired configuration plan's own writes, including its dependency steps, are
  checked as the plan's work: a later transition waiting for the plan never
  refuses them.
- Starting or resuming a reviewed version transition while a retention plan
  protects one of its applications makes it wait with the standard clock and
  reason, as behind other work; a new transition review is still refused.
- Starting a reviewed desired configuration plan behind a package update makes it
  wait with its reason, as behind other work, and its execution lease still ends
  that wait. Resuming a partial plan that has written stays refused.
- A retention plan never waits for a desired configuration plan; a plan that has
  not written waits for it.
- An Intune configuration operation keeps no wait of its own. An apply that meets
  other work is refused to whoever started it, and the publication configuration
  retry stays pending and tries again. That includes a desired configuration plan
  that has written, or one that waits for something else: the operation then waits
  for the plan in this way.
- A plan that waited for a configuration which changed its reviewed application
  (a full publication configuration rewrites the app's installer settings) stops
  for review when it continues ("Live configuration changed after review") and
  changes nothing.
- One rollout, one version transition, one desired configuration plan and one
  open guided deployment can be active per application.

## Failure classes and what to do

These classes and codes come from the reviewed
[failure catalogue](../catalog/update-failure-classes.json). A documented code
establishes its meaning, not the root cause. Factory code matches require a build
that declares resilience, including their 16-bit HRESULT forms.

| Class | Meaning and typical cause | Console next step | By hand |
| --- | --- | --- | --- |
| `transient` | Another installation is in progress: 1618 / 0x80070652 | Wait for Intune to retry | Check the other installation's progress; do not force another installer |
| `detection` | Target not detected: 0x87D1041C, or package verification 69050 / 0x00010DBA / 0x80070DBA; installer success and detection can disagree | Review detection and package revision; offer an eligible same-version fix | Compare detection with the installed target version and installer log, correct the profile, review a content revision |
| `installer` | Fatal MSI error: 1603 / 0x80070643; code alone gives no cause | Investigate reported evidence; packaging staleness can permit a reviewed fix | Read the installer log before changing arguments or prerequisites |
| `environment` | Identity guard 69041 / 0x00010DB1 / 0x80070DB1, or elevated HKCU uninstall refusal 69042 / 0x00010DB2 / 0x80070DB2 | Investigate the environment | Check installation context and executing identity; do not bypass the guard |
| `timeout` | Monitoring ended while installation continued: 0x87D300C9, based on a support answer and labeled probable | Investigate reported evidence; reviewed fix only when packaging is stale | Check silent switches, installer processes and logs |
| `reboot` | Successful install needs/initiated restart: 3010 / 0x80070BC2 or 1641 / 0x80070669 | No failure issue | Complete the restart under the customer's policy |
| `unknown` | No documented match; preserve the raw code | Investigate; reviewed fix eligibility identifies stale packaging, not a cause | Collect logs and documented vendor guidance before choosing a remedy |

## Evidence labels

| Label | What it means | Freshness |
| --- | --- | --- |
| `static` | Inspect installer structure/arguments without execution | Must match the payload and relevant argument inputs; rebuild after changes |
| `intune-reported` | Saved installation-status export | Complete device collection younger than 24 hours; timestamps at most five minutes ahead; failed status changes within 14 days of the snapshot |
| `device-reported` | Valid package marker returned by health detection | Same device, marker identity and target version; observation younger than 24 hours, at most five minutes ahead |
| `lab-verified` | Execution observed through the VM validation workflow | Must apply to the reviewed build and validation inputs; no fixed time-to-live |

Stale/incomplete reports cannot establish recovery or authorize new fix work.
Device evidence supplements Intune evidence; it does not establish lab validation.
The console never claims that static inspection proves successful installation,
that a recognized property has an effect, or that a recorded restart request or
content revision caused recovery. Five attempted device/marker pairs are required
before displaying a 30-day observed recovery rate. Attempts inside that window define
the cohort; only their later, in-window recoveries count, so recovery never exceeds
100 percent.

## Rollout checklist

1. Plan the 0.41.1 rebuild wave for the transform/property and verification fixes. Changed generator inputs invalidate every package
   once; applications with update policies rebuild after upgrade, and manual-only
   packages need a manual rebuild. Versions already in Intune are not uploaded again.
   Devices receive the marker at their next real update using new content. A fix can
   republish a same-version package when its reviewed inputs differ.
2. Review inherited settings before granting consent. With the default `repair`,
   every customer registration missing `DeviceManagementScripts.ReadWrite.All`
   shows Home warning **Intune permission missing: DeviceManagementScripts.ReadWrite.All**
   (feature: **Update health scripts**) after upgrade once permissions are checked.
   Nothing is written by Remediations until consent is verified. To silence it,
   set that customer's Remediations to Off or change the platform default to Off.
3. Ask the tenant administrator to grant the application permission. Confirm an
   Intune licence and Windows Enterprise E3/E5, Education A3/A5 or Windows VDA per
   user eligibility. An Intune Service Administrator must confirm the licence in
   the Intune **Remediations** blade before first use. See
   [Microsoft's prerequisites](https://learn.microsoft.com/en-us/intune/device-management/tools/deploy-remediations).
4. Check the tenant's multi-admin approval policy for script publication. If the
   console reports approval required, complete that review in Intune before retrying.
5. Pilot one customer and a small selected group. Review exact scripts/hashes and
   begin with Report only and Approve first if you need observation before repair.
   Those are rollout choices, not the code defaults. Inspect enrollment results
   before widening scope or relying on Auto-apply.
6. Read Issues by class, evidence age and next step; counts describe reporting
   devices, not the entire target population. Review proposed changes in the drawer.
   Dismissal lasts until class, version or codes change, not device counts. Check
   resolved history and observed recovery separately from publication success.
7. Roll back by saving Remediations Off and Fix workflow Off. Off unassigns scripts
   immediately despite a persisted error backoff and keeps the package; running fix
   jobs remain tracked. To remove the cloud script package, follow the next section. Disabling resilience requires a profile opt-out
   and a rebuilt/reviewed application package; it does not erase an existing marker.

## Verifying in the Intune portal and removing everything

In **Devices > Manage devices > Scripts and remediations > Remediations**, find
**FLYTIMP update health**, publisher **FLYTIMP**. Confirm SYSTEM, 64-bit execution,
signature enforcement off and the exact detection/remediation content. Review
assignments: required application targets, all devices or selected groups, the saved
schedule, and detection-only versus remediation enabled. Read device pre/post
detection output and remediation decisions, including skips. See
[Microsoft's portal workflow](https://learn.microsoft.com/en-us/intune/device-management/tools/deploy-remediations).

The service verifies published script content on every reconcile and replaces changed
content with the fixed release templates (`remediation.updated`, reason
`content-drift`). After create or PATCH it reads the package back and verifies
identity, execution settings and readable pinned content before assignment. A readable mismatch is an
error and leaves content unverified. When Graph supplies no script content, Settings
says content could not be read back; a stored hash alone is not proof of published content.

Save **Off**, then **Remove package** in Update health Settings and repeat the exact
customer name. The console verifies empty assignments before deleting only its
recorded platform-created package. Ownership requires the persisted directory-bound
creation identifier or a durable successful create response for that exact package ID.
A name match after an uncertain POST grants no removal rights; the identifier permits
recovery after restart, including explicit removal without re-enabling repair.
Adopted or renamed packages cannot be removed through this action. It clears console
device evidence and the outcome ledger.

For a legacy 0.41.0 package without creation proof, Off still manages the recorded
matching identity, but the old ownership flag and name confirmation cannot authorize
deletion. If no directory-bound successful create response was retained, verify the
recorded ID and creation history in Intune, confirm empty assignments and remove it
through the portal. Off unassigns a renamed non-global package by its recorded ID,
including a legacy or adopted record. Removal still requires matching identity and
creation proof. An unresolved or changed global package stays tracked and blocked;
reconciliation never creates a replacement for it.

Devices retain application markers, cooldown records, the log folder and any restart
task already scheduled. These facts do not execute code on their own. An already
scheduled task can still request its one bounded restart; cloud removal does not
cancel it. If needed, an endpoint administrator can cancel the fixed pending
`FLYTIMP-ImeReevaluate` task after disabling repair. Successful application uninstall
removes its marker. Preserve local facts during investigation; no recurring local
repair remains after script assignments and pending tasks are gone.

## Troubleshooting

| Remediations state | Cause | Action |
| --- | --- | --- |
| `inactive` (Off) | Off and no assignments remain; no package is a local no-op without scripts consent or warnings | Enable a consented mode to collect evidence, or remove a retained package with ownership proof |
| `needs-permission` | Required role absent, stale/unverified check or Graph access refusal | Grant consent, Test connection, then Reconcile now; removal/unassignment also needs permission |
| `blocked` | Tenant/configuration refusal below | Resolve the stated cause, then Reconcile now |
| `pending` | Current settings/targets have not been reconciled | Wait for the worker or use Reconcile now |
| `active` | Publication and desired assignments verified, possibly zero targets | Check required assignments if no results; allow the assignment schedule and reporting latency |
| `error` | Temporary Graph/network failure or assignment read-back mismatch | Review connection and assignments; publication retries after the displayed delay (five minutes to six hours). Off, removal, unassignment and reductions that only disable repair or remove existing targets bypass it; added targets, schedule changes and content patches wait |

| Blocked reason | Cause | Action |
| --- | --- | --- |
| `duplicate-script-packages` | Multiple matching non-global packages | Review in Intune and retain the intended package; console does not choose or delete duplicates |
| `application-limit` | Targeted scope exceeds 200 published apps | Select All devices or explicit Selected groups after scope review |
| `package-identity-changed` | Recorded name, publisher or global status changed; ID and exposure facts are retained | Review the recorded ID in Intune; Off can unassign the recorded non-global package after a rename; restore its identity before publication, or review a global package in the portal |
| `license-required` | Graph refuses the tenant's licence | Confirm qualifying licensing in the Remediations blade |
| `approval-required` | Graph requires tenant approval | Complete multi-admin approval in Intune |
| `endpoint-unavailable` | Graph returns 404 for the script endpoint/object | Check tenant feature availability and package existence, then retry |
| `invalid-request` | Graph rejects configuration with 400 | Check selected groups, scope and schedule; retain diagnostics for the maintainer if valid settings still fail |

A fix is **not applicable** when workflow is Off, the issue is closed or has no
current failures, evidence is stale/incomplete, the class needs another next step,
the publication/recipe/build is unavailable, a release check is pending, a newer
version is available, or the published package is already current. Changed inputs,
directory, policy revision or issue fingerprint require a fresh review. Active
rollout, transition, retention/recovery or job locks can make approved work wait.
Proposals expire after 14 days; approved work after seven days without progress.

A live version mismatch stops content replacement with a request to review the
current publication again. The displayed live version is part of the saved review,
for both platform publications and adopted bindings, and is checked immediately
before activation.

If activation succeeded but verification or local finalisation failed, open the
saved job in Packages and jobs and use **Continue package update**. It verifies the
already-active reviewed checkpoint without another remote write, even when the fix
has become Failed or its automatic policy is no longer authorised. **Cancel
package update** also verifies and completes an already-active checkpoint;
otherwise it closes the update in any state that has not finished, before its
next write to Intune. **Continue package update** closes an update that stopped
14 or more days ago without switching on its content, and asks for a new review. Both recovery paths retain
directory, installation-context and package-integrity checks. Successful recovery
finalises publication, fix and job together and releases the application's guard.
Further staging or activation still requires current authorisation. Existing
stopped jobs and terminal fixes from earlier releases use these same paths.

An applied fix leaves the issue open until a usable collection shows no failures
for its class and 24 hours have elapsed since the last failure sighting. Missing
reports cannot close it. Unpublishing resolves after the same hold with reason
`unpublished`; report recovery uses `recovered`. A dismissed issue stays dismissed.
The same failure still open seven days after a fix shows **The fix did not resolve
the failures** and blocks further automatic fixes. A later observed recovery can
show **Resolved after fix**, without asserting causation. Settled issue history
expires after 90 days without sightings or changes.

Fresh failure after resolution starts another incident, resets its first sighting
and measurement, and retains the earlier observed success on the durable fix.
It cannot label that earlier success ineffective. The independent seven-day
cooldown still blocks another automatic fix for the same application and failure
fingerprint; after that interval a new incident can receive a new automatic fix.
Older contradictory recurrence records are corrected without deleting fix history.

## Security and privacy notes

The fixed health scripts and delayed restart task run as SYSTEM. The release manifest
pins script hashes; the console cannot accept customer script content. Signature
enforcement is off. Detection reads system markers, local IME state, free system-drive
space and cooldown records. Repair also probes installer processes and the fixed task.
It writes only cooldown records, a trusted rotated log and the fixed scheduled task;
it never modifies application markers, downloads content or calls the network.

Detection emits one JSON line at most 1,900 characters; remediation emits fewer than
500. Registry reads have a four-second cooperative deadline and script-controlled
work an eight-second budget; a native API block cannot be interrupted by that budget.
The task has a five-minute limit. Log rotation bounds three files to 768 KB total.
Untrusted log entries, uncertain process probes and unreadable cooldowns fail closed.

The console stores device identifiers/names, raw codes, bounded marker and environment
facts, and up to ten observations per device evidence record. Records unseen for
14 days are pruned, including after Off/disconnection. Hashed device/marker outcome
keys retain a separate 30-day measurement window. Collections cap at 50,000 states
and 500 pages; truncated and aggregate-only results say so. Detection sends no user
names or app names; console device names come from Graph. Notifications omit raw
errors, script content and device identifiers.

`DeviceManagementScripts.ReadWrite.All` permits script publication, assignment,
result reads and explicit removal. Existing app/group permissions support fixes and
target derivation; see [the full checklist](APP-REGISTRATION.md). No privileged
on-demand device permission is requested. Settings use `updateHealth.settings.changed`;
issue audits use `updateHealth.issue.*`; fix stages, decisions and measurement use
`updateHealth.fix.*`. Script audits include `remediation.published`, `.updated`,
`.assigned`, `.unassigned`, `.status.changed`, `.reconcile.requested`, `.removed` and
`.tick.failed`. The endpoint log records repair decisions separately from console audits.

## Known limitations

**Acceptance on enrolled devices: pending.** Report and repair and Auto-apply are defaults. They do not guarantee recovery. The health scripts cover SYSTEM markers only.

Verify per-user MSI installation and transform scope in a disposable guest. Recognized installer arguments do not prove their effect. On enrolled devices, check Intune-hosted script execution, native call timing, task cleanup, installer overlap, retry timing, administrator elevation and behavior with and without a signed-in user.

The following checks still require a test tenant.

1. Intune's representation of 69050: raw, 16-bit HRESULT or another form.
2. Whether a new content revision gives failed devices a fresh attempt.
3. `deviceRunStates` managed-device expansion, page sizes and latency.
4. Whether IME restart triggers useful re-evaluation of a failed application.
5. Graph behavior without a Remediations licence.
6. Multi-admin approval behavior for script uploads.
7. Current-user marker and health-script behavior, gated with user installations.

Published application versions can retain older catalogue and generator logic. See
[Published content and catalogue changes](CONTENT-REFRESH.md) for the comparison
model, coordinated refresh and customer settings.

## Device registry reference

### C2. Update-health marker

A small registry record written by the packaged deployment and read by the requirement script and the health script.

| Item | Value |
| --- | --- |
| Key (system context) | `HKLM\SOFTWARE\FLYTIMP\UpdateHealth\<markerId>`, 64-bit registry view |
| Key (user context) | `HKCU\SOFTWARE\FLYTIMP\UpdateHealth\<markerId>` |
| `SchemaVersion` | DWORD, `1` |
| `RecipeId` | string, the marker id (equal to the key name; the value name is kept for the device-script contract) |
| `AppName` | string, up to 128 characters |
| `State` | string: `ok` or `failed` |
| `Phase` | string: `install` or `verify` |
| `TargetVersion` | string, the version this package installs |
| `Attempts` | DWORD, consecutive failed Install sessions; reset on success |
| `LastExitCode` | DWORD holding the signed 32-bit exit code |
| `LastAttemptUtc`, `LastSuccessUtc` | ISO 8601 UTC strings; the success time survives a later failure |
| `Resilience` | DWORD, helper contract version, `1` |

The marker ID is a deterministic lowercase UUID in `D` format. It includes the source and source identity, architecture, filters, archive installer and user context. Customer, profile name, version and package settings do not affect it. Packages with the same application identity can share a marker. See [What happens on a device](#what-happens-on-a-device) for write, reset and deletion rules.

### C3. Failure class catalogue

The console classifies the recorded facts using the [failure classes](#failure-classes-and-what-to-do). The marker stores no classification.
