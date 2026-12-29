param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
$marker='## <Perform Uninstallation tasks here>'
$cases=@(
    @{name='valid';values=@{ProductCode='{12345678-1234-1234-1234-123456789012}';UpgradeCode='{ABCDEF01-abcd-EF01-2345-6789abcdef01}'}},
    @{name='no upgrade code';values=@{ProductCode='{12345678-1234-1234-1234-123456789012}'}},
    @{name='empty upgrade code';values=@{ProductCode='{12345678-1234-1234-1234-123456789012}';UpgradeCode=''}},
    @{name='marker in upgrade code';values=@{ProductCode='{12345678-1234-1234-1234-123456789012}';UpgradeCode="{12345678-1234-1234-1234-123456789012}'+'$marker"}},
    @{name='marker in product code';values=@{ProductCode="'; $marker; '"}},
    @{name='no braces';values=@{ProductCode='12345678-1234-1234-1234-123456789012'}},
    @{name='trailing newline';values=@{ProductCode="{12345678-1234-1234-1234-123456789012}`n"}},
    @{name='short';values=@{ProductCode='{1234}'}}
)
$results=@(foreach($case in $cases){
    $code=$null
    try{Assert-FactoryMsiGuids $case.values}catch{$code=$_.Exception.Data['FactoryCode'];if(-not $code){$code='OTHER:'+$_.Exception.Message}}
    [pscustomobject]@{name=$case.name;code=$code}
})
# A real MSI database: the property is read, then refused, and a valid one is returned unchanged.
$installer=New-Object -ComObject WindowsInstaller.Installer
function Query($Database,[string]$Sql){
    $view=$Database.OpenView($Sql)
    try{[void]$view.Execute()}finally{[void]$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)}
}
try{
    foreach($kind in @('good','crafted')){
        $path=Join-Path $Scratch ($kind+'.msi');$database=$installer.OpenDatabase($path,3)
        try{
            Query $database 'CREATE TABLE `Property` (`Property` CHAR(72) NOT NULL, `Value` CHAR(0) LOCALIZABLE PRIMARY KEY `Property`)'
            Query $database "INSERT INTO Property (Property, Value) VALUES ('ProductVersion', '1.0')"
            Query $database "INSERT INTO Property (Property, Value) VALUES ('ProductCode', '{12345678-1234-1234-1234-123456789012}')"
            $upgrade=if($kind -eq 'good'){'{ABCDEF01-abcd-EF01-2345-6789abcdef01}'}else{"{12345678-1234-1234-1234-123456789012}$marker"}
            Query $database ("INSERT INTO Property (Property, Value) VALUES ('UpgradeCode', '"+$upgrade+"')")
            [void]$database.Commit()
        }finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($database)}
        $code=$null;$read=$null
        try{$read=Read-FactoryMsi $path}catch{$code=$_.Exception.Data['FactoryCode'];if(-not $code){$code='OTHER:'+$_.Exception.Message}}
        $results+=[pscustomobject]@{name='msi '+$kind;code=$code;productCode=if($read){$read.ProductCode}else{$null};upgradeCode=if($read){$read.UpgradeCode}else{$null}}
    }
}finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)}
ConvertTo-Json -InputObject @($results) -Depth 5 -Compress
