# FLYTIMP · Guided Windows installation

[FLYTIMP documentation](README.md) · [Platform guide](PLATFORM-GUIDE.md)

Download the versioned **FLYTIMP-X.Y.Z.zip** asset from [GitHub Releases](https://github.com/Rismondo-NET/FLYTIMP/releases). Use this asset, not GitHub's automatically generated source archive: it contains the tested application dependencies and release manifest. Private repository access is required while the project is private.

On Windows Server, the [start script](INSTALL-DOWNLOAD.md) downloads this asset, verifies it and opens the wizard for you.

## Before you start

| Requirement | What to prepare |
| --- | --- |
| Supported Windows | x64 Windows Server 2022 or 2025, or Windows 11. Use Desktop Experience for the wizard. Server Core uses the unattended command below. |
| Recommended | Prefer Windows Server for a shared console. |
| Tested configurations | Not recorded here. |
| CPU and RAM | x64 CPU. Minimum core count and RAM are not recorded. Allow extra capacity for concurrent package builds. |
| Disk | At least 10 GiB free on the chosen local drive. Allow additional storage for installers, packages and backups. |
| Ports and scope | Choose an unused inbound TCP port (default 8443). Ask the network administrator for the management addresses or CIDR networks that need access. Setup limits the Windows firewall rule to those sources. |
| DNS | Arrange a console name that resolves to this server from staff devices. Include it in the HTTPS certificate. |
| Outbound HTTPS | Allow TCP 443 to `nodejs.org`, `www.powershellgallery.com`, `cdn.powershellgallery.com`, `go.microsoft.com`, `cdn.oneget.org`, `github.com`, `api.github.com`, `raw.githubusercontent.com` and their download redirects. `go.microsoft.com` and `cdn.oneget.org` are needed when Windows has no NuGet provider yet. Source installs also need the configured npm registry. |
| Privileges | Local administrator and 64-bit Windows PowerShell 5.1. Setup registers a SYSTEM startup task and changes folder permissions and Windows firewall scope. |
| Backup | Keep a protected backup of existing data and credentials before updates. Check that you can restore it. See [Operations](OPERATIONS.md). |

Extract the archive to a temporary local folder and open **powershell\Setup.cmd**. Accept Windows administrator elevation. The launcher uses a process-only execution policy. Enforced Group Policy still takes precedence. If the wizard cannot start, read the launcher message and use the [unattended entry point](#unattended-entry-point) on Server Core.

## What setup asks for

1. **Welcome** lists prerequisites and downloads.
2. **Server & access** asks for the installation folder (default `C:\FLYTIMP`), DNS name, HTTPS port, management scope and optional certificate IP address.
3. **Check this server** shows passed, warning and blocked results. DNS warnings can wait until sign-in. Resolve every blocker and select **Check again** to keep your answers. Use **Back** to change a setting. HTTPS checks test reachability, not the integrity of a future download.
4. **HTTPS certificate** accepts a PFX and masked password, a certificate from `LocalMachine\My` with an exportable private key, or a self-signed lab certificate.
5. **Review** shows the version, address, data location, access scope and certificate mode. Choose **Back** to correct them, **Close** to cancel or **Install FLYTIMP** to apply the changes.
6. **Installation** shows the current operation through HTTPS verification.
7. **Ready** lets you copy the console URL and the path to the first-login file. For a lab certificate, compare every digit of the browser certificate's SHA-256 fingerprint with the wizard before signing in. Stop if they differ. Sign in as `admin`, replace the temporary password and complete browser setup. Choose **Local packaging** and [build a test package](QUICKSTART.md) without Intune. Publishing requires a separate verified Intune connection.

## Dependencies and verification

Setup verifies manifest file hashes before copying the release into an empty destination. It downloads isolated Node.js 24.14.0 against the reviewed SHA-256 runtime pin, then verifies the bundled application dependencies against the lockfile. Versioned releases do **not** run `npm ci`. A source checkout installed in place still uses npm and requires registry connectivity.

The existing runtime initializer downloads Evergreen 2608.2847.0, IntuneWin32App 1.5.0, PSADT 4.1.8, current Evergreen definitions, and Microsoft's Intune content tool. PSADT's pinned hash and the content tool's Microsoft signature are checked. Modules and runtime files remain under the installation's `runtime` directory. If Windows PowerShell lacks the NuGet package provider, setup bootstraps it for the installing user so Gallery downloads do not stop at an invisible prompt.

The installer restricts the destination to administrators and SYSTEM, registers the SYSTEM startup task, and scopes its HTTPS firewall rule to the networks you supplied. It reports completion only after checking the live HTTPS certificate and expected application version. The trusted server certificate is pinned for this local check; setup does not add a CA to workstation trust stores.

## Certificates and trust

PFX validation checks the password, private key, validity, Server Authentication usage, DNS SANs (including supported wildcard names) and available certificate chain. Root trust on staff devices is separate. Chain validation permits an unknown root so an internal CA can be distributed normally; incomplete or otherwise invalid chains are rejected. Online revocation checks are not performed by this installer.

Lab certificates include DNS SANs and a proper IPAddress SAN when an IP is supplied. Distribute `data/private/https-public.cer` through your approved trust process, or replace it with a CA-issued certificate. PFX material and the listener password stay in the protected `data/private` directory; passwords are not placed in command arguments or installation logs.

For later replacement, open **Settings → HTTPS → Renew certificate**, upload a PFX/P12 and review the console hostname. FLYTIMP checks the replacement, uses it without a restart and keeps the previous certificate if the check fails. If the console does not start, use **powershell\Manage-HTTPS.cmd** on the server. It restarts HTTPS. Renewal retains hostname, port, firewall and login policy; address changes require separate review because SSO callbacks depend on the canonical origin. Keep protected renewal evidence and backup material. See [Operations](OPERATIONS.md#https-and-customer-certificate-maintenance).

## Unattended entry point

Run in elevated Windows PowerShell after extracting the versioned asset. Replace example paths, names and networks. First run the same server checks without making changes. The command prints text, returns check objects and sets `$LASTEXITCODE` to 1 for blockers or 0 otherwise. Certificate validation follows during installation.

```powershell
$settings = @{
    Source = 'C:\Temp\FLYTIMP'
    Root = 'C:\FLYTIMP'
    DnsName = 'packages.example.com'
    Port = 8443
    AllowedNetworks = @('192.0.2.0/24')
    CertificateMode = 'Pfx'
}
$checks = & C:\Temp\FLYTIMP\powershell\Install-Platform.ps1 @settings -CheckOnly
if ($LASTEXITCODE -ne 0) { throw 'Resolve the blocked checks before installing.' }
```

For unattended installation supply a SecureString from your credential store. The following interactive example collects it before invoking the engine.

```powershell
$pfxPassword = Read-Host 'PFX password' -AsSecureString
try {
    & C:\Temp\FLYTIMP\powershell\Install-Platform.ps1 @settings `
        -PfxPath C:\Temp\console.pfx -PfxPassword $pfxPassword
} finally {
    $pfxPassword.Dispose()
}
```

Use `-CertificateMode Store -CertificateThumbprint <thumbprint>` for an installed exportable certificate, or explicitly use `-CertificateMode Lab` for a lab. Replace all example addresses and paths with your values. If necessary, launch the elevated Windows PowerShell process with `-ExecutionPolicy Bypass`; do not weaken persistent policy to run setup.

## Recovery and upgrades

The stage log is `data/private/installation.log`; the non-secret receipt is `data/private/install-state.json`. An interrupted fresh setup can be retried in the same directory. Once HTTPS is configured, keep the release, hostname, port and certificate mode; before that you can change them or use a newer release. Correct a rejected PFX and retry from the certificate step. Select the same folder to restore the recorded choices. You can correct the management networks before you retry; setup writes the firewall rule again. Older receipts omit the networks and the optional IP address, so enter them again. Supply the PFX again if needed. The receipt contains neither its path nor its password.

Setup rechecks the server before making changes. It stops only the matching startup task for an interrupted installation when its own Node executable is listening and the platform reports no active work. A busy, unknown or unrelated listener is left alone. Wait for work to finish or choose a free port for a new installation. After failure, review the reported stage and log. **Try again** repeats the checks and installation. **Back** lets you correct settings. Nothing retries automatically.

Existing installations are not overwritten. Use **Settings → Platform updates** for releases, retaining the installation directory and customer data. A normal release includes this installer for fresh hosts and the certificate-management tools for existing hosts. Operators perform their own updates; publishing a release does not deploy it to a server.

## Remove FLYTIMP

Use an elevated 64-bit Windows PowerShell 5.1 window outside the installation directory. Start with a protected backup and a verified restore plan. Let work finish and prevent new work during removal. Run the installed launcher from the protected release installation. Replace the example path with your installation folder.

```powershell
& 'C:\FLYTIMP\powershell\Remove.cmd' -WhatIf
& 'C:\FLYTIMP\powershell\Remove.cmd'
```

The first command previews the changes. Review the paths, tasks, firewall rule and certificate before running the second command. Wait for updates and recovery to finish. Pause or finish active rollouts. A conflicting startup task or firewall rule, an unsafe link or an unsuccessful work check blocks removal.

Removal stops and unregisters matching startup and maintenance tasks, removes the matching firewall rule and deletes unchanged release files and the entire local `runtime` and `node_modules` directories. It lists other files and leaves them in place. Setup's lab certificate and private key are removed only when the setup receipt, `data/private/https-public.cer` and friendly name `FLYTIMP lab HTTPS` agree. Administrator-selected certificates stay in the Windows store.

**By default the entire data folder stays at `C:\FLYTIMP\data`**, including customer connections, the master key and packages. Keep it protected. Fresh setup requires an empty destination and cannot adopt retained data. If you want to keep using this installation, use Platform updates instead. Neither removal mode changes Intune apps, assignments or devices.

To permanently delete data as well, add `-RemoveData` and type the exact installation folder shown, including capitalization, when prompted. If the folder holds no files of your own, it is deleted too. For unattended deletion, supply the same exact path with `-ConfirmRoot` after reviewing the preview.

```powershell
& 'C:\FLYTIMP\powershell\Remove.cmd' -RemoveData -WhatIf
& 'C:\FLYTIMP\powershell\Remove.cmd' -RemoveData -ConfirmRoot 'C:\FLYTIMP'
```

Once the installed launcher is gone, retry from a protected, verified copy of the same release with `Remove.cmd -Root` and your original options. Use this approach for interrupted setup if the manifest is missing. The release version must then match the setup receipt. To delete retained data later, run the following command from the release copy.

```powershell
& 'C:\Temp\FLYTIMP\powershell\Remove.cmd' -Root 'C:\FLYTIMP' -RemoveData -ConfirmRoot 'C:\FLYTIMP'
```

Exit code 0 means success. On code 1, resolve the reported blocker and retry with the same options. Keep the manifest and `.flytimp-removing.json` in place. After interrupted data deletion, assume data is incomplete and confirm `-RemoveData` again. Close open handles to any remaining folders and retry. If only an empty installation folder remains, delete it by hand. If the idle check cannot run, repair or recover first, or stop and remove manually only after a backup.
