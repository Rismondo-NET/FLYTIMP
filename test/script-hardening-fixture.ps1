param([string]$Workspace,[string]$Scratch,[string]$Case)
$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force}
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
. (Join-Path $Workspace 'powershell/Factory.Operations.ps1')
. (Join-Path $PSScriptRoot 'generated-script-assertions.ps1')
function Assert($Value,[string]$Message){if(-not $Value){throw $Message}}
function MustFail($Action,[string]$Pattern='.'){$message='';try{& $Action | Out-Null}catch{$message=$_.Exception.Message};Assert ($message -match $Pattern) ('Expected refusal '+$Pattern+'; received '+$message)}
$scratchRoot=[IO.Path]::GetFullPath($Scratch).TrimEnd('\');$tempRoot=[IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')+'\'
if(-not $scratchRoot.StartsWith($tempRoot,[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $scratchRoot -Leaf) -notlike 'factory-script-hardening-*'){throw 'Expected a dedicated fixture scratch folder under TEMP'}
try{
    switch($Case){
        'signers' {
            $rule=@{requireSignature=$true;signerPattern='*Google LLC*'};$release=@{sha256=('A'*64)}
            foreach($subject in @('CN=Google Tools Helper Ltd, O=Google Tools Helper Ltd','CN=NotGoogle Inc, O=NotGoogle Inc','CN=Wrong, O=Wrong, OU=Google LLC','CN=Wrong, O=Wrong, L=Google LLC','CN=Google LLC Helper, O=Google LLC',('CN="Wrong'+[char]10+'O=Google LLC", O=Wrong'),'CN=Google LLC + O=Wrong, O=Wrong')){
                MustFail {Test-FactoryInstallerTrust @{Status='Valid';SignerCertificate=@{Subject=$subject}} $rule $release} 'publisher mismatch'
            }
            $certificate=@{Subject='CN=Google LLC, O=Google LLC, C=US';Issuer='CN=Reviewed Issuer, O=Certificate Authority, C=US'}
            MustFail {Test-FactoryInstallerTrust @{Status='Valid';SignerCertificate=$certificate} $rule $release} 'publisher mismatch'
            $rule.signerPattern='CN=Google LLC, O=Google LLC'
            Test-FactoryInstallerTrust @{Status='Valid';SignerCertificate=$certificate} $rule $release
            $rule.signerIssuer=$certificate.Issuer;Test-FactoryInstallerTrust @{Status='Valid';SignerCertificate=$certificate} $rule $release
            $rule.signerIssuer='CN=Other Issuer, O=Certificate Authority, C=US';MustFail {Test-FactoryInstallerTrust @{Status='Valid';SignerCertificate=$certificate} $rule $release} 'publisher mismatch'
            Assert (Test-FactorySignerIdentity @{Subject='CN="Example, Inc.", O="Example, Inc.", C=US'} 'CN="Example, Inc.", O="Example, Inc."') 'X500 quoted commas did not round trip'
            MustFail {Test-FactoryInstallerTrust @{Status='Valid';SignerCertificate=$certificate} @{requireSignature=$true;signerPattern='*'} $release} 'wildcard signer'
            Test-FactoryInstallerTrust @{Status='NotSigned'} @{requireSignature=$false;signerPattern='*'} $release
            MustFail {Test-FactoryInstallerTrust @{Status='NotSigned'} @{requireSignature=$false;signerPattern='*'} @{sha256='not-a-sha256'}} 'SHA256'
        }
        'addresses' {
            foreach($value in @('0.0.0.0','10.0.0.1','127.1.2.3','169.254.0.1','172.16.0.1','172.31.255.255','192.168.1.1','100.64.0.0','100.127.255.255','198.18.0.0','198.19.255.255','224.0.0.0','239.255.255.255','240.0.0.0','255.255.255.255','192.0.2.1','198.51.100.1','203.0.113.1','::','::1','::ffff:127.0.0.1','0:0:0:0:0:ffff:7f00:1','::ffff:8.8.8.8','::127.0.0.1','fc00::1','fdff::1','fe80::1','febf::1','ff02::1','2001:db8::1','2001::1','2002:7f00:1::')){Assert (-not (Test-FactoryPublicAddress ([Net.IPAddress]::Parse($value)))) ('Reserved address accepted: '+$value)}
            foreach($value in @('8.8.8.8','1.1.1.1','100.63.255.255','100.128.0.0','172.15.255.255','172.32.0.0','198.17.255.255','198.20.0.0','223.255.255.255','2001:4860:4860::8888','2606:4700:4700::1111')){Assert (Test-FactoryPublicAddress ([Net.IPAddress]::Parse($value))) ('Public address rejected: '+$value)}
        }
        'uninstall' {
            $folder=Join-Path $Scratch 'Program Files\Vendor App';[void](New-Item -ItemType Directory -Path $folder -Force)
            $path=Join-Path $folder 'uninstall.exe';[IO.File]::WriteAllText($path,'inert executable fixture')
            $plain=Join-Path $Scratch 'remove.exe';[IO.File]::WriteAllText($plain,'inert executable fixture')
            foreach($command in @(('"'+$path+'" /S'),($path+' /S'),($plain+' /S'))){$parsed=Split-FactoryUninstallCommand $command;Assert ($parsed.arguments -ceq '/S' -and $parsed.file -in @($path,$plain)) 'Uninstall path or arguments changed'}
            $nested=Join-Path $Scratch 'short.exe directory';[void](New-Item -ItemType Directory -Path $nested);$long=Join-Path $nested 'remove.exe';[IO.File]::WriteAllText($long,'inert');[IO.File]::WriteAllText((Join-Path $Scratch 'short.exe'),'inert')
            Assert ((Split-FactoryUninstallCommand ($long+' /S')).file -ceq $long) 'Longest existing executable prefix was not selected'
            foreach($command in @((Join-Path $Scratch 'missing.exe /S'),('"'+(Join-Path $Scratch 'missing.exe')+'" /S'),'remove.exe /S','.\remove.exe /S','"remove.exe" /S','\\host\share\remove.exe /S')){MustFail {Split-FactoryUninstallCommand $command} 'absolute local|does not exist'}
            function Get-ItemProperty {param($LiteralPath,$ErrorAction) @{QuietUninstallString=($path+' /S')}}
            function Start-ADTProcess {param($FilePath,$ArgumentList) $script:called=@{file=$FilePath;arguments=$ArgumentList}}
            $generated=Get-FactoryUninstallCommand @{uninstallRegistryKey='SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\Fixture';uninstallArgs='/extra'}
            [void](Get-FixtureScriptAst $generated);& ([scriptblock]::Create($generated));Assert ($script:called.file -ceq $path -and $script:called.arguments -ceq '/S /extra') 'Registry uninstall did not use the shared parser'
        }
        'unversioned' {
            $file=Join-Path $Scratch 'unversioned.exe';Add-Type -TypeDefinition 'public class UnversionedFixture { public static void Main() {} }' -OutputAssembly $file -OutputType ConsoleApplication
            $info=[Diagnostics.FileVersionInfo]::GetVersionInfo($file);Assert ($info.FileMajorPart -eq 0 -and $info.FileMinorPart -eq 0) 'Fixture unexpectedly has version metadata'
            $query=Get-FactoryVersionQuery @{detectionPath=$Scratch;detectionFile='unversioned.exe'} $null;$rules=New-FactoryVersionRules $query '1.0'
            foreach($kind in @('detection','requirement')){$path=Join-Path $Scratch ($kind+'.ps1');Set-Content -LiteralPath $path -Value $rules[$kind] -Encoding UTF8
                $output=& (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $path -Explain
                Assert (($output -join ' ') -match 'no usable version resource \(0.0.0.0\)') 'Explain omitted the unversioned executable reason'
                if($kind -eq 'detection'){Assert ($LASTEXITCODE -eq 1) 'Unversioned executable was detected'}else{Assert ($LASTEXITCODE -eq 0 -and $output[-1] -eq 'False') 'Unversioned executable was offered an update'}
            }
        }
        'markers' {
            $template=Get-Content -LiteralPath (Join-Path $Workspace 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Raw
            $recipe=@{runningApp=@{enabled=$true;language='en'}}
            foreach($marker in @("    # Default is 'Install'.",'    $adtSession = Open-ADTSession @adtSession @iadtParams -PassThru')){MustFail {Set-FactoryRunningAppPolicy ($template.Replace($marker,'')) $recipe $Scratch} 'placeholder missing'}
            $custom=[pscustomobject]@{name='Fixture';architecture='x64';installScript="Write-Output 'install'";uninstallScript="Write-Output 'uninstall'"}
            $script=Set-FactoryCustomization $template $custom @{version='1.0'} $Scratch
            Assert (-not $script.Contains('## <Perform Installation tasks here>') -and -not $script.Contains('## <Perform Uninstallation tasks here>')) 'Custom scripts did not consume their markers'
            MustFail {Set-FactoryCustomization ($template.Replace('## <Perform Installation tasks here>','')) $custom @{version='1.0'} $Scratch} 'placeholder missing'
        }
        'runtime' {
            # Evergreen definitions are not pinned: discovery runs the installed upstream definitions and catalogue sync updates them.
            $script:appCalls=0;function Import-FactoryModule {} function Get-EvergreenApp {$script:appCalls++;@{URI='https://example.invalid/app.exe';Version='1.0';Type='exe';Architecture='x64'}}
            [void](Get-FactoryVariants 'Fixture');Assert ($script:appCalls -eq 1) 'Evergreen discovery was not called'
            $sync=${function:Sync-FactoryCatalogue}.ToString()
            Assert ($sync.Contains('Update-FactoryEvergreenApps') -and $sync.Contains('evergreenError')) 'Catalogue sync must update Evergreen definitions through a staged copy and report a failed update'
            Assert (-not (Get-Command Assert-FactoryEvergreenApps -ErrorAction SilentlyContinue)) 'The Evergreen definition pin must be gone'
        }
        'initialize' {
            $source=Join-Path $Scratch 'powershell';$runtime=Join-Path $Scratch 'runtime';$apps=Join-Path $runtime 'EvergreenApps'
            foreach($folder in @($source,(Join-Path $runtime 'Modules/Evergreen/2608.2847.0'),(Join-Path $runtime 'Modules/IntuneWin32App/1.5.0'),(Join-Path $runtime 'PSADT'))){[void](New-Item -ItemType Directory -Path $folder -Force)}
            foreach($file in @('Initialize-Runtime.ps1','RuntimeIntegrity.ps1','SignerTrust.ps1')){Copy-Item -LiteralPath (Join-Path $Workspace ('powershell/'+$file)) -Destination $source}
            @{evergreen='2608.2847.0';modules=@();contentPrep=@{url='https://fixture.invalid/tool';sha256='3321675705932e37c55c0ba4b0870788177e3f5670b9d7ea7a3206e287dd5ead'}} | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $source 'runtime-lock.json') -Encoding UTF8
            Copy-Item -LiteralPath (Join-Path $Workspace 'runtime/PSADT-4.1.8.zip') -Destination $runtime
            [IO.File]::WriteAllText((Join-Path $runtime 'PSADT/Invoke-AppDeployToolkit.exe'),'inert');[IO.File]::WriteAllText((Join-Path $runtime 'IntuneWinAppUtil.exe'),'inert')
            # 0.37.0 left these beside the definitions; initialization removes them.
            [IO.File]::WriteAllText((Join-Path $runtime 'EvergreenApps.verification.json'),'{}');[IO.File]::WriteAllText((Join-Path $runtime 'EvergreenApps-v26.09.17.117.zip'),'old pin')
            function Get-PackageProvider {@{Version=[version]'2.8.5.201'}}
            function Get-AuthenticodeSignature {@{Status='Valid';SignerCertificate=@{Subject='CN=Microsoft Corporation'}}}
            function Invoke-WebRequest {throw 'Fixture refuses network access'}
            function Save-Module {throw 'Fixture refuses module downloads'}
            function Import-Module {}
            $fixtureState=@{updates=0;mode='current';version='26.09.27.121';unstaged=$false}
            function Write-FixtureDefinitions([string]$Target,[string]$Version,[switch]$WrongHash){
                foreach($folder in @('Apps','Manifests')){[void](New-Item -ItemType Directory -Path (Join-Path $Target $folder) -Force)}
                [IO.File]::WriteAllText((Join-Path $Target 'Apps/Get-Fixture.ps1'),('fixture '+$Version));[IO.File]::WriteAllText((Join-Path $Target 'Manifests/Fixture.json'),('{"version":"'+$Version+'"}'))
                @(foreach($file in @('Apps/Get-Fixture.ps1','Manifests/Fixture.json')){[pscustomobject]@{file_path=$file;sha256=$(if($WrongHash){'0'*64}else{(Get-FileHash -LiteralPath (Join-Path $Target $file)).Hash.ToLowerInvariant()})}}) | Export-Csv -LiteralPath (Join-Path $Target 'sha256_hashes.csv') -NoTypeInformation
                Set-Content -LiteralPath (Join-Path $Target '.evergreen_version') -Value $Version -Encoding UTF8
            }
            function Update-Evergreen {
                $fixtureState.updates++;$target=$env:EVERGREEN_APPS_PATH
                if((Split-Path $target -Leaf) -notlike 'EvergreenApps-stage-*'){$fixtureState.unstaged=$true}
                switch($fixtureState.mode){
                    'offline'{throw 'Fixture upstream unavailable'}
                    # Update-Evergreen removes Apps and Manifests before it moves the new release in; a failed move leaves neither.
                    'partial'{Remove-Item -LiteralPath (Join-Path $target 'Apps'),(Join-Path $target 'Manifests') -Recurse -Force;throw 'Fixture could not move the new definitions'}
                    'mismatch'{Write-FixtureDefinitions $target $fixtureState.version -WrongHash}
                    default{Write-FixtureDefinitions $target $fixtureState.version}
                }
            }
            function Get-FixtureVersion {(Get-Content -LiteralPath (Join-Path $apps '.evergreen_version') -Raw).Trim()}
            function Assert-FixtureUnstaged {Assert (-not @(Get-ChildItem -LiteralPath $runtime -Directory | Where-Object {$_.Name -like 'EvergreenApps-*'}).Count) 'A staged Evergreen copy was left behind'}
            $initializer=Join-Path $source 'Initialize-Runtime.ps1'
            [void](New-Item -ItemType Directory -Path (Join-Path $runtime 'EvergreenApps-stage-interrupted') -Force)
            & $initializer -Root $Scratch | Out-Null
            Assert ($fixtureState.updates -eq 1) 'Initialization did not update Evergreen definitions';Assert (Test-FactoryEvergreenApps $apps) 'Latest definitions were not installed'
            $lock=Get-Content (Join-Path $runtime 'runtime-lock.json') -Raw | ConvertFrom-Json;Assert ($lock.evergreenApps -eq '26.09.27.121') 'Initialized runtime did not record the installed definitions'
            Assert (-not (Test-Path -LiteralPath (Join-Path $runtime 'EvergreenApps.verification.json')) -and -not (Test-Path -LiteralPath (Join-Path $runtime 'EvergreenApps-v26.09.17.117.zip'))) 'Pin leftovers were not removed'
            Assert-FixtureUnstaged
            # Updaters from 0.37.0 still pass the old switches; they must not break an update.
            & $initializer -Root $Scratch -RefreshEvergreenApps -EvergreenBackupPath (Join-Path $Scratch 'unused') | Out-Null;Assert ($fixtureState.updates -eq 2) 'Compatibility switches stopped the definition update'
            # An unreachable upstream, a replacement that fails after deleting the old folders and a release that fails its hash list all keep the installed definitions.
            $fixtureState.version='26.09.28.122'
            foreach($mode in @('offline','partial','mismatch')){
                $fixtureState.mode=$mode;& $initializer -Root $Scratch 3>$null | Out-Null
                Assert ((Test-FactoryEvergreenApps $apps) -and (Get-FixtureVersion) -eq '26.09.27.121') ('A failed update changed the installed definitions: '+$mode);Assert-FixtureUnstaged
            }
            $fixtureState.mode='current';& $initializer -Root $Scratch | Out-Null
            Assert ((Test-FactoryEvergreenApps $apps) -and (Get-FixtureVersion) -eq '26.09.28.122') 'A verified newer release was not installed';Assert-FixtureUnstaged
            # Damaged definitions are replaced by a full download; initialization fails while none can be verified.
            [IO.File]::WriteAllText((Join-Path $apps 'Apps/Get-Fixture.ps1'),'tampered')
            $fixtureState.mode='offline';MustFail {& $initializer -Root $Scratch} 'No verified Evergreen definitions'
            $fixtureState.mode='current';& $initializer -Root $Scratch | Out-Null;Assert (Test-FactoryEvergreenApps $apps) 'Damaged definitions were not replaced'
            Remove-Item -LiteralPath $apps -Recurse -Force;$fixtureState.mode='offline';MustFail {& $initializer -Root $Scratch} 'Fixture upstream unavailable';$fixtureState.mode='current'
            Assert (-not $fixtureState.unstaged) 'Update-Evergreen ran against the installed definitions'
            # Evergreen reads only Apps and Manifests, so other hash-list entries do not block definitions; unsafe entries do.
            $fixtureState.mode='current';& $initializer -Root $Scratch | Out-Null
            $list=Join-Path $apps 'sha256_hashes.csv';$original=[IO.File]::ReadAllText($list);$hash=(Get-FileHash -LiteralPath (Join-Path $apps 'Apps/Get-Fixture.ps1')).Hash
            [IO.File]::WriteAllText($list,$original+'"README.md","'+('0'*64)+'"'+"`r`n");Assert (Test-FactoryEvergreenApps $apps) 'An entry outside Apps and Manifests blocked the definitions'
            [IO.File]::WriteAllText($list,$original+'"Apps/../Apps/Get-Fixture.ps1","'+$hash+'"'+"`r`n");Assert (-not (Test-FactoryEvergreenApps $apps)) 'An unsafe hash-list entry was accepted'
            [IO.File]::WriteAllText($list,$original)
            [IO.File]::WriteAllText((Join-Path $runtime 'IntuneWinAppUtil.exe'),'unreviewed signed bytes');MustFail {& $initializer -Root $Scratch} 'Fixture refuses network';[IO.File]::WriteAllText((Join-Path $runtime 'IntuneWinAppUtil.exe'),'inert')
        }
        'generators' {
            $template=Get-Content -LiteralPath (Join-Path $Workspace 'runtime/PSADT/Invoke-AppDeployToolkit.ps1') -Raw
            $uploaded=Join-Path $Scratch '0.ps1';[IO.File]::WriteAllText($uploaded,"Write-Output 'trusted source script'")
            $upload=@{storageName='0.ps1';path='entry.ps1';sha256=(Get-FileHash $uploaded).Hash;size=(Get-Item $uploaded).Length}
            $values=@('Ordinary Vendor');foreach($quote in @(0x2018,0x2019,0x201A,0x201B)){$values+=('Name'+[char]$quote+'; Write-Output INJECTED; '+[char]$quote+'$(Write-Output EXPANDED)`;tail')}
            $expected=@{};$index=0
            foreach($value in $values){
                $recipe=[pscustomobject]@{name=$value;publisher=$value;architecture='x64';uninstallMode='automatic';uninstallArgs=$value;installScript="Write-Output 'trusted custom script'";runningApp=@{enabled=$true;language='en';processes=@(@{name=$value;description=$value})}}
                $release=@{version='2.0';installerType=$value;appsAndFeaturesEntries=@(@{DisplayName=$value;Publisher=$value;ProductCode=$value})}
                function Get-FactoryRegisteredProductData {param($Identities) [pscustomobject]@{registryKey=$value;executables=@($value);versionSource=$value}}
                $query=Get-FactoryVersionQuery $recipe $null $release
                $patch=Get-FactoryPatchQuery $recipe @{targets=@(@{productCode=$value;targetVersion='1.0';updatedVersion='2.0';comparison=$value;filter=$value;validate=$true})}
                $msix=Get-FactoryMsixCommands @{name=$value;publisher=$value;publisherId=$value;architecture='x64';version='2.0'} ($value+'.msix')
                $updater=Set-FactoryUpdaterControl $template $recipe $release @{registry=@(@{key=('HKLM\SOFTWARE\'+$value);name=$value;kind='String';value=$value})}
                $shortcut=Set-FactoryDesktopShortcutHooks $template @{method='cleanup';targets=@(('C:\'+$value+'.exe'))} $Scratch
                $running=Set-FactoryRunningAppPolicy $template $recipe $Scratch
                $custom=Set-FactoryCustomization $template $recipe $release $Scratch
                $scripts=@{query=$query;automatic=(New-FactoryAutomaticUninstall $recipe $release);patch=$patch;msixInstall=$msix.install;msixUninstall=$msix.uninstall;msixDetect=$msix.rules.detection;msixRequire=$msix.rules.requirement;updater=$updater;shortcut=$shortcut;running=$running;custom=$custom;context=(Get-FactoryScriptContext $recipe $release);msiCleanup=(Get-FactorySystemProfileMsiCleanup @{ProductCode=$value;UpgradeCode=$value})}
                $recipe.runningApp.language=$value;$branding=Set-FactoryPsadtBranding @{psadtBranding=@{dialogStyle='Fluent';accentColor='#123ABC'}} $recipe $Scratch
                $scripts.branding='@{ '+$branding.assetsConfig+'; '+$branding.uiConfig+' }'
                $upload.path=$value+'.ps1';$sourcePlan=Copy-FactoryCustomSource @{root=$Scratch;files=@($upload);mode='script';entryPoints=@{install=$upload.path;uninstall=$upload.path;repair=$upload.path}} $Scratch
                foreach($phase in @('install','uninstall','repair')){$scripts['source-'+$phase]=$sourcePlan.commands[$phase]}
                $recipe | Add-Member detectionMode 'custom' -Force;$recipe | Add-Member detectionScript "Write-Output 'trusted detection'" -Force;$recipe | Add-Member requirementScript "Write-Output 'True'" -Force
                $customRules=New-FactoryDetectionRules $recipe $release $null;$scripts.customDetect=$customRules.detection;$scripts.customRequire=$customRules.requirement
                $asts=@{}
                foreach($kind in $scripts.Keys){
                    if($index -eq 0){$expected[$kind]=$scripts[$kind]}
                    try{$asts[$kind]=Assert-FixtureCommandShape $scripts[$kind] $expected[$kind]}
                    catch{throw "Generated $kind input $index failed: $($_.Exception.Message)"}
                }
                $products=Get-FixtureAssignmentValue $asts.query 'FactoryRegisteredProducts';Assert ($products[0].registryKey -ceq $value -and $products[0].executables[0] -ceq $value) 'Registered product JSON changed'
                $targets=Get-FixtureAssignmentValue $asts.patch 'factoryTargets';Assert ($targets[0].productCode -ceq $value -and $targets[0].comparison -ceq $value) 'Patch JSON changed'
                $policy=Get-FixtureAssignmentValue $asts.running 'FactoryRunningAppPolicy';Assert ($policy.processes[0].name -ceq $value -and $policy.processes[0].description -ceq $value) 'Running app JSON changed'
                $script:updaterCalls=@()
                $updaterCommands=@($asts.updater.FindAll({param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Invoke-FactoryUpdaterRegistry'},$true))
                Assert ($updaterCommands.Count -eq 2) 'Expected updater install and removal hooks'
                & {
                    function Invoke-FactoryUpdaterRegistry {param($Configuration,[switch]$Remove) $script:updaterCalls+=@{configuration=$Configuration;remove=[bool]$Remove}}
                    foreach($command in $updaterCommands){& ([scriptblock]::Create($command.Extent.Text))}
                }
                Assert ($script:updaterCalls.Count -eq 2 -and -not $script:updaterCalls[0].remove -and $script:updaterCalls[1].remove) 'Updater hook modes changed'
                foreach($call in $script:updaterCalls){
                    $configuration=$call.configuration;$action=$configuration.actions[0]
                    Assert ($configuration.id -cmatch '^[0-9A-F]{64}$' -and $configuration.version -ceq '2.0') 'Updater policy binding changed'
                    Assert ($configuration.actions.Count -eq 1 -and $action.kind -ceq 'String' -and $action.name -ceq $value -and $action.value -ceq $value -and $action.key -ceq ('HKLM\SOFTWARE\'+$value)) 'Updater JSON changed'
                }
                Assert ($script:updaterCalls[0].configuration.id -ceq $script:updaterCalls[1].configuration.id) 'Updater hooks use different policy identities'
                function Remove-FactoryCreatedDesktopShortcuts {param($Snapshot,$Targets) Assert ($Targets[0] -ceq ('C:\'+$value+'.exe')) 'Shortcut targets changed'}
                foreach($command in $asts.shortcut.FindAll({param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Remove-FactoryCreatedDesktopShortcuts'},$true)){& ([scriptblock]::Create($command.Extent.Text))}
                $index++
            }
        }
        default {throw 'Unknown fixture case'}
    }
    Write-Output ('SCRIPT_HARDENING_PASSED:'+ $Case)
}finally{if(Test-Path -LiteralPath $scratchRoot){Remove-Item -LiteralPath $scratchRoot -Recurse -Force}}
