# FLYTIMP · Vendor automatic updates

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Many applications update themselves. On managed devices that bypasses ring timing: a pilot ring and a broad ring end up on the same version as soon as the vendor ships one. FLYTIMP can build packages that turn an application's own updater off, so Intune and the rollout rings decide when a device gets a new version.

The setting is part of the package. It is in the application form's **Installation** step, under **Vendor automatic updates**, and the **Review** step shows it. Changing it needs a new package and deployment.

## Maintained policies

Current user profiles cannot apply policies that write machine registry settings. Use only a compatible installer-argument policy or preserve the vendor behavior. SYSTEM packages can use the reviewed machine policies below. See [Installation context](INSTALLATION-CONTEXT.md).

Maintained policies are data in `catalog/updater-policies.json`. Each one uses only the setting its vendor documents and links to that documentation. A profile uses the policy its source identifies:

- its Evergreen application name;
- its WinGet package ID, including locale packages such as `Mozilla.Firefox.de`.

For a manual download, GitHub release or custom source, choose the policy under **Updater policy**.

| Policy | Setting | Scope | Applies to |
| --- | --- | --- | --- |
| Mozilla Firefox | `DisableAppUpdate` machine policy | Every Firefox installation on the device | Firefox and Firefox ESR 60 or newer |
| Mozilla Thunderbird | `DisableAppUpdate` machine policy | Every Thunderbird installation on the device | Thunderbird 68 or newer |
| Google Chrome | Google Update's `Update{8A69D345-D564-463C-AFF1-A69D9E530F96}` override | Chrome | Google applies it only on domain-joined or MDM-managed devices, which includes Intune-enrolled devices |
| Visual Studio Code | `UpdateMode` policy set to `none` | Visual Studio Code | Version 1.69 or newer |
| Adobe Acrobat and Acrobat Reader | `FeatureLockDown\bUpdater` = 0, which disables and locks the updater | Acrobat and Reader DC in both registry views | Installers and patch packages |
| Notepad++ | Installer option `/noUpdater` | Installs without the WinGUP updater | The Notepad++ EXE installer |
| Zoom Workplace | MSI property `zConfig="AU2_EnableAutoUpdate=0"` | Also turns off Zoom's other automatic update settings | The Zoom MSI installer |

Registry settings are machine policies under `HKLM\SOFTWARE\Policies`. The package writes them after installation with PSADT's `Set-ADTRegistryKey`, and changes only the named values. **Enable built-in updates** sets the documented value that allows updates. It is offered only where the vendor documents one; the Notepad++ and Zoom settings can only be given at installation.

Microsoft Edge is not listed. Microsoft documents Edge's update policies for Active Directory domain-joined devices only, so an Intune-only device would ignore them.

## Custom settings

For an application without a maintained policy, choose **Custom settings for this profile** and enter the settings the vendor documents, one per line:

```text
registry | HKLM\SOFTWARE\Policies\Vendor\App | DisableAutoUpdate | DWord | 1
argument | /NOUPDATE | exe
```

- `registry | key | value name | DWord or String | value` sets a machine policy value after installation. The key must be under `HKLM\SOFTWARE\Policies` or `HKLM\SOFTWARE\WOW6432Node\Policies`.
- `argument | installer argument` adds an argument to the installer's own arguments. End the line with `| msi` or `| exe` when only that installer accepts it.

Custom settings take the place of any maintained policy and only turn updates off. A profile uses either a maintained policy or custom settings, not both. Values cannot contain line breaks, `'`, `` ` `` or `$`, and value names cannot contain `\` or quotes.

## What the build checks

The build applies a policy completely or stops with the reason; it never skips a setting:

- the release must be at least the policy's minimum version;
- an installer argument must suit the package's installer. For example, the Notepad++ option cannot be given to an MSI;
- when the profile's own arguments already set the same installer property, the build stops and asks you to combine the values. For example, a profile that already sets `zConfig` must add the Zoom value to it.

The build job reports the setting it applied, for example *Built-in updates disabled with the Google Chrome policy.*

**Preserve current policy** leaves the vendor's behavior and any existing policy values alone. A package does not remove the values an earlier package wrote. To let an application update itself again, deploy a package that enables updates where the vendor documents a value for it, or remove the value with a configuration profile or remediation.

## Adding a maintained policy

A policy entry has:

- an `id` and `name`;
- the Evergreen names, WinGet IDs and WinGet ID prefixes it matches;
- an optional `minimumVersion`;
- a `scope` sentence shown in the form;
- an https `reference` to the vendor's documentation;
- its `disable` and `enable` settings.

Each catalogue ID must correspond to an Evergreen or WinGet entry and match only one policy. Changing the catalogue changes build keys, so existing packages report that the build implementation changed.

## References

Checked September 2026:

- [Firefox DisableAppUpdate](https://firefox-admin-docs.mozilla.org/reference/policies/disableappupdate/)
- [Thunderbird policy templates](https://thunderbird.github.io/policy-templates/templates/central/)
- [Chrome: manage browser updates](https://support.google.com/chrome/a/answer/6350036)
- [Visual Studio Code: updates in the enterprise](https://code.visualstudio.com/docs/enterprise/updates)
- [Adobe Acrobat updater preferences](https://www.adobe.com/devnet-docs/acrobatetk/tools/PrefRef/Windows/Updater-Win.html)
- [Notepad++ command-line options](https://npp-user-manual.org/docs/command-prompt/)
- [Zoom: mass deployment configuration](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0058493)
- [Microsoft Edge update policies](https://learn.microsoft.com/en-us/deployedge/microsoft-edge-update-policies)
