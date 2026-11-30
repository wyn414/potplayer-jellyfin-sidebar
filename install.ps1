[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$PotPlayerPath = 'C:\Program Files\DAUM\PotPlayer'
)

$ErrorActionPreference = 'Stop'
$sourceDir = Join-Path $PSScriptRoot 'src'
$destinationDir = Join-Path $PotPlayerPath 'Extension\Media\PlayParse'
$files = @(
    'MediaPlayParse - Jellyfin.as',
    'Jellyfin_BroadcastListScript.js',
    'Jellyfin.ini'
)

foreach ($file in $files) {
    $source = Join-Path $sourceDir $file
    if (-not (Test-Path -LiteralPath $source)) {
        throw "Missing plugin source: $source"
    }
}

if ($PSCmdlet.ShouldProcess($destinationDir, 'Create PotPlayer extension directory')) {
    New-Item -ItemType Directory -Path $destinationDir -Force | Out-Null
}

foreach ($file in $files) {
    $source = Join-Path $sourceDir $file
    $destination = Join-Path $destinationDir $file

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

Write-Host "Jellyfin sidebar host installed. Edit '$destinationDir\Jellyfin.ini', set the same /web/ URL in PotPlayer F5 > Extensions > Toolbar > Live List, and configure the Jellyfin JavaScript Injector script."
