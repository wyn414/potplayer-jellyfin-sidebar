# Registry helper for the Jellyfin PlaybackStatistics extension.
# This file stays in the plugin repository: install.ps1 / uninstall.ps1 dot-source it.
# It is never copied into PotPlayer.

function Get-JellyfinRegistryState {
    param(
        [Parameter(Mandatory = $true)][Microsoft.Win32.RegistryKey]$BaseKey,
        [Parameter(Mandatory = $true)][string]$RegistryRootPath,
        [Parameter(Mandatory = $true)][string]$FileName
    )

    $state = @{
        RootExists      = $false
        Indices         = @()
        JellyfinIndices = @()
        PlaybackEntries = @()
    }

    $root = $BaseKey.OpenSubKey($RegistryRootPath, $false)
    if ($null -eq $root) { return $state }
    try {
        $state.RootExists = $true

        $info = $root.OpenSubKey('ExtensionInfoList', $false)
        if ($null -ne $info) {
            try {
                foreach ($name in $info.GetValueNames()) {
                    if ($name -cmatch '^\d+$') {
                        $index = [int]$name
                        $state.Indices += $index
                        if ([string]$info.GetValue($name, '') -eq $FileName) {
                            $state.JellyfinIndices += $index
                        }
                    }
                }
            } finally { $info.Dispose() }
        }

        $section = $root.OpenSubKey('ExtensionSection', $false)
        if ($null -ne $section) {
            try {
                $current = [string]$section.GetValue('PlaybackStatistics', '')
                foreach ($entry in ($current -split '/')) {
                    $trimmed = $entry.Trim()
                    if ($trimmed.Length -gt 0) { $state.PlaybackEntries += $trimmed }
                }
            } finally { $section.Dispose() }
        }
    } finally { $root.Dispose() }

    return $state
}

function Open-JellyfinWritableRoot {
    param(
        [Parameter(Mandatory = $true)][Microsoft.Win32.RegistryKey]$BaseKey,
        [Parameter(Mandatory = $true)][string]$RegistryRootPath
    )

    $root = $BaseKey.OpenSubKey($RegistryRootPath, $true)
    if ($null -eq $root) { $root = $BaseKey.CreateSubKey($RegistryRootPath) }
    return $root
}

function Enable-JellyfinPlaybackStatistics {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param(
        [string]$RegistryRootPath = 'Software\DAUM\PotPlayerMini64',
        [string]$FileName = 'PlaybackStatistics - Jellyfin.as'
    )

    $ErrorActionPreference = 'Stop'
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        [Microsoft.Win32.RegistryHive]::CurrentUser,
        [Microsoft.Win32.RegistryView]::Registry64)
    try {
        $state = Get-JellyfinRegistryState -BaseKey $base -RegistryRootPath $RegistryRootPath -FileName $FileName

        $nextIndex = 0
        if ($state.Indices.Count -gt 0) {
            $nextIndex = [int](($state.Indices | Measure-Object -Maximum).Maximum) + 1
        }

        # ExtensionInfoList: append one numeric index with PotPlayer's metadata
        # shape. An existing Jellyfin entry is left untouched (idempotent).
        if ($state.JellyfinIndices.Count -eq 0) {
            $indexText = [string]$nextIndex
            $target = "HKCU\$RegistryRootPath\ExtensionInfoList\$indexText ($FileName)"
            if ($PSCmdlet.ShouldProcess($target, 'Register Jellyfin playback statistics extension')) {
                $root = Open-JellyfinWritableRoot -BaseKey $base -RegistryRootPath $RegistryRootPath
                try {
                    $info = $root.OpenSubKey('ExtensionInfoList', $true)
                    if ($null -eq $info) { $info = $root.CreateSubKey('ExtensionInfoList') }
                    try {
                        $info.SetValue($indexText, $FileName, [Microsoft.Win32.RegistryValueKind]::String)
                        $info.SetValue(($indexText + 'DN'), 1, [Microsoft.Win32.RegistryValueKind]::DWord)
                        $info.SetValue(($indexText + 'UP'), 0, [Microsoft.Win32.RegistryValueKind]::DWord)
                        $info.SetValue(($indexText + 'U'), '', [Microsoft.Win32.RegistryValueKind]::String)
                        $info.SetValue(($indexText + 'P'), '', [Microsoft.Win32.RegistryValueKind]::String)
                        $info.SetValue(($indexText + 'S'), '', [Microsoft.Win32.RegistryValueKind]::String)
                        $info.SetValue(($indexText + 'D'), '', [Microsoft.Win32.RegistryValueKind]::String)
                    } finally { $info.Dispose() }
                } finally { $root.Dispose() }
            }
        }

        # ExtensionSection\PlaybackStatistics: slash-separated enabled-file list.
        if ($state.PlaybackEntries -notcontains $FileName) {
            $newList = (@($state.PlaybackEntries) + $FileName) -join '/'
            $target = "HKCU\$RegistryRootPath\ExtensionSection\PlaybackStatistics ($FileName)"
            if ($PSCmdlet.ShouldProcess($target, 'Enable Jellyfin playback statistics extension')) {
                $root = Open-JellyfinWritableRoot -BaseKey $base -RegistryRootPath $RegistryRootPath
                try {
                    $section = $root.OpenSubKey('ExtensionSection', $true)
                    if ($null -eq $section) { $section = $root.CreateSubKey('ExtensionSection') }
                    try {
                        $section.SetValue('PlaybackStatistics', $newList, [Microsoft.Win32.RegistryValueKind]::String)
                    } finally { $section.Dispose() }
                } finally { $root.Dispose() }
            }
        }
    } finally { $base.Dispose() }
}

function Disable-JellyfinPlaybackStatistics {
    [CmdletBinding(SupportsShouldProcess = $true)]
    param(
        [string]$RegistryRootPath = 'Software\DAUM\PotPlayerMini64',
        [string]$FileName = 'PlaybackStatistics - Jellyfin.as'
    )

    $ErrorActionPreference = 'Stop'
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        [Microsoft.Win32.RegistryHive]::CurrentUser,
        [Microsoft.Win32.RegistryView]::Registry64)
    try {
        $state = Get-JellyfinRegistryState -BaseKey $base -RegistryRootPath $RegistryRootPath -FileName $FileName

        # Remove only the values belonging to a Jellyfin index, never a whole key.
        if ($state.JellyfinIndices.Count -gt 0) {
            $target = "HKCU\$RegistryRootPath\ExtensionInfoList (Jellyfin entries)"
            if ($PSCmdlet.ShouldProcess($target, 'Unregister Jellyfin playback statistics extension')) {
                $root = $base.OpenSubKey($RegistryRootPath, $true)
                if ($null -ne $root) {
                    try {
                        $info = $root.OpenSubKey('ExtensionInfoList', $true)
                        if ($null -ne $info) {
                            try {
                                $names = $info.GetValueNames()
                                foreach ($index in $state.JellyfinIndices) {
                                    $indexText = [string]$index
                                    foreach ($suffix in @('', 'DN', 'UP', 'U', 'P', 'S', 'D')) {
                                        $valueName = $indexText + $suffix
                                        if ($names -contains $valueName) { $info.DeleteValue($valueName) }
                                    }
                                }
                            } finally { $info.Dispose() }
                        }
                    } finally { $root.Dispose() }
                }
            }
        }

        if ($state.PlaybackEntries -contains $FileName) {
            $remaining = @($state.PlaybackEntries | Where-Object { $_ -ne $FileName })
            $target = "HKCU\$RegistryRootPath\ExtensionSection\PlaybackStatistics ($FileName)"
            if ($PSCmdlet.ShouldProcess($target, 'Disable Jellyfin playback statistics extension')) {
                $root = $base.OpenSubKey($RegistryRootPath, $true)
                if ($null -ne $root) {
                    try {
                        $section = $root.OpenSubKey('ExtensionSection', $true)
                        if ($null -ne $section) {
                            try {
                                if ($remaining.Count -eq 0) {
                                    $section.DeleteValue('PlaybackStatistics', $false)
                                } else {
                                    $section.SetValue('PlaybackStatistics', ($remaining -join '/'), [Microsoft.Win32.RegistryValueKind]::String)
                                }
                            } finally { $section.Dispose() }
                        }
                    } finally { $root.Dispose() }
                }
            }
        }
    } finally { $base.Dispose() }
}
