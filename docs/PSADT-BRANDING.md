# FLYTIMP · Customer PSADT branding and application modes

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Select the customer, then open **Settings → Package defaults → PSADT appearance**. Upload a light logo, optional dark logo and optional Classic banner. Choose Fluent or Classic dialog style and an optional six-digit accent color. Save the customer settings.

From 0.32.0, [operational emails](NOTIFICATIONS.md) also use the saved company name, light logo and accent color. Open **Automation → Notifications → Preview email** to inspect the result without sending a message. Email uses a light background and an inline PNG; the dark logo and Classic banner remain package-specific.

Artwork must be PNG, at most 256 KiB per image and 2048 × 2048 pixels. The form previews uploads and lets you remove each image. Without a customer light logo, PSADT uses the application icon; without a dark logo, it uses the light logo. Without a banner, the toolkit default remains. The banner affects Classic dialogs; the accent color affects Fluent dialogs. The Intune application icon remains the application's own icon.

Under **Applications → Edit → Customization → PSADT deployment experience**, select install and uninstall UI modes independently. **Inherit customer** removes that individual override. These controls work without enabling the advanced profile package settings.

- **Silent** hides dialogs.
- **Interactive** requests dialogs when a user session is available.
- **Auto** lets PSADT choose the mode for the execution context.
- **NonInteractive** suppresses user interaction.

The customer can set separate install and uninstall defaults. Leaving the customer uninstall mode unset preserves the existing behavior: Auto for an enabled running-application uninstall prompt, otherwise Silent. An explicit customer or application uninstall mode takes precedence over that fallback. Intune execution context and session availability still determine whether a user can see a dialog. The explicit running-app prompt-and-retry preset selects Auto install mode; it does not change the customer default. Silent never prompts.

Rebuild packages after changing branding or modes. Existing packages capture their original settings. Branding changes invalidate build reuse. Customer artwork stays with its customer and is excluded from portable profile exports and application overrides; cloned profiles retain their mode overrides.

The settings API accepts optional `psadtBranding` and `uninstallDeployMode`. Omitting either preserves existing values for older clients. Sending `psadtBranding: {}` clears the branding; sending `uninstallDeployMode: null` restores the legacy fallback. Uploaded images are validated on the server and represented by hashes in audit events.

The implementation targets the bundled PSADT 4.1.8 configuration: [configuration settings](https://psappdeploytoolkit.com/docs/4.1.x/reference/config-settings) and [UI elements](https://psappdeploytoolkit.com/docs/4.1.x/usage/adding-ui-elements).
