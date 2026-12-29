# FLYTIMP 0.34.0

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

Applications now carry their own Company Portal details and device requirements. Assignments can delay availability, use the device time zone and give users a restart grace period. Installer settings gain a maximum run time. The catalogue labels installer variants so that each one can be told apart.

## Company Portal details and device requirements

**Applications → Configure → Customization → Company Portal details and device requirements** holds these settings:

- description, information URL, privacy URL, developer and owner
- whether the app is featured in Company Portal
- minimum free disk space, memory, logical processors and processor speed

Adding an application from the catalogue prefills the description, links and developer from its WinGet manifest, or the product website from Evergreen. Every new upload uses the saved values. An empty description keeps the generated "packaged with PSAppDeployToolkit" text. Update-only apps are never featured, because users are not offered them.

These are Intune app properties rather than package content. Changing them never needs a rebuild, does not change a package's build key and does not invalidate validation evidence.

To bring apps that are already in Intune up to date, tick **Also update the existing Intune apps** when saving. This writes the details and requirements to every live app FLYTIMP uploaded for the application, without rebuilding or touching assignments. The result lists how many apps were updated, already current or not updated, with the reason for each app that could not be updated. **App properties** on a single deployment now edits the same fields.

## Assignment timing and restart grace

Direct assignments, guided deployments and ring stages can now set three things:

- **Available after (days)**: when the app becomes available. A Required deadline then counts from availability. A zero deadline installs as soon as the app is available.
- **Time zone**: UTC or the device's own time zone.
- **Restart grace period**: grace period (up to two weeks), countdown and optional snooze. Intune applies it when the app's restart behavior is based on return codes or forced.

Times count from the stored assignment time, so a retried assignment writes exactly the same values. Uninstall assignments keep Intune's defaults. **Edit assignment** can add, keep or remove a restart grace period on an existing assignment, and set its start and deadline in the device time zone. Settings left unused are not written, so existing assignments, rings and saved policies behave exactly as before.

## Maximum run time

**Installer restart, run time and return codes** (previously *Installer return codes, restart and Company Portal*) now includes the maximum run time, from 1 to 1,440 minutes. It is applied when a new app is created, through **Installer settings** on an existing app, and when a package update replaces an app's content. A profile that never sets it keeps Intune's default of 60 minutes and its current build key.

## Catalogue variant labels

Installer variants were labelled only by channel, language, edition and scope. Sources that differ in another field showed identical entries, for example the three Adobe Acrobat DC patch variants. Each label now also shows the fields that tell variants apart; a remaining tie adds the file name. A source that only publishes update patches (MSP), such as Evergreen's Adobe Acrobat DC feed, now says that a patch needs an existing installation and cannot be packaged on its own yet.

## Updating

Intune has not yet received these settings from a real tenant; confirm them on a pilot app before relying on them.

The packaging script is part of every build's key, and it changed. Existing builds therefore report *Source, runtime or build implementation changed*, and validation evidence recorded for them becomes stale, as after earlier releases that changed it. Their packages and Intune apps are unchanged. Rebuild when convenient, or let the next vendor version build normally.

Install through **Settings → Platform updates**. To add portal details to existing applications, open each one, fill in **Company Portal details and device requirements** and tick **Also update the existing Intune apps**.
