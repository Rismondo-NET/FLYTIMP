param([string]$ToolkitRoot)
# Load the pinned CLR constructor without leaving toolkit commands in fixture
# scope. Stubs retain synthetic effects but enforce the real parameter type.
if(-not ('PSADT.ProcessManagement.ProcessDefinition' -as [type])){
    $fixturePreviousModulePath=$env:PSModulePath
    try{
        # A caller launched by PowerShell 7 can inherit its module directories.
        # Resolve Windows PowerShell built-ins while importing the 5.1 module.
        $env:PSModulePath=Join-Path $PSHOME 'Modules'
        Import-Module (Join-Path $ToolkitRoot 'runtime/PSADT/PSAppDeployToolkit/PSAppDeployToolkit.psd1') -Prefix FixtureTypes -Force
        Remove-Module PSAppDeployToolkit -Force
    }finally{$env:PSModulePath=$fixturePreviousModulePath}
}
