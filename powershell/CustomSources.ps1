function Copy-FactoryCustomSource($CustomSource,[string]$Source,$InstallerFiles=$null) {
    if(-not $CustomSource.root -or -not $CustomSource.files){throw 'Custom source must be resolved by the authenticated server'}
    $root=[IO.Path]::GetFullPath($CustomSource.root).TrimEnd('\')
    if((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Custom source directory is a reparse point'}
    $destination=Join-Path $Source 'Files'
    New-Item -ItemType Directory -Path $destination -Force | Out-Null
    $destination=[IO.Path]::GetFullPath($destination).TrimEnd('\')
    $primaryName=''
    $type=''
    foreach($entry in $CustomSource.files){
        if($entry.storageName -notmatch '^\d+\.[a-zA-Z0-9]{1,12}$' -or $entry.path -match '(?:^|/)\.\.(?:/|$)|[:\\]'){throw 'Unsafe custom-source manifest path'}
        $inputPath=Join-Path $root $entry.storageName
        $item=Get-Item -LiteralPath $inputPath
        if($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -ne $entry.size){throw 'Custom source content integrity changed before packaging'}
        $target=[IO.Path]::GetFullPath((Join-Path $destination $entry.path.Replace('/','\')))
        if(-not $target.StartsWith($destination+'\',[StringComparison]::OrdinalIgnoreCase)){throw 'Custom source path escapes package files'}
        New-Item -ItemType Directory -Path ([IO.Path]::GetDirectoryName($target)) -Force | Out-Null
        Copy-Item -LiteralPath $inputPath -Destination $target
        $primary=$CustomSource.mode -ne 'script' -and $entry.path -eq $CustomSource.primaryPath
        if($primary){
            $type=[IO.Path]::GetExtension($target).TrimStart('.').ToLowerInvariant() -replace '^(msix|appx)bundle$','$1'
            if($type -in @('msix','appx')){$target=Set-FactoryMsixInstallerExtension $target $type}
            $primaryName=$target.Substring($destination.Length+1)
        }
        $copiedHash=if($InstallerFiles -and $primary){Get-FactoryLockedInstallerHash $target $InstallerFiles}else{(Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash}
        if($copiedHash -ne $entry.sha256){throw 'Custom source content integrity changed while being copied'}
        if($target -match '\.ps1$'){
            $errors=$null;$tokens=$null
            [void][Management.Automation.Language.Parser]::ParseFile($target,[ref]$tokens,[ref]$errors)
            if($errors){throw ('Uploaded PowerShell contains syntax errors: '+($errors.Message -join '; '))}
        }
    }
    if($CustomSource.mode -eq 'script'){
        $commands=@{}
        foreach($action in @('install','uninstall','repair')){
            $entry=$CustomSource.entryPoints.$action
            if($entry){$commands[$action]='$global:LASTEXITCODE = 0; & (Join-Path $adtSession.DirFiles '+(Quote-PS $entry.Replace('/','\'))+'); if ($global:LASTEXITCODE) { Close-ADTSession -ExitCode $global:LASTEXITCODE }'}
        }
        return @{type='script';installer=$null;installerName='';sha256=$CustomSource.fingerprint;commands=$commands;transforms=@()}
    }
    if(-not $primaryName){throw 'Custom source primary installer is missing'}
    @{type=$type;installer=(Join-Path $destination $primaryName);installerName=$primaryName;sha256=$CustomSource.fingerprint;transforms=@($CustomSource.transforms | ForEach-Object {$_.Replace('/','\')});patches=@($CustomSource.patches | Where-Object {$_} | ForEach-Object {$_.Replace('/','\')})}
}
