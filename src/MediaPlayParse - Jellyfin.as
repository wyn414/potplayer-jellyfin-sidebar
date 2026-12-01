/*
	Jellyfin Web in PotPlayer Live/VOD panel.
	Playback is handed to PotPlayer by the injected BroadcastListScript.
*/

string jellyfinServerUrl = "http://127.0.0.1:8096/web/";
string jellyfinBroadcastScript = "";
string jellyfinScriptError = "";

string NormalizeJellyfinWebUrl(string url)
{
	url = url.Trim();
	while (url.length() > 0 && (url.Right(1) == "/" || url.Right(1) == "\\"))
	{
		url = url.Left(url.length() - 1);
	}

	if (url.length() == 0)
	{
		return "http://127.0.0.1:8096/web/";
	}

	if (url.find("http://") != 0 && url.find("https://") != 0)
	{
		return "http://127.0.0.1:8096/web/";
	}

	// Require the complete Jellyfin Web route. Do not infer it from a hostname
	// or an earlier path segment that merely contains "/web".
	if (url.Right(4) != "/web")
	{
		return "http://127.0.0.1:8096/web/";
	}

	return url + "/";
}

// The normalized Web URL always ends with /web/ (including reverse-proxy base
// paths). The REST API lives one level above it, so strip that suffix only.
string NormalizeJellyfinApiBaseUrl(string webUrl)
{
	webUrl = webUrl.Trim();
	while (webUrl.length() > 0 && (webUrl.Right(1) == "/" || webUrl.Right(1) == "\\"))
	{
		webUrl = webUrl.Left(webUrl.length() - 1);
	}

	if (webUrl.length() == 0)
	{
		return "http://127.0.0.1:8096";
	}

	if (webUrl.Right(4) == "/web")
	{
		webUrl = webUrl.Left(webUrl.length() - 4);
	}

	while (webUrl.length() > 0 && (webUrl.Right(1) == "/" || webUrl.Right(1) == "\\"))
	{
		webUrl = webUrl.Left(webUrl.length() - 1);
	}

	if (webUrl.length() == 0)
	{
		return "http://127.0.0.1:8096";
	}

	return webUrl;
}

// ItemId is the segment between /Videos/ and the /stream suffix. Any other
// shape is rejected so a random URL is never treated as a Jellyfin item.
string ExtractJellyfinItemId(const string &in path)
{
	int marker = path.find("/Videos/");
	if (marker < 0)
	{
		return "";
	}

	uint idStart = uint(marker) + 8;
	int idEnd = path.find("/", idStart);
	if (idEnd < 0)
	{
		return "";
	}

	string itemId = path.substr(idStart, uint(idEnd) - idStart);
	if (itemId.length() == 0)
	{
		return "";
	}

	if (path.substr(uint(idEnd)).find("/stream") != 0)
	{
		return "";
	}

	return itemId;
}

// Minimal name=value query lookup; decoding is unnecessary for the numeric
// seek value and avoids treating the token as a loggable value.
string GetJellyfinQueryParam(const string &in path, const string &in name)
{
	if (name.length() == 0)
	{
		return "";
	}

	int question = path.find("?");
	if (question < 0)
	{
		return "";
	}

	string query = path.substr(uint(question) + 1);
	int fragment = query.find("#");
	if (fragment >= 0)
	{
		query = query.Left(uint(fragment));
	}

	uint from = 0;
	while (from <= query.length())
	{
		int amp = query.find("&", from);
		int pairLength = amp < 0 ? int(query.length() - from) : amp - int(from);
		string pair = query.substr(from, uint(pairLength));
		int equals = pair.find("=");
		string key = equals < 0 ? pair : pair.Left(uint(equals));
		if (key == name)
		{
			return equals < 0 ? "" : pair.substr(uint(equals) + 1);
		}
		if (amp < 0)
		{
			break;
		}
		from = uint(amp) + 1;
	}

	return "";
}

// jfSeek is a non-negative seconds value; a missing/invalid value yields 0 and
// therefore leaves MetaData["seek"] unset.
int ParseJellyfinNonNegativeInt(const string &in text)
{
	string digits = "0123456789";
	int value = 0;
	for (uint i = 0; i < text.length(); ++i)
	{
		int decimal = digits.find(text.substr(i, 1));
		if (decimal < 0)
		{
			break;
		}
		value = value * 10 + decimal;
	}
	return value;
}

string ReadJellyfinBroadcastScript()
{
	string folder = HostGetScriptFolder();
	if (folder.length() > 0 && folder.Right(1) != "\\" && folder.Right(1) != "/")
	{
		folder += "\\";
	}

	string path = folder + "Jellyfin_BroadcastListScript.js";
	uintptr file = HostFileOpen(path);
	if (file == 0)
	{
		return "";
	}

	int64 length = HostFileLength(file);
	string content = "";
	if (length > 0 && length < 4 * 1024 * 1024)
	{
		content = HostFileRead(file, int(length));
	}
	HostFileClose(file);
	return content;
}

void OnInitialize()
{
	string folder = HostGetScriptFolder();
	if (folder.length() > 0 && folder.Right(1) != "\\" && folder.Right(1) != "/")
	{
		folder += "\\";
	}

	IniFile config;
	bool found = false;
	if (config.Open(folder + "Jellyfin.ini"))
	{
		jellyfinServerUrl = config.GetProfileString(
			"Jellyfin",
			"ServerUrl",
			"http://127.0.0.1:8096/web/",
			found
		);
	}
	jellyfinServerUrl = NormalizeJellyfinWebUrl(jellyfinServerUrl);

	jellyfinBroadcastScript = ReadJellyfinBroadcastScript();
	if (jellyfinBroadcastScript.length() == 0)
	{
		jellyfinScriptError = "Jellyfin_BroadcastListScript.js missing or empty";
	}
}

string GetTitle()
{
	if (jellyfinScriptError.length() > 0)
	{
		return "Jellyfin (script missing)";
	}
	return "Jellyfin";
}

string GetVersion()
{
	return "0.2.0";
}

string GetDesc()
{
	if (jellyfinScriptError.length() > 0)
	{
		return jellyfinScriptError;
	}
	return "Jellyfin Web -> PotPlayer\n" + jellyfinServerUrl;
}

string GetBroadcastListUrl()
{
	return jellyfinServerUrl;
}

string GetBroadcastListScript()
{
	return jellyfinBroadcastScript;
}

// PotPlayer MediaPlayParse entry points. Only the configured Jellyfin server's
// DirectPlay stream URLs are claimed; everything else is left to PotPlayer.
bool PlayitemCheck(const string &in path)
{
	if (path.length() == 0)
	{
		return false;
	}

	string apiBase = NormalizeJellyfinApiBaseUrl(jellyfinServerUrl);
	if (path.find(apiBase + "/Videos/") != 0)
	{
		return false;
	}

	if (ExtractJellyfinItemId(path).length() == 0)
	{
		return false;
	}

	return true;
}

string PlayitemParse(const string &in path, dictionary &MetaData, array<dictionary> &QualityList)
{
	string itemId = ExtractJellyfinItemId(path);
	if (itemId.length() == 0 || !PlayitemCheck(path))
	{
		return "";
	}

	MetaData["vid"] = "jellyfin|" + itemId;
	MetaData["webUrl"] = jellyfinServerUrl + "index.html#!/details?id=" + itemId;

	string seekText = GetJellyfinQueryParam(path, "jfSeek");
	int seekSeconds = ParseJellyfinNonNegativeInt(seekText);
	if (seekSeconds > 0)
	{
		MetaData["seek"] = seekSeconds;
	}

	// Return the original URL so downstream playback statistics receive the
	// same token and playback-context parameters the bridge generated.
	return path;
}
