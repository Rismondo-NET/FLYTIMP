param([string]$Output)
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
foreach($kind in @('main','dependency')){
    $folder=Join-Path $Output $kind;New-Item -ItemType Directory -Path $folder -Force | Out-Null
    $name=if($kind -eq 'main'){'Fixture.UserApp'}else{'Fixture.Framework'}
    $properties=if($kind -eq 'main'){'<DisplayName>Fixture</DisplayName>'}else{'<Framework>true</Framework>'}
    $dependencies=if($kind -eq 'main'){'<Dependencies><PackageDependency Name="Fixture.Framework" Publisher="CN=Fixture Vendor, O=Fixture Vendor" MinVersion="1.0.0.0"/></Dependencies>'}else{''}
    $manifest='<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"><Identity Name="'+$name+'" Publisher="CN=Fixture Vendor, O=Fixture Vendor" Version="1.0.0.0" ProcessorArchitecture="x64"/><Properties>'+$properties+'</Properties>'+$dependencies+'</Package>'
    [IO.File]::WriteAllText((Join-Path $folder 'AppxManifest.xml'),$manifest)
    [IO.Compression.ZipFile]::CreateFromDirectory($folder,(Join-Path $Output ($kind+'.msix')))
}
