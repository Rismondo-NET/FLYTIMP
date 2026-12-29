# FLYTIMP · Named deployment profiles

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Use named profiles to manage independent configurations of one application variant. Existing profiles retain their durable IDs and history. Storage, readiness and installation-context checks apply to each profile; no separate profile service is required.

## Configure the same variant twice

1. In **Applications**, rename the existing default profile to **Chrome Standard**.
2. Choose **Clone**, enter **Chrome Restricted**, and edit its scripts, installer arguments, shortcut policy or detection. The source, architecture and channel can remain identical.
3. Under **Profile package settings**, optionally override branding, logging, cache, deployment mode and minimum Windows release. Unchecked means inherit customer settings. Code signing always comes from the customer administrator's policy.
4. Select either configuration in the **Deployment profile** picker. Selection is remembered separately for each customer in this browser.
5. Build and publish each profile. Each profile has its own Intune app objects, automation subscription, links and rollout history, even if its package bytes match another profile.
6. Use **Automation rings** to save a profile-specific template, or **Use customer ring template** to inherit. Enable scheduling/building/publishing separately on each profile. Direct assignments and manual rollout rings continue to use the existing publication workflows.

If any application inherits the customer template for automatic rollouts, every ring in that template must use **Required** intent. A rejected save reports how many applications inherit the template. If an existing ring configuration blocks a rollout, **Home → Needs attention** names the application and directs you to its rings. Saving valid Required rings clears the item. The rollout starts when its other conditions are met.

Cloning copies recipe customizations and package overrides. Same-customer clones can retain saved profile prerequisites for the current directory; review those before publication. A clone starts without automation, ring templates, publications, deployments, links, MSP enrollment, approvals or assignment history. Review and enable it explicitly. Rename changes future upload display names; existing Intune objects and immutable build snapshots remain intact. Once a profile has build/deployment history, changing installation context requires a clone; see [Installation context](INSTALLATION-CONTEXT.md).

## Identity, migration and recovery

`recipe.id` remains the deployment-profile ID. Existing `recipeId` references keep their original meaning, so no builds, publications, subscriptions, links, enrollment records, jobs or rollouts are rekeyed. `applicationId` identifies the selected source plus architecture, filters (including channel/language) and inner archive installer. It is recomputed on recipe writes; it is never an authorization identifier. Provider IDs are case-insensitive; manual URL paths retain their case.

Startup runs the transactional, repeatable `deployment-profiles-v1` migration. Existing recipes become **Default** profiles without changing IDs, timestamps or configuration. If an old database already has duplicate variants, all records survive: the additional records receive distinct **Imported profile N** names. Review these historical duplicates before enabling more automation. No credential, signing policy, existing upload, assignment or rollout is modified by this migration.

Profile names must be nonempty and contain no control characters. Names are compared using Unicode normalization, trimmed whitespace and case-insensitive matching within one customer/application variant. Duplicate clone/rename requests return 409. **Default** is reserved for the original profile. Legacy enrollment requests without a profile name, and requests for Default, reuse the original profile even after it is renamed. Explicit named enrollment reuses that named profile without overwriting its settings. MSP baseline campaigns continue to enroll/update the original profile and leave clones untouched.

When a new profile matches an existing one but the entries differ, the editor keeps your entries. Choose **Save under another name** to keep them in a separate profile. **Edit saved profile** opens the stored settings and discards the draft. The recipe creation API returns HTTP 200 with `reused: true` and lists differing submitted field names in `unappliedSettings`. Identical requests omit that list. When **Record update failures** is checked, the editor sends `recordUpdateFailures: true` on creation to compare that choice against an existing opt-out. The marker is never stored. API requests that omit both the marker and `updateResilience` leave the choice unspecified.

Package reuse requires the complete effective build configuration and verified file hashes: scripts, installer metadata, icons, customer/profile settings, signing, runtime and generator implementation. Profile labels themselves do not change package bytes. Reused bytes receive a separate customer/profile build reference; Intune publication reuse additionally requires the same profile and purpose. Known apps belonging to another profile are not treated as accidental duplicate publications; ambiguous external apps still require review. Update-only requirements, upload markers, receipts and unresolved-upload reconciliation remain in force.

One active or paused rollout is allowed per customer/profile. The server rechecks this after asynchronous group validation, including simultaneous requests. Another profile's rollout can proceed independently. Renaming does not unlock a second rollout for the same profile.

## Targeting warnings

**Targeting** on a profile and **Check profile targeting** in direct/ring assignment forms compare sibling configurations. Assignment/rollout API responses also contain `warnings`; worker/ring execution records detected conflicts in audit history. Warnings never merge assignments or silently change targets.

The check combines local scheduled/history targets with live assignment reads for this customer's known publications and explicitly linked apps. Equal group IDs and broad All Devices/All Users targets raise potential-overlap warnings. Local historical targets are retained conservatively because assignments may outlive a cancelled rollout or failed job. Deleted or externally changed assignments can therefore produce false positives. A failed live read is reported as unverified, not as clear targeting.

This is not a group-membership evaluator: different groups can contain the same devices, and filters/exclusions, nested groups, user/device relationships and external unlinked apps are not fully evaluated. Review the target device population in Intune. Standard version detection may satisfy both profiles on the same device even if their settings differ; use suitable custom detection and disjoint targeting when configuration enforcement requires it. No endpoint compatibility or coexistence claim is made.

## Remove a profile

**Remove from platform** retains package and publication evidence and leaves Intune apps and assignments untouched. A normal confirmation stops the profile’s automation; its own inheritance references do not block removal. References from other profiles need the dialog’s explicit, audited **Stop automatic inheritance for these and remove** action. This clears their selected sources and leaves future automatic uploads unassigned while preserving current assignments. The server checks the reviewed revision and commits those policy changes together with removal. See [management controls](MANAGEMENT-AND-UPDATES.md#remove-an-application-profile).

## API additions

All paths below are under `/api/tenants/:tenantId`, require an authenticated customer-scoped administrator/operator and CSRF protection, and use the existing recipe/profile ID.

| Method and path | Body / behavior |
| --- | --- |
| `POST /recipes/:id/clone` | `{ "profileName": "Chrome Restricted" }` |
| `PUT /recipes/:id/profile` | `{ "profileName": "Chrome Standard" }` |
| `PUT /recipes/:id` | Existing complete recipe body, optional `profileName` and `profileSettings`; `profileSettings: null` restores inheritance |
| `PUT /recipes/:id/rings` | `{ "rings": [...] }`; `null` restores customer rings without changing automation flags |
| `POST /recipes/:id/targeting-preview` | `{ "targets": [{ "target": "groups", "groupIds": [], "excludeGroupIds": [] }] }`; read-only preview via CSRF-protected POST |

Existing state, recipe, build, publication, automation, assignment, link and rollout routes remain available. Viewers retain read-only state access.

## Documentation consulted

Checked 11 September 2026. Patch My PC documents deploying the same source with different display names and configurations; this provides competitive context, not a claim of parity. [Patch My PC multiple configurations](https://docs.patchmypc.com/patch-my-pc-cloud/deployments/technical-references/deploy-same-app).

Live overlap inspection uses the existing Graph **v1.0** assignment-list endpoint and existing Intune application permissions. [Microsoft assignment list](https://learn.microsoft.com/en-us/graph/api/intune-apps-mobileappassignment-list?view=graph-rest-1.0). Publishing retains IntuneWin32App and its **Graph beta** dependencies; no new beta dependency is introduced. [Microsoft Win32 app creation](https://learn.microsoft.com/en-us/graph/api/intune-apps-win32lobapp-create?view=graph-rest-beta), [provider Add-IntuneWin32App](https://github.com/MSEndpointMgr/IntuneWin32App/blob/master/Public/Add-IntuneWin32App.ps1), [provider Get-IntuneWin32App](https://github.com/MSEndpointMgr/IntuneWin32App/blob/master/Public/Get-IntuneWin32App.ps1).

Profile names are passed as parameter data to PowerShell; wildcard metacharacters are escaped for the provider's name search, and exact publication markers still control recovery. Existing PSADT lifecycle hooks and process execution remain unchanged. [PSADT process API](https://psappdeploytoolkit.com/docs/reference/functions/Start-ADTProcess).
