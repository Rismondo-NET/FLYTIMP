param([string]$Workspace,[string]$Scratch)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/Factory.Core.ps1')
$installer=New-Object -ComObject WindowsInstaller.Installer
function Query($Database,[string]$Sql){
    $v=$Database.OpenView($Sql)
    try{[void]$v.Execute()}finally{[void]$v.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($v)}
}
foreach($kind in @('wrapper','mozilla','native')){
    $path=Join-Path $Scratch ($kind+'.msi')
    $db=$installer.OpenDatabase($path,3)
    try{
        Query $db 'CREATE TABLE `Property` (`Property` CHAR(72) NOT NULL, `Value` CHAR(0) LOCALIZABLE PRIMARY KEY `Property`)'
        Query $db "INSERT INTO Property (Property, Value) VALUES ('ProductVersion', '1.2.0')"
        Query $db "INSERT INTO Property (Property, Value) VALUES ('ProductCode', '{12345678-1234-1234-1234-123456789012}')"
        Query $db "INSERT INTO Property (Property, Value) VALUES ('UpgradeCode', '{22345678-1234-1234-1234-123456789012}')"
        Query $db 'CREATE TABLE `Component` (`Component` CHAR(72) NOT NULL PRIMARY KEY `Component`)'
        if($kind -ne 'wrapper'){Query $db "INSERT INTO Component (Component) VALUES ('Main')"}
        if($kind -eq 'mozilla'){
            Query $db "INSERT INTO Property (Property, Value) VALUES ('Manufacturer', 'Mozilla')"
            Query $db 'CREATE TABLE `CustomAction` (`Action` CHAR(72) NOT NULL, `Source` CHAR(72), `Target` CHAR(0) PRIMARY KEY `Action`)'
            Query $db "INSERT INTO CustomAction (Action, Source, Target) VALUES ('RunInstallNoDir', 'WrappedExe', '/S /LaunchedFromMSI')"
        }
        [void]$db.Commit()
    }finally{[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($db)}
    $metadata=Read-FactoryMsi $path
    if($metadata.IsWrapper -ne ($kind -ne 'native')){throw ('Incorrect MSI classification: '+$kind)}
    if($metadata.ProductVersion -ne '1.2.0'){throw 'Lost MSI metadata'}
}
[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($installer)
$wrapper=Read-FactoryMsi (Join-Path $Scratch 'wrapper.msi')
$recipe=@{detectionPath=$Scratch;detectionFile='fixture.exe';uninstallFile='%ProgramFiles%\Mozilla Firefox\uninstall\helper.exe';uninstallArgs='/S'}
Test-FactoryMsiRecipe $recipe $wrapper
$query=Get-FactoryVersionQuery $recipe $wrapper
if($query -match 'RelatedProducts'){throw 'MSI wrapper must not query product registration'}
foreach($bad in @(@{},@{detectionPath=$Scratch;detectionFile='fixture.exe'})){
    $failed=$false;try{Test-FactoryMsiRecipe $bad $wrapper}catch{$failed=$true}
    if(-not $failed){throw 'Incomplete wrapper recipe was accepted'}
}
$uninstall=Get-FactoryUninstallCommand $recipe
if($uninstall -notmatch 'helper.exe' -or $uninstall -match 'Start-ADTMsiProcess'){throw 'MSI wrapper did not use the application uninstaller'}
$tokens=$null;$errors=$null
[void][Management.Automation.Language.Parser]::ParseInput($uninstall,[ref]$tokens,[ref]$errors)
if($errors){throw 'Uninstall syntax invalid'}
# A real versioned PE file, but no installed MSI product, exercises the generated probes.
Copy-Item (Join-Path $PSHOME 'powershell.exe') (Join-Path $Scratch 'fixture.exe')
$info=[Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $Scratch 'fixture.exe'))
$version='{0}.{1}.{2}.{3}' -f $info.FileMajorPart,$info.FileMinorPart,$info.FileBuildPart,$info.FilePrivatePart
$rules=New-FactoryVersionRules $query $version
Set-Content (Join-Path $Scratch 'Detect.ps1') $rules.detection -Encoding UTF8
Set-Content (Join-Path $Scratch 'Require.ps1') $rules.requirement -Encoding UTF8
Write-Output 'MSI_WRAPPER_CHECKS_PASSED'
