function Set-FactoryPsadtBranding($Settings,$Recipe,[string]$Source){
    # The application icon remains the Intune icon. Customer artwork is package-local.
    $branding=$Settings.psadtBranding
    $assets=@{Logo='..\Assets\AppIcon.png';LogoDark='..\Assets\AppIcon.png'}
    foreach($entry in @(
        @{property='logoBase64';key='Logo';file='CustomerLogo.png'},
        @{property='logoDarkBase64';key='LogoDark';file='CustomerLogoDark.png'},
        @{property='bannerBase64';key='Banner';file='CustomerBanner.png'}
    )){
        $value=[string]$branding.($entry.property)
        if(-not $value){continue}
        if($value.Length -gt 349528){throw 'Customer PSADT artwork must be a PNG up to 256 KiB'}
        $bytes=[Convert]::FromBase64String($value)
        if($bytes.Length -gt 262144){throw 'Customer PSADT artwork must be a PNG up to 256 KiB'}
        Add-Type -AssemblyName System.Drawing
        $stream=[IO.MemoryStream]::new($bytes,$false)
        try{
            $image=[Drawing.Image]::FromStream($stream)
            try{
                if($image.RawFormat.Guid -ne [Drawing.Imaging.ImageFormat]::Png.Guid -or $image.Width -gt 2048 -or $image.Height -gt 2048){throw 'Customer PSADT artwork must be a PNG up to 2048 pixels'}
            }finally{$image.Dispose()}
        }finally{$stream.Dispose()}
        [IO.File]::WriteAllBytes((Join-Path $Source ('Assets\'+$entry.file)),$bytes)
        $assets[$entry.key]='..\Assets\'+$entry.file
    }
    if(-not $branding.logoDarkBase64){$assets.LogoDark=$assets.Logo}
    $assetConfig='Assets = @{ '+((@('Logo','LogoDark','Banner') | Where-Object {$assets.ContainsKey($_)} | ForEach-Object {$_+' = '+(Quote-PS $assets[$_])}) -join '; ')
    $assetConfig+=' }'
    $ui=@()
    if($branding.dialogStyle){
        if($branding.dialogStyle -cnotin @('Fluent','Classic')){throw 'Invalid customer PSADT dialog style'}
        $ui+='DialogStyle = '+(Quote-PS $branding.dialogStyle)
    }
    if($branding.accentColor){
        if($branding.accentColor -notmatch '^#[0-9a-fA-F]{6}$'){throw 'Invalid customer PSADT accent color'}
        # PSADT 4.1.8 expects a numeric ARGB literal, not a quoted CSS color.
        $ui+='FluentAccentColor = 0xFF'+$branding.accentColor.Substring(1).ToUpperInvariant()
    }
    if($Recipe.runningApp.enabled){
        $ui+='LanguageOverride = '+$(if($Recipe.runningApp.language -eq 'auto'){'$null'}else{Quote-PS $Recipe.runningApp.language})
        $ui+='DeferExitCode = 1602';$ui+='DefaultExitCode = 1602'
        if($Settings.deployMode -eq 'Auto' -and -not (Test-FactoryRequestedBalloon $Recipe)){$ui+='BalloonNotifications = $false'}
    }
    @{assetsConfig=$assetConfig;uiConfig=$(if($ui.Count){'UI = @{ '+($ui -join '; ')+' }'}else{''})}
}

function Get-FactoryUninstallDeployMode($Settings,$Recipe){
    if($Settings.uninstallDeployMode){
        if($Settings.uninstallDeployMode -cnotin @('Silent','Auto','Interactive','NonInteractive')){throw 'Invalid PSADT uninstall deployment mode'}
        return [string]$Settings.uninstallDeployMode
    }
    if($Recipe.runningApp.enabled -and $Recipe.runningApp.uninstall.behavior -eq 'prompt'){return 'Auto'}
    return 'Silent'
}

function Set-FactoryRunningAppUi([string]$Script,$Settings,$Recipe){
    if($Settings.deployMode -ne 'Auto' -or -not $Recipe.runningApp.enabled){return $Script}
    # Only exact vendor template calls are replaced, before customization inserts author code.
    $pattern='(?m)^    Show-ADTInstallationProgress(?=\r?$)'
    if([regex]::Matches($Script,$pattern).Count -ne 3){throw 'PSADT progress placeholders changed'}
    [regex]::Replace($Script,$pattern,'    # Running-app policy owns the automatic update UI.')
}
function Test-FactoryRequestedBalloon($Recipe){
    foreach($field in @('preInstallScript','installScript','postInstallScript','preUninstallScript','uninstallScript','postUninstallScript','repairScript')){
        if(-not $Recipe.$field){continue}
        $tokens=$null;$errors=$null;$ast=[Management.Automation.Language.Parser]::ParseInput([string]$Recipe.$field,[ref]$tokens,[ref]$errors)
        if($ast.Find({param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -ieq 'Show-ADTBalloonTip'},$true)){return $true}
    }
    $false
}
