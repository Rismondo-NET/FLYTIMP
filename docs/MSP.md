# FLYTIMP · MSP operations

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

## Reviewed mixed-source baselines

Shared profiles and application sets now have immutable revisions. Each set entry pins a shared revision; edit the set to adopt a newer one. **Customers → App sets & campaigns** shows customer bindings, configuration differences, retained overrides, missing prerequisites and durable delivery progress. A preview expires after 15 minutes and belongs to its reviewing operator. A changed customer directory, profile, content binding, configuration or mapping requires a new preview.

Custom installers, script bundles and licensed applications use customer-content slots. Upload and verify private content separately in each customer, then select the version in **Customer bindings**. Licensed content must match the maintained vendor version, hash and verified publisher. A managed campaign can opt into copying verified shared content with recorded redistribution rights. The copy belongs to the destination customer, and the reviewed binding takes precedence.

Customer overrides are preserved by field. To replace overrides, provide a reason and choose all overrides or enter the exact field paths shown in the campaign preview. Select **Keep up to date** with automatic publication to review an existing deployment’s assignment sources for future updates. A campaign that starts rings immediately cannot use this option. Customer group/filter mapping names correspond to ring stage order. External dependencies map to that customer's published application IDs. Shared dependencies must be included in the set, form an acyclic graph and finish publication before dependent assignment proceeds. Customer categories, scope tags and ESP choices retain their directory-bound mappings; missing or ambiguous names block that target before jobs begin.

The [MSP and device operations API](MSP-SERVER-API.md) describes reviewed retries across an operation, binding readiness and pinned revisions, onboarding blueprints, and customer-scoped device lookup and actions.

Configuration, build, publication and rollout completion are separate milestones. One failed target does not block independent customers. Select **Review targets and resume** for incomplete steps, or **Retry all failed targets** to review multiple targets together. FLYTIMP checks uncertain uploads automatically. Use **Find upload** if the case still needs review. Source checks continue while an unfinished campaign target holds automatic build and upload for that profile. New customers can be selected without rerunning successful existing targets. Cancelling work prevents subsequent steps. A write already accepted by Intune can still finish.

**Assign existing deployments** previews directory-specific groups, exclusions, filters, and assignment timing and delivery options. Select the deployments, configure the assignment for each customer, and review the eligible targets. Existing assignments are preserved. **Bulk results** offers individual retries and **Retry all failed targets** using the original schedules. External assignment changes invalidate execution and retries; they are never accepted silently as part of a resumed plan.

Graph assignments and categories use individual references; dependencies use the existing Graph beta `updateRelationships` API and preserve unrelated relationships. Scope tags and ESP configuration also use Graph beta. The API provides no conditional `updateRelationships` replacement contract, so concurrent external edits between the final read and write remain a provider limitation. See [Microsoft assignment creation](https://learn.microsoft.com/en-us/graph/api/intune-apps-mobileappassignment-create?view=graph-rest-1.0) and [relationship updates](https://learn.microsoft.com/en-us/graph/api/intune-apps-mobileapp-updaterelationships?view=graph-rest-beta).

Confirm installation on a test device before relying on a deployment outcome.

## Customer readiness and onboarding

Open **Customers → Binding readiness** to compare group and filter bindings across App Sets and customers. Expand a cell for pinned, applied and available library revisions. Select any name-pattern suggestions you want to use and choose **Review and apply mappings**. Review and save the full customer mapping in the binding form.

In **Customers → Onboarding**, administrators can save blueprints with an App Set and optional ring, notification and Update health defaults. The defaults are edited as JSON. Use portable group and filter keys in ring templates. Switch to a newly connected customer, map its resources and review the plan before applying. Applying a blueprint pins the App Set and saves the reviewed defaults. Start deployments separately in **App sets & campaigns**.

Choose **Entra registration script** to generate and copy PowerShell for the app registration. Review the Microsoft Graph permissions before running it in the intended directory. Optional email, device sync and log collection permissions are selected individually.

## Fleet and device investigation

Open the customer picker in the top bar to change the customer. With more than six customers it has a search by name or tenant ID. Choose **Find by tag…** below the list to filter by notification tags. **Customers → Fleet boards** gives operators paged risk, baseline and drift, and software views. Open a row to see its customer evidence. Device counts are lower bounds based on available observations.

Under **Devices & reports → Device lookup**, find a device by exact name or managed device ID in the active customer. Review stored application outcomes, waiting evidence, remediation markers and the Intune software inventory. Operators can request a sync or log collection after typing the exact managed device ID. These are asynchronous Intune requests and require the optional Microsoft Graph application permission shown by the console if it is missing.

## Find and prepare applications

Open **Catalogue**. Search the current Evergreen and WinGet indexes by title, publisher or package ID; filter by provider or supported PSPackageFactory metadata coverage. Counts change with source refresh, and providers can list the same product. These are source definitions; inspect and validate the profiles used by each customer. See [Application sources](APPLICATION-SOURCES.md).

Choose **Inspect**, select architecture and an installer variant, then choose **Add to shared library**. The editor is filled from live source data, known icon URLs and matching starter recipes. MSI is preferred within the recipe's architecture and filters. Selecting a specific installer type restricts future discovery to that type; remove that filter if a reviewed fallback is desired.

WinGet recipes follow the current version in the source index and enforce the installer's manifest SHA256. The worker downloads the installer and wraps it with PSADT; it does not require WinGet on customer endpoints. Current user packages need administrator enablement and compatible media. MSIX/APPX packages and bundles use device provisioning for SYSTEM and app registration for the current user. ZIP variants need one known inner MSI/EXE; portable-only variants remain unsupported. See [Installation context](INSTALLATION-CONTEXT.md).

For MSI, metadata supplies installation/uninstallation and stable UpgradeCode detection. For EXE, review silent arguments, uninstall behavior and file or HKLM registry version detection. Missing fields cause a build to fail rather than publishing an incomplete package. Registry uninstall uses the registered QuietUninstallString; configure an explicit uninstall executable when the vendor does not provide one.

Choose a known PNG URL, upload a PNG or extract the installer's embedded icon. Extraction fails clearly if no usable resource exists. A valid PNG is mandatory in every built package and is supplied to Intune during publishing. Client log paths and company branding are captured from the customer settings at build time.

Use **Catalogue → Refresh sources** to refresh the catalogue immediately. Scheduled refresh runs daily. The WinGet source MSIX must have a valid Microsoft signature before its SQLite index is read. Failed refreshes retain the previous searchable index. Evergreen discovery uses the installed Evergreen module and current application definitions.

## Build a shared application baseline

1. Open **Customers → App sets & campaigns → Create app set**.
2. Name the baseline and select shared recipes. The initial **Workstation essentials** set is editable.
3. Add each customer through **Connect customer** in the customer picker, then test the connection and sync groups.
4. Switch to that customer and configure **Settings**. If using optional **Update rings**, map pilot/validation/production to that customer's own groups. Direct assignment needs no ring template.
5. Select **Deploy to customers** on the app set. Choose any combination of customers and a terminal stage: enroll recipes, build packages, upload, or upload plus rings.
6. Choose update-only or installation purpose, and whether future discovery/build/publication should be automated.
7. Review the campaign preview. It shows every target, additions, baseline changes, preserved customer overrides, missing credentials/rings, log paths and ring mappings.
8. Start the campaign. Progress and failures appear per application/customer target. Open a target's jobs or rings directly from the campaign.

One failed customer target does not block others. A repeated submission with the same operation ID returns the existing campaign. Reapplying an app set reuses its linked customer recipes. It preserves customer edits unless **Replace with shared recipe revision** is selected. Editing the shared library increments its revision; another campaign applies that revision to chosen customers.

Each deployment campaign snapshots recipes, customer settings and rings. Later template edits do not silently alter an already-queued build. Credentials are read from the current customer connection so rotations do not require rewriting queued jobs.

## Updates and rings

Automatic publishing is opt-in. Policies can follow existing Install/Update purposes or a reviewed selection. Keep up to date reviews each included purpose's assignment source; choose all existing deployments when both should advance. Upload-only leaves new apps unassigned, and rings stage delivery. An operator can also assign a published app directly. Ring delays start after the previous stage's actual assignment, with separate approval and enabled health requirements. Operators can approve, pause, resume or cancel future work. Review pilot device results before production. See [Updates and management](MANAGEMENT-AND-UPDATES.md).

Campaign cancellation marks queued jobs cancelled and prevents subsequent pipeline steps. A job or Graph assignment already in flight can finish. Existing Intune apps and assignments remain; cancellation does not uninstall applications.

App-wide reporting and native Win32 **Dependencies** are available for publications. Saved profile prerequisites can apply to new versions; app-specific dependency edits affect only that app. Customer resource IDs remain directory scoped. Optional health thresholds, reviewed transitions and assignment retirement are implemented; arbitrary prerequisite packaging and endpoint downgrade are outside the supported flow. Validate installation, update, uninstall and log paths in customer test groups. See [Dependencies](APPLICATION-DEPENDENCIES.md), [Health gates](HEALTH-GATES.md) and [Version transitions](VERSION-TRANSITIONS.md).

## Technician access

In **Operators**, administrators create named accounts and assign roles:

| Role | Access |
| --- | --- |
| Administrator | All customers, connections, operators, shared recipes and campaigns |
| Operator with all-customer scope | Shared library/app sets/campaigns and customer package operations; cannot administer accounts or tenant credentials |
| Operator with selected customers | Package operations, settings and rings only in those customers |
| Viewer | Read-only results for assigned customers; can change their own password |

Account changes invalidate other sessions for that account. Disabled accounts cannot sign in. The original `admin` account stays available for recovery and cannot be disabled or demoted. Initial credentials are stored locally at `C:\PackageFactoryConsole\data\private\first-login.txt`; named accounts are configured through the operator form.

The MSP dashboard aggregates only customers visible to the signed-in account. Tenant credentials are encrypted at rest and never returned to the browser. Local password authentication remains the installation default. Administrators can configure tenant-owned OIDC, SAML or LDAPS providers, customer access rules and single-provider login in Settings. See [Authentication](AUTHENTICATION.md), including IdP MFA and session-revocation limits.

## Reinstall or move to another VM

Use the [setup guide](SETUP.md) and source ZIP on another Windows VM. A fresh installation creates its own database, encryption key and admin password. Reconnect customer tenants, or restore the complete protected database/key/runtime/artifact set using the [backup procedure](OPERATIONS.md). Recreate or restore tenant certificate private keys and replace the HTTPS certificate for the new hostname.

Evergreen is searchable immediately. The worker downloads and verifies the WinGet list on first start. Until then, search shows the available sources and WinGet update checks stay due until the list is available. Runtime source refresh and installer packaging require outbound access. Application sets, operators, customer mappings and campaign history live in the database and follow the database backup.
