param([Parameter(Mandatory)][guid]$Marker,[Parameter(Mandatory)][switch]$ConfirmDisposable)
$ErrorActionPreference='Stop'
if(-not $ConfirmDisposable){throw 'This preparation is only for a disposable lab template'}
if((Get-CimInstance Win32_ComputerSystem).PartOfDomain){throw 'Use an unjoined, credential-free lab guest'}
if((dsregcmd.exe /status|Out-String) -match 'AzureAdJoined\s*:\s*YES'){throw 'Use an unjoined lab guest'}
$directory='C:\ProgramData\PackageFactoryLab';New-Item -ItemType Directory -Path $directory -Force|Out-Null
@{marker=$Marker.ToString();preparedAt=[DateTime]::UtcNow.ToString('o');purpose='disposable-package-validation'}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $directory 'template.json') -Encoding UTF8
Write-Output 'Template marker saved. Shut down this credential-free guest, convert it to a Proxmox template, and apply the documented disposable name/tag before registration.'
