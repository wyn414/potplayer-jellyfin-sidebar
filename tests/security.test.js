'use strict';

// Release security contract for the public repository: version alignment,
// log/status redaction, absence of machine-local identifiers and the
// WebView-only gate. Assertions are source contracts (call shapes and
// literals) so they survive harmless refactors but still fail on a real leak.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(ROOT, relativePath), 'utf8');

const PACKAGE = JSON.parse(read('package.json'));
const MEDIA_PARSE = read('src/MediaPlayParse - Jellyfin.as');
const STATISTICS = read('src/PlaybackStatistics - Jellyfin.as');
const BRIDGE = read('src/Jellyfin_BroadcastListScript.js');

const EXTENSIONS = [
  ['MediaPlayParse - Jellyfin.as', MEDIA_PARSE],
  ['PlaybackStatistics - Jellyfin.as', STATISTICS]
];

// PotPlayer shows GetVersion() in F5 -> Extensions, the same screen the README
// troubleshooting section points users to, so it must match package.json.
function extensionVersion(source) {
  const match = source.match(/string GetVersion\(\)\s*\{\s*return\s+"([^"]+)"\s*;\s*\}/);
  return match ? match[1] : null;
}

test('package.json and both extensions advertise the v2 release version', () => {
  assert.equal(PACKAGE.version, '0.2.0');
  for (const [sourceName, source] of EXTENSIONS) {
    assert.equal(extensionVersion(source), PACKAGE.version, `${sourceName} GetVersion() must match package.json`);
  }
});

// AngelScript console calls: inspect the full argument list of every logging
// call, including camelCase identifiers and text after a `;` inside a string.
const CONSOLE_CALLS = /(?:HostPrintUTF8|HostPrintUTF16|HostPrint|HostLog|HostTrace|HostDebug|OutputDebugString|WriteLine|print|echo)\s*\(/gi;

// Identifiers that must never reach a log: URLs, tokens and per-playback
// context. Matching is per word so camelCase/snake_case spellings such as
// `playbackUrl`, `apiToken`, `jellyfinSessionId`, `deviceIdValue` and
// `mediaFilePath` are all recognised.
const SENSITIVE_WORDS = new Set([
  'url', 'uri', 'apikey', 'api', 'token', 'auth', 'secret', 'password',
  'item', 'itemid', 'session', 'sessionid', 'playback', 'playbacksessionid',
  'media', 'mediasource', 'mediasourceid', 'device', 'deviceid',
  'file', 'filename', 'filepath', 'path', 'query', 'header', 'headers',
  'server', 'serverurl', 'baseurl', 'stream', 'user', 'userid', 'username'
]);

// Read a full call's argument list by balancing parentheses while skipping
// string literals, so `HostLog("a; b " + token);` is inspected to the end.
function callArguments(source, openIndex) {
  let depth = 0;
  let quote = '';
  for (let i = openIndex; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex + 1, i);
    }
  }
  return source.slice(openIndex + 1);
}

// Leave the code shape intact but drop literal text, which cannot carry a
// runtime value and would otherwise trip the word list on UI copy.
function stripStringLiterals(expression) {
  let result = '';
  let quote = '';
  for (let i = 0; i < expression.length; i += 1) {
    const char = expression[i];
    if (quote) {
      if (char === '\\') i += 1;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      result += ' ';
      continue;
    }
    result += char;
  }
  return result;
}

function sensitiveIdentifiers(expression) {
  const code = stripStringLiterals(expression);
  const hits = [];
  for (const identifier of code.match(/[A-Za-z_][A-Za-z0-9_]*/g) || []) {
    const words = identifier
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[^A-Za-z0-9]+/)
      .filter(Boolean);
    const normalized = identifier.toLowerCase();
    if (SENSITIVE_WORDS.has(normalized) || words.some((word) => SENSITIVE_WORDS.has(word.toLowerCase()))) {
      hits.push(identifier);
    }
  }
  return hits;
}

function logLeaks(source) {
  const leaks = [];
  for (const match of source.matchAll(CONSOLE_CALLS)) {
    const openIndex = match.index + match[0].length - 1;
    const hits = sensitiveIdentifiers(callArguments(source, openIndex));
    if (hits.length > 0) leaks.push(`${match[0].trim()} ${hits.join(', ')}`);
  }
  return leaks;
}

const STATUS_LOG_SAMPLE = String.raw`HostPrintUTF8("Jellyfin " + eventName + " status " + formatInt(status) + "\n");`;
const LEAK_SAMPLES = [
  String.raw`HostPrintUTF8("url=" + playbackUrl + "\n");`,
  'HostLog(apiToken);',
  String.raw`HostLog("progress; " + jellyfinSessionId);`,
  'HostPrint("device " + deviceIdValue);',
  'HostTrace(mediaFilePath);',
  `HostPrintUTF8("${'x'.repeat(320)}" + token);`
];

test('AngelScript logs never include a raw URL, token or playback context', () => {
  for (const [sourceName, source] of EXTENSIONS) {
    const leaks = logLeaks(source);
    assert.deepEqual(leaks, [], `${sourceName} logs a URL/token/context value: ${leaks.join(' | ').trim()}`);
  }

  // The statistics reporter logs exactly one thing: the derived event label and
  // the HTTP status code, both of which are redacted-by-construction.
  const statusLog = STATISTICS.match(/HostPrintUTF8\(([\s\S]*?)\);/);
  assert.ok(statusLog, 'PlaybackStatistics must log its HTTP status');
  assert.match(statusLog[1], /eventName/);
  assert.match(statusLog[1], /formatInt\(status\)/);
  assert.deepEqual(sensitiveIdentifiers(statusLog[1]), []);
  assert.match(STATISTICS, /LogStatus\(eventName, status\)/);
});

test('the log scanner detects camelCase and full-statement leaks', () => {
  for (const sample of LEAK_SAMPLES) {
    assert.ok(logLeaks(sample).length > 0, `log scanner missed a leak in: ${sample}`);
  }
  assert.deepEqual(logLeaks(STATUS_LOG_SAMPLE), [], 'the benign status log must stay clean');
});

test('JavaScript status messages never surface caught error details', () => {
  assert.doesNotMatch(BRIDGE, /\berror\s*\.\s*(?:message|stack)\b/);
  assert.doesNotMatch(BRIDGE, /\b(?:err|exception)\s*\.\s*(?:message|stack)\b/);
  assert.doesNotMatch(BRIDGE, /\$\{\s*(?:error|err|exception)\b/);
  assert.doesNotMatch(BRIDGE, /reportStatus\s*\([^)]*(?:\+|\bString\s*\()/);

  const calls = [...BRIDGE.matchAll(/reportStatus\(([^)]*)\)/g)].map((match) => match[1].trim());
  assert.ok(calls.length >= 4, 'expected the bridge to report status to the user');
  for (const argument of calls) {
    assert.match(
      argument,
      /^'(?:[^'\\]|\\.)*'$|^"(?:[^"\\]|\\.)*"$/,
      `status messages must stay static strings, got: ${argument}`
    );
  }
});

// A contributor whose account name happens to be a container word must not
// break the suite; only a real profile path is a leak.
const PLACEHOLDER_USERNAMES = new Set([
  'test', 'build', 'media', 'admin', 'administrator', 'user', 'guest', 'default',
  'public', 'runner', 'videos', 'video', 'home', 'temp', 'ci', 'dev', 'example'
]);

function localUserName() {
  try {
    return String(os.userInfo().username || '');
  } catch {
    return '';
  }
}

// Match the username only where it denotes a profile directory, never in prose
// or source code that merely mentions the word.
function usernameLeak(text, userName) {
  const name = String(userName || '');
  if (name.length < 3) return false;
  if (PLACEHOLDER_USERNAMES.has(name.toLowerCase())) return false;

  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const windowsProfile = new RegExp(`(?:Users|Documents and Settings)[\\\\/]${escaped}(?![A-Za-z0-9._-])`, 'i');
  const posixProfile = new RegExp(`/(?:home|Users)/${escaped}(?![A-Za-z0-9._-])`, 'i');
  return windowsProfile.test(text) || posixProfile.test(text);
}

const SCANNED_FILES = [
  'package.json',
  'README.md',
  'install.ps1',
  'uninstall.ps1',
  'src/MediaPlayParse - Jellyfin.as',
  'src/PlaybackStatistics - Jellyfin.as',
  'src/Jellyfin_BroadcastListScript.js',
  'src/PlaybackStatisticsRegistry.ps1',
  'src/Jellyfin.ini',
  ...fs.readdirSync(path.join(ROOT, 'tests'))
    .filter((name) => name.endsWith('.test.js'))
    .map((name) => `tests/${name}`),
  ...fs.readdirSync(path.join(ROOT, 'tests', 'integration'))
    .filter((name) => /\.(?:js|ps1|md)$/.test(name))
    .map((name) => `tests/integration/${name}`)
];

test('public sources carry no local username or personal media-library path', () => {
  const userName = localUserName();
  for (const file of SCANNED_FILES) {
    const text = read(file);
    assert.equal(usernameLeak(text, userName), false, `${file} contains a profile path with the machine's username`);
    assert.doesNotMatch(
      text,
      /[A-Za-z]:\\{1,2}Users\\{1,2}(?!<)[^\\/\s"'`]+/i,
      `${file} contains a user-profile path`
    );
    assert.doesNotMatch(
      text,
      /[A-Za-z]:[\\/](?:Media|Movies|TV|Shows|Videos|Library)[\\/]/i,
      `${file} contains a personal media-library path`
    );
  }
});

test('the username scan flags real profile paths but not common words', () => {
  const contributor = 'zzqcontributor';
  const windowsProfile = ['C:', 'Users', contributor, 'Videos'].join('\\');
  const posixHome = ['/home', contributor, 'videos'].join('/');

  assert.equal(usernameLeak(windowsProfile, contributor), true, 'must flag a Windows profile path');
  assert.equal(usernameLeak(posixHome, contributor), true, 'must flag a POSIX home path');
  assert.equal(usernameLeak(`a sentence about ${contributor} in prose`, contributor), false, 'prose is not a path leak');
  assert.equal(usernameLeak('test build media admin', 'test'), false, 'common container usernames must not fail the suite');
});

test('the browser bridge only bootstraps inside the PotPlayer WebView2 host', () => {
  assert.match(
    BRIDGE,
    /if \(typeof document[\s\S]{0,240}host\.chrome\.webview\)\s*\{\s*install\(\{ document, location \}\);/,
    'install() must stay behind the chrome.webview guard'
  );
  assert.match(
    BRIDGE,
    /if \(!webview \|\| typeof webview\.postMessage !== 'function'\) \{[\s\S]{0,120}throw new Error\('PotPlayer WebView bridge is unavailable'\)/,
    'a missing WebView bridge must fail closed'
  );
  assert.doesNotMatch(BRIDGE, /window\.open\s*\(/, 'the bridge must never fall back to an external browser');
});
