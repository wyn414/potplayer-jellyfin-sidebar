const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
  encoding: 'utf8'
});

const ROOT = path.resolve(__dirname, '..');
const HELPER = path.join(ROOT, 'src', 'PlaybackStatisticsRegistry.ps1');
const FILE_NAME = 'PlaybackStatistics - Jellyfin.as';
const UNRELATED = 'Unrelated - Extension.as';

// The harness is written to a temp file so registry paths never need shell quoting.
// Every action uses an explicit 64-bit HKCU base key and disposes it in finally.
const harness = String.raw`
param(
  [string]$ModulePath,
  [string]$RegistryRootPath,
  [string]$Action,
  [string]$FileName
)
$ErrorActionPreference = 'Stop'
. $ModulePath

function Get-Snapshot {
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
    [Microsoft.Win32.RegistryHive]::CurrentUser,
    [Microsoft.Win32.RegistryView]::Registry64)
  try {
    $root = $base.OpenSubKey($RegistryRootPath, $false)
    if ($null -eq $root) { return @{ RootExists = $false } }
    try {
      $info = $root.OpenSubKey('ExtensionInfoList', $false)
      $infoExists = $null -ne $info
      $values = @{}
      $kinds = @{}
      if ($infoExists) {
        try {
          foreach ($name in $info.GetValueNames()) {
            $values[$name] = [string]$info.GetValue($name)
            $kinds[$name] = [string]$info.GetValueKind($name)
          }
        } finally { $info.Dispose() }
      }
      $section = $root.OpenSubKey('ExtensionSection', $false)
      $sectionExists = $null -ne $section
      $playback = $null
      if ($sectionExists) {
        try {
          if ($section.GetValueNames() -contains 'PlaybackStatistics') {
            $playback = [string]$section.GetValue('PlaybackStatistics')
          }
        } finally { $section.Dispose() }
      }
      return @{
        RootExists = $true
        InfoExists = $infoExists
        SectionExists = $sectionExists
        Info = $values
        InfoKinds = $kinds
        PlaybackStatistics = $playback
      }
    } finally { $root.Dispose() }
  } finally { $base.Dispose() }
}

function New-Seed {
  $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
    [Microsoft.Win32.RegistryHive]::CurrentUser,
    [Microsoft.Win32.RegistryView]::Registry64)
  try {
    $root = $base.CreateSubKey($RegistryRootPath)
    try {
      $info = $root.CreateSubKey('ExtensionInfoList')
      try {
        $info.SetValue('0', 'Unrelated - Extension.as', [Microsoft.Win32.RegistryValueKind]::String)
        $info.SetValue('0DN', 1, [Microsoft.Win32.RegistryValueKind]::DWord)
        $info.SetValue('0UP', 0, [Microsoft.Win32.RegistryValueKind]::DWord)
        $info.SetValue('0U', '', [Microsoft.Win32.RegistryValueKind]::String)
        $info.SetValue('0P', '', [Microsoft.Win32.RegistryValueKind]::String)
        $info.SetValue('0S', '', [Microsoft.Win32.RegistryValueKind]::String)
        $info.SetValue('0D', '', [Microsoft.Win32.RegistryValueKind]::String)
      } finally { $info.Dispose() }
      $section = $root.CreateSubKey('ExtensionSection')
      try {
        $section.SetValue('PlaybackStatistics', 'Unrelated - Extension.as', [Microsoft.Win32.RegistryValueKind]::String)
      } finally { $section.Dispose() }
    } finally { $root.Dispose() }
  } finally { $base.Dispose() }
}

switch ($Action) {
  'seed' { New-Seed }
  'enable' { Enable-JellyfinPlaybackStatistics -RegistryRootPath $RegistryRootPath -FileName $FileName }
  'enable-whatif' { Enable-JellyfinPlaybackStatistics -RegistryRootPath $RegistryRootPath -FileName $FileName -WhatIf }
  'disable' { Disable-JellyfinPlaybackStatistics -RegistryRootPath $RegistryRootPath -FileName $FileName }
  'disable-whatif' { Disable-JellyfinPlaybackStatistics -RegistryRootPath $RegistryRootPath -FileName $FileName -WhatIf }
  'cleanup' {
    Remove-Item -LiteralPath ('Registry::HKEY_CURRENT_USER\' + $RegistryRootPath) -Recurse -Force -ErrorAction SilentlyContinue
    $parent = Split-Path -Path $RegistryRootPath -Parent
    if ($parent) {
      $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        [Microsoft.Win32.RegistryHive]::CurrentUser,
        [Microsoft.Win32.RegistryView]::Registry64)
      try {
        $key = $base.OpenSubKey($parent, $true)
        if ($null -ne $key) {
          try {
            if ($key.GetSubKeyNames().Length -eq 0 -and $key.GetValueNames().Length -eq 0) {
              $base.DeleteSubKey($parent, $false)
            }
          } finally { $key.Dispose() }
        }
      } finally { $base.Dispose() }
    }
    return
  }
}

Get-Snapshot | ConvertTo-Json -Compress -Depth 6
`;

function sandboxRegistryRoot() {
  return `Software\\JellyfinSidebarRegistryTests\\${crypto.randomUUID()}`;
}

function runHarness(harnessPath, registryRootPath, action, fileName = FILE_NAME) {
  const result = spawnSync('pwsh', [
    '-NoProfile', '-File', harnessPath,
    '-ModulePath', HELPER,
    '-RegistryRootPath', registryRootPath,
    '-Action', action,
    '-FileName', fileName
  ], { encoding: 'utf8' });
  const output = `${result.stdout}\n${result.stderr}`;
  if (result.status !== 0 || action === 'cleanup') {
    return { status: result.status, output, json: null };
  }
  // ShouldProcess "-What if" messages share stdout with the snapshot JSON.
  const jsonLine = result.stdout.split(/\r?\n/).filter((line) => line.trim().startsWith('{')).pop();
  assert.ok(jsonLine, `no snapshot JSON in output: ${output}`);
  return { status: 0, output, json: JSON.parse(jsonLine) };
}

function numericIndices(info) {
  return Object.keys(info).filter((name) => /^\d+$/.test(name)).sort((a, b) => Number(a) - Number(b));
}

function metadata(info, index) {
  return {
    name: info[String(index)],
    dn: info[`${index}DN`],
    up: info[`${index}UP`],
    u: info[`${index}U`],
    p: info[`${index}P`],
    s: info[`${index}S`],
    d: info[`${index}D`]
  };
}

test('enable preserves unrelated entries, appends Jellyfin once, and disable removes only Jellyfin', { skip: probe.error }, () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'JellyfinRegistryHarness-'));
  const harnessPath = path.join(tempDir, 'harness.ps1');
  const registryRootPath = sandboxRegistryRoot();
  fs.writeFileSync(harnessPath, harness, 'utf8');

  try {
    const seeded = runHarness(harnessPath, registryRootPath, 'seed');
    assert.equal(seeded.status, 0, `seed failed: ${seeded.output}`);
    assert.equal(seeded.json.RootExists, true);
    assert.equal(seeded.json.Info['0'], UNRELATED);
    assert.equal(seeded.json.Info['0DN'], '1');
    assert.equal(seeded.json.PlaybackStatistics, UNRELATED);

    const enabled = runHarness(harnessPath, registryRootPath, 'enable');
    assert.equal(enabled.status, 0, `enable failed: ${enabled.output}`);
    assert.deepEqual(numericIndices(enabled.json.Info), ['0', '1']);
    assert.deepEqual(metadata(enabled.json.Info, 0), {
      name: UNRELATED, dn: '1', up: '0', u: '', p: '', s: '', d: ''
    });
    assert.deepEqual(metadata(enabled.json.Info, 1), {
      name: FILE_NAME, dn: '1', up: '0', u: '', p: '', s: '', d: ''
    });
    assert.deepEqual(
      Object.fromEntries(['1', '1DN', '1UP', '1U', '1P', '1S', '1D']
        .map((name) => [name, enabled.json.InfoKinds[name]])),
      {
        '1': 'String',
        '1DN': 'DWord',
        '1UP': 'DWord',
        '1U': 'String',
        '1P': 'String',
        '1S': 'String',
        '1D': 'String'
      },
      'Jellyfin registry values must keep PotPlayer\'s exact value kinds'
    );
    assert.equal(enabled.json.InfoKinds['0'], 'String');
    assert.equal(enabled.json.InfoKinds['0DN'], 'DWord');
    assert.equal(
      enabled.json.PlaybackStatistics,
      `${UNRELATED}/${FILE_NAME}`,
      'Jellyfin must be appended to the slash-separated list'
    );

    const enabledAgain = runHarness(harnessPath, registryRootPath, 'enable');
    assert.equal(enabledAgain.status, 0, `second enable failed: ${enabledAgain.output}`);
    assert.deepEqual(enabledAgain.json, enabled.json, 'enable must be idempotent');

    const disabled = runHarness(harnessPath, registryRootPath, 'disable');
    assert.equal(disabled.status, 0, `disable failed: ${disabled.output}`);
    assert.deepEqual(numericIndices(disabled.json.Info), ['0']);
    assert.deepEqual(metadata(disabled.json.Info, 0), {
      name: UNRELATED, dn: '1', up: '0', u: '', p: '', s: '', d: ''
    });
    for (const suffix of ['', 'DN', 'UP', 'U', 'P', 'S', 'D']) {
      assert.equal(Object.hasOwn(disabled.json.Info, `1${suffix}`), false, `Jellyfin value 1${suffix} survived disable`);
    }
    assert.equal(disabled.json.PlaybackStatistics, UNRELATED, 'only the Jellyfin list entry may be removed');

    const disabledAgain = runHarness(harnessPath, registryRootPath, 'disable');
    assert.equal(disabledAgain.status, 0, `second disable failed: ${disabledAgain.output}`);
    assert.deepEqual(disabledAgain.json, disabled.json, 'disable must be idempotent');
  } finally {
    runHarness(harnessPath, registryRootPath, 'cleanup');
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('disable deletes an empty PlaybackStatistics value but keeps keys and unrelated info', { skip: probe.error }, () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'JellyfinRegistryHarness-'));
  const harnessPath = path.join(tempDir, 'harness.ps1');
  const registryRootPath = sandboxRegistryRoot();
  fs.writeFileSync(harnessPath, harness, 'utf8');

  try {
    const seeded = runHarness(harnessPath, registryRootPath, 'enable');
    assert.equal(seeded.status, 0, `enable failed: ${seeded.output}`);
    assert.equal(seeded.json.PlaybackStatistics, FILE_NAME);

    const disabled = runHarness(harnessPath, registryRootPath, 'disable');
    assert.equal(disabled.status, 0, `disable failed: ${disabled.output}`);
    assert.equal(disabled.json.RootExists, true);
    assert.equal(disabled.json.SectionExists, true, 'ExtensionSection key must be kept');
    assert.equal(disabled.json.PlaybackStatistics, null, 'empty PlaybackStatistics value must be deleted');
    assert.equal(disabled.json.InfoExists, true, 'ExtensionInfoList key must be kept');
    assert.deepEqual(Object.keys(disabled.json.Info), [], 'no unrelated values should be created or destroyed');
  } finally {
    runHarness(harnessPath, registryRootPath, 'cleanup');
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('WhatIf reports registry actions without creating or changing keys', { skip: probe.error }, () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'JellyfinRegistryHarness-'));
  const harnessPath = path.join(tempDir, 'harness.ps1');
  const registryRootPath = sandboxRegistryRoot();
  fs.writeFileSync(harnessPath, harness, 'utf8');

  try {
    const enableWhatIf = runHarness(harnessPath, registryRootPath, 'enable-whatif');
    assert.equal(enableWhatIf.status, 0, `enable -WhatIf failed: ${enableWhatIf.output}`);
    assert.match(enableWhatIf.output, /What if:/);
    assert.match(enableWhatIf.output, /ExtensionInfoList/);
    assert.match(enableWhatIf.output, /ExtensionSection/);
    assert.match(enableWhatIf.output, /Jellyfin playback statistics/i);
    assert.equal(enableWhatIf.json.RootExists, false, 'enable -WhatIf must not create the registry key');

    const seeded = runHarness(harnessPath, registryRootPath, 'enable');
    assert.equal(seeded.status, 0, `enable failed: ${seeded.output}`);

    const disableWhatIf = runHarness(harnessPath, registryRootPath, 'disable-whatif');
    assert.equal(disableWhatIf.status, 0, `disable -WhatIf failed: ${disableWhatIf.output}`);
    assert.match(disableWhatIf.output, /What if:/);
    assert.match(disableWhatIf.output, /ExtensionInfoList/);
    assert.match(disableWhatIf.output, /ExtensionSection/);
    assert.match(disableWhatIf.output, /Jellyfin playback statistics/i);
    assert.deepEqual(disableWhatIf.json, seeded.json, 'disable -WhatIf must not change the registry');
  } finally {
    runHarness(harnessPath, registryRootPath, 'cleanup');
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
