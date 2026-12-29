#requires -Version 5.1
[CmdletBinding()]
param([switch]$RenewCertificate,[string]$Root,[switch]$Preview,[string]$PreviewScreenshot,[ValidateRange(0,6)][int]$PreviewStep=0)
$ErrorActionPreference='Stop'
try{
$source=Split-Path $PSScriptRoot -Parent
if($Root -and $Root.Contains('"')){throw 'Invalid installation path.'}
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin=([Security.Principal.WindowsPrincipal]$identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if(-not $isAdmin -and -not $Preview){
    # Start-Process hides the code of a declined elevation (1223), this call reports it.
    $start=New-Object Diagnostics.ProcessStartInfo "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
    $start.Verb='runas';$start.UseShellExecute=$true
    $start.Arguments=('-NoProfile -ExecutionPolicy Bypass -STA -File "'+$PSCommandPath+'"'+$(if($RenewCertificate){' -RenewCertificate -Root "'+$Root+'"'}else{''}))
    $child=[Diagnostics.Process]::Start($start);$child.WaitForExit()
    exit $child.ExitCode
}
if((Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').InstallationType -eq 'Server Core'){throw 'The setup window needs Desktop Experience.'}
Add-Type -AssemblyName System.Windows.Forms
$formsAvailable=$true
$version=(Get-Content -LiteralPath (Join-Path $source 'package.json') -Raw | ConvertFrom-Json).version
foreach($file in 'Install-Platform.ps1','Platform-Identity.ps1','Platform-InstallSupport.ps1'){
    if(-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot $file))){throw "Missing $file. Extract the complete release again."}
}
Add-Type -AssemblyName System.Drawing
. (Join-Path $PSScriptRoot 'Platform-InstallSupport.ps1')
[Windows.Forms.Application]::EnableVisualStyles()
$script:step=0;$script:busy=$false;$script:finished=$false;$script:worker=$null;$script:pending=$null
$script:values=@{Root='C:\FLYTIMP';DnsName=$env:COMPUTERNAME;Port=8443;AllowedNetworks='';CertificateMode='Pfx';PfxPath='';PfxPassword='';CertificateThumbprint='';IpAddress=''}
if($RenewCertificate){
    if(-not $Root){$Root=$source};$script:values.Root=[IO.Path]::GetFullPath($Root).TrimEnd('\')
    try{$config=Get-Content -LiteralPath (Join-Path $script:values.Root 'data\private\server.json') -Raw | ConvertFrom-Json}
    catch{throw 'The HTTPS configuration could not be read. Check the installation folder.'}
    $script:values.Port=$config.port
    if($config.publicUrl){$script:values.DnsName=([Uri]$config.publicUrl).DnsSafeHost}else{$cert=[Security.Cryptography.X509Certificates.X509Certificate2]::new((Join-Path $script:values.Root 'data\private\https-public.cer'));$script:values.DnsName=$cert.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::DnsName,$false);$cert.Dispose()}
    $script:step=3
}
$form=New-Object Windows.Forms.Form
$form.Text=if($RenewCertificate){'FLYTIMP HTTPS renewal'}else{'FLYTIMP Setup'};$form.Size=New-Object Drawing.Size(1040,800);$form.MinimumSize=New-Object Drawing.Size(940,700);$form.StartPosition='CenterScreen';$form.Font=New-Object Drawing.Font('Segoe UI',10);$form.BackColor=[Drawing.Color]::FromArgb(246,248,250);$form.AutoScaleMode='Dpi'
$rail=New-Object Windows.Forms.Panel;$rail.Dock='Left';$rail.Width=240;$rail.BackColor=[Drawing.Color]::FromArgb(14,25,33);$form.Controls.Add($rail)
$brand=New-Object Windows.Forms.Label;$brand.Text='FLYTIMP';$brand.ForeColor=[Drawing.Color]::FromArgb(190,230,0);$brand.Font=New-Object Drawing.Font('Segoe UI',23,[Drawing.FontStyle]::Bold);$brand.SetBounds(28,32,195,45);$rail.Controls.Add($brand)
$tagline=New-Object Windows.Forms.Label;$tagline.Text="Life's too short to repackage Chrome.";$tagline.ForeColor=[Drawing.Color]::LightGray;$tagline.SetBounds(30,90,190,60);$rail.Controls.Add($tagline)
$script:stepLabels=@();$names=@('Welcome','Server & access','Check this server','HTTPS certificate','Review','Installation','Ready')
for($i=0;$i -lt $names.Count;$i++){$label=New-Object Windows.Forms.Label;$label.Text=('{0:00}  {1}' -f ($i+1),$names[$i]);$label.SetBounds(28,(170+$i*40),202,34);$rail.Controls.Add($label);$script:stepLabels+=@($label)}
$note=New-Object Windows.Forms.Label;$note.Text="WINDOWS SETUP`nCustomer, branding and sign-in follow in your browser.";$note.ForeColor=[Drawing.Color]::FromArgb(160,180,191);$note.SetBounds(28,570,190,80);$note.Anchor='Left,Bottom';$rail.Controls.Add($note)
$main=New-Object Windows.Forms.Panel;$main.Dock='Fill';$main.Padding=New-Object Windows.Forms.Padding(32,28,32,20);$form.Controls.Add($main);$main.BringToFront()
$footer=New-Object Windows.Forms.FlowLayoutPanel;$footer.Dock='Bottom';$footer.Height=52;$footer.FlowDirection='RightToLeft';$main.Controls.Add($footer)
$next=New-Object Windows.Forms.Button;$next.Text='Continue';$next.Width=160;$next.Height=38;$next.BackColor=[Drawing.Color]::FromArgb(190,230,0);$next.FlatStyle='Flat';$footer.Controls.Add($next)
$back=New-Object Windows.Forms.Button;$back.Text='Back';$back.Width=90;$back.Height=38;$footer.Controls.Add($back)
$cancel=New-Object Windows.Forms.Button;$cancel.Text='Close';$cancel.Width=90;$cancel.Height=38;$footer.Controls.Add($cancel)
$errorLabel=New-Object Windows.Forms.Label;$errorLabel.Dock='Bottom';$errorLabel.AutoSize=$true;$errorLabel.MaximumSize=New-Object Drawing.Size(650,0);$errorLabel.ForeColor=[Drawing.Color]::FromArgb(160,40,40);$main.Controls.Add($errorLabel)
$body=New-Object Windows.Forms.FlowLayoutPanel;$body.Dock='Fill';$body.FlowDirection='TopDown';$body.WrapContents=$false;$body.AutoScroll=$true;$main.Controls.Add($body);$body.BringToFront()
$again=New-Object Windows.Forms.Button;$again.Text='Check again';$again.AutoSize=$true;$again.Height=38;$footer.Controls.Add($again)
foreach($control in @($brand,$tagline,$note)+$script:stepLabels){
    $control.UseMnemonic=$false;$control.AutoSize=$true;$control.MaximumSize=New-Object Drawing.Size(209,0)
}
$rail.AutoScroll=$true
$script:fields=@{}
function Add-Text([string]$Text,[int]$Size=11,[int]$Height=55){$item=New-Object Windows.Forms.Label;$item.UseMnemonic=$false;$item.Text=$Text;$item.Width=670;$item.Height=$Height;$item.MaximumSize=New-Object Drawing.Size([Math]::Max(420,($body.ClientSize.Width-36)),0);$item.AutoSize=$true;$item.Margin=New-Object Windows.Forms.Padding(0,0,0,16);$item.Font=New-Object Drawing.Font('Segoe UI',$Size);if($Size -gt 20){$item.Font=New-Object Drawing.Font('Segoe UI',$Size,[Drawing.FontStyle]::Bold)};$body.Controls.Add($item);return $item}
function Add-Field([string]$Key,[string]$Label,[bool]$Secret=$false){$null=Add-Text $Label 10 24;$input=New-Object Windows.Forms.TextBox;$input.Width=610;$input.Text=[string]$script:values[$Key];$input.UseSystemPasswordChar=$Secret;$input.Margin=New-Object Windows.Forms.Padding(0,0,0,17);$input.AccessibleName=$Label;$body.Controls.Add($input);$script:fields[$Key]=$input;return $input}
function Save-Fields {foreach($key in $script:fields.Keys){$script:values[$key]=$script:fields[$key].Text}}
function Add-CopyButton($caption,$value){
    $button=New-Object Windows.Forms.Button;$button.Text=$caption;$button.AutoSize=$true;$button.Tag=$value
    $button.Add_Click({try{[Windows.Forms.Clipboard]::SetText($this.Tag)}catch{$errorLabel.Text='Clipboard unavailable. Try again.'}})
    $body.Controls.Add($button)
}
function Restore-Answers {
    if($Preview -or $RenewCertificate){return}
    $folder=$script:fields.Root.Text.TrimEnd('\')
    if($folder -eq $script:lastFolder){$script:restoreNote.Text=$script:lastNote;return}
    $script:lastNote=''
    $script:restoreNote.Text=''
    if($folder -notmatch '^[A-Za-z]:\\'){return}
    $saved=Read-FlytimpInstallState $folder
    $script:lastFolder=$folder
    if($saved.status -notin @('failed','installing')){return}
    $script:restoreNote.Text="Interrupted release $($saved.version), $($saved.dnsName):$($saved.port), $($saved.certificateMode)."
    $configured=Test-FlytimpConfigured $folder
    if($configured -and $saved.version -ne $version){$script:restoreNote.Text+=' Use that release to resume.';$script:lastNote=$script:restoreNote.Text;return}
    $script:restoreNote.Text+=' Restored settings. Review management access before continuing.'
    $script:lastNote=$script:restoreNote.Text
    # Answers that are already in use come back. Before that, only untouched fields are filled.
    if($configured -or $script:fields.DnsName.Text -eq $env:COMPUTERNAME){$script:fields.DnsName.Text=$saved.dnsName}
    if($configured -or $script:fields.Port.Text -eq '8443'){$script:fields.Port.Text=[string]$saved.port}
    $script:values.CertificateMode=$saved.certificateMode
    if(-not $script:fields.AllowedNetworks.Text.Trim() -and $saved.PSObject.Properties['allowedNetworks']){$script:fields.AllowedNetworks.Text=$saved.allowedNetworks -join ', '}
    if(-not $script:fields.IpAddress.Text.Trim() -and $saved.PSObject.Properties['ipAddress']){$script:fields.IpAddress.Text=[string]$saved.ipAddress}
}
function Show-Checks($rows){
    $body.Controls.Clear()
    $null=Add-Text 'Check this server' 25
    foreach($row in $rows){$null=Add-Text "[$($row.state)] $($row.label): $($row.observed) $($row.nextStep)" 10}
    $next.Enabled=$rows.Count -gt 0 -and -not ($rows | Where-Object state -eq blocked)
    $again.Enabled=$back.Enabled=$true
}
function Start-Checks {
    $next.Enabled=$back.Enabled=$again.Enabled=$false
    $body.Controls.Clear();$null=Add-Text 'Check this server' 25
    $errorLabel.Text=''
    $null=Add-Text 'Checking Windows, installation files, network access and downloads...'
    if($Preview){
        $sample=@{Admin=$true;Desktop64=$true;Server=$true;Build=26100;Free=42GB;Task='none';Folder='new';Resolved=$false;Downloads=@(@{Host='nodejs.org';Reachable=$true})}
        Show-Checks @(Get-FlytimpInstallChecks $script:values.Root 'packages.example.com' 8443 Lab $version $sample)
        return
    }
    $script:worker=[PowerShell]::Create()
    $null=$script:worker.AddScript({
        param($scripts,$source,$root,$name,$port,$version)
        $ErrorActionPreference='Stop'
        . (Join-Path $scripts 'Platform-InstallSupport.ps1')
        . (Join-Path $scripts 'Platform-Identity.ps1')
        $facts=Get-FlytimpServerFacts $root $source $port $name $false
        Get-FlytimpInstallChecks $root $name $port $null $version $facts
    }).AddArgument($PSScriptRoot).AddArgument($source).AddArgument($script:values.Root).AddArgument($script:values.DnsName).AddArgument([int]$script:values.Port).AddArgument($version)
    $script:pending=$script:worker.BeginInvoke();$script:busy=$true;$timer.Start()
}
function Show-Step {
    $again.Visible=$script:step -eq 2
    $cancel.Enabled=$true
    $body.Controls.Clear();$script:fields=@{};$errorLabel.Text='';$back.Enabled=$script:step -gt 0 -and $script:step -lt 5;$next.Enabled=-not $script:busy;$next.Text=if($script:step -eq 4){$(if($RenewCertificate){'Replace certificate'}else{'Install FLYTIMP'})}elseif($script:step -eq 6){'Open console'}else{'Continue'}
    if($RenewCertificate -and $script:step -eq 3){$back.Enabled=$false}
    for($i=0;$i -lt $script:stepLabels.Count;$i++){$script:stepLabels[$i].ForeColor=if($i -eq $script:step){[Drawing.Color]::FromArgb(190,230,0)}elseif($i -lt $script:step){[Drawing.Color]::White}else{[Drawing.Color]::FromArgb(145,160,170)}}
    switch($script:step){
        0 {
            $null=Add-Text 'Your delivery platform starts here.' 25
            $null=Add-Text 'A guided setup for the Windows host. We will verify the release, prepare dependencies and HTTPS, then open the first-run guide in your browser.'
            $null=Add-Text 'Before you begin' 16
            $null=Add-Text "Have your console DNS name, management subnet and a CA-issued PFX certificate ready. For a lab, you can explicitly choose a self-signed certificate."
            $null=Add-Text "Included: application dependencies.`nDownloaded: isolated Node.js, Evergreen, PSADT and Intune packaging tools.`nNo external database or IIS is needed."
            $null=Add-Text 'Use x64 Windows Server 2022/2025 or Windows 11, a local administrator, outbound HTTPS and at least 10 GiB free.'
            if($Preview){$null=Add-Text 'PREVIEW - installation is disabled.'}
        }
        1 {
            $null=Add-Text 'Server & access' 25
            $null=Add-Text 'Use the DNS name staff will open. Limit inbound access to your management networks. Existing installations are updated from the console.'
            $folderField=Add-Field 'Root' 'Installation folder'
            $script:restoreNote=Add-Text '' 10
            $folderField.Add_Leave({try{Restore-Answers}catch{$errorLabel.Text=$_.Exception.Message}})
            $null=Add-Field 'DnsName' 'Console DNS name, for example packages.example.com'
            $null=Add-Field 'Port' 'HTTPS port'
            $null=Add-Field 'AllowedNetworks' 'Management IPs or CIDR networks, comma separated'
            $null=Add-Field 'IpAddress' 'Optional IP address to include in certificate validation'
            try{Restore-Answers}catch{$errorLabel.Text=$_.Exception.Message}
        }
        2 {Start-Checks}
        3 {
            $null=Add-Text 'Make HTTPS part of setup.' 25
            $null=Add-Text 'Choose how to secure the console. Passwords stay out of command arguments and logs.'
            $choice=New-Object Windows.Forms.ComboBox;$choice.DropDownStyle='DropDownList';$choice.Width=610;$choice.Items.AddRange(@('CA-issued PFX (recommended)','Certificate already installed on Windows','Self-signed certificate for a lab'));$choice.SelectedIndex=@('Pfx','Store','Lab').IndexOf($script:values.CertificateMode);$body.Controls.Add($choice)
            $path=Add-Field 'PfxPath' 'PFX certificate file'
            $script:browse=New-Object Windows.Forms.Button;$script:browse.Text='Browse...';$script:browse.Width=110;$script:browse.Height=34;$body.Controls.Add($script:browse)
            $script:browse.Add_Click({$dialog=New-Object Windows.Forms.OpenFileDialog;$dialog.Filter='PFX certificate (*.pfx;*.p12)|*.pfx;*.p12';if($dialog.ShowDialog() -eq 'OK'){$script:fields.PfxPath.Text=$dialog.FileName};$dialog.Dispose()})
            $null=Add-Field 'PfxPassword' 'PFX password' $true
            $null=Add-Text 'Ask your certificate administrator for a PFX with the private key and issuing chain. Its names must include the console DNS name.' 10
            $null=Add-Text 'Installed certificate (LocalMachine\My; exportable private key required)' 10 25
            $script:certificates=New-Object Windows.Forms.ComboBox;$script:certificates.Width=610;$script:certificates.DropDownStyle='DropDownList';$script:certificates.DisplayMember='Label';$script:certificates.ValueMember='Thumbprint'
            foreach($item in @(Get-ChildItem Cert:\LocalMachine\My -ErrorAction SilentlyContinue | Where-Object {$_.HasPrivateKey -and $_.NotAfter -gt (Get-Date).AddDays(1)})){$null=$script:certificates.Items.Add([pscustomobject]@{Label=($item.Subject+' | '+$item.NotAfter.ToShortDateString());Thumbprint=$item.Thumbprint})}
            $body.Controls.Add($script:certificates)
            $script:certificates.Add_SelectedIndexChanged({$script:values.CertificateThumbprint=$this.SelectedItem.Thumbprint})
            if($script:certificates.Items.Count){$selected=0;for($i=0;$i -lt $script:certificates.Items.Count;$i++){if($script:certificates.Items[$i].Thumbprint -eq $script:values.CertificateThumbprint){$selected=$i;break}};$script:certificates.SelectedIndex=$selected}
            $null=Add-Text 'The listener needs an exportable key from the Windows certificate store.' 10
            $null=Add-Text 'A lab certificate is not automatically trusted by staff devices. Distribute its public certificate using your approved trust process, or replace it with a CA-issued certificate.'
            $choice.Add_SelectedIndexChanged({$script:values.CertificateMode=@('Pfx','Store','Lab')[$this.SelectedIndex];$script:browse.Enabled=$script:fields.PfxPath.Enabled=$this.SelectedIndex -eq 0;$script:fields.PfxPassword.Enabled=$this.SelectedIndex -eq 0;$script:certificates.Enabled=$this.SelectedIndex -eq 1})
            $script:browse.Enabled=$script:fields.PfxPath.Enabled=$choice.SelectedIndex -eq 0;$script:fields.PfxPassword.Enabled=$choice.SelectedIndex -eq 0
            $script:certificates.Enabled=$choice.SelectedIndex -eq 1
        }
        4 {
            $null=Add-Text $(if($RenewCertificate){'Review certificate renewal'}else{'Review your installation'}) 25
            $null=Add-Text ('Console: https://'+$script:values.DnsName+':'+$script:values.Port+"`nFolder: "+$script:values.Root+"`nAllowed networks: "+$script:values.AllowedNetworks+"`nCertificate: "+$script:values.CertificateMode)
            $null=Add-Text $(if($RenewCertificate){'Renewal validates the replacement, checks that platform work is idle, then briefly restarts HTTPS. If health verification fails, it restores the previous certificate configuration. Customer data, sign-in policy, port and firewall scope stay as configured.'}else{'Setup will verify and copy release '+$version+', store data under '+(Join-Path $script:values.Root 'data')+', download Node.js and packaging tools, restrict the installation folder to SYSTEM and administrators, install isolated dependencies, configure HTTPS, and register the FLYTIMP startup task and scoped firewall rule.'})
            $null=Add-Text 'Your customer credentials, branding, optional SSO and login policy are configured in the browser afterwards. This step does not publish applications or assign devices.'
            $null=Add-Text 'Keep this window open during installation. If a step fails, the completed downloads and a protected installation log are retained for diagnosis and retry.'
            if($Preview){$next.Enabled=$false}
        }
        5 {
            $null=Add-Text 'Preparing your platform' 25
            $null=Add-Text 'Downloads and verification can take several minutes. This window shows completed stages; setup finishes only after HTTPS health checks pass.'
            $script:progress=New-Object Windows.Forms.ProgressBar;$script:progress.Width=620;$script:progress.Height=18;$script:progress.Style='Marquee';$body.Controls.Add($script:progress)
            $script:log=New-Object Windows.Forms.TextBox;$script:log.Multiline=$true;$script:log.ReadOnly=$true;$script:log.ScrollBars='Vertical';$script:log.Width=620;$script:log.Height=290;$script:log.BackColor=[Drawing.Color]::White;$body.Controls.Add($script:log)
            $next.Enabled=$false;$cancel.Enabled=$false
        }
        6 {
            $null=Add-Text $(if($RenewCertificate){'HTTPS certificate updated.'}else{'FLYTIMP is ready.'}) 25
            $url='https://'+$script:values.DnsName+':'+$script:values.Port
            $null=Add-Text "HTTPS health and the installed version have been verified.`n$url"
            Add-CopyButton 'Copy console address' $url
            if(-not $RenewCertificate){
                $login=Join-Path $script:values.Root 'data\private\first-login.txt'
                $null=Add-Text "Sign in as admin. Read the temporary password locally from`n$login"
                Add-CopyButton 'Copy first-login path' $login
                if($script:values.CertificateMode -eq 'Lab'){
                    $fingerprint=if($Preview){'Example fingerprint'}else{(Get-FileHash -LiteralPath (Join-Path $script:values.Root 'data\private\https-public.cer') -Algorithm SHA256).Hash}
                    $null=Add-Text "Lab certificate SHA-256: $fingerprint`nOpen the browser certificate details and compare every SHA-256 digit before signing in. Stop if they differ."
                }
                $null=Add-Text 'Start with Local packaging. Build a test package without Intune. Publishing waits for a verified Intune connection.'
                $guide=New-Object Windows.Forms.LinkLabel;$guide.AutoSize=$true;$guide.Text='Open the quickstart guide'
                $guide.Add_LinkClicked({
                    $path=Join-Path $script:values.Root 'docs\QUICKSTART.md'
                    try{Start-Process -FilePath "$env:WINDIR\System32\notepad.exe" -ArgumentList ('"'+$path+'"')}
                    catch{$errorLabel.Text="Open the guide in a text editor: $path"}
                })
                $body.Controls.Add($guide)
            }
            $null=Add-Text $(if($RenewCertificate){'Reopen the console and confirm that staff browsers trust the new certificate. Your existing customer and sign-in settings are retained.'}else{'Continue in your browser to replace the temporary password, choose a workspace, set branding, and configure optional SSO and login policy.'})
            $null=Add-Text 'Certificate trust: staff devices must trust the issuing CA. If you chose a lab certificate, distribute data\private\https-public.cer through your normal trust process.'
            $null=Add-Text ('Setup log: '+(Join-Path $script:values.Root 'data\private\installation.log'))
            $cancel.Enabled=$true;$back.Enabled=$false
        }
    }
}
$timer=New-Object Windows.Forms.Timer;$timer.Interval=500
$again.Add_Click({Start-Checks})
$timer.Add_Tick({
    $logPath=Join-Path $script:values.Root 'data\private\installation.log'
    if($script:step -eq 5 -and -not $RenewCertificate -and (Test-Path -LiteralPath $logPath)){
        try{
            $lines=Get-Content -LiteralPath $logPath -Tail 14 | ForEach-Object {
                $entry=$_ | ConvertFrom-Json
                if($entry.stage -ne 'Failed' -and ([DateTime]$entry.at).ToUniversalTime() -ge $script:started){$script:stage=$entry.stage}
                $entry.stage+': '+$entry.message
            }
            $script:log.Text=$lines -join "`r`n"
        }catch{}
    }
    if($script:pending -and $script:pending.IsCompleted){
        $timer.Stop();$script:busy=$false
        try{
            $rows=$script:worker.EndInvoke($script:pending)
            if($script:worker.Streams.Error.Count){throw $script:worker.Streams.Error[-1]}
            if($script:step -eq 2){Show-Checks $rows;return}
            $script:finished=$true;$script:values.PfxPassword='';$script:step=6;Show-Step
        }catch{
            if($script:step -eq 2){
                Show-Checks @([pscustomobject]@{state='blocked';label='Server checks';observed=$_.Exception.GetBaseException().Message;nextStep='Correct the problem and select Check again.'})
                return
            }
            $body.Controls.Clear()
            $script:installFailed=$true
            $null=Add-Text "Stopped at $script:stage" 22
            $null=Add-Text $_.Exception.GetBaseException().Message
            $null=Add-Text 'Nothing continues automatically. Correct the issue and select Try again, or go Back to review your settings.'
            $null=Add-Text "Installation log (once setup starts): $logPath"
            $cancel.Enabled=$back.Enabled=$next.Enabled=$true;$next.Text='Try again'
        }finally{
            $script:worker.Dispose();$script:worker=$null;$script:pending=$null
            if($script:workerPassword){$script:workerPassword.Dispose();$script:workerPassword=$null}
        }
    }
})
$next.Add_Click({
    try{
        Save-Fields
        if($script:step -eq 1){$script:values.Root=Test-FlytimpInstallInput -Root $script:values.Root -DnsName $script:values.DnsName -Port ([int]$script:values.Port) -AllowedNetworks @($script:values.AllowedNetworks.Split(',') | ForEach-Object {$_.Trim()}) -IpAddress $script:values.IpAddress}
        if($script:step -eq 3 -and -not $RenewCertificate -and -not $Preview){
            $saved=Read-FlytimpInstallState $script:values.Root
            if($saved -and (Test-FlytimpConfigured $script:values.Root) -and $saved.certificateMode -ne $script:values.CertificateMode){
                throw "Release $($saved.version) recorded $($saved.dnsName):$($saved.port). Choose $($saved.certificateMode) to resume."
            }
        }
        if($RenewCertificate -and $script:step -eq 3 -and $script:values.CertificateMode -eq 'Lab'){throw 'For renewal, choose a PFX or an installed Windows certificate.'}
        if($script:step -eq 3 -and $script:values.CertificateMode -eq 'Pfx'){$secure=$(if($script:values.PfxPassword){ConvertTo-SecureString $script:values.PfxPassword -AsPlainText -Force}else{New-Object Security.SecureString});try{$cert=Read-FlytimpPfx -Path $script:values.PfxPath -Password $secure -DnsName $script:values.DnsName;$cert.Dispose()}finally{$secure.Dispose()}}
        if($script:step -eq 3 -and $script:values.CertificateMode -eq 'Store'){$cert=Read-FlytimpStoreCertificate -Thumbprint $script:values.CertificateThumbprint -DnsName $script:values.DnsName;$cert.Dispose()}
        if($script:step -eq 6){Start-Process ('https://'+$script:values.DnsName+':'+$script:values.Port);return}
        if($script:step -in @(4,5)){
            $script:started=[DateTime]::UtcNow
            $script:stage=if($RenewCertificate){'HTTPS renewal'}else{'Server checks and certificate validation'}
            if($Preview){return};$parameters=@{Root=$script:values.Root;Source=$source;DnsName=$script:values.DnsName;Port=[int]$script:values.Port;AllowedNetworks=@($script:values.AllowedNetworks.Split(',') | ForEach-Object {$_.Trim()});CertificateMode=$script:values.CertificateMode;PfxPath=$script:values.PfxPath;IpAddress=$script:values.IpAddress}
            $parameters.CertificateThumbprint=$script:values.CertificateThumbprint
            if($script:values.CertificateMode -eq 'Pfx'){$script:workerPassword=$(if($script:values.PfxPassword){ConvertTo-SecureString $script:values.PfxPassword -AsPlainText -Force}else{New-Object Security.SecureString});$parameters.PfxPassword=$script:workerPassword}
            $engine='Install-Platform.ps1';if($RenewCertificate){$engine='Update-HttpsCertificate.ps1';foreach($key in @('Source','Port','AllowedNetworks','IpAddress')){$parameters.Remove($key)}}
            $script:worker=[PowerShell]::Create();$null=$script:worker.AddCommand((Join-Path $PSScriptRoot $engine)).AddParameters($parameters);$script:pending=$script:worker.BeginInvoke();$script:busy=$true;$script:step=5;Show-Step;$timer.Start();return
        }
        $script:step++;Show-Step
    }catch{$errorLabel.Text=$_.Exception.Message}
})
$back.Add_Click({Save-Fields;$script:step=[Math]::Max(0,$script:step-1);Show-Step})
$cancel.Add_Click({$form.Close()})
# The checks change nothing, so the window may close while one of them hangs.
$form.Add_FormClosing({if($script:busy -and $script:step -ne 2){$_.Cancel=$true;$errorLabel.Text='Setup is running. Wait for completion or a reported failure before closing.'}})
if($Preview){$script:step=$PreviewStep};Show-Step
if($Preview -and $PreviewScreenshot){$form.Opacity=0;$form.ShowInTaskbar=$false;$form.Show();[Windows.Forms.Application]::DoEvents();$bitmap=New-Object Drawing.Bitmap($form.Width,$form.Height);$form.DrawToBitmap($bitmap,(New-Object Drawing.Rectangle(0,0,$form.Width,$form.Height)));$bitmap.Save($PreviewScreenshot,[Drawing.Imaging.ImageFormat]::Png);$bitmap.Dispose();$form.Close();$form.Dispose();return}
try{$null=$form.ShowDialog()}finally{$timer.Dispose();$form.Dispose()}
if($script:installFailed -and -not $script:finished){exit 3}
}catch{
    $cause=$_.Exception
    while($cause){
        if($cause.NativeErrorCode -eq 1223){Write-Host 'Elevation cancelled. Setup did not start.';exit 1223}
        $cause=$cause.InnerException
    }
    $message="Setup could not start. $($_.Exception.Message)`nCheck the extracted release and Windows PowerShell policy."
    if(-not $RenewCertificate){
        $message+="`nIn elevated Windows PowerShell, replace the example values and run:`n& `"$PSScriptRoot\Install-Platform.ps1`" -Root C:\FLYTIMP -DnsName packages.example.com -AllowedNetworks 192.0.2.0/24 -CertificateMode Store -CertificateThumbprint YOUR_THUMBPRINT"
    }
    Write-Host $message
    if($formsAvailable -and [Environment]::UserInteractive){$null=[Windows.Forms.MessageBox]::Show($message,'FLYTIMP Setup')}
    exit 2
}
