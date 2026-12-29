#Requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$Directory,

    [Parameter(Mandatory)]
    [string]$OutFile
)

$ErrorActionPreference = 'Stop'
$agent = Get-Item -LiteralPath (Join-Path $Directory 'Microsoft.Management.Services.IntuneWindowsAgent.exe')
$versionInfo = $agent.VersionInfo
$imeVersion = '{0}.{1}.{2}.{3}' -f $versionInfo.FileMajorPart, $versionInfo.FileMinorPart,
    $versionInfo.FileBuildPart, $versionInfo.FilePrivatePart
if ($imeVersion -eq '0.0.0.0') {
    throw 'The Intune Management Extension executable has no file version.'
}

$rows = [System.Collections.Generic.List[object]]::new()
foreach ($file in Get-ChildItem -LiteralPath $Directory -Filter '*.dll' -File) {
    # Read PE metadata and constant blobs as data. The DLL never enters the PowerShell runspace.
    $stream = [System.IO.File]::OpenRead($file.FullName)
    $pe = $null
    try {
        $pe = [System.Reflection.PortableExecutable.PEReader]::new(
            $stream, [System.Reflection.PortableExecutable.PEStreamOptions]::LeaveOpen
        )
        if (-not $pe.HasMetadata) { continue }
        $metadata = [System.Reflection.Metadata.PEReaderExtensions]::GetMetadataReader($pe)
        foreach ($typeHandle in $metadata.TypeDefinitions) {
            $type = $metadata.GetTypeDefinition($typeHandle)
            $namespace = $metadata.GetString($type.Namespace)
            $typeName = $metadata.GetString($type.Name)
            if ($namespace) { $typeName = "$namespace.$typeName" }
            foreach ($fieldHandle in $type.GetFields()) {
                $field = $metadata.GetFieldDefinition($fieldHandle)
                $constantHandle = $field.GetDefaultValue()
                if ($constantHandle.IsNil) { continue }

                $constant = $metadata.GetConstant($constantHandle)
                $blob = $metadata.GetBlobReader($constant.Value)
                $value = switch ($constant.TypeCode) {
                    'Int32' { $blob.ReadInt32() }
                    'UInt32' { $blob.ReadUInt32() }
                    'Int64' { $blob.ReadInt64() }
                    'UInt64' { $blob.ReadUInt64() }
                }
                if ($null -eq $value -or $value -lt [int32]::MinValue -or $value -gt [uint32]::MaxValue) {
                    continue
                }
                $code = [uint32]([int64]$value -band [uint32]::MaxValue)
                # The supplied IME snapshot scans the four Intune HRESULT high words.
                if (($code -shr 16) -notin 0x87D0, 0x87D1, 0x87D2, 0x87D3) { continue }
                $rows.Add([pscustomobject]@{
                    hex = ('0x{0:X8}' -f $code)
                    name = $metadata.GetString($field.Name)
                    type = $typeName
                    dll = $file.Name
                })
            }
        }
    } finally {
        if ($pe) { $pe.Dispose() }
        $stream.Dispose()
    }
}

if ($rows.Count -eq 0) {
    throw 'No Intune HRESULT constants were found in the supplied directory.'
}
$snapshot = [ordered]@{
    imeVersion = $imeVersion
    codes = @($rows | Sort-Object hex, type, name, dll -Unique)
}
$json = $snapshot | ConvertTo-Json -Depth 4
$outputPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutFile)
[System.IO.File]::WriteAllText($outputPath, ($json -replace "\r\n", "`n") + "`n")
