#requires -Version 5.1
[CmdletBinding()]
param([ValidateSet('Discover','Variants','SyncCatalogue','Build','Publish','StageUpdate','Token','SigningCertificates','ValidateSigning','ValidateRecipe','InspectCustomSource','ImportCustomerCertificate')][string]$Action)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
# The Node bridge sends and reads UTF-8, independent of the Windows service account's code page.
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$OutputEncoding = [Console]::OutputEncoding
[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
$root=Split-Path $PSScriptRoot -Parent
$env:PSModulePath=(Join-Path $root 'runtime\Modules')+';'+$env:PSModulePath
$env:EVERGREEN_APPS_PATH=Join-Path $root 'runtime\EvergreenApps'
# Node may inherit PowerShell 7 module paths from a development terminal. Use this host's built-ins.
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){
    Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force
}
# Windows reports a signature it could not check as UnknownError and keeps the reason in StatusMessage.
# The packaging scripts read the status only, so the reason of the last unverified signature is kept for the failure report.
# A build reads a chain that cannot be completed again: Windows fetches missing issuer certificates over the network.
$script:FactorySignatureDiagnosis=$null
function Get-AuthenticodeSignature {
    $signature=Microsoft.PowerShell.Security\Get-AuthenticodeSignature @args
    for($attempt=0;$Action -eq 'Build' -and $attempt -lt 2 -and $signature -and [string]$signature.Status -eq 'UnknownError';$attempt++){
        Start-Sleep -Seconds 5
        $signature=Microsoft.PowerShell.Security\Get-AuthenticodeSignature @args
    }
    if($signature -and [string]$signature.Status -notin @('Valid','NotSigned')){
        $diagnosis=@{status=[string]$signature.Status;message=([string]$signature.StatusMessage).Trim();chain=''}
        # The reason can name the file; the folder it lies in is not part of the report.
        if($signature.Path){$diagnosis.message=$diagnosis.message.Replace([string]$signature.Path,(Split-Path -Leaf ([string]$signature.Path)))}
        try {
            if($signature.SignerCertificate){
                $chain=New-Object Security.Cryptography.X509Certificates.X509Chain
                $chain.ChainPolicy.RevocationMode=[Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck
                [void]$chain.Build($signature.SignerCertificate)
                $diagnosis.chain=(@($chain.ChainStatus | ForEach-Object {[string]$_.Status} | Select-Object -Unique) -join ', ')
            }
        } catch {
            # The diagnosis is best-effort; the signature status decides.
        }
        $script:FactorySignatureDiagnosis=$diagnosis
    }
    $signature
}
# Progress lines tell the console what a build or an upload does now: a step name and two numbers, never text.
# The packaging scripts are inputs of every build key and stay unchanged, so each step is announced where they
# call a function that starts it. Progress is best-effort: a line that cannot be written is left out.
$global:FactoryProgress=@{line='';transfer=$null;manifests=0;original=@{}}
function global:Write-FactoryProgress([string]$Step,$Done=$null,$Total=$null){
    try {
        $line='FACTORY_PROGRESS:{"step":"'+$Step+'"'
        if($null -ne $Done){$line+=',"done":'+([long]$Done)}
        if($Total -gt 0){$line+=',"total":'+([long]$Total)}
        if($line -ceq $global:FactoryProgress.line){return}
        $global:FactoryProgress.line=$line
        [Console]::Out.WriteLine($line+'}')
    } catch {}
}
# A download blocks this thread until it ends. A second one reads how far the file has grown.
function Start-FactoryDownloadWatch([string]$Path){
    try {
        $transfer=[hashtable]::Synchronized(@{path=$Path;total=0L;stop=(New-Object Threading.ManualResetEvent $false)})
        $shell=[powershell]::Create().AddScript({
            param($Transfer,$Out)
            while(-not $Transfer.stop.WaitOne(1000)){
                try {
                    $line='FACTORY_PROGRESS:{"step":"download","done":'+([IO.FileInfo]::new($Transfer.path).Length)
                    if($Transfer.total -gt 0){$line+=',"total":'+$Transfer.total}
                    $Out.WriteLine($line+'}')
                } catch {}
            }
        }).AddArgument($transfer).AddArgument([Console]::Out)
        $global:FactoryProgress.transfer=$transfer
        @{shell=$shell;transfer=$transfer;handle=$shell.BeginInvoke()}
    } catch {}
}
function Stop-FactoryDownloadWatch($Watch){
    try {
        $global:FactoryProgress.transfer=$null
        if($Watch){[void]$Watch.transfer.stop.Set();[void]$Watch.shell.EndInvoke($Watch.handle);$Watch.shell.Dispose()}
    } catch {}
}
$factoryBuildSteps=@{
    'Receive-FactoryFile'={
        # A labelled file is the icon, a part of the assembly.
        $watch=$null
        if($args.Count -lt 5){Write-FactoryProgress 'download';$watch=Start-FactoryDownloadWatch ([string]$args[1])}
        try{& $global:FactoryProgress.original['Receive-FactoryFile'] @args}finally{Stop-FactoryDownloadWatch $watch}
    }
    'Send-FactoryDownloadRequest'={
        $response=& $global:FactoryProgress.original['Send-FactoryDownloadRequest'] @args
        try{if($global:FactoryProgress.transfer -and [int]$response.StatusCode -eq 200){$global:FactoryProgress.transfer.total=[long]$response.ContentLength}}catch{}
        $response
    }
    'Get-FactoryLockedInstallerHash'={
        Write-FactoryProgress 'verify'
        & $global:FactoryProgress.original['Get-FactoryLockedInstallerHash'] @args
    }
    'Get-FactoryArchitectureEvidence'={
        # The last check of the installer. The next step begins when it has passed.
        & $global:FactoryProgress.original['Get-FactoryArchitectureEvidence'] @args
        Write-FactoryProgress 'assemble'
    }
    'Set-FactoryCodeSignatures'={
        if($args[0].enabled){Write-FactoryProgress 'sign'}
        & $global:FactoryProgress.original['Set-FactoryCodeSignatures'] @args
    }
    'Get-FactorySourceManifest'={
        # The package source is listed once before the Content Prep Tool runs and once after it.
        $global:FactoryProgress.manifests++
        Write-FactoryProgress $(if($global:FactoryProgress.manifests -eq 1){'package'}else{'check'})
        & $global:FactoryProgress.original['Get-FactorySourceManifest'] @args
    }
}
$factoryPublishSteps=@{
    'Connect-FactoryGraph'={
        Write-FactoryProgress 'connect'
        & $global:FactoryProgress.original['Connect-FactoryGraph'] @args
    }
    'Get-FactoryPublicationArchitecture'={
        # The last call before a new app is created. The update of an existing app makes it too.
        & $global:FactoryProgress.original['Get-FactoryPublicationArchitecture'] @args
        if($Action -eq 'Publish'){Write-FactoryProgress 'create'}
    }
}
function Register-FactoryProgress($Steps){
    foreach($name in $Steps.Keys){
        $original=Get-Item -LiteralPath ('function:'+$name) -ErrorAction SilentlyContinue
        if(-not $original){continue}
        $global:FactoryProgress.original[$name]=$original.ScriptBlock
        Set-Item -LiteralPath ('function:script:'+$name) -Value $Steps[$name]
    }
}
if($Action -in @('Publish','StageUpdate')){
    # The Intune module names each part before it sends it, so the parts before it are done. Its last call
    # follows the last part; the module and Intune still put the parts together after it.
    function global:Write-Progress {
        param($Activity,$Status,$PercentComplete,[switch]$Completed)
        try {
            if([string]$Activity -ne 'Uploading file to Azure Storage blob'){return}
            if($Completed){Write-FactoryProgress 'finish';return}
            if([string]$Status -match 'chunk (\d+) of (\d+)'){
                Write-FactoryProgress 'upload' ([long]$Matches[1]-1) ([long]$Matches[2])
            }else{Write-FactoryProgress 'upload'}
        } catch {}
    }
}
$script:factoryPublishEntered=$false
try {
    $inputData=[Console]::In.ReadToEnd() | ConvertFrom-Json
    . (Join-Path $PSScriptRoot 'Factory.Core.ps1')
    . (Join-Path $PSScriptRoot 'IntuneCulture.ps1')
    if($Action -eq 'StageUpdate'){. (Join-Path $PSScriptRoot 'PackageUpdate.ps1')}
    if($Action -in @('Discover','Variants','SyncCatalogue','Token','Publish','StageUpdate','SigningCertificates','InspectCustomSource')){. (Join-Path $PSScriptRoot 'Factory.Operations.ps1')}
    try {
        if($Action -eq 'Build'){Register-FactoryProgress $factoryBuildSteps;Write-FactoryProgress 'prepare'}
        if($Action -in @('Publish','StageUpdate')){Register-FactoryProgress $factoryPublishSteps}
    } catch {}
    $result=switch($Action){
        ImportCustomerCertificate { . (Join-Path $PSScriptRoot 'Console-Certificates.ps1'); Import-ConsoleCustomerCertificate $inputData }
        Discover { Get-FactoryRelease $inputData.recipe }
        Variants { Get-FactoryVariants $inputData.name }
        SyncCatalogue { Sync-FactoryCatalogue $inputData }
        Build { New-FactoryBuild $inputData }
        Publish { Invoke-FactoryIntuneOperation { $script:factoryPublishEntered=$true; Publish-FactoryBuild $inputData } }
        StageUpdate { Invoke-FactoryIntuneOperation { Stage-FactoryPackageUpdate $inputData } }
        Token { Invoke-FactoryIntuneOperation { Get-FactoryToken $inputData } }
        SigningCertificates { @{certificates=@(Get-FactorySigningCertificates)} }
        ValidateRecipe { Test-FactoryCustomScripts $inputData.recipe }
        ValidateSigning { Test-FactorySigningProfile $inputData }
        InspectCustomSource { Get-FactoryCustomBinaryEvidence $inputData }
    }
    [Console]::Out.WriteLine('FACTORY_RESULT:'+(@{ok=$true;result=$result}|ConvertTo-Json -Depth 30 -Compress))
} catch {
    $message=if($Action -eq 'ImportCustomerCertificate'){'Certificate operation failed; check the certificate, password and service permissions.'}else{$_.Exception.Message}
    if($inputData.credentials.clientSecret){$message=$message.Replace($inputData.credentials.clientSecret,'[redacted]')}
    if($inputData.clientSecret){$message=$message.Replace($inputData.clientSecret,'[redacted]')}
    $signatureDiagnosis=$script:FactorySignatureDiagnosis
    if($signatureDiagnosis -and $message -like ('Installer signature validation failed: '+$signatureDiagnosis.status+'.*')){
        if($signatureDiagnosis.message){$message+=' Windows reported: '+$signatureDiagnosis.message.Substring(0,[Math]::Min(300,$signatureDiagnosis.message.Length))}
        if($signatureDiagnosis.chain){$message+=' Certificate chain: '+$signatureDiagnosis.chain+'.'}
        if($signatureDiagnosis.status -eq 'UnknownError'){$message+=' The check was repeated twice. If the server cannot reach the certificate authority, try again later.'}
    }
    $failure=@{ok=$false;error=$message}
    $factoryCode=$_.Exception.Data['FactoryCode']
    if($factoryCode -is [string] -and $factoryCode -cmatch '^[A-Z0-9_]{1,80}$' -and $factoryCode -ceq $factoryCode.Trim()){$failure.code=$factoryCode}
    $candidateCount=$_.Exception.Data['FactoryCandidateCount']
    if($candidateCount -is [int] -and $candidateCount -ge 0){$failure.candidateCount=$candidateCount}
    # Only metadata actions emit upstream facts. Do not infer HTTP from translated messages.
    if($Action -in @('Discover','Variants','SyncCatalogue')){
        $sourceException=$_.Exception
        try {
            $exception=$sourceException
            $trustFailure=$false
            for($depth=0;$null -ne $exception -and $depth -lt 16;$depth++){
                if(($exception -is [Net.WebException] -and $exception.Status -eq [Net.WebExceptionStatus]::TrustFailure) -or $exception -is [Security.Authentication.AuthenticationException]){
                    $trustFailure=$true;break
                }
                $exception=$exception.InnerException
            }
            if($trustFailure){$failure.code='UPSTREAM_TLS_TRUST'}
            $exception=$sourceException
            for($depth=0;$null -ne $exception -and $depth -lt 16;$depth++){
                $isWeb=$exception -is [Net.WebException]
                $isHttp=$false
                for($exceptionType=$exception.GetType();$null -ne $exceptionType;$exceptionType=$exceptionType.BaseType){
                    if($exceptionType.FullName -eq 'System.Net.Http.HttpRequestException'){$isHttp=$true;break}
                }
                if(-not $trustFailure -and ($isWeb -or $isHttp)){
                    $failure.code='UPSTREAM_NETWORK'
                    $response=$exception.Response
                    $status=$null
                    if($response -and $response.StatusCode){$status=[int]$response.StatusCode}
                    elseif($exception.StatusCode){$status=[int]$exception.StatusCode}
                    if($null -ne $status){$failure.code='UPSTREAM_HTTP';$failure.httpStatus=$status}
                    if($response.ResponseUri){$failure.upstreamHost=$response.ResponseUri.Host}
                    elseif($response.RequestMessage.RequestUri){$failure.upstreamHost=$response.RequestMessage.RequestUri.Host}
                    $retryAfter=$null
                    if($response -is [Net.HttpWebResponse]){$retryAfter=$response.Headers['Retry-After']}
                    elseif($response.Headers.RetryAfter){$retryAfter=$response.Headers.RetryAfter.ToString()}
                    if($retryAfter){
                        $seconds=0.0
                        $date=[DateTimeOffset]::MinValue
                        if([double]::TryParse($retryAfter,[Globalization.NumberStyles]::AllowDecimalPoint,[Globalization.CultureInfo]::InvariantCulture,[ref]$seconds) -and $seconds -ge 0 -and -not [double]::IsInfinity($seconds)){
                            $failure.retryAfterSeconds=$seconds
                        }elseif([DateTimeOffset]::TryParse($retryAfter,[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::AssumeUniversal,[ref]$date)){
                            $failure.retryAfterSeconds=[Math]::Max(0,[Math]::Ceiling(($date.UtcDateTime-[DateTime]::UtcNow).TotalSeconds))
                        }
                    }
                    # Preserve exhausted-quota evidence using the existing bounded delay field.
                    # Reset headers alone are not evidence, and quota headers do not rate-limit a 503.
                    $remainingQuota=$null
                    $quotaReset=$null
                    if($response -is [Net.HttpWebResponse]){
                        $remainingQuota=$response.Headers['x-ratelimit-remaining']
                        $quotaReset=$response.Headers['x-ratelimit-reset']
                    }elseif($response.Headers){
                        $quotaValues=$null
                        if($response.Headers.TryGetValues('x-ratelimit-remaining',[ref]$quotaValues)){$remainingQuota=@($quotaValues)[0]}
                        $quotaValues=$null
                        if($response.Headers.TryGetValues('x-ratelimit-reset',[ref]$quotaValues)){$quotaReset=@($quotaValues)[0]}
                    }
                    if($status -in @(403,429) -and $remainingQuota -ceq '0'){
                        $quotaDelay=0.0
                        $resetSeconds=0.0
                        if([double]::TryParse($quotaReset,[Globalization.NumberStyles]::AllowDecimalPoint,[Globalization.CultureInfo]::InvariantCulture,[ref]$resetSeconds) -and $resetSeconds -ge 0 -and -not [double]::IsInfinity($resetSeconds) -and -not [double]::IsNaN($resetSeconds)){
                            $quotaDelay=[Math]::Min(21600.0,[Math]::Max(0.0,[Math]::Ceiling($resetSeconds-[DateTimeOffset]::UtcNow.ToUnixTimeSeconds())))
                        }
                        $existingDelay=if($failure.ContainsKey('retryAfterSeconds')){$failure.retryAfterSeconds}else{0.0}
                        $failure.retryAfterSeconds=[Math]::Min(21600.0,[Math]::Max($quotaDelay,$existingDelay))
                    }
                    break
                }
                $exception=$exception.InnerException
            }
        } catch {
            # Facts are best-effort; retain the original error and any code already extracted.
        }
    }
    if($Action -eq 'Publish' -and (-not $script:factoryPublishEntered -or $_.Exception.Data['FactoryUploadNotStarted'] -eq $true)){
        $failure.uploadAttempted=$false
        # The bridge exposes the code and the pre-write outcome, while retaining the original message.
        try {
            $exception=$_.Exception
            for($depth=0;$null -ne $exception -and $depth -lt 16 -and -not $failure.code;$depth++){
                $code=$exception.Data['FactoryCode']
                if($code -is [string] -and $code -cmatch '^[A-Z0-9_]{1,80}$'){$failure.code=$code;break}
                $status=$null
                if($exception.Response -and $exception.Response.StatusCode){$status=[int]$exception.Response.StatusCode}
                elseif($exception.GetType().FullName -eq 'System.Net.Http.HttpRequestException' -and $exception.StatusCode){$status=[int]$exception.StatusCode}
                if($null -ne $status){
                    $failure.code=if($status -in @(401,408,429) -or ($status -ge 500 -and $status -le 599)){'GRAPH_HTTP_TRANSIENT'}else{'GRAPH_HTTP_ERROR'}
                    break
                }
                if($exception -is [TimeoutException] -or ($exception -is [Net.WebException] -and $exception.Status -eq [Net.WebExceptionStatus]::Timeout)){
                    $failure.code='GRAPH_TIMEOUT'
                }elseif($exception -is [Net.Sockets.SocketException] -or ($exception -is [Net.WebException] -and $exception.Status -in @('ConnectFailure','NameResolutionFailure','ReceiveFailure','SendFailure','ConnectionClosed','KeepAliveFailure'))){
                    $failure.code='GRAPH_NETWORK'
                }elseif($exception.GetType().FullName -like 'Microsoft.Identity.Client.Msal*Exception'){
                    $failure.code='GRAPH_TOKEN_ACQUISITION'
                }
                $exception=$exception.InnerException
            }
            if(-not $failure.code -and $message -eq 'Unable to retrieve certificate access token from IntuneWin32App'){$failure.code='GRAPH_TOKEN_ACQUISITION'}
        } catch {
            # The unclassified error retains its original message and write evidence.
        }
    }
    [Console]::Out.WriteLine('FACTORY_RESULT:'+($failure|ConvertTo-Json -Compress))
    exit 1
}
