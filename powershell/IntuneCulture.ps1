function Invoke-FactoryIntuneOperation([scriptblock]$Operation){
    $previousCulture=[Threading.Thread]::CurrentThread.CurrentCulture
    try {
        # IntuneWin32App 1.5.0 formats token expiry with CurrentCulture, then
        # parses it with InvariantCulture in token checks and every upload chunk.
        # Keep authentication, upload and token refresh on the same date format.
        [Threading.Thread]::CurrentThread.CurrentCulture=[Globalization.CultureInfo]::InvariantCulture
        & $Operation
    } finally {
        [Threading.Thread]::CurrentThread.CurrentCulture=$previousCulture
    }
}
