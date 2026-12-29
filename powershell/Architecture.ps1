function Convert-FactoryArchitecture([string]$Value){
    switch($Value.Trim().ToLowerInvariant()){
        {$_ -in @('x86','i386','i686','intel','32-bit')} {'x86';break}
        {$_ -in @('x64','amd64','64-bit')} {'x64';break}
        {$_ -in @('arm64','aarch64')} {'arm64';break}
        {$_ -in @('arm64ec','arm64x','neutral')} {$_;break}
        default {'unknown'}
    }
}
function Get-FactoryPEArchitecture([string]$Path){
    $stream=[IO.File]::Open($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    $reader=New-Object IO.BinaryReader($stream)
    try{
        if($stream.Length -lt 64 -or $reader.ReadUInt16() -ne 0x5A4D){throw 'Not a valid executable image'}
        $stream.Position=0x3C;$offset=$reader.ReadUInt32()
        if($offset -gt 1048576 -or $offset+24 -gt $stream.Length){throw 'Executable header offset is invalid'}
        $stream.Position=$offset;if($reader.ReadUInt32() -ne 0x4550){throw 'Executable PE signature is invalid'}
        $machine=$reader.ReadUInt16();$sections=$reader.ReadUInt16()
        $stream.Position=$offset+20;$optionalSize=$reader.ReadUInt16();$optional=$offset+24
        if($optional+$optionalSize -gt $stream.Length -or $sections -gt 96){throw 'Executable headers are truncated'}
        $architecture=switch($machine){0x14C{'x86'} 0x8664{'x64'} 0xAA64{'arm64'} 0xA641{'arm64ec'} 0xA64E{'arm64x'} default{'unknown'}}
        # IL-only AnyCPU is neutral; required/preferred 32-bit EXEs are x86 evidence.
        if($architecture -eq 'x86' -and $optionalSize -ge 216){
            $stream.Position=$optional;$magic=$reader.ReadUInt16()
            if($magic -eq 0x10B){
                $stream.Position=$optional+208;$clrRva=$reader.ReadUInt32()
                if($clrRva){for($i=0;$i -lt $sections;$i++){
                    $section=$optional+$optionalSize+40*$i;if($section+40 -gt $stream.Length){throw 'Executable section table is truncated'}
                    $stream.Position=$section+8;$virtualSize=$reader.ReadUInt32();$virtualAddress=$reader.ReadUInt32();$rawSize=$reader.ReadUInt32();$rawOffset=$reader.ReadUInt32()
                    if($clrRva -ge $virtualAddress -and $clrRva -lt $virtualAddress+[Math]::Max($virtualSize,$rawSize)){
                        $flagsOffset=[long]$rawOffset+$clrRva-$virtualAddress+16;if($flagsOffset+4 -gt $stream.Length){throw 'Managed executable header is truncated'}
                        $stream.Position=$flagsOffset;$flags=$reader.ReadUInt32();if(($flags -band 1) -and -not ($flags -band 0x20002)){$architecture='neutral'};break
                    }
                }}
            }
        }
        $architecture
    }finally{$reader.Dispose();$stream.Dispose()}
}
function Get-FactoryMsiArchitecture([string]$Path){
    $installer=New-Object -ComObject WindowsInstaller.Installer;$database=$null;$summary=$null
    try{
        $database=$installer.GetType().InvokeMember('OpenDatabase','InvokeMethod',$null,$installer,@($Path,0))
        $summary=$database.SummaryInformation(0);$template=[string]$summary.Property(7)
        $platform=$template.Split(';')[0].Trim();if(-not $platform){$platform='Intel'}
        Convert-FactoryArchitecture $platform
    }finally{foreach($object in @($summary,$database,$installer)){if($object){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($object)}}}
}
function Test-FactoryArchitectureMatch([string]$Observed,[string]$Expected,$Registration=$null,[string]$Path='',[object[]]$PeerRegistrations=@(),[switch]$RegistrationOnly){
    $observed=Convert-FactoryArchitecture $Observed;$expected=Convert-FactoryArchitecture $Expected
    # Installer, MSI, MSIX and explicit-file callers retain strict matching.
    if($observed -ne 'neutral' -or $null -eq $Registration){
        return ($observed -ne 'unknown') -and ($observed -eq $expected -or ($expected -eq 'arm64' -and $observed -in @('arm64ec','arm64x')))
    }
    $host64=[Environment]::Is64BitOperatingSystem
    $nativeRoot=if($env:ProgramW6432){$env:ProgramW6432}else{$env:ProgramFiles}
    $x86Root=if(${env:ProgramFiles(x86)}){${env:ProgramFiles(x86)}}else{$env:ProgramFiles}
    # Keep path handling local to this helper so detection and removal embed the same rules.
    $classify={param($Location,$Executable,[bool]$AllowMissingExecutable=$false,[bool]$IsPeer=$false)
        $result=@{root='custom';source='registration';file='';reason=''}
        $location=[Environment]::ExpandEnvironmentVariables([string]$Location).Trim()
        if($location.Length -ge 2 -and $location.StartsWith('"') -and $location.EndsWith('"')){$location=$location.Substring(1,$location.Length-2).Trim()}
        $location=$location.Replace('/','\')
        try{
            if($location -and $location -notmatch '^[A-Za-z]:\\[^:*?"<>|\r\n]*$') {throw 'Invalid local path'}
            if($Executable){
                if($Executable -notmatch '^[A-Za-z]:\\'){throw 'Invalid executable path'}
                $result.file=[IO.Path]::GetFullPath($Executable)
            }elseif(-not $AllowMissingExecutable){throw 'Missing executable path'}
            if($location){
                $location=[IO.Path]::GetFullPath($location).TrimEnd('\')
                if(-not $IsPeer -and $result.file -and -not $result.file.StartsWith($location+'\',[StringComparison]::OrdinalIgnoreCase)){$result.reason='executable is outside the registered install location'}
            }elseif($result.file){$location=[IO.Path]::GetDirectoryName($result.file).TrimEnd('\');$result.source='executable'}
            if($x86Root -and ($location+'\').StartsWith([IO.Path]::GetFullPath($x86Root).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){$result.root='x86'}
            elseif($host64 -and $nativeRoot -and ($location+'\').StartsWith([IO.Path]::GetFullPath($nativeRoot).TrimEnd('\')+'\',[StringComparison]::OrdinalIgnoreCase)){$result.root='native64'}
        }catch{$result.reason='registered install location is not a valid absolute local path'}
        $result
    }
    $evidence=& $classify $Registration.installLocation $Path ([bool]$RegistrationOnly)
    $view=[string]$Registration.view;$root=$evidence.root;$effective='neutral';$ambiguous=$evidence.reason;$competing=$false
    if(-not $ambiguous -and (($view -eq 'Registry32' -and $root -eq 'native64') -or ($view -eq 'Registry64' -and ($root -eq 'x86' -or -not $host64)))){$ambiguous='registry view and install root or OS bitness conflict'}
    if(-not $ambiguous -and $host64 -and $view -notin @('Registry32','Registry64','Default') -and $root -eq 'custom'){$ambiguous='registry view and Program Files evidence are unavailable'}
    foreach($peer in $PeerRegistrations){
        $peerFile='';$icon=[Environment]::ExpandEnvironmentVariables(([string]$peer.icon).Trim())
        if($icon -match '^"([A-Za-z]:\\[^"\r\n]+\.exe)"(?:\s*,\s*-?\d+)?$' -or $icon -match '^([A-Za-z]:\\[^"\r\n]+\.exe)(?:\s*,\s*-?\d+)?$'){$peerFile=$Matches[1]}
        # A peer may be MSI or have only an icon; its view/folder can still distinguish builds.
        $peerEvidence=& $classify $peer.installLocation $peerFile $true $true
        # Multiple keys for the same file in one view describe one installation.
        if($peer.view -ieq $view -and $evidence.file -and $peerEvidence.file -ieq $evidence.file){continue}
        $otherView=($view -eq 'Registry64' -and $peer.view -eq 'Registry32') -or ($view -eq 'Registry32' -and $peer.view -eq 'Registry64')
        $otherRoot=($root -eq 'native64' -and $peerEvidence.root -eq 'x86') -or ($root -eq 'x86' -and $peerEvidence.root -eq 'native64')
        $peerConflict=($peer.view -eq 'Registry32' -and $peerEvidence.root -eq 'native64') -or ($peer.view -eq 'Registry64' -and ($peerEvidence.root -eq 'x86' -or -not $host64))
        if($peerEvidence.reason -or $peerConflict -or -not ($otherView -or $otherRoot)){
            if(-not $ambiguous){$ambiguous='competing registrations do not establish a distinct application architecture'}
            break
        }
        $competing=$true
    }
    if(-not $host64 -or $view -eq 'Registry32' -or $root -eq 'x86'){$effective='x86'}
    elseif($competing){
        if($view -eq 'Registry64' -or $root -eq 'native64'){$effective='x64'}
        elseif(-not $ambiguous){$ambiguous='competing registrations do not establish a distinct application architecture'}
    }
    if($expected -notin @('x86','x64')){$ambiguous='neutral managed metadata does not establish the requested native architecture'}
    if((Test-Path variable:Explain) -and $Explain){Write-Host ('Registered neutral architecture: view='+$view+'; installRoot='+$root+'; rootSource='+$evidence.source+'; OS64='+$host64+'; competing='+$competing+'; effective='+$effective+'; expected='+$expected+'; registrationOnly='+[bool]$RegistrationOnly+$(if($ambiguous){'; ambiguous='+$ambiguous}))}
    if($ambiguous){throw ('Registered executable has no unambiguous application architecture; configure an explicit detection probe: '+$ambiguous)}
    # Registration-only evidence can exclude a build, never establish installation.
    if($RegistrationOnly -and ($effective -eq 'neutral' -or $effective -eq $expected)){throw 'Matching registration has no verifiable executable or MSI identity; configure an explicit detection probe'}
    ($effective -eq 'neutral' -or $effective -eq $expected)
}
function Get-FactoryArchitectureEvidence($Recipe,$Release,[string]$Installer,[string]$VerifiedHash='',$Msix=$null){
    $application=Convert-FactoryArchitecture $Recipe.architecture
    if($application -notin @('x86','x64','arm64')){throw 'Application architecture is unsupported'}
    $releaseArchitecture=Convert-FactoryArchitecture $Release.architecture
    if($releaseArchitecture -ne 'unknown' -and $releaseArchitecture -ne 'neutral' -and $releaseArchitecture -ne $application){throw 'Discovered source architecture differs from the application recipe'}
    $kind=if($Release.type -eq 'script'){'script'}elseif([IO.Path]::GetExtension($Installer) -in @('.msix','.appx','.msixbundle','.appxbundle')){'msix'}elseif([IO.Path]::GetExtension($Installer) -eq '.msi'){'msi'}elseif([IO.Path]::GetExtension($Installer) -eq '.msp'){'msp'}else{'pe'}
    # A patch declares no platform; the device check confirms the architecture of the installed product it updates.
    if($kind -eq 'msix' -and -not $Msix){$Msix=Read-FactoryMsix $Installer -Architecture $application}
    $observed=if($kind -in @('script','msp')){'neutral'}elseif($kind -eq 'msix'){$Msix.architecture}elseif($kind -eq 'msi'){Get-FactoryMsiArchitecture $Installer}else{Get-FactoryPEArchitecture $Installer}
    $bundleOn32BitOnly=$Msix -and (Test-FactoryMsixBundle32BitOnly $Msix $application)
    if($Recipe.installerArchitecture -and -not (Test-FactoryArchitectureMatch $observed $Recipe.installerArchitecture)){throw 'Installer architecture differs from the explicit bootstrapper declaration'}
    $native=Test-FactoryArchitectureMatch $observed $application
    if($application -eq 'arm64' -and $kind -notin @('script','msp') -and -not ($kind -eq 'msix' -and $observed -eq 'neutral') -and -not $native){
        if(-not $Recipe.installerArchitecture -or -not $Recipe.detectionPath -or -not $Recipe.detectionFile){throw 'ARM64 needs a verified native installer or an explicit bootstrapper architecture and an installed executable detection path'}
    }
    @{schemaVersion=1;applicationArchitecture=$application;installerArchitecture=$observed;installerKind=$kind;installerSha256=if($kind -eq 'script'){$Release.sha256}elseif($VerifiedHash){$VerifiedHash}else{(Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash};policy=if($Recipe.installerArchitecture){$Recipe.installerArchitecture}else{'observe'};applicationEvidence=if($kind -eq 'script'){'script-target-only'}elseif($native){'installer-native'}else{'endpoint-probe-required'};targetArchitectures=@(if($application -eq 'x86' -and -not $bundleOn32BitOnly){'x86';'x64'}else{$application});endpointTested=$false;probe=@{path=$Recipe.detectionPath;file=$Recipe.detectionFile}}
}
function Get-FactoryInstalledArchitectureExpression($Recipe,$Release){
    # Reviewed multi-architecture setup installs the native executable on x64.
    # Retain existing x86 profiles without mistaking the setup launcher for its payload.
    if($Recipe.architecture -eq 'x86' -and $Release.applicationArchitectures -contains 'x64' -and $Release.applicationArchitectures -contains 'x86'){
        return "`$(if ([Environment]::Is64BitOperatingSystem) { 'x64' } else { 'x86' })"
    }
    Quote-PS ([string]$Recipe.architecture)
}
