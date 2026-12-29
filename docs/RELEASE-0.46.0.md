# FLYTIMP 0.46.0

[Documentation home](README.md) · [Running applications](RUNNING-APP-EXPERIENCE.md) · [Registered product detection](REGISTERED-PRODUCT-DETECTION.md) · [Update self-repair](UPDATE-SELF-REPAIR.md)

This minor release helps updates wait for running applications, accepts verified architecture-neutral installations, adds bounded recovery from installer deletion damage and separates waiting devices from update failures. An installer that cannot replace an open application's files can fail and roll back; some installers then remove the existing installation. Earlier detection could also reject an application's architecture-neutral main executable after installation, leaving Intune to retry. This release addresses both problems and causes **one package rebuild wave**. Existing data, saved policies and assignments are preserved; the new default takes effect when packages are rebuilt.

## Detection of architecture-neutral applications

Automatic registered-product detection now accepts an IL-only managed PE32 executable without the 32-bit-required or 32-bit-preferred flags for x86 or x64 when the matching registration, install folder, operating system and other registrations establish compatible evidence. A 32-bit registry view or 32-bit Program Files root permits x86 only. A single consistent 64-bit installation can satisfy either x86 or x64; a distinct 32-bit installation alongside it distinguishes the architectures. Identity and version checks still apply, and the executable must be inside any declared install folder.

Conflicting registry/folder evidence, invalid locations, indistinguishable competing registrations and missing executable/MSI identity still fail closed and request an explicit detection probe. Native binaries still need the requested architecture; ARM64 still requires native ARM64, ARM64EC or ARM64X evidence. An iconless registration can exclude an incompatible entry but cannot establish an installed version.

`Detect.ps1 -Explain` now reports registry view, install-root classification and evidence source, operating-system bitness, whether another registration establishes a distinct architecture, effective and expected architecture, and a precise ambiguity reason. `registrationOnly` identifies a decision made without an executable. Detection, update-only requirements and generated automatic removal share these checks. Explicit/custom detection and MSIX identity rules retain their own behavior.

## Running applications during updates

Open **Update health → Settings → Running applications during updates** in the customer workspace. With nothing stored, the default is **Notify and allow deferrals** (`prompt`). It discovers conflicts, allows three deferrals, leaves at least 24 hours between prompts, uses a 600-second prompt timeout and starts with zero silent days. The waiting-alert threshold defaults to seven days.

| Customer choice | Behavior when a conflict is found |
| --- | --- |
| Off (`off`) | Disables inherited discovery, prompting, policy waits and the learned-conflict gate. An enabled explicit recipe policy still wins. |
| Wait (`wait`) | Waits until the application closes, without prompting or requesting closure. |
| Notify and allow deferrals (`prompt`) | Asks one suitable active user to save and close the application or defer. Deferral, timeout and no suitable user all wait. It never requests closure. |
| Notify, then allow closing (`prompt-close`) | After the allowed deferrals are exhausted, a final countdown can close instances the interactive user could close in that session. No suitable user means waiting. |

Choosing the customer's closing mode requires an administrator's separate confirmation that unsaved work can be lost. The console records who chose it and when, bound to that customer's directory. Default prompting does not grant that authority. Closing is limited by the ownership checks below and the accepted toolkit race; it is not an absolute guarantee that another session's new process cannot be ended.

Users see the running-application welcome prompt with its language, message and deferral controls. Retry prompts hide the close button so users close the application themselves. With an effective running-application policy in Auto mode, the generated package omits the template progress windows and suppresses automatic toolkit balloons unless a recipe hook requests balloons; custom hooks and installer windows retain their authored behavior. In Auto mode, packages without an effective policy, including Off, excluded or Current user packages, keep the progress windows, balloons and template deferral welcome. Native installers retain their authored UI/silent arguments; the factory cannot suppress every vendor window.

Allowed deferrals are 0–100, prompt interval 1–168 hours, timeout 30–3,300 seconds, silent days 0–100 and alert-after 1–100 days. A deferral or timeout starts the interval; evaluations inside it wait without another dialog or deferral. Zero deferrals makes the interval irrelevant. Silent days count from the first conflict: conflicts still block installation during that window, then normal prompting resumes. Alert-after changes console alerts, not package bytes. Wait mode ignores prompt controls; Off ignores policy tunables. Busy-user suppression is bounded to three suppressed runs or 24 hours; it cannot defer prompts forever.

### Sessions, services and recipe exceptions

Discovery matches executable product/company identity and guarded install roots, unioned with any reviewed process names. It can work without registration or a saved process list. Guarded records retain roots and native-log executable evidence, with independent 180-day expiry; carrying evidence forward does not renew its age.

For discovery-enabled retry prompts and the customer's closing mode, exactly one active user must own every instance of each conflicting name, with matching session and owner identity. The user must still match the toolkit's selected interactive user. Unknown ownership, another account/session or an incomplete snapshot uses unattended behavior. The customer modes wait with no promptable user and never request unattended closure. Registered service instances are excluded from discovery and learned pre-installer gates by exact service process ID and executable path; a user instance of the same executable still conflicts. With the customer's prompt or prompt-close mode, if a service and a user instance share a conflicting executable name, the ownership check refuses the prompt and the update waits while the user's instance remains open. The service alone remains exempt. Explicit recipe names can make a service executable a conflict. Native-log recognition can still report and learn a service-related failure.

Other user sessions remain conflicts. On a multi-session host, waiting can continue indefinitely until those applications close. Explicit recipe close or proceed settings are administrator escapes with data-loss and rollback risks. Custom pre-install scripts run after the conflict gate and cannot unblock a wait.

**Accepted PSADT 4.1.8 race:** a checked executable name can start in another account/session while the dialog is open. The toolkit can end that new instance before the package's post-dialog recheck. Ownership checks reduce the exposure but cannot eliminate it. Legacy explicit process-list policies without discovery retain their released name-based behavior and can force-close inaccessible listed instances even with the close button hidden and a retry timeout. Enable discovery for the added ownership checks; explicit recipe close/timeout-close retains its existing behavior.

Enabled explicit recipe policy takes precedence over the customer default, with separate Install, Update-only and Uninstall actions. **Discover conflicts by application identity and install roots** works with an empty process list; additional reviewed names extend it. **Use catalogue process list** copies reviewed names without silently updating them later. **Enable prompt and retry policy** enables discovery, chooses Auto UI and replaces all three actions with prompt, three deferrals, a 24-hour interval and 600-second retry timeout; review before saving.

The optional **Exclude this recipe from the platform default** field is `runningAppDefault: off`. Current user profiles do not support the shared policy. Inheritance covers Install and Update-only, not Uninstall, and does not activate dormant explicit actions. Inherited prompting resolves Silent to Auto in the build payload without rewriting the saved UI choice; explicit policies retain their saved mode. Silent and NonInteractive never prompt; explicit Interactive can fail during toolkit initialization without a suitable session.

An explicit `proceed`, or unattended `noUserBehavior: proceed`, can run the installer despite a discovered conflict. This can fail, roll back and remove the installation. Once a failed native installer teaches a guarded executable/root, the learned gate overrides proceed on later attempts while policy is enabled. Off or recipe exclusion disables that gate; native in-use recognition, learning, damage checks, snapshots and missing-only restoration remain enabled where eligible.

## When an update still fails

Packages rebuilt with an effective running-application policy return **1602 / 0x80070642** for policy waits, deferrals and prompt timeouts. Intune shows **user cancelled** and tries again at its next normal evaluation, typically about a day later; no exact retry time is promised. A wait leaves the update-health marker unchanged and does not confirm installation. Running-application waits never use **1618 / 0x80070652**; it remains the code for a real concurrent installation. Packages without an effective running-application policy keep the template's own deferral welcome and its 1618 timeout code when the dialog appears in Auto or Interactive mode. Older packages used 1618 for waits; their short retries and transient failure alerts continue until content is rebuilt and refreshed. Code 1602 alone can also mean installer cancellation, so it does not prove an open application.

Generated installers can recognize a file-in-use failure from their own requested native log:

| Installer | Evidence required |
| --- | --- |
| Inno Setup | Exit 5 and a terminal failed-delete, abort and rollback sequence without an intervening replacement. |
| MSI | Native 1603, an in-use message, a failed file action and the engine's final 1603 return; unrelated failures/reboot scheduling do not qualify. |
| WiX Burn | Matching native sharing-error exit and final apply failure, plus a quoted executable in a guarded machine root. |

NSIS, unknown EXEs, MSP classification, custom scripts and operator-specified native logging are outside this recognition. NSIS has no generic native logging switch or reserved in-use exit. Generic access denied, MSI 1603 or an executable name alone is insufficient. The helper reads only that attempt's local requested log, with a 4 MiB cap and a two-second cooperative budget. Missing, unreadable, redirected or nonmatching logs retain the native failure. Signatures use English log text.

A recognized in-use failure becomes waiting only when bounded damage checks establish an intact or verified repaired installation. Missing registration, missing executables, material file loss or incomplete damage facts preserve a visible native failure, with `damage-unrepaired` or `damage-unverified` in the package outcome. With update resilience enabled, that failure writes a failed marker even if a custom return-code policy calls the native code retry or success. Actual 1602/1618 remain inert. Guarded learning still applies where eligible.

### Byte-copy snapshot and missing-only restore

Generated machine EXE installation wrappers for Inno, Burn and NSIS can take a byte-copy snapshot before installation. This protection is independent of log recognition. MSI/MSP, unknown engines, per-user packages and custom scripts outside the generated wrapper are excluded. Roots need matched registration, guarded durable evidence or matched executable identity, and trusted ownership/permissions. Profile/shared roots and redirects are refused. Snapshots use independent copies, never hard links.

| Bound | Limit |
| --- | --- |
| Copied content | 256 MiB total; 64 MiB per file; 5,000 files; depth 12; 32 roots |
| Copy/preflight, restore, cleanup | Separate 20-second cooperative budgets |
| Temporary protected storage | Native Program Files rollback area; 1 GiB and eight entries; crash snapshots retained up to 24 hours |
| Free space | Twice the estimate including a 4 MiB manifest allowance, plus 1 GiB |
| Uninstall registration export | 32 keys; 256 values per key; 512 KiB export; 4 MiB manifest |

Unreadable or changing non-executable files can be skipped and are outside restoration coverage; a missing, unreadable or changing known executable refuses the snapshot. A separate damage-facts pass has a two-second budget, 5,000 files, 128 executable paths and 32 registration keys, independent of snapshot storage availability. Applications beyond these limits cannot be treated as verified intact after an in-use failure.

After a failed attempt, a missing captured executable, at least 25% missing manifest files or missing exported registration triggers missing-only restoration. The helper copies missing files back with hash verification and recreates values only in genuinely new uninstall keys. It never overwrites surviving files or existing keys. A leftover snapshot cannot restore across changed registration identity. A verified restored application still has a failed update: recognized in-use returns 1602; other failures keep their error. Any unverified restore after material damage retains the failure and backup.

Surviving in-place corruption, small non-executable losses below the trigger, skipped files, external shortcuts, registry subkeys/other keys, services, permissions and other installer side effects are outside coverage. Low space, weak permissions, inaccessible files and I/O errors can prevent recovery. Copies consume temporary disk space; successful/no-damage attempts and verified restores delete them. Optional snapshot lock contention skips that protection and lets normal installation handling continue; it never creates a policy wait.

The waiting, prompting, discovery and snapshot behavior added in this release registers no scheduled task of its own and does not restart the Intune Management Extension. Waiting packages return 1602 and are retried by Intune's normal evaluation. In-use failures that retain their native error also use normal Intune evaluation. The scheduled-task behavior of recipe relaunch blocking (`blockRelaunch`, off by default) is unchanged: the pinned PSADT registers its own at-startup cleanup task only while blocking is active; unblocking removes that task. This release also applies blocking for discovery-based policies after the final conflict check and returns 1602 instead of 1618 when blocking cannot be applied without administrator rights. Update health remediation is unchanged: in `repair` mode (the default) it can register the one-shot `FLYTIMP-ImeReevaluate` task when its eligibility and cooldown checks allow; its action restarts the Intune Management Extension if no toolkit installer is running, then unregisters itself.

## Update health and reporting

The `waiting` class appears separately from failures, including below the alert threshold. A wait can mean an open application or a protective condition, such as unavailable learned discovery or relaunch blocking without administrator rights; the device package log gives the reason. Only continuously observed waiting longer than the customer's alert-after days raises a deduplicated issue for that publication/version. It reports the device count and longest observed wait. Repeated retry timestamps retain the interval; complete reports showing another outcome or absence end it. Stale or incomplete evidence cannot confirm recovery.

Waiting issues do not propose automatic fixes. Above-threshold alerts use the existing **Update failures detected** notification subscription once per incident, subject to configured quiet hours/digests; digests call the category **Update health alerts**. Reporting separates waiting devices; ring health gates treat unambiguous waiting as pending, keep them in the denominator and retain genuine failure thresholds. These are saved Intune observations, not a live desktop view.

## Packaging and the rebuild wave

Compared with 0.45.2, exactly these ten of the 28 `buildKeySourceFiles` changed or were added:

- `powershell/Factory.Core.ps1`
- `powershell/Architecture.ps1`
- `powershell/Detection.ps1`
- `powershell/RunningAppPolicy.ps1`
- `powershell/RunningAppDiscovery.ps1` (new)
- `powershell/RunningAppRollback.ps1` (new)
- `powershell/UpdateResilience.ps1`
- `powershell/Branding.ps1`
- `powershell/InstallerLogging.ps1`
- `catalog/installer-failure-signatures.json` (new)

The other eighteen inputs are byte-identical. Because every package build key includes these generator inputs, **every existing package becomes stale**, including packages excluded from the new default. The generator changes and new default arrive together in one rebuild wave. Release stamping changes no build-key input.

For a version already published to every deployment in the automatic policy's scope, enabled, unpaused subscriptions that build automatically **without automatic publishing** can rebuild stale content at the next successful source check. Subscriptions that also publish automatically return without rebuilding when all those deployments already have that version. Manual-only packages need an administrator rebuild. Existing validation becomes stale; review the new content and validate the exact build. **Update health → Published content** retains its approve-first content-refresh workflow. A rebuild alone does not replace existing Intune content or reinstall devices already satisfying detection.

Existing automatic paths can still publish: normal automatic publishing of new vendor versions, automatic upload of a deployment (Install or Update-only) that does not yet exist for the current version, and eligible same-version detection fixes under the effective Fix workflow (Auto-apply by default) and current/rings publishing scope. A notice holds auto-apply **only when the platform default is the sole content difference**, until an administrator saves the setting or dismisses the notice; manual approval remains available. The comparison uses current generator/runtime inputs with the default off. Packages published before this release also differ in generator inputs, so **this upgrade wave is not held by that notice**: eligible automatic detection fixes can rebuild and republish with the new default before acknowledgement. Review automation before rollout. After acknowledgement, an unchanged eligible held proposal can resume automatically; changed plans and stale evidence still need normal checks.

The release upgrade, rebuild and same-version content refresh create or change no application assignment. Normal new-version publishing retains the existing assignment-copy/hand-over policy; administrators keep that policy's existing authorization and effects.

## Verification and limits

Automated tests cannot establish physical endpoint behavior. The registry ACL check requires a separate principal and an HKLM elevation boundary.

### Endpoint acceptance

An earlier candidate displayed the prompt, deferred installation when it went unanswered and restored deleted files and uninstall registration after an in-use failure. The countdown display and the cause of unrelated processes ending were inconclusive. The final packages omit the running-application re-evaluation task and were not retested on an endpoint.

This release converts discovered process names before passing them to the toolkit. PowerShell-wrapped strings could previously cause script error 60001 before the installer started.

Not covered by this acceptance: the final packages on an endpoint (only an earlier candidate was run), Intune delivery and reporting, an actual older-to-newer upgrade, user and session transitions and several simultaneous sessions, a user deferring or closing the application from the dialog so the install proceeds, `prompt-close` with deferrals remaining, relaunch blocking and cleanup, busy-user signals, the during-prompt race, unrepaired damage (the native exit code and failed marker path), missing-only restoration when the snapshot skips files, and installer engines other than Inno Setup (MSI, Burn, NSIS).

Residual risks include English-only log signatures, the during-prompt race, identity phrase overlap between same-publisher applications, missed locks outside discovery evidence, snapshot limits and applications beyond the caps. Synchronous I/O budgets cannot interrupt a stalled native call. These protections need an administrator/SYSTEM context; per-user installations do not receive the shared machine policy, guarded persistence or snapshot protection, and unknown damage remains a visible failure. Review the detailed [running-application limits](RUNNING-APP-EXPERIENCE.md) before wider rollout.

## Upgrading

This is a migration-free minor release. Existing recipes keep their authored data; inheritance resolves at build time. Review the customer setting and Home notice before rebuilding. Refresh source metadata, rebuild, review validation and approve content refresh for each existing Install/Update publication that needs the new behavior. Installing the factory release does not change published packages by itself; existing automation (automatic publishing and auto-apply detection fixes) can still republish them, as described under [Packaging](#packaging-and-the-rebuild-wave). No assignment is created or changed by those steps.

New stored fields and records are additive:

- Recipes: optional `runningAppDefault`, and `runningApp.discoverFromInstallLocation`, `closeAfterDeferrals`, `deferIntervalHours` and `silentDays`.
- Customer `runningAppPolicy`: directory/revision, `setting` (`mode`, `deferTimes`, `deferIntervalHours`, `timeoutSeconds`, `silentDays`, `alertAfterDays`), closing choice (`closeChosenBy`, `closeChosenAt`), acknowledgement (`acknowledgedBy`, `acknowledgedAt`) or notice dismissal (`noticeDismissedBy`, `noticeDismissedAt`). An unconfigured customer needs no stored record.
- Build/jobs: `runningAppDefaultInputs` preserves authored `runningApp`, optional `runningAppDefault` and `deployMode`; builds also record `runningAppPolicySource`. Fix records add `runningAppNoticeHeld`.
- Health: derived `updateHealthWaiting` records hold directory/app/version, device waiting origins, counts, longest wait and report evidence; waiting issues add `waitingSince` and `waitingDays`. Remediation observation history can store `waiting` instead of `failed` for a waiting outcome; notification event/delivery records can add the `waiting` flag.
- Devices: the protected RunningApp record holds marker identity, roots, observation time, per-root `firstLearnedUtc`/`lastObservedUtc`, executable names and per-name `learnedUtc`; per-action `FirstConflictUtc_*` and `BusyState_*` hold silent-window and busy suppression state. Bounded rollback manifests/copies are created only when needed. Native PSADT deferral history supplies prompt cadence.

Retained builds carrying customer-default closing authority cannot move between customers/shared storage without removing those builds first. Portable recipes carry the exclusion and explicit policy, not customer closing authorization. Invalid saved customer settings fall back to safe Notify defaults and show a repair alert in the console.

## Downgrade note

Downgrading to 0.45.2 removes this release's behavior from future builds and causes another stale-content wave because the build-key inputs change back. The older recipe schema strips new recipe fields when it parses/saves a recipe; an enabled explicit recipe with discovery and an empty process list fails the older validation, which requires a process name. Export/review affected recipes before downgrading. The older console does not interpret the new customer default or waiting records. Already published packages retain their embedded helpers and policy until replaced, and existing endpoint records or snapshots do not disappear just because the server is downgraded. Detection and running-application protections in older rebuilt packages return to the older behavior. After a downgrade, devices reporting waiting outcomes from content built by 0.46.0 appear in Update health as unknown failures because 0.45.2 has no `waiting` class. Fresh failed reports count against ring health gates, so rings using those gates can pause while those reports persist; a later successful report can clear the failure without replacing the content.
