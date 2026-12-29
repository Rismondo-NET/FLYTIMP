function Get-FactoryMsiAssignments([string]$Arguments,[bool]$PreserveCase=$true){
    $properties=New-Object Collections.Hashtable([StringComparer]::Ordinal);$token=New-Object Text.StringBuilder;$quoted=$false
    if($Arguments.Length -gt 65536){throw 'Static MSI argument length limit exceeded'}
    for($i=0;$i -le $Arguments.Length;$i++){
        $char=if($i -lt $Arguments.Length){$Arguments[$i]}else{' '}
        if($char -eq '"'){
            if($quoted -and $i+1 -lt $Arguments.Length -and $Arguments[$i+1] -eq '"'){[void]$token.Append('"');$i++}else{$quoted=-not $quoted}
        }elseif([char]::IsWhiteSpace($char) -and -not $quoted){
            $text=$token.ToString();if($text -cmatch '^([A-Za-z_][A-Za-z0-9_.]*)=([\s\S]*)$'){$name=$Matches[1];$properties[$name]=$Matches[2]};[void]$token.Clear()
        }else{[void]$token.Append($char)}
    }
    if($quoted){throw 'Unterminated quoted MSI argument'}
    $properties
}
function Remove-FactoryMsiAssignment([string]$Arguments,[string]$Name){
    $parsed=Get-FactoryMsiAssignments $Arguments $true;if(-not $parsed.ContainsKey($Name)){return $Arguments}
    [regex]::Replace($Arguments,'(?:"[^"]*"|[^\s"]+)+',[Text.RegularExpressions.MatchEvaluator]{
        param($token)
        $assignments=Get-FactoryMsiAssignments $token.Value $true
        if($assignments.ContainsKey($Name)){''}else{$token.Value}
    }).Trim()
}
function Resolve-FactoryMsiScope($Msi,[string]$Arguments,[bool]$Transforms=$false,[bool]$CustomScript=$false,$EffectiveProperties=$null){
    $authored=@{};$resolved=@{};$scope='unresolved';$reason='requires validation'
    $parsed=$true;try{$assignments=Get-FactoryMsiAssignments $Arguments}catch{$assignments=@{};$parsed=$false}
    foreach($name in @('ALLUSERS','MSIINSTALLPERUSER')){
        $present=if($Msi -is [Collections.IDictionary]){$Msi.Contains($name)}else{$null -ne $Msi.PSObject.Properties[$name]}
        $authored[$name]=if($present){@{value=[string]$Msi.$name;provenance='recorded'}}elseif($name -cin @($Msi.InspectedProperties)){@{value=$null;provenance='confirmed-absent'}}else{@{value=$null;provenance='not-collected'}}
        $resolved[$name]=if($assignments.ContainsKey($name)){@{value=$assignments[$name];provenance='command-line'}}elseif($EffectiveProperties -and $EffectiveProperties.status -eq 'applied'){@{value=$EffectiveProperties.properties[$name];provenance='transform-applied'}}else{$authored[$name]}
    }
    $all=$resolved.ALLUSERS;$perUser=$resolved.MSIINSTALLPERUSER
    if($parsed -and -not $CustomScript -and ((-not ($Transforms -or $assignments.TRANSFORMS) -or ($EffectiveProperties -and $EffectiveProperties.status -eq 'applied')) -or $assignments.ALLUSERS -ceq '1')){
        if($all.provenance -eq 'not-collected'){$reason='not collected'}
        elseif($all.value -ceq '1'){$scope='machine'}
        elseif($all.value -ceq '2'){
            if($perUser.provenance -eq 'not-collected'){$reason='not collected'}
            elseif($perUser.value -ceq '1'){$scope='user'}
            elseif($null -eq $perUser.value -or $perUser.value -ceq ''){$scope='machine'}
        }elseif($null -eq $all.value -or $all.value -ceq ''){$scope='user'}
    }
    if($scope -ne 'unresolved'){$reason='Resolved from MSI properties and effective arguments'}
    @{kind='msiInspection';authored=$authored;effectiveArguments=$Arguments;resolved=$resolved;scope=$scope;reason=$reason}
}
function Copy-FactoryInstallationPlan($Job){
    if($Job.installationPlan){return ($Job.installationPlan | ConvertTo-Json -Depth 30 | ConvertFrom-Json)}
    # Direct legacy harness callers can still collect evidence; the worker always supplies the full descriptor.
    $context=if($Job.recipe.installContext){[string]$Job.recipe.installContext}else{'system'}
    [pscustomobject]@{schemaVersion=1;resolverVersion='installation-context-v1';context=$context;registrationScope=$(if($context -eq 'user'){'currentUser'}else{'machine'});variant=@{scope=$(if($Job.release.scope){$Job.release.scope}else{'unknown'})};engine=$Job.release.type;evidence=@()}
}
function Test-FactoryUserOptions($Recipe,$Release,$CustomSource,[string]$InstallerType){
    if($Recipe.installContext -ne 'user'){return}
    $unsupported=@()
    if($InstallerType -notin @('msi','exe','msix','appx')){$unsupported+='package type '+$InstallerType}
    if($InstallerType -in @('msix','appx')){
        if(-not $Recipe.requireSignature){$unsupported+='MSIX/APPX requires a signed package and publisher verification'}
        if($Release.requiresStoreLicense -or [string]$Release.metadata.RequiresStoreLicense -eq 'true'){$unsupported+='MSIX/APPX requires a separate Store license'}
        if($Release.bundleOnlyDependencies -or [string]$Release.metadata.BundleOnlyDependencies -eq 'true'){$unsupported+='MSIX/APPX has bundle-only dependencies; standalone packages are required'}
    }
    if($Recipe.patch){$unsupported+='patch'}
    if(@($CustomSource.transforms | Where-Object {$_}).Count){$unsupported+='custom-source transforms'}
    if(@($CustomSource.patches | Where-Object {$_}).Count){$unsupported+='custom-source patches'}
    if(@($Recipe.desktopShortcutTargets | Where-Object {$_}).Count){$unsupported+='desktopShortcutTargets'}
    if($Recipe.runningApp.enabled){$unsupported+='runningApp (cross-session process control and relaunch blocking)'}
    if($Recipe.suppressDesktopShortcut){
        try{$shortcut=Get-FactoryDesktopShortcutPlan $Recipe $InstallerType;if($shortcut.method -ne 'installer'){$unsupported+='desktop-shortcut suppression with file cleanup'}}
        catch{$unsupported+='desktop-shortcut suppression with file cleanup'}
    }
    if($Recipe.updaterControl -and $Recipe.updaterControl -ne 'preserve'){
        $actions=@($Recipe.updaterActions | Where-Object {$_})
        if(-not $actions.Count){$policy=Find-FactoryUpdaterPolicy $Recipe;$actions=@($policy.([string]$Recipe.updaterControl))}
        if(@($actions | Where-Object {$_.type -eq 'registry'}).Count){$unsupported+='updaterControl registry actions'}
    }
    if($unsupported.Count){New-FactoryError -Code 'USER_CONTEXT_UNSUPPORTED_OPTION' -Message ('User context does not support: '+($unsupported -join '; '))}
}
function Test-FactoryUserIdentity([string]$Sid){
    [bool]($Sid -and $Sid -notmatch '^S-1-5-(?:18|19|20)$|^S-1-5-80-')
}
function Assert-FactoryUserIdentity([string]$Sid){
    if(-not (Test-FactoryUserIdentity $Sid)){
        Write-ADTLogEntry -Message ("User-context deployment refused service identity [$Sid]. Run as the intended Windows user.") -Severity 3
        Close-ADTSession -ExitCode 69041
        return $false
    }
    $true
}
function Set-FactoryUserExecution([string]$Script){
    $marker='function Install-ADTDeployment'
    $pattern='(?m)^    \$adtSession.InstallPhase = "Pre-\$\(\$adtSession.DeploymentType\)"\r?$'
    if([regex]::Matches($Script,[regex]::Escape($marker)).Count -ne 1 -or [regex]::Matches($Script,$pattern).Count -ne 3){New-FactoryError -Code 'PSADT_TEMPLATE_INCOMPATIBLE' -Message 'PSADT phase identity-guard placeholders are missing or duplicated.'}
    $definition='function Test-FactoryUserIdentity {'+${function:Test-FactoryUserIdentity}.ToString()+"}`r`n"+'function Assert-FactoryUserIdentity {'+${function:Assert-FactoryUserIdentity}.ToString()+"}`r`n`r`n"
    $Script=$Script.Replace($marker,$definition+$marker)
    $guard='    if (-not (Assert-FactoryUserIdentity -Sid ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value))) { return }'+"`r`n"
    [regex]::Replace($Script,$pattern,[Text.RegularExpressions.MatchEvaluator]{param($match) $guard+$match.Value})
}
