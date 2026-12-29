# FLYTIMP · Static installer checks

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Start with the [Update self-repair operator guide](UPDATE-SELF-REPAIR.md) for settings, rollout and security review.

Builds inspect installer files and install arguments before packaging. No installer is executed and no VM is needed. The installation plan marks these records **static**, meaning inspected without running. Static evidence does not establish what an installer did on a device; it is separate from lab, device-reported and intune-reported evidence.

## EXE manifests

The factory reads the PE resource tree, including the final EXE inside a ZIP or a custom source, and parses its requested execution level.

| Level | Meaning and build behavior |
| --- | --- |
| `asInvoker` | Requests the caller's execution level. Does not block a build. |
| `highestAvailable` | Requests the highest level available to the caller. Does not block a build. |
| `requireAdministrator` | Requires administrator rights. A current-user build fails with `USER_CONTEXT_EXE_REQUIRES_ADMIN`. |
| `none` | No manifest, or no requested execution level in the manifest. Windows installer-detection heuristics can still elevate. Does not block a build. |
| `unknown` | Unreadable, malformed or beyond inspection limits. Does not block a build. |

The record also shows `uiAccess` and the source: `manifest`, `none` or `unreadable`. Intune elevates current-user installs only for local administrators; a standard user cannot elevate. For a manifest requiring administrator rights, choose All users (SYSTEM) or a different installer. SYSTEM builds record the finding without a new refusal.

PE inspection uses seeks rather than reading the whole file. It checks x86 and PE32+ headers (including x64 and ARM64), file and section bounds, and resource offsets. Limits are three resource-tree levels, 4,096 entries per directory, a 1 MiB manifest and 4 MiB of total reads. XML DTDs and external resolution are prohibited. UTF-8 and BOM-marked UTF-16 manifests are supported.

## MSI per-user structure

A read-only Windows Installer database is checked against the six structural rules in [Microsoft's ICE105 documentation](https://learn.microsoft.com/en-us/windows/win32/msi/ice-105). No custom action is run.

| Rule | Blocker |
| --- | --- |
| `elevated-custom-action` | Custom action Type includes bit `0x800`. |
| `system-folder` | A Directory key or parent is a listed system folder property. |
| `gac-assembly` | An MsiAssembly row has no application file. |
| `odbc-data-source` | An ODBCDataSource row exists. |
| `service` | A ServiceInstall row exists. |
| `hklm-registry` | A Registry row targets Root `2` (HKLM). |

`blocked` lists rule counts and up to three sample keys per rule. A current-user build that resolves to per-user scope fails with `USER_CONTEXT_MSI_NOT_PER_USER`; use All users (SYSTEM) or a different MSI. Per-machine scope keeps the existing `MSI_SCOPE_MISMATCH` refusal. SYSTEM builds record structural findings without a new refusal.

`plausible` means all six checks completed without a blocker. Missing tables count as zero rows. `unknown` means inspection could not complete, including an unreadable database, failed transform or exceeded scan limit. Unknown structural findings never cause the new refusal.

## Transforms and properties

Source-listed transforms and the last exact public `TRANSFORMS=` assignment form one ordered effective list, with source transforms first. The canonical plan retains both inspection paths and portable names relative to package `Files`. Accepted transforms are applied in memory to read-only databases in that order. The generated default MSI command removes matching public assignments from additional arguments and passes this same list once through PSADT `-Transforms`, joining each portable name to `$adtSession.DirFiles` on the endpoint. This works when the MSI is in a subdirectory and does not embed the accepted transforms' build-host paths.

A transform must exist inside package `Files`; containment checks reject traversal and reparse points. A missing, outside, invalid or oversized transform leaves scope requiring validation and adds a build note. It never causes inspection of the untransformed tables to be presented as effective evidence. Unresolved transform paths retain the existing deployment arguments and validation note; they are not represented as an accepted canonical list. A transform whose path is accepted but whose content cannot be applied remains unknown evidence. Recorded effective arguments retain the public assignment for inspection and scan matching; the default deployment command removes it only after resolving its portable list. Operator-supplied installation scripts remain responsible for their own commands.

Effective scope values carry `transform-applied` provenance; exact public command-line assignments take precedence. `ALLUSERS`, `MSIINSTALLPERUSER` and `TRANSFORMS` are case-sensitive public names. Lowercase or mixed-case names remain distinct private properties and cannot override them. The SYSTEM `ALLUSERS=1` default is decided from parsed assignments, so text such as `NOTE="run ALLUSERS=2"` does not suppress it.

Property assignments are classified using a reviewed list of [documented Windows Installer properties](https://learn.microsoft.com/en-us/windows/win32/msi/property-reference), table keys and string references:

| Kind | Meaning |
| --- | --- |
| `engine` | A documented configurable public Windows Installer property. |
| `defined` | A Property row or Directory key defines the name. |
| `referenced` | Formatted text or a condition references the name. |
| `unrecognized` | The inspected tables contain no definition or reference. A custom action can still read it. |
| `private` | The name contains lowercase letters and cannot be set from the command line. |
| `unknown` | Database or transform inspection was unavailable. |

Unrecognized and private assignments are advisory, never errors. At most ten property notes are added. Scans process at most 200,000 rows, with bounded table counts, strings, bytes and references. `scanTruncated` marks incomplete property inspection; missing-property notes and the scan's unrecognized-property list are suppressed in that case. Partial findings remain in the plan.

## Native-call timing limits

File, transform-count, row, string and byte limits bound the work the scanner requests. They do not impose a preemptive wall-clock deadline on Windows Installer COM. `OpenDatabase`, `ApplyTransform`, `OpenView`, `Execute`, `Fetch` and COM cleanup run synchronously in the build process; a native call that never returns cannot be interrupted by those limits. The bridge's outer build timeout is not an individual inspection timeout and does not turn a blocked scan into an `unknown` result. No native hang was reproduced in the review.

An isolated inspection worker with a parent-enforced timeout would be required for a hard scan deadline, including consistent result and cleanup handling. The current scanner does not provide that isolation. Treat the limits as input/work bounds rather than proof of bounded native-call duration.

## Reading the evidence

The plan shows static PE and MSI records, their findings and a collapsed property list. The installation-scope scan has a compact Static check badge; its hover text includes blockers, sample keys and unrecognized properties. Historical builds without these records show Not recorded. Payload identity must match the recorded build, and argument-dependent findings require unchanged argument inputs. Changing a recipe can require a fresh build to obtain current evidence.

These checks provide strong negatives and weak positives. A manifest or structural blocker can identify a known conflict; `asInvoker`, `plausible`, a resolved scope or a recognized property does not prove successful installation. Conditions, custom actions, permissions, policies, bootstrapper behavior and actual property use still require observation. No static check proves behavior.
