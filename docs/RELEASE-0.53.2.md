# FLYTIMP 0.53.2

[Documentation home](README.md) · [FLYTIMP 0.53.1](RELEASE-0.53.1.md)

This patch release stops the running-application check from closing an unrelated program that
shares a file name with the application being installed. It also gives every error code of the
Intune Management Extension a known meaning, and lets administrators clear finished platform updates
from Jobs. The running-application change is in the scripts every package with a running-app policy
carries, so those packages get a new build key once.

## Upgrade notes

- Install it like any platform update.
- Packages with a running-application policy, which is every package under the platform default,
  are reported as packaged with earlier rules and need a content refresh in Update health. If the
  0.53.0 refresh has not been approved yet, approve it after installing 0.53.2, so each package is
  refreshed once.
- Failure reports whose codes were unknown before can move to a known failure class the next time
  Update health evaluates them. Such an issue gets a new identity and can send one new alert. The
  earlier issue under the unknown class closes about a day later and is recorded as recovered,
  although the failure only moved to the new issue. A dismissal of the earlier issue does not carry
  over.

## Running applications

- **Only the application's own processes.** For a package built from an MSIX or AppX package, a
  running process counts as the application only if it runs from that package's own folder in a
  WindowsApps package store, in a user session. Every such process counts, including the package's
  own updater or setup helper. A program from a different installation with the
  same file name, such as an MSI installation of the same product, no longer stops the installation
  or appears in the prompt. Windows runs services in session 0, so the package never claims a
  process there; Windows itself handles packaged services during the update.
- **No prompt that could close another program.** The toolkit closes applications by file name.
  Just before the prompt or a silent close, the package checks every running program with that file
  name. If one runs from outside the package, is a service, has no readable path, or for an MSIX
  package runs in session 0, nothing is handed to the toolkit: the installation waits and retries
  until it is closed, and the package log records `conflict-name-shared`. This check only ever
  waits; it never lets an installation go ahead.
- Otherwise the prompt, deferrals and closing work as in 0.53.1, and process names written into a
  recipe's running-application policy keep their meaning.
- Known limits:
  - A program with the same file name that starts while the prompt is already open can still be
    closed by the toolkit.
  - A copy of the package's folder placed in a `WindowsApps` folder at the root of a drive counts as
    the package.
  - An ordinary (non-MSIX) package still treats a matching program in an MSIX package folder as its
    own, as in 0.53.1, because some installers deliver an MSIX app.
## Update-only companion targets

- **Choose who the companion targets.** Adding an update-only companion, from the deployment review
  or from **Add update-only companion** on the application page, now offers a choice:
  - the same targets as the Available assignment (the default and the previous behaviour);
  - All devices;
  - All users;
  - specific groups.
- **Trade-offs:**
  - All devices updates installed copies even when nobody is signed in.
  - All users updates them after a targeted user signs in.
  - The companion still updates only devices that already have the application.
- **Following:**
  - With the same targets as Available, the companion keeps following changes to the Available
    assignment.
  - Any other choice stays as chosen, and later versions keep it.
  - Existing companions keep following the Available targets.
- **Audit and changes:** the audit log records the choice. Changing the targets of an existing
  companion is not available yet.

## Intune error codes

- The failure catalogue now covers every error constant of the Intune Management Extension
  1.108.101.0, together with the Configuration Manager application error reference, Windows Installer
  error codes and MSIX and AppX deployment errors that Microsoft publishes.
- A code known only from the Intune Management Extension's own error list shows that list, its
  version and the constant name as its source, and **Probable** for its failure class.
- `0x87D30065` now explains that Intune could not retrieve the app's content information. One
  observed cause is Intune throttling the request; Intune retries a required app by itself after
  about 24 hours.
- [Update health](UPDATE-HEALTH.md) describes how to refresh the list from a newer Intune
  Management Extension.

## Jobs

- **A refused upload says what it found.** When an upload stops because Intune already has an app
  with the same name and version, the job now names that app and whether it is this application's
  Installation or Update-only app, or an app not linked to FLYTIMP. It also says what to do instead,
  for example to start a new deployment and choose the other line. Nothing is uploaded in that
  case, and the job says so. Jobs recorded by earlier versions show a general explanation.
- **Dismissing is explained.** The confirmation says that dismissing changes nothing in Intune, and
  that a deployment the job belongs to keeps its status until it is continued or cancelled from the
  job's details.

- **Clear finished jobs includes platform updates.** For administrators, the Jobs panel's Clear
  action also clears completed and cancelled platform updates. Failed and interrupted platform updates
  are not cleared; review them in Platform updates. Platform updates apply to the whole platform, so
  clearing one hides it for everyone who sees platform jobs.
  A cleared update can be restored from its job details; the update history is unchanged.
