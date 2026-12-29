param([string]$Workspace)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
$release=@{version='3.2.0.0';upgradeBehavior='uninstallPrevious'}
foreach($context in @('system','user')){
    $recipe=@{name='Fixture.Standalone';publisher='CN=Fixture';architecture='x64';installContext=$context;detectionMode='automatic';uninstallMode='automatic';updateResilience='on'}
    $identity=@{name=$recipe.name;publisher=$recipe.publisher;publisherId=(Get-FactoryMsixPublisherId $recipe.publisher);architecture='x64';version=$release.version;context=$context;dependencyPaths=@('deps/dependency.appx')}
    $marker='0ed0041f-cde9-4c26-8874-ae7479f74c6c'
    $plan=Get-FactoryMsixCommands $identity 'Installer.msix' $marker
    $rules=New-FactoryDetectionRules $recipe $release $null $identity -MarkerId $marker -VerifyPreviousRemoval
    $guard=New-FactorySourceUpgradeGuard $recipe $release $null $identity -InstallerName 'Installer.msix' -MarkerId $marker
    foreach($generated in @($plan.install,$plan.uninstall,$plan.rules.detection,$plan.rules.requirement,$rules.detection,$rules.requirement,$guard)){
        [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($generated))
    }
}
