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
    AppName = 'msi-explicit'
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
$script:FactoryInstallerFailurePolicy = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('eyJjb250ZXh0Ijoic3lzdGVtIiwiZGlzY292ZXJ5Ijp7ImRpc2NvdmVyRnJvbUluc3RhbGxMb2NhdGlvbiI6dHJ1ZSwiZGlzY292ZXJ5Ijp7ImRldGVjdGlvblJvb3QiOiIiLCJpZGVudGl0aWVzIjpbeyJuYW1lIjoibXNpLWV4cGxpY2l0IiwicHVibGlzaGVyIjoiRml4dHVyZSBWZW5kb3IifV0sInByb2ZpbGVzIjpbXSwibWFya2VySWQiOiIzZjI1MDRlMC00Zjg5LTQxZDMtOWEwYy0wMzA1ZTgyYzMzMDEifSwiZW5hYmxlZCI6dHJ1ZX0sIm1hcmtlcklkIjoiM2YyNTA0ZTAtNGY4OS00MWQzLTlhMGMtMDMwNWU4MmMzMzAxIiwic2lnbmF0dXJlcyI6eyJzY2hlbWFWZXJzaW9uIjoxLCJlbmdpbmVzIjpbeyJlbmdpbmUiOiJtc2kiLCJyb2xsYmFja0NsYXNzIjoidHJhbnNhY3Rpb25hbC1tc2kiLCJwcm92ZW5hbmNlIjpbImh0dHBzOi8vbGVhcm4ubWljcm9zb2Z0LmNvbS9lbi11cy93aW5kb3dzL3dpbjMyL21zaS93aW5kb3dzLWluc3RhbGxlci1lcnJvci1tZXNzYWdlcyIsImh0dHBzOi8vbGVhcm4ubWljcm9zb2Z0LmNvbS9lbi11cy93aW5kb3dzL3dpbjMyL21zaS9yb2xsYmFjay1pbnN0YWxsYXRpb24iXSwibm90ZXMiOiJOYXRpdmUgdmVyYm9zZSBsb2c7IGV4Y2x1ZGUgZ2VuZXJpYyBleGl0IDE2MDMgYW5kIFJlc3RhcnQgTWFuYWdlciBzZXNzaW9uIGNyZWF0aW9uLiBNU0kgbWVzc2FnZSAxMzA2IGFuZCB0aGUgaGVsZC1pbi11c2UgbWVzc2FnZSBpZGVudGlmeSBhY3R1YWwgY29uZmxpY3RzLiBUcmFuc2FjdGlvbmFsIE1TSSBjbGFzczogZXhjbHVkZWQgZnJvbSBmYWN0b3J5IHNuYXBzaG90czsgV2luZG93cyBJbnN0YWxsZXIgcHJvdmlkZXMgZGVmYXVsdCByb2xsYmFjaywgc3ViamVjdCB0byBwYWNrYWdlIGF1dGhvcmluZyBhbmQgcm9sbGJhY2sgcG9saWN5LiBFbmdsaXNoIGxvZ3Mgb25seS4gUmVxdWlyZSBuYXRpdmUgMTYwMywgYSBmYWlsZWQgZmlsZSBhY3Rpb24gYW5kIGVuZ2luZSByZXR1cm4gbWFya2VyOyByZWJvb3Qgc2NoZWR1bGluZyBvciBhbm90aGVyIGZhaWxlZCBhY3Rpb24gcmVtYWlucyBuYXRpdmUuIiwicnVsZXMiOlt7ImlkIjoibXNpLTEzMDYiLCJhbGxPZiI6WyJFcnJvciAxMzA2LiIsImlzIGluIHVzZS4iLCJSZXR1cm4gdmFsdWUgMy4iLCJNYWluRW5naW5lVGhyZWFkIGlzIHJldHVybmluZyAxNjAzIl0sImV4aXRDb2RlcyI6WzE2MDNdLCJub25lT2YiOlsiU2NoZWR1bGluZyByZWJvb3Qgb3BlcmF0aW9uOiIsInJldHVybmVkIGFjdHVhbCBlcnJvciBjb2RlIl0sImZhaWx1cmVBY3Rpb25zIjpbIkluc3RhbGxGaWxlcyIsIkluc3RhbGxGaW5hbGl6ZSJdLCJ3cmFwcGVyQWN0aW9ucyI6WyJJTlNUQUxMIiwiRXhlY3V0ZUFjdGlvbiJdfSx7ImlkIjoibXNpLWhlbGQtZmlsZSIsImFsbE9mIjpbImlzIGJlaW5nIGhlbGQgaW4gdXNlIGJ5IHRoZSBmb2xsb3dpbmcgcHJvY2VzczogTmFtZToiLCJSZXR1cm4gdmFsdWUgMy4iLCJNYWluRW5naW5lVGhyZWFkIGlzIHJldHVybmluZyAxNjAzIl0sImV4aXRDb2RlcyI6WzE2MDNdLCJub25lT2YiOlsiU2NoZWR1bGluZyByZWJvb3Qgb3BlcmF0aW9uOiIsInJldHVybmVkIGFjdHVhbCBlcnJvciBjb2RlIl0sImZhaWx1cmVBY3Rpb25zIjpbIkluc3RhbGxGaWxlcyIsIkluc3RhbGxGaW5hbGl6ZSJdLCJ3cmFwcGVyQWN0aW9ucyI6WyJJTlNUQUxMIiwiRXhlY3V0ZUFjdGlvbiJdfV19XX0sImxlYXJuZWRHYXRlRW5hYmxlZCI6ZmFsc2V9')) | ConvertFrom-Json
    Invoke-FactoryLearnedConflictGate
    foreach ($factoryProduct in @(@('{CA711C9E-1FCA-4EF4-964A-989C9080E309}') | Select-Object -Unique)) { try { $factoryScope = [string](New-Object -ComObject WindowsInstaller.Installer).ProductInfo($factoryProduct, 'AssignmentType') } catch { continue }; if ($factoryScope -eq '0') { Write-ADTLogEntry -Message "Removing [$factoryProduct], installed for the SYSTEM account only, before installing it for all users."; Start-ADTMsiProcess -Action Uninstall -ProductCode $factoryProduct } }
    Start-FactoryLoggedMsiProcess -AdditionalArgumentList 'ALLUSERS=2 MSIINSTALLPERUSER=""' -Operation {
    Start-ADTMsiProcess -Action Install -FilePath 'media\setup.msi' -AdditionalArgumentList 'ALLUSERS=2 MSIINSTALLPERUSER=""'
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
. (Join-Path $adtSession.DirSupportFiles 'FactoryScripts\UpdateResilience.ps1')
$script:FactoryUpdateResilience = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('eyJtYXJrZXJJZCI6IjNmMjUwNGUwLTRmODktNDFkMy05YTBjLTAzMDVlODJjMzMwMSIsImNvbnRleHQiOiJzeXN0ZW0iLCJmYWlsZWRVcGRhdGVEYXlzIjo3LCJyZXR1cm5Db2RlcyI6W3sicmV0dXJuQ29kZSI6MCwidHlwZSI6InN1Y2Nlc3MifSx7InJldHVybkNvZGUiOjE3MDcsInR5cGUiOiJzdWNjZXNzIn0seyJyZXR1cm5Db2RlIjozMDEwLCJ0eXBlIjoic29mdFJlYm9vdCJ9LHsicmV0dXJuQ29kZSI6MTY0MSwidHlwZSI6ImhhcmRSZWJvb3QifSx7InJldHVybkNvZGUiOjE2MTgsInR5cGUiOiJyZXRyeSJ9XX0=')) | ConvertFrom-Json
Add-ADTModuleCallback -Hookpoint PreClose -Callback (Get-Command Complete-FactoryUpdateResilience)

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


