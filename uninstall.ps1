[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$PotPlayerPath = 'C:\Program Files\DAUM\PotPlayer'
)

$ErrorActionPreference = 'Stop'
$destinationDir = Join-Path $PotPlayerPath 'Extension\Media\PlayParse'
$files = @(
    'MediaPlayParse - Jellyfin.as',
    'Jellyfin_BroadcastListScript.js',
    'Jellyfin.ini'
)

foreach ($file in $files) {
    $destination = Join-Path $destinationDir $file
    if ($WhatIfPreference) {
        Write-Host "What if: Remove-Item -LiteralPath '$destination'"
        continue
    }

    if (Test-Path -LiteralPath $destination) {
        if ($PSCmdlet.ShouldProcess($destination, 'Remove Jellyfin sidebar plugin file')) {
            Remove-Item -LiteralPath $destination -Force
        }
    }
}

Write-Host 'Jellyfin sidebar plugin uninstalled. Restart PotPlayer to unload the extension.'
