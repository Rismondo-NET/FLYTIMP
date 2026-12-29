@{
  Assets = @{ Logo = '..\Assets\AppIcon.png'; LogoDark = '..\Assets\AppIcon.png' }
  Toolkit = @{
    CompanyName = 'FLYTIMP'
    LogPath = 'C:\ProgramData\FLYTIMP\Logs'
    CachePath = 'C:\ProgramData\FLYTIMP\Cache'
    LogMaxHistory = 10
    LogMaxSize = 10
    CompressLogs = $false
  }
  MSI = @{ LogPath = 'C:\ProgramData\FLYTIMP\Logs\MSI'; LoggingOptions = '/L*V' }
  
}
