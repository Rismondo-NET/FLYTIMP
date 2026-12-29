# FLYTIMP · Guided first-run setup

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

The setup guide opens after the first administrator login on a fresh installation. Existing installations can open **Settings → Setup guide**. Only platform administrators can run it. Progress is saved for the installation, with conflict detection when two administrators edit it together. Version 0.32.0 adds a responsive progress rail with saved/deferred states and clearer step descriptions; the same save and validation rules apply.

| Step | Action |
| --- | --- |
| Welcome | Review the path and choose when to begin. |
| Administrator | Replace the temporary password on a fresh installation. For 15 minutes after signing in with it, it is not asked for again, unless an earlier release issued it. Only `admin` can replace it here; another administrator sees who has to sign in, or resets that password directly while local sign-in is off, and can go on, but setup finishes only after the password is replaced. Existing credentials are retained on upgrades. |
| Platform | Check local packaging tools, runtime lock, data access and 10 GiB of free space. Review HTTPS configuration and certificate trust. |
| Workspace | Use Local packaging, or prepare the complete app registration, connect a customer and review permission coverage for all features. |
| Branding | Set the workspace company name, light/dark PNG logos, Classic banner, dialog style and accent color. |
| Sign-in | Confirm and save the console HTTPS address, then optionally configure and test OIDC or SAML SSO, or LDAPS directory login. |
| Login policy | Keep local access, combine it with providers, or require a tested provider. Review host recovery before disabling local login. |
| Review | Review the saved configuration and deferred steps, then open Catalogue. |

**Finish later** pauses the guide. Resume it from Settings. Optional steps can be deferred without resetting their existing settings. Selecting **Use local packaging** on the workspace step explicitly selects the local workspace. Completing setup does not build, publish or assign an application.

On Branding and Login policy, **Save & continue** validates and saves the form before advancing. The separate Save button saves without advancing. Errors keep the form open; pending image validation must finish before branding can be saved. Back, Set up later and Finish later do not apply unsaved form edits. If a login-policy save disables the current login method, sign in with an allowed provider to resume the step, acknowledge recovery and continue.

Branding affects future packages and operational emails for the selected workspace. Emails use its company name, light PNG logo and accent color; preview them under Notifications. It does not white-label the console or rewrite existing packages. SSO configuration uses the existing provider editor and verified-administrator activation requirements; its app registration is separate from the Intune publishing connection. MFA remains an identity-provider setting.

The sign-in step includes its own **Console HTTPS address** form. If you add a provider before saving the address, the provider form asks for it and saves both together. The address form suggests the current browser origin when using HTTPS, but saves only after administrator confirmation. Use the stable origin, including the port, without a path or query. Saving this address preserves login methods and session limits. If providers are already enabled, the address is read-only; disable them in Authentication settings before changing their callback address. Test sign-in from the saved origin. Provider tests return to **Settings → Access & account** with that provider open. Open **Setup guide** again to choose the login policy in the following step.

On a fresh host installed with the 0.32.0 [Windows wizard](WINDOWS-INSTALLER.md), the reviewed hostname and port seed the initial console address. This happens only when the recovery administrator and login policy do not yet exist. An upgrade or restart never replaces a saved login policy with installation defaults.

Administrators see the **Set up when you need it** list on **Overview**. It links to notifications, work-account sign-in, backup and company artwork, and shows only what this server does not use yet. A row disappears when its feature is set up for any customer, or for all administrators when one of them dismisses it. Backup stays until it is dismissed.

Under **Settings → Storage & maintenance → Server maintenance**, **Backup and recovery** shows which paths to protect and the last recorded database snapshot and verified platform backup. Do not copy the live database while FLYTIMP is running. See [backup and restoration](OPERATIONS.md#restore-steps). Use [Platform updates](PLATFORM-UPDATES.md) to review update recovery.

The [app registration checklist](APP-REGISTRATION.md) explains all seven application-delivery permissions and the separate optional email permission before connecting a customer. It covers administrator consent, the read/write permission overlap, and what will be unavailable if an administrator chooses fewer permissions. Connection results include missing grants for features that have not been enabled yet.

The platform checks inspect local prerequisites. They do not prove external catalogue connectivity or browser certificate trust. The customer connection test checks its configured Graph access. See [installation](SETUP.md), [branding](PSADT-BRANDING.md) and [authentication and recovery](AUTHENTICATION.md) for detailed configuration.
