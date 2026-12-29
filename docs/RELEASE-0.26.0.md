# 0.26.0 — a new version takes over from the one it replaces

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Keep up to date now hands each new version over completely: Enrollment Status Page profiles that waited for
the previous version wait for the new one, the new version receives the previous version's scope tags and
categories, and, when the update policy asks for it, the new version supersedes the previous one in Intune. A
package icon whose host refuses the download no longer stops the build, and the job history shows what each job
did again.

## What was wrong

**Enrollment Status Page profiles kept waiting for retired versions.** Keep up to date copied a deployment's
assignments to each new version and then removed them from the version it replaced. Nothing else moved. An
Enrollment Status Page (ESP) profile that tracks selected apps only waits for those assigned to the device, so
once the previous version's assignments were gone the profile listed an app assigned to nobody and did not list
the new one. Devices in setup no longer waited for the application. The previous version’s
scope tags and categories were not carried over either. Only the manual version transition moved these.

**Supersedence could not be automated.** There was no way to have a new version supersede the one it replaces.

**Icon download failures looked like installer failures.** The downloader did not retry HTTP 429 responses and described every failure as an installer download.

**The job history put default outcomes into words.** Since 0.23.3 the console loads a summary of each job at
sign-in. That summary dropped the fields the job history reads, so a removal said *Removed 0 assignments*, an
inherited assignment *Copied 0 assignments*, a reused package *Package ready.*, and a copy of assignments was
labelled *Assign application*.

## What changed

**A new version is handed over.** When Keep up to date removes the previous version's assignments, a hand-over
runs first; when the policy keeps them, it runs as its own job, *Hand over to new version*, once the new version
has its assignments. The hand-over:

- replaces the previous version with the new one in every ESP profile that tracks selected apps and lists it.
  A profile that still lists an even older version of the same deployment is corrected in the same step, so a
  profile that missed versions is repaired. Only installation apps take part: an update-only app cannot be an
  ESP blocking app;
- gives the new version the previous version's scope tags and categories;
- makes the new version supersede the previous one when the policy says so (below).

Each part reads the current state before writing, so a retry repeats only what is not in place yet. When the
customer connection lacks `DeviceManagementServiceConfig.ReadWrite.All` or `DeviceManagementRBAC.Read.All`, the
ESP, scope tag and category part is skipped and the job names the missing permissions, rather than stopping
the deployment. A failed hand-over is listed on Home, its job offers **Retry hand-over**, and until it is
resolved it holds back the deployment's next version, as an unfinished removal does. Retention keeps both
versions while a hand-over is open.

**Versions already in Intune are handed over at the next check.** A current version that received its
deployment's assignments before this release is handed over once, from the app it copied them from, at the next
check of its application.

**Supersedence is an option of the update policy.** Keep up to date has a new option, **Supersede the previous
version in Intune — the new version updates it in place**. It is off unless chosen. The console only creates
supersedence of type *update*; *replace* would uninstall the application first. An update-only version never
supersedes the installation app. A new version that depends on the previous one is not made to supersede it:
the hand-over stops and says why. The new version's other relationships, such as its dependencies, are kept.
The previous version stops superseding the one before it, so every chain stays one step long: Intune's
supersedence limits are never reached and older versions stay free for retention to remove.

**A refused download is asked again, and names what it was.** A host that answers 429 or 502–504 is asked again
after the delay it names in `Retry-After`, otherwise after 5 and then 10 seconds: three attempts at most and
never more than a minute per wait. Installers and icons are retried alike, and a failure now says *Icon
download* or *Installer download*, with advice that fits.

**An icon that cannot be downloaded no longer stops the build.** When a recipe's icon URL still cannot be
downloaded, or does not deliver a PNG of at most 2048 pixels, the build uses the installer's own icon and the
build job says so, for example *Package ready. Icon download returned HTTP 429 from upload.wikimedia.org. The
host was still refusing requests after 3 attempts. Retry later. This version uses the installer's own icon.*
The next build downloads the icon again. A script package has no installer icon, so its build stops and names
the icon.

**Home opens the update policy.** Home items about an update policy open the **Update policy** dialog directly
instead of the application's settings tab.

**The job history says what jobs did again.** The job summary carries the few fields the job history puts into
words; bulky fields still stay with the full record.

## What operators should do

- **Failed icon download:** retry the failed build, or wait for the next daily check.
- **ESP profiles:** the next daily check hands over the current versions automatically. Choose **Check now** to do it immediately.
- **Update-only deployments:** if Home still shows *New update-only
  versions arrive without assignments*, choose **Review update policy** on that item and save the policy, as
  described in 0.25.0. Saving checks the application straight away.
- **Supersedence:** optional. Turn on **Supersede the previous version in Intune** in an application's update
  policy where Intune should treat each new version as the update of the previous one.

No saved policy is changed by installing this release.

## Limits

The console only changes ESP profiles that already list a version of the deployment; adding an application to
a profile remains the Intune configuration of that application. Supersedence is written for versions handed
over from now on, including those handed over at the next check; earlier chains are left as they are. Graph
offers no transaction spanning several objects, so an external Intune change between the final read and a write
remains possible; every write is verified afterwards. Tests use isolated fixtures and mocked Graph responses;
they do not establish endpoint installation behaviour.
