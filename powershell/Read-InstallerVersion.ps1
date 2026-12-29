param([Parameter(Mandatory=$true)][string]$Path,[string]$Architecture='')
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=New-Object Text.UTF8Encoding($false)
# Read-only observation of retained media. Bundle inspection shares the packaging reader.
# The JavaScript reader owns all version interpretation and blocking policy.
function Clear-FactoryInstallerVersionScratch {
    $root=[IO.DirectoryInfo]::new([IO.Path]::GetTempPath())
    $cutoff=[DateTime]::UtcNow.AddHours(-1)
    foreach($directory in $root.EnumerateDirectories('flytimp-version-*',[IO.SearchOption]::TopDirectoryOnly)){
        if($directory.Name -notmatch '^flytimp-version-[a-f0-9]{32}$' -or
            $directory.LastWriteTimeUtc -ge $cutoff -or
            ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)){continue}
        try{
            # The reader writes top-level temporary files only. Do not follow junctions.
            foreach($file in $directory.EnumerateFiles()){
                if(-not ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)){$file.Delete()}
            }
            $directory.Delete($false)
        }catch{}
    }
}
$result=@{}
try{
    try{Clear-FactoryInstallerVersionScratch}catch{}
    $path=[IO.Path]::GetFullPath($Path)
    if(-not [IO.File]::Exists($path)){throw 'Missing installer'}
    switch([IO.Path]::GetExtension($path).ToLowerInvariant()){
        '.exe' {
            $stream=[IO.File]::OpenRead($path);$reader=New-Object IO.BinaryReader($stream)
            try{
                if($stream.Length -lt 64 -or $reader.ReadUInt16() -ne 0x5A4D){throw 'Invalid executable'}
                $stream.Position=60;$offset=$reader.ReadUInt32()
                if($offset -gt 1048576 -or $offset+24 -gt $stream.Length){throw 'Truncated executable'}
                $stream.Position=$offset;if($reader.ReadUInt32() -ne 0x4550){throw 'Invalid executable signature'}
            }finally{$reader.Dispose();$stream.Dispose()}
            $info=[Diagnostics.FileVersionInfo]::GetVersionInfo($path)
            foreach($field in @('FileVersion','ProductVersion','ProductName')){if($info.$field){$result[$field]=[string]$info.$field}}
        }
        '.msi' {
            $installer=$null;$database=$null;$view=$null;$record=$null
            try{
                $installer=New-Object -ComObject WindowsInstaller.Installer
                $database=$installer.GetType().InvokeMember('OpenDatabase','InvokeMethod',$null,$installer,@($path,0))
                $view=$database.OpenView("SELECT ``Property``, ``Value`` FROM ``Property`` WHERE ``Property`` = 'ProductVersion' OR ``Property`` = 'ProductName'")
                [void]$view.Execute()
                while($record=$view.Fetch()){
                    try{$result[[string]$record.StringData(1)]=[string]$record.StringData(2)}finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($record);$record=$null}
                }
            }finally{
                if($view){[void]$view.Close()}
                foreach($object in @($record,$view,$database,$installer)){if($object){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($object)}}
            }
        }
        {$_ -in @('.msixbundle','.appxbundle')} {
            . (Join-Path $PSScriptRoot 'Factory.Core.ps1')
            $scratch=Join-Path ([IO.Path]::GetTempPath()) ('flytimp-version-'+[guid]::NewGuid().ToString('N'))
            [void][IO.Directory]::CreateDirectory($scratch)
            try{
                $identity=Read-FactoryMsix $path -Architecture $Architecture -TemporaryDirectory $scratch
                if(-not $identity.isBundle){throw 'Missing bundle manifest'}
                $result.IdentityVersion=$identity.version
                if($Architecture){$result.ProductVersion=$identity.innerVersion}
            }finally{[IO.Directory]::Delete($scratch,$false)}
        }
        {$_ -in @('.msix','.appx')} {
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            $zip=[IO.Compression.ZipFile]::OpenRead($path)
            try{
                $entries=@($zip.Entries | Where-Object {$_.FullName -ieq 'AppxManifest.xml'})
                if($entries.Count -ne 1 -or $entries[0].Length -gt 2097152){throw 'Missing or oversized manifest'}
                $settings=New-Object Xml.XmlReaderSettings
                $settings.DtdProcessing=[Xml.DtdProcessing]::Prohibit;$settings.XmlResolver=$null;$settings.MaxCharactersInDocument=2097152
                $stream=$entries[0].Open();$reader=[Xml.XmlReader]::Create($stream,$settings)
                try{$xml=New-Object Xml.XmlDocument;$xml.XmlResolver=$null;$xml.Load($reader)}finally{$reader.Dispose();$stream.Dispose()}
                $identities=$xml.SelectNodes('/*[local-name()="Package"]/*[local-name()="Identity"]')
                if($identities.Count -ne 1 -or -not $identities[0].Version){throw 'Missing package identity'}
                $result.IdentityVersion=[string]$identities[0].Version
            }finally{$zip.Dispose()}
        }
    }
}catch{$result=@{}}
ConvertTo-Json -InputObject $result -Compress
