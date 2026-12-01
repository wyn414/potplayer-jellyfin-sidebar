const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '../src/MediaPlayParse - Jellyfin.as'),
  'utf8'
);

const STATISTICS_PATH = path.join(__dirname, '../src/PlaybackStatistics - Jellyfin.as');
const STATISTICS_SOURCE = fs.existsSync(STATISTICS_PATH)
  ? fs.readFileSync(STATISTICS_PATH, 'utf8')
  : '';

const ENTRY_POINTS = [
  'string NormalizeJellyfinApiBaseUrl(string webUrl)',
  'string ExtractJellyfinItemId(const string &in path)',
  'string GetJellyfinQueryParam(const string &in path, const string &in name)',
  'bool PlayitemCheck(const string &in path)',
  'string PlayitemParse(const string &in path, dictionary &MetaData, array<dictionary> &QualityList)'
];

const SIDEBAR_ENTRY_POINTS = [
  'string NormalizeJellyfinWebUrl(string url)',
  'string ReadJellyfinBroadcastScript()',
  'void OnInitialize()',
  'string GetTitle()',
  'string GetVersion()',
  'string GetDesc()',
  'string GetBroadcastListUrl()',
  'string GetBroadcastListScript()'
];

// Extract a function body by brace matching so ordering assertions stay inside
// the function even if signatures or formatting change later.
function functionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `missing entry point: ${signature}`);
  const open = source.indexOf('{', start);
  assert.notEqual(open, -1, `missing body for: ${signature}`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }
  assert.fail(`unbalanced body for: ${signature}`);
}

test('MediaPlayParse keeps the v1 sidebar and broadcast entry points', () => {
  for (const signature of SIDEBAR_ENTRY_POINTS) {
    assert.ok(SOURCE.includes(signature), `missing preserved entry point: ${signature}`);
  }
  assert.match(SOURCE, /config\.Open\(folder \+ "Jellyfin\.ini"\)/);
  assert.match(SOURCE, /"ServerUrl"/);
  assert.match(SOURCE, /return jellyfinServerUrl;/);
  assert.match(SOURCE, /return jellyfinBroadcastScript;/);
});

test('MediaPlayParse declares the direct-play parser entry points', () => {
  for (const signature of ENTRY_POINTS) {
    assert.ok(SOURCE.includes(signature), `missing parser entry point: ${signature}`);
  }
});

test('NormalizeJellyfinApiBaseUrl removes the normalized /web/ suffix', () => {
  const body = functionBody(SOURCE, ENTRY_POINTS[0]);
  assert.match(body, /Right\(4\)\s*==\s*"\/web"/);
  assert.match(body, /Left\(webUrl\.length\(\)\s*-\s*4\)/);
  assert.match(body, /Right\(1\)\s*==\s*"\/"/);
  assert.match(body, /"http:\/\/127\.0\.0\.1:8096"/);
});

test('ExtractJellyfinItemId reads the id between /Videos/ and /stream', () => {
  const body = functionBody(SOURCE, ENTRY_POINTS[1]);
  assert.match(body, /"\/Videos\/"/);
  assert.match(body, /"\/stream"/);
  assert.match(body, /substr\(/);
  assert.match(body, /return "";/);
});

test('GetJellyfinQueryParam parses name=value pairs from the query string', () => {
  const body = functionBody(SOURCE, ENTRY_POINTS[2]);
  assert.match(body, /find\("\?"\)/);
  assert.match(body, /find\("&"/);
  assert.match(body, /find\("="/);
  assert.match(body, /key == name/);
});

test('PlayitemCheck restricts matches to the configured API base stream path', () => {
  const body = functionBody(SOURCE, ENTRY_POINTS[3]);
  assert.match(body, /NormalizeJellyfinApiBaseUrl\(jellyfinServerUrl\)/);
  assert.match(body, /"\/Videos\/"/);
  assert.match(body, /ExtractJellyfinItemId\(path\)/);
  assert.match(body, /return false;/);
  assert.match(body, /return true;/);
});

test('PlayitemParse writes vid/webUrl/seek metadata and returns the original path', () => {
  const body = functionBody(SOURCE, ENTRY_POINTS[4]);

  assert.match(body, /ExtractJellyfinItemId\(path\)/);
  assert.match(body, /PlayitemCheck\(path\)/);
  assert.match(body, /MetaData\["vid"\]\s*=\s*"jellyfin\|" \+ itemId/);
  assert.match(body, /MetaData\["webUrl"\]\s*=\s*jellyfinServerUrl/);

  const seekRead = body.indexOf('GetJellyfinQueryParam(path, "jfSeek")');
  const guard = body.indexOf('if (seekSeconds > 0)');
  const seekWrite = body.indexOf('MetaData["seek"]');
  assert.notEqual(seekRead, -1, 'PlayitemParse must read jfSeek');
  assert.notEqual(guard, -1, 'PlayitemParse must guard seek with > 0');
  assert.notEqual(seekWrite, -1, 'PlayitemParse must write MetaData["seek"]');
  assert.ok(guard > seekRead, 'seek guard must follow the jfSeek read');
  assert.ok(seekWrite > guard, 'MetaData["seek"] must be written inside the > 0 guard');
  assert.equal(body.lastIndexOf('MetaData["seek"]'), seekWrite, 'seek must be written once');

  // PotPlayer's Extension/api.txt defines seek as int: assign the integer
  // directly, never a string or a string-concatenation expression.
  assert.match(body, /MetaData\["seek"\]\s*=\s*seekSeconds\s*;/, 'seek must be assigned as an int');
  assert.doesNotMatch(body, /MetaData\["seek"\]\s*=\s*["']/, 'seek must not be assigned a string');
  assert.doesNotMatch(body, /MetaData\["seek"\]\s*=[^;\n]*\+/, 'seek must not be string-concatenated');

  assert.match(body, /return path;/);
});

test('PlayitemParse fails closed on a non-Jellyfin path', () => {
  const body = functionBody(SOURCE, ENTRY_POINTS[4]);
  assert.match(body, /itemId\.length\(\) == 0/);
  assert.match(body, /!PlayitemCheck\(path\)/);
  assert.match(body, /return "";/);
});

test('the parser never logs the full path, URL, or token', () => {
  const logCall = /(?:HostLog|HostTrace|HostPrint|HostDebug|OutputDebugString|WriteLine|print|echo|Log)\s*\([^;\n]*\b(?:path|url|ApiKey|token)\b/i;
  const unsafeAssignment = /\b(?:jellyfinScriptError|status|message)\b[^;\n]*=[^;\n]*\b(?:path|ApiKey|token)\b/i;
  for (const line of SOURCE.split(/\r?\n/)) {
    assert.doesNotMatch(line, logCall, `line logs a full path/URL/token: ${line}`);
    assert.doesNotMatch(line, unsafeAssignment, `line leaks a path/token into a status: ${line}`);
  }
});

const PLAYBACK_ENTRY_POINTS = [
  'string GetTitle()',
  'string GetVersion()',
  'string GetDesc()',
  'void PlaybackOpen(const string &in file)',
  'void PlaybackStart(const string &in file, int totalDurationMs)',
  'void PlaybackTime(const string &in file, int totalDurationMs, int positionMs)',
  'void PlaybackPause(const string &in file)',
  'void PlaybackResume(const string &in file)',
  'void PlaybackComplete(const string &in file)',
  'void PlaybackClose(const string &in file)'
];

const PLAYBACK_HELPERS = [
  'bool ParseJellyfinContext(const string &in file)',
  'string GetQueryParameter(const string &in url, const string &in name)',
  'string JsonEscape(const string &in value)',
  'bool PostPlaybackJson(const string &in endpoint, const string &in json)',
  'void ReportStart(int totalDurationMs)',
  'bool ReportProgress(int positionMs, bool paused, bool force)',
  'void ReportStop(int positionMs)',
  'void ResetContext()'
];

const PLAYING_BUILDER = 'string BuildPlayingJson(int positionMs, bool isPaused)';
const STOPPED_BUILDER = 'string BuildStoppedJson(int positionMs)';

test('PlaybackStatistics declares the metadata and seven callback entry points', () => {
  for (const signature of PLAYBACK_ENTRY_POINTS) {
    assert.ok(STATISTICS_SOURCE.includes(signature), `missing entry point: ${signature}`);
    assert.ok(functionBody(STATISTICS_SOURCE, signature).length > 0, `empty body: ${signature}`);
  }
});

test('PlaybackStatistics declares the parsing, reporting and reset helpers', () => {
  for (const signature of PLAYBACK_HELPERS) {
    assert.ok(STATISTICS_SOURCE.includes(signature), `missing helper: ${signature}`);
  }
});

test('PlaybackStart/PlaybackTime use milliseconds and PositionTicks is int64(ms) * 10000', () => {
  const startBody = functionBody(STATISTICS_SOURCE, PLAYBACK_ENTRY_POINTS[4]);
  const timeBody = functionBody(STATISTICS_SOURCE, PLAYBACK_ENTRY_POINTS[5]);

  assert.match(startBody, /ReportStart\(totalMs\)/);

  // Seek detection must compare each sample with the previous sample, never
  // with the last reported position: at 1x the per-second delta is ~1000 ms
  // and must not be mistaken for a >5s seek.
  assert.match(timeBody, /int seekDistance = positionMs - lastSamplePositionMs;/);
  assert.match(timeBody, /if \(seekDistance < 0\) seekDistance = -seekDistance;/);
  assert.match(timeBody, /lastSamplePositionMs = positionMs;/);
  assert.match(timeBody, /ReportProgress\(positionMs,\s*isPaused,\s*seekDistance > 5000\)/);
  assert.ok(
    timeBody.indexOf('int seekDistance = positionMs - lastSamplePositionMs;')
      < timeBody.indexOf('lastSamplePositionMs = positionMs;'),
    'the sample distance must be computed before the sample is advanced'
  );
  assert.doesNotMatch(timeBody, /lastReportedPositionMs/);

  assert.match(STATISTICS_SOURCE, /formatInt\(int64\(positionMs\) \* 10000\)/);
});

test('PlaybackStatistics builds the Playing/Progress and Stopped JSON contracts per builder', () => {
  // AngelScript string literals escape their inner quotes, so the source text
  // contains \"Field\" rather than "Field".
  const playingBody = functionBody(STATISTICS_SOURCE, PLAYING_BUILDER);
  const stoppedBody = functionBody(STATISTICS_SOURCE, STOPPED_BUILDER);
  const commonFields = [
    String.raw`\"ItemId\"`,
    String.raw`\"SessionId\"`,
    String.raw`\"MediaSourceId\"`,
    String.raw`\"PositionTicks\"`,
    String.raw`\"PlaySessionId\"`
  ];
  const playingFields = [
    String.raw`\"CanSeek\":true`,
    String.raw`\"IsPaused\"`,
    String.raw`\"PlayMethod\":\"DirectPlay\"`,
    String.raw`\"RepeatMode\":\"RepeatNone\"`,
    String.raw`\"PlaybackOrder\":\"Default\"`
  ];
  for (const field of commonFields) {
    assert.ok(playingBody.includes(field), `Playing/Progress builder missing: ${field}`);
    assert.ok(stoppedBody.includes(field), `Stopped builder missing: ${field}`);
  }
  for (const field of playingFields) {
    assert.ok(playingBody.includes(field), `Playing/Progress builder missing: ${field}`);
    assert.doesNotMatch(stoppedBody, new RegExp(field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `Stopped builder must not contain: ${field}`);
  }
  assert.ok(stoppedBody.includes(String.raw`\"Failed\":false`), 'Stopped builder missing Failed=false');
  assert.doesNotMatch(playingBody, /\\"Failed\\"/);

  for (const body of [playingBody, stoppedBody]) {
    assert.match(body, /formatInt\(int64\(positionMs\) \* 10000\)/);
    assert.match(body, /JsonEscape\(itemId\)/);
    assert.match(body, /JsonEscape\(sessionId\)/);
    assert.match(body, /JsonEscape\(playSessionId\)/);
    assert.match(body, /JsonEscape\(mediaSourceId\)/);
  }
});

test('PlaybackStatistics posts to the three sessions endpoints with the required headers', () => {
  const body = functionBody(STATISTICS_SOURCE, PLAYBACK_HELPERS[3]);
  for (const endpoint of ['"/Sessions/Playing"', '"/Sessions/Playing/Progress"', '"/Sessions/Playing/Stopped"']) {
    assert.ok(STATISTICS_SOURCE.includes(endpoint), `missing endpoint: ${endpoint}`);
  }
  assert.match(body, /"Content-Type: application\/json\\r\\n"/);
  assert.match(body, /Authorization: MediaBrowser Client=/);
  assert.match(body, /DeviceId=\\"" \+ HostUrlEncode\(deviceId\)/);
  assert.match(body, /Token=\\"" \+ HostUrlEncode\(token\)/);
  assert.doesNotMatch(body, /X-Emby-(?:Token|Device-Id|Client)/);
  assert.match(body, /HttpClient\s+\w+\s*;/);
  assert.match(body, /\.Open\([^;\n]*,\s*true\)\s*;/);
  assert.ok(body.indexOf('HostIncTimeOut(5000)') >= 0, 'HTTP call must extend the script timeout');
  assert.ok(body.indexOf('HostIncTimeOut(5000)') < body.indexOf('.Open('));
});

test('PlaybackStatistics parses item id and API base from a direct-play URL', () => {
  const contextBody = functionBody(STATISTICS_SOURCE, PLAYBACK_HELPERS[0]);
  const queryBody = functionBody(STATISTICS_SOURCE, PLAYBACK_HELPERS[1]);

  assert.match(contextBody, /file\.find\("\/Videos\/"\)/);
  assert.match(contextBody, /file\.find\("\/stream"/);
  assert.match(contextBody, /file\.substr\(0, videos\)/);
  assert.match(contextBody, /apiBase = parsedApiBase/);
  assert.match(contextBody, /substr\(/);
  for (const name of ['ApiKey', 'PlaySessionId', 'mediaSourceId', 'jfDeviceId', 'jfSession']) {
    assert.ok(contextBody.includes(`GetQueryParameter(file, "${name}")`), `missing context query: ${name}`);
  }
  // MakeLower() returns a new string: the result must be assigned back.
  assert.match(queryBody, /wanted = wanted\.MakeLower\(\);/);
  assert.match(queryBody, /key = key\.MakeLower\(\);/);
  assert.match(queryBody, /key == wanted/);
  assert.match(queryBody, /HostUrlDecode\(/);

  // A new direct-play link resets all session state, including every identity
  // field, so stale auth/stop/pause/timing state cannot leak into a new play.
  for (const identity of [
    'itemId != parsedItemId',
    'sessionId != parsedSessionId',
    'playSessionId != parsedPlaySessionId',
    'mediaSourceId != parsedMediaSourceId',
    'deviceId != parsedDeviceId',
    'apiBase != parsedApiBase'
  ]) {
    assert.ok(contextBody.includes(identity), `identity comparison missing: ${identity}`);
  }
  assert.match(contextBody, /ResetContext\(\);/);
});

test('PlaybackStatistics gates progress on elapsed time, retries and forces only', () => {
  const progressBody = functionBody(STATISTICS_SOURCE, PLAYBACK_HELPERS[5]);
  const startReportBody = functionBody(STATISTICS_SOURCE, PLAYBACK_HELPERS[4]);
  const postBody = functionBody(STATISTICS_SOURCE, PLAYBACK_HELPERS[3]);
  const resetBody = functionBody(STATISTICS_SOURCE, PLAYBACK_HELPERS[7]);
  const playbackTimeBody = functionBody(STATISTICS_SOURCE, PLAYBACK_ENTRY_POINTS[5]);
  assert.match(STATISTICS_SOURCE, /uint lastReportTick = 0;/);
  assert.match(STATISTICS_SOURCE, /int lastSamplePositionMs = 0;/);
  assert.match(resetBody, /lastSamplePositionMs = 0;/);
  assert.match(progressBody, /uint elapsed = HostGetTickCount\(\) - lastReportTick;/);
  assert.match(progressBody, /elapsed < 10000/);
  assert.match(progressBody, /if \(!force && !retryPending && elapsed < 10000 && paused == lastReportedPaused\) return false;/);
  assert.doesNotMatch(progressBody, /delta <= 5000/, 'normal playback deltas must not bypass the throttle');
  assert.match(postBody, /status == 401 \|\| status == 403/);
  assert.match(postBody, /status >= 200 && status < 300/);

  // A successful Playing opens the 10s throttle window and seeds the sample
  // baseline from the resume offset; there is no first-Progress exemption.
  assert.match(startReportBody, /lastReportTick = HostGetTickCount\(\);/);
  assert.match(startReportBody, /lastSamplePositionMs = resumePositionMs;/);
  assert.doesNotMatch(STATISTICS_SOURCE, /progressReported/);

  // A successful Progress records the reported position/state and clears retry.
  assert.match(progressBody, /lastPositionMs = positionMs;/);
  assert.match(progressBody, /lastReportedPositionMs = positionMs;/);
  assert.match(progressBody, /lastReportedPaused = paused;/);
  assert.match(progressBody, /retryPending = false;/);

  // Pause/Resume report the last known position without forcing a seek.
  assert.match(playbackTimeBody, /lastPositionMs = positionMs;/);
  assert.match(playbackTimeBody, /lastSamplePositionMs = positionMs;/);
  for (const index of [6, 7]) {
    const body = functionBody(STATISTICS_SOURCE, PLAYBACK_ENTRY_POINTS[index]);
    assert.match(body, /ReportProgress\(lastPositionMs, isPaused, false\)/);
  }

  // Any transient failure stays retryable on the next callback; only a
  // successful Progress clears the retry flag.
  assert.match(STATISTICS_SOURCE, /bool retryPending = false;/);
  assert.match(resetBody, /retryPending = false;/);
  assert.match(postBody, /if \(!success\)/);
  assert.match(postBody, /retryPending = true;/);
  assert.match(progressBody, /retryPending = false;/);

  for (const signature of PLAYBACK_ENTRY_POINTS.slice(3)) {
    assert.match(functionBody(STATISTICS_SOURCE, signature), /ParseJellyfinContext\(file\)/);
  }
});

test('PlaybackComplete flushes the full runtime before Stopped and stays idempotent', () => {
  const completeBody = functionBody(STATISTICS_SOURCE, PLAYBACK_ENTRY_POINTS[8]);
  const closeBody = functionBody(STATISTICS_SOURCE, PLAYBACK_ENTRY_POINTS[9]);

  assert.match(completeBody, /if \(stopReported\) return;/);
  assert.match(completeBody, /isPaused = false;/);
  const flush = completeBody.indexOf('ReportProgress(totalMs, false, true)');
  const lastPosition = completeBody.indexOf('lastPositionMs = totalMs;');
  const stop = completeBody.indexOf('ReportStop(lastPositionMs)');
  assert.ok(flush >= 0, 'Complete must force a final full-runtime Progress');
  assert.ok(lastPosition > flush, 'Complete must pin lastPositionMs to totalMs after the flush');
  assert.ok(stop > flush, 'the final Progress must precede Stopped');
  assert.match(completeBody, /completionProgressSent = flushed;/);
  assert.match(completeBody, /if \(!flushed && retryPending\)/);

  assert.match(closeBody, /if \(!stopReported\)/);
  const completionCheck = completeBody.match(/if \(([^\n]+)\)\s*\{\s*completionObserved = true;/);
  assert.ok(completionCheck, 'only Complete may confirm end-of-file');
  const allowCompletion = new Function('totalMs', 'lastPositionMs', `return (${completionCheck[1]});`);
  assert.equal(allowCompletion(16000, 15268), true, 'measured PotPlayer final sample');
  assert.equal(allowCompletion(16000, 14999), false, 'an earlier stop must preserve the sample');
  assert.equal(allowCompletion(16000, 16000), true, 'an exact runtime sample still qualifies');
  assert.equal(allowCompletion(800, 0), false, 'no playback position must not count as EOF');
  assert.equal(allowCompletion(0, 42), false, 'zero runtime cannot confirm EOF');
  assert.match(closeBody, /if \(completionObserved && !completionProgressSent\)/);
  assert.match(closeBody, /ReportStop\(lastPositionMs\)/);
  assert.match(closeBody, /ResetContext\(\)/);
});

test('PlaybackStatistics logs only event names and HTTP statuses, never context values', () => {
  const logCall = /(?:HostPrintUTF8|HostPrintUTF16|HostLog|HostTrace|HostPrint|HostDebug|OutputDebugString|WriteLine|print|echo|Log)\s*\([^;\n]*\b(?:file|url|token|apiBase|itemId|mediaSourceId|sessionId|playSessionId|deviceId|ApiKey)\b/i;
  for (const line of STATISTICS_SOURCE.split(/\r?\n/)) {
    assert.doesNotMatch(line, logCall, `line logs sensitive context: ${line}`);
  }
  assert.doesNotMatch(STATISTICS_SOURCE, /HostFileWrite|HostFileOpen|IniFile|FileIO/);
  assert.match(functionBody(STATISTICS_SOURCE, 'void LogStatus(const string &in eventName, int status)'), /eventName \+ " status " \+ formatInt\(status\)/);
});

test('PlaybackStatistics reports jfSeek as the initial Playing position', () => {
  const SEEK_PARSER = 'int ParseJfSeekMs(const string &in value)';
  assert.match(STATISTICS_SOURCE, /int resumePositionMs = 0;/);
  assert.match(functionBody(STATISTICS_SOURCE, PLAYBACK_HELPERS[7]), /resumePositionMs = 0;/);

  const seekBody = functionBody(STATISTICS_SOURCE, SEEK_PARSER);
  assert.match(seekBody, /code < 48 \|\| code > 57/); // digits only
  assert.match(seekBody, /\* 1000/); // seconds -> milliseconds
  assert.match(seekBody, /return 0;/); // absent/invalid -> 0

  const contextBody = functionBody(STATISTICS_SOURCE, PLAYBACK_HELPERS[0]);
  assert.ok(contextBody.includes('GetQueryParameter(file, "jfSeek")'), 'context must read jfSeek');
  assert.match(contextBody, /resumePositionMs = ParseJfSeekMs\(GetQueryParameter\(file, "jfSeek"\)\)/);
  assert.match(contextBody, /if \(!startReported\)/, 'resume position must be set before Start');

  const startReportBody = functionBody(STATISTICS_SOURCE, PLAYBACK_HELPERS[4]);
  assert.match(startReportBody, /BuildPlayingJson\(resumePositionMs, false\)/);
  assert.match(startReportBody, /lastPositionMs = resumePositionMs;/);
  assert.match(startReportBody, /lastReportedPositionMs = resumePositionMs;/);
});
