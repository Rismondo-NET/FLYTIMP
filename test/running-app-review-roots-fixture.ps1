param([string]$Root,[string]$Output,[string]$Case,[string]$Helper='',[string]$PolicyHelper='')
$ErrorActionPreference='Stop'
if($Case -eq 'namespace'){. (Join-Path $Root 'test/psadt-process-types.ps1') -ToolkitRoot $Root}
. (Join-Path $Root 'powershell/Factory.Core.ps1')
. (Join-Path $Root 'powershell/RunningAppDiscovery.ps1')
if($Helper){. $Helper}
if($PolicyHelper){. $PolicyHelper}
$nativeFolderDefinition=(Get-Command Get-FactoryRunningUserFolders).Definition
function Assert($Value,$Message){if(-not $Value){throw $Message}}
# The time budget of a scan is not under test here, and a busy machine can use it up.
$scan=(Get-Command Get-FactoryRunningDiscovery).Definition
$budget='$watch.ElapsedMilliseconds -gt 5000'
Assert ($scan.Contains($budget)) 'VERIFY_SCAN_BUDGET_SEAM_CHANGED'
Set-Item Function:Get-FactoryRunningDiscovery ([scriptblock]::Create($scan.Replace($budget,'$watch.ElapsedMilliseconds -gt 60000')))
$nativeRegistryRoot=Get-FactoryRunningRegistryRoot
$script:testRoot='SOFTWARE\FLYTIMP-ReviewFixture-'+[guid]::NewGuid().ToString('N')
$script:now=[DateTime]::Parse('2026-10-15T12:00:00Z').ToUniversalTime()
function Get-FactoryRunningNow {$script:now}
function Write-ADTLogEntry {param($Message,$Severity)}
function Get-ADTSession {}
function Get-FactoryRunningProfileRoots {@('D:\ReviewProfiles\fixture')}
function Get-FactoryRunningUserFolders {@()}
function Open-FactoryRunningRecordBase {[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser,[Microsoft.Win32.RegistryView]::Registry64)}
function Get-FactoryRunningRegistryRoot {$script:testRoot+'\'+$nativeRegistryRoot}
function Set-FactoryRunningRecordAcl {param($Key)}
function Get-FactoryRunningRegistrations {param($Policy,$Watch) $script:entries}
function Get-FactoryRunningCandidates {$script:candidates}
$product=@(Get-FactoryRegisteredProductData)[0]
function Get-FactoryRunningVersionInfo {param($Path,$Milliseconds) @{ProductName=$product.binaryProductNames[0];CompanyName=$product.binaryCompanyName}}
$env:ProgramFiles=Join-Path $Output 'Programs64';$env:ProgramW6432=$env:ProgramFiles
${env:ProgramFiles(x86)}=Join-Path $Output 'Programs32'
$env:USERPROFILE=Join-Path $Output 'Profiles\fixture'
$env:PUBLIC=Join-Path $Output 'Profiles\Public'
$env:TEMP=Join-Path $Output 'Profiles\fixture\AppData\Local\Temp';$env:TMP=$env:TEMP
New-Item -ItemType Directory -Path $env:TEMP -Force | Out-Null
$env:CommonProgramFiles=Join-Path $env:ProgramFiles 'Common Files'
${env:CommonProgramFiles(x86)}=Join-Path ${env:ProgramFiles(x86)} 'Common Files'
$env:CommonProgramW6432=$env:CommonProgramFiles
$env:ProgramData=Join-Path $Output 'ProgramData'
$env:OneDrive=Join-Path $Output 'Redirected\OneDrive'
$script:entries=@();$script:candidates=@()
$policy=[pscustomobject]@{enabled=$true;processes=@();discoverFromInstallLocation=$true;silentDays=2;discovery=@{markerId='928f65ec-9011-5db8-b0af-b8537fafddbd';identities=@(@{name=$product.name;publisher=$product.publisher});profiles=@($product);detectionRoot='';architecture='x64'}}
function Candidate($Directory){[pscustomobject]@{ExecutablePath=(Join-Path $Directory $product.binaryFileName);Name=$product.binaryFileName;ProcessId=87654;ParentProcessId=0;SessionId=55}}
try{
    switch($Case){
        {$_ -in @('user-folder-allowlist','user-folder-parents')} {
            # Rebind only the real reader's registry opening to this isolated
            # HKCU tree; leave enumeration/value selection logic unchanged.
            $opening='[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::Users,[Microsoft.Win32.RegistryView]::Registry64)'
            Assert ($nativeFolderDefinition.Contains($opening)) 'VERIFY_USER_FOLDER_READER_SEAM_CHANGED'
            function Open-TestLoadedUsers {
                $base=Open-FactoryRunningRecordBase
                try{$base.OpenSubKey($script:testRoot+'\LoadedUsers')}finally{$base.Dispose()}
            }
            Set-Item Function:Get-FactoryRunningUserFolders ([scriptblock]::Create($nativeFolderDefinition.Replace($opening,'Open-TestLoadedUsers')))
            $java=Join-Path $env:ProgramFiles 'Vendor\IDE 2026.1\bin'
            $runtime=Join-Path $env:ProgramFiles 'Runtime\jdk-21'
            $base=Open-FactoryRunningRecordBase
            try{
                $key=$base.CreateSubKey($script:testRoot+'\LoadedUsers\fixture\Environment')
                try{
                    $key.SetValue('JAVA_HOME',$java);$key.SetValue('PRODUCT_RUNTIME',$runtime)
                    foreach($name in @('TEMP','TMP','OneDrive','OneDriveCommercial','OneDriveConsumer')){$key.SetValue($name,(Join-Path $Output ('Redirected\'+$name)))}
                }finally{$key.Dispose()}
                $key=$base.CreateSubKey($script:testRoot+'\LoadedUsers\fixture\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders')
                try{foreach($name in @('Desktop','Personal','Downloads','My Pictures','My Video','My Music','AppData','Local AppData','Cache')){$key.SetValue($name,(Join-Path $Output ('Shell\'+$name)))}}finally{$key.Dispose()}
            }finally{$base.Dispose()}
            if($Case -eq 'user-folder-allowlist'){
                $paths=@(Get-FactoryRunningUserFolders)
                Assert ($paths -notcontains $java -and $paths -notcontains $runtime) 'VERIFY_ARBITRARY_USER_ENVIRONMENT_PROTECTED'
                foreach($name in @('TEMP','TMP','OneDrive','OneDriveCommercial','OneDriveConsumer')){
                    $path=Join-Path $Output ('Redirected\'+$name)
                    Assert ($paths -contains $path -and -not (ConvertTo-FactoryRunningRoot (Join-Path $path 'child'))) 'VERIFY_FIXED_USER_FOLDER_PROTECTION_LOST'
                }
                foreach($name in @('Desktop','Personal','Downloads','My Pictures','My Video','My Music','AppData','Local AppData','Cache')){
                    $path=Join-Path $Output ('Shell\'+$name)
                    Assert ($paths -contains $path -and -not (ConvertTo-FactoryRunningRoot (Join-Path $path 'child'))) 'VERIFY_SHELL_FOLDER_PROTECTION_LOST'
                }
            }else{
                foreach($child in @('Vendor','Vendor\IDE 2026.1','Vendor\Other','Runtime','Runtime\jdk-21','Sibling')){
                    $path=Join-Path $env:ProgramFiles $child
                    Assert ((ConvertTo-FactoryRunningRoot $path) -ceq $path) 'VERIFY_ENVIRONMENT_VARIABLE_REJECTED_INSTALL_ROOT'
                }
            }
        }
        'record-filter' {
            $first=Join-Path $env:ProgramFiles 'fixture-first';$second=Join-Path $env:ProgramFiles 'fixture-second'
            Set-FactoryRunningRecord $policy.discovery.markerId @($first,$second)
            function Get-FactoryRunningUserFolders {@($first)}
            Remove-Variable -Name FactoryRunningUserFolders -Scope Script -ErrorAction SilentlyContinue
            $script:rootWarnings=@()
            function Write-FactoryRunningWarning {param($Reason) $script:rootWarnings+=@($Reason)}
            $record=Get-FactoryRunningRecord $policy.discovery.markerId
            Assert ($record -and $record.roots.Count -eq 1 -and $record.roots[0] -ceq $second) 'VERIFY_REJECTED_ROOT_DROPPED_WHOLE_RECORD'
            Assert ($script:rootWarnings -contains 'record-root-ignored') 'VERIFY_REJECTED_ROOT_WARNING_MISSING'
            $script:candidates=@(Candidate $second)
            function Get-FactoryRunningVersionInfo {param($Path,$Milliseconds)}
            $result=Get-FactoryRunningDiscovery $policy
            Assert ($result.complete -and $result.names.Count -eq 1 -and $result.rootSource -eq 'record') 'VERIFY_REMAINING_RECORD_ROOT_SIGNAL_LOST'
        }
        'cache-repeat-broad' {
            $script:broadPaths=@($env:CommonProgramFiles,(Join-Path $env:USERPROFILE 'Downloads'),(Join-Path $env:USERPROFILE 'AppData\Local\Temp'),$env:ProgramFiles)
            $script:decisions=@();$script:sameGuard=$false
            function Get-FactoryRunningRegistrations {
                param($Policy,$Watch)
                $firstGuard=Get-FactoryRunningRootGuard
                foreach($path in $script:broadPaths){
                    $first=ConvertTo-FactoryRunningRoot $path
                    $second=ConvertTo-FactoryRunningRoot $path
                    $script:decisions+=@(@{first=$first;second=$second})
                }
                $script:sameGuard=[object]::ReferenceEquals($firstGuard,(Get-FactoryRunningRootGuard))
            }
            $result=Get-FactoryRunningDiscovery $policy
            Assert ($result.complete -and $script:sameGuard -and $script:decisions.Count -eq 4) 'VERIFY_CACHE_BROAD_RUN_NOT_EXERCISED'
            foreach($pair in $script:decisions){
                Assert (-not $pair.first) 'VERIFY_CACHE_BROAD_FIRST_ACCEPTED'
                Assert (-not $pair.second) 'VERIFY_CACHE_BROAD_REPEAT_ACCEPTED'
            }
        }
        'cache-duplicate-registration' {
            $script:entries=@(@{installLocation=$env:CommonProgramFiles},@{installLocation=$env:CommonProgramFiles})
            $script:candidates=@(Candidate $env:CommonProgramFiles)
            function Get-FactoryRunningVersionInfo {param($Path,$Milliseconds)}
            $script:recordWrites=0
            $script:realRecordWriter=(Get-Command Set-FactoryRunningRecord).ScriptBlock
            function Set-FactoryRunningRecord {
                param($MarkerId,$Roots,$FirstConflictUtc='')
                $script:recordWrites++
                & $script:realRecordWriter @PSBoundParameters
            }
            $result=Get-FactoryRunningDiscovery $policy
            Assert ($result.complete -and $result.roots.Count -eq 0) 'VERIFY_DUPLICATE_BROAD_REGISTRATION_TRUSTED'
            Assert ($result.names.Count -eq 0 -and $result.signal -eq 'none') 'VERIFY_DUPLICATE_BROAD_REGISTRATION_CONFLICT'
            Assert ($script:recordWrites -eq 0 -and -not (Get-FactoryRunningRecord $policy.discovery.markerId)) 'VERIFY_DUPLICATE_BROAD_REGISTRATION_SAVED'
        }
        'cache-repeat-legitimate' {
            $script:legitimate=Join-Path $env:ProgramFiles 'cache-legitimate'
            New-Item -ItemType Directory -Path $script:legitimate -Force | Out-Null
            $script:decisions=@();$script:sameGuard=$false
            function Get-FactoryRunningRegistrations {
                param($Policy,$Watch)
                $firstGuard=Get-FactoryRunningRootGuard
                $script:decisions=@(@{first=(ConvertTo-FactoryRunningRoot $script:legitimate);second=(ConvertTo-FactoryRunningRoot $script:legitimate)})
                $script:sameGuard=[object]::ReferenceEquals($firstGuard,(Get-FactoryRunningRootGuard))
                @{installLocation=$script:legitimate};@{installLocation=$script:legitimate}
            }
            $result=Get-FactoryRunningDiscovery $policy
            Assert ($result.complete -and $script:sameGuard -and $script:decisions.Count -eq 1) 'VERIFY_CACHE_LEGITIMATE_RUN_NOT_EXERCISED'
            Assert ($script:decisions[0].first -ceq $script:legitimate) 'VERIFY_CACHE_LEGITIMATE_FIRST_REJECTED'
            Assert ($script:decisions[0].second -ceq $script:legitimate) 'VERIFY_CACHE_LEGITIMATE_REPEAT_REJECTED'
            Assert ($result.roots.Count -eq 1 -and $result.roots[0] -ceq $script:legitimate) 'VERIFY_CACHE_LEGITIMATE_REGISTRATION_LOST'
            Assert ((Get-FactoryRunningRecord $policy.discovery.markerId).roots -contains $script:legitimate) 'VERIFY_CACHE_LEGITIMATE_RECORD_LOST'
        }
        'cache-repeat-reparse' {
            $target=Join-Path $Output 'cache-reparse-target'
            $script:reparse=Join-Path $env:ProgramFiles 'cache-reparse'
            New-Item -ItemType Directory -Path $target,$env:ProgramFiles -Force | Out-Null
            New-Item -ItemType Junction -Path $script:reparse -Target $target | Out-Null
            $script:decisions=@();$script:reparseProbes=0;$script:sameGuard=$false;$script:reparseError=$null
            $script:realSafePath=(Get-Command Test-FactoryRunningSafePath).ScriptBlock
            function Test-FactoryRunningSafePath {
                param($Path)
                if($Path -eq $script:reparse){$script:reparseProbes++}
                & $script:realSafePath $Path
            }
            function Get-FactoryRunningRegistrations {
                param($Policy,$Watch)
                try{
                    $firstGuard=Get-FactoryRunningRootGuard
                    $first=ConvertTo-FactoryRunningRoot $script:reparse
                    # Remove only our junction, never its target, then replace
                    # it with an ordinary folder during this same discovery run.
                    [IO.Directory]::Delete($script:reparse,$false)
                    New-Item -ItemType Directory -Path $script:reparse | Out-Null
                    $second=ConvertTo-FactoryRunningRoot $script:reparse
                    $script:decisions=@(@{first=$first;second=$second})
                    $script:sameGuard=[object]::ReferenceEquals($firstGuard,(Get-FactoryRunningRootGuard))
                }catch{$script:reparseError=$_;throw}
            }
            try{
                $result=Get-FactoryRunningDiscovery $policy
                if($script:reparseError){throw $script:reparseError}
                Assert ($result.complete -and $script:sameGuard -and $script:decisions.Count -eq 1) 'VERIFY_CACHE_REPARSE_RUN_NOT_EXERCISED'
                Assert (-not $script:decisions[0].first) 'VERIFY_CACHE_REPARSE_FIRST_ACCEPTED'
                Assert (-not $script:decisions[0].second) 'VERIFY_CACHE_REPARSE_REPEAT_ACCEPTED'
                Assert ($script:reparseProbes -eq 1 -and $result.roots.Count -eq 0) 'VERIFY_CACHE_REPARSE_RECHECKED'
            }finally{
                if(Test-Path -LiteralPath $script:reparse){[IO.Directory]::Delete($script:reparse,$false)}
                Assert (Test-Path -LiteralPath $target -PathType Container) 'VERIFY_CACHE_REPARSE_TARGET_REMOVED'
            }
        }
        'guard-cache' {
            $script:profileReads=0;$script:guardBuilds=0;$script:guardChecks=0;$script:guardJoins=0;$script:rootProbes=0
            $script:extraProtected=@()
            function Get-FactoryRunningProfileRoots {
                $script:profileReads++
                for($i=0;$i -lt 256;$i++){'D:\ReviewProfiles\fixture-'+$i}
            }
            function Get-FactoryRunningUserFolders {$script:extraProtected}
            $folder=Join-Path $env:ProgramFiles 'fixture-cached'
            $desktop=Join-Path $env:USERPROFILE 'Desktop'
            $script:candidates=@()
            for($i=0;$i -lt 100;$i++){
                $directory=if($i -lt 50){$folder}else{$desktop}
                $candidate=Candidate $directory;$candidate.ProcessId=88000+$i
                $script:candidates+=@($candidate)
            }
            $script:realGuardJoin=Get-Command Join-Path
            function Join-Path {param($Path,$ChildPath) $script:guardJoins++;& $script:realGuardJoin @PSBoundParameters}
            $script:realBroadGuard=(Get-Command Test-FactoryRunningBroadRoot).ScriptBlock
            function Test-FactoryRunningBroadRoot {
                param($Path,$Guard)
                $script:guardChecks++;& $script:realBroadGuard @PSBoundParameters
            }
            $script:realSafePath=(Get-Command Test-FactoryRunningSafePath).ScriptBlock
            function Test-FactoryRunningSafePath {
                param($Path)
                if($Path -eq $folder){$script:rootProbes++}
                & $script:realSafePath $Path
            }
            if(Get-Command New-FactoryRunningRootGuard -ErrorAction SilentlyContinue){
                $script:realGuardBuild=(Get-Command New-FactoryRunningRootGuard).ScriptBlock
                function New-FactoryRunningRootGuard {$script:guardBuilds++;& $script:realGuardBuild}
            }
            $result=Get-FactoryRunningDiscovery $policy
            Assert ($script:guardJoins -le 3200) 'VERIFY_GUARD_LISTS_REBUILT'
            Assert ($script:profileReads -eq 1 -and $script:guardBuilds -eq 1) 'VERIFY_GUARD_NOT_BUILT_ONCE'
            Assert ($script:guardChecks -eq 2 -and $script:rootProbes -eq 1) 'VERIFY_FOLDER_DECISIONS_NOT_CACHED'
            Assert ($result.complete -and $result.roots -contains $folder) 'VERIFY_LARGE_PROFILE_DISCOVERY_INCOMPLETE'
            $script:firstGuardCounters=@{profiles=$script:profileReads;builds=$script:guardBuilds;joins=$script:guardJoins;folderChecks=$script:guardChecks;rootProbes=$script:rootProbes;processes=$script:candidates.Count}
            # A later run must rebuild and observe changed folder evidence.
            $script:extraProtected=@($folder)
            $second=Get-FactoryRunningDiscovery $policy
            Assert ($script:profileReads -eq 2 -and $script:guardBuilds -eq 2 -and $second.complete -and $second.roots.Count -eq 0) 'VERIFY_GUARD_CACHE_LEAKED_ACROSS_RUNS'
        }
        'guards' {
            $unsafe=@('Downloads','Desktop','Documents','Pictures','Videos','Music','AppData','AppData\Local','AppData\Local\Temp','AppData\Roaming','OneDrive') | ForEach-Object {Join-Path $env:USERPROFILE $_}
            $unsafe+=@($env:CommonProgramFiles,${env:CommonProgramFiles(x86)},(Join-Path $env:ProgramData 'Microsoft'),(Join-Path $env:ProgramData 'Package Cache'),(Join-Path $env:ProgramFiles 'WindowsApps'),(Join-Path $env:windir 'Installer'),$env:PUBLIC,$env:OneDrive,(Join-Path $env:PUBLIC 'Applications\fixture'),'D:\ReviewProfiles\fixture\AppData\Local')
            foreach($directory in $unsafe){Assert (-not (ConvertTo-FactoryRunningRoot $directory)) 'REVIEW_ROOT_SHARED_FOLDER_ACCEPTED'}
            function Get-FactoryRunningUserFolders {@('D:\Redirected\Documents')}
            Remove-Variable -Name FactoryRunningUserFolders -Scope Script -ErrorAction SilentlyContinue
            Assert (-not (ConvertTo-FactoryRunningRoot 'D:\Redirected')) 'REVIEW_ROOT_KNOWN_FOLDER_PARENT_ACCEPTED'
        }
        'folder-trees' {
            function Get-FactoryRunningUserFolders {@('D:\RedirectedCloud\fixture')}
            Assert (-not (ConvertTo-FactoryRunningRoot 'D:\RedirectedCloud\fixture\Apps')) 'REVIEW_REDIRECTED_USER_FOLDER_SUBTREE_ACCEPTED'
            Assert (-not (ConvertTo-FactoryRunningRoot 'D:\ReviewProfiles\fixture\OneDrive - Work\Apps')) 'REVIEW_PROFILE_ONEDRIVE_SUBTREE_ACCEPTED'
            Assert (-not (ConvertTo-FactoryRunningRoot 'D:\Users\fixture\OneDrive - Work\Apps')) 'REVIEW_DEFAULT_ONEDRIVE_SUBTREE_ACCEPTED'
        }
        'learning' {
            $portable=Join-Path $Output 'portable\application';$script:candidates=@(Candidate $portable)
            $result=Get-FactoryRunningDiscovery $policy
            Assert ($result.names.Count -eq 1) 'REVIEW_PORTABLE_IDENTITY_CONFLICT_LOST'
            Assert ($result.roots.Count -eq 0 -and -not (Get-FactoryRunningRecord $policy.discovery.markerId)) 'REVIEW_PORTABLE_ROOT_LEARNED'
            $native=Join-Path $env:ProgramFiles 'fixture';$script:candidates=@(Candidate $native)
            Assert ((Get-FactoryRunningDiscovery $policy).roots -contains $native) 'REVIEW_NATIVE_PROGRAM_ROOT_NOT_LEARNED'
            Remove-FactoryRunningRecord $policy.discovery.markerId
            $script:candidates=@(Candidate (Join-Path ${env:ProgramFiles(x86)} 'fixture'))
            Assert ((Get-FactoryRunningDiscovery $policy).roots.Count -eq 1) 'REVIEW_X86_PROGRAM_ROOT_NOT_LEARNED'
            Remove-FactoryRunningRecord $policy.discovery.markerId
            $script:entries=@(@{installLocation=$portable});$script:candidates=@(Candidate (Join-Path $portable 'bin'))
            $result=Get-FactoryRunningDiscovery $policy
            Assert ($result.roots -contains (Join-Path $portable 'bin')) 'REVIEW_REGISTERED_CHILD_ROOT_NOT_LEARNED'
        }
        'namespace' {
            $script:candidates=@(Candidate (Join-Path $env:ProgramFiles 'fixture'))
            $policy | Add-Member update @{behavior='prompt';noUserBehavior='skip';blockRelaunch=$false}
            function Get-ADTRunningProcesses {param([PSADT.ProcessManagement.ProcessDefinition[]]$ProcessObjects)}
            function Add-ADTModuleCallback {param($Hookpoint,$Callback)}
            function Get-ADTLoggedOnUser {}
            function Get-ADTSession {$session=[pscustomobject]@{};$session | Add-Member ScriptMethod IsSilent {$true};$session | Add-Member ScriptMethod IsNonInteractive {$false};$session}
            function Close-ADTSession {param([int]$ExitCode) Assert ($ExitCode -eq 1602) 'REVIEW_NAMESPACE_WRONG_EXIT';throw 'REVIEW_RETRY'}
            $installer=$false
            try{Invoke-FactoryRunningAppPolicy $policy update;$installer=$true}catch{if($_.Exception.Message -ne 'REVIEW_RETRY'){throw}}
            Assert (-not $installer) 'REVIEW_NAMESPACE_CONFLICT_INSTALLED'
            $base=Open-FactoryRunningRecordBase
            try{
                # Same State/Phase predicate as Detect-FlytimpUpdateHealth; no health script edits.
                $health=$base.OpenSubKey($script:testRoot+'\SOFTWARE\FLYTIMP\UpdateHealth');$bad=0
                if($health){try{foreach($name in $health.GetSubKeyNames()){$key=$health.OpenSubKey($name);try{if($key.GetValue('State') -cnotin @('failed','ok') -or $key.GetValue('Phase') -cnotin @('install','verify')){$bad++}}finally{$key.Dispose()}}}finally{$health.Dispose()}}
                Assert ($bad -eq 0) 'REVIEW_HEALTH_MALFORMED_MARKER_CREATED'
                Assert ($null -eq $base.OpenSubKey($script:testRoot+'\SOFTWARE\FLYTIMP\UpdateHealth')) 'REVIEW_HEALTH_NAMESPACE_CREATED'
                $key=$base.OpenSubKey($script:testRoot+'\SOFTWARE\FLYTIMP\RunningApp\'+$policy.discovery.markerId)
                Assert ($null -ne $key) 'REVIEW_RUNNING_RECORD_NAMESPACE_MISSING'
                try{Assert ($key.GetValue('Record') -and $key.GetValue('FirstConflictUtc_update')) 'REVIEW_RUNNING_STATE_MISSING'}finally{$key.Dispose()}
            }finally{$base.Dispose()}
        }
        'busy-store' {
            $policy.silentDays=0;$rule=@{deferTimes=0;deferDeadline=''}
            function Test-ADTUserIsBusy {$true}
            Set-FactoryRunningRecord $policy.discovery.markerId @((Join-Path $env:ProgramFiles 'fixture'))
            $age=(Get-FactoryRunningRecord $policy.discovery.markerId).observedUtc
            $state=Get-FactoryRunningCadence $policy $rule update
            $base=Open-FactoryRunningRecordBase;$key=$base.OpenSubKey((Get-FactoryRunningRegistryRoot)+'\'+$policy.discovery.markerId)
            try{Assert ($key.GetValue('BusyState_update')) 'REVIEW_BUSY_STATE_NOT_DURABLE'}finally{$key.Dispose();$base.Dispose()}
            Assert ($state.reason -eq 'user-busy') 'REVIEW_PERSISTED_BUSY_STATE_NOT_USED'
            $null=Get-FactoryRunningCadence $policy $rule update
            $null=Get-FactoryRunningCadence $policy $rule update
            $fourth=Get-FactoryRunningCadence $policy $rule update;$fifth=Get-FactoryRunningCadence $policy $rule update
            Assert (-not $fourth.reason -and -not $fifth.reason) 'REVIEW_BUSY_COUNT_UNBOUNDED'
            Set-FactoryRunningBusy $policy.discovery.markerId update $null
            $null=Get-FactoryRunningCadence $policy $rule update
            $script:now=$script:now.AddHours(24)
            Assert (-not (Get-FactoryRunningCadence $policy $rule update).reason) 'REVIEW_PERSISTED_BUSY_AGE_IGNORED'
            Assert ((Get-FactoryRunningRecord $policy.discovery.markerId).observedUtc -eq $age) 'REVIEW_BUSY_REFRESHED_ROOT_AGE'
            Reset-FactoryRunningWindow $policy.discovery.markerId
            Assert ($null -eq (Get-FactoryRunningBusy $policy.discovery.markerId update)) 'REVIEW_BUSY_STATE_NOT_RESET'
        }
        'sibling' {
            $sibling=$policy | ConvertTo-Json -Depth 10 | ConvertFrom-Json
            $sibling.discovery.identities=@(@{name=$product.name+' Runtime';publisher=$product.publisher});$sibling.discovery.profiles=@()
            Assert (Test-FactoryRunningIdentity $sibling ('D:\fixture\'+$product.binaryFileName) @{ProductName=$product.name;CompanyName=$product.publisher}) 'REVIEW_TWO_WAY_SIBLING_RELATION_CHANGED'
            Assert (-not (Test-FactoryRunningIdentity $sibling ('D:\fixture\'+$product.binaryFileName) @{ProductName=$product.name;CompanyName='Unrelated publisher'})) 'REVIEW_SIBLING_COMPANY_WIDENED'
        }
        'identity-inputs' {
            $recipe=@{name='Recipe fixture';publisher='Recipe publisher'}
            $msi=@{ProductName='Installer fixture';Manufacturer='Installer publisher'}
            $release=@{productCode='Registration fixture'}
            $identities=@(Get-FactoryRunningAppIdentities $recipe $msi $release)
            Assert ($identities.Count -eq 3 -and $identities[0].name -ceq $recipe.name -and $identities[1].name -ceq $msi.ProductName -and $identities[2].productCode -ceq $release.productCode) 'REVIEW_EXPLICIT_IDENTITIES_LOST'
        }
        default {throw 'Unknown review fixture case'}
    }
    $result=@{valid=$true;case=$Case}
    if($Case -eq 'guard-cache'){$result.guardCounters=$script:firstGuardCounters}
    $result | ConvertTo-Json -Compress -Depth 4
}finally{
    $base=Open-FactoryRunningRecordBase
    try{$base.DeleteSubKeyTree($script:testRoot,$false)}finally{$base.Dispose()}
}
