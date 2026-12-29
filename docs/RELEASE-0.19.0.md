# 0.19.0 — Home, application page and update policies

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

This release reorganises the console around the daily work of keeping customer applications current. Existing customer data, assignments and automation settings are kept.

## Home: what needs attention

Home replaces the previous overview. It lists what needs action, with how long each item has waited and one action to resolve it:

- failed or interrupted jobs, grouped per application and task
- guided deployments that stopped, and paused update rings or version transitions
- update rings waiting for approval once their delay has passed
- Intune app configuration that failed
- vendor versions newer than the version in Intune, unless automatic updates are already releasing them
- installations failing on at least 5% of reporting devices
- missing Intune permissions, a failed Intune connection and failing status collection

Operators with access to several customers can switch between the current customer and all customers. Items open the job, deployment, application or permissions for the right customer. The Home link shows the number of critical and review items. Figures below the list show applications, how many are up to date, available updates and reported installations.

## One page per application

Selecting an application opens its page instead of a side panel. The page has these tabs:

- **Overview:** vendor version, the version in Intune, installations, update policy and the application's attention items.
- **Versions:** every Intune version and unpublished package, with its assignments and installations.
- **Assignments:** the current Intune assignments of the newest version, read from Intune.
- **Devices:** installation counts and the device report.
- **Settings:** package configuration, update rings, profile and removal.
- **History:** the application's jobs.

The Applications list shows the current version, available updates, the update policy and installations. Removing an application sits behind a menu and on the Settings tab instead of among routine actions.

## Update policy

Each application has one update policy, with a recommended default:

- **Keep up to date:** new versions are uploaded and get the current version's assignments. After each release, the new version becomes the source, so later changes made in Intune carry forward. Optionally, and by default for new policies, the previous version's assignments are removed once the new version holds them.
- **Keep up to date with update rings**, **Upload new versions only**, **Build new versions only**, **Check for new versions only** and **Don't update automatically**.

Saving Keep up to date reads the source version's assignments from Intune for review. A review older than the saved policy is refused.

**Pause updates** keeps checking for new versions but builds, uploads and assigns nothing. A queued automatic upload that starts while paused is cancelled before any Intune change. Resuming checks straight away and uploads a package that was built while paused.

Moving assignments is a separate job. It removes only the assignment rows that were copied to the new version, one at a time, after confirming the new version has assignments in Intune. It stops without changes when:

- the previous version has assignments that were added or changed since they were copied
- the policy changed
- the new version has no assignments

Retrying continues with the rows that remain. Assignments are only moved between apps of the same purpose. An installation app that feeds update-only versions keeps its assignments, so new devices still get the application.

**Existing policies are unchanged.** Applications that already inherit assignments keep the previous version's assignments until an operator saves the policy with moving turned on. Saved fixed targets appear as "Custom: fixed targets" until another policy is chosen. The guided deployment's New versions choice uses the same policy names. For applications without automation it defaults to Keep up to date, which the review step shows before anything starts.

## Automatic status updates

Status is collected without clicking Refresh. For each application, installation reports are exported from Intune for the newest version of each purpose, every 12 hours by default. First collections are a few minutes apart. The same schedule refreshes:

- assignment status
- installed software, when the managed devices permission is granted
- the permission check

These are read operations; nothing is changed in Intune. Report schedules configured manually for individual apps keep their own interval. Device status shows the schedule, last and next collection, and apps whose collection keeps failing. It can be turned off or set to 6, 12, 24 or 48 hours per customer.

## Navigation and wording

The sidebar has eight destinations: Home, Catalogue, Applications, Rollouts, Devices & reports, Customers, Automation and Settings. Pages that belonged together appear as tabs in their destination, and every existing page address still works. Pages use admin terms, for example:

- Intune apps instead of Deployments
- Device status instead of Deployment reporting
- Rebuild needed instead of "Built · earlier inputs"
- Not signed instead of NotSigned

Long caveats move into "How this works" sections.

## Intune permissions

The Customers page lists each Microsoft Graph application permission the console uses, what it is for and whether it is granted. It also shows whether an optional permission is needed for a feature in use. The check reads the roles in the customer's application token and doesn't change the tenant. Missing permissions link to Microsoft Entra admin consent and appear on Home. Permissions for features not in use are listed separately.

Assignment removal, report exports and token roles were tested only with simulated Graph responses.
