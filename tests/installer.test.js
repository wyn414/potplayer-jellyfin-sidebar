const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const probe = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
  encoding: 'utf8'
});

test('installer and uninstaller dry runs are limited to the three plugin files', { skip: probe.error }, () => {
  const root = path.resolve(__dirname, '..');
  const potPlayerPath = path.join(os.tmpdir(), 'PotPlayerJellyfinSidebarWhatIf');
  const expectedFiles = [
    'MediaPlayParse - Jellyfin.as',
    'Jellyfin_BroadcastListScript.js',
    'Jellyfin.ini'
  ];

  for (const script of ['install.ps1', 'uninstall.ps1']) {
    const result = spawnSync('pwsh', [
      '-NoProfile',
      '-File',
      path.join(root, script),
      '-PotPlayerPath',
      potPlayerPath,
      '-WhatIf'
    ], { encoding: 'utf8' });

    assert.equal(result.status, 0, `${script} failed: ${result.stdout}\n${result.stderr}`);
    const output = `${result.stdout}\n${result.stderr}`;
    for (const file of expectedFiles) {
      assert.match(output, new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
  }
});

test('real install preserves configuration and uninstall leaves unrelated files alone', { skip: probe.error }, () => {
  const root = path.resolve(__dirname, '..');
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'PotPlayerJellyfinSidebarSandbox-'));
  const extensionDir = path.join(sandbox, 'Extension', 'Media', 'PlayParse');
  const configPath = path.join(extensionDir, 'Jellyfin.ini');
  const unrelatedPath = path.join(extensionDir, 'unrelated.txt');
  const expectedFiles = [
    'MediaPlayParse - Jellyfin.as',
    'Jellyfin_BroadcastListScript.js',
    'Jellyfin.ini'
  ];

  try {
    fs.mkdirSync(extensionDir, { recursive: true });
    fs.writeFileSync(configPath, '[Jellyfin]\nServerUrl=http://example.test:8096/web/\n', 'utf8');
    fs.writeFileSync(unrelatedPath, 'keep me', 'utf8');

    const installed = spawnSync('pwsh', [
      '-NoProfile',
      '-File',
      path.join(root, 'install.ps1'),
      '-PotPlayerPath',
      sandbox
    ], { encoding: 'utf8' });

    assert.equal(installed.status, 0, `install failed: ${installed.stdout}\n${installed.stderr}`);
    for (const file of expectedFiles) {
      assert.equal(fs.existsSync(path.join(extensionDir, file)), true, `${file} was not installed`);
    }
    assert.equal(fs.readFileSync(configPath, 'utf8'), '[Jellyfin]\nServerUrl=http://example.test:8096/web/\n');
    assert.equal(fs.readFileSync(unrelatedPath, 'utf8'), 'keep me');

    const uninstalled = spawnSync('pwsh', [
      '-NoProfile',
      '-File',
      path.join(root, 'uninstall.ps1'),
      '-PotPlayerPath',
      sandbox
    ], { encoding: 'utf8' });

    assert.equal(uninstalled.status, 0, `uninstall failed: ${uninstalled.stdout}\n${uninstalled.stderr}`);
    for (const file of expectedFiles) {
      assert.equal(fs.existsSync(path.join(extensionDir, file)), false, `${file} was not removed`);
    }
    assert.equal(fs.readFileSync(unrelatedPath, 'utf8'), 'keep me');
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
