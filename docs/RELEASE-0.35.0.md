# FLYTIMP 0.35.0

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

**Keep up to date** can now give each new version the same availability and deadline timing as the version it replaces, instead of copying fixed dates. Home warns when a copied deadline has already passed.

## Why

Keep up to date copies each version's assignments to the next one, fixed dates included. Suppose Firefox 142 was assigned as Required, available on 1 September with a deadline of 8 September, so users had a week. When Firefox 143 arrives on 1 October, it gets the same dates. The deadline has already passed, so Intune installs it at the next check-in and users get no week. Assignments without dates, which install as soon as possible, are not affected.

## Keep the same timing for each new version

A new option in the update policy (**Keep up to date**), off unless chosen. With it, dates count from when each new version is given its assignments:

- The time between availability and the deadline is kept exactly.
- An availability delay is kept when it lies within 90 days of the moment the previous version received its assignments. Otherwise the new version is available as soon as it is assigned.
- A deadline with availability *as soon as possible* is measured from that same moment. When it lies before it or more than 90 days after, the date cannot be read reliably and is kept as it is.
- That moment is recorded whenever the console assigns a version. For a version assigned before this release, its upload time is used.

In the example, Firefox 143 becomes available when it is assigned, with its deadline a week later, and so does every version after it.

The policy review lists each assignment with fixed dates, marks deadlines that have passed, and shows both outcomes: the dates copied as they are, or the same timing with the dates a version assigned now would get. The checkbox chooses which one is shown.

The choice applies when a new version's assignments are planned; a saved plan keeps its dates when it is retried. Dates move by whole seconds and keep the exact text form Intune returns, so the check that Intune stored exactly the planned assignments still works as before.

## Home warning

While a Keep up to date policy copies dates as they are, Home shows **New versions will install without a grace period** once the current version's deadline has passed. It names each affected deployment with its deadline and opens the update policy. The daily check reads the current version's assignments from Intune so the warning follows changes made there.

## Updating

The all-deployments review no longer fails to save when its timing preview changes with the clock. Shifted dates have not been tested with a live Intune tenant.

Install through **Settings → Platform updates**. For each application Home names, open the update policy, check the review and tick **Keep the same timing for each new version**.
