# PSADT 4.1.8 policy generator and endpoint functions. Never executes an installer.
function Set-LegacyRunningAppPolicy([string]$Script,$Recipe,[string]$Source){
    if(-not $Recipe.runningApp.enabled){return $Script}
    $folder=Join-Path $Source 'SupportFiles\FactoryScripts';New-Item -ItemType Directory -Path $folder -Force | Out-Null
    Copy-Item -LiteralPath $PSCommandPath -Destination (Join-Path $folder 'RunningAppPolicy.ps1') -Force
    $policy=$Recipe.runningApp | ConvertTo-Json -Depth 12 | ConvertFrom-Json
    if($Recipe.installerPolicy){$policy | Add-Member -NotePropertyName returnCodes -NotePropertyValue @($Recipe.installerPolicy.returnCodes)}
    $encoded=ConvertTo-FactoryJsonExpression $policy
    $parameter="    [ValidateSet('Install','Update')]`r`n    [string]`$FactoryDeploymentPurpose = 'Install',`r`n"
    foreach($marker in @("    # Default is 'Install'.",'    $adtSession = Open-ADTSession @adtSession @iadtParams -PassThru')){if(([regex]::Matches($Script,[regex]::Escape($marker))).Count -ne 1){throw ('PSADT running-app placeholder missing or duplicated: '+$marker)}}
    $Script=$Script.Replace("    # Default is 'Install'.",$parameter+"    # Default is 'Install'.")
    # This is a factory parameter, not a parameter accepted by Open-ADTSession.
    $Script=$Script.Replace('    $adtSession = Open-ADTSession @adtSession @iadtParams -PassThru',"    [void]`$iadtParams.Remove('FactoryDeploymentPurpose')`r`n    `$adtSession = Open-ADTSession @adtSession @iadtParams -PassThru")
    $load=". (Join-Path `$adtSession.DirSupportFiles 'FactoryScripts\RunningAppPolicy.ps1')`r`n`$FactoryRunningAppPolicy = $encoded`r`n"
    if(-not $Script.Contains('## MARK: Invocation')){throw 'PSADT invocation marker missing'}
    $Script=$Script.Replace('## MARK: Invocation',"## MARK: Invocation`r`n"+$load)
    $patterns=@('(?s)    ## Show Welcome Message, close processes.*?    Show-ADTInstallationWelcome @saiwParams','(?s)    ## If there are processes to close, show Welcome Message with a 60 second countdown before automatically closing\.\s+    if \(\$adtSession.AppProcessesToClose.Count -gt 0\)\s+\{\s+Show-ADTInstallationWelcome -CloseProcesses \$adtSession.AppProcessesToClose -CloseProcessesCountdown 60\s+\}')
    $replacement="    Invoke-FactoryRunningAppPolicy -Policy `$FactoryRunningAppPolicy -Action `$FactoryDeploymentPurpose.ToLowerInvariant()"
    if([regex]::Matches($Script,$patterns[0]).Count -ne 1){throw 'PSADT install welcome marker changed'}
    $Script=[regex]::Replace($Script,$patterns[0],[Text.RegularExpressions.MatchEvaluator]{param($m) $replacement})
    # Replace the uninstall occurrence only; repair retains the existing toolkit behavior.
    $rx=[regex]::new($patterns[1]);if($rx.Matches($Script).Count -lt 1){throw 'PSADT uninstall welcome marker changed'}
    $Script=$rx.Replace($Script,"    Invoke-FactoryRunningAppPolicy -Policy `$FactoryRunningAppPolicy -Action 'uninstall'",1)
    $Script
}
