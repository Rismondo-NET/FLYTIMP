param([string]$ScriptPath)
$ErrorActionPreference='Stop'
$tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($ScriptPath,[ref]$tokens,[ref]$errors)
if($errors){throw ($errors.Message -join '; ')}
$guard=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Assert-FactoryUserIdentity'},$true)
if(-not $guard){throw 'Generated identity guard is missing'}
$classification=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-FactoryUserIdentity'},$true)
. ([scriptblock]::Create($classification.Extent.Text))
. ([scriptblock]::Create($guard.Extent.Text))
function Write-ADTLogEntry {param($Message,$Severity) $script:guardMessage=$Message}
function Close-ADTSession {param($ExitCode) $script:guardExit=$ExitCode}
foreach($sid in @('S-1-5-18','S-1-5-19','S-1-5-20','S-1-5-80-123-456-789-1-2','')){
    $script:guardExit=$null;$script:guardMessage=$null
    if(Assert-FactoryUserIdentity $sid){throw ('Service identity accepted: '+$sid)}
    if($script:guardExit -ne 69041 -or -not $script:guardMessage){throw 'Identity guard did not log and end deployment with 69041'}
}
foreach($sid in @('S-1-5-21-123-456-789-1001','S-1-12-1-123-456-789-123')){
    $script:guardExit=$null;$script:guardMessage=$null
    if(-not (Assert-FactoryUserIdentity $sid) -or $script:guardExit -or $script:guardMessage){throw 'Normal Windows user rejected'}
}
foreach($name in @('Install-ADTDeployment','Uninstall-ADTDeployment','Repair-ADTDeployment')){
    $phase=$ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name},$true)
    $commands=@($phase.Body.FindAll({param($node) $node -is [Management.Automation.Language.CommandAst]},$true) | Sort-Object {$_.Extent.StartOffset})
    if(-not $commands.Count -or $commands[0].GetCommandName() -ne 'Assert-FactoryUserIdentity'){throw ('Identity guard does not precede every command in '+$name)}
}
'USER_IDENTITY_GUARD_PASSED'
