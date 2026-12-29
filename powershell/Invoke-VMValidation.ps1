param([Parameter(Mandatory)][string]$ManifestPath,[switch]$ResumeAfterReboot)
$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Split-Path -Parent $ManifestPath))
if(-not $root.StartsWith('C:\ProgramData\PackageFactoryValidation\',[StringComparison]::OrdinalIgnoreCase)){throw 'Runner only accepts its disposable guest directory'}
$manifest=Get-Content -LiteralPath $ManifestPath -Raw|ConvertFrom-Json
$marker=Get-Content -LiteralPath 'C:\ProgramData\PackageFactoryLab\template.json' -Raw|ConvertFrom-Json
if($marker.marker -ne $manifest.templateMarker){throw 'Disposable template marker differs'}
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if($sid -ne 'S-1-5-18'){throw 'Validation must execute as SYSTEM'}
if((Get-CimInstance Win32_ComputerSystem).PartOfDomain){throw 'Domain joined guests are prohibited'}
$statePath=Join-Path $root 'runner-state.json';$resultPath=Join-Path $root 'result.json'
$utf8=New-Object Text.UTF8Encoding($false)
function Write-Json($Path,$Value){[IO.File]::WriteAllText($Path,($Value|ConvertTo-Json -Depth 30 -Compress),$utf8)}
function Architecture {switch($env:PROCESSOR_ARCHITECTURE){'ARM64'{'arm64'};'AMD64'{'x64'};'x86'{'x86'};default{'unknown'}}}
function Read-PEArchitecture($Path){try{$bytes=[IO.File]::ReadAllBytes($Path);if($bytes.Length -lt 64 -or $bytes[0] -ne 0x4D -or $bytes[1] -ne 0x5A){return 'unknown'};$offset=[BitConverter]::ToInt32($bytes,0x3c);if($offset -lt 64 -or $offset -gt $bytes.Length-6 -or $bytes[$offset] -ne 0x50 -or $bytes[$offset+1] -ne 0x45 -or $bytes[$offset+2] -ne 0 -or $bytes[$offset+3] -ne 0){return 'unknown'};switch([BitConverter]::ToUInt16($bytes,$offset+4)){0x14c{'x86'};0x8664{'x64'};0xaa64{'arm64'};0xa641{'arm64ec'};0xa64e{'arm64x'};default{'unknown'}}}catch{'unknown'}}
function Probe {
    $observed=@{installedArchitecture='unknown';detectedVersion='';binarySha256=''}
    if($manifest.probe.detectionPath -and $manifest.probe.detectionFile){$path=Join-Path ([Environment]::ExpandEnvironmentVariables($manifest.probe.detectionPath)) $manifest.probe.detectionFile;if(Test-Path -LiteralPath $path){$observed.installedArchitecture=Read-PEArchitecture $path;$observed.detectedVersion=[Diagnostics.FileVersionInfo]::GetVersionInfo($path).FileVersion;$observed.binarySha256=(Get-FileHash -LiteralPath $path).Hash}}
    if($observed.installedArchitecture -eq 'unknown' -and $manifest.probe.msi.UpgradeCode){try{$installer=New-Object -ComObject WindowsInstaller.Installer;foreach($product in $installer.RelatedProducts($manifest.probe.msi.UpgradeCode)){$cache=$installer.ProductInfo($product,'LocalPackage');$summary=$installer.SummaryInformation($cache,0);$platform=[string]$summary.Property(7);$observed.detectedVersion=$installer.ProductInfo($product,'VersionString');$observed.binarySha256=(Get-FileHash -LiteralPath $cache).Hash;$observed.installedArchitecture=switch -Regex ($platform){'^Arm64'{'arm64';break};'^x64'{'x64';break};'^Intel'{'x86';break};default{'unknown'}}}}catch{}}
    if($manifest.probe.architectureEvidence.installerKind -eq 'script'){$observed.installedArchitecture='neutral'}
    return $observed
}
function Execute($File,$Arguments,$Name){
    $stdout=Join-Path $root ($Name+'.stdout.log');$stderr=Join-Path $root ($Name+'.stderr.log')
    $process=Start-Process -FilePath $File -ArgumentList $Arguments -WorkingDirectory (Split-Path $File) -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    # Retain the process handle before waiting: Windows PowerShell 5.1 can otherwise lose ExitCode.
    $null=$process.Handle
    if(-not $process.WaitForExit(1800000)){& taskkill.exe /PID $process.Id /T /F|Out-Null;throw 'Guest action timed out after 30 minutes'}
    $output=if(Test-Path $stdout){(Get-Content -LiteralPath $stdout -Tail 100|Out-String)}else{''}
    return @{exitCode=$process.ExitCode;output=$output;stderr=if(Test-Path $stderr){(Get-Content -LiteralPath $stderr -Tail 100|Out-String)}else{''}}
}
function Test-GeneratedValidationResult($Kind,$Result){
    if($Kind -eq 'detect' -and -not [string]::IsNullOrEmpty($Result.stderr)){throw 'Detection wrote to standard error. Review the detection script and its guest error log.'}
    $actual=if($Kind -eq 'detect'){$Result.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($Result.output)}else{$Result.exitCode -eq 0 -and $Result.output.Trim() -eq 'True'}
    if($Kind -eq 'detect' -and -not (($Result.exitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($Result.output)) -or ($Result.exitCode -eq 1 -and [string]::IsNullOrWhiteSpace($Result.output)))){throw 'Detection returned an invalid exit code or output'}
    if($Kind -eq 'require' -and ($Result.exitCode -ne 0 -or $Result.output.Trim() -notin @('True','False'))){throw 'Requirement returned invalid output'}
    return $actual
}
function Actions($Scenario){
    $install=@{kind='install';package='current'};$previous=@{kind='install';package='previous'};$newer=@{kind='install';package='newer'};$detect=@{kind='detect';expect=$true};$absent=@{kind='detect';expect=$false};$uninstall=@{kind='uninstall';package='current'}
    switch($Scenario){
        'clean-install'{@($absent,$install,$detect)}
        'detection'{@($absent,$install,$detect)}
        'upgrade'{@($absent,$previous,@{kind='detect';package='previous';expect=$true},@{kind='require';expect=$true},$install,$detect)}
        'uninstall'{@($absent,$install,$detect,$uninstall,$absent)}
        'repair'{@($absent,$install,$detect,@{kind='repair';package='current'},$detect)}
        'update-absent'{@($absent,@{kind='require';expect=$false})}
        'update-older'{@($absent,$previous,@{kind='detect';package='previous';expect=$true},@{kind='require';expect=$true})}
        'update-equal'{@($absent,$install,$detect,@{kind='require';expect=$false})}
        'update-newer'{@($absent,$newer,@{kind='detect';package='newer';expect=$true},$detect,@{kind='require';expect=$false})}
        'reboot'{@($absent,$install,@{kind='reboot'},$detect)}
        default{throw 'Unsupported VM scenario'}
    }
}
$environment=@{osArchitecture=(Architecture);processArchitecture=(Architecture);osBuild=[Environment]::OSVersion.Version.ToString();osVersion=(Get-CimInstance Win32_OperatingSystem).Caption;systemSid=$sid;computerName=$env:COMPUTERNAME;installedArchitecture='unknown'}
$state=if(Test-Path $statePath){Get-Content -LiteralPath $statePath -Raw|ConvertFrom-Json}else{@{index=0;inFlight=$false;startedAt=[DateTime]::UtcNow.ToString('o');actions=@();reboots=0;environment=$environment;lastBoot=(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o')}}
if($state.environment){foreach($key in @('installedArchitecture','installedBinarySha256','detectedVersion')){if($state.environment.$key){$environment[$key]=$state.environment.$key}}}
$state.environment=$environment
$report=@{schemaVersion=1;runId=$manifest.runId;scenario=$manifest.scenario;identityDigest=$manifest.identityDigest;definitionDigest=$manifest.definitionDigest;nonce=$manifest.nonce;environment=$environment;result='blocked';rebootRequested=$false;actions=@($state.actions);logs=@()}
try{
    foreach($file in $manifest.files){$path=[IO.Path]::GetFullPath((Join-Path $root $file.path));if(-not $path.StartsWith($root+'\',[StringComparison]::OrdinalIgnoreCase) -or (Get-FileHash -LiteralPath $path).Hash -ne $file.sha256){throw 'Guest payload changed before execution'}}
    if($environment.osArchitecture -ne $manifest.expectedArchitecture){throw 'Guest OS architecture differs from requested architecture'}
    if($state.inFlight){throw 'Guest restarted during an installer. Exit status is uncertain; no passing evidence is claimed.'}
    if($ResumeAfterReboot){$boot=(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('o');if($boot -eq $state.lastBoot){throw 'Guest has not completed a reboot yet'};$state.lastBoot=$boot;$state.reboots++}
    $actions=@(Actions $manifest.scenario)
    for($i=[int]$state.index;$i -lt $actions.Count;$i++){
        $action=$actions[$i];$watch=[Diagnostics.Stopwatch]::StartNew();$state.inFlight=$true;Write-Json $statePath $state
        if($action.kind -in @('install','uninstall','repair')){
            $type=@{install='Install';uninstall='Uninstall';repair='Repair'}[$action.kind]
            $result=Execute (Join-Path $root ($action.package+'\Source\Invoke-AppDeployToolkit.exe')) @('-DeploymentType',$type,'-DeployMode','Silent') ('action-'+$i)
            if($result.exitCode -notin @(0,3010,1641)){$state.actions=@($state.actions)+@{action=$action.kind;package=$action.package;exitCode=$result.exitCode;elapsedMs=$watch.ElapsedMilliseconds};throw ('Deployment returned exit code '+$result.exitCode)}
            $observation=Probe;if($observation.installedArchitecture -ne 'unknown'){$environment.installedArchitecture=$observation.installedArchitecture;if($observation.binarySha256){$environment.installedBinarySha256=$observation.binarySha256};$environment.detectedVersion=$observation.detectedVersion}
            $entry=@{action=$action.kind;package=$action.package;exitCode=$result.exitCode;elapsedMs=$watch.ElapsedMilliseconds;rebootRequired=($result.exitCode -in @(3010,1641));probe=$observation}
        }elseif($action.kind -in @('detect','require')){
            $file=if($action.kind -eq 'detect'){'Detect.ps1'}else{'Require.ps1'}
            $package=if($action.package){$action.package}else{'current'}
            $result=Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',('"'+(Join-Path $root ($package+'\'+$file))+'"')) ('action-'+$i)
            $actual=Test-GeneratedValidationResult $action.kind $result
            $entry=@{action=$action.kind;package=$package;exitCode=$result.exitCode;expected=$action.expect;actual=$actual;output=$result.output;elapsedMs=$watch.ElapsedMilliseconds}
            if($actual -ne $action.expect){$state.actions=@($state.actions)+$entry;throw ('Generated '+$action.kind+' result differs from expected lifecycle state')}
        }else{$entry=@{action='reboot';elapsedMs=0;rebootRequired=$true}}
        $state.environment=$environment;$state.actions=@($state.actions)+$entry;$state.index=$i+1;$state.inFlight=$false;Write-Json $statePath $state
        if($entry.rebootRequired -and -not($action.kind -eq 'reboot' -and $state.reboots -gt 0)){$report.rebootRequested=$true;$report.result='blocked';break}
    }
    if(-not $report.rebootRequested){$report.result='passed'}
}catch{$report.result='failed';$report.error=$_.Exception.Message}
finally{
    $report.environment=$environment;$report.actions=@($state.actions);$report.testedAt=[DateTime]::UtcNow.ToString('o');$report.elapsedMs=[int]([DateTime]::UtcNow-[DateTime]::Parse($state.startedAt).ToUniversalTime()).TotalMilliseconds
    $paths=@($root);if($manifest.logPath -and [IO.Path]::IsPathRooted($manifest.logPath)){$paths+=$manifest.logPath}
    $budget=150000;foreach($directory in $paths){if(Test-Path -LiteralPath $directory){foreach($file in Get-ChildItem -LiteralPath $directory -File -Recurse -ErrorAction SilentlyContinue|Where-Object {$_.Extension -in @('.log','.txt')}|Select-Object -First 30){if($budget -le 0){break};$content=(Get-Content -LiteralPath $file.FullName -Tail 100 -ErrorAction SilentlyContinue|Out-String);if($content.Length -gt $budget){$content=$content.Substring(0,$budget)};$report.logs+=@{name=$file.Name;text=$content};$budget-=$content.Length}}}
    Write-Json $resultPath $report
}
