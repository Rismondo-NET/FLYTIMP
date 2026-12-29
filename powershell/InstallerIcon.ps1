function Export-FactoryInstallerIcon([string]$Installer,[string]$Type,[string]$Destination){
    Add-Type -AssemblyName System.Drawing
    if($Type -eq 'msi'){
        $engine=New-Object -ComObject WindowsInstaller.Installer;$database=$null;$view=$null;$record=$null
        try{
            $database=$engine.GetType().InvokeMember('OpenDatabase','InvokeMethod',$null,$engine,@($Installer,0))
            try{$view=$database.OpenView('SELECT `Data` FROM `Icon`')}catch{throw 'MSI contains no readable icon table. Configure a PNG URL or upload a PNG in the recipe.'};[void]$view.Execute();$record=$view.Fetch()
            if(-not $record){throw 'MSI contains no embedded icon. Upload a PNG in the recipe.'}
            $stream=New-Object IO.MemoryStream
            try{
                while($true){$data=$record.ReadStream(1,65536,1);if(-not $data){break};$bytes=[byte[]]@($data.ToCharArray() | ForEach-Object {[byte][int]$_});$stream.Write($bytes,0,$bytes.Length);if($stream.Length -gt 1048576){throw 'Embedded icon exceeds 1 MB. Upload a PNG.'}}
                $stream.Position=0;$ico=New-Object Drawing.Icon($stream,256,256)
                try{$bitmap=$ico.ToBitmap();try{$bitmap.Save($Destination,[Drawing.Imaging.ImageFormat]::Png)}finally{$bitmap.Dispose()}}finally{$ico.Dispose()}
            }finally{$stream.Dispose()}
        }finally{if($record){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($record)};if($view){[void]$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)};if($database){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($database)};[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($engine)}
    }else{
        $ico=[Drawing.Icon]::ExtractAssociatedIcon($Installer)
        if(-not $ico){throw 'No installer icon found. Upload a PNG in the recipe.'}
        try{$bitmap=$ico.ToBitmap();try{$bitmap.Save($Destination,[Drawing.Imaging.ImageFormat]::Png)}finally{$bitmap.Dispose()}}finally{$ico.Dispose()}
    }
}
