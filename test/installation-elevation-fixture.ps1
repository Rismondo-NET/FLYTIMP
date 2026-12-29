param([string]$Workspace)
$ErrorActionPreference='Stop'
. (Join-Path $Workspace 'powershell/AutomaticUninstall.ps1')
# Read-only native comparison; this never elevates a process or impersonates another token.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class FactoryElevationFixture {
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool GetTokenInformation(IntPtr token, int kind, out int value, int size, out int returned);
    public static bool Elevated(IntPtr token) {
        int value, returned;
        if (!GetTokenInformation(token, 20, out value, 4, out returned)) throw new Win32Exception();
        return value != 0;
    }
}
'@
$identity=[Security.Principal.WindowsIdentity]::GetCurrent()
try{
    $native=[FactoryElevationFixture]::Elevated($identity.Token)
    if((Test-FactoryTokenElevated) -ne $native){throw 'WindowsPrincipal elevation check differs from TokenElevation'}
}finally{$identity.Dispose()}
'TOKEN_ELEVATION_VERIFIED'
