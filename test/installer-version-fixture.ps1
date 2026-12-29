param([Parameter(Mandatory=$true)][string]$Scratch)
$ErrorActionPreference='Stop'
# Generated inert files only: EXE metadata is read, and its Main method is never run.
$source=@'
using System.Reflection;
[assembly: AssemblyFileVersion("1.141.2.0")]
[assembly: AssemblyInformationalVersion("1.141.2")]
[assembly: AssemblyProduct("Version fixture")]
public class InstallerVersionFixture { public static void Main() {} }
'@
Add-Type -TypeDefinition $source -OutputAssembly (Join-Path $Scratch 'fixture.exe') -OutputType ConsoleApplication
$installer=New-Object -ComObject WindowsInstaller.Installer
$database=$null
try{
    $database=$installer.OpenDatabase((Join-Path $Scratch 'fixture.msi'),3)
    foreach($sql in @('CREATE TABLE `Property` (`Property` CHAR(72) NOT NULL, `Value` CHAR(0) LOCALIZABLE PRIMARY KEY `Property`)',"INSERT INTO Property (Property, Value) VALUES ('ProductVersion', '1.141.2')","INSERT INTO Property (Property, Value) VALUES ('ProductName', 'Version fixture')")){
        $view=$database.OpenView($sql)
        try{[void]$view.Execute()}finally{[void]$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)}
    }
    [void]$database.Commit()
}finally{foreach($object in @($database,$installer)){if($object){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($object)}}}
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
foreach($name in @('fixture.msix','fixture.appx','bad-xml.msix')){
    $zip=[IO.Compression.ZipFile]::Open((Join-Path $Scratch $name),[IO.Compression.ZipArchiveMode]::Create)
    try{
        $entry=$zip.CreateEntry('AppxManifest.xml');$writer=New-Object IO.StreamWriter($entry.Open())
        try{if($name -eq 'bad-xml.msix'){$writer.Write('<Package><Identity')}else{$writer.Write('<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Identity Name="Fixture.Application" Version="1.141.2.0" Publisher="CN=Fixture" /></Package>')}}finally{$writer.Dispose()}
    }finally{$zip.Dispose()}
}
