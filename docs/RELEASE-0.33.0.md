# FLYTIMP 0.33.0

> **FLYTIMP release record.** Changes and limits apply to this release. Use the [current documentation](README.md) for operating instructions and the [history index](HISTORY.md) for other versions.

## Application dependencies

Add or configure an application and open the **Dependencies** step. Select published Win32 prerequisites from the current customer and choose **Automatically install** or **Require already installed**. The review step includes the saved choices. Update-only prerequisites support detection only.

Choices are stored per customer directory and application profile, outside shared and portable recipes. Saving an application makes no Intune writes. Each new Install or Update publication applies and verifies its prerequisites before the remaining publication configuration and assignment stages. A failure leaves publication configuration blocked and retryable, without uploading another app. Retries reconcile accepted writes and retain the policy snapshot belonging to that publication. Existing profiles are unmanaged until explicitly configured.

The picker requires prerequisites to have been published to Intune. Choices reference exact Intune app IDs; they do not automatically select newer prerequisite versions. Existing published apps and in-place package updates retain their relationships. To change those, use **Applications → Intune apps → Manage → Dependencies**. Supersedence relationships remain intact. Reconnecting a customer to another directory requires reviewing saved dependency settings before new publication. Saved prerequisites are protected from retention cleanup while an active profile uses them.

## Retention and table controls

**Enable automatic retention** is visible in each application row under **Automation → Retention & recovery**. It is no longer hidden in the More menu. Disabled or inherited policies open the policy editor first, and the review explains the remaining enable step. Automatic deletion still requires explicit confirmation.

A retention preview shares Graph reads across published versions and deletion previews instead of repeatedly scanning the same tenant references. Approval and execution perform fresh checks, and unknown references continue to prevent deletion.

Intune settings has an **Edit** action on each saved profile. Data tables support keyboard-accessible column sorting, including numeric versions, file sizes and dates. Applications and Intune apps sort the full filtered data before pagination. Applications offers **10, 20, 50, 100 or All** rows per page. Row actions and selections remain attached to their records.

## Updating

Live Intune behavior and installation on devices remain unverified.

Install through **Settings → Platform updates**. Publishing this release does not deploy it to a server or enable retention policies.
