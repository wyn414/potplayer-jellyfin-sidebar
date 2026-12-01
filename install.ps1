[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$PotPlayerPath = 'C:\Program Files\DAUM\PotPlayer',
    [string]$RegistryRootPath = 'Software\DAUM\PotPlayerMini64'
)

$ErrorActionPreference = 'Stop'
$sourceDir = Join-Path $PSScriptRoot 'src'
$playParseDir = Join-Path $PotPlayerPath 'Extension\Media\PlayParse'
$statisticsDir = Join-Path $PotPlayerPath 'Extension\Playback\Statistics'

$playParseFiles = @(
    'MediaPlayParse - Jellyfin.as',
    'Jellyfin_BroadcastListScript.js',
    'Jellyfin.ini'
)
$statisticsFiles = @(
    'PlaybackStatistics - Jellyfin.as'
)

foreach ($file in ($playParseFiles + $statisticsFiles)) {
    $source = Join-Path $sourceDir $file
    if (-not (Test-Path -LiteralPath $source)) {
        throw "Missing plugin source: $source"
    }
}

foreach ($destinationDir in @($playParseDir, $statisticsDir)) {
    if ($PSCmdlet.ShouldProcess($destinationDir, 'Create PotPlayer extension directory')) {
        New-Item -ItemType Directory -Path $destinationDir -Force | Out-Null
    }
}

foreach ($file in $playParseFiles) {
    $source = Join-Path $sourceDir $file
    $destination = Join-Path $playParseDir $file

    if ($file -eq 'Jellyfin.ini' -and (Test-Path -LiteralPath $destination)) {
        Write-Host "Preserving existing configuration: $destination"
        continue
    }

    if ($PSCmdlet.ShouldProcess($destination, 'Copy Jellyfin sidebar plugin file')) {
        try {
            Copy-Item -LiteralPath $source -Destination $destination -Force
        } catch {
            throw "Could not install '$destination'. Run PowerShell as Administrator or use a portable PotPlayer path. $($_.Exception.Message)"
        }
    }
}

foreach ($file in $statisticsFiles) {
    $source = Join-Path $sourceDir $file
    $destination = Join-Path $statisticsDir $file

    if ($PSCmdlet.ShouldProcess($destination, 'Copy Jellyfin playback statistics extension')) {
        try {
            Copy-Item -LiteralPath $source -Destination $destination -Force
        } catch {
            throw "Could not install '$destination'. Run PowerShell as Administrator or use a portable PotPlayer path. $($_.Exception.Message)"
        }
    }
}

# The helper stays in the plugin repository and is dot-sourced, never copied
# into PotPlayer. Enable only after the file copy has succeeded.
. (Join-Path $sourceDir 'PlaybackStatisticsRegistry.ps1')
Enable-JellyfinPlaybackStatistics -RegistryRootPath $RegistryRootPath -WhatIf:$WhatIfPreference

Write-Host "Jellyfin sidebar host installed. Edit '$playParseDir\Jellyfin.ini', set the same /web/ URL in PotPlayer F5 > Extensions > Toolbar > Live List, and replace the Jellyfin JavaScript Injector script with the 0.2.0 version of '$sourceDir\Jellyfin_BroadcastListScript.js' (verify JellyfinPotPlayerBridge.version is 0.2.0, then force-refresh). Verify '$statisticsDir' is checked in F5 > Extensions > Playback Statistics. Restart PotPlayer to load the extensions."
