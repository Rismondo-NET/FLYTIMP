# FLYTIMP setup and tenant onboarding

[Documentation home](README.md) · [Windows installer](WINDOWS-INSTALLER.md) · [First application](QUICKSTART.md)

Use this guide to prepare a new installation and connect customer workspaces. Existing servers use [Platform updates](PLATFORM-UPDATES.md); keep their installation directory and data. FLYTIMP can build in **Local packaging** before any tenant connection exists.

## Host requirements

Use an x64 Windows Server 2022 or 2025 host. Desktop Experience supports the native wizard; Server Core uses unattended installation. You need local administrator access, at least 10 GiB free on the installation drive, outbound HTTPS, a console DNS name and management-network access for operators. Builds also enforce a free-space minimum, so plan capacity for source media, packages, private uploads and backups.

Run one console/scheduler instance. The installed startup task runs as SYSTEM, and packaging uses Windows PowerShell 5.1. Size CPU, memory and storage for your workload; the repository does not establish a universal throughput or capacity guarantee. [Operations](OPERATIONS.md) explains storage, monitoring and restoration.

Fresh installations default to `C:\FLYTIMP`. Existing installations can retain legacy directories and task names. Absolute artifact paths make an unplanned directory rename unsafe; see [upgrade compatibility](BRAND-COMPATIBILITY.md).

## 1. Install the application

Download **FLYTIMP-X.Y.Z.zip** from the project's releases, extract it and open **powershell\Setup.cmd** as a local administrator. The full asset includes verified application dependencies and a manifest. GitHub's automatic source ZIP is not the installable release asset.

Review the destination, DNS hostname, HTTPS port, allowed management networks and certificate. Setup downloads the isolated Node and packaging runtimes, verifies release/dependency hashes, scopes the firewall rule, registers the startup task and checks live HTTPS health. [Windows installation](WINDOWS-INSTALLER.md) documents exact bundled versions, dependency access, unattended commands and interrupted fresh-install recovery.

## 2. Establish HTTPS trust and sign in

Choose a CA-issued PFX, a supported exportable Windows certificate or an explicit lab certificate during installation. Staff devices need trust for the issuing CA and network/DNS access to the chosen origin. A successful local installer health check does not distribute that trust.

Read the initial credential from the protected file shown by setup, normally `C:\FLYTIMP\data\private\first-login.txt`. Sign in as `admin`, replace the temporary password and follow **Settings → Setup guide**. In the Workspace step, select and test the customer you want to deploy to, or choose **Use local packaging** to build packages without connecting a customer. The branding step applies to the selected workspace. Sign-in provider and login policy settings apply to the whole console. Replacing the password clears the initial credential file; if the file cannot be written at that moment, FLYTIMP clears it at its next start. Use named scoped accounts after onboarding; see [Authentication](AUTHENTICATION.md).

Renew an existing console certificate under **Settings → HTTPS → Renew certificate**. Upload a PFX/P12 with the private key and the issuing certificates. FLYTIMP uses it without a restart and keeps the previous certificate if the check fails. A certificate manager can replace it through the [automation API](AUTOMATION-API.md#console-certificate). If the console does not start, use **powershell\Manage-HTTPS.cmd** on the server. See [Windows certificate trust](WINDOWS-INSTALLER.md#certificates-and-trust) and [operations](OPERATIONS.md#https-and-customer-certificate-maintenance).

## 3. Connect each customer tenant

Repeat this process for each customer's Microsoft global-cloud tenant. A separate single-tenant registration keeps consent, credential rotation and revocation independent. Console SSO and the Intune publishing connection have separate registrations and purposes.

1. In that customer's Entra admin center, create an **App registration** for accounts in this organizational directory only, for example `FLYTIMP Publisher`. Client-credential publishing needs no redirect URI.
2. Add Microsoft Graph **Application permissions** from the [complete permission checklist](APP-REGISTRATION.md). Choose the features you intend to support and have an authorized customer administrator grant consent.
3. Configure a certificate, or create a client secret and retain its **value** for entry.
4. Open the customer picker in the top bar, choose **Connect customer** and enter the name, directory ID, client ID and authentication details.
5. **Test connection**, review the reported feature grants and resolve missing permissions. A basic connection result does not establish every feature's access.
6. **Sync groups**, then verify the correct directory before setting any targets.

| Graph application permission | Purpose |
| --- | --- |
| `DeviceManagementApps.ReadWrite.All` | Apps, content, assignments, relationships and installation reports |
| `Group.Read.All` | Group lookup, validation and supported health-gate membership |
| `DeviceManagementManagedDevices.Read.All` | Installed software, managed-device reporting/investigation, the check between update stages and health gates |
| `DeviceManagementServiceConfig.ReadWrite.All` | ESP lookup/update and reference checks before cleanup; covers the read-only grant |
| `DeviceManagementRBAC.Read.All` | Scope-tag lookup |
| `DeviceManagementConfiguration.Read.All` | Assignment-filter lookup |
| `Device.Read.All` | Target device identities for the check between update stages and health gates |
| `Mail.Send`, optional | Operational email and emailed customer reports through Microsoft 365. Not needed with your own [mail server](NOTIFICATIONS.md#your-own-mail-server) |

The customer needs Intune licensing and usable tenant resources. Consent is an administrator action in Entra; setup does not grant it. You can use fewer grants if the corresponding features remain excluded. In particular, reference-reading access remains necessary for safe deletion even when you do not update ESP profiles. The [registration guide](APP-REGISTRATION.md) describes permission overlap and feature checks.

### Certificate authentication

Upload the certificate's public CER to the customer's app registration. Keep its private key on the packaging host in `LocalMachine\My`, accessible to SYSTEM. An administrator can use **Customers → Edit connection → Import a customer certificate** to import a PFX/P12 and fill the thumbprint. Save and test the connection afterward. FLYTIMP records the certificate's expiry when the Windows certificate store reports it. If that lookup fails during import, the scheduled check retries after you save the connection. To monitor a client secret, send an ISO 8601 timestamp with an offset in the optional `clientSecretExpiresAt` field of the customer connection API. Send `null` to clear it. Retain the original PFX and its password through your organization's certificate process; console-imported keys are non-exportable.

To create a customer authentication certificate yourself, run elevated Windows PowerShell with a unique customer label and an existing output directory:

```powershell
$tenantCert = New-SelfSignedCertificate `
    -Subject 'CN=FLYTIMP-CustomerA' `
    -CertStoreLocation 'Cert:\LocalMachine\My' `
    -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 `
    -KeyExportPolicy Exportable -NotAfter (Get-Date).AddYears(1)
Export-Certificate -Cert $tenantCert -FilePath C:\Temp\FLYTIMP-CustomerA.cer
$tenantCert.Thumbprint
```

This certificate has a separate role from HTTPS and package code signing. [Signing](SIGNING-AND-UPDATES.md) explains endpoint publisher trust.

### Client-secret authentication

Enter the secret value, rather than its Entra secret ID. FLYTIMP encrypts it in SQLite using AES-256-GCM. Back up `data/private/master.key` with the database: losing the key requires replacing and re-entering encrypted credentials. The API does not return the saved secret. To replace a secret, choose **Customers → Enter new secret**: FLYTIMP signs in with the new secret first, saves it only if Microsoft accepts it, and then tests the connection.

## 4. Configure package defaults and profiles

Select the customer, then review **Settings**: company name, PSADT/MSI log and cache paths, interaction modes, minimum Windows version, discovery interval, optional signing and [PSADT appearance](PSADT-BRANDING.md). These settings affect future builds. Endpoint policy and execution context can affect their behavior.

Open **Catalogue**, inspect a source variant and add the application to the customer or shared library. Review the generated recipe: source selection, approved hosts, exact publisher identity, checksum, arguments, detection, requirements and icon. Supported PSPackageFactory imports bring metadata into the editor; arbitrary upstream scripts, filters and assignments are not executed/imported as deployment authority.

MSI metadata can supply commands and upgrade-family detection. EXE profiles need usable quiet installation/removal and version detection. ZIPs need a known inner MSI/EXE path. MSIX/APPX packages and bundles, MSP patches and uploaded/script content have their own checks. [Sources](APPLICATION-SOURCES.md), [preflight](RECIPE-PREFLIGHT.md) and [custom sources](CUSTOM-SOURCES.md) explain these choices.

All users (SYSTEM) is the default. An administrator can enable Current user for a reviewed destination through **Settings → Installation context**. Choose matching media and validate a standard-user lifecycle; see [Installation context](INSTALLATION-CONTEXT.md). Configure [profile dependencies](APPLICATION-DEPENDENCIES.md) if new publications should receive saved prerequisites.

## 5. Run a tenant pilot

Follow the [first application walkthrough](QUICKSTART.md). Build with the customer's effective settings, review exact-build evidence, publish the intended Install/Update-only purpose and verify app metadata, content, commands, detection, requirements and prerequisites in Intune.

Assign a designated pilot group directly or configure staged rings. Test installation, update applicability, uninstall, running-app behavior, restarts and log locations before wider delivery. Health gates need supported static device membership and fresh exact-version device evidence. A build or accepted assignment does not establish endpoint success.

Then open **Applications → application → Overview → Change policy**. Choose source checks, automatic builds, upload-only, Keep up to date or rings as appropriate. Review each purpose's coverage; one reviewed assignment source can leave the other purpose unchanged. Choose **Update all existing Install and Update deployments** when both should advance. Review assignment retirement, supersedence and timing before saving. [Updates and management](MANAGEMENT-AND-UPDATES.md) explains these controls.

## Optional features and their prerequisites

| Feature | Configure after the pilot |
| --- | --- |
| Shared app sets and campaigns | Immutable shared revisions, customer resource/content mappings and a reviewed delivery preview; [MSP workflow](MSP.md) |
| Readiness policy | Required exact-build scenarios and endpoint evidence; [Readiness](READINESS.md) |
| Disposable VM tests | A designated unjoined Proxmox Windows template, token privileges and isolation; [VM validation](VM-VALIDATION.md) |
| Installed software and device reporting | Feature grants, explicit collection and optional schedules; [inventory](SOFTWARE-DISCOVERY.md) and [reporting](DEVICE-REPORTING.md) |
| Retention | Local/server and customer/app Intune rules, protections, reviewed previews and separate automatic authorization; [Storage and retention](STORAGE-RETENTION.md) |
| Notifications and customer reports | Destinations, explicit tests, sender/mailbox access for email and opt-in schedules; [Notifications](NOTIFICATIONS.md) and [Customer reports](CUSTOMER-REPORTS.md) |
| Automation API | Expiring customer/action scopes, CI secret storage, HTTPS trust and reviewed import plans; [Automation API](AUTOMATION-API.md) |
| Desired configuration | Read-only drift inspection, ownership choices and a reviewed reconciliation plan; [Desired configuration](DESIRED-CONFIGURATION.md) |

Feature schedules and publication/write policies need their own saved configuration and review. An upgrade does not supply tenant consent, a test lab or endpoint evidence. Check [capability status](PARITY-STATUS.md) for implementation and validation limits.

## Finish operational setup

Record the console origin, installed version, task identity, backup process and certificate renewal owners. Protect the database, master key, private content, artifacts, runtime and original certificate material. Keep operator access scoped and verify restoration before relying on a backup. Use [Operations](OPERATIONS.md) for the ongoing routine and [Platform updates](PLATFORM-UPDATES.md) for future FLYTIMP releases.
