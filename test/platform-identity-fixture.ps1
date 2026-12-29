$ErrorActionPreference='Stop'
. (Join-Path (Split-Path $PSScriptRoot -Parent) 'powershell\Platform-Identity.ps1')
$script:tasks=@{}
function Get-ScheduledTask { param($TaskName,$ErrorAction) return $script:tasks[$TaskName] }
function Assert-Name($expected) { $actual=Get-FlytimpTaskName -Root 'C:\FLYTIMP'; if($actual -ne $expected){throw "Expected $expected, got $actual"} }
function Assert-Rejected { try { Get-FlytimpTaskName -Root 'C:\FLYTIMP' | Out-Null } catch { return }; throw 'Expected conflicting task to be rejected' }
Assert-Name 'FLYTIMP'
$script:tasks['PackageFactoryConsole']=@{Actions=@(@{WorkingDirectory='C:\FLYTIMP\'})}
Assert-Name 'PackageFactoryConsole'
$script:tasks['FLYTIMP']=@{Actions=@(@{WorkingDirectory='C:\FLYTIMP'})}
Assert-Rejected
$script:tasks=@{FLYTIMP=@{Actions=@(@{WorkingDirectory='C:\Other'})}}
Assert-Rejected
$script:tasks=@{PackageFactoryConsole=@{Actions=@(@{WorkingDirectory='C:\Other'})}}
Assert-Name 'FLYTIMP'
$script:tasks=@{FLYTIMP=@{Actions=@(@{WorkingDirectory='c:\flytimp'})}}
Assert-Name 'FLYTIMP'
Write-Output 'Installation identity compatibility passed'
