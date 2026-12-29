# 0.26.2 — every MSI installs for all users

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Defect fix. Packages built from now on install their MSI for all users, repair a device an earlier package
left with a copy only the SYSTEM account can use, and detection stops counting such a copy. No stored data
changes.

## What was wrong

Intune runs a package as the SYSTEM account. The console installed an MSI with PSADT's defaults, which set no
installation scope. Most MSIs install for all users by themselves (`ALLUSERS=1`). A dual-purpose MSI —
`ALLUSERS=2` with `MSIINSTALLPERUSER=1` — installs for the user who runs it, and when that is SYSTEM, its
files go to the SYSTEM profile, `C:\Windows\System32\config\systemprofile\AppData\Local\Programs\<application>`.
No user can start the application there, but Windows Installer registers the product, so detection found it
and Intune and the console reported it installed.

## What changed

**Every MSI installs for all users.** The install command passes `ALLUSERS=1` unless the recipe's installer
arguments set `ALLUSERS` themselves.

**A copy installed for SYSTEM only is removed first.** Before installing, the package removes any product of
the same family (the MSI's upgrade code, and its own product code) that Windows Installer records as installed
per user for SYSTEM, and logs it. Installations for all users, and other users' own installations, are not
touched.

**Detection does not count a copy installed for SYSTEM only.** The MSI probe counts only installations for all
users, and an Apps & Features entry whose install location is in the SYSTEM profile is skipped. Update-only
requirements track matching SYSTEM-only MSI copies separately: an older or equal version can run the repair,
but a newer version is never downgraded. Architecture checks still apply, and another user's per-user copy
does not make the device eligible.

Builds also record the MSI's declared `ALLUSERS` and `MSIINSTALLPERUSER` values.

## What operators should do

For each affected Intune app, open the application, choose
**Manage → Rebuild package**, then publish the result with **Update existing Intune app**. The Intune app keeps
its ID and assignments. On a device that has the SYSTEM-only copy, the new detection reports the application as
missing, so Intune runs the new package: it removes that copy and installs the application for all users.
Later versions of these applications are built this way without any action.

## Limits

An MSI that places its files in a per-user folder whatever its scope still does so; such a package needs its
own installer arguments. A device is corrected only when Intune runs the updated package on it.
