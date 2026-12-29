# FLYTIMP · Platform updates

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Open **Settings → Platform updates** as a platform administrator to update the platform itself; application update policies remain separate.

1. Select **Check for updates** (or **Check again** after a check). Review the available version and its release notes. No checks or installations run on a schedule.
2. Select **Download & verify** to prepare the selected archive in the protected server data directory. The current platform keeps running.
3. At **Ready to install**, select **Review installation** and review the version and active-work blockers. Confirm the brief interruption, then select **Install & restart**.
4. Follow the six progress steps: **Download**, **Verify**, **Back up**, **Install**, **Health check**, **Restart**. The independent maintenance task rechecks the release, backs up platform files and the database, installs it, checks startup and console assets, and restarts the service. The maintenance page returns to the console after confirming the verified version. If the console shows **Update complete**, select **Reload console**.

Operations prepared by the current updater preserve a small maintenance listener alongside the recovery runner. A separate Windows task runs it independently of installation and recovery. It serves read-only progress at the console's existing HTTPS address while the application is stopped. Backup, installation and health checks remain visible, including after a page refresh. Health checks use a separate loopback port with certificate verification, so they do not replace the maintenance page or expose a second network listener. The maintenance listener releases the console address immediately before the main task starts; a short connection gap is possible during either handover.

Only browsers authorized by an administrator before shutdown can read operation status. Their secure, HttpOnly status cookie is scoped to this operation, grants no installation or recovery access, and expires no later than the administrator session. If authorization expires during downtime, sign in again after the console returns. Older preserved runners continue to work with the previous offline behavior. The page labels disconnected progress as last confirmed, shows elapsed disconnection time, and keeps retrying; elapsed time alone never means an update has failed.

Completed updates remain in **Applications → Packages & jobs → Job history** and the **Jobs** sidebar. Administrators see platform work alongside the selected customer’s jobs, labelled as platform work. Download and installation show as in progress; a verified release awaiting installation shows as awaiting approval. The completed reload notice clears when the browser has loaded the running console version. History survives later updates and cleanup of old staging files. Platform updates still use an independent Windows task so restarting the main service cannot interrupt their execution.

An agent or script with a platform automation credential can run the same steps; see [install a platform release from an agent](AUTOMATION-API.md#install-a-platform-release-from-an-agent).

## Work that can delay installation review

After download and verification, **Platform updates** names any work that installation is waiting for. **Jobs** explains what each step does. FLYTIMP runs routine background steps on its own schedule. Package jobs, storage maintenance and requests that save platform changes can also come from an administrator.

**Review installation** becomes available automatically when all blockers clear. Review the release, then confirm **Install & restart** when you are ready.

- **Apply reviewed settings**. FLYTIMP advances reviewed configuration plans. It may restore settings in Intune or save changes to the application profile in FLYTIMP.
- **Schedule Intune device reports**. FLYTIMP starts due Intune report collections, including reports used to check whether a rollout or version transition can advance.
- **Advance deployment rings**. FLYTIMP checks active rollouts against their timing and health rules. When a ring is ready, it can assign the app to the next group in Intune.
- **Move assignments to newer versions**. FLYTIMP advances active version transitions and checks enabled transition policies. An eligible transition can change Intune assignments as groups move to the newer version.
- **Save profiles from automation**. FLYTIMP applies queued automation plans to application profiles. It may update a profile and clear saved source results if its source changed.
- **Prepare customer reports**. FLYTIMP creates due customer reports and queues their notifications. It also clears expired reports.
- **Update health script**. FLYTIMP checks its Intune device health script against each customer’s Update health settings. It can update the script or its assignments and collect results from Intune.
- **Review update health reports**. FLYTIMP checks saved Intune device reports for application update problems. It can open or close issues in Update health.
- **Follow up on detection issues**. FLYTIMP measures detection issues and can propose a fix. It advances fixes allowed by the customer’s policy, which can queue a package build or an Intune content update.
- **Check published packages**. FLYTIMP compares published packages with current build inputs. It records which Intune apps may need newer package content.
- **Plan package refreshes**. FLYTIMP checks packages marked for a refresh against the customer’s policy. It can ask for review or queue an eligible rebuild or content replacement.
- **Package replacements**. FLYTIMP advances queued package replacements. It can queue a job to update the content of an existing Intune app and record the result.
- **Package testing in a lab VM**. FLYTIMP advances an active package test. It can create, run or clean up the temporary lab VM.
- **Retention and server cleanup**. FLYTIMP processes due retention and recovery work and clears expired uploads or other eligible files. Under retention rules, it can also remove older apps from Intune.
- **Installer records and package cleanup**. FLYTIMP checks saved installer version evidence and runs package cleanup when due. It can update the evidence or free local disk space under the storage policy.
- **Advance campaigns and bulk assignments**. FLYTIMP checks the progress of campaigns and bulk assignments. It can queue the next package or Intune delivery job for a customer.
- **Advance guided deployments**. FLYTIMP advances active guided deployments and checks unfinished assignment handovers. It can queue the next package or Intune assignment job.
- **Recover delivery jobs**. FLYTIMP checks interrupted Intune uploads and configuration changes and retries eligible delivery work. It also updates records for recovered source checks and retries.
- **Queued package jobs**. FLYTIMP is running queued jobs. Depending on the job, it can check an application source, build a package or change an app or its assignments in Intune.
- **Schedule application source checks**. FLYTIMP checks which subscribed applications are due for a source check. It queues a check for applications without one already pending.
- **Package and delivery work**. FLYTIMP is processing package or delivery work.
- **Scheduled deployment checks**. FLYTIMP is checking which deployment or maintenance tasks are due.
- **Storage maintenance**. FLYTIMP is finishing a package cleanup, file move, Intune app removal or database backup operation.
- **Saving platform changes**. FLYTIMP is finishing a request that can change settings or other platform data.

## Reading the update state

The page shows one current state and the action available for it. **Refresh**
reads the current operation without starting another release check. Status refreshes
automatically while the page is open.

| State | Operator meaning |
| --- | --- |
| Ready to check | Select Check for updates when ready. |
| Up to date | The last successful check found no newer qualifying release. |
| Update available | Review the release notes, then Download & verify. |
| Preparing update | Download and verification are running; installation needs a separate approval. |
| Ready to install | The archive is verified; resolve any listed blockers before Review installation. |
| Installing update | The independent task is applying the release; console access may briefly pause. |
| Recovering platform | Recovery is verifying the installation and backup and may restore the previous release. |
| Recovery required | Recover this operation before starting another update, once maintenance has stopped. |
| Update interrupted | The task stopped without verified recovery evidence; review the technical and failure details before continuing. |
| Update failed | Review failure details and the rollback outcome before retrying. |
| Update complete | Reload console to load the running release. |
| Could not check for updates | The check was unavailable or failed; it does not establish that the platform is up to date. |

**Checking for updates** appears during a release check. **Verifying update status**
means the maintenance task state could not be confirmed; new update actions stay
paused. Running, stopped and unknown task states determine whether installation is
still active, recovery is required, or recovery must wait.

The progress list marks reported steps as **Complete**, **In progress**, **Pending**
or **Stopped**. Recovery shows its own explanation while verifying the installation
and backup. An interrupted step is not shown as actively progressing.

A platform update always uses the previously installed updater. The update from
0.41.2 to 0.41.3 is the first to show the updater's own six-step progress on the
Platform updates page; updates from 0.41.3 onward also report those steps. An
installing update without reported steps shows: "Installation is in progress.
Detailed steps will appear when reported by the updater."

If the connection drops during installation, the page keeps the last confirmed
operation and reconnects automatically. It explains that the service may be
restarting and pauses actions until fresh status returns; connection loss alone is
not treated as an update failure. Permission or application errors show their actual
message and also pause actions until status is confirmed. A completed update offers
**Reload console** until this browser has loaded the running platform version.

Fresh source checkouts can check releases. Preparation and installation require a Windows installation with its release manifest, the standard `data` directory, HTTPS configuration, a SYSTEM startup task and at least 10 GiB free. Legacy installations retain their directory and startup task. Release installation initializes the packaging runtime automatically. Replacing the bundled Node runtime belongs to the installation workflow.

## GitHub access

FLYTIMP reads its releases from **Rismondo-NET/FLYTIMP** on GitHub. Public releases need no token. Leave the token empty unless GitHub's limit for anonymous requests stops your checks.

**No release yet.** While the repository has no release that is newer than your installation, the check reports **No newer stable release with a FLYTIMP archive and SHA-256 digest is available**. Nothing is wrong and nothing changes. Your console keeps its version, and a later check finds the next release.

### A saved token expired or was deleted

GitHub refuses a token that is no longer valid, even for public releases. The check then reports **GitHub release access is unavailable**, although the release is public.

1. Open **Settings → Platform updates → Technical details & repository access → Manage private repository access** as an administrator.
2. Select **Remove saved token** and confirm.
3. Select **Check again**.

No restart is needed. If the check still fails and **GitHub access** shows **Server credential configured**, the token comes from the environment variable `FLYTIMP_GITHUB_TOKEN` of the FLYTIMP service. Save a valid token in the console, which takes precedence, or remove the variable and restart the service. Without any token, the cause is connectivity or GitHub's request limit. Wait an hour, or save a valid token.

### Use a token

Under **Manage private repository access**, select **Set or replace token**. A fine-grained GitHub token with **Contents: Read-only** is enough. The token is encrypted in the store with the installation master key. The console and independent update task read it at use time, so no service or host restart is required. Then select **Check again**. The configured indicator proves only that a token exists. The browser receives its source and configured status, never the token. Saving, removing and successful checks are audited without the token.

`FLYTIMP_GITHUB_TOKEN` remains an optional fallback for installations that already use it. Keep the original master key in your backups so that encrypted credentials remain usable after restoration.

## Release contract

- Stable tag `vX.Y.Z`, neither draft nor prerelease, newer than the installed version.
- Exactly one uploaded asset named `FLYTIMP-X.Y.Z.zip`, with GitHub's SHA-256 digest and declared size. GitHub's automatically generated source archives do not qualify.
- Build the archive from a clean checkout using `tools/package-release.mjs`; put its staged files and `release-manifest.json` at the ZIP root. Include dependencies, excluding runtime and installation data.
- The manifest version must match the tag and package version, its source commit must match the GitHub tag, and every file must match its manifest hash. Extra files, unsafe paths, symlinks and oversized archives are rejected. The installed Node version must meet the package requirement.

Preparation pins the release ID, asset ID, version, size and digest. Installation rechecks this identity and the staged files. Replaced assets or moved tags require a new check and preparation; release tags must never be moved. Releases outside the latest 30 results are not considered by the console.

## Operations and recovery

Installation checks for active work before and after stopping the service. Once installation or recovery starts, new mutations and worker jobs are blocked. Recovery requests remain available to authenticated administrators, with CSRF protection and confirmation of the exact operation and version.

A failed operation shows its phase, message, rollback outcome and a bounded, sanitized log excerpt in **Platform updates**. Credentials and installation paths are removed from this excerpt. After a preparation failure or completed rollback, select **Check again**, then **Download & verify** to start a fresh operation; failure history is retained.

When **Recover operation** is offered, review the operation ID and version and confirm the possible service interruption and database rollback. The action stays disabled while a maintenance task is running, its state is unknown, active-work blockers remain, or fresh status cannot be read. Wait for the task to finish or its status to be confirmed; the page explains why recovery is paused. The service rechecks the task state and exact operation before scheduling recovery. Before installation changes any files, the updater preserves the PowerShell recovery scheduler and launcher alongside the recovery script and support files in the operation’s runner folder. The recovery task runs that preserved launcher directly with Windows PowerShell; it needs no installed Node worker or server imports to start or report a failure. It invokes the existing verified recovery procedure. It refuses overlapping updates, verifies matching installation/backup evidence and manifests, restores or initializes the packaging runtime as needed, validates HTTPS, and restarts the service. It preserves the original checks; this is not a force-unlock action. If installation leaves an in-progress receipt, the updater requests automatic recovery through the same task mechanism after its own task exits. Failed or unconfirmed recovery launches are reconciled against task status so the console can offer a retry after the task stops.

An operation prepared by the 0.37.1 updater has no preserved launcher. If automatic recovery is unavailable, use **Recover operation** in the running console; it adds the missing launcher to the protected runner and schedules the same PowerShell recovery path.

Rollback and recovery outcomes appear on the operation. If verification or service startup fails, the maintenance page remains available when its listener can safely resume, with guidance for using the preserved server recovery tool. It offers no maintenance mutation endpoints. A preparation cannot supersede an unresolved installation receipt; recover that operation first. Keep normal recoverable backups and do not remove update evidence while maintenance is active.

## PowerShell refuses an unsigned updater script

PowerShell uses the application's process-only execution policy. Enforced organization policy still applies; a policy refusal appears in failure details. Review that failure and your organization's script policy before retrying. The console does not weaken machine policy. These actions currently require the standard SYSTEM installation.

If neither the installed release nor its matching backup passes integrity/health verification, recovery refuses to start unverified code. An unavailable Windows host or unrecoverable backup cannot be repaired by an unreachable browser; use the organization's disaster-recovery process. No routine update failure requires a host command, private-file inspection or manual restart.

## Last resort: the console cannot start

Normal update, rollback and recovery flows remain automatic or console-only. Use this last-resort procedure only when a failed update prevents the console itself from starting and automatic recovery has not restored it.

On the installation host, open **Windows PowerShell as Administrator**. Identify the failed operation’s directory under the installation’s `data\private\platform-updates` folder and keep its runner, stage, receipt and backups intact. Substitute the installation path and exact operation ID below, then invoke the **preserved** recovery script:

```powershell
$installRoot = 'C:\FLYTIMP'
$operationId = '<failed-operation-id>'
$recovery = Join-Path $installRoot ("data\private\platform-updates\$operationId\runner\powershell\Recover-PlatformUpdate.ps1")
& $recovery -Root $installRoot -OperationId $operationId
```

The script refuses an active updater or mismatched evidence, verifies the installation and backup, and performs recovery, HTTPS verification and the service restart itself. It also exists in runners preserved by 0.37.1. When the console returns, review the operation’s outcome there. If integrity or recovery checks still fail, retain the evidence and use the disaster-recovery process; do not force-enable an unverified installation.

A live authenticated release replacement, machine certificate import and HTTPS restart still require acceptance on an isolated Windows installation with a qualifying release and real certificates.
