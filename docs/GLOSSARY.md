# FLYTIMP glossary

[Documentation home](README.md) · [Platform guide](PLATFORM-GUIDE.md)

| Term | Meaning in FLYTIMP |
| --- | --- |
| Customer / tenant | A workspace with its own settings and history. A connected customer points to one Microsoft Entra directory and Intune tenant. Its FLYTIMP customer ID and Microsoft directory ID have separate meanings. |
| Local packaging | A workspace that builds packages without an Intune connection. Discovery still needs the selected source's network access. |
| Catalogue | Searchable source definitions and manifests. Catalogue presence does not establish endpoint validation. |
| Maintained recipe | A reviewed starter configuration or catalogue override. Validate the selected package and environment before customer delivery. |
| Source | Evergreen, WinGet, GitHub, a manual HTTPS download or customer-owned verified content. |
| Variant | A particular source, architecture, installer family, language, channel and applicable scope. |
| Recipe | Packaging configuration such as source selection, trust, arguments, detection, requirements, icon and lifecycle scripts. Persisted APIs use `recipe` and `recipeId`. |
| Deployment profile | The named, independently managed customer configuration of a recipe. Its durable ID owns builds, publications, automation and history. |
| Effective settings | Customer defaults combined with the profile's permitted overrides and applicable administrator policies. |
| Installation context | `system` (All users / SYSTEM) or `user` (Current user). Controls execution, registration and detection scope. |
| Release | The source's discovered or declared version and installer metadata. A FLYTIMP platform release has a separate version. |
| Build / package | An immutable snapshot of configuration and verified media, generated PSADT content, detection/requirement scripts, icon and `.intunewin` artifact. |
| Build key / fingerprint | A hash of effective package inputs and generator/runtime identity used to decide whether verified bytes can be reused. |
| PSADT | PowerShell App Deployment Toolkit. FLYTIMP generates its v4 wrapper to run install, uninstall and optional repair behavior on Windows endpoints. |
| `.intunewin` | The encrypted Win32 content artifact uploaded to Intune. It contains deployment content, rather than all console state. |
| Publication | A build/purpose recorded against a specific Intune app object and publication identity. |
| Installation app / Install | An Intune publication that can install the application when absent, subject to requirements. |
| Update-only app / Update | A publication whose requirement rule permits an existing older installation. It does not install an absent application. |
| MSP, managed service provider | An IT provider operating application delivery for several customer organizations. |
| MSP patch | A Windows Installer `.msp` file that patches an existing MSI product. This use of MSP has a separate meaning from managed service provider. |
| Linked app | An existing Intune app explicitly associated with a profile/purpose. Linking does not prove its content matches a FLYTIMP build. |
| Assignment | An Intune target and intent, with settings such as filter, notification, availability and deadline. Required, Available and Uninstall have different effects. |
| Ring / rollout | A stage template / durable execution of staged targeting. Stage completion records assignment progress; health evidence supplies any enabled installation gate. |
| Update policy / subscription | The profile's chosen behavior for future discovery, builds, publications and assignment handover. `subscription` is the persisted automation record. |
| Supersedence | An Intune relationship between a replacement app and the app it replaces. It differs from removing assignments or deleting an app. |
| Dependency | A prerequisite Intune Win32 app whose detection must pass or which Intune should install first. |
| Version transition | A reviewed operation that moves configured assignments and selected relationships from an older Intune app to a replacement. |
| ESP | Enrollment Status Page: Intune configuration that can wait for selected blocking applications. |
| Scope tag / category | Intune administrator visibility metadata / Company Portal application classification. Both use customer-directory resources. |
| Readiness / evidence | Structural package status / recorded scenarios tied to exact package, script, source, runtime and configuration identity. |
| Frozen health population | The supported device membership recorded for a staged gate. Offline or unknown devices remain in the denominator. |
| Desired configuration / drift | Reviewed intent and field ownership / the observed difference between that intent and current Intune configuration. |
| Update resilience | Package outcome markers and post-install detection verification; a failed marker can retain update applicability. |
| Update health | Reported failure classification, issues, scoped fixes and optional health-script settings. |
| Same-version fix | Guarded replacement of an existing Intune app's content after changed packaging inputs and fresh failures. |
| Content refresh | Operator-reviewed same-version content replacement while retaining the Intune app ID and targeting. |
| Remediations | The Intune script feature used by the optional FLYTIMP update health package; consent and licensing are required. |
| Cleanup history | Customer-scoped retained deletion, skip and uncertain-outcome records, with selecting rules and known bytes. |
| Retention | A reviewed policy for removing eligible old local artifacts or Intune apps while preserving protected references and evidence. |
| Recovery snapshot | Saved configuration and assignment evidence used for a guarded restoration. It does not promise recovery of deleted content or an endpoint downgrade. |
| Campaign | A reviewed application-set operation with independent customer/application targets and durable progress. |
| Portable profile | A versioned configuration document with logical names and explicit bindings. It excludes secrets, private upload IDs and customer artwork. |
| Reconciliation | Verification of remote state after drift, partial work or a lost response. For an uncertain upload, FLYTIMP checks the publication marker automatically and keeps unresolved cases visible for review. |
| Observation age | Time since FLYTIMP first observed a release or outcome. It does not establish vendor release date or vulnerability age. |
