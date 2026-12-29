<#

.SYNOPSIS
PSAppDeployToolkit - This script performs the installation or uninstallation of an application(s).

.DESCRIPTION
- The script is provided as a template to perform an install, uninstall, or repair of an application(s).
- The script either performs an "Install", "Uninstall", or "Repair" deployment type.
- The install deployment type is broken down into 3 main sections/phases: Pre-Install, Install, and Post-Install.

The script imports the PSAppDeployToolkit module which contains the logic and functions required to install or uninstall an application.

.PARAMETER DeploymentType
The type of deployment to perform.

.PARAMETER DeployMode
Specifies whether the installation should be run in Interactive (shows dialogs), Silent (no dialogs), NonInteractive (dialogs without prompts) mode, or Auto (shows dialogs if a user is logged on, device is not in the OOBE, and there's no running apps to close).

Silent mode is automatically set if it is detected that the process is not user interactive, no users are logged on, the device is in Autopilot mode, or there's specified processes to close that are currently running.

.PARAMETER SuppressRebootPassThru
Suppresses the 3010 return code (requires restart) from being passed back to the parent process (e.g. SCCM) if detected from an installation. If 3010 is passed back to SCCM, a reboot prompt will be triggered.

.PARAMETER TerminalServerMode
Changes to "user install mode" and back to "user execute mode" for installing/uninstalling applications for Remote Desktop Session Hosts/Citrix servers.

.PARAMETER DisableLogging
Disables logging to file for the script.

.EXAMPLE
powershell.exe -File Invoke-AppDeployToolkit.ps1

.EXAMPLE
powershell.exe -File Invoke-AppDeployToolkit.ps1 -DeployMode Silent

.EXAMPLE
powershell.exe -File Invoke-AppDeployToolkit.ps1 -DeploymentType Uninstall

.EXAMPLE
Invoke-AppDeployToolkit.exe -DeploymentType Install -DeployMode Silent

.INPUTS
None. You cannot pipe objects to this script.

.OUTPUTS
None. This script does not generate any output.

.NOTES
Toolkit Exit Code Ranges:
- 60000 - 68999: Reserved for built-in exit codes in Invoke-AppDeployToolkit.ps1, and Invoke-AppDeployToolkit.exe
- 69000 - 69999: Recommended for user customized exit codes in Invoke-AppDeployToolkit.ps1
- 70000 - 79999: Recommended for user customized exit codes in PSAppDeployToolkit.Extensions module.

.LINK
https://psappdeploytoolkit.com

#>

[CmdletBinding()]
param
(
    # Default is 'Install'.
    [Parameter(Mandatory = $false)]
    [ValidateSet('Install', 'Uninstall', 'Repair')]
    [System.String]$DeploymentType,

    # Default is 'Auto'. Don't hard-code this unless required.
    [Parameter(Mandatory = $false)]
    [ValidateSet('Auto', 'Interactive', 'NonInteractive', 'Silent')]
    [System.String]$DeployMode,

    [Parameter(Mandatory = $false)]
    [System.Management.Automation.SwitchParameter]$SuppressRebootPassThru,

    [Parameter(Mandatory = $false)]
    [System.Management.Automation.SwitchParameter]$TerminalServerMode,

    [Parameter(Mandatory = $false)]
    [System.Management.Automation.SwitchParameter]$DisableLogging
)


##================================================
## MARK: Variables
##================================================

# Zero-Config MSI support is provided when "AppName" is null or empty.
# By setting the "AppName" property, Zero-Config MSI will be disabled.
$adtSession = @{
    # App variables.
    AppVendor = 'Fixture Vendor'
    AppName = 'Public transform'
    AppVersion = '1.0'
    AppArch = 'x64'
    AppLang = 'EN'
    AppRevision = '01'
    AppSuccessExitCodes = @(0)
    AppRebootExitCodes = @(1641, 3010)
    AppProcessesToClose = @()  # Example: @('excel', @{ Name = 'winword'; Description = 'Microsoft Word' })
    AppScriptVersion = '1.0.0'
    AppScriptDate = '2026-01-14'
    AppScriptAuthor = '<author name>'
    RequireAdmin = $true

    # Install Titles (Only set here to override defaults set by the toolkit).
    InstallName = ''
    InstallTitle = ''

    # Script variables.
    DeployAppScriptFriendlyName = $MyInvocation.MyCommand.Name
    DeployAppScriptParameters = $PSBoundParameters
    DeployAppScriptVersion = '4.1.8'
}

function Install-ADTDeployment
{
    [CmdletBinding()]
    param
    (
    )

    ##================================================
    ## MARK: Pre-Install
    ##================================================
    $adtSession.InstallPhase = "Pre-$($adtSession.DeploymentType)"

    ## Show Welcome Message, close processes if specified, allow up to 3 deferrals, verify there is enough disk space to complete the install, and persist the prompt.
    $saiwParams = @{
        AllowDefer = $true
        DeferTimes = 3
        CheckDiskSpace = $true
        PersistPrompt = $true
    }
    if ($adtSession.AppProcessesToClose.Count -gt 0)
    {
        $saiwParams.Add('CloseProcesses', $adtSession.AppProcessesToClose)
    }
    Show-ADTInstallationWelcome @saiwParams

    ## Show Progress Message (with the default message).
    Show-ADTInstallationProgress

    ## <Perform Pre-Installation tasks here>


    ##================================================
    ## MARK: Install
    ##================================================
    $adtSession.InstallPhase = $adtSession.DeploymentType

    ## Handle Zero-Config MSI installations.
    if ($adtSession.UseDefaultMsi)
    {
        $ExecuteDefaultMSISplat = @{ Action = $adtSession.DeploymentType; FilePath = $adtSession.DefaultMsiFile }
        if ($adtSession.DefaultMstFile)
        {
            $ExecuteDefaultMSISplat.Add('Transforms', $adtSession.DefaultMstFile)
        }
        Start-ADTMsiProcess @ExecuteDefaultMSISplat
        if ($adtSession.DefaultMspFiles)
        {
            $adtSession.DefaultMspFiles | Start-ADTMsiProcess -Action Patch
        }
    }

    . (Join-Path $adtSession.DirSupportFiles 'FactoryScripts\InstallerLogging.ps1')
. (Join-Path $adtSession.DirSupportFiles 'FactoryScripts\RunningAppDiscovery.ps1')
function Convert-FactoryProductName {param([string]$Value)

    # Remove version tokens and conventional locale/architecture suffixes only.
    # Edition/channel words (ESR, Beta, Enterprise, etc.) remain part of identity.
    $value=$Value.Trim() -replace '(?i)\s*\((?:(?:x86|x64|arm64|32-bit|64-bit)(?:\s+[a-z]{2}(?:-[a-z]{2})?)?|[a-z]{2}-[a-z]{2})\)\s*$',''
    ($value -replace '(?<!\S)v?\d+(?:\.\d+){1,3}(?!\S)','' -replace '\s+',' ').Trim().ToLowerInvariant()
}
$script:FactoryInstallerFailurePolicy = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('eyJjb250ZXh0Ijoic3lzdGVtIiwiZGlzY292ZXJ5Ijp7ImRpc2NvdmVyRnJvbUluc3RhbGxMb2NhdGlvbiI6dHJ1ZSwiZGlzY292ZXJ5Ijp7ImRldGVjdGlvblJvb3QiOiIiLCJpZGVudGl0aWVzIjpbeyJuYW1lIjoiUHVibGljIHRyYW5zZm9ybSIsInB1Ymxpc2hlciI6IkZpeHR1cmUgVmVuZG9yIn1dLCJwcm9maWxlcyI6W10sIm1hcmtlcklkIjoiIn0sImVuYWJsZWQiOnRydWV9LCJtYXJrZXJJZCI6IiIsInNpZ25hdHVyZXMiOnsic2NoZW1hVmVyc2lvbiI6MSwiZW5naW5lcyI6W3siZW5naW5lIjoiaW5ubyIsInJvbGxiYWNrQ2xhc3MiOiJub24tdHJhbnNhY3Rpb25hbC1leGUiLCJwcm92ZW5hbmNlIjpbImh0dHBzOi8vanJzb2Z0d2FyZS5vcmcvaXNoZWxwL3RvcGljX2ZpbGVzc2VjdGlvbi5odG0iLCJodHRwczovL2dpdGh1Yi5jb20vanJzb2Z0d2FyZS9pc3NyYy9ibG9iL21haW4vUHJvamVjdHMvU3JjL1NldHVwLkluc3RhbGwucGFzIl0sIm5vdGVzIjoiRW5nbGlzaCBuYXRpdmUgbG9nLiBSZXF1aXJlIGEgcmVwbGFjZW1lbnQgZmFpbHVyZSBhbmQgcm9sbGJhY2ssIG5vdCBtZXJlbHkgUmVzdGFydCBNYW5hZ2VyIGRpc2NvdmVyeSBvciBleGl0IDUuIFN5bnRoZXRpYyByZWdyZXNzaW9uIHByZXNlcnZlcyB0aGUgcmVwb3J0ZWQgZmFpbHVyZSBzZXF1ZW5jZS4gTm9uLXRyYW5zYWN0aW9uYWwgRVhFIGNsYXNzOiBlbGlnaWJsZSBmb3IgaW5kZXBlbmRlbnQgZGVsZXRpb24tcmVjb3ZlcnkgY29waWVzLCB3aXRob3V0IGNsYWltaW5nIHRoZSBlbmdpbmUgcHJlc2VydmVzIHRoZSBvbGQgaW5zdGFsbGF0aW9uLiBFeGl0IDUgcGx1cyB0aGUgdGVybWluYWwgZmFpbGVkLWRlbGV0ZS9hYm9ydC9yb2xsYmFjayBzZXF1ZW5jZSBpcyByZXF1aXJlZDsgYSBsYXRlciBkZXN0aW5hdGlvbiBvciBzdWNjZXNzZnVsIHJlcGxhY2VtZW50IHJlamVjdHMgaXQuIiwicnVsZXMiOlt7ImlkIjoiaW5uby1yZXBsYWNlLWluLXVzZS1yb2xsYmFjayIsImFsbE9mIjpbIkRlbGV0ZUZpbGU6IFRoZSBleGlzdGluZyBmaWxlIGFwcGVhcnMgdG8gYmUgaW4gdXNlICg1KS4gUmV0cnlpbmcuIiwiRGVmYXVsdGluZyB0byBBYm9ydCBmb3Igc3VwcHJlc3NlZCBtZXNzYWdlIGJveCIsIlJvbGxpbmcgYmFjayBjaGFuZ2VzLiJdLCJleGl0Q29kZXMiOls1XSwidGVybWluYWwiOnsic3RhcnQiOiJEZWxldGVGaWxlOiBUaGUgZXhpc3RpbmcgZmlsZSBhcHBlYXJzIHRvIGJlIGluIHVzZSAoNSkuIFJldHJ5aW5nLiIsImVuZCI6IkRlZmF1bHRpbmcgdG8gQWJvcnQgZm9yIHN1cHByZXNzZWQgbWVzc2FnZSBib3giLCJhZnRlciI6IlJvbGxpbmcgYmFjayBjaGFuZ2VzLiIsInJlamVjdEJldHdlZW4iOlsiRGVzdCBmaWxlbmFtZTogIiwiU3VjY2Vzc2Z1bGx5IGluc3RhbGxlZCB0aGUgZmlsZS4iLCJEZWxldGVGaWxlIHN1Y2NlZWRlZCIsIlN1Y2Nlc3NmdWxseSBkZWxldGVkIl19fV19LHsiZW5naW5lIjoibXNpIiwicm9sbGJhY2tDbGFzcyI6InRyYW5zYWN0aW9uYWwtbXNpIiwicHJvdmVuYW5jZSI6WyJodHRwczovL2xlYXJuLm1pY3Jvc29mdC5jb20vZW4tdXMvd2luZG93cy93aW4zMi9tc2kvd2luZG93cy1pbnN0YWxsZXItZXJyb3ItbWVzc2FnZXMiLCJodHRwczovL2xlYXJuLm1pY3Jvc29mdC5jb20vZW4tdXMvd2luZG93cy93aW4zMi9tc2kvcm9sbGJhY2staW5zdGFsbGF0aW9uIl0sIm5vdGVzIjoiTmF0aXZlIHZlcmJvc2UgbG9nOyBleGNsdWRlIGdlbmVyaWMgZXhpdCAxNjAzIGFuZCBSZXN0YXJ0IE1hbmFnZXIgc2Vzc2lvbiBjcmVhdGlvbi4gTVNJIG1lc3NhZ2UgMTMwNiBhbmQgdGhlIGhlbGQtaW4tdXNlIG1lc3NhZ2UgaWRlbnRpZnkgYWN0dWFsIGNvbmZsaWN0cy4gVHJhbnNhY3Rpb25hbCBNU0kgY2xhc3M6IGV4Y2x1ZGVkIGZyb20gZmFjdG9yeSBzbmFwc2hvdHM7IFdpbmRvd3MgSW5zdGFsbGVyIHByb3ZpZGVzIGRlZmF1bHQgcm9sbGJhY2ssIHN1YmplY3QgdG8gcGFja2FnZSBhdXRob3JpbmcgYW5kIHJvbGxiYWNrIHBvbGljeS4gRW5nbGlzaCBsb2dzIG9ubHkuIFJlcXVpcmUgbmF0aXZlIDE2MDMsIGEgZmFpbGVkIGZpbGUgYWN0aW9uIGFuZCBlbmdpbmUgcmV0dXJuIG1hcmtlcjsgcmVib290IHNjaGVkdWxpbmcgb3IgYW5vdGhlciBmYWlsZWQgYWN0aW9uIHJlbWFpbnMgbmF0aXZlLiIsInJ1bGVzIjpbeyJpZCI6Im1zaS0xMzA2IiwiYWxsT2YiOlsiRXJyb3IgMTMwNi4iLCJpcyBpbiB1c2UuIiwiUmV0dXJuIHZhbHVlIDMuIiwiTWFpbkVuZ2luZVRocmVhZCBpcyByZXR1cm5pbmcgMTYwMyJdLCJleGl0Q29kZXMiOlsxNjAzXSwibm9uZU9mIjpbIlNjaGVkdWxpbmcgcmVib290IG9wZXJhdGlvbjoiLCJyZXR1cm5lZCBhY3R1YWwgZXJyb3IgY29kZSJdLCJmYWlsdXJlQWN0aW9ucyI6WyJJbnN0YWxsRmlsZXMiLCJJbnN0YWxsRmluYWxpemUiXSwid3JhcHBlckFjdGlvbnMiOlsiSU5TVEFMTCIsIkV4ZWN1dGVBY3Rpb24iXX0seyJpZCI6Im1zaS1oZWxkLWZpbGUiLCJhbGxPZiI6WyJpcyBiZWluZyBoZWxkIGluIHVzZSBieSB0aGUgZm9sbG93aW5nIHByb2Nlc3M6IE5hbWU6IiwiUmV0dXJuIHZhbHVlIDMuIiwiTWFpbkVuZ2luZVRocmVhZCBpcyByZXR1cm5pbmcgMTYwMyJdLCJleGl0Q29kZXMiOlsxNjAzXSwibm9uZU9mIjpbIlNjaGVkdWxpbmcgcmVib290IG9wZXJhdGlvbjoiLCJyZXR1cm5lZCBhY3R1YWwgZXJyb3IgY29kZSJdLCJmYWlsdXJlQWN0aW9ucyI6WyJJbnN0YWxsRmlsZXMiLCJJbnN0YWxsRmluYWxpemUiXSwid3JhcHBlckFjdGlvbnMiOlsiSU5TVEFMTCIsIkV4ZWN1dGVBY3Rpb24iXX1dfSx7ImVuZ2luZSI6ImJ1cm4iLCJyb2xsYmFja0NsYXNzIjoibm9uLXRyYW5zYWN0aW9uYWwtZXhlIiwicHJvdmVuYW5jZSI6WyJodHRwczovL2dpdGh1Yi5jb20vd2l4dG9vbHNldC93aXgvYmxvYi9tYWluL3NyYy9idXJuL2VuZ2luZS9hcHBseS5jcHAiLCJodHRwczovL2xlYXJuLm1pY3Jvc29mdC5jb20vZW4tdXMvd2luZG93cy93aW4zMi9kZWJ1Zy9zeXN0ZW0tZXJyb3ItY29kZXMtLTAtNDk5LSJdLCJub3RlcyI6IkJ1cm4gZXJyb3IgbG9nIHdpdGggSFJFU1VMVF9GUk9NX1dJTjMyKEVSUk9SX1NIQVJJTkdfVklPTEFUSU9OKS4gR2VuZXJpYyBhY2Nlc3MgZGVuaWVkIGFuZCBNU0kgYnVzeSByZW1haW4gZXJyb3JzL3JldHJ5LiBOb24tdHJhbnNhY3Rpb25hbCBFWEUgY2xhc3MgYXQgdGhlIGJ1bmRsZSBib3VuZGFyeTogY2hhaW5lZCBwYXlsb2FkcyBuZWVkIG5vdCBzaGFyZSBvbmUgTVNJIHRyYW5zYWN0aW9uLCBzbyBib3VuZGVkIGRlbGV0aW9uLXJlY292ZXJ5IGNvcGllcyBhcmUgZWxpZ2libGUuIFJlcXVpcmUgbWF0Y2hpbmcgZmluYWwgYXBwbHkgZmFpbHVyZS9uYXRpdmUgc2hhcmluZyBjb2RlIGFuZCBhIHF1b3RlZCBleGVjdXRhYmxlIGluIGEgZ3VhcmRlZCBtYWNoaW5lIHJvb3Q7IGNhY2hlLW9ubHkgc2hhcmluZyBlcnJvcnMgcmVtYWluIG5hdGl2ZS4iLCJydWxlcyI6W3siaWQiOiJidXJuLXNoYXJpbmctdmlvbGF0aW9uIiwiYWxsT2YiOlsiRXJyb3IgMHg4MDA3MDAyMDoiLCJBcHBseSBjb21wbGV0ZSwgcmVzdWx0OiAweDgwMDcwMDIwIl0sImV4aXRDb2RlcyI6Wy0yMTQ3MDI0ODY0LDMyXSwicmVxdWlyZUd1YXJkZWRFeGVjdXRhYmxlIjp0cnVlfV19LHsiZW5naW5lIjoibnVsbHNvZnQiLCJyb2xsYmFja0NsYXNzIjoibm9uLXRyYW5zYWN0aW9uYWwtZXhlIiwicHJvdmVuYW5jZSI6WyJodHRwczovL25zaXMuc291cmNlZm9yZ2UuaW8vRG9jcy9BcHBlbmRpeEQuaHRtbCIsImh0dHBzOi8vbnNpcy5zb3VyY2Vmb3JnZS5pby9SZWZlcmVuY2UvU2V0RXJyb3JMZXZlbCIsImh0dHBzOi8vbnNpcy5zb3VyY2Vmb3JnZS5pby9Mb2dnaW5nJTNBRW5hYmxlX0xvZ3NfUXVpY2tseSJdLCJub3RlcyI6IlVuc3VwcG9ydGVkOiBzdGFuZGFyZCBOU0lTIGhhcyBubyBwb3J0YWJsZSByZXF1ZXN0ZWQtbG9nIHN3aXRjaCBvciByZXNlcnZlZCBpbi11c2UgZXhpdC4gU2NyaXB0cyBjaG9vc2UgZXhpdCB2YWx1ZXM7IGEgd3JpdGUgZXJyb3IgYWxzbyBtZWFucyBwZXJtaXNzaW9ucy4gTm8gaW52ZW50ZWQgc3dpdGNoLCBhbWJpZ3VvdXMgdGV4dCBvciBleGl0LW9ubHkgY2xhc3NpZmljYXRpb24uIE5vbi10cmFuc2FjdGlvbmFsIHNjcmlwdGVkIEVYRSBjbGFzczogZGVsZXRpb24tcmVjb3ZlcnkgY29waWVzIHJlbWFpbiBlbGlnaWJsZSBpbmRlcGVuZGVudGx5IG9mIHNpZ25hdHVyZSBzdXBwb3J0LiIsInJ1bGVzIjpbXX1dfSwibGVhcm5lZEdhdGVFbmFibGVkIjpmYWxzZX0=')) | ConvertFrom-Json
    Invoke-FactoryLearnedConflictGate
    foreach ($factoryProduct in @(@('{CA711C9E-1FCA-4EF4-964A-989C9080E309}') | Select-Object -Unique)) { try { $factoryScope = [string](New-Object -ComObject WindowsInstaller.Installer).ProductInfo($factoryProduct, 'AssignmentType') } catch { continue }; if ($factoryScope -eq '0') { Write-ADTLogEntry -Message "Removing [$factoryProduct], installed for the SYSTEM account only, before installing it for all users."; Start-ADTMsiProcess -Action Uninstall -ProductCode $factoryProduct } }
    Start-FactoryLoggedMsiProcess -AdditionalArgumentList 'ALLUSERS=1  NOTE="run TRANSFORMS=other.mst"' -Operation {
    Start-ADTMsiProcess -Action Install -FilePath 'media\setup.msi' -Transforms @(([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('WyJhcmd1bWVudC5tc3QiXQ==')) | ConvertFrom-Json) | ForEach-Object { Join-Path $adtSession.DirFiles $_ }) -AdditionalArgumentList 'ALLUSERS=1  NOTE="run TRANSFORMS=other.mst"'
    }


    ##================================================
    ## MARK: Post-Install
    ##================================================
    $adtSession.InstallPhase = "Post-$($adtSession.DeploymentType)"

    ## <Perform Post-Installation tasks here>


    ## Display a message at the end of the install.
    if (!$adtSession.UseDefaultMsi)
    {
        # Completion is reported through the deployment exit code.
    }
}

function Uninstall-ADTDeployment
{
    [CmdletBinding()]
    param
    (
    )

    ##================================================
    ## MARK: Pre-Uninstall
    ##================================================
    $adtSession.InstallPhase = "Pre-$($adtSession.DeploymentType)"

    ## If there are processes to close, show Welcome Message with a 60 second countdown before automatically closing.
    if ($adtSession.AppProcessesToClose.Count -gt 0)
    {
        Show-ADTInstallationWelcome -CloseProcesses $adtSession.AppProcessesToClose -CloseProcessesCountdown 60
    }

    ## Show Progress Message (with the default message).
    Show-ADTInstallationProgress

    ## <Perform Pre-Uninstallation tasks here>


    ##================================================
    ## MARK: Uninstall
    ##================================================
    $adtSession.InstallPhase = $adtSession.DeploymentType

    ## Handle Zero-Config MSI uninstallations.
    if ($adtSession.UseDefaultMsi)
    {
        $ExecuteDefaultMSISplat = @{ Action = $adtSession.DeploymentType; FilePath = $adtSession.DefaultMsiFile }
        if ($adtSession.DefaultMstFile)
        {
            $ExecuteDefaultMSISplat.Add('Transforms', $adtSession.DefaultMstFile)
        }
        Start-ADTMsiProcess @ExecuteDefaultMSISplat
    }

    Start-ADTMsiProcess -Action Uninstall -ProductCode '{CA711C9E-1FCA-4EF4-964A-989C9080E309}'


    ##================================================
    ## MARK: Post-Uninstallation
    ##================================================
    $adtSession.InstallPhase = "Post-$($adtSession.DeploymentType)"

    ## <Perform Post-Uninstallation tasks here>
}

function Repair-ADTDeployment
{
    [CmdletBinding()]
    param
    (
    )

    ##================================================
    ## MARK: Pre-Repair
    ##================================================
    $adtSession.InstallPhase = "Pre-$($adtSession.DeploymentType)"

    ## If there are processes to close, show Welcome Message with a 60 second countdown before automatically closing.
    if ($adtSession.AppProcessesToClose.Count -gt 0)
    {
        Show-ADTInstallationWelcome -CloseProcesses $adtSession.AppProcessesToClose -CloseProcessesCountdown 60
    }

    ## Show Progress Message (with the default message).
    Show-ADTInstallationProgress

    ## <Perform Pre-Repair tasks here>


    ##================================================
    ## MARK: Repair
    ##================================================
    $adtSession.InstallPhase = $adtSession.DeploymentType

    ## Handle Zero-Config MSI repairs.
    if ($adtSession.UseDefaultMsi)
    {
        $ExecuteDefaultMSISplat = @{ Action = $adtSession.DeploymentType; FilePath = $adtSession.DefaultMsiFile }
        if ($adtSession.DefaultMstFile)
        {
            $ExecuteDefaultMSISplat.Add('Transforms', $adtSession.DefaultMstFile)
        }
        Start-ADTMsiProcess @ExecuteDefaultMSISplat
    }

    ## <Perform Repair tasks here>


    ##================================================
    ## MARK: Post-Repair
    ##================================================
    $adtSession.InstallPhase = "Post-$($adtSession.DeploymentType)"

    ## <Perform Post-Repair tasks here>
}


##================================================
## MARK: Initialization
##================================================

# Set strict error handling across entire operation.
$ErrorActionPreference = [System.Management.Automation.ActionPreference]::Stop
$ProgressPreference = [System.Management.Automation.ActionPreference]::SilentlyContinue
Set-StrictMode -Version 1

# Import the module and instantiate a new session.
try
{
    # Import the module locally if available, otherwise try to find it from PSModulePath.
    if (Test-Path -LiteralPath "$PSScriptRoot\PSAppDeployToolkit\PSAppDeployToolkit.psd1" -PathType Leaf)
    {
        Get-ChildItem -LiteralPath "$PSScriptRoot\PSAppDeployToolkit" -Recurse -File | Unblock-File -ErrorAction Ignore
        Import-Module -FullyQualifiedName @{ ModuleName = "$PSScriptRoot\PSAppDeployToolkit\PSAppDeployToolkit.psd1"; Guid = '8c3c366b-8606-4576-9f2d-4051144f7ca2'; ModuleVersion = '4.1.8' } -Force
    }
    else
    {
        Import-Module -FullyQualifiedName @{ ModuleName = 'PSAppDeployToolkit'; Guid = '8c3c366b-8606-4576-9f2d-4051144f7ca2'; ModuleVersion = '4.1.8' } -Force
    }

    # Open a new deployment session, replacing $adtSession with a DeploymentSession.
    $iadtParams = Get-ADTBoundParametersAndDefaultValues -Invocation $MyInvocation
    $adtSession = Remove-ADTHashtableNullOrEmptyValues -Hashtable $adtSession
    $adtSession = Open-ADTSession @adtSession @iadtParams -PassThru
}
catch
{
    $Host.UI.WriteErrorLine((Out-String -InputObject $_ -Width ([System.Int32]::MaxValue)))
    exit 60008
}


##================================================
## MARK: Invocation
##================================================

# Commence the actual deployment operation.
try
{
    # Import any found extensions before proceeding with the deployment.
    Get-ChildItem -LiteralPath $PSScriptRoot -Directory | & {
        process
        {
            if ($_.Name -match 'PSAppDeployToolkit\..+$')
            {
                Get-ChildItem -LiteralPath $_.FullName -Recurse -File | Unblock-File -ErrorAction Ignore
                Import-Module -Name $_.FullName -Force
            }
        }
    }

    # Invoke the deployment and close out the session.
    & "$($adtSession.DeploymentType)-ADTDeployment"
    Close-ADTSession
}
catch
{
    # An unhandled error has been caught.
    $mainErrorMessage = "An unhandled error within [$($MyInvocation.MyCommand.Name)] has occurred.`n$(Resolve-ADTErrorRecord -ErrorRecord $_)"
    Write-ADTLogEntry -Message $mainErrorMessage -Severity 3

    ## Error details hidden from the user by default. Show a simple dialog with full stack trace:
    # Show-ADTDialogBox -Text $mainErrorMessage -Icon Stop -NoWait

    ## Or, a themed dialog with basic error message:
    # Show-ADTInstallationPrompt -Message "$($adtSession.DeploymentType) failed at line $($_.InvocationInfo.ScriptLineNumber), char $($_.InvocationInfo.OffsetInLine):`n$($_.InvocationInfo.Line.Trim())`n`nMessage:`n$($_.Exception.Message)" -ButtonRightText OK -Icon Error -NoWait

    Close-ADTSession -ExitCode 60001
}


