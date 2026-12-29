param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
$installer=New-Object -ComObject WindowsInstaller.Installer
function Query($Database,[string]$Sql){
    $view=$Database.OpenView($Sql)
    try{[void]$view.Execute()}finally{[void]$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)}
}
try{
    $results=@(foreach($kind in @('present','absent')){
        $path=Join-Path $Scratch ($kind+'.msi');$database=$installer.OpenDatabase($path,3)
        try{
            Query $database 'CREATE TABLE `Property` (`Property` CHAR(72) NOT NULL, `Value` CHAR(0) LOCALIZABLE PRIMARY KEY `Property`)'
            Query $database "INSERT INTO Property (Property, Value) VALUES ('ProductVersion', '1.0')"
            Query $database "INSERT INTO Property (Property, Value) VALUES ('ProductCode', '{12345678-1234-1234-1234-123456789012}')"
            if($kind -eq 'present'){
                Query $database "INSERT INTO Property (Property, Value) VALUES ('ALLUSERS', '2')"
                Query $database "INSERT INTO Property (Property, Value) VALUES ('MSIINSTALLPERUSER', '1')"
            }
            [void]$database.Commit()
        }finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($database)}
        Read-FactoryMsi $path
    })
    ConvertTo-Json -InputObject $results -Depth 10 -Compress
}finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)}
