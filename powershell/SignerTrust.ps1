function Get-FactorySignerAttributes([string]$Subject){
    if(-not $Subject){throw 'Certificate subject is missing'}
    $dn=New-Object Security.Cryptography.X509Certificates.X500DistinguishedName($Subject)
    $decoded=$dn.Decode([Security.Cryptography.X509Certificates.X500DistinguishedNameFlags]::UseNewLines)
    # Decode first through X500DistinguishedName. Split only outside quoted values; a newline or
    # a comma inside a quoted CN must never become another O/CN attribute.
    $lines=@();$start=0;$quoted=$false
    for($i=0;$i -lt $decoded.Length;$i++){
        if($decoded[$i] -eq '"'){if($quoted -and $i+1 -lt $decoded.Length -and $decoded[$i+1] -eq '"'){$i++;continue};$quoted=-not $quoted}
        elseif($decoded[$i] -eq "`n" -and -not $quoted){$lines+=$decoded.Substring($start,$i-$start).Trim();$start=$i+1}
    }
    if($quoted){throw 'Certificate subject quoting is invalid'};$lines+=$decoded.Substring($start).Trim();$attributes=@{}
    foreach($line in $lines){if(-not $line){continue};if($line -notmatch '^([^=]+)=(.*)$'){throw 'Certificate subject attribute is invalid'}
        $name=$Matches[1].Trim().ToUpperInvariant();$value=$line.Substring($line.IndexOf('=')+1).Trim()
        if($value.StartsWith('"') -and $value.EndsWith('"')){$value=$value.Substring(1,$value.Length-2).Replace('""','"')}
        if($name -in @('CN','O') -and $attributes.ContainsKey($name)){
            if(@($attributes[$name]) -inotcontains $value){$attributes[$name]=@($attributes[$name])+@($value)}
        }else{$attributes[$name]=$value}
    }
    $attributes
}
function Convert-FactorySignerPattern([string]$Pattern){
    $pattern=$Pattern.Trim()
    if($pattern -match '[*?\[\]]'){throw 'Signer pattern needs migration to exact CN/O values. Review the certificate identity.'}
    $pattern
}

function Test-FactorySignerIdentity($Certificate,[string]$Pattern,[string]$Issuer=''){
    if(-not $Certificate -or $Pattern -eq '*'){return $false}
    try{
        $expected=Get-FactorySignerAttributes (Convert-FactorySignerPattern $Pattern);$actual=Get-FactorySignerAttributes ([string]$Certificate.Subject)
        if(-not $expected.Count -or @($expected.Keys | Where-Object {$_ -notin @('CN','O')}).Count){return $false}
        foreach($attribute in $expected.Keys){
            $required=@($expected[$attribute]);$present=@($actual[$attribute])
            if($required.Count -ne $present.Count -or @($required | Where-Object {-not $_ -or $present -inotcontains $_}).Count){return $false}
        }
        if($Issuer){$issuerName=New-Object Security.Cryptography.X509Certificates.X500DistinguishedName($Issuer);$actualIssuer=New-Object Security.Cryptography.X509Certificates.X500DistinguishedName([string]$Certificate.Issuer);if([Convert]::ToBase64String($issuerName.RawData) -cne [Convert]::ToBase64String($actualIssuer.RawData)){return $false}}
        return $true
    }catch{return $false}
}
