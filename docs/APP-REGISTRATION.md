# FLYTIMP · Intune publishing app registration

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Start with the [Update self-repair operator guide](UPDATE-SELF-REPAIR.md) for settings, rollout and security review.

Prepare this registration before connecting a customer, so enabling a feature later does not require another consent request. Create a single-tenant app in the customer's Microsoft Entra directory. Under **API permissions → Add a permission → Microsoft Graph → Application permissions**, add the following eight permissions for all application-delivery features currently supported by FLYTIMP.

| Application permission | What needs it |
| --- | --- |
| `DeviceManagementApps.ReadWrite.All` | Upload, update, assign and delete Win32 apps, manage app metadata and collect installation reports. |
| `Group.Read.All` | Find and validate assignment groups and read group membership for health gates. |
| `DeviceManagementManagedDevices.Read.All` | Installed software, device troubleshooting, the check between update stages and rollout health gates. |
| `DeviceManagementServiceConfig.ReadWrite.All` | Look up and update Enrollment Status Page profiles, carry references forward to new app versions and check references before deleting apps. |
| `DeviceManagementRBAC.Read.All` | Look up Intune scope tags and retain them on each new app version. |
| `DeviceManagementConfiguration.Read.All` | Look up assignment filters. |
| `DeviceManagementScripts.ReadWrite.All` | Publish the update-health script package and read its run results. |
| `Device.Read.All` | Read device identities in target groups for the check between update stages and rollout health gates. |

`DeviceManagementServiceConfig.ReadWrite.All` also satisfies the separate `DeviceManagementServiceConfig.Read.All` cleanup requirement. Adding both is unnecessary. If ESP updates are deliberately excluded, the read-only permission supports reference checking, but it does not enable ESP updates.

Administrators can generate a copyable single-tenant registration script with the [Entra application registration endpoint](MSP-SERVER-API.md#entra-application-registration-script).

## Email, if planned

Add **`Mail.Send` (Application)** now if you intend to send notifications or scheduled reports by email through Microsoft 365. Email through your own [mail server](NOTIFICATIONS.md#your-own-mail-server) needs no permission. Configure a sender mailbox under Notifications and restrict the application's mailbox access in Exchange as appropriate. Webhook notifications do not need this permission. The platform sends through the customer registration; it does not need `User.Read.All` to look up the sender.

## Consent and credentials

In **Customers → Edit connection**, enter the optional client secret expiry as an ISO date and time with a UTC offset. Clear the field to remove the saved expiry. Certificate import displays the valid-until date when available. **Overview** shows renewal reminders for credentials with a known approaching expiry.

Have an authorized customer tenant administrator grant admin consent for the selected application permissions. Confirm consent is granted in Entra, configure a certificate or client secret, and enter the directory ID, client ID and credential in FLYTIMP. The customer needs an active Intune license and a qualifying Remediations licence to run update-health scripts. No health-script package or assignment is changed in the tenant until its token carries the consented `DeviceManagementScripts.ReadWrite.All` permission. An upgrade does not grant permission. See [Remediations](REMEDIATIONS.md) and [Update health](UPDATE-HEALTH.md). See [installation and certificate setup](SETUP.md#3-connect-each-customer-tenant).

The publishing connection uses client credentials, so it needs application permissions and no redirect URI. Console SSO uses a separate provider registration; see [authentication](AUTHENTICATION.md).

The workspace step and customer connection form display this full checklist. After **Test connection**, the platform checks app/group access and reads a fresh access token to report grants for every supported feature, including features not yet configured. Missing email permission is reported separately. A failed permission check is shown as unverified, even if an earlier successful result exists.

Administrators can choose a smaller permission set when excluding the corresponding features. A successful basic connection alone does not establish full feature coverage. Token roles establish permission coverage; licensing, supported group types, mailbox restrictions and tenant configuration can still affect individual operations. Setup does not grant permissions automatically.

**Update health → Settings** shows the verified script permission, the customer's admin-consent link and package status. Operators and administrators can inspect the exact release-pinned scripts and SHA-256 read-only. After disabling the feature, an administrator can explicitly remove only the platform-created package with a repeated-name confirmation. See [Remediations](REMEDIATIONS.md) for the Graph objects, targeting, bounded device action, evidence and removal controls, and [Update health](UPDATE-HEALTH.md) for classified evidence.

## Microsoft references

- [Win32 app creation](https://learn.microsoft.com/en-us/graph/api/intune-apps-win32lobapp-create?view=graph-rest-1.0) and [managed devices](https://learn.microsoft.com/en-us/graph/api/intune-devices-manageddevice-list?view=graph-rest-1.0).
- [Group membership and device properties](https://learn.microsoft.com/en-us/graph/api/group-list-members?view=graph-rest-1.0).
- [Enrollment Status Page updates](https://learn.microsoft.com/en-us/graph/api/intune-onboarding-windows10enrollmentcompletionpageconfiguration-update?view=graph-rest-beta).
- [Scope tags](https://learn.microsoft.com/en-us/graph/api/intune-rbac-rolescopetag-list?view=graph-rest-beta) and [assignment filters](https://learn.microsoft.com/en-us/graph/api/intune-policyset-deviceandappmanagementassignmentfilter-list?view=graph-rest-beta).
- [Sending email](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0).
