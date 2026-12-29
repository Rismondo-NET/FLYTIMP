# Runs inside PSADT. Only new/changed .lnk files with an exact executable target qualify.
function Get-FactoryDesktopFolders {
    $paths=@([Environment]::GetFolderPath('CommonDesktopDirectory'))
    if(-not [Security.Principal.WindowsIdentity]::GetCurrent().IsSystem){$paths += [Environment]::GetFolderPath('DesktopDirectory')}
    @($paths | Where-Object {$_ -and (Test-Path -LiteralPath $_ -PathType Container)} | Select-Object -Unique)
}
function Get-FactoryDesktopSnapshot {
    $folders=@(Get-FactoryDesktopFolders);$files=@{}
    foreach($folder in $folders){
        foreach($file in Get-ChildItem -LiteralPath $folder -File -Filter '*.lnk' -ErrorAction Stop){
            if($file.Attributes -band [IO.FileAttributes]::ReparsePoint){continue}
            $files[$file.FullName]=@{hash=(Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256 -ErrorAction Stop).Hash;written=$file.LastWriteTimeUtc.Ticks}
        }
    }
    @{folders=$folders;files=$files}
}
function Remove-FactoryCreatedDesktopShortcuts($Snapshot,[string[]]$Targets){
    if(-not $Snapshot -or -not $Snapshot.files){throw 'Desktop shortcut snapshot is missing'}
    $expected=@($Targets | ForEach-Object {[IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($_))})
    $shell=New-Object -ComObject WScript.Shell
    try{
        foreach($folder in $Snapshot.folders){
            $root=[IO.Path]::GetFullPath($folder).TrimEnd('\')
            if(-not(Test-Path -LiteralPath $root -PathType Container)){continue}
            foreach($file in Get-ChildItem -LiteralPath $root -File -Filter '*.lnk' -ErrorAction Stop){
                # No recursion, wildcard deletes, links to other directories, or unrecognized targets.
                if($file.Attributes -band [IO.FileAttributes]::ReparsePoint -or $file.DirectoryName -ne $root){continue}
                $hash=(Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256 -ErrorAction Stop).Hash
                $old=$Snapshot.files[$file.FullName]
                if($old -and $old.hash -eq $hash -and $old.written -eq $file.LastWriteTimeUtc.Ticks){continue}
                $shortcut=$null
                try{
                    $shortcut=$shell.CreateShortcut($file.FullName)
                    if(-not $shortcut.TargetPath -or $shortcut.TargetPath -notmatch '\.exe$'){continue}
                    $target=[IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($shortcut.TargetPath))
                    if($target -notin $expected){continue}
                    # Release the shell's link handle before touching the underlying file.
                    [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shortcut)
                    $shortcut=$null
                    # Recheck the same file before deleting it in case another process replaced it.
                    $current=Get-Item -LiteralPath $file.FullName -ErrorAction Stop
                    if($current.Attributes -band [IO.FileAttributes]::ReparsePoint -or (Get-FileHash -LiteralPath $current.FullName -Algorithm SHA256).Hash -ne $hash){throw 'Desktop shortcut changed during cleanup'}
                    Remove-Item -LiteralPath $current.FullName -Force -ErrorAction Stop
                    if(Get-Command Write-ADTLogEntry -ErrorAction SilentlyContinue){Write-ADTLogEntry -Message ('Removed desktop shortcut created or changed during deployment: '+$file.Name)}
                }finally{if($shortcut){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shortcut)}}
            }
        }
    }finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)}
}
