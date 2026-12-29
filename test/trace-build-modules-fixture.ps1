param([Parameter(Mandatory=$true)][string]$PayloadPath)
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$root=Split-Path $PSScriptRoot -Parent
$script:moduleByCommand=@{}
$script:invokedModules=@{}
foreach($file in Get-ChildItem -LiteralPath (Join-Path $root 'powershell') -File -Filter '*.ps1'){
    if($file.Name -eq 'Invoke-Factory.ps1'){continue}
    $tokens=$null;$errors=$null
    $ast=[Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$tokens,[ref]$errors)
    if($errors){throw $errors[0].Message}
    foreach($statement in $ast.EndBlock.Statements){
        if($statement -is [Management.Automation.Language.FunctionDefinitionAst]){
            $script:moduleByCommand[$statement.Name]='powershell/'+$file.Name
        }
    }
}
$breakpoint=Set-PSBreakpoint -Command @($script:moduleByCommand.Keys) -Action {
    $stack=@(Get-PSCallStack)
    if($stack.Command -contains 'New-FactoryBuild'){
        $name=$stack[1].Command
        if($script:moduleByCommand.ContainsKey($name)){
            $script:invokedModules[$script:moduleByCommand[$name]]=$true
        }
    }
}
try{
    . (Join-Path $PSScriptRoot 'custom-sources-build-fixture.ps1') -PayloadPath $PayloadPath
    if(Get-Command Get-FactoryRelease,Get-FactoryToken,Publish-FactoryBuild -ErrorAction SilentlyContinue){
        throw 'The package fixture loaded Factory.Operations.ps1'
    }
    $names=@{
        'Factory-ShortcutCleanup.ps1'='ShortcutCleanup.ps1'
        'FactoryDetect.ps1'='Detection.ps1'
    }
    foreach($phase in @('preInstall','postInstall','preUninstall','postUninstall','preRepair','postRepair','install','uninstall','repair')){
        $names[$phase+'.ps1']='Customization.ps1'
    }
    $folder=Join-Path $result.sourcePath 'SupportFiles/FactoryScripts'
    $support=@(if(Test-Path -LiteralPath $folder){foreach($file in Get-ChildItem -LiteralPath $folder -File -Recurse){
        $module=if($names.ContainsKey($file.Name)){$names[$file.Name]}else{$file.Name}
        if(-not (Test-Path -LiteralPath (Join-Path $root ('powershell/'+$module)) -PathType Leaf)){
            throw ('No generator module for support file '+$file.Name)
        }
        @{name=$file.Name;module='powershell/'+$module}
    }})
    # Embedded helpers are copied as function text and need not run during generation.
    $embedded=@(foreach($path in @($result.detectionPath,$result.requirementPath,(Join-Path $result.sourcePath 'Invoke-AppDeployToolkit.ps1'))){
        $tokens=$null;$errors=$null
        $ast=[Management.Automation.Language.Parser]::ParseFile($path,[ref]$tokens,[ref]$errors)
        foreach($definition in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]},$true)){
            if($script:moduleByCommand.ContainsKey($definition.Name)){
                @{name=$definition.Name;module=$script:moduleByCommand[$definition.Name]}
            }
        }
    })
    $trace=@{invoked=@($script:invokedModules.Keys | Sort-Object);support=$support;embedded=$embedded}
    [Console]::Out.WriteLine('BUILD_MODULE_TRACE:'+(ConvertTo-Json -Compress -Depth 4 -InputObject $trace))
}finally{Remove-PSBreakpoint -Breakpoint $breakpoint}
