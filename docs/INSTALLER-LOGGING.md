# FLYTIMP · Installer diagnostics

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

PSADT's toolkit log records the deployment, process launch and exit code. The installer has its own diagnostics; an EXE's internal failure message is not necessarily written to stdout or stderr. A toolkit exit code alone does not establish the underlying cause.

The shared factory generator now requests native logging for supported engines across catalogue, manual, GitHub and uploaded EXE sources. It does not match application names or infer an engine from silent switches.

| Installer | Logging |
| --- | --- |
| MSI / MSP | PSADT verbose Windows Installer logging (`/L*V`) in the configured MSI log folder. |
| Inno Setup | `/LOG="path"`, identified by release engine metadata or the payload's Inno format identifier. |
| WiX Burn | `-log "path"`, when release metadata identifies Burn. |
| NSIS / unknown EXE | No generic logging switch is injected. The toolkit log and build details explain that native logging support is unverified. |
| Custom install script | The script author controls native diagnostics. |

Existing engine-specific logging options take precedence and remain unchanged. Metadata for an outer ZIP does not identify its inner executable. Payload inspection reads at most 8 MiB in small chunks without executing the file; a missing signature stays unknown.

Factory-managed EXE logs live in `Installer` beneath the configured toolkit log folder, with application/version, action, timestamp and a unique suffix. This is the persistent configured folder even when toolkit log compression is enabled. The toolkit records the requested path before launch and reports whether a file exists afterward, including when the installer fails. An early bootstrapper failure may still produce no native log. Logging-directory preparation failure is reported and does not suppress the original installer launch or exit code.

These separate native files are not rotated or compressed by PSADT's toolkit-log history settings. Include this folder in endpoint log retention and support collection. Logs stay on the endpoint; they are not automatically uploaded to the console.

Packaged-installer removal receives the same support because it runs the same identified binary. Arbitrary registered or external uninstallers are not assumed to use the installation engine. Custom scripts, MSIX diagnostics and vendor-specific switches retain their existing behavior.

Build details and the build manifest record the engine, evidence source and logging policy. This describes what the package requests, not proof of a successful endpoint installation. Logger changes invalidate package reuse. Existing published packages require a rebuild and publication update; installing a new factory release alone does not change Intune content or assignments.

## Running applications and UI modes

Native logs improve diagnosis; they do not resolve process conflicts. Use the shared [Running applications policy](RUNNING-APP-EXPERIENCE.md) with runtime identity/root discovery, ownership checks, and explicit prompt, defer and unattended behavior. Discovery can protect an upgrade even when a previous rollback destroyed registration. Do not infer process names from catalogue display names or force-close processes globally. Validate upgrades while the application is running as well as clean installation.

Auto lets PSADT select the mode for the session. Explicit Interactive requires a suitable logged-on user and can exit during initialization before the running-app policy executes. The profile help now states that behavior. Saved UI-mode choices are preserved. When the inherited platform default can prompt, Silent resolves to Auto in the build payload; explicit recipe policies retain their saved mode. Applying the prompt-and-retry preset explicitly selects Auto. Silent never prompts.

## References and limits

- [Inno installation logging](https://jrsoftware.org/ishelp/topic_setupcmdline.htm) and [removal logging](https://jrsoftware.org/ishelp/topic_uninstcmdline.htm).
- [Inno format identifiers](https://github.com/jrsoftware/issrc/blob/main/Projects/Src/Shared.Struct.pas).
- [Burn log command parsing](https://github.com/wixtoolset/wix/blob/main/src/burn/engine/core.cpp).
- [NSIS logging depends on how the vendor compiled the installer](https://nsis.sourceforge.io/Reference/LogSet).

Generated commands and package assembly alone cannot confirm how a vendor installer logs an actual installation.

## Engine failure recognition

Generated EXE and MSI install commands classify a failed installer as `application-in-use` only when the factory-requested native log matches the reviewed [engine catalogue](../catalog/installer-failure-signatures.json). Inno requires native exit 5 and a terminal failed-delete/abort/rollback sequence, with no intervening destination or successful replacement. Only the terminal failure teaches a name. MSI requires native 1603, a documented in-use message, a failed file action (return value 3) and the engine returning 1603; reboot scheduling and unrelated failed actions remain native. Burn requires the native sharing-error exit, its matching final apply failure and a quoted executable in a guarded machine root; cache-only sharing failures remain native. A generic access-denied error, MSI 1603, unknown engine or NSIS script-defined exit is insufficient. NSIS has no portable native logging switch or reserved in-use exit; it remains unsupported. Explicit logging arguments and custom installer scripts retain their own logging and are not inspected. MSP commands retain toolkit logging and are not classified by this helper.

Only that attempt's requested local log is opened, without following reparse points, capped at 4 MiB and a two-second cooperative read/parse budget. Oversized, missing, redirected or unreadable logs leave the native exit unchanged. Text is never executed. Successful runs are not inspected. Recognition uses English log literals; other languages and unknown contexts retain the native error. A confirmed in-use failure returns 1602 only when no deletion damage is found or recovery is verified. Unrepaired or unverified damage keeps the native error and remains visible in Update health. Native 1618 remains concurrent-installation retry. Other typed installer failures retain their native exit rather than the template's generic 60001.

`FACTORY_OUTCOME` contains executable names only. Friendly labels, arbitrary command lines and DLL paths are never converted into executable names. Exact Inno failed destination and MSI file paths can teach guarded machine roots and executable names through the protected running-app record API. Broad roots, profile trees and per-user packages are excluded. Burn requires guarded executable evidence; its generic sharing message alone is insufficient. The next attempt checks learned roots before starting its installer only when the effective running-application policy is enabled. Off and recipe exclusion disable this gate, while native in-use recognition, learning, damage classification, snapshots and missing-only restoration remain enabled where eligible. Registered service instances are excluded by exact registered PID/image; a user instance of the same image still counts. Incomplete learned discovery records learned-discovery-unavailable and waits; the package log distinguishes this protective refusal from an open application. Each learned executable has its own 180-day timestamp, refreshed only by a new matching failed native log for that name. A successful install refreshes root evidence without extending learned names. Legacy names inherit their original record observation time. The root record has a separate 180-day observation age. Recognition does not prove that rollback preserved an installation. A separate [byte-copy safety net](RUNNING-APP-EXPERIENCE.md#bounded-deletion-recovery) can restore deletion damage after eligible machine EXE failures, before exit classification.

Per-user packages and applications beyond the damage-facts caps (5,000 files, 128 executable paths, depth 12 or a two-second cooperative budget) cannot be judged for damage, so a recognised in-use failure keeps its native code and remains a failure in Update health rather than a quiet wait; guarded machine-root and executable learning still runs when eligible, without per-user or profile-root persistence. Retries use Intune's normal evaluation.

The automatic learned gate requires native-log executable evidence; ordinary discovery records alone do not override an explicit proceed policy. Once an actual failed installer has taught an executable/root, a remaining learned conflict waits on later attempts even if the recipe previously proceeded. An unreadable path for the recorded executable is uncertainty and also waits; a known path outside the guarded recorded roots does not match.

Generated MSI commands retain their exact native command and reviewed transform/patch arguments inside the logging operation. Learned conflicts are checked before preparatory cleanup and again immediately before MSI execution. The factory owns the requested log filename and failure handling for that operation. Unrelated active parameter defaults are preserved; disabled author defaults remain inactive and the caller's defaults dictionary is unchanged.

Before the process starts, bounded read-only facts capture matched registration presence, existing executables and file counts independently of snapshot caps/storage. Missing registration, missing known executables or a material count loss after attempted restoration retains the native failure (for example 5), writes a failed update marker and records both `application-in-use` and `damage-unrepaired`. Unknown facts retain failure with `damage-unverified`. A healthy or verified repaired application waits with 1602 and writes no failed marker; it is not reported as successfully updated. All recognised in-use branches still attempt to learn guarded executable/root evidence under the same eligibility checks. These branches register no re-evaluation task and make no recovery request; retries use Intune's normal evaluation. Outcomes contain names/counts, not installation paths.
