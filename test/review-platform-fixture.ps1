param($Root,$Scratch,$Case)
$ErrorActionPreference='Stop'
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility') -Force
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Management') -Force
. (Join-Path $Root 'powershell/Platform-UpdateSupport.ps1')
. (Join-Path $Root 'powershell/RuntimeIntegrity.ps1')
function Assert($Value,$Message){if(-not $Value){throw $Message}}
function Refuses($Work,$Pattern){$refused=$false;try{& $Work}catch{if($_ -notmatch $Pattern){throw};$refused=$true};Assert $refused ('Expected refusal: '+$Pattern)}
function Put($Path,$Text){New-Item -ItemType Directory -Path (Split-Path $Path -Parent) -Force|Out-Null;[IO.File]::WriteAllText($Path,$Text)}
switch($Case){
    'acl'{
        $script:Sid='S-1-5-18';$script:Owner='S-1-5-18';$script:Rights='FullControl'
        function Get-Acl {param($LiteralPath) [pscustomobject]@{Owner=$script:Owner;Access=@([pscustomobject]@{IdentityReference=[Security.Principal.SecurityIdentifier]$script:Sid;FileSystemRights=[Security.AccessControl.FileSystemRights]$script:Rights;AccessControlType='Allow'})}}
        Assert-FlytimpStageAcl $Scratch
        $script:Sid='S-1-5-32-545';Refuses {Assert-FlytimpStageAcl $Scratch} 'writable'
        $script:Rights='ReadAndExecute';Assert-FlytimpStageAcl $Scratch
        $script:Owner='S-1-5-32-545';Refuses {Assert-FlytimpStageAcl $Scratch} 'owner'
        Put (Join-Path $Scratch 'release-manifest.json') '{"version":"2.0.0"}'
        Refuses {Assert-FlytimpUpgrade $Scratch '1.9.0'} 'newer';Refuses {Assert-FlytimpUpgrade $Scratch '2.0.0'} 'newer'
        Assert-FlytimpUpgrade $Scratch '2.0.1';Assert-FlytimpUpgrade $Scratch '1.9.0' -AllowDowngrade
    }
    'modules'{
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $module=Join-Path $Scratch 'module';Put (Join-Path $module 'Fixture.psm1') 'reviewed source'
        $archive=Join-Path $Scratch 'module.nupkg';[IO.Compression.ZipFile]::CreateFromDirectory($module,$archive);$hash=(Get-FileHash $archive).Hash
        Assert-FactoryModulePackage $module $archive $hash
        Put (Join-Path $module 'Fixture.psm1') 'modified source';Refuses {Assert-FactoryModulePackage $module $archive $hash} 'differs'
        Put (Join-Path $module 'Fixture.psm1') 'reviewed source';Put (Join-Path $module 'extra.ps1') 'unexpected';Refuses {Assert-FactoryModulePackage $module $archive $hash} 'extra file'
        [IO.File]::AppendAllText($archive,'tampered');Refuses {Assert-FactoryModulePackage $module $archive $hash} 'checksum'
    }
    'private'{
        $private=Join-Path $Scratch 'private';$backup=Join-Path $Scratch 'backup';$legacy=Join-Path $private 'https-renewal-old/https.pfx'
        Put $legacy 'current legacy key';Put (Join-Path $private 'https-renewal-old/previous-server.json') 'retired passphrase'
        Put (Join-Path $private 'server.json') (@{pfx=$legacy}|ConvertTo-Json);Put (Join-Path $private 'nested/original.txt') 'original';Put (Join-Path $private 'platform-updates/operation/state.json') 'keep evidence'
        Copy-FlytimpPrivate $private $backup
        Assert (Test-Path (Join-Path $backup 'https-renewal-old/https.pfx')) 'Active legacy HTTPS key lost from backup'
        Assert (-not(Test-Path (Join-Path $backup 'https-renewal-old/previous-server.json'))) 'Retired key configuration backed up'
        Put (Join-Path $private 'nested/extra.txt') 'new';Put (Join-Path $private 'nested/original.txt') 'changed';Copy-FlytimpPrivate $backup $private -Restore
        Assert ((Get-Content (Join-Path $private 'nested/original.txt') -Raw) -eq 'original') 'Private rollback failed'
        Assert (-not(Test-Path (Join-Path $private 'nested/extra.txt'))) 'Private rollback retained new nested file'
        Assert (Test-Path (Join-Path $private 'platform-updates/operation/state.json')) 'Update evidence lost'
        $active=Join-Path $private 'https-current-new.pfx';Put $active 'new key';Put (Join-Path $private 'https.pfx') 'old key';Remove-FlytimpRetiredHttps $private $active
        Assert (Test-Path $active) 'Active key removed';Assert (-not(Test-Path $legacy)) 'Legacy key retained';Assert (-not(Test-Path (Join-Path $private 'https.pfx'))) 'Superseded key retained'
    }
    'recovery'{
        foreach($mode in @('old-verifier-rollback','accepted','mixed','legacy-no-monitor','direct','prebackup','missing','stale','interrupted-rollback','runtime-rollback','runtime-no-snapshot','missing-wrong-version','missing-damaged','restart-error','startup-timeout')){
            $damaged=$mode -in @('mixed','old-verifier-rollback');$prebackup=$mode -in @('prebackup','missing','stale')
            $installed=Join-Path $Scratch ('installed-'+$mode);$backup=Join-Path $installed 'data/backups/before';$stage=Join-Path $installed 'data/private/platform-updates/stage';$operation='11111111-1111-4111-8111-111111111111'
            $statePath=Join-Path $installed ('data/private/platform-updates/'+$operation+'/state.json')
            Put $statePath (@{operationId=$operation;phase='installing'}|ConvertTo-Json)
            Put (Join-Path $installed 'data/private/server.json') '{"port":54321}'
            Put (Join-Path $backup 'private/server.json') '{"port":54321}';Put (Join-Path $backup 'factory.sqlite') 'database snapshot'
            Put (Join-Path $installed 'public/index.html') 'new';Put (Join-Path $backup 'public/index.html') 'old'
            Put (Join-Path $installed 'tools/verify-release-assets.mjs') 'process.exit(0)'
            # Releases before the maintenance listener read only config.port, ignoring a private-port argument.
            $legacyVerifier=@'
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [root, version] = process.argv.slice(2);
const config = JSON.parse(readFileSync(join(root, 'data/private/server.json'), 'utf8'));
const monitor = join(root, 'data/private/platform-updates/11111111-1111-4111-8111-111111111111/monitor-running');
if (config.port === 54321 && existsSync(monitor)) throw Error('Legacy verifier contacted the maintenance listener instead of private validation');
writeFileSync(join(root, 'legacy-verifier-used.json'), JSON.stringify({ version, port: config.port }));
'@
            Put (Join-Path $backup 'tools/verify-release-assets.mjs') $legacyVerifier
            $new=@{version='2.0.0';files=@(@{path='public/index.html';sha256=(Get-FileHash (Join-Path $installed 'public/index.html')).Hash},@{path='tools/verify-release-assets.mjs';sha256=(Get-FileHash (Join-Path $installed 'tools/verify-release-assets.mjs')).Hash})}
            $old=@{version=$(if($mode -eq 'old-verifier-rollback'){'0.41.3'}else{'1.0.0'});files=@(@{path='public/index.html';sha256=(Get-FileHash (Join-Path $backup 'public/index.html')).Hash},@{path='tools/verify-release-assets.mjs';sha256=(Get-FileHash (Join-Path $backup 'tools/verify-release-assets.mjs')).Hash})}
            Put (Join-Path $installed 'release-manifest.json') ($new|ConvertTo-Json -Depth 5);Put (Join-Path $stage 'release-manifest.json') ($new|ConvertTo-Json -Depth 5);Put (Join-Path $backup 'release-manifest.json') ($old|ConvertTo-Json -Depth 5)
            if($mode -notlike 'missing*'){Put (Join-Path $installed 'data/update-in-progress.json') (@{operationId=$operation;version='2.0.0';backup=$backup;stage=$stage}|ConvertTo-Json)}
            Put (Join-Path (Split-Path $statePath -Parent) 'request.json') (@{operationId=$operation;version='2.0.0';release=@{version='3.0.0'}}|ConvertTo-Json)
            Put (Join-Path (Split-Path $statePath -Parent) 'runner/tools/platform-update-monitor.mjs') "import{existsSync,unlinkSync}from'node:fs';import{dirname,join}from'node:path';const flag=join(dirname(process.argv[3]),'monitor-running');if(process.argv[2]==='check')console.log(JSON.stringify({running:existsSync(flag)}));else if(process.argv[2]==='stop'){if(existsSync(flag))unlinkSync(flag)}else throw Error('Unexpected monitor action');"
            if($mode -eq 'legacy-no-monitor'){Remove-Item -LiteralPath (Join-Path (Split-Path $statePath -Parent) 'runner/tools/platform-update-monitor.mjs')}
            if($mode -eq 'prebackup'){Put (Join-Path $installed 'data/update-in-progress.json') (@{operationId=$operation;version='3.0.0';previousVersion='2.0.0';backup=$null;stage=$stage}|ConvertTo-Json)}
            if($mode -eq 'stale'){Put (Join-Path $installed 'data/update-in-progress.json') (@{operationId='22222222-2222-4222-8222-222222222222';version='2.0.0';previousVersion='1.0.0';backup=$backup;stage=$stage}|ConvertTo-Json)}
            if($damaged){Put (Join-Path $installed 'public/index.html') 'partial copy'}
            if($mode -eq 'missing-wrong-version'){Put (Join-Path (Split-Path $statePath -Parent) 'request.json') (@{operationId=$operation;version='1.0.0';release=@{version='3.0.0'}}|ConvertTo-Json)}
            if($mode -eq 'missing-damaged'){Put (Join-Path $installed 'public/index.html') 'unverified installation'}
            # The updater initializes the runtime after it replaces the files, so recovery cannot trust what an interruption left there.
            Put (Join-Path $installed 'runtime/tool.txt') 'interrupted runtime';Put (Join-Path $installed 'runtime/node-v22/node.exe') 'node'
            Put (Join-Path $backup 'runtime/tool.txt') 'previous runtime';if($mode -ne 'runtime-no-snapshot'){Put (Join-Path $backup 'runtime-snapshot.json') '{"complete":true}'}
            Put (Join-Path $installed 'powershell/Initialize-Runtime.ps1') ('param([string]$Root)'+"`n"+'if($global:ReviewRuntimeFails){throw ''Fixture runtime download failed''};$global:ReviewInitialized=Get-Content -LiteralPath (Join-Path $Root ''runtime/tool.txt'') -Raw')
            if($mode -eq 'interrupted-rollback'){Put (Join-Path $installed 'public/index.html') 'old';Put (Join-Path $installed 'tools/verify-release-assets.mjs') $legacyVerifier;Put (Join-Path $installed 'release-manifest.json') ($old|ConvertTo-Json -Depth 5)}
            $global:ReviewRuntimeFails=$mode -like 'runtime-*';$global:ReviewInitialized=$null
            $scripts=if($mode -eq 'direct'){Join-Path $installed 'powershell'}else{Join-Path (Split-Path $statePath -Parent) 'runner/powershell'};New-Item -ItemType Directory -Path $scripts -Force|Out-Null
            foreach($name in @('Platform-Identity.ps1','Platform-UpdateSupport.ps1')){Copy-Item (Join-Path $Root ('powershell/'+$name)) $scripts -Force}
            $recovery=Join-Path $scripts 'Recover-PlatformUpdate.ps1';Put $recovery ((Get-Content (Join-Path $Root 'powershell/Recover-PlatformUpdate.ps1') -Raw).Replace('#requires -RunAsAdministrator',''))
            $preservedVerifier=Join-Path (Split-Path $scripts -Parent) 'tools/verify-release-assets.mjs'
            Put $preservedVerifier @'
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [root, version, privatePort] = process.argv.slice(2);
const config = JSON.parse(readFileSync(join(root, 'data/private/server.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(join(root, 'release-manifest.json'), 'utf8'));
const port = Number(privatePort);
if (!Number.isInteger(port) || port <= 0 || port > 65535 || port === config.port) throw Error('Private validation port missing');
if (manifest.version !== version) throw Error('Recovery validation version mismatch');
writeFileSync(join(root, 'recovery-asset-verifier.json'), JSON.stringify({ version, port }));
'@
            if($mode -eq 'direct'){$new.files[1].sha256=(Get-FileHash $preservedVerifier).Hash;Put (Join-Path $installed 'release-manifest.json') ($new|ConvertTo-Json -Depth 5);Put (Join-Path $stage 'release-manifest.json') ($new|ConvertTo-Json -Depth 5)}
            $global:ReviewEnabled=$false;$global:ReviewStarted=$false;$global:ReviewListening=$false;$global:ReviewInstall=$installed;$global:ReviewValidationPort=$null;$global:ReviewMode=$mode
            $global:ReviewMonitorFlag=Join-Path (Split-Path $statePath -Parent) 'monitor-running'
            $global:ReviewMonitorTask=$null
            function Get-ScheduledTask {param($TaskName,$TaskPath,$ErrorAction) if($TaskName -like 'FLYTIMP-UpdateMonitor-*'){if($global:ReviewMonitorTask){$global:ReviewMonitorTask.State=$(if(Test-Path -LiteralPath $global:ReviewMonitorFlag){'Running'}else{'Ready'})};return $global:ReviewMonitorTask};if($TaskName -in @('FLYTIMP-PlatformUpdate','PackageFactoryConsole')){return};[pscustomobject]@{Actions=[pscustomobject]@{Execute=(Get-Command node.exe).Source;WorkingDirectory=$global:ReviewInstall}}}
            function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory) [pscustomobject]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory}}
            function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel) [pscustomobject]@{UserId=$UserId;LogonType=$LogonType;RunLevel=$RunLevel}}
            function New-ScheduledTaskSettingsSet {param($ExecutionTimeLimit,$MultipleInstances,[switch]$Hidden) [pscustomobject]@{ExecutionTimeLimit=$ExecutionTimeLimit;MultipleInstances=$MultipleInstances;Hidden=[bool]$Hidden}}
            function Register-ScheduledTask {param($TaskName,$TaskPath,$Action,$Principal,$Settings,$Description) Assert ($TaskName -like 'FLYTIMP-UpdateMonitor-*' -and $TaskPath -eq '\' -and $Principal.UserId -eq 'SYSTEM' -and $Principal.LogonType -eq 'ServiceAccount' -and $Principal.RunLevel -eq 'Highest' -and $Settings.Hidden -and $Settings.ExecutionTimeLimit -eq [TimeSpan]::Zero -and $Settings.MultipleInstances -eq 'IgnoreNew') 'Invalid independent monitor task';Assert (-not $global:ReviewMonitorTask) 'Monitor task overwritten';$global:ReviewMonitorTask=[pscustomobject]@{Actions=@($Action);Principal=$Principal;TaskPath=$TaskPath;State='Ready'}}
            function Unregister-ScheduledTask {param($TaskName,$TaskPath,[switch]$Confirm) Assert ($TaskName -like 'FLYTIMP-UpdateMonitor-*' -and $TaskPath -eq '\' -and -not(Test-Path -LiteralPath $global:ReviewMonitorFlag)) 'Unsafe monitor task cleanup';$global:ReviewMonitorTask=$null}
            function Disable-ScheduledTask {param($TaskName) $global:ReviewEnabled=$false}
            function Stop-ScheduledTask {param($TaskName) $global:ReviewListening=$false}
            function Enable-ScheduledTask {param($TaskName,$TaskPath) if($TaskName -like 'FLYTIMP-UpdateMonitor-*'){return};$global:ReviewEnabled=$true}
            function Start-ScheduledTask {param($TaskName,$TaskPath) if($TaskName -like 'FLYTIMP-UpdateMonitor-*'){Assert (-not $global:ReviewListening) 'Monitor started over the main console';Assert ($global:ReviewMonitorTask.Actions[0].Execute -eq (Get-Command node.exe).Source -and $global:ReviewMonitorTask.Actions[0].WorkingDirectory -eq $global:ReviewInstall -and $global:ReviewMonitorTask.Actions[0].Arguments -like '*runner*platform-update-monitor.mjs*serve*request.json*') 'Monitor task does not use preserved entry point';Put $global:ReviewMonitorFlag 'yes';return};Assert (-not(Test-Path -LiteralPath $global:ReviewMonitorFlag)) 'Monitor occupied the production port during startup';Assert (-not $global:ReviewValidationPort) 'Validation process remained running';if($global:ReviewMode -eq 'restart-error'){throw 'Fixture recovery restart failed'};if($global:ReviewMode -eq 'startup-timeout'){return};$global:ReviewStarted=$true;$global:ReviewListening=$true}
            function Start-Process {
                param($FilePath,$ArgumentList,$WorkingDirectory,$WindowStyle,[switch]$PassThru)
                Assert ($WindowStyle -eq 'Hidden') 'Process window was visible'
                if($ArgumentList -like '*platform-update-monitor.mjs*'){throw 'Monitor must not be a descendant of the recovery task'}
                Assert ($env:FACTORY_DISABLE_WORKER -eq '1' -and $env:HOST -eq '127.0.0.1' -and $env:PORT -and $env:PORT -ne '54321') 'Recovery validation was exposed on the production port'
                if($global:ReviewMode -ne 'legacy-no-monitor'){Assert (Test-Path -LiteralPath $global:ReviewMonitorFlag) 'Recovery monitor disappeared during validation'}
                $global:ReviewValidationPort=[int]$env:PORT;[pscustomobject]@{Id=456;HasExited=$false}
            }
            function Stop-Process {param($InputObject,[switch]$Force,$ErrorAction) Assert ($InputObject.Id -eq 456) 'Stopped a process other than private validation';$global:ReviewValidationPort=$null}
            function Get-NetTCPConnection {param($LocalPort,$State,$ErrorAction) if(($LocalPort -eq 54321 -and ($global:ReviewListening -or (Test-Path -LiteralPath $global:ReviewMonitorFlag))) -or ($global:ReviewValidationPort -and $LocalPort -eq $global:ReviewValidationPort)){[pscustomobject]@{State='Listen'}}}
            function Start-Sleep {param($Seconds,$Milliseconds)}
            if($mode -like 'missing-*'){Refuses {& $recovery -Root $installed -OperationId $operation} 'intact installation';Assert (-not $global:ReviewEnabled -and -not $global:ReviewStarted) 'Unverified recovery started the task';continue}
            if($mode -eq 'runtime-no-snapshot'){Refuses {& $recovery -Root $installed -OperationId $operation} 'no runtime backup';Assert (-not $global:ReviewEnabled -and -not $global:ReviewStarted) 'Recovery started the task with an unverified runtime';Assert ((Test-Path -LiteralPath $global:ReviewMonitorFlag) -and $global:ReviewMonitorTask) 'Unsafe recovery lost its independent monitor task';continue}
            if($mode -in @('restart-error','startup-timeout')){
                Refuses {& $recovery -Root $installed -OperationId $operation} $(if($mode -eq 'restart-error'){'Fixture recovery restart failed'}else{'listener did not become ready'})
                Assert (-not $global:ReviewEnabled -and -not $global:ReviewStarted) 'Failed recovery startup left the task enabled'
                Assert (Test-Path -LiteralPath $global:ReviewMonitorFlag) 'Failed recovery startup lost its monitor'
                Assert $global:ReviewMonitorTask 'Failed recovery startup lost its independent task'
                Assert (Test-Path -LiteralPath (Join-Path $installed 'data/update-in-progress.json')) 'Failed recovery startup removed its receipt'
                $state=Get-Content -LiteralPath $statePath -Raw|ConvertFrom-Json
                Assert ($state.phase -eq 'failed' -and $state.recovery.version -eq '2.0.0') 'Failed startup reported completion or lost verified version evidence'
                continue
            }
            & $recovery -Root $installed -OperationId $operation
            $restored=$damaged -or $mode -eq 'runtime-rollback'
            $state=Get-Content $statePath -Raw | ConvertFrom-Json;Assert ($global:ReviewEnabled -and $global:ReviewStarted) 'Startup task not recovered';Assert ($state.recovery.rolledBack -eq $restored) 'Wrong rollback outcome';Assert ($state.phase -eq $(if($mode -in @('accepted','legacy-no-monitor','direct')){'completed'}else{'failed'})) 'Operation remains locked'
            $verification=Get-Content -LiteralPath (Join-Path $installed 'recovery-asset-verifier.json') -Raw | ConvertFrom-Json
            Assert ($verification.version -eq $state.recovery.version -and $verification.port -ne 54321) ('Recovery did not validate the restored release on its private port: '+$mode)
            Assert (-not(Test-Path -LiteralPath (Join-Path $installed 'legacy-verifier-used.json'))) 'Recovery used the restored legacy verifier'
            Assert (-not(Test-Path -LiteralPath $global:ReviewMonitorFlag)) 'Healthy recovery retained the monitor instead of the console'
            Assert (-not $global:ReviewMonitorTask) 'Healthy recovery retained its monitor task'
            Assert ((Get-Content (Join-Path $installed 'runtime/tool.txt') -Raw) -eq $(if($prebackup){'interrupted runtime'}else{'previous runtime'})) ('Wrong packaging runtime after recovery: '+$mode)
            Assert (Test-Path (Join-Path $installed 'runtime/node-v22/node.exe')) 'Recovery removed the installed Node runtime'
            Assert ($global:ReviewInitialized -eq $(if($mode -in @('accepted','legacy-no-monitor','direct')){'previous runtime'}else{$null})) ('Wrong runtime initialization: '+$mode)
            if($restored){Assert ((Get-Content (Join-Path $installed 'public/index.html') -Raw) -eq 'old') 'Backup files were not restored'}
            if($mode -eq 'runtime-rollback'){Assert ($state.message -match 'packaging runtime for 2\.0\.0 could not be initialized: Fixture runtime download failed') 'Recovery did not explain the runtime rollback'}
        }
    }
}
Write-Output 'PLATFORM_GUARDS_PASSED'
