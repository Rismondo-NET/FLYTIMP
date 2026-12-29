# FLYTIMP application dependencies

[Documentation home](README.md) · [Updates and management](MANAGEMENT-AND-UPDATES.md)

An Intune Win32 dependency is a prerequisite application. Choose **Automatically install** to let Intune install a missing prerequisite first, or **Require already installed** to check its detection without installing it. Select applications already published in the same customer's Intune tenant.

## Save prerequisites for future versions

1. Select the connected customer and edit the application profile.
2. Under **Intune dependencies**, enable **Apply these dependencies to new publications**.
3. Search by name, publisher, version or app ID, select prerequisites and choose each one's behavior.
4. Save the application. New Install and Update publications receive these choices before assignments start.

These settings do not change existing Intune apps or the dependencies of an in-place package update. The publication captures a reviewed dependency configuration and can resume its configuration phase after an interruption. A pending or failed configuration must be resolved before assignment; upload alone does not establish that the prerequisites were applied.

Prerequisite app IDs belong to the customer directory. Reconnecting to another directory requires reviewing and saving the settings again. Shared/portable recipe documents do not carry private Intune app IDs. A same-customer profile clone can retain saved dependency configuration for that directory, so review it before publishing the clone. MSP application sets use customer bindings for shared or external prerequisites.

## Edit a published app

Open **Dependencies** beside the selected published Intune app. Review its live relationships, add/remove prerequisites and save. Saving replaces that app's outgoing dependency list and preserves outgoing supersedence. It affects existing assignments for that app; it does not update the profile's future-publication policy.

The picker follows all pages of that tenant's published Win32 apps. If a prerequisite is absent, publish its installation package first. FLYTIMP does not package arbitrary prerequisites as a side effect of dependency selection.

## Limits and pilot checks

The server rejects self-dependencies, cycles, stale edits, unsupported relationships and chains exceeding 100 dependencies. An Update-only app cannot automatically install an absent prerequisite; choose its Installation app or **Require already installed**. Both endpoints of a relationship need compatible observed installation contexts.

Dependency changes use Graph beta relationship replacement and the customer's application-management permission. The platform rechecks live relationships before and after saving, but Graph supplies no transaction covering simultaneous edits from another administrator. Coordinate Intune relationship edits during console operations. Review the final dependency chain and test a pilot device with and without each prerequisite.

See [version transitions](VERSION-TRANSITIONS.md) for moving selected incoming dependencies to a replacement app and [Intune configuration](INTUNE-CONFIGURATION.md) for ESP/tag/category transfer. Those actions have separate previews and effects.
