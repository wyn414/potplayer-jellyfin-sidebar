# Manual PotPlayer integration harness.
#
# SAFETY: nothing runs unless -Confirm is passed. This script is intended to be
# launched by a human after confirming that no PotPlayer instance is in use. It
# plays only a synthetic loopback stream, works only inside a throwaway portable
# copy, snapshots every registry value it may touch and restores them exactly in
# finally, and terminates every process it starts.
#
# It never writes to the source PotPlayer installation and never prints a token,
# a full URL, a real media title, or a machine-local path.

param(
    [string]$PotPlayerPath = 'C:\Program Files\DAUM\PotPlayer',
    [switch]$Confirm
)

$ErrorActionPreference = 'Stop'

if (-not $Confirm) {
    Write-Host 'REFUSED: -Confirm is required. This harness launches PotPlayer and temporarily changes HKCU registry values.'
    Write-Host 'No process, file, or registry value was touched.'
    exit 2
}

# ---------------------------------------------------------------------------
# Safe output: everything reaching the console passes through redaction.
# ---------------------------------------------------------------------------
$script:LogLines = [System.Collections.Generic.List[string]]::new()
$script:Secrets = [System.Collections.Generic.List[string]]::new()
$script:LocalRoots = [System.Collections.Generic.List[string]]::new()
# PID -> { Pid, StartTicks, Path }. A bare PID is never used for signaling.
$script:TrackedProcesses = @{}
$script:MockProcesses = @{}

function Add-LocalRoot {
    param([AllowNull()][string]$Path)
    if (-not [string]::IsNullOrEmpty($Path) -and -not $script:LocalRoots.Contains($Path)) {
        $script:LocalRoots.Add($Path)
    }
}

foreach ($root in @($env:TEMP, $env:USERPROFILE, $PotPlayerPath, $PSScriptRoot)) {
    Add-LocalRoot $root
}

function ConvertTo-SafeText {
    param([AllowNull()][object]$Value)

    $text = [string]$Value
    if ([string]::IsNullOrEmpty($text)) { return '' }

    foreach ($secret in $script:Secrets) {
        if (-not [string]::IsNullOrEmpty($secret)) {
            $text = $text.Replace($secret, '[REDACTED]')
        }
    }

    $text = $text -replace 'https?://[^\s\r\n"<>]+', '[URL]'
    $text = $text -replace 'ApiKey=[^\s&"]+', 'ApiKey=[REDACTED]'
    $text = $text -replace 'Authorization:\s*MediaBrowser[^\r\n]+', 'Authorization: [REDACTED]'
    $text = $text -replace 'X-Emby-Token:\s*[^\r\n]+', 'X-Emby-Token: [REDACTED]'

    # -replace is case-insensitive in PowerShell. Longest roots first so a
    # nested temp directory is replaced whole instead of leaving a suffix.
    foreach ($root in @($script:LocalRoots | Sort-Object -Property Length -Descending)) {
        if (-not [string]::IsNullOrEmpty($root)) {
            $text = $text -replace [regex]::Escape($root), '[LOCALPATH]'
        }
    }
    return $text
}

function Write-IntegrationLog {
    param([string]$Message, [string]$Level = 'INFO')

    $safe = ConvertTo-SafeText $Message
    $line = '[{0}] [{1}] {2}' -f (Get-Date -Format 'o'), $Level, $safe
    $script:LogLines.Add($line)
    Write-Host $line
}

function Assert-Condition {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

# ---------------------------------------------------------------------------
# Process discovery and termination.
# ---------------------------------------------------------------------------
function Get-PotPlayerProcesses {
    param([string]$ExecutablePrefix)

    $found = @(Get-Process -Name 'PotPlayer', 'PotPlayerMini64', 'PotPlayer64', 'PotPlayerMini' -ErrorAction SilentlyContinue)
    if (-not [string]::IsNullOrEmpty($ExecutablePrefix)) {
        try {
            $byPath = @(
                Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
                    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($ExecutablePrefix, [System.StringComparison]::OrdinalIgnoreCase)
                }
            )
            foreach ($entry in $byPath) {
                $found += @(Get-Process -Id $entry.ProcessId -ErrorAction SilentlyContinue)
            }
        } catch {
            # WMI is optional; process-name detection above still applies.
        }
    }
    return @($found | Where-Object { $null -ne $_ } | Sort-Object -Property Id -Unique)
}

# A process is identified by PID + creation ticks + executable path. Creation
# ticks come from WMI and are captured at launch, then re-checked immediately
# before any signal, so a reused PID can never be stopped by mistake.
function Get-ProcessIdentity {
    param([Parameter(Mandatory = $true)][int]$ProcessId)

    $entry = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue
    if ($null -eq $entry) { return $null }
    return @{
        Pid        = $ProcessId
        StartTicks = $entry.CreationDate.ToUniversalTime().Ticks
        Path       = $entry.ExecutablePath
    }
}

function Test-ProcessIdentity {
    param(
        [Parameter(Mandatory = $true)][int]$ProcessId,
        [Parameter(Mandatory = $true)]$Expected
    )

    $current = Get-ProcessIdentity -ProcessId $ProcessId
    if ($null -eq $current -or $null -eq $Expected) { return $false }
    if ($null -eq $current.Path -or $null -eq $Expected.Path) { return $false }
    return ($current.StartTicks -eq $Expected.StartTicks -and
        [string]::Equals($current.Path, $Expected.Path, [System.StringComparison]::OrdinalIgnoreCase))
}

function Get-DescendantIdentities {
    param([int[]]$RootIds)

    $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $found = @{}
    $frontier = [System.Collections.Generic.Queue[int]]::new()
    foreach ($rootId in $RootIds) { [void]$frontier.Enqueue($rootId) }

    while ($frontier.Count -gt 0) {
        $parentId = $frontier.Dequeue()
        foreach ($entry in $all) {
            if ($entry.ParentProcessId -eq $parentId) {
                $childId = [int]$entry.ProcessId
                if (-not $found.ContainsKey($childId)) {
                    $found[$childId] = @{
                        Pid        = $childId
                        StartTicks = $entry.CreationDate.ToUniversalTime().Ticks
                        Path       = $entry.ExecutablePath
                    }
                    [void]$frontier.Enqueue($childId)
                }
            }
        }
    }
    return @($found.Values)
}

function Stop-IdentifiedProcess {
    param(
        [Parameter(Mandatory = $true)][int]$ProcessId,
        [Parameter(Mandatory = $true)]$Expected,
        [string]$Kind = 'tracked'
    )

    if (-not (Test-ProcessIdentity -ProcessId $ProcessId -Expected $Expected)) {
        Write-IntegrationLog "Skipping $Kind process ID with changed identity (PID reuse guard)." 'WARN'
        return $false
    }
    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
    return $true
}

function Remove-ProcessIdentity {
    param([hashtable]$Store, [int]$ProcessId)
    if ($Store.ContainsKey($ProcessId)) { $Store.Remove($ProcessId) | Out-Null }
}

function Stop-MockProcesses {
    foreach ($entry in @($script:MockProcesses.Clone().GetEnumerator())) {
        $processId = [int]$entry.Key
        if ($null -eq (Get-ProcessIdentity -ProcessId $processId)) {
            Remove-ProcessIdentity -Store $script:MockProcesses -ProcessId $processId
            continue
        }
        [void](Stop-IdentifiedProcess -ProcessId $processId -Expected $entry.Value -Kind 'mock')
        if ($null -eq (Get-ProcessIdentity -ProcessId $processId)) {
            Remove-ProcessIdentity -Store $script:MockProcesses -ProcessId $processId
        }
    }
}

function Stop-TrackedProcesses {
    # Prune confirmed exits first; never keep stale IDs around for later cleanup.
    foreach ($entry in @($script:TrackedProcesses.Clone().GetEnumerator())) {
        $processId = [int]$entry.Key
        if ($null -eq (Get-ProcessIdentity -ProcessId $processId)) {
            Remove-ProcessIdentity -Store $script:TrackedProcesses -ProcessId $processId
        }
    }

    $verifiedRoots = @()
    foreach ($entry in @($script:TrackedProcesses.Clone().GetEnumerator())) {
        $processId = [int]$entry.Key
        if (Test-ProcessIdentity -ProcessId $processId -Expected $entry.Value) {
            $verifiedRoots += $processId
        } else {
            Remove-ProcessIdentity -Store $script:TrackedProcesses -ProcessId $processId
        }
    }

    foreach ($identity in @(Get-DescendantIdentities -RootIds $verifiedRoots)) {
        [void](Stop-IdentifiedProcess -ProcessId $identity.Pid -Expected $identity -Kind 'descendant')
    }
    foreach ($processId in $verifiedRoots) {
        [void](Stop-IdentifiedProcess -ProcessId $processId -Expected $script:TrackedProcesses[$processId] -Kind 'PotPlayer')
        Start-Sleep -Milliseconds 300
        if ($null -eq (Get-ProcessIdentity -ProcessId $processId)) {
            Remove-ProcessIdentity -Store $script:TrackedProcesses -ProcessId $processId
        }
    }
}

# ---------------------------------------------------------------------------
# Exact registry backup / restore. Only the two subkeys the plugin helper can
# touch are snapshotted; every value name, datum and kind is preserved.
# ---------------------------------------------------------------------------
function Get-RegistryValueMap {
    param([Parameter(Mandatory = $true)][Microsoft.Win32.RegistryKey]$Key)

    $map = @{}
    foreach ($name in $Key.GetValueNames()) {
        $map[$name] = @{
            Value = $Key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            Kind  = $Key.GetValueKind($name)
        }
    }
    return $map
}

function Backup-JellyfinRegistryState {
    param([Parameter(Mandatory = $true)][string]$RegistryRootPath)

    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        [Microsoft.Win32.RegistryHive]::CurrentUser,
        [Microsoft.Win32.RegistryView]::Registry64)
    try {
        $root = $base.OpenSubKey($RegistryRootPath, $false)
        $backup = @{
            RootExists  = ($null -ne $root)
            RootValues  = @{}
            Subkeys     = @{}
        }
        if ($null -eq $root) { return $backup }
        try {
            $backup.RootValues = Get-RegistryValueMap -Key $root
            foreach ($subName in @('ExtensionInfoList', 'ExtensionSection')) {
                $sub = $root.OpenSubKey($subName, $false)
                $backup.Subkeys[$subName] = @{
                    Exists = ($null -ne $sub)
                    Values = if ($null -ne $sub) { Get-RegistryValueMap -Key $sub } else { @{} }
                }
                if ($null -ne $sub) { $sub.Dispose() }
            }
        } finally { $root.Dispose() }
        return $backup
    } finally { $base.Dispose() }
}

# RegistryValueKind values that SetValue can write back with the exact kind.
# None/Unknown cannot be reproduced exactly, so a snapshot containing one is
# rejected before enabling instead of being silently rewritten as a String.
function Assert-RegistrySnapshotRestorable {
    param([Parameter(Mandatory = $true)]$Backup)

    $supportedKinds = @(
        [Microsoft.Win32.RegistryValueKind]::String,
        [Microsoft.Win32.RegistryValueKind]::ExpandString,
        [Microsoft.Win32.RegistryValueKind]::Binary,
        [Microsoft.Win32.RegistryValueKind]::DWord,
        [Microsoft.Win32.RegistryValueKind]::MultiString,
        [Microsoft.Win32.RegistryValueKind]::QWord
    )

    $unrestorable = 0
    foreach ($entry in $Backup.RootValues.GetEnumerator()) {
        if ($entry.Value.Kind -notin $supportedKinds) { $unrestorable++ }
    }
    foreach ($subkey in $Backup.Subkeys.GetEnumerator()) {
        foreach ($entry in $subkey.Value.Values.GetEnumerator()) {
            if ($entry.Value.Kind -notin $supportedKinds) { $unrestorable++ }
        }
    }
    if ($unrestorable -gt 0) {
        throw ('Refusing to enable: {0} existing registry value(s) cannot be restored with their exact kind.' -f $unrestorable)
    }
}

function Restore-RegistryValueMap {
    param(
        [Parameter(Mandatory = $true)][Microsoft.Win32.RegistryKey]$Key,
        [Parameter(Mandatory = $true)]$Map
    )

    $wanted = @{}
    foreach ($name in $Map.Keys) { $wanted[$name] = $true }
    foreach ($name in @($Key.GetValueNames())) {
        if (-not $wanted.ContainsKey($name)) { $Key.DeleteValue($name, $false) }
    }
    foreach ($entry in $Map.GetEnumerator()) {
        # Exact datum and exact RegistryValueKind; preflight guarantees this
        # kind is writable, so no fallback conversion is allowed here.
        $Key.SetValue($entry.Key, $entry.Value.Value, $entry.Value.Kind)
    }
}

function Restore-JellyfinRegistryState {
    param(
        [Parameter(Mandatory = $true)][string]$RegistryRootPath,
        [Parameter(Mandatory = $true)]$Backup
    )

    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        [Microsoft.Win32.RegistryHive]::CurrentUser,
        [Microsoft.Win32.RegistryView]::Registry64)
    try {
        if (-not $Backup.RootExists) {
            $created = $base.OpenSubKey($RegistryRootPath, $false)
            if ($null -ne $created) {
                $created.Dispose()
                $base.DeleteSubKeyTree($RegistryRootPath, $false)
            }
            return
        }

        $root = $base.OpenSubKey($RegistryRootPath, $true)
        if ($null -eq $root) { $root = $base.CreateSubKey($RegistryRootPath) }
        try {
            Restore-RegistryValueMap -Key $root -Map $Backup.RootValues
            foreach ($entry in $Backup.Subkeys.GetEnumerator()) {
                $name = $entry.Key
                $saved = $entry.Value
                $sub = $root.OpenSubKey($name, $true)
                if (-not $saved.Exists) {
                    if ($null -ne $sub) {
                        $sub.Dispose()
                        $root.DeleteSubKey($name, $false)
                    }
                    continue
                }
                if ($null -eq $sub) { $sub = $root.CreateSubKey($name) }
                try { Restore-RegistryValueMap -Key $sub -Map $saved.Values }
                finally { $sub.Dispose() }
            }
        } finally { $root.Dispose() }
    } finally { $base.Dispose() }
}

# ---------------------------------------------------------------------------
# Mock server / HTTP helpers.
# ---------------------------------------------------------------------------
function Get-RequestRecords {
    param([int]$Port)
    $records = Invoke-RestMethod -Uri ('http://127.0.0.1:{0}/__requests' -f $Port) -TimeoutSec 5
    return $records
}

function Start-MockServer {
    param([string]$NodeExe, [string]$ScriptPath, [string]$TempRoot)

    $stdoutPath = Join-Path $TempRoot 'mock.stdout.log'
    $stderrPath = Join-Path $TempRoot 'mock.stderr.log'
    $quotedScript = '"{0}"' -f $ScriptPath
    $process = Start-Process -FilePath $NodeExe -ArgumentList $quotedScript `
        -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath `
        -PassThru -WindowStyle Hidden
    $identity = Get-ProcessIdentity -ProcessId $process.Id
    Assert-Condition ($null -ne $identity) 'Could not capture the mock server process identity.'
    $script:MockProcesses[$process.Id] = $identity

    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    $port = 0
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($process.HasExited) { throw 'Mock server exited before publishing a port.' }
        if (Test-Path -LiteralPath $stdoutPath) {
            $ready = @(Get-Content -LiteralPath $stdoutPath -ErrorAction SilentlyContinue |
                Where-Object { $_ -match '^\s*\{\s*"port"\s*:\s*(\d+)\s*\}\s*$' }) | Select-Object -Last 1
            if ($ready) {
                $port = [int]([regex]::Match($ready, '"port"\s*:\s*(\d+)').Groups[1].Value)
                break
            }
        }
        Start-Sleep -Milliseconds 200
    }
    Assert-Condition ($port -gt 0) 'Mock server did not publish a loopback port.'

    $health = Invoke-RestMethod -Uri ('http://127.0.0.1:{0}/health' -f $port) -TimeoutSec 5
    Assert-Condition ($health.status -eq 'ok') 'Mock server health check failed.'
    return @{ Port = $port; Process = $process }
}

function Invoke-PlaybackScenario {
    param(
        [int]$SeekSeconds,
        [int]$Port,
        [string]$Exe,
        [string]$DeviceId,
        [string]$Token,
        [int]$BaselineCount,
        [string]$TempRoot,
        [switch]$CloseEarly
    )

    $unmanaged = @(Get-PotPlayerProcesses -ExecutablePrefix $TempRoot |
        Where-Object { -not $script:TrackedProcesses.ContainsKey($_.Id) })
    Assert-Condition ($unmanaged.Count -eq 0) 'Refusing to launch: an unmanaged PotPlayer process is running.'

    $playSessionId = [guid]::NewGuid().ToString()
    $sessionId = [guid]::NewGuid().ToString()
    $url = 'http://127.0.0.1:{0}/Videos/probe-item/stream.mp4?Static=true&mediaSourceId=probe-source&ApiKey={1}&PlaySessionId={2}&jfDeviceId={3}&jfSession={4}' -f `
        $Port, $Token, $playSessionId, $DeviceId, $sessionId
    if ($SeekSeconds -gt 0) { $url = $url + '&jfSeek=' + $SeekSeconds }
    $script:Secrets.Add($url)

    $quotedUrl = '"{0}"' -f $url
    $process = Start-Process -FilePath $Exe -ArgumentList $quotedUrl -PassThru -WindowStyle Hidden
    $identity = Get-ProcessIdentity -ProcessId $process.Id
    Assert-Condition ($null -ne $identity) 'Could not capture the PotPlayer process identity.'
    $script:TrackedProcesses[$process.Id] = $identity
    Write-IntegrationLog ('Scenario seekSeconds={0}: playback started.' -f $SeekSeconds)

    $deadline = [DateTime]::UtcNow.AddSeconds(90)
    $stoppedSeen = $false
    $closeRequested = $false
    while ([DateTime]::UtcNow -lt $deadline) {
        Start-Sleep -Milliseconds 500
        $current = @(Get-RequestRecords -Port $Port)
        $fresh = @($current | Select-Object -Skip $BaselineCount)
        if ($CloseEarly -and -not $closeRequested) {
            $playing = $fresh | Where-Object event -eq 'Playing' | Select-Object -First 1
            if ($null -ne $playing -and [DateTime]::UtcNow -ge ([DateTime]$playing.timestamp).ToUniversalTime().AddSeconds(3)) {
                Assert-Condition (Test-ProcessIdentity -ProcessId $process.Id -Expected $identity) 'Early close process identity changed.'
                $process.Refresh()
                Assert-Condition ($process.CloseMainWindow()) 'Could not request graceful close of portable PotPlayer.'
                $closeRequested = $true
            }
        }
        if (@($fresh | Where-Object { $_.event -eq 'Stopped' }).Count -gt 0) {
            $stoppedSeen = $true
            break
        }
    }

    # Give any trailing callback a short grace period, then close our copy.
    Start-Sleep -Milliseconds 800
    Stop-TrackedProcesses
    Start-Sleep -Milliseconds 400

    Assert-Condition $stoppedSeen ('Scenario seekSeconds={0}: no Stopped callback within the timeout.' -f $SeekSeconds)

    $allRecords = @(Get-RequestRecords -Port $Port)
    $scenarioRecords = @($allRecords | Select-Object -Skip $BaselineCount)
    foreach ($record in $scenarioRecords) {
        Write-IntegrationLog ('Event={0} PositionTicks={1}' -f $record.event, $record.PositionTicks)
    }
    Write-IntegrationLog ('Scenario seekSeconds={0}: captured {1} redacted callbacks.' -f $SeekSeconds, $scenarioRecords.Count)
    return @{
        Records        = $scenarioRecords
        NextBaseline   = $allRecords.Count
    }
}

function Assert-Scenario {
    param(
        [string]$Name,
        $Records,
        [int]$SeekSeconds,
        [int]$ExpectedDurationSeconds,
        [string]$DeviceId
    )

    $playing = @($Records | Where-Object { $_.event -eq 'Playing' })
    $progress = @($Records | Where-Object { $_.event -eq 'Progress' })
    $stopped = @($Records | Where-Object { $_.event -eq 'Stopped' })

    Assert-Condition ($playing.Count -eq 1) "$($Name): expected exactly one Playing, got $($playing.Count)."
    Assert-Condition ($progress.Count -ge 1) "$($Name): expected at least one Progress, got $($progress.Count)."
    Assert-Condition ($stopped.Count -eq 1) "$($Name): expected exactly one Stopped, got $($stopped.Count)."

    foreach ($record in $Records) {
        # Playing/Progress must explicitly report DirectPlay. Only Stopped may
        # omit PlayMethod, because BuildStoppedJson intentionally has no field.
        if ($record.event -eq 'Stopped') {
            Assert-Condition ($null -eq $record.PlayMethod -or $record.PlayMethod -eq 'DirectPlay') "$($Name): Stopped PlayMethod must be absent or DirectPlay."
        } else {
            Assert-Condition ($record.PlayMethod -eq 'DirectPlay') "$($Name): $($record.event) PlayMethod must be DirectPlay."
        }
        Assert-Condition ($record.deviceId -eq $DeviceId) "$($Name): device ID must stay consistent."
        Assert-Condition ($record.hasTokenHeader -eq $true) "$($Name): MediaBrowser Token must be present."
    }

    if ($SeekSeconds -gt 0) {
        $resumeTicks = [double]$playing[0].PositionTicks
        $expectedResume = $SeekSeconds * 1000 * 10000
        $resumeDelta = [math]::Abs($resumeTicks - $expectedResume)
        Assert-Condition ($resumeDelta -le 1000000) "$($Name): Playing PositionTicks must be ~$expectedResume for resume."
    }

    $stopTicks = [double]$stopped[0].PositionTicks
    $expectedStop = $ExpectedDurationSeconds * 1000 * 10000
    $stopDelta = [math]::Abs($stopTicks - $expectedStop)
    Assert-Condition ($stopDelta -le 10000000) "$($Name): Stopped PositionTicks must be within 1s of the synthetic duration."

    # Progress is intentionally throttled to one report per 10s. The mock
    # server timestamps each callback, so the throttle is verified directly:
    # the first Progress 9000-12000ms after Playing (tolerance covers HTTP and
    # timer jitter) and every later gap at least 9000ms. The only exception is
    # the completion flush: PlaybackComplete sends one final Progress at the
    # full runtime immediately before Stopped, so that single record is
    # identified by its PositionTicks and exempted from the gap rule.
    $playingMs = [DateTimeOffset]::Parse($playing[0].timestamp).ToUnixTimeMilliseconds()
    $progressEntries = @($progress | ForEach-Object {
        [pscustomobject]@{
            Timestamp     = [DateTimeOffset]::Parse($_.timestamp).ToUnixTimeMilliseconds()
            PositionTicks = [double]$_.PositionTicks
        }
    } | Sort-Object -Property Timestamp)

    $finalFlushIndex = -1
    for ($index = $progressEntries.Count - 1; $index -ge 0; $index--) {
        $flushDelta = [math]::Abs($progressEntries[$index].PositionTicks - $expectedStop)
        if ($flushDelta -le 10000000) { $finalFlushIndex = $index; break }
    }

    if ($progressEntries.Count -gt 0) {
        $firstGap = $progressEntries[0].Timestamp - $playingMs
        Assert-Condition ($firstGap -ge 9000 -and $firstGap -le 12000) "$($Name): first Progress must be 9000-12000ms after Playing."
        for ($index = 1; $index -lt $progressEntries.Count; $index++) {
            if ($index -eq $finalFlushIndex) { continue }
            $gap = $progressEntries[$index].Timestamp - $progressEntries[$index - 1].Timestamp
            Assert-Condition ($gap -ge 9000) "$($Name): Progress callbacks must be at least 9000ms apart."
        }
    }

    Assert-Condition ($finalFlushIndex -ge 0) "$($Name): a completion Progress at the full runtime must precede Stopped."
    $finalFlushMs = $progressEntries[$finalFlushIndex].Timestamp
    $stoppedMs = [DateTimeOffset]::Parse($stopped[0].timestamp).ToUnixTimeMilliseconds()
    Assert-Condition ($finalFlushMs -le $stoppedMs) "$($Name): the completion Progress must precede Stopped."

    Write-IntegrationLog ("{0}: assertions passed (Playing=1, Progress={1}, Stopped=1)." -f $Name, $progress.Count)
}

# ---------------------------------------------------------------------------
# Main run.
# ---------------------------------------------------------------------------
$registryRootPath = 'Software\DAUM\PotPlayerMini64'
$expectedDurationSeconds = 16
$exitCode = 1
$tempRoot = $null
$registryBackup = $null
$mockPort = 0

try {
    $integrationDir = $PSScriptRoot
    $pluginRoot = Split-Path -Path (Split-Path -Path $integrationDir -Parent) -Parent
    $srcDir = Join-Path $pluginRoot 'src'
    $helperPath = Join-Path $srcDir 'PlaybackStatisticsRegistry.ps1'
    $mockServerPath = Join-Path $integrationDir 'mock-jellyfin-server.js'
    foreach ($root in @($integrationDir, $pluginRoot, $srcDir, $helperPath, $mockServerPath)) {
        Add-LocalRoot $root
    }

    foreach ($required in @($helperPath, $mockServerPath, $PotPlayerPath)) {
        Assert-Condition (Test-Path -LiteralPath $required) "Required path is missing: $(ConvertTo-SafeText $required)"
    }
    Assert-Condition (Test-Path -LiteralPath $PotPlayerPath -PathType Container) 'PotPlayerPath must be a directory.'

    $nodeCommand = Get-Command node -ErrorAction SilentlyContinue
    Assert-Condition ($null -ne $nodeCommand) 'Node.js is required to run the mock server.'
    $nodeExe = $nodeCommand.Source
    Add-LocalRoot $nodeExe

    $sourceExe = $null
    foreach ($exeName in @('PotPlayerMini64.exe', 'PotPlayer64.exe', 'PotPlayerMini.exe', 'PotPlayer.exe')) {
        $candidate = Join-Path $PotPlayerPath $exeName
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $sourceExe = $candidate; break }
    }
    Assert-Condition ($null -ne $sourceExe) 'No PotPlayer executable was found in the supplied path.'

    $existing = @(Get-PotPlayerProcesses -ExecutablePrefix $PotPlayerPath)
    Assert-Condition ($existing.Count -eq 0) 'Refusing to run: PotPlayer is already running.'

    $tempRoot = Join-Path $env:TEMP ('PotPlayerJellyfinIntegration-' + [guid]::NewGuid().ToString('N'))
    Add-LocalRoot $tempRoot
    New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
    $portableDir = Join-Path $tempRoot 'PotPlayer'
    Add-LocalRoot $portableDir
    Copy-Item -LiteralPath $PotPlayerPath -Destination $portableDir -Recurse -Force
    $portableExe = Join-Path $portableDir (Split-Path -Leaf $sourceExe)
    Assert-Condition (Test-Path -LiteralPath $portableExe -PathType Leaf) 'Portable PotPlayer copy is incomplete.'
    Write-IntegrationLog 'Temporary portable copy created.'

    $mockInfo = Start-MockServer -NodeExe $nodeExe -ScriptPath $mockServerPath -TempRoot $tempRoot
    $mockPort = $mockInfo.Port
    Write-IntegrationLog 'Mock Jellyfin server is healthy.'

    $playParseDir = Join-Path $portableDir 'Extension\Media\PlayParse'
    $statisticsDir = Join-Path $portableDir 'Extension\Playback\Statistics'
    Add-LocalRoot $playParseDir
    Add-LocalRoot $statisticsDir
    foreach ($directory in @($playParseDir, $statisticsDir)) {
        New-Item -ItemType Directory -Path $directory -Force | Out-Null
    }
    Copy-Item -LiteralPath (Join-Path $srcDir 'MediaPlayParse - Jellyfin.as') -Destination (Join-Path $playParseDir 'MediaPlayParse - Jellyfin.as') -Force
    Copy-Item -LiteralPath (Join-Path $srcDir 'Jellyfin_BroadcastListScript.js') -Destination (Join-Path $playParseDir 'Jellyfin_BroadcastListScript.js') -Force
    Copy-Item -LiteralPath (Join-Path $srcDir 'PlaybackStatistics - Jellyfin.as') -Destination (Join-Path $statisticsDir 'PlaybackStatistics - Jellyfin.as') -Force
    Set-Content -LiteralPath (Join-Path $playParseDir 'Jellyfin.ini') `
        -Value @('[Jellyfin]', ('ServerUrl=http://127.0.0.1:{0}/web/' -f $mockPort)) -Encoding utf8 -Force
    Write-IntegrationLog 'Extensions installed into the portable copy with a mock configuration.'

    # Repeat the gate immediately before taking the registry snapshot: the
    # copy/setup phase can take long enough for a user to launch PotPlayer.
    $gateBeforeEnable = @(Get-PotPlayerProcesses -ExecutablePrefix $PotPlayerPath)
    Assert-Condition ($gateBeforeEnable.Count -eq 0) 'Refusing to enable: a PotPlayer process appeared during setup.'

    $registryBackup = Backup-JellyfinRegistryState -RegistryRootPath $registryRootPath
    Assert-RegistrySnapshotRestorable -Backup $registryBackup
    . $helperPath
    Enable-JellyfinPlaybackStatistics -RegistryRootPath $registryRootPath
    Write-IntegrationLog 'Playback statistics extension enabled in the sandbox snapshot.'

    $deviceId = 'jf-integration-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $mockToken = 'mock-token-' + [guid]::NewGuid().ToString('N')
    $script:Secrets.Add($mockToken)

    $baseline = @(Get-RequestRecords -Port $mockPort).Count
    foreach ($seek in @(0, 2)) {
        $result = Invoke-PlaybackScenario -SeekSeconds $seek -Port $mockPort -Exe $portableExe `
            -DeviceId $deviceId -Token $mockToken -BaselineCount $baseline -TempRoot $tempRoot
        Assert-Scenario -Name ("seekSeconds=$seek") -Records $result.Records -SeekSeconds $seek `
            -ExpectedDurationSeconds $expectedDurationSeconds -DeviceId $deviceId
        $baseline = $result.NextBaseline
    }

    $early = Invoke-PlaybackScenario -SeekSeconds 0 -Port $mockPort -Exe $portableExe -DeviceId $deviceId -Token $mockToken -BaselineCount $baseline -TempRoot $tempRoot -CloseEarly
    $earlyStop = @($early.Records | Where-Object event -eq 'Stopped')
    Assert-Condition ($earlyStop.Count -eq 1) 'Early close should report exactly one Stopped.'
    Assert-Condition ($earlyStop[0].PositionTicks -gt 0 -and $earlyStop[0].PositionTicks -lt 60000000) 'Early close should report actual elapsed ticks under 6 seconds.'
    Assert-Condition (@($early.Records | Where-Object { $_.PositionTicks -ge 150000000 }).Count -eq 0) 'Early close should not synthesize full runtime.'

    $logText = $script:LogLines -join "`n"
    Assert-Condition (-not $logText.Contains($mockToken)) 'Log must not contain the token.'
    Assert-Condition (-not $logText.Contains('ApiKey=')) 'Log must not contain an API key fragment.'
    Assert-Condition (-not $logText.Contains('http://127.0.0.1:')) 'Log must not contain a full URL.'
    Write-IntegrationLog 'All integration assertions passed.'
    $exitCode = 0
} catch {
    Write-IntegrationLog ('FAILED: {0}' -f $_.Exception.Message) 'ERROR'
    $exitCode = 1
} finally {
    Write-IntegrationLog 'Cleanup started.'

    Stop-MockProcesses
    Stop-TrackedProcesses

    $leftover = @(Get-PotPlayerProcesses -ExecutablePrefix $tempRoot)
    if ($leftover.Count -gt 0) {
        Write-IntegrationLog 'PotPlayer processes remained after cleanup.' 'ERROR'
        $exitCode = 1
    }

    if (-not [string]::IsNullOrEmpty($tempRoot)) {
        try {
            $sweep = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
                $_.ExecutablePath -and $_.ExecutablePath.StartsWith($tempRoot, [System.StringComparison]::OrdinalIgnoreCase)
            } | ForEach-Object {
                @{
                    Pid        = [int]$_.ProcessId
                    StartTicks = $_.CreationDate.ToUniversalTime().Ticks
                    Path       = $_.ExecutablePath
                }
            })
            foreach ($identity in $sweep) {
                [void](Stop-IdentifiedProcess -ProcessId $identity.Pid -Expected $identity -Kind 'temp-sweep')
            }
        } catch { }

        for ($attempt = 0; $attempt -lt 5; $attempt++) {
            if (-not (Test-Path -LiteralPath $tempRoot)) { break }
            try {
                Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction Stop
                break
            } catch {
                Start-Sleep -Milliseconds 500
            }
        }
        if (Test-Path -LiteralPath $tempRoot) {
            Write-IntegrationLog 'Temporary directory could not be fully removed.' 'ERROR'
            $exitCode = 1
        } else {
            Write-IntegrationLog 'Temporary portable copy removed.'
        }
    }

    if ($null -ne $registryBackup) {
        try {
            Restore-JellyfinRegistryState -RegistryRootPath $registryRootPath -Backup $registryBackup
            $after = Backup-JellyfinRegistryState -RegistryRootPath $registryRootPath
            $beforeJson = $registryBackup | ConvertTo-Json -Depth 12 -Compress
            $afterJson = $after | ConvertTo-Json -Depth 12 -Compress
            if ($beforeJson -ne $afterJson) {
                Write-IntegrationLog 'Registry snapshot did not match after restore.' 'ERROR'
                $exitCode = 1
            } else {
                Write-IntegrationLog 'Registry values restored exactly.'
            }
        } catch {
            Write-IntegrationLog 'Registry restore failed.' 'ERROR'
            $exitCode = 1
        }
    }

    Write-IntegrationLog ('Cleanup complete. Exit code: {0}' -f $exitCode)
}

exit $exitCode
