$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
[Console]::InputEncoding=New-Object System.Text.UTF8Encoding $false
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding $false
$OutputEncoding=[Console]::OutputEncoding
foreach($builtin in @('Microsoft.PowerShell.Utility','Microsoft.PowerShell.Management','Microsoft.PowerShell.Security')){
    Import-Module (Join-Path $PSHOME ('Modules\'+$builtin+'\'+$builtin+'.psd1')) -Force
}
$job=[Console]::In.ReadToEnd() | ConvertFrom-Json
function Canonical($Value){
    if($null -eq $Value){return $null}
    if($Value -is [string] -or $Value.GetType().IsValueType){return $Value}
    if($Value -is [Collections.IDictionary]){$keys=@($Value.Keys)}
    elseif($Value -is [Collections.IEnumerable]){
        # AST shapes and token streams contain tens of thousands of primitive values.
        # Keep their order and JSON representation without a pipeline/function call per token.
        $items=New-Object 'Collections.Generic.List[object]'
        foreach($item in $Value){
            if($null -eq $item -or $item -is [string] -or $item.GetType().IsValueType){$items.Add($item)}
            else{$items.Add((Canonical $item))}
        }
        return ,$items.ToArray()
    }
    else{$keys=@($Value.PSObject.Properties.Name)}
    $result=[ordered]@{};foreach($key in @($keys | Sort-Object)){$result[$key]=Canonical $Value.$key};$result
}
function Digest($Value){
    $json=ConvertTo-Json -InputObject (Canonical $Value) -Depth 100 -Compress
    $sha=[Security.Cryptography.SHA256]::Create()
    try{([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($json)))).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}
}
function ScriptText([string]$Path,[bool]$AllowGeneratorJson=$false){
    $text=(Get-Content -LiteralPath $Path -Raw -Encoding UTF8).TrimStart([char]0xFEFF) -replace '\r\n?',"`n" -replace '(?ms)^# SIG # Begin signature block.*?^# SIG # End signature block\s*',''
    # Only named generator-owned data with named-field consumers is order-independent:
    # Detection.ps1: FactoryRegisteredProducts and identities; Patch.ps1: factoryTargets;
    # RunningAppPolicy.ps1: FactoryRunningAppPolicy; UpdateResilience.ps1: script:FactoryUpdateResilience.
    # Arbitrary custom literals and scripts capable of observing property order stay byte-for-byte.
    $orderObservable=$text -match '(?i)\.PSObject\b|\.Properties\s*\[|\.\s*\$|Get-Member|Select-Object\s+\*|ConvertTo-Json|ConvertTo-Csv|Export-Csv|ConvertTo-Html|ConvertTo-Xml|Export-Clixml|Out-String|Out-File|Format-(?:List|Table|Custom|Wide)|Invoke-Expression|\s-f\s|@(?:FactoryRegisteredProducts|identities|factoryTargets|FactoryRunningAppPolicy|script:FactoryUpdateResilience)\b'
    if($AllowGeneratorJson -and -not $orderObservable){
        $text=[regex]::Replace($text,'(?im)(?<prefix>\$(?:FactoryRegisteredProducts|identities|factoryTargets|FactoryRunningAppPolicy|script:FactoryUpdateResilience)\s*=\s*\[Text.Encoding\]::UTF8.GetString\(\[Convert\]::FromBase64String\('')(?<data>[A-Za-z0-9+/=]+)(?<suffix>''\)\)\s*\|\s*ConvertFrom-Json)',[Text.RegularExpressions.MatchEvaluator]{param($match)
            $value=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($match.Groups['data'].Value)) | ConvertFrom-Json
            $match.Groups['prefix'].Value+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject (Canonical $value) -Depth 100 -Compress)))+$match.Groups['suffix'].Value
        })
    }
    $text.TrimEnd()
}
function ScriptHash([string]$Path,[bool]$AllowGeneratorJson=$false){
    $text=ScriptText $Path $AllowGeneratorJson
    $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($text,[ref]$tokens,[ref]$errors)
    if($errors){throw 'Cannot fingerprint an invalid PowerShell artifact'}
    # Elide annotations only in this closed, provably direct-field consumer. General
    # generated/custom scripts may pass aliases or whole objects to unknown consumers;
    # indexed/dynamic access, reflection, serialization, splatting and formatting keep all fields.
    $unusedAnnotations=@()
    $statements=@($ast.EndBlock.Statements)
    if($statements.Count -eq 2 -and $statements[0] -is [Management.Automation.Language.AssignmentStatementAst] -and
       $statements[0].Left -is [Management.Automation.Language.VariableExpressionAst] -and
       $statements[0].Left.VariablePath.UserPath -ieq 'FactoryRegisteredProducts' -and
       $statements[1] -is [Management.Automation.Language.PipelineAst]){
        $elements=@($statements[1].PipelineElements)
        if($elements.Count -eq 2 -and $elements[0] -is [Management.Automation.Language.CommandExpressionAst] -and
           $elements[0].Expression -is [Management.Automation.Language.VariableExpressionAst] -and
           $elements[0].Expression.VariablePath.UserPath -ieq 'FactoryRegisteredProducts' -and
           $elements[1] -is [Management.Automation.Language.CommandAst] -and
           $elements[1].GetCommandName() -ieq 'ForEach-Object' -and $elements[1].CommandElements.Count -eq 2 -and
           $elements[1].CommandElements[1] -is [Management.Automation.Language.ScriptBlockExpressionAst]){
            $body=$elements[1].CommandElements[1].ScriptBlock
            $commands=@($body.FindAll({param($node) $node -is [Management.Automation.Language.CommandAst]},$true))
            $variables=@($body.FindAll({param($node) $node -is [Management.Automation.Language.VariableExpressionAst]},$true))
            $member=if($commands.Count -eq 1 -and $commands[0].GetCommandName() -ieq 'Write-Output' -and $commands[0].CommandElements.Count -eq 2){$commands[0].CommandElements[1]}else{$null}
            if($body.EndBlock.Statements.Count -eq 1 -and -not $body.BeginBlock -and -not $body.ProcessBlock -and
               $variables.Count -eq 1 -and $member -is [Management.Automation.Language.MemberExpressionAst] -and
               $member.Expression -is [Management.Automation.Language.VariableExpressionAst] -and
               $member.Expression.VariablePath.UserPath -eq '_' -and
               $member -isnot [Management.Automation.Language.InvokeMemberExpressionAst] -and
               $member.Member -is [Management.Automation.Language.StringConstantExpressionAst] -and
               $member.Member.Value -in @('name','publisher','registryKey','binaryProductNames','binaryCompanyName','binaryFileName','versionSource','provenance','installer')){
                $unusedAnnotations=@('provenance','installer' | Where-Object {$_ -ine $member.Member.Value})
            }
        }
    }
    if($unusedAnnotations.Count){
        $text=[regex]::Replace($text,'(?m)(?<prefix>\$FactoryRegisteredProducts\s*=\s*[^\r\n]*?FromBase64String\('')(?<data>[A-Za-z0-9+/=]+)(?<suffix>''\)\)\s*\|\s*ConvertFrom-Json)',[Text.RegularExpressions.MatchEvaluator]{param($match)
            $value=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($match.Groups['data'].Value)) | ConvertFrom-Json
            foreach($profile in @($value)){if($null -eq $profile){continue};foreach($annotation in $unusedAnnotations){$profile.PSObject.Properties.Remove($annotation)}}
            $match.Groups['prefix'].Value+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject (Canonical $value) -Depth 100 -Compress)))+$match.Groups['suffix'].Value
        })
    }
    $ast=[Management.Automation.Language.Parser]::ParseInput($text,[ref]$tokens,[ref]$errors)

    # Tree shape preserves statement boundaries: deleting newline tokens alone is unsafe.
    $shape=@($ast.FindAll({param($node) $true},$true) | ForEach-Object {$_.GetType().Name})
    $values=@($tokens | Where-Object {$_.Kind -notin @('NewLine','Comment','EndOfInput','Semi')} | ForEach-Object {@([string]$_.Kind,$_.Text)})
    Digest @{shape=$shape;tokens=$values}
}
. (Join-Path $job.root 'powershell/Architecture.ps1')
. (Join-Path $job.root 'powershell/PublicationRequirements.ps1')
function Get-ContentFingerprints($Build){
    $allowGeneratorJson=$Build.recipe.detectionMode -eq 'automatic'
    # Canonicalizing embedded JSON is only valid in text the generator wrote. A custom requirement
    # and the custom phase scripts (install.ps1 and the others) are user content and stay literal.
    $allowRequirementJson=$allowGeneratorJson -and -not $Build.recipe.requirementScript
    $signing=@{enabled=[bool]$Build.codeSigning.enabled;certificateThumbprint=[string]$Build.codeSigning.certificateThumbprint}
    $result=@{schema=1;normalizationVersion=3;detection=$null;requirement=$null;requirementProperties=$null;commands=$null;updateCommands=$null;payload=$null;payloadExceptDetection=$null;cosmetic=$null}
    if($Build.recipe -and $Build.settings){
        $application=Convert-FactoryArchitecture ([string]$Build.recipe.architecture)
        $target=Get-FactoryPublicationRequirementArchitecture $application $Build.architectureEvidence.targetArchitectures
        $result.requirementProperties=Digest @{architecture=$target;minimumWindowsRelease=$(if($Build.settings.minimumWindowsRelease){[string]$Build.settings.minimumWindowsRelease}else{'W11_22H2'})}
    }
    foreach($pair in @(@('detection','detectionPath','detectionSha256'),@('requirement','requirementPath','requirementSha256'))){
        $path=[string]$Build.($pair[1]);$expected=[string]$Build.($pair[2])
        if($path -and (Test-Path -LiteralPath $path -PathType Leaf) -and $expected -and (Get-FileHash -LiteralPath $path).Hash -ieq $expected){
            $result[$pair[0]]=Digest @{script=ScriptHash $path $(if($pair[0] -eq 'requirement'){$allowRequirementJson}else{$allowGeneratorJson});signing=$signing;context=$(if($Build.recipe.installContext -eq 'user'){'user'}else{'system'})}
        }
    }
    if($Build.installCommand -and $Build.uninstallCommand){
        $result.commands=Digest @([string]$Build.installCommand,[string]$Build.uninstallCommand,$Build.recipe.installerPolicy)
        $result.updateCommands=Digest @(([string]$Build.installCommand+$(if($Build.recipe.runningApp.enabled){' -FactoryDeploymentPurpose Update'}else{''})),[string]$Build.uninstallCommand,$Build.recipe.installerPolicy)
    }
    if($Build.sourceManifest -and $Build.sourcePath){
        $payload=@();$withoutDetection=@();$cosmetic=@();$complete=$true
        foreach($entry in @($Build.sourceManifest | Sort-Object {[string]$_.path})){
            $path=[string]$entry.path;$sha=[string]$entry.sha256
            if($path -match '(?:^|/)Assets/.*\.(?:png|ico|bmp|jpe?g)$'){$cosmetic+=@(@($path,$sha.ToLowerInvariant()));continue}
            if($path -match '\.(?:ps1|psm1|psd1)$'){
                $file=Join-Path $Build.sourcePath $path
                if(-not (Test-Path -LiteralPath $file -PathType Leaf) -or (Get-FileHash -LiteralPath $file).Hash -ine $sha){$complete=$false;break}
                $generatorFile=$allowGeneratorJson -and (($path -replace '\\','/') -match '(?i)^(?:Invoke-AppDeployToolkit\.ps1|SupportFiles/FactoryScripts/(?:FactoryDetect|RunningAppPolicy|UpdateResilience|Factory-ShortcutCleanup|InstallerLogging)\.ps1)$')
                $semanticHash=ScriptHash $file $generatorFile;$payload+=@(@($path,$semanticHash))
                $cosmetic+=@(@($path,(Digest (ScriptText $file $generatorFile))))
            }else{$semanticHash=$sha.ToLowerInvariant();$payload+=@(@($path,$semanticHash))}
            if($path -notmatch '(?:^|/)SupportFiles/FactoryScripts/FactoryDetect[.]ps1$'){$withoutDetection+=@(@($path,$semanticHash))}
        }
        if($complete){$result.payload=Digest @{files=$payload;signing=$signing};$result.payloadExceptDetection=Digest @{files=$withoutDetection;signing=$signing};$result.cosmetic=Digest $cosmetic;if($job.debug){$result.payloadFiles=$payload}}
    }
    $result
}
if($job.mode -eq 'measure'){
    Get-ContentFingerprints $job.build | ConvertTo-Json -Depth 10 -Compress
    exit 0
}
if($job.mode -ne 'preview'){throw 'Unknown content assessment mode'}
# Replay the existing generator, using verified cached inputs only. All external side effects
# are replaced at their boundaries; the publish path still performs its normal real checks.
. (Join-Path $job.root 'powershell/Factory.Core.ps1')
$build=$job.build
if($job.recipe.source -eq 'custom' -or $job.release.type -eq 'script'){throw 'A current build is required for this source'}
$scratch=[IO.Path]::GetFullPath([string]$job.scratch).TrimEnd('\')
$parent=[IO.Path]::GetFullPath([string]$job.dataDir).TrimEnd('\')+'\'
if(-not $scratch.StartsWith($parent,[StringComparison]::OrdinalIgnoreCase) -or (Split-Path $scratch -Leaf) -notlike 'content-preview-*'){throw 'Invalid content preview scratch folder'}
# A large retained installer is hashed repeatedly by the real generator. Hash each
# physical copy once, retaining a read-only handle that denies writes and replacement
# until the preview ends. Copied files still receive their own actual byte hash;
# generated scripts, other paths and other algorithms keep the normal cmdlet checks.
$script:previewInstallerPaths=New-Object 'Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
foreach($path in @(
    (Join-Path $build.sourcePath ('Files/Installer.'+$job.release.type)),
    (Join-Path $scratch ('VerifiedInstaller/0.'+$job.release.type)),
    (Join-Path $scratch ('Build/Source/Files/Installer.'+$job.release.type))
)){[void]$script:previewInstallerPaths.Add([IO.Path]::GetFullPath($path))}
$script:previewInstallerHashes=New-Object 'Collections.Generic.Dictionary[string,object]' ([StringComparer]::OrdinalIgnoreCase)
function Test-PreviewInstallerPlainPath([string]$Path){
    # A file handle pins its bytes, but a junction ancestor can redirect its pathname.
    # Such paths keep fresh cmdlet hashes instead of entering the immutable-file cache.
    for($ancestor=$Path;$ancestor;$ancestor=[IO.Path]::GetDirectoryName($ancestor)){
        if((Get-Item -LiteralPath $ancestor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){return $false}
    }
    $true
}
function Get-FileHash {
    [CmdletBinding(DefaultParameterSetName='Path')]
    param(
        [Parameter(Position=0,ParameterSetName='Path',Mandatory=$true)][string[]]$Path,
        [Parameter(ParameterSetName='LiteralPath',Mandatory=$true)][string[]]$LiteralPath,
        [Parameter(Position=1)][string]$Algorithm='SHA256'
    )
    if($Algorithm -ine 'SHA256' -or ($PSCmdlet.ParameterSetName -eq 'Path' -and @($Path | Where-Object {[Management.Automation.WildcardPattern]::ContainsWildcardCharacters($_)}).Count)){
        Microsoft.PowerShell.Utility\Get-FileHash @PSBoundParameters
        return
    }
    foreach($file in $(if($PSCmdlet.ParameterSetName -eq 'LiteralPath'){$LiteralPath}else{$Path})){
        $fullPath=[IO.Path]::GetFullPath($file)
        if(-not $script:previewInstallerPaths.Contains($fullPath) -or -not (Test-PreviewInstallerPlainPath $fullPath)){
            Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $file -Algorithm $Algorithm
            continue
        }
        if($script:previewInstallerHashes.ContainsKey($fullPath)){
            $script:previewInstallerHashes[$fullPath].hash
            continue
        }
        $stream=[IO.File]::Open($fullPath,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        try{
            $hash=Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $fullPath -Algorithm SHA256 -ErrorAction Stop
            $script:previewInstallerHashes.Add($fullPath,@{stream=$stream;hash=$hash})
            $hash
        }catch{$stream.Dispose();throw}
    }
}
function Get-RetainedInstallerFile {
    $entry=@($build.sourceManifest | Where-Object {$_.path -ceq ('Files/Installer.'+$job.release.type)})
    if($entry.Count -ne 1){throw 'Retained installer evidence is unavailable'}
    $file=Join-Path $build.sourcePath $entry[0].path
    if((Get-FileHash -LiteralPath $file).Hash -ine $entry[0].sha256){throw 'Retained installer integrity failed'}
    $file
}
function Receive-FactoryFile {param($Url,$Destination,$AllowedHosts,$MaxBytes,$Label)
    if($Label -eq 'Icon'){
        # A local replay can use an icon generated from the same configured URL.
        # Uploaded media takes precedence over the URL, so it is not URL evidence.
        # A changed URL follows the generator's normal installer-icon fallback, never stale media.
        if($build.recipe.iconBase64 -or [string]$job.recipe.iconSource -cne [string]$build.recipe.iconSource -or [string]$Url -cne [string]$build.recipe.iconUrl -or -not $build.iconPath -or -not $build.iconSha256 -or -not (Test-Path -LiteralPath $build.iconPath -PathType Leaf)){throw 'Retained icon evidence is unavailable for this configuration'}
        if((Get-FileHash -LiteralPath $build.iconPath -Algorithm SHA256).Hash -ine $build.iconSha256){throw 'Retained icon integrity failed'}
        Copy-Item -LiteralPath $build.iconPath -Destination $Destination
        return
    }
    if([string]$Url -cne [string]$job.release.uri){throw 'Preview requires an uncached download'}
    Copy-Item -LiteralPath (Get-RetainedInstallerFile) -Destination $Destination
}
function Start-Process {param($FilePath,$ArgumentList,[switch]$Wait,[switch]$PassThru,$WindowStyle)
    if([IO.Path]::GetFileName($FilePath) -cne 'IntuneWinAppUtil.exe'){throw 'Content preview refuses executable launches'}
    $folder=$ArgumentList[[Array]::IndexOf($ArgumentList,'-o')+1].Trim('"')
    [IO.File]::WriteAllText((Join-Path $folder 'preview.intunewin'),'Local comparison only; never publish this file')
    @{ExitCode=0}
}
function Get-AuthenticodeSignature {param($LiteralPath) @{Status='Valid';SignerCertificate=@{Subject='CN=Microsoft Corporation'}}}
function Test-FactoryInstallerTrust {param($Signature,$Recipe,$Release)}
function Test-FactorySigningProfile {param($Profile)}
function Set-FactoryCodeSignatures {param($Profile,$Source,$AdditionalFiles) @{enabled=[bool]$Profile.enabled;certificateThumbprint=[string]$Profile.certificateThumbprint}}
function Invoke-WebRequest {throw 'Content preview refuses network access'}
function Invoke-RestMethod {throw 'Content preview refuses network access'}
try{
    $previewJob=@{recipe=$job.recipe;release=$job.release;settings=$job.settings;markerId=$job.markerId;runtimeRoot=(Join-Path $job.root 'runtime');outputRoot=(Join-Path $scratch 'Build')}
    if($job.recipe.source -in @('winget','github')){
        # Replay retained bytes through the same staging handoff as live source builds.
        # This keeps ZIP extraction and the manifest checksum check in the normal path.
        $retained=Get-RetainedInstallerFile
        $staging=Join-Path $scratch 'VerifiedInstaller';New-Item -ItemType Directory -Path $staging | Out-Null
        $storageName='0.'+$job.release.type;$staged=Join-Path $staging $storageName
        Copy-Item -LiteralPath $retained -Destination $staged
        $sha256=(Get-FileHash -LiteralPath $staged -Algorithm SHA256).Hash
        $installerName='Installer.'+$job.release.type
        $retainedPlan=@{root=$staging;mode='installer';primaryPath=$installerName;fingerprint=$sha256;files=@(@{path=$installerName;storageName=$storageName;size=(Get-Item -LiteralPath $staged).Length;sha256=$sha256});transforms=@();patches=@()}
        if($job.recipe.source -eq 'winget'){$previewJob.verifiedInstaller=$retainedPlan}
        else{
            if($job.release.sha256 -and $sha256 -ine $job.release.sha256){throw 'Retained GitHub installer does not match the selected release SHA256'}
            $previewJob.customSource=$retainedPlan
        }
    }
    $result=New-FactoryBuild $previewJob
    $result.recipe=$job.recipe;$result.settings=$job.settings
    Get-ContentFingerprints $result | ConvertTo-Json -Depth 10 -Compress
}finally{
    foreach($entry in $script:previewInstallerHashes.Values){$entry.stream.Dispose()}
    $script:previewInstallerHashes.Clear()
    if(Test-Path -LiteralPath $scratch){Remove-Item -LiteralPath $scratch -Recurse -Force}
}
