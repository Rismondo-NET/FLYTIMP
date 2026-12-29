function Get-FixtureScriptAst([string]$Script){
    $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput($Script,[ref]$tokens,[ref]$errors)
    if($errors.Count){throw ('Generated script parse failed: '+($errors.Message -join '; '))};$ast
}
function Assert-FixtureCommandShape([string]$Script,[string]$Expected){
    $actualAst=Get-FixtureScriptAst $Script;$expectedAst=Get-FixtureScriptAst $Expected
    $shape={param($ast) @($ast.FindAll({param($node) $node -is [Management.Automation.Language.CommandAst]},$true) | ForEach-Object {([string]$_.InvocationOperator)+':'+$_.GetCommandName()+':'+(($_.CommandElements | ForEach-Object {$_.GetType().Name}) -join ',')}) -join "`n"}
    if((& $shape $actualAst) -cne (& $shape $expectedAst)){throw 'Untrusted metadata changed the generated CommandAst shape'}
    $actualAst
}
function Get-FixtureAssignmentValue($Ast,[string]$Name){
    $assignments=@($Ast.FindAll({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left -is [Management.Automation.Language.VariableExpressionAst] -and $node.Left.VariablePath.UserPath -eq $Name},$true))
    if($assignments.Count -ne 1){throw ('Expected one generated assignment for '+$Name)}
    & ([scriptblock]::Create($assignments[0].Right.Extent.Text))
}
