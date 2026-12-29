param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
function Assert($Condition,[string]$Message){if(-not $Condition){throw $Message}}
function Expect-Failure($Action,[string]$Fragment){
    $message=$null
    try{& $Action}catch{$message=$_.Exception.Message}
    if(-not $message -or -not $message.Contains($Fragment)){throw "Expected '$Fragment'; got '$message'"}
}
# The transport policy applies to any approved download host, independent of application/provider.
foreach($hostName in @('vendor.example','mirror.example','assets.example')){
    $url="http://${hostName}/releases/1.2.3/setup%20x64.msi?channel=stable&token=a%2Bb"
    $secure=Resolve-FactoryDownloadUri $url @($hostName)
    Assert ($secure.Scheme -eq 'https' -and $secure.Port -eq 443 -and $secure.DnsSafeHost -eq $hostName) 'HTTP source was not upgraded on the exact approved host'
    Assert ($secure.PathAndQuery -eq ([uri]$url).PathAndQuery) 'Upgrade changed the installer path or query'
    Assert ((Resolve-FactoryDownloadUri $secure.AbsoluteUri @($hostName)).AbsoluteUri -eq $secure.AbsoluteUri) 'HTTPS URL changed'
}
Assert ((Resolve-FactoryDownloadUri 'http://vendor.example:80/setup.msi' @('vendor.example')).Port -eq 443) 'Explicit default HTTP port was not upgraded'
Expect-Failure {Resolve-FactoryDownloadUri 'http://unapproved.example/setup.msi' @('vendor.example')} 'host is not approved'
Expect-Failure {Resolve-FactoryDownloadUri 'https://unapproved.example/setup.msi' @('vendor.example') $false} 'host is not approved'
Expect-Failure {Resolve-FactoryDownloadUri 'https://vendor.example.evil.example/setup.msi' @('vendor.example')} 'host is not approved'
Expect-Failure {Resolve-FactoryDownloadUri 'http://vendor.example/setup.msi' @('vendor.example') $false} 'redirects to HTTP'
Expect-Failure {Resolve-FactoryDownloadUri 'ftp://vendor.example/setup.msi' @('vendor.example')} 'requires HTTPS'
Expect-Failure {Resolve-FactoryDownloadUri 'http://vendor.example:8080/setup.msi' @('vendor.example')} 'default port 80'
Expect-Failure {Resolve-FactoryDownloadUri 'https://vendor.example:8443/setup.msi' @('vendor.example')} 'port 443'
Expect-Failure {Resolve-FactoryDownloadUri 'http://user:password@vendor.example/setup.msi' @('vendor.example')} 'must not contain credentials'
Expect-Failure {Resolve-FactoryDownloadUri '/setup.msi' @('vendor.example')} 'absolute HTTPS'
# Icons follow the same transport policy on the host the reviewed recipe names, so a catalogue icon
# hosted anywhere but GitHub packages instead of failing the build after the installer is downloaded.
$catalogueIconHosts=@('raw.githubusercontent.com','github.com','objects.githubusercontent.com')
foreach($iconUrl in @('https://upload.wikimedia.org/wikipedia/commons/5/53/Icon.png','https://cdn.vendor.example/brand/icon.png')){
    $iconHosts=Get-FactoryIconHosts $iconUrl
    Assert ((Resolve-FactoryDownloadUri $iconUrl $iconHosts).DnsSafeHost -eq ([uri]$iconUrl).DnsSafeHost) 'Recipe icon host was not approved for its own icon'
    foreach($known in $catalogueIconHosts){Assert ($iconHosts -contains $known) 'Catalogue icon hosts were dropped'}
    Expect-Failure {Resolve-FactoryDownloadUri 'https://elsewhere.example/icon.png' $iconHosts $false} 'host is not approved'
}
Assert ((Get-FactoryIconHosts 'https://raw.githubusercontent.com/icons/main/app.png').Count -eq $catalogueIconHosts.Count) 'A catalogue icon host was approved twice'
# Nothing else becomes approved: a URL the transport would reject anyway adds no host.
foreach($rejected in @('http://vendor.example/icon.png','https://user:password@vendor.example/icon.png','not-a-url','')){
    Assert ((Get-FactoryIconHosts $rejected).Count -eq $catalogueIconHosts.Count) "Rejected icon URL approved a host: $rejected"
}
Expect-Failure {Resolve-FactoryDownloadUri 'https://upload.wikimedia.org/icon.png' (Get-FactoryIconHosts 'https://cdn.vendor.example/icon.png') $false} 'host is not approved'
$destination=Join-Path $Scratch 'must-not-exist.msi'
Expect-Failure {Receive-FactoryFile 'http://127.0.0.1/setup.msi' $destination @('127.0.0.1')} 'Private network downloads'
Expect-Failure {Receive-FactoryFile 'https://unapproved.example/setup.msi' $destination @('vendor.example')} 'host is not approved'
Assert (-not(Test-Path -LiteralPath $destination)) 'Rejected transport created a download file'
# A host limiting requests is asked again after the delay it names, three attempts at most and a minute per wait.
Assert ((Get-FactoryDownloadRetryDelay 429 '7' 1) -eq 7) 'Retry-After seconds were not honoured'
Assert ((Get-FactoryDownloadRetryDelay 503 '' 1) -eq 5 -and (Get-FactoryDownloadRetryDelay 503 '' 2) -eq 10) 'A missing Retry-After did not back off'
Assert ((Get-FactoryDownloadRetryDelay 429 '3600' 1) -eq 60) 'A long Retry-After was not capped'
Assert ((Get-FactoryDownloadRetryDelay 429 ([DateTimeOffset]::UtcNow.AddSeconds(20).ToString('r')) 1) -in 18..21) 'A Retry-After date was not honoured'
Assert ($null -eq (Get-FactoryDownloadRetryDelay 429 '1' 3)) 'A fourth attempt was allowed'
foreach($status in @(403,404,500)){Assert ($null -eq (Get-FactoryDownloadRetryDelay $status '1' 1)) "HTTP $status was retried"}
# The download loop itself, against scripted responses. These replace the network functions, so they run last.
function Assert-FactoryPublicHost([string]$HostName){}
$script:sleeps=@();function Start-Sleep([int]$Seconds){$script:sleeps+=$Seconds}
$script:responses=[Collections.Generic.Queue[object]]::new()
$script:requests=@()
function Send-FactoryDownloadRequest([uri]$Uri){$script:requests+=$Uri.AbsoluteUri;$script:responses.Dequeue()}
function Add-Response([int]$Status,[hashtable]$Headers=@{},[byte[]]$Body=[byte[]]@()){
    $response=[pscustomobject]@{StatusCode=$Status;Headers=$Headers;ContentLength=[long]$Body.Length;Body=$Body}
    $response | Add-Member ScriptMethod Close {}
    $response | Add-Member ScriptMethod GetResponseStream {[IO.MemoryStream]::new($this.Body)}
    $script:responses.Enqueue($response)
}
# SourceForge selects a mirror on each request, including profiles saved with a different mirror.
# Exercise the full redirect loop and persisted bytes rather than just checking a hostname helper.
foreach($approvedSource in @('downloads.sourceforge.net','sourceforge.net','deac-fra.dl.sourceforge.net')){
    $script:requests=@()
    $download='https://downloads.sourceforge.net/project/crystaldiskmark/9.0.3/CrystalDiskMark9_0_3.exe'
    $mirror='https://sf-eu-introserv-1.dl.sourceforge.net/project/crystaldiskmark/9.0.3/CrystalDiskMark9_0_3.exe?viasf=1'
    $fallback='https://netix.dl.sourceforge.net/project/crystaldiskmark/9.0.3/CrystalDiskMark9_0_3.exe?viasf=1'
    Add-Response 302 @{'Location'=$mirror};Add-Response 307 @{'Location'=$fallback};Add-Response 200 @{} ([byte[]](1..16))
    $saved=Join-Path $Scratch "$approvedSource.exe"
    Receive-FactoryFile $download $saved @($approvedSource)
    Assert (([IO.File]::ReadAllBytes($saved) -join ',') -eq ((1..16) -join ',')) 'SourceForge mirror download changed the payload'
    Assert (($script:requests -join ',') -eq (@($download,$mirror,$fallback) -join ',')) 'SourceForge redirects did not follow the provider URLs'
}
# SourceForge approval is scoped to its download infrastructure, not arbitrary subdomains or hosts.
foreach($redirect in @(
    'https://sf-eu-introserv-1.dl.sourceforge.net.evil.example/setup.exe',
    'https://evil.sourceforge.net/setup.exe',
    'https://nested.mirror.dl.sourceforge.net/setup.exe',
    'https://dl.sourceforge.net/setup.exe',
    'https://unapproved.example/setup.exe'
)){
    $script:requests=@()
    Add-Response 302 @{'Location'=$redirect}
    $saved=Join-Path $Scratch 'rejected-sourceforge.exe'
    Expect-Failure {Receive-FactoryFile $download $saved @('downloads.sourceforge.net')} 'host is not approved'
    Assert ($script:requests.Count -eq 1 -and -not (Test-Path -LiteralPath $saved)) 'An unapproved redirect was requested or saved'
}
foreach($hosts in @(@('vendor.example'),@('project.sourceforge.net'),@('downloads.sourceforge.net.evil.example'))){
    Expect-Failure {Resolve-FactoryDownloadUri $download $hosts} 'host is not approved'
}
Expect-Failure {Resolve-FactoryDownloadUri 'http://netix.dl.sourceforge.net/setup.exe' @('downloads.sourceforge.net') $false} 'redirects to HTTP'
Expect-Failure {Resolve-FactoryDownloadUri 'https://netix.dl.sourceforge.net:8443/setup.exe' @('downloads.sourceforge.net') $false} 'port 443'
Expect-Failure {Resolve-FactoryDownloadUri 'https://user:password@netix.dl.sourceforge.net/setup.exe' @('downloads.sourceforge.net') $false} 'must not contain credentials'
Add-Response 429 @{'Retry-After'='2'};Add-Response 503;Add-Response 200 @{} ([byte[]](1..16))
$saved=Join-Path $Scratch 'icon.png'
Receive-FactoryFile 'https://icons.example/icon.png' $saved @('icons.example') 1048576 'Icon'
Assert ((Get-Item -LiteralPath $saved).Length -eq 16) 'The download that followed two refusals was not saved'
Assert (($script:sleeps -join ',') -eq '2,10') "Unexpected waits: $($script:sleeps -join ',')"
$script:sleeps=@();1..3 | ForEach-Object {Add-Response 429}
Expect-Failure {Receive-FactoryFile 'https://icons.example/icon.png' (Join-Path $Scratch 'refused.png') @('icons.example') 1048576 'Icon'} 'Icon download returned HTTP 429 from icons.example. The host was still refusing requests after 3 attempts.'
Assert ($script:responses.Count -eq 0 -and $script:sleeps.Count -eq 2) 'A refused download was not tried exactly three times'
Add-Response 404
Expect-Failure {Receive-FactoryFile 'https://icons.example/icon.png' (Join-Path $Scratch 'missing.png') @('icons.example') 1048576 'Icon'} 'Icon download returned HTTP 404 from icons.example. The icon is missing at the URL in the recipe.'
Add-Response 404
Expect-Failure {Receive-FactoryFile 'https://vendor.example/setup.msi' (Join-Path $Scratch 'setup.msi') @('vendor.example')} 'Installer download returned HTTP 404 from vendor.example. The installer is missing'
Assert (-not(Test-Path -LiteralPath (Join-Path $Scratch 'refused.png'))) 'A refused download created a file'
Write-Output 'DOWNLOAD_TRANSPORT_CHECKS_PASSED'
