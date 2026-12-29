# Download and verify FLYTIMP

[Documentation home](README.md) · [Windows installation and unattended setup](WINDOWS-INSTALLER.md)

For a fresh server, open [GitHub Releases](https://github.com/Rismondo-NET/FLYTIMP/releases)
and choose a stable release. Under **Assets**, save **Get-FLYTIMP.ps1** and
**Get-FLYTIMP.ps1.sha256** together in a local folder only administrators can
modify. For older releases without the script, use the manual ZIP route below.
Skip **Source code** archives. They lack the packaged dependencies and release manifest.
For an installed server, use **Settings → Platform updates** in the console.

## Before you start

- Use an administrator account on x64 Windows Server 2022 or 2025. Desktop
  Experience opens the wizard. Server Core uses unattended setup. On Windows 11
  use the [manual ZIP](#offline-or-manual-zip).
- Allow at least 10 GiB free on the local NTFS work drive and keep 10 GiB free
  for installation after extraction. The script creates a protected folder
  named `C:\FLYTIMP-Setup-X.Y.Z`. Use `-WorkFolder D:\FLYTIMP-Setup` to change
  the prefix. Choose a simple name directly under a fixed drive root.
- Online retrieval needs outbound HTTPS to api.github.com,
  release-assets.githubusercontent.com and objects.githubusercontent.com.
  While the repository is private, sign in to GitHub to obtain the script.
  Ask the repository owner for access and [create a fine-grained token](https://github.com/settings/personal-access-tokens/new)
  for Rismondo-NET/FLYTIMP with **Contents** read access. Obtain organization
  approval if required. The script tries anonymous access first.
- Prepare the console DNS name, HTTPS port (default 8443), allowed management
  networks and certificate. Review [Windows installer prerequisites and downloads](WINDOWS-INSTALLER.md)
  before proceeding. Offline ZIP retrieval still leaves setup dependencies to download.

## Verify and start

Open **64-bit Windows PowerShell 5.1** with **Run as administrator** in the
download folder. Compare with a checksum from a trusted release. SHA-256 confirms
the file is complete and matches the described bytes. It is not a signature.
If someone replaced both files, this check would not establish their origin.

```powershell
$expected = (Get-Content -LiteralPath .\Get-FLYTIMP.ps1.sha256 -Raw).Trim()
if ($expected -notmatch '^([a-f0-9]{64})  Get-FLYTIMP\.ps1$' -or
    (Get-FileHash .\Get-FLYTIMP.ps1 -Algorithm SHA256).Hash -ne $Matches[1]) {
    Write-Warning 'Script checksum mismatch. Download both files again.'
} else {
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Get-FLYTIMP.ps1
}
```

This applies only to the new process. Group Policy still applies. By default
the script asks GitHub for its latest stable release. Append `-Version X.Y.Z`
with the actual version to select a tag. Enter the token at the masked prompt.
For automation, invoke the verified script in a Windows PowerShell process with
`-Token $secureToken` using a SecureString from your credential provider. The
script disposes of it. Never paste a token into a command or environment variable.

The script verifies the ZIP before extraction and checks the manifest version.
Continue in the [Windows wizard](WINDOWS-INSTALLER.md). On Server Core or with
`-NoLaunch`, set the printed variables for your DNS name, allowed networks and
installed certificate, then run the printed command in elevated Windows PowerShell
with a process policy that permits the verified scripts. See [unattended setup](WINDOWS-INSTALLER.md#unattended-entry-point)
for PFX and lab options. Success means the release was prepared, not that setup finished.

## Offline or manual ZIP

Transfer **FLYTIMP-X.Y.Z.zip** and **FLYTIMP-X.Y.Z.zip.sha256** from the same
release. Keep the original names together outside the work folder. Replace
X.Y.Z in these examples. With the verified script, run the following command.
Supply `-Sha256` with the trusted 64-digit hash if the sidecar is unavailable.

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Get-FLYTIMP.ps1 -Archive .\FLYTIMP-X.Y.Z.zip
```

For manual installation, run `Get-FileHash .\FLYTIMP-X.Y.Z.zip -Algorithm SHA256`.
Compare all 64 digits with the release checksum. Only if they match, extract to
a new administrator-controlled folder and open `powershell\Setup.cmd` or follow
the [Server Core instructions](WINDOWS-INSTALLER.md#unattended-entry-point).

## Recovery

Exit code 0 means the wizard was started or the command printed. Code 1 means
preparation failed. Check the message in the elevated window. For 401, 403 or
404, check the tag, repository access and token approval. For a rate limit, wait
for GitHub to reset it. For a timeout, check outbound HTTPS. For a mismatch,
obtain a fresh ZIP and trusted checksum. Retry the same command after correction.
Do not run the script again while the setup window is open.
A retry checks the cached ZIP again, discards partial copies and repeats extraction.
For links, unexpected files or unsafe permissions, leave the folder alone and choose
a fresh work prefix. If setup already started and stopped, run the script again with
`-Version` and the version it names, choose the same folder, or follow [installation recovery](WINDOWS-INSTALLER.md#recovery-and-upgrades).
