# FLYTIMP: your first application

[Documentation home](README.md) · [Platform guide](PLATFORM-GUIDE.md)

This walkthrough takes you from the catalogue to an Intune pilot and its device results. Use a test application and designated pilot devices. Complete [Windows installation](WINDOWS-INSTALLER.md) and [browser setup](SETUP-WIZARD.md) first.

## 1. Choose the customer

Sign in and select the connected customer in the customer picker in the top bar. To add a connection, choose **Connect customer** below its list, configure that tenant's app registration, test permission coverage and sync groups. Follow the [permission checklist](APP-REGISTRATION.md). Deploying and collecting reports require write access; viewers can inspect saved evidence.

Open **Settings** for that customer and review company name, package log/cache paths, PSADT appearance and signing policy. These values enter future builds. The console's FLYTIMP logo and the customer's endpoint dialog artwork have separate roles. Select **Local packaging** when you want to prepare a package without connecting Intune.

## 2. Inspect the installer

Open **Catalogue**, find the application and inspect its source. Select the architecture and installer variant you intend to deploy. Keep **All users (SYSTEM)** for a machine package. Use [Current user](INSTALLATION-CONTEXT.md) only after enabling that destination and selecting compatible media.

Review source provenance, installation scope, URL, approved download hosts and available integrity evidence. An application display name does not establish its certificate publisher. Evergreen and WinGet can describe alternatives for the same application; compare the selected installers rather than treating every similar name or release channel as interchangeable.

Choose **Deploy to Intune** to continue with the catalogue settings, or **Customize application** to review arguments, detection, requirements, icon and package customization first. Shared-library configuration remains available to authorized MSP operators. Unsupported or incompatible installers cannot continue.

A catalogue deployment saves its application profile before you choose assignments. If you cancel the deployment choices, the setup remains saved without starting deployment; continue from the saved application in **Applications**.

## 3. Choose the purpose, targets and future updates

Choose how people receive the app:

- **Required installation** installs automatically for the selected targets.
- **Available in Company Portal** lets targeted users choose installation.
- **Update existing installations** upgrades applicable older installations without installing on devices where the app is absent.
- **Upload only** publishes an installation app with no targets. For an MSP patch, it publishes an unassigned update-only patch.
- **Upload update-only app without assignments** publishes an update for existing installations and leaves targeting for later. Use this when another administrator or workflow manages assignments in Intune.

For a pilot, select a designated group. Review exclusions, availability, deadline, time zone, device filter, notifications and restart settings. A deadline applies to Required assignments; a delay and deadline are separate decisions. [Assignment controls](ASSIGNMENT-CONTROLS.md) explains their effects.

Choose the future-update policy explicitly for a new profile. **This version only** keeps delivery manual. **Keep up to date** enables future builds and uploads with assignment inheritance and reviewed handover behavior. An existing profile starts with **Keep the current update policy**, including when that policy is disabled or paused. Deploying a version does not require changing its ongoing policy.

## 4. Review the exact effects

Choose **Review deployment**. Check the customer, profile, source, architecture, known version, named targets and exclusions, timing, filter and delivery settings. Read the current and proposed future policy, including assignment inheritance and retirement. Use **Back** to correct a decision before choosing **Deploy to Intune**.

If the application needs manual package review or exact-build readiness evidence first, use **Customize application**, build the package and open **Jobs → Details → View package**. Review installer and package hashes, generated detection/requirement scripts and the installation plan. Customer publication gates still apply to the guided flow. [Readiness](READINESS.md) explains exact-build evidence; [VM validation](VM-VALIDATION.md) covers an optional isolated SYSTEM lab.

## 5. Follow deployment progress

The guided flow prepares the source, builds a package, uploads and verifies its Intune content, then saves the selected assignments. Follow each stage in the progress dialog. Closing the progress dialog leaves the server operation running; use **Jobs** or the application to reopen it.

While a step runs, the dialog names the current action, for example **Downloading the installer** or **Uploading to Intune**. An upload counts the parts that Intune receives, such as **part 3 of 16**. A bar appears only when the whole is known. Otherwise the dialog lists the smaller steps and ticks those that are done. After the elapsed time comes the usual duration, once the application has at least two earlier runs of that step. A step that waits for the packaging worker names the application the worker is busy with.

**Show details** opens the job of a step that needs attention or was cancelled. **Details** at the bottom of the dialog holds the times and the job reference of each step, with **Copy job reference**.

A failed source or signer check needs trust or configuration review. After a lost upload response, FLYTIMP checks Intune for the publication marker. **Find upload** shows whether the app can be linked or is still within the visibility window. Follow the offered recovery action. Completed stages remain recorded.

When the flow finishes, inspect **Assignments**. Confirm the named target, intent and saved delivery details. Intune accepting the app and assignments does not establish successful endpoint installation.

## 6. Observe pilot devices

Open the application's **Devices** tab. Use **Collect from Intune** to request fresh observations or open the saved device report. Collection does not change application assignments. Check collection status and freshness; unavailable outcomes are not zero, and a device that has not reported is not established as successful.

Let pilot devices check in, then inspect endpoint logs and confirm installation, detection, removal and intended update behavior. Device results can lag. Expand delivery only after reviewing those results. For staged delivery, use update rings with reviewed groups, delays, approvals and any enabled health policy. A health gate needs supported static device groups and fresh exact-version reports.

## 7. Maintain the application

Open **Overview → Change policy** to change ongoing behavior deliberately. For **Keep up to date**, review whether it covers Install, Update or both, assignment retirement, supersedence and future timing. Retention is separate: replacing targeting does not delete an old Intune app or local package.

Use [Updates and management](MANAGEMENT-AND-UPDATES.md), [assignments](ASSIGNMENT-CONTROLS.md) and [retention](STORAGE-RETENTION.md) as the next steps. Keep a backup and follow [operations](OPERATIONS.md) before platform maintenance.
