(function (root, factory) {
  const api = factory();

  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }

  if (root) {
    root.JellyfinPotPlayerBridge = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const host = typeof globalThis !== 'undefined' ? globalThis : this;

  function normalizeServerUrl(serverUrl) {
    return String(serverUrl || '').trim().replace(/\/+$/, '');
  }

  function buildDirectStreamUrl(input) {
    const server = normalizeServerUrl(input.serverUrl);
    const itemId = encodeURIComponent(input.itemId);
    const extension = input.container ? `.${encodeURIComponent(input.container)}` : '';
    const url = new URL(`${server}/Videos/${itemId}/stream${extension}`);

    url.searchParams.set('Static', 'true');
    url.searchParams.set('mediaSourceId', input.mediaSourceId);
    url.searchParams.set('ApiKey', input.accessToken);

    if (input.etag) {
      url.searchParams.set('Tag', input.etag);
    }

    return url.href;
  }

  function createPlayMessage(url) {
    return {
      type: 'potPlayer.video-click',
      url
    };
  }

  function selectMediaSource(playbackInfo) {
    const sources = playbackInfo && Array.isArray(playbackInfo.MediaSources)
      ? playbackInfo.MediaSources
      : [];

    return sources.find((source) => source && !source.RequiresOpening && (
      source.SupportsDirectPlay === true || source.enableDirectPlay === true
    )) || null;
  }

  function extractItemId(target, location) {
    const card = target && typeof target.closest === 'function'
      ? target.closest('[data-id]')
      : null;
    const cardId = card && typeof card.getAttribute === 'function'
      ? card.getAttribute('data-id')
      : null;

    if (cardId) {
      return cardId;
    }

    const href = location && location.href ? location.href : '';
    if (!href.includes('details')) {
      return null;
    }

    const match = href.match(/[?&]id=([^&#]+)/i);
    return match ? decodeURIComponent(match[1]) : null;
  }

  function install(options) {
    const document = options.document;
    const location = options.location;
    const chromeApi = options.chrome || host.chrome;
    const playSelector = '.btnPlay, .button-flat.btnPlay, .cardOverlayFab-primary, [data-action="play"], [data-action="resume"], .itemAction[data-action="play"]';

    if (!document || document.__jellyfinPotPlayerBridgeInstalled) {
      return;
    }
    document.__jellyfinPotPlayerBridgeInstalled = true;

    const reportStatus = options.reportStatus || function (message) {
      if (!document.body) return;
      const status = document.createElement('div');
      status.textContent = message;
      status.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;padding:10px 14px;border-radius:6px;background:#20242b;color:#fff;box-shadow:0 2px 12px #0008;font:14px sans-serif;';
      document.body.appendChild(status);
      setTimeout(() => status.remove(), 3500);
    };

    async function openInPotPlayer(itemId, apiClient) {
      const userId = apiClient.getCurrentUserId();
      const token = apiClient.accessToken();
      if (!userId || !token) {
        throw new Error('Jellyfin authentication is missing');
      }

      const playbackInfo = await apiClient.getPlaybackInfo(itemId, {
        UserId: userId,
        EnableDirectPlay: true,
        EnableDirectStream: false,
        EnableTranscoding: false
      }, null);
      const source = selectMediaSource(playbackInfo);

      if (!source || !source.Id) {
        throw new Error('No direct-play media source');
      }

      const container = source.Container && !source.Container.includes(',') ? source.Container : '';
      const extension = container ? `.${encodeURIComponent(container)}` : '';
      const path = `Videos/${encodeURIComponent(itemId)}/stream${extension}`;
      const query = {
        Static: true,
        mediaSourceId: source.Id,
        ApiKey: token
      };

      if (source.ETag) {
        query.Tag = source.ETag;
      }

      const url = typeof apiClient.getUrl === 'function'
        ? apiClient.getUrl(path, query)
        : buildDirectStreamUrl({
          serverUrl: apiClient.serverAddress(),
          itemId,
          mediaSourceId: source.Id,
          container,
          accessToken: token,
          etag: source.ETag
        });

      if (!chromeApi || !chromeApi.webview || typeof chromeApi.webview.postMessage !== 'function') {
        throw new Error('PotPlayer WebView bridge is unavailable');
      }

      chromeApi.webview.postMessage(createPlayMessage(url));
    }

    document.addEventListener('click', function (event) {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
        return;
      }

      const target = event.target;
      const playControl = target && typeof target.closest === 'function'
        ? target.closest(playSelector)
        : null;
      if (!playControl) {
        return;
      }

      const itemId = extractItemId(target, location);
      if (!itemId) {
        return;
      }

      event.preventDefault();
      event.stopImmediatePropagation();
      reportStatus('正在交给 PotPlayer…');

      const apiClient = options.apiClient || host.ApiClient;
      if (!apiClient) {
        reportStatus('Jellyfin 尚未登录或仍在加载。');
        return;
      }

      return openInPotPlayer(itemId, apiClient)
        .then(() => reportStatus('已交给 PotPlayer。'))
        .catch(() => reportStatus('无法交给 PotPlayer，请检查登录或直连权限。'));
    }, true);
  }

  const api = {
    normalizeServerUrl,
    buildDirectStreamUrl,
    createPlayMessage,
    selectMediaSource,
    extractItemId,
    install
  };

  if (typeof document !== 'undefined' && typeof location !== 'undefined' && host.chrome && host.chrome.webview) {
    install({ document, location });
  }

  return api;
});
