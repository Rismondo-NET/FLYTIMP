param([string]$Root,[string]$RejectedSources='')
$ErrorActionPreference='Stop'
$module=Import-Module (Join-Path $Root 'runtime/PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psd1') -Force -PassThru
$commands=@{};foreach($entry in Get-Command -Module $module.Name){$commands[$entry.Name]=$entry}
$files=@(Get-ChildItem -LiteralPath (Join-Path $Root 'powershell') -Filter '*.ps1' -Recurse | ForEach-Object {$_.FullName})
$script:checked=0
function Assert-Normalized($Value,$Location){
    $arrays=@($Value.FindAll({param($n) $n -is [Management.Automation.Language.ArrayExpressionAst]},$true))
    $valid=$arrays.Count -gt 0 -and $arrays[0].Extent.Text -ceq $Value.Extent.Text
    if($valid){
        $statements=$arrays[0].SubExpression.Statements
        $valid=$statements.Count -eq 1 -and $statements[0] -is [Management.Automation.Language.PipelineAst] -and $statements[0].PipelineElements.Count -eq 1
        if($valid){$call=$statements[0].PipelineElements[0];$valid=$call -is [Management.Automation.Language.CommandAst] -and $call.GetCommandName() -ceq 'ConvertTo-FactoryProcessDefinition' -and $call.Redirections.Count -eq 0}
    }
    if(-not $valid){throw ('PROCESS_BOUNDARY_BYPASSES_HELPER '+$Location+': '+$Value.Extent.Text)}
}
# This existing generator replacement opens the native template session. Pin its
# empty process list; any new factory-authored definition must use the helper.
$template=[Management.Automation.Language.Parser]::ParseFile((Join-Path $Root 'runtime/PSADT/Invoke-AppDeployToolkit.ps1'),[ref]$null,[ref]$null)
$sessionAssignment=$template.Find({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$adtSession'},$true)
$sessionHash=$sessionAssignment.Right.Find({param($n) $n -is [Management.Automation.Language.HashtableAst]},$true)
$nativeProcesses=@($sessionHash.KeyValuePairs | Where-Object {$_.Item1.Value -eq 'AppProcessesToClose'})
if($nativeProcesses.Count -ne 1 -or $nativeProcesses[0].Item2.Extent.Text -ne '@()'){throw 'REVIEW_NATIVE_SESSION_PROCESS_DEFINITIONS'}
$nativeOpen='    $adtSession = Open-ADTSession @adtSession @iadtParams -PassThru'
$nativeOpenReplacement="    [void]`$iadtParams.Remove('FactoryDeploymentPurpose')`r`n"+$nativeOpen
function Test-FactoryBoundaries([string[]]$Paths){
    foreach($file in $Paths){
        $errors=$null;$ast=[Management.Automation.Language.Parser]::ParseFile($file,[ref]$null,[ref]$errors)
        if($errors){throw ($errors.Message -join ';')}
        $trees=@(@{ast=$ast;literal=$false;literalText=''})
        foreach($literal in @($ast.FindAll({param($n) ($n -is [Management.Automation.Language.StringConstantExpressionAst] -or $n -is [Management.Automation.Language.ExpandableStringExpressionAst]) -and $n.Value -match '\b[A-Za-z]+-ADT[A-Za-z]+'},$true))){
            $parseErrors=$null;$embedded=[Management.Automation.Language.Parser]::ParseInput($literal.Value,[ref]$null,[ref]$parseErrors)
            # Template-region regular expressions are not executable strings.
            if(-not $parseErrors){$trees+=@(@{ast=$embedded;literal=$true;literalText=$literal.Value})}
        }
        foreach($tree in $trees){foreach($call in @($tree.ast.FindAll({param($n) $n -is [Management.Automation.Language.CommandAst]},$true))){
            $name=($call.GetCommandName() -split '\\')[-1]
            if(-not $name){continue}
            $command=$commands[$name]
            if(-not $command){continue}
            $typed=@($command.Parameters.Values | Where-Object {$_.ParameterType -eq [PSADT.ProcessManagement.ProcessDefinition[]]})
            if(-not $typed.Count){continue}
            if($tree.literal -and $file -eq (Join-Path $Root 'powershell/RunningAppPolicy.ps1') -and @($nativeOpen,$nativeOpenReplacement) -ccontains $tree.literalText){continue}
            $location=$file+':'+$call.Extent.StartLineNumber+' '+$command.Name
            $splats=@()
            for($i=1;$i -lt $call.CommandElements.Count;$i++){
                $element=$call.CommandElements[$i]
                if($element -is [Management.Automation.Language.VariableExpressionAst] -and $element.Splatted){$splats+=@($element);continue}
                if($element -isnot [Management.Automation.Language.CommandParameterAst]){throw ('PROCESS_BOUNDARY_POSITIONAL_ARGUMENT '+$location)}
                $parameters=@($command.Parameters.Values | Where-Object {$_.Name -like ($element.ParameterName+'*') -or $_.Aliases -contains $element.ParameterName})
                if($parameters.Count -ne 1){throw ('PROCESS_BOUNDARY_UNKNOWN_PARAMETER '+$location)}
                $parameter=$parameters[0];$value=$element.Argument
                if(-not $value -and $parameter.ParameterType -ne [Management.Automation.SwitchParameter]){$i++;$value=$call.CommandElements[$i]}
                if($typed.Name -contains $parameter.Name){Assert-Normalized $value $location;$script:checked++}
            }
            foreach($splat in $splats){
                $scope=$call.Parent
                while($scope.Parent -and $scope -isnot [Management.Automation.Language.FunctionDefinitionAst]){$scope=$scope.Parent}
                $variable='$'+$splat.VariablePath.UserPath
                $assignments=@($scope.FindAll({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -ieq $variable},$true))
                if($assignments.Count -ne 1){throw ('PROCESS_BOUNDARY_UNPROVEN_SPLAT '+$location)}
                $hashes=@($assignments[0].Right.FindAll({param($n) $n -is [Management.Automation.Language.HashtableAst]},$true))
                if(-not $hashes.Count -or $hashes[0].Extent.Text -cne $assignments[0].Right.Extent.Text){throw ('PROCESS_BOUNDARY_UNPROVEN_SPLAT '+$location)}
                $values=@(foreach($pair in $hashes[0].KeyValuePairs){if($typed.Name -contains $pair.Item1.Value){$pair.Item2}})
                if($values.Count -ne 1){throw ('PROCESS_BOUNDARY_UNPROVEN_SPLAT '+$location)}
                Assert-Normalized $values[0] $location;$script:checked++
                foreach($write in @($scope.FindAll({param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text.StartsWith($variable,[StringComparison]::OrdinalIgnoreCase) -and $n.Left.Extent.Text -ine $variable},$true))){
                    $left=$write.Left
                    if($left -is [Management.Automation.Language.MemberExpressionAst] -and $left.Expression.Extent.Text -ieq $variable){$key=$left.Member.Value}
                    elseif($left -is [Management.Automation.Language.IndexExpressionAst] -and $left.Target.Extent.Text -ieq $variable -and $left.Index -is [Management.Automation.Language.StringConstantExpressionAst]){$key=$left.Index.Value}
                    else{throw ('PROCESS_BOUNDARY_MUTATED_SPLAT '+$location)}
                    if($typed.Name -contains $key){Assert-Normalized $write.Right $location}
                }
                foreach($method in @($scope.FindAll({param($n) $n -is [Management.Automation.Language.InvokeMemberExpressionAst] -and $n.Expression.Extent.Text -ieq $variable},$true))){
                    if($method.Member.Value -ne 'Remove'){throw ('PROCESS_BOUNDARY_MUTATED_SPLAT '+$location)}
                }
            }
        }}
    }
}
Test-FactoryBoundaries $files
$checked=$script:checked;$rejected=0
if($RejectedSources){foreach($source in Get-ChildItem -LiteralPath $RejectedSources -Filter '*.ps1'){
    $failure=$null
    try{Test-FactoryBoundaries @($source.FullName)}catch{$failure=$_.Exception.Message}
    if(-not $failure -or $failure -notmatch '^PROCESS_BOUNDARY_'){throw ('BYPASS_WAS_NOT_REJECTED '+$source.Name+': '+$failure)}
    $rejected++
}}
@{moduleVersion=$module.Version.ToString();checked=$checked;files=$files.Count;rejected=$rejected} | ConvertTo-Json -Compress
