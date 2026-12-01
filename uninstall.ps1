[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$PotPlayerPath = 'C:\Program Files\DAUM\PotPlayer',
    [string]$RegistryRootPath = 'Software\DAUM\PotPlayerMini64'
)

$ErrorActionPreference = 'Stop'
$playParseDir = Join-Path $PotPlayerPath 'Extension\Media\PlayParse'
$statisticsDir = Join-Path $PotPlayerPath 'Extension\Playback\Statistics'

$targets = @(
    @{
        Directory = $playParseDir
        Files     = @(
            'MediaPlayParse - Jellyfin.as',
            'Jellyfin_BroadcastListScript.js',
            'Jellyfin.ini'
        )
    },
    @{
        Directory = $statisticsDir
        Files     = @(
            'PlaybackStatistics - Jellyfin.as'
        )
    }
)

foreach ($target in $targets) {
    foreach ($file in $target.Files) {
        $destination = Join-Path $target.Directory $file
        if ($PSCmdlet.ShouldProcess($destination, 'Remove Jellyfin sidebar plugin file')) {
            if (Test-Path -LiteralPath $destination) {
                Remove-Item -LiteralPath $destination -Force
            }
        }
    }
}

# Disable the registry entry even when the plugin files are already absent.
. (Join-Path $PSScriptRoot 'src\PlaybackStatisticsRegistry.ps1')
Disable-JellyfinPlaybackStatistics -RegistryRootPath $RegistryRootPath -WhatIf:$WhatIfPreference

Write-Host 'Jellyfin sidebar plugin uninstalled. Restart PotPlayer to unload the extensions.'
