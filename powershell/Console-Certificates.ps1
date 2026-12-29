#requires -Version 5.1
function Import-ConsoleCustomerCertificate($Request){
    $bytes=[Convert]::FromBase64String($Request.pfx)
    if($bytes.Length -lt 1 -or $bytes.Length -gt 1MB){throw 'Invalid PFX size.'}
    $check=New-Object Security.Cryptography.X509Certificates.X509Certificate2
    $certificate=New-Object Security.Cryptography.X509Certificates.X509Certificate2
    $store=New-Object Security.Cryptography.X509Certificates.X509Store('My','LocalMachine')
    try{
        $check.Import($bytes,[string]$Request.password,[Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet)
        if(-not $check.HasPrivateKey -or $check.NotBefore -gt (Get-Date) -or $check.NotAfter -le (Get-Date)){throw 'PFX must contain a valid certificate and its private key.'}
        # Deliberately omit Exportable: Graph authentication only needs to sign with this key.
        $flags=[Security.Cryptography.X509Certificates.X509KeyStorageFlags]::MachineKeySet -bor [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::PersistKeySet
        $certificate.Import($bytes,[string]$Request.password,$flags)
        $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite);$store.Add($certificate)
        return @{thumbprint=$certificate.Thumbprint}
    }finally{$store.Close();$check.Dispose();$certificate.Dispose();[Array]::Clear($bytes,0,$bytes.Length);$Request.password=$null;$Request.pfx=$null}
}
