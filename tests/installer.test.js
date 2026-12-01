const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
  encoding: 'utf8'
});

const ROOT = path.resolve(__dirname, '..');
const FILE_NAME = 'PlaybackStatistics - Jellyfin.as';
const PLAY_PARSE_FILES = [
  'MediaPlayParse - Jellyfin.as',
  'Jellyfin_BroadcastListScript.js',
  'Jellyfin.ini'
];
const STATISTICS_FILES = [FILE_NAME];
const EXPECTED_FILES = [...PLAY_PARSE_FILES, ...STATISTICS_FILES];
const PLAY_PARSE_DIR = path.join('Extension', 'Media', 'PlayParse');
const STATISTICS_DIR = path.join('Extension', 'Playback', 'Statistics');

const registryHarness = String.raw`
param([string]$RegistryRootPath, [string]$Action, [string]$FileName)
$ErrorActionPreference = 'Stop'
switch ($Action) {
  'seed-jellyfin' {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
      [Microsoft.Win32.RegistryHive]::CurrentUser,
      [Microsoft.Win32.RegistryView]::Registry64)
    try {
      $root = $base.CreateSubKey($RegistryRootPath)
      try {
        $info = $root.CreateSubKey('ExtensionInfoList')
        try {
          $info.SetValue('0', $FileName, [Microsoft.Win32.RegistryValueKind]::String)
          $info.SetValue('0DN', 1, [Microsoft.Win32.RegistryValueKind]::DWord)
          $info.SetValue('0UP', 0, [Microsoft.Win32.RegistryValueKind]::DWord)
          $info.SetValue('0U', '', [Microsoft.Win32.RegistryValueKind]::String)
          $info.SetValue('0P', '', [Microsoft.Win32.RegistryValueKind]::String)
          $info.SetValue('0S', '', [Microsoft.Win32.RegistryValueKind]::String)
          $info.SetValue('0D', '', [Microsoft.Win32.RegistryValueKind]::String)
        } finally { $info.Dispose() }
        $section = $root.CreateSubKey('ExtensionSection')
        try {
          $section.SetValue('PlaybackStatistics', $FileName, [Microsoft.Win32.RegistryValueKind]::String)
        } finally { $section.Dispose() }
      } finally { $root.Dispose() }
    } finally { $base.Dispose() }
    return
  }
  'snapshot' {
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
      [Microsoft.Win32.RegistryHive]::CurrentUser,
      [Microsoft.Win32.RegistryView]::Registry64)
    try {
      $root = $base.OpenSubKey($RegistryRootPath, $false)
      if ($null -eq $root) {
        @{ RootExists = $false } | ConvertTo-Json -Compress
        return
      }
      try {
        $section = $root.OpenSubKey('ExtensionSection', $false)
        $playback = $null
        if ($null -ne $section) {
          try { $playback = [string]$section.GetValue('PlaybackStatistics', '') }
          finally { $section.Dispose() }
        }
        @{ RootExists = $true; PlaybackStatistics = $playback } | ConvertTo-Json -Compress
      } finally { $root.Dispose() }
    } finally { $base.Dispose() }
    return
  }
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
`;

function sandboxRegistryRoot() {
  return `Software\\JellyfinSidebarInstallTests\\${crypto.randomUUID()}`;
}

function registryAction(sandbox, registryRootPath, action) {
  const scriptPath = path.join(sandbox, 'registry-harness.ps1');
  fs.writeFileSync(scriptPath, registryHarness, 'utf8');
  const result = spawnSync('pwsh', [
    '-NoProfile', '-File', scriptPath,
    '-RegistryRootPath', registryRootPath,
    '-Action', action,
    '-FileName', FILE_NAME
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, `${action} failed: ${result.stdout}\n${result.stderr}`);
  return `${result.stdout}\n${result.stderr}`;
}

function registrySnapshot(sandbox, registryRootPath) {
  const output = registryAction(sandbox, registryRootPath, 'snapshot');
  const jsonLine = output.split(/\r?\n/).filter((line) => line.trim().startsWith('{')).pop();
  assert.ok(jsonLine, `no registry snapshot in output: ${output}`);
  return JSON.parse(jsonLine);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function runInstaller(script, potPlayerPath, registryRootPath, extraArgs = []) {
  return spawnSync('pwsh', [
    '-NoProfile', '-File', path.join(ROOT, script),
    '-PotPlayerPath', potPlayerPath,
    '-RegistryRootPath', registryRootPath,
    ...extraArgs
  ], { encoding: 'utf8' });
}

test('dry runs list four files, both target directories and registry actions without writing', { skip: probe.error }, () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'PotPlayerJellyfinSidebarWhatIf-'));
  const potPlayerPath = path.join(sandbox, 'PotPlayer'); // deliberately absent
  const registryRootPath = sandboxRegistryRoot();

  try {
    const installed = runInstaller('install.ps1', potPlayerPath, registryRootPath, ['-WhatIf']);
    assert.equal(installed.status, 0, `install -WhatIf failed: ${installed.stdout}\n${installed.stderr}`);
    const installOutput = `${installed.stdout}\n${installed.stderr}`;
    for (const file of EXPECTED_FILES) {
      assert.match(installOutput, new RegExp(escapeRegExp(file)), `missing file in dry run: ${file}`);
    }
    assert.match(installOutput, new RegExp(escapeRegExp(PLAY_PARSE_DIR)));
    assert.match(installOutput, new RegExp(escapeRegExp(STATISTICS_DIR)));
    assert.match(installOutput, /What if:/);
    assert.match(installOutput, /ExtensionInfoList/);
    assert.match(installOutput, /ExtensionSection/);
    assert.match(installOutput, /Enable Jellyfin playback statistics/i);
    assert.equal(fs.existsSync(potPlayerPath), false, 'install -WhatIf created directories');
    assert.equal(registrySnapshot(sandbox, registryRootPath).RootExists, false, 'install -WhatIf created registry keys');

    // Uninstall needs an existing Jellyfin entry to report a disable action.
    registryAction(sandbox, registryRootPath, 'seed-jellyfin');
    const seeded = registrySnapshot(sandbox, registryRootPath);

    const uninstalled = runInstaller('uninstall.ps1', potPlayerPath, registryRootPath, ['-WhatIf']);
    assert.equal(uninstalled.status, 0, `uninstall -WhatIf failed: ${uninstalled.stdout}\n${uninstalled.stderr}`);
    const uninstallOutput = `${uninstalled.stdout}\n${uninstalled.stderr}`;
    for (const file of EXPECTED_FILES) {
      assert.match(uninstallOutput, new RegExp(escapeRegExp(file)), `missing file in dry run: ${file}`);
    }
    assert.match(uninstallOutput, new RegExp(escapeRegExp(PLAY_PARSE_DIR)));
    assert.match(uninstallOutput, new RegExp(escapeRegExp(STATISTICS_DIR)));
    assert.match(uninstallOutput, /What if:/);
    assert.match(uninstallOutput, /ExtensionInfoList/);
    assert.match(uninstallOutput, /ExtensionSection/);
    assert.match(uninstallOutput, /Disable Jellyfin playback statistics/i);
    assert.deepEqual(registrySnapshot(sandbox, registryRootPath), seeded, 'uninstall -WhatIf changed the registry');
    assert.equal(fs.existsSync(potPlayerPath), false, 'uninstall -WhatIf created directories');
  } finally {
    registryAction(sandbox, registryRootPath, 'cleanup');
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test('real install preserves configuration and uninstall leaves unrelated files alone', { skip: probe.error }, () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'PotPlayerJellyfinSidebarSandbox-'));
  const registryRootPath = sandboxRegistryRoot();
  const extensionDir = path.join(sandbox, PLAY_PARSE_DIR);
  const statisticsDir = path.join(sandbox, STATISTICS_DIR);
  const configPath = path.join(extensionDir, 'Jellyfin.ini');
  const unrelatedPath = path.join(extensionDir, 'unrelated.txt');

  try {
    fs.mkdirSync(extensionDir, { recursive: true });
    fs.writeFileSync(configPath, '[Jellyfin]\nServerUrl=http://example.test:8096/web/\n', 'utf8');
    fs.writeFileSync(unrelatedPath, 'keep me', 'utf8');

    const installed = runInstaller('install.ps1', sandbox, registryRootPath);
    assert.equal(installed.status, 0, `install failed: ${installed.stdout}\n${installed.stderr}`);
    for (const file of PLAY_PARSE_FILES) {
      assert.equal(fs.existsSync(path.join(extensionDir, file)), true, `${file} was not installed`);
    }
    for (const file of STATISTICS_FILES) {
      assert.equal(fs.existsSync(path.join(statisticsDir, file)), true, `${file} was not installed`);
    }
    assert.equal(fs.readFileSync(configPath, 'utf8'), '[Jellyfin]\nServerUrl=http://example.test:8096/web/\n');
    assert.equal(fs.readFileSync(unrelatedPath, 'utf8'), 'keep me');
    assert.match(registrySnapshot(sandbox, registryRootPath).PlaybackStatistics ?? '', new RegExp(escapeRegExp(FILE_NAME)), 'install did not enable the registry entry');

    const uninstalled = runInstaller('uninstall.ps1', sandbox, registryRootPath);
    assert.equal(uninstalled.status, 0, `uninstall failed: ${uninstalled.stdout}\n${uninstalled.stderr}`);
    for (const file of PLAY_PARSE_FILES) {
      assert.equal(fs.existsSync(path.join(extensionDir, file)), false, `${file} was not removed`);
    }
    for (const file of STATISTICS_FILES) {
      assert.equal(fs.existsSync(path.join(statisticsDir, file)), false, `${file} was not removed`);
    }
    assert.equal(fs.readFileSync(unrelatedPath, 'utf8'), 'keep me');
    assert.doesNotMatch(registrySnapshot(sandbox, registryRootPath).PlaybackStatistics ?? '', new RegExp(escapeRegExp(FILE_NAME)), 'uninstall did not disable the registry entry');
  } finally {
    registryAction(sandbox, registryRootPath, 'cleanup');
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
