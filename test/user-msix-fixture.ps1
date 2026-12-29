param([string]$Workspace,[string]$Scratch,[switch]$AstOnly)
$ErrorActionPreference='Stop'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
$publisher='CN=Fixture Vendor, O=Fixture Vendor'
$identity=@{name='Fixture.UserApp';publisher=$publisher;publisherId=(Get-FactoryMsixPublisherId $publisher);version='2.0.0.0';architecture='x64';context='user';dependencyPaths=@('deps/framework.appx')}
$plan=Get-FactoryMsixCommands $identity 'Installer.msix'
$bundleIdentity=$identity.Clone()
$bundleIdentity.isBundle=$true
$bundleIdentity.bundleArchitectures=@('x64')
$bundlePlan=Get-FactoryMsixCommands $bundleIdentity 'Installer.msixbundle'
foreach($userPlan in @($plan,$bundlePlan)){
    foreach($script in @($userPlan.install,$userPlan.uninstall,$userPlan.rules.detection,$userPlan.rules.requirement)){
    $tokens=$null;$errors=$null
        $ast=[Management.Automation.Language.Parser]::ParseInput($script,[ref]$tokens,[ref]$errors)
        if($errors){throw ($errors.Message -join '; ')}
        $commands=@($ast.FindAll({param($node) $node -is [Management.Automation.Language.CommandAst]},$true))
        foreach($command in $commands){
            $name=$command.GetCommandName()
            $parameters=@($command.CommandElements | Where-Object {$_ -is [Management.Automation.Language.CommandParameterAst]} | ForEach-Object {$_.ParameterName})
            if($name -in @('Get-AppxProvisionedPackage','Add-AppxProvisionedPackage','Remove-AppxProvisionedPackage') -or
                ($name -in @('Get-AppxPackage','Add-AppxPackage','Remove-AppxPackage') -and ($parameters -contains 'AllUsers' -or $parameters -contains 'User'))){
                throw 'User MSIX generation contains another-user or provisioning access'
            }
        }
        if($script -in @($userPlan.rules.detection,$userPlan.rules.requirement) -and
            'Test-FactoryUserIdentity' -notin @($commands | ForEach-Object {$_.GetCommandName()})){throw 'User MSIX query guard missing'}
    }
}
if($AstOnly){'USER_MSIX_AST_CHECKS_PASSED';return}
$template=Get-Content -LiteralPath (Join-Path $Workspace 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Raw
$template=Set-FactoryUserExecution $template
if(([regex]::Matches($template,'Assert-FactoryUserIdentity -Sid')).Count -ne 3){throw 'Deployment identity guard missing'}
$script:writes=@();$adtSession=@{DirFiles=$Scratch}
function Add-AppxPackage {
    param($Path,$DependencyPath,$ErrorAction)
    if($PSBoundParameters.ContainsKey('AllUsers') -or $PSBoundParameters.ContainsKey('User')){throw 'Unexpected user target'}
    $script:writes+=@{action='install';path=$Path;dependencies=@($DependencyPath)}
}
function Get-AppxPackage {
    param($Name,$PackageTypeFilter,$ErrorAction)
    if($PSBoundParameters.ContainsKey('AllUsers') -or $PSBoundParameters.ContainsKey('User')){throw 'Unexpected user target'}
    @(
        [pscustomobject]@{Name='Fixture.UserApp';PackageFamilyName='Fixture.UserApp_'+$identity.publisherId;Architecture='X64';Version='1.0.0.0';PackageFullName='Fixture.UserApp_1.0.0.0_x64__'+$identity.publisherId},
        [pscustomobject]@{Name='Fixture.UserApp';PackageFamilyName='Fixture.UserApp_'+$identity.publisherId;Architecture='X64';Version='3.0.0.0';PackageFullName='Fixture.UserApp_3.0.0.0_x64__'+$identity.publisherId},
        [pscustomobject]@{Name='Fixture.UserApp';PackageFamilyName='Fixture.UserApp_'+$identity.publisherId;Architecture='X86';Version='1.0.0.0';PackageFullName='Fixture.UserApp_1.0.0.0_x86__'+$identity.publisherId},
        [pscustomobject]@{Name='Fixture.UserApp';PackageFamilyName='Fixture.UserApp_other';Architecture='X64';Version='1.0.0.0';PackageFullName='Fixture.UserApp_1.0.0.0_x64__otherpublisher'}
    )
}
function Remove-AppxPackage {param($Package,$ErrorAction) $script:writes+=@{action='remove';name=$Package}}
& ([scriptblock]::Create($plan.install));& ([scriptblock]::Create($plan.uninstall))
if($writes.Count -ne 2 -or $writes[1].name -ne ('Fixture.UserApp_1.0.0.0_x64__'+$identity.publisherId) -or $writes[0].dependencies[0] -ne (Join-Path $Scratch 'deps/framework.appx')){throw 'User MSIX touched a newer version, wrong identity/architecture or omitted its dependency'}
function Add-AppxPackage {throw 'Publisher not trusted'}
try{& ([scriptblock]::Create($plan.install));throw 'Expected trust failure'}catch{if($_.Exception.Message -notmatch 'sideloading.*trusts.*publisher.*Publisher not trusted'){throw}}
# Run complete version-rule scripts against harmless current-user command doubles.
$family=$identity.name+'_'+$identity.publisherId
foreach($version in @('absent','1.0.0.0','2.0.0.0','3.0.0.0')){
    foreach($kind in @('detection','requirement')){
        $stub='function Get-AppxPackage {param($Name,$PackageTypeFilter,$ErrorAction) '+$(if($version -eq 'absent'){'@()'}else{'[pscustomobject]@{Name="Fixture.UserApp";PackageFamilyName='+(Quote-PS $family)+';Architecture="X64";Version='+(Quote-PS $version)+';PackageFullName='+(Quote-PS ('Fixture.UserApp_'+$version+'_x64__'+$identity.publisherId))+'}'})+' }'+"`n"
        $file=Join-Path $Scratch ($kind+'-'+$version+'.ps1')
        [IO.File]::WriteAllText($file,$stub+$plan.rules[$kind])
        $result=& powershell.exe -NoProfile -NonInteractive -File $file 2>&1
        $code=$LASTEXITCODE
        if($kind -eq 'detection'){$expected=if($version -in @('2.0.0.0','3.0.0.0')){0}else{1};if($code -ne $expected){throw ('User MSIX detection failed: '+$version+': '+$result)}}
        else{$expected=if($version -eq '1.0.0.0'){'True'}else{'False'};if($code -ne 0 -or [string]$result -ne $expected){throw ('User MSIX requirement failed: '+$version+': '+$result)}}
    }
}
# Format preflight rejects known unsigned, licensed and bundle-only source declarations.
foreach($release in @(@{requiresStoreLicense=$true},@{bundleOnlyDependencies=$true})){
    try{Test-FactoryUserOptions @{installContext='user';requireSignature=$true} $release $null 'msix';throw 'Expected unsupported option'}catch{if($_.Exception.Data['FactoryCode'] -ne 'USER_CONTEXT_UNSUPPORTED_OPTION'){throw}}
}
Write-Output 'USER_MSIX_CHECKS_PASSED'
