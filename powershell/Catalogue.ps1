function Get-FactoryEvergreenInstallerFormat($Candidate){
    $property=$Candidate.PSObject.Properties['Type']
    $declared=if($property){([string]$property.Value).ToLowerInvariant().TrimStart('.')}else{''}
    $uri=$null
    $extension=if([uri]::TryCreate([string]$Candidate.URI,[UriKind]::Absolute,[ref]$uri)){[IO.Path]::GetExtension($uri.AbsolutePath).TrimStart('.').ToLowerInvariant()}else{''}
    $type=if($declared -in @('msi','exe','zip','msix','appx','msp','msixbundle','appxbundle')){$declared}else{$extension}
    $normal=$type -replace '^(msix|appx)bundle$','$1'
    $format=if($normal -in @('msix','appx')){if($type -ne $normal -or $extension -in @('msixbundle','appxbundle')){'bundle'}elseif($extension -in @('msix','appx')){'standalone'}else{'unknown'}}
    @{type=$normal;packageFormat=$format}
}
function Get-FactoryVariants([string]$Name){
    if($Name -notmatch '^[A-Za-z0-9.]+$'){throw 'Invalid Evergreen name'}
    Import-FactoryModule Evergreen '2608.2847.0'
    $evergreenStream=@(Get-EvergreenApp -Name $Name -ErrorAction Continue 2>&1)
    $evergreenFailure=@($evergreenStream | Where-Object {$_ -is [Management.Automation.ErrorRecord] -and -not ($_.InvocationInfo -and $_.InvocationInfo.MyCommand -and $_.InvocationInfo.MyCommand.Name -like 'ConvertTo-*')});if($evergreenFailure.Count){throw $evergreenFailure[0].Exception}
    $evergreenItems=@($evergreenStream | Where-Object {$null -ne $_ -and $_ -isnot [Management.Automation.ErrorRecord]})
    $items=@(foreach($candidate in $evergreenItems){
        if(-not $candidate.URI){continue}
        $format=Get-FactoryEvergreenInstallerFormat $candidate
        $metadata=@{};foreach($property in $candidate.PSObject.Properties){if($property.Name -notin @('URI','Version','Architecture','Hash','SHA256')){$metadata[$property.Name]=[string]$property.Value}}
        $hash='';foreach($property in @('SHA256','Hash')){if([string]$candidate.$property -match '^[a-fA-F0-9]{64}$'){$hash=[string]$candidate.$property;break}}
        @{version=[string]$candidate.Version;uri=[string]$candidate.URI;type=$format.type;packageFormat=$format.packageFormat;architecture=[string]$candidate.Architecture;sha256=$hash;metadata=$metadata;source='evergreen'}
    })
    @{items=$items}
}
function Sync-FactoryCatalogue($InputData){
    $dir=[IO.Path]::GetFullPath($InputData.outputRoot);New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $msix=Join-Path $dir ('source-'+[guid]::NewGuid().ToString()+'.msix')
    Receive-FactoryFile 'https://cdn.winget.microsoft.com/cache/source2.msix' $msix @('cdn.winget.microsoft.com') 104857600
    try{
        $sig=Get-AuthenticodeSignature -LiteralPath $msix
        if($sig.Status -ne 'Valid' -or -not (Test-FactorySignerIdentity $sig.SignerCertificate 'CN=Microsoft Corporation')){throw 'WinGet catalogue signature verification failed'}
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive=[IO.Compression.ZipFile]::OpenRead($msix)
        try{$entry=$archive.GetEntry('Public/index.db');if(-not $entry -or $entry.Length -gt 104857600){throw 'WinGet index missing or too large'};$index=Join-Path $dir 'index.db';[IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$index,$true)}finally{$archive.Dispose()}
    }finally{Remove-Item -LiteralPath $msix -Force}
    # Evergreen definitions follow the latest upstream release. A failed update keeps the installed definitions.
    $evergreenError=$null
    try{Import-FactoryModule Evergreen '2608.2847.0';Update-FactoryEvergreenApps $env:EVERGREEN_APPS_PATH}catch{$evergreenError=$_.Exception.Message}
    @{indexPath=$index;updatedAt=(Get-Date).ToUniversalTime().ToString('o');evergreenError=$evergreenError}
}
