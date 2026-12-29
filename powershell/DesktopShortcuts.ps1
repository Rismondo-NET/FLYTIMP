function Get-FactoryDesktopShortcutPlan($Recipe,[string]$InstallerType){
    $plan=@{enabled=[bool]$Recipe.suppressDesktopShortcut;method='default';installArgs=[string]$Recipe.installArgs;targets=@()}
    if(-not $plan.enabled){return $plan}
    $custom=[string]$Recipe.('desktopShortcut'+$InstallerType.ToUpperInvariant()+'Args')
    $profile=$null
    if(-not $Recipe.installScript -and -not $custom){
        $profiles=Get-Content (Join-Path (Split-Path $PSScriptRoot -Parent) 'catalog/desktop-shortcuts.json') -Raw | ConvertFrom-Json
        $profile=(Invoke-FactoryBuildCatalogue 'desktop-shortcuts.json' @($profiles) @{recipe=$Recipe;type=$InstallerType}).result
        if($FactoryBuildSelections){$FactoryBuildSelections.desktopShortcut=$true}
    }
    $rule=$profile.$InstallerType
    if(-not $Recipe.installScript -and ($custom -or $rule)){
        $plan.method='installer';$plan.profile=if($custom){'Custom installer arguments'}else{$profile.name}
        if($custom){$plan.installArgs=($plan.installArgs+' '+$custom).Trim();return $plan}
        $pattern='(?i)(?<!\S)'+[regex]::Escape($rule.key)+'=(?:"[^"]*"|\S*)'
        if($rule.excludeTask){
            $tasks=@()
            foreach($m in [regex]::Matches($plan.installArgs,$pattern)){$tasks+=@(($m.Value.Substring($m.Value.IndexOf('=')+1).Trim('"')).Split(',') | Where-Object {$_ -and $_.TrimStart('!') -ne $rule.excludeTask})}
            $tasks+='!'+$rule.excludeTask
            $value='"'+(($tasks | Select-Object -Unique) -join ',')+'"'
            $plan.installArgs=([regex]::Replace($plan.installArgs,$pattern,'').Trim()+' '+$rule.key+'='+$value).Trim()
        }else{
            $argument=$rule.key+'='+$rule.value
            $plan.installArgs=([regex]::Replace($plan.installArgs,$pattern,'').Trim()+' '+$argument).Trim()
        }
        return $plan
    }
    $targets=@($Recipe.desktopShortcutTargets | Where-Object {$_})
    if(-not $targets.Count -and $Recipe.detectionPath -and $Recipe.detectionFile -match '\.exe$'){$targets=@($Recipe.detectionPath.TrimEnd('\')+'\'+$Recipe.detectionFile)}
    if(-not $targets.Count){throw 'Desktop shortcut suppression needs a supported installer switch, custom MSI/EXE arguments, or an exact executable target for cleanup. Install overrides require cleanup targets.'}
    foreach($target in $targets){
        if($target -notmatch '^(?:[A-Za-z]:\\|%(?:ProgramFiles(?:\(x86\))?|ProgramW6432|LocalAppData|AppData|ProgramData)%\\)[^\r\n<>:"|?*%]+\.exe$' -or $target -match '(?:^|[\\/])\.\.(?:[\\/]|$)'){throw 'Desktop shortcut cleanup targets must be exact absolute EXE paths, without wildcards or parent traversal.'}
    }
    $plan.method='cleanup';$plan.targets=@($targets | Select-Object -Unique);$plan
}
function Set-FactoryDesktopShortcutHooks([string]$Script,$Plan,[string]$Source){
    if($Plan.method -ne 'cleanup'){return $Script}
    $folder=Join-Path $Source 'SupportFiles\FactoryScripts';New-Item -ItemType Directory -Path $folder -Force | Out-Null
    Copy-Item (Join-Path $PSScriptRoot 'ShortcutCleanup.ps1') (Join-Path $folder 'Factory-ShortcutCleanup.ps1')
    $targets='('+(ConvertTo-FactoryJsonExpression @($Plan.targets))+')'
    foreach($phase in @('Installation','Repair')){
        $pre='## <Perform Pre-'+$phase+' tasks here>';$post='## <Perform Post-'+$phase+' tasks here>'
        if(-not $Script.Contains($pre) -or -not $Script.Contains($post)){throw 'PSADT desktop shortcut hook marker is missing'}
        $before=". (Join-Path `$adtSession.DirSupportFiles 'FactoryScripts\Factory-ShortcutCleanup.ps1')`r`n`$factoryDesktopSnapshot = Get-FactoryDesktopSnapshot`r`n"
        $after="`r`nRemove-FactoryCreatedDesktopShortcuts -Snapshot `$factoryDesktopSnapshot -Targets $targets"
        $Script=$Script.Replace($pre,$before+$pre).Replace($post,$post+$after)
    }
    $Script
}
