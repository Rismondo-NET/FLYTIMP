# Vendor updater control. Maintained policies come from catalog/updater-policies.json and cite the vendor's
# documentation; a profile can carry its own settings for an application the catalogue does not cover.
# Registry actions set machine policy values after installation; installer arguments go to the installer.
# A policy is applied completely or the build stops: no setting is ever skipped silently.
# Windows PowerShell 5.1 returns a JSON array as one object; each policy is emitted on its own.
function Get-FactoryUpdaterPolicies {$data=Get-Content -LiteralPath (Join-Path (Split-Path $PSScriptRoot -Parent) 'catalog\updater-policies.json') -Raw | ConvertFrom-Json;foreach($policy in $data){$policy}}
function Find-FactoryUpdaterPolicy($Recipe){
    if($FactoryBuildSelections){$FactoryBuildSelections.updaterPolicy=$true}
    (Invoke-FactoryBuildCatalogue 'updater-policies.json' @(Get-FactoryUpdaterPolicies) @{recipe=$Recipe}).result
}
function Get-FactoryUpdaterPlan($Recipe,$Release,[string]$InstallerType){
    if(-not $Recipe.updaterControl -or $Recipe.updaterControl -eq 'preserve'){return $null}
    $mode=[string]$Recipe.updaterControl
    if($mode -notin @('disable','enable')){throw 'Unknown updater policy'}
    # A profile's own settings take the place of any maintained policy; they only turn built-in updates off.
    $custom=@($Recipe.updaterActions | Where-Object {$_})
    if($custom.Count){
        if($mode -ne 'disable'){throw 'Custom updater settings only turn built-in updates off'}
        $actions=$custom;$name='custom';$id='profile'
    }else{
        $policy=Find-FactoryUpdaterPolicy $Recipe
        if(-not $policy){throw 'No maintained updater policy matches this application, and the profile has no updater settings'}
        if($policy.minimumVersion -and (Convert-FactoryVersion $Release.version) -lt (Convert-FactoryVersion $policy.minimumVersion)){throw "The $($policy.name) updater policy needs version $($policy.minimumVersion) or newer"}
        $actions=@($policy.$mode | Where-Object {$_});$name=$policy.name;$id=$policy.id
    }
    if(-not $actions.Count){throw "The $name updater policy has no setting that turns built-in updates $(if($mode -eq 'enable'){'on'}else{'off'})"}
    $registry=@($actions | Where-Object {$_.type -eq 'registry'})
    $arguments=@($actions | Where-Object {$_.type -eq 'installArgument'})
    foreach($argument in $arguments){
        $types=if($argument.installerTypes){@($argument.installerTypes)}else{@('msi','exe')}
        if($InstallerType -notin $types){throw "The $name updater setting is given to the $(($types | ForEach-Object {$_.ToUpperInvariant()}) -join ' or ') installer, and this package installs from $(if($InstallerType){$InstallerType.ToUpperInvariant()}else{'another source'})."}
    }
    @{id=$id;name=$name;mode=$mode;registry=$registry;arguments=$arguments}
}
# Installer arguments join the ones the profile already gives. A setting that names an installer property
# stops the build when the profile sets that property itself, since the later value would replace it.
function Add-FactoryUpdaterArguments([string]$Arguments,$Plan){
    if(-not $Plan -or -not $Plan.arguments.Count){return $Arguments}
    foreach($argument in $Plan.arguments){
        if($argument.property -and $Arguments -match ('(?i)(?:^|\s)'+[regex]::Escape([string]$argument.property)+'=')){throw "The installer arguments already set $($argument.property). Add the $($Plan.name) updater setting to that value instead: $($argument.value)"}
    }
    (($Arguments+' '+(@($Plan.arguments | ForEach-Object {[string]$_.value}) -join ' ')).Trim())
}
function Get-FactoryUpdaterValue($Key,[string]$Name){
    if (-not $Key -or $Key.GetValueNames() -inotcontains $Name){return}
    $kind=$Key.GetValueKind($Name)
    @{kind=$kind.ToString();value=$Key.GetValue($Name,$null,[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)}
}
function Invoke-FactoryUpdaterRegistry($Configuration,[switch]$Remove){
    $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine,[Microsoft.Win32.RegistryView]::Registry64)
    $root='SOFTWARE\FLYTIMP\UpdaterPolicy\'+$Configuration.id
    $records=$null
    try{
        $records=if($Remove){$base.OpenSubKey($root,$true)}else{$base.CreateSubKey($root)}
        if(-not $records){return}
        foreach($action in $Configuration.actions){
            $key=$action.key.Substring(5)
            $identity=($key+'|'+$action.name).ToUpperInvariant()
            $record=$records.GetValue($identity)
            if($record){$record=ConvertFrom-Json -InputObject $record -ErrorAction Stop}
            $target=$null
            try{
                $target=$base.OpenSubKey($key,$true)
                $current=Get-FactoryUpdaterValue $target $action.name
                $value=if($action.kind -eq 'DWord'){[int]([long]$action.value - $(if($action.value -gt [int]::MaxValue){4294967296L}else{0}))}else{[string]$action.value}
                $owned=$record -and $current -and $current.kind -ceq $record.kind -and $current.value -ceq $record.value
                if($Remove){
                    if(-not $record -or $record.version -cne $Configuration.version -or
                        $record.kind -cne $action.kind -or $record.value -cne $value){continue}
                    if($owned){
                        if($record.original.kind -in @('String','DWord')){$target.SetValue($action.name,$record.original.value,[Microsoft.Win32.RegistryValueKind]$record.original.kind)}
                        else{$target.DeleteValue($action.name,$false)}
                    }
                    $records.DeleteValue($identity,$false)
                    continue
                }
                if($current -and $current.kind -notin @('String','DWord')){throw 'Updater policy would overwrite a registry value of an unsupported kind'}
                $same=$current -and $current.kind -ceq $action.kind -and $current.value -ceq $value
                if($same -and -not $owned){continue}
                $original=$null
                if($owned -and $record.original.kind){$original=$record.original}
                elseif(-not $owned -and $current){$original=$current}
                $newRecord=@{version=$Configuration.version;kind=$action.kind;value=$value;original=$original}
                $records.SetValue($identity,(ConvertTo-Json -InputObject $newRecord -Compress),[Microsoft.Win32.RegistryValueKind]::String)
                if(-not $same){
                    try{
                        if(-not $target){$target=$base.CreateSubKey($key)}
                        $target.SetValue($action.name,$value,[Microsoft.Win32.RegistryValueKind]$action.kind)
                    }catch{
                        if($record){$records.SetValue($identity,(ConvertTo-Json -InputObject $record -Compress),[Microsoft.Win32.RegistryValueKind]::String)}
                        else{$records.DeleteValue($identity,$false)}
                        throw
                    }
                }
            }finally{if($target){$target.Dispose()}}
        }
    }finally{if($records){$records.Dispose()};$base.Dispose()}
}
function Set-FactoryUpdaterControl([string]$Script,$Recipe,$Release,$Plan=$null,[string]$MarkerId=''){
    if($null -eq $Plan){$Plan=Get-FactoryUpdaterPlan $Recipe $Release ''}
    if(-not $Plan -or -not $Plan.registry.Count){return $Script}
    if($MarkerId){$MarkerId=([guid]$MarkerId).ToString('D').ToLowerInvariant()}
    else{
        # Direct builds can omit the server's stable app marker.
        $sha=[Security.Cryptography.SHA256]::Create()
        try{$MarkerId=([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes((@($Recipe.source,$Recipe.evergreenName,$Recipe.wingetId,$Recipe.name,$Recipe.architecture)-join '|'))))).Replace('-','')}
        finally{$sha.Dispose()}
    }
    $configuration=ConvertTo-FactoryJsonExpression ([ordered]@{id=$MarkerId;version=[string]$Release.version;actions=@($Plan.registry)})
    $helpers='function Get-FactoryUpdaterValue {'+${function:Get-FactoryUpdaterValue}.ToString()+"}`r`n"+
        'function Invoke-FactoryUpdaterRegistry {'+${function:Invoke-FactoryUpdaterRegistry}.ToString()+"}`r`n"
    $load='## MARK: Invocation'
    $install='## <Perform Post-Installation tasks here>'
    $uninstall='## <Perform Post-Uninstallation tasks here>'
    foreach($marker in @($load,$install,$uninstall)){if(-not $Script.Contains($marker)){throw 'PSADT updater policy placeholder is missing'}}
    $Script.Replace($load,$load+"`r`n"+$helpers).
        Replace($install,"Invoke-FactoryUpdaterRegistry ($configuration)`r`n        "+$install).
        Replace($uninstall,"Invoke-FactoryUpdaterRegistry ($configuration) -Remove`r`n        "+$uninstall)
}
