/*
	Jellyfin playback statistics reporter for PotPlayer.

	Context is taken from the Jellyfin DirectPlay URL handed to the callbacks by
	MediaPlayParse - Jellyfin.as. It is kept in memory only: no token, URL, item
	or server name is ever written to a file or to the debug log.
*/

string apiBase = "";
string itemId = "";
string token = "";
string sessionId = "";
string mediaSourceId = "";
string playSessionId = "";
string deviceId = "";

bool contextActive = false;
bool sessionDisabled = false;
bool startReported = false;
bool stopReported = false;
bool completionObserved = false;
bool completionProgressSent = false;
bool isPaused = false;
bool lastReportedPaused = false;
bool retryPending = false;

int totalMs = 0;
int resumePositionMs = 0;
int lastPositionMs = 0;
int lastReportedPositionMs = 0;
int lastSamplePositionMs = 0;
uint lastReportTick = 0;

string GetTitle()
{
	return "Jellyfin Playback Statistics";
}

string GetVersion()
{
	return "0.2.0";
}

string GetDesc()
{
	return "Reports PotPlayer playback to the configured Jellyfin server";
}

// Manually build a JSON string literal: escape quotes, backslashes and every
// control character, including the ones without a short escape sequence.
string JsonEscape(const string &in value)
{
	string result = "";
	string hex = "0123456789abcdef";

	for (uint i = 0; i < value.length(); i++)
	{
		string ch = value.substr(int(i), 1);

		if (ch == "\\") result += "\\\\";
		else if (ch == "\"") result += "\\\"";
		else if (ch == "\n") result += "\\n";
		else if (ch == "\r") result += "\\r";
		else if (ch == "\t") result += "\\t";
		else if (ch == "\b") result += "\\b";
		else if (ch == "\f") result += "\\f";
		else
		{
			int code = int(value[int(i)]);
			if (code < 0x20)
			{
				result += "\\u00" + hex.substr((code >> 4) & 0x0f, 1) + hex.substr(code & 0x0f, 1);
			}
			else result += ch;
		}
	}

	return result;
}

// Case-insensitive query lookup; values are percent-decoded by the host API.
string GetQueryParameter(const string &in url, const string &in name)
{
	string wanted = name;
	wanted = wanted.MakeLower();

	int query = url.find("?");
	if (query < 0) return "";

	int start = query + 1;
	int len = int(url.length());
	while (start <= len)
	{
		int end = url.find("&", start);
		if (end < 0) end = len;

		int equal = url.find("=", start);
		if (equal > start && equal < end)
		{
			string key = url.substr(start, equal - start);
			key = key.MakeLower();
			if (key == wanted)
			{
				return HostUrlDecode(url.substr(equal + 1, end - equal - 1));
			}
		}

		start = end + 1;
	}

	return "";
}

void LogStatus(const string &in eventName, int status)
{
	HostPrintUTF8("Jellyfin " + eventName + " status " + formatInt(status) + "\n");
}

void ResetContext()
{
	apiBase = "";
	itemId = "";
	token = "";
	sessionId = "";
	mediaSourceId = "";
	playSessionId = "";
	deviceId = "";

	contextActive = false;
	sessionDisabled = false;
	startReported = false;
	stopReported = false;
	completionObserved = false;
	completionProgressSent = false;
	isPaused = false;
	lastReportedPaused = false;
	retryPending = false;

	totalMs = 0;
	resumePositionMs = 0;
	lastPositionMs = 0;
	lastReportedPositionMs = 0;
	lastSamplePositionMs = 0;
	lastReportTick = 0;
}

// jfSeek is a non-negative number of seconds; anything else means no resume.
int ParseJfSeekMs(const string &in value)
{
	if (value.empty()) return 0;

	int64 seconds = 0;
	for (uint i = 0; i < value.length(); i++)
	{
		int code = int(value[int(i)]);
		if (code < 48 || code > 57) return 0;
		seconds = seconds * 10 + (code - 48);
		// Reject values that would overflow int milliseconds.
		if (seconds > 2147483) return 0;
	}

	return int(seconds) * 1000;
}

// Returns false for anything that is not a complete Jellyfin DirectPlay URL.
// A changed-shape callback URL leaves the cached context in place.
bool ParseJellyfinContext(const string &in file)
{
	int videos = file.find("/Videos/");
	if (videos < 0) return false;

	int stream = file.find("/stream", videos + 8);
	if (stream <= videos + 8) return false;

	string parsedItemId = file.substr(videos + 8, stream - videos - 8);
	if (parsedItemId.empty()) return false;

	// The API base is everything before /Videos/, so reverse-proxy prefixes
	// are preserved and the endpoints stay relative to the same server.
	string parsedApiBase = file.substr(0, videos);
	if (parsedApiBase.find("http://") != 0 && parsedApiBase.find("https://") != 0) return false;

	string parsedToken = GetQueryParameter(file, "ApiKey");
	string parsedPlaySessionId = GetQueryParameter(file, "PlaySessionId");
	string parsedMediaSourceId = GetQueryParameter(file, "mediaSourceId");
	string parsedDeviceId = GetQueryParameter(file, "jfDeviceId");
	string parsedSessionId = GetQueryParameter(file, "jfSession");
	if (parsedToken.empty() || parsedPlaySessionId.empty() || parsedMediaSourceId.empty() || parsedDeviceId.empty() || parsedSessionId.empty()) return false;

	// Only a genuinely new direct-play session resets state. Every identity
	// field is compared so a reused item/session cannot inherit stale auth,
	// stop, pause or timing state from the previous playback.
	if (contextActive && (
		itemId != parsedItemId ||
		sessionId != parsedSessionId ||
		playSessionId != parsedPlaySessionId ||
		mediaSourceId != parsedMediaSourceId ||
		deviceId != parsedDeviceId ||
		apiBase != parsedApiBase)) ResetContext();

	// Capture the resume offset from the direct-play URL before Start runs.
	// Changed-shape callbacks after Start keep the cached value.
	if (!startReported)
	{
		resumePositionMs = ParseJfSeekMs(GetQueryParameter(file, "jfSeek"));
	}

	apiBase = parsedApiBase;
	itemId = parsedItemId;
	token = parsedToken;
	playSessionId = parsedPlaySessionId;
	mediaSourceId = parsedMediaSourceId;
	deviceId = parsedDeviceId;
	sessionId = parsedSessionId;
	contextActive = true;

	return true;
}

string BuildPlayingJson(int positionMs, bool isPaused)
{
	string json = "{";
	json += "\"ItemId\":\"" + JsonEscape(itemId) + "\",";
	json += "\"SessionId\":\"" + JsonEscape(sessionId) + "\",";
	json += "\"MediaSourceId\":\"" + JsonEscape(mediaSourceId) + "\",";
	json += "\"CanSeek\":true,";
	json += "\"IsPaused\":" + (isPaused ? "true" : "false") + ",";
	json += "\"PositionTicks\":" + formatInt(int64(positionMs) * 10000) + ",";
	json += "\"PlayMethod\":\"DirectPlay\",";
	json += "\"PlaySessionId\":\"" + JsonEscape(playSessionId) + "\",";
	json += "\"RepeatMode\":\"RepeatNone\",";
	json += "\"PlaybackOrder\":\"Default\"";
	json += "}";
	return json;
}

string BuildStoppedJson(int positionMs)
{
	string json = "{";
	json += "\"ItemId\":\"" + JsonEscape(itemId) + "\",";
	json += "\"SessionId\":\"" + JsonEscape(sessionId) + "\",";
	json += "\"MediaSourceId\":\"" + JsonEscape(mediaSourceId) + "\",";
	json += "\"PositionTicks\":" + formatInt(int64(positionMs) * 10000) + ",";
	json += "\"PlaySessionId\":\"" + JsonEscape(playSessionId) + "\",";
	json += "\"Failed\":false";
	json += "}";
	return json;
}

bool PostPlaybackJson(const string &in endpoint, const string &in json)
{
	if (!contextActive || sessionDisabled) return false;

	string url = apiBase + endpoint;
	string headers = "Content-Type: application/json\r\n"
		"Authorization: MediaBrowser Client=\"PotPlayer%20Jellyfin%20Sidebar\", DeviceId=\"" + HostUrlEncode(deviceId) +
		"\", Token=\"" + HostUrlEncode(token) + "\"\r\n";
	string userAgent = "PotPlayer Jellyfin Sidebar";

	string eventName = "Playback";
	if (endpoint.find("Stopped") >= 0) eventName = "Stopped";
	else if (endpoint.find("Progress") >= 0) eventName = "Progress";
	else if (endpoint.find("Playing") >= 0) eventName = "Playing";

	HostIncTimeOut(5000);
	HttpClient client;
	bool opened = client.Open(url, userAgent, headers, json, true);
	int status = 0;
	if (opened) status = client.GetStatus();
	LogStatus(eventName, status);

	if (status == 401 || status == 403)
	{
		sessionDisabled = true;
		return false;
	}

	bool success = opened && status >= 200 && status < 300;
	if (!success)
	{
		// Network failures and 5xx must be retried on the next callback.
		retryPending = true;
		return false;
	}

	return true;
}

void ReportStart(int totalDurationMs)
{
	string json = BuildPlayingJson(resumePositionMs, false);
	if (PostPlaybackJson("/Sessions/Playing", json))
	{
		startReported = true;
		lastPositionMs = resumePositionMs;
		lastReportedPositionMs = resumePositionMs;
		lastSamplePositionMs = resumePositionMs;
		lastReportedPaused = false;
		// A successful Playing opens the 10s throttle window; it does not
		// exempt the next Progress from that window.
		lastReportTick = HostGetTickCount();
	}
}

bool ReportProgress(int positionMs, bool paused, bool force)
{
	if (!startReported)
	{
		ReportStart(totalMs);
		if (!startReported) return false;
	}

	uint elapsed = HostGetTickCount() - lastReportTick;
	// Normal 1x playback never forces a report: only an explicit seek/complete
	// force, a pause-state change, a pending retry or the 10s elapsed gate may
	// bypass the throttle. A missing Start is supplemented above; it does not
	// exempt the Progress call from throttling.
	if (!force && !retryPending && elapsed < 10000 && paused == lastReportedPaused) return false;

	string json = BuildPlayingJson(positionMs, paused);
	if (PostPlaybackJson("/Sessions/Playing/Progress", json))
	{
		lastPositionMs = positionMs;
		lastReportedPositionMs = positionMs;
		lastReportedPaused = paused;
		retryPending = false;
		lastReportTick = HostGetTickCount();
		return true;
	}

	return false;
}

void ReportStop(int positionMs)
{
	string json = BuildStoppedJson(positionMs);
	if (PostPlaybackJson("/Sessions/Playing/Stopped", json))
	{
		stopReported = true;
	}
}

void PlaybackOpen(const string &in file)
{
	ParseJellyfinContext(file);
}

void PlaybackStart(const string &in file, int totalDurationMs)
{
	ParseJellyfinContext(file);
	if (!contextActive) return;

	totalMs = totalDurationMs;
	if (totalMs < 0) totalMs = 0;
	ReportStart(totalMs);
}

void PlaybackTime(const string &in file, int totalDurationMs, int positionMs)
{
	ParseJellyfinContext(file);
	if (!contextActive) return;

	if (totalDurationMs > totalMs) totalMs = totalDurationMs;

	// Seek detection compares this sample with the previous sample, not with
	// the last reported position: at 1x the per-callback delta is ~1s and must
	// never be mistaken for a >5s seek.
	int seekDistance = positionMs - lastSamplePositionMs;
	if (seekDistance < 0) seekDistance = -seekDistance;
	lastSamplePositionMs = positionMs;
	// Pause/Resume/early Close must report the latest sampled position even
	// when the 10s throttle skipped this Progress.
	lastPositionMs = positionMs;

	ReportProgress(positionMs, isPaused, seekDistance > 5000);
}

void PlaybackPause(const string &in file)
{
	ParseJellyfinContext(file);
	if (!contextActive) return;

	isPaused = true;
	ReportProgress(lastPositionMs, isPaused, false);
}

void PlaybackResume(const string &in file)
{
	ParseJellyfinContext(file);
	if (!contextActive) return;

	isPaused = false;
	ReportProgress(lastPositionMs, isPaused, false);
}

void PlaybackComplete(const string &in file)
{
	ParseJellyfinContext(file);
	if (!contextActive) return;
	if (stopReported) return;

	isPaused = false;

	// PlaybackTime can stop one sample short at natural EOF. Only Complete
	// may confirm EOF from a positive sample within the last second.
	if (totalMs > 0 && lastPositionMs > 0 && totalMs - lastPositionMs <= 1000)
	{
		completionObserved = true;
		bool flushed = ReportProgress(totalMs, false, true);
		if (!flushed && retryPending) flushed = ReportProgress(totalMs, false, true);
		completionProgressSent = flushed;
		lastPositionMs = totalMs;
	}

	ReportStop(lastPositionMs);
}

void PlaybackClose(const string &in file)
{
	ParseJellyfinContext(file);
	if (!contextActive) return;

	if (!stopReported)
	{
		// A Complete whose flush failed must still get one more chance before
		// the session disappears.
		if (completionObserved && !completionProgressSent)
		{
			completionProgressSent = ReportProgress(totalMs, false, true);
			if (completionProgressSent) lastPositionMs = totalMs;
		}
		ReportStop(lastPositionMs);
	}
	ResetContext();
}
