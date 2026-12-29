param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell\Factory.Core.ps1')
function Assert($Condition,[string]$Message){if(-not $Condition){throw $Message}}
$template=Get-Content -Raw (Join-Path $Workspace 'runtime\PSADT\Invoke-AppDeployToolkit.ps1')
$recipe=[pscustomobject]@{name='Fixture';runningApp=@{enabled=$true};installerPolicy=@{returnCodes=@(@{returnCode=0;type='success'},@{returnCode=1618;type='retry'})}}
$source=Join-Path $Scratch 'Source';New-Item -ItemType Directory $source -Force | Out-Null
$id='3f2504e0-4f89-41d3-9a0c-0305e82c3301'
foreach($drift in @(($template.Replace('## MARK: Invocation','## Changed')),($template+"`r`n## MARK: Invocation"))){
    $failed=$false;try{Set-FactoryUpdateResilience $drift $recipe $id system $source | Out-Null}catch{$failed=$_.Exception.Message -match 'placeholder'}
    Assert $failed 'Template drift did not fail loudly'
}
Assert ((Set-FactoryUpdateResilience $template $recipe '' system $source) -ceq $template) 'No ID changed the template'
$off=[pscustomobject]@{updateResilience='off'}
Assert ((Set-FactoryUpdateResilience $template $off $id system $source) -ceq $template) 'Opt-out changed the template'
$script=Set-FactoryRunningAppPolicy $template $recipe $source
$script=Set-FactoryUpdateResilience $script $recipe $id system $source
$script=Set-FactoryCustomization $script ([pscustomobject]@{preInstallScript="Write-Output 'fixture'"}) @{version='1.0'} $source
Assert ([regex]::Matches($script,'Add-ADTModuleCallback -Hookpoint PreClose').Count -eq 1) 'Registration is not unique'
$configLine=@($script.Split("`n") | Where-Object {$_ -like '$script:FactoryUpdateResilience = *'})
Assert ($configLine.Count -eq 1) 'Configuration is not one line'
Invoke-Expression $configLine[0]
Assert ($script:FactoryUpdateResilience.markerId -ceq $id -and $script:FactoryUpdateResilience.returnCodes.Count -eq 2) 'Configuration lost ID or policy'
$double=$false;try{Set-FactoryUpdateResilience $script $recipe $id system $source | Out-Null}catch{$double=$true};Assert $double 'Duplicate registration accepted'
$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput($script,[ref]$tokens,[ref]$errors);Assert (-not $errors) 'Generated script does not parse'
# Exercise the existing signer traversal with inert certificate/signature doubles.
[IO.File]::WriteAllText((Join-Path $source 'SupportFiles\FactoryScripts\FactoryDetect.ps1'),'exit 0')
$certificate=@{Thumbprint=('A'*40);Subject='CN=Fixture';NotAfter=[DateTime]::UtcNow.AddYears(1)}
function Get-FactorySigningCertificate {param($Profile) $certificate}
$script:signed=@()
function Set-AuthenticodeSignature {param($LiteralPath,$Certificate,$HashAlgorithm,$IncludeChain,$TimestampServer,$ErrorAction) $script:signed+=$LiteralPath}
function Get-AuthenticodeSignature {param($LiteralPath,$ErrorAction) @{Status='Valid';SignerCertificate=$certificate;TimeStamperCertificate=@{Subject='CN=Fixture Time'}}}
$evidence=Set-FactoryCodeSignatures @{enabled=$true;timestampServer='http://example.invalid'} $source @()
foreach($file in @('UpdateResilience.ps1','FactoryDetect.ps1')){Assert (@($evidence.files | Where-Object {[IO.Path]::GetFileName($_.path) -eq $file}).Count -eq 1) ('Signing omitted '+$file)}
'RESILIENCE_GENERATION_PASSED'
