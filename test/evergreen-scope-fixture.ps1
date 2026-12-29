param([string]$Workspace)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
function Import-FactoryModule {}
$script:evergreenMode='all'
function ConvertTo-DateTime {[CmdletBinding()] param([string]$Value) Write-Error -Message 'Failed to convert date, returning original string.'}
function Resolve-InvokeWebRequest {[CmdletBinding()] param([string]$Uri) Write-Error -Exception ([Net.WebException]::new('fetch failed'))}
function Get-EvergreenApp {
    [CmdletBinding()] param([string]$Name)
    switch($script:evergreenMode){
        'fetch-partial' {Resolve-InvokeWebRequest 'https://example.test/x';[pscustomobject]@{Version='5.0';Type='exe';Architecture='x64';Channel='Stable';URI='https://example.test/partial.exe'};return}
        'fetch-empty' {Resolve-InvokeWebRequest 'https://example.test/x';return}
        'mixed' {ConvertTo-DateTime 'x';Resolve-InvokeWebRequest 'https://example.test/x';[pscustomobject]@{Version='5.0';Type='exe';Architecture='x64';Channel='Stable';URI='https://example.test/mixed.exe'};return}
        'warn' {ConvertTo-DateTime 'x';[pscustomobject]@{Version='5.0';Type='exe';Architecture='x64';Channel='Stable';URI='https://example.test/warn.exe'};return}
        'warn-empty' {ConvertTo-DateTime 'x';return}
        'throw' {throw 'terminating evergreen failure'}
        'none' {return}
        'rejected' {[pscustomobject]@{Version='1.0';Type='dmg';Architecture='x64';Channel='Stable';URI='https://example.test/app.dmg'};[pscustomobject]@{Version='1.0';Type='exe';Architecture='x64';Channel='Other';URI='https://example.test/other.exe'};return}
        # Same version for every architecture, the foreign ones first: only the filters may pick the x64 package.
        'neutral' {[pscustomobject]@{Version='1.0';Type='msi';Architecture='neutral';URI='https://example.test/neutral.msi'};return}
        'msix' {
            foreach($architecture in 'x86','arm64','x64'){[pscustomobject]@{Version='2.0';Release='Enterprise';Architecture=$architecture;Type='msix';URI="https://example.test/production-windows-$architecture/App-$architecture.msix"}}
            [pscustomobject]@{Version='3.0';Release='Preview';Architecture='x64';Type='msix';URI='https://example.test/preview-windows-x64/App-x64.msix'}
            return
        }
    }
    @(
        [pscustomobject]@{Version='9.0';Type='exe';Architecture='x64';Channel='Stable';Platform='win32-x64-user';URI='https://example.test/user.exe';SHA256=('A'*64)}
        [pscustomobject]@{Version='8.0';Type='exe';Architecture='x64';Channel='Stable';Platform='win32-x64';URI='https://example.test/system.exe';Hash=('B'*64)}
        [pscustomobject]@{Version='7.0';Type='msi';Architecture='x64';Channel='Stable';Platform='win32-x64';URI='https://example.test/older.msi'}
        [pscustomobject]@{Version='8.0';Type='msi';Architecture='x64';Channel='Stable';Platform='win32-x64';URI='https://example.test/first.msi'}
        [pscustomobject]@{Version='99.0';Type='exe';Architecture='x86';Channel='Stable';Platform='win32';URI='https://example.test/x86.exe'}
        [pscustomobject]@{Version='99.0';Type='exe';Architecture='x64';Channel='Insider';URI='https://example.test/insider.exe'}
        [pscustomobject]@{Version='99.0';Type='zip';Architecture='x64';Channel='Stable';URI='https://example.test/archive.zip'}
        [pscustomobject]@{Version='99.0';Type='msp';Architecture='x64';Channel='Stable';URI='https://example.test/update.msp'}
        [pscustomobject]@{Version='99.0';Type='dmg';Architecture='x64';Channel='Stable';URI='https://example.test/app.dmg'}
        [pscustomobject]@{Version='bad-version';Type='msi';Architecture='x64';Channel='Stable';URI='https://example.test/bad.msi'}
    )
}
$recipe=[pscustomobject]@{source='evergreen';evergreenName='MicrosoftVisualStudioCode';architecture='x64';filters=[pscustomobject]@{Channel='Stable'}}
$all=Get-FactoryRelease $recipe
$recipe.filters=[pscustomobject]@{Channel='Stable';Platform='win32-x64'}
$filtered=Get-FactoryRelease $recipe
$recipe.filters=[pscustomobject]@{Channel='Missing'}
$errorMessage=$null
try{[void](Get-FactoryRelease $recipe)}catch{$errorMessage=$_.Exception.Message}
$recipe.filters=[pscustomobject]@{Channel='Stable'}
$scenarios=@{}
foreach($mode in 'warn','warn-empty','fetch-partial','fetch-empty','mixed','throw','none','rejected'){
    $script:evergreenMode=$mode
    $outcome=@{}
    try{$outcome.uri=(Get-FactoryRelease $recipe).uri}catch{$outcome.message=$_.Exception.Message;$outcome.type=$_.Exception.GetType().Name;$outcome.code=$_.Exception.Data['FactoryCode'];$outcome.count=$_.Exception.Data['FactoryCandidateCount']}
    $scenarios[$mode]=$outcome
    $variants=@{}
    try{$variants.count=@((Get-FactoryVariants 'Fixture').items).Count}catch{$variants.message=$_.Exception.Message;$variants.type=$_.Exception.GetType().Name}
    $scenarios['variants-'+$mode]=$variants
}
# An MSIX/APPX Type filter runs a -match test; filters and architecture checks evaluated before it must still hold.
$script:evergreenMode='msix'
$msix=@{}
foreach($case in @(
    @{name='typeFirst';architecture='x64';filters=[pscustomobject][ordered]@{Type='msix';Release='Enterprise'}}
    @{name='releaseFirst';architecture='x64';filters=[pscustomobject][ordered]@{Release='Enterprise';Type='msix'}}
    @{name='arm64';architecture='arm64';filters=[pscustomobject][ordered]@{Release='Enterprise';Type='msix'}}
)){
    $msix[$case.name]=Get-FactoryRelease ([pscustomobject]@{source='evergreen';evergreenName='Fixture';architecture=$case.architecture;filters=$case.filters})
}
$script:evergreenMode='neutral'
$neutral=@{}
foreach($target in 'x86','x64','arm64'){
    try{$neutral[$target]=Get-FactoryRelease ([pscustomobject]@{source='evergreen';evergreenName='Fixture';architecture=$target;filters=[pscustomobject]@{}})}
    catch{$neutral[$target]=$_.Exception.Data['FactoryCode']}
}
@{all=$all;filtered=$filtered;emptyError=$errorMessage;scenarios=$scenarios;msix=$msix;neutral=$neutral} | ConvertTo-Json -Depth 15 -Compress
