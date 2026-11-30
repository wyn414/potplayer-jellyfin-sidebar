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
	return "0.1.0";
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
