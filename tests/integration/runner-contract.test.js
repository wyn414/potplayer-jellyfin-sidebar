'use strict';

// Source-contract checks for the manual runner. The script is never executed
// here: these tests pin the safety invariants that cannot be exercised without
// launching PotPlayer or writing the real HKCU key.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const runner = fs.readFileSync(path.join(__dirname, 'run-potplayer-integration.ps1'), 'utf8');
const serverTest = fs.readFileSync(path.join(__dirname, 'mock-server.test.js'), 'utf8');

test('registry restore writes the exact kind and refuses snapshots it cannot preserve', () => {
  assert.ok(runner.includes('Kind  = $Key.GetValueKind($name)'), 'raw value kind must be snapshotted');
  assert.ok(
    runner.includes('$Key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)'),
    'raw value data must be snapshotted without expansion'
  );
  assert.ok(runner.includes('function Assert-RegistrySnapshotRestorable'), 'preflight guard must exist');
  assert.ok(runner.includes('$supportedKinds = @('), 'supported kinds must be enumerated');
  assert.ok(runner.includes('if ($entry.Value.Kind -notin $supportedKinds)'), 'unsupported kinds must be rejected');
  assert.ok(
    runner.includes('$Key.SetValue($entry.Key, $entry.Value.Value, $entry.Value.Kind)'),
    'restore must pass the original kind verbatim'
  );
  assert.ok(
    !runner.includes('$kind = [Microsoft.Win32.RegistryValueKind]::String'),
    'no None/Unknown-to-String downgrade is allowed'
  );

  const snapshotAt = runner.indexOf('$registryBackup = Backup-JellyfinRegistryState');
  const preflightAt = runner.indexOf('Assert-RegistrySnapshotRestorable -Backup $registryBackup');
  const enableAt = runner.indexOf('Enable-JellyfinPlaybackStatistics');
  assert.ok(snapshotAt >= 0 && preflightAt > snapshotAt && enableAt > preflightAt,
    'snapshot, preflight and enable must happen in that order');
});

test('process signaling is identity-checked and exited PIDs are pruned', () => {
  assert.ok(runner.includes('function Get-ProcessIdentity'), 'PID+start+path identity must be captured');
  assert.ok(runner.includes('$entry.CreationDate.ToUniversalTime().Ticks'), 'start time must be part of identity');
  assert.ok(runner.includes('function Test-ProcessIdentity'), 'identity must be re-checked before signaling');
  assert.ok(
    runner.includes('[string]::Equals($current.Path, $Expected.Path, [System.StringComparison]::OrdinalIgnoreCase)'),
    'executable path must be compared case-insensitively'
  );
  assert.ok(runner.includes('function Stop-IdentifiedProcess'), 'all stops must go through the guarded helper');
  assert.ok(runner.includes('if (-not (Test-ProcessIdentity -ProcessId $ProcessId -Expected $Expected))'));
  assert.ok(runner.includes('function Remove-ProcessIdentity'), 'exited IDs must be removable');
  assert.ok(runner.includes('Remove-ProcessIdentity -Store $script:MockProcesses'));
  assert.ok(runner.includes('Remove-ProcessIdentity -Store $script:TrackedProcesses'));
  assert.ok(runner.includes('Get-DescendantIdentities -RootIds $verifiedRoots'), 'descendants must be identity-based too');

  assert.ok(!runner.includes('HashSet[int]'), 'bare PID sets are forbidden');
  assert.ok(!runner.includes('$script:TrackedProcessIds'), 'old bare tracked PID set is gone');
  assert.ok(!runner.includes('$script:MockProcessIds'), 'old bare mock PID set is gone');

  const stopFunction = runner.slice(
    runner.indexOf('function Stop-TrackedProcesses'),
    runner.indexOf('# Exact registry backup / restore.')
  );
  assert.ok(stopFunction.length > 0, 'Stop-TrackedProcesses must be found');
  const snapshotLoops = stopFunction.match(/\$script:TrackedProcesses\.Clone\(\)\.GetEnumerator\(\)/g) || [];
  assert.equal(snapshotLoops.length, 2, 'both pruning loops must enumerate a snapshot');
  assert.ok(
    !stopFunction.includes('$script:TrackedProcesses.GetEnumerator()'),
    'cleanup must never enumerate the live hashtable while removing entries'
  );
});

test('the no-PotPlayer gate is repeated immediately before registry enable', () => {
  const gateCalls = (runner.match(/Get-PotPlayerProcesses/g) || []).length;
  assert.ok(gateCalls >= 4, `expected at least four gates, found ${gateCalls}`);

  const setupGate = runner.indexOf('Refusing to run: PotPlayer is already running.');
  const enableGate = runner.indexOf('Refusing to enable: a PotPlayer process appeared during setup.');
  const snapshot = runner.indexOf('$registryBackup = Backup-JellyfinRegistryState');
  const enable = runner.indexOf('Enable-JellyfinPlaybackStatistics');
  const scenarioFunction = runner.indexOf('function Invoke-PlaybackScenario');
  const scenarioGate = runner.indexOf('Refusing to launch: an unmanaged PotPlayer process is running.');

  assert.ok(setupGate >= 0 && enableGate > setupGate, 'late gate must follow the initial gate');
  assert.ok(enableGate < snapshot, 'late gate must precede the registry snapshot');
  assert.ok(enable > snapshot, 'enable must follow the snapshot');
  assert.ok(
    scenarioFunction >= 0 && scenarioGate > scenarioFunction,
    'each scenario must re-check inside the scenario function'
  );
});

test('local roots are redacted case-insensitively and assertion messages are generic', () => {
  assert.ok(runner.includes('$script:LocalRoots'), 'all supplied/derived roots must be registered');
  assert.ok(runner.includes('function Add-LocalRoot'));
  assert.ok(runner.includes('Add-LocalRoot $root'), 'initial roots include supplied path and script directory');
  assert.ok(runner.includes('Add-LocalRoot $tempRoot'));
  assert.ok(runner.includes('Add-LocalRoot $playParseDir'));
  assert.ok(runner.includes('Add-LocalRoot $statisticsDir'));
  assert.ok(runner.includes('Add-LocalRoot $nodeExe'));
  assert.ok(runner.includes('$text = $text -replace [regex]::Escape($root),'), '-replace is case-insensitive');
  assert.ok(!runner.includes('$text.Replace($root,'), 'old case-sensitive local path replacement is gone');
  assert.ok(runner.includes('ConvertTo-SafeText $required'), 'required-path assertions must be redacted');

  assert.ok(serverTest.includes('redacted record leaked forbidden value #'), 'failure message must be generic');
  assert.ok(!serverTest.includes('${needle}'), 'failure message must not interpolate the forbidden value');
  assert.ok(!serverTest.includes('redacted record leaked:'), 'old leaking message is gone');
});

test('runner checks the 10s throttle and requires DirectPlay on Playing/Progress', () => {
  assert.ok(runner.includes('$firstGap -ge 9000 -and $firstGap -le 12000'), 'first Progress window must be checked');
  assert.ok(runner.includes('$gap -ge 9000'), 'later Progress intervals must be checked');
  assert.ok(runner.includes("[DateTimeOffset]::Parse($playing[0].timestamp)"), 'timestamps drive the throttle check');
  assert.ok(runner.includes("if ($record.event -eq 'Stopped')"), 'only Stopped may omit PlayMethod');
  assert.ok(runner.includes("Assert-Condition ($record.PlayMethod -eq 'DirectPlay')"), 'DirectPlay must be explicit');
});

test('runner exempts only the final completion flush from the progress gap rule', () => {
  assert.ok(runner.includes('$progressEntries'), 'Progress records must be put in time order');
  assert.ok(runner.includes('$finalFlushIndex'), 'the completion flush must be identified by index');
  assert.ok(runner.includes('-le 10000000'), 'the flush is the last Progress within 1s of the duration');
  assert.ok(
    runner.includes('if ($index -eq $finalFlushIndex) { continue }'),
    'only the completion flush gap may be skipped'
  );
  assert.ok(runner.includes('a completion Progress at the full runtime must precede Stopped'));
  assert.ok(runner.includes('$finalFlushMs -le $stoppedMs'), 'the flush must be recorded before Stopped');

  const firstGap = runner.indexOf('$firstGap -ge 9000');
  const exemption = runner.indexOf('if ($index -eq $finalFlushIndex)');
  assert.ok(firstGap >= 0 && exemption > firstGap, 'the first Progress is never exempt from the 10s window');
});
