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

  const CLOCK_SKEW_MS = 5000;
  const COMPLETION_TOLERANCE_TICKS = 0;
  const TICKS_PER_SECOND = 10000000;
  const SESSION_POLL_MS = 2000;
  const DIAGNOSTIC_MS = 5000;
  // A hung ensureWebSocket() must not block polling/reconnect forever. Five
  // 2s supervisor ticks (10s) abandon the in-flight attempt and try again.
  const SOCKET_CONNECT_RETRY_TICKS = 5;
  const BRIDGE_VERSION = '0.2.0';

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

    if (input.playSessionId) {
      url.searchParams.set('PlaySessionId', input.playSessionId);
    }
    if (input.deviceId) {
      url.searchParams.set('jfDeviceId', input.deviceId);
    }
    if (input.sessionId) {
      url.searchParams.set('jfSession', input.sessionId);
    }

    const seekSeconds = Number(input.seekSeconds);
    if (Number.isFinite(seekSeconds) && seekSeconds > 0) {
      url.searchParams.set('jfSeek', String(seekSeconds));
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

  function isResumeAction(control) {
    if (!control || typeof control !== 'object') {
      return false;
    }

    const attribute = (name) => typeof control.getAttribute === 'function'
      ? String(control.getAttribute(name) || '')
      : '';

    if (attribute('data-action').toLowerCase().includes('resume')) {
      return true;
    }

    const className = typeof control.className === 'string' ? control.className : attribute('class');
    if (/\bresume\b/i.test(className)) {
      return true;
    }
    if (control.classList && typeof control.classList.contains === 'function' && control.classList.contains('resume')) {
      return true;
    }

    return /resume|继续观看|继续播放|续播/i.test(`${attribute('title')} ${attribute('aria-label')}`);
  }

  function toFiniteNumber(value) {
    if (value === null || value === undefined || value === '') {
      return NaN;
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : NaN;
  }

  function toTimestamp(value) {
    const numeric = toFiniteNumber(value);
    return Number.isFinite(numeric) ? numeric : Date.parse(value);
  }

  function firstFiniteRuntime(...values) {
    for (const value of values) {
      const numeric = toFiniteNumber(value);
      // A zero/negative runtime is not a usable duration: falling through to
      // the next candidate (and eventually null) keeps completion fail-closed
      // instead of treating every position as complete.
      if (Number.isFinite(numeric) && numeric > 0) {
        return numeric;
      }
    }
    return null;
  }

  function createPlaybackSession(input, generateId) {
    const data = input || {};
    return {
      sessionId: typeof generateId === 'function' ? generateId() : data.sessionId,
      deviceId: data.deviceId,
      playSessionId: data.playSessionId,
      itemId: data.itemId,
      seriesId: data.seriesId,
      type: data.type,
      userId: data.userId,
      startedAt: data.startedAt,
      runtimeTicks: data.runtimeTicks,
      resumeSeconds: data.resumeSeconds || 0,
      autoNextArmed: data.type === 'Episode'
    };
  }

  function hasReachedRuntime(positionTicks, runtimeTicks) {
    if (!Number.isFinite(positionTicks) || !Number.isFinite(runtimeTicks)) {
      return false;
    }
    // Strict end: zero tolerance means even one tick short of RunTimeTicks is not natural completion.
    return positionTicks >= runtimeTicks - COMPLETION_TOLERANCE_TICKS;
  }

  function updateSessionTracking(state, sessions, context, nowMs) {
    const previous = state || {};
    const current = context || {};
    const list = Array.isArray(sessions) ? sessions : [];
    const referenceTime = Number.isFinite(nowMs) ? nowMs : current.nowMs;
    const startedAt = Number(current.startedAt);

    let matching = null;
    let matchingCheckIn = NaN;
    if (Number.isFinite(startedAt)) {
      for (const session of list) {
        if (!session || typeof session !== 'object') {
          continue;
        }
        const item = session.NowPlayingItem;
        if (session.DeviceId !== current.deviceId || session.UserId !== current.userId || !item || item.Id !== current.itemId) {
          continue;
        }
        const checkIn = toTimestamp(session.LastPlaybackCheckIn);
        if (!Number.isFinite(checkIn) || checkIn < startedAt - CLOCK_SKEW_MS) {
          continue;
        }
        if (Number.isFinite(referenceTime) && checkIn > referenceTime + CLOCK_SKEW_MS) {
          continue;
        }
        if (Number.isFinite(previous.lastSeenAt) && checkIn < previous.lastSeenAt - CLOCK_SKEW_MS) {
          continue;
        }
        if (!Number.isFinite(matchingCheckIn) || checkIn > matchingCheckIn) {
          matching = session;
          matchingCheckIn = checkIn;
        }
      }
    }

    if (!matching) {
      const runtimeTicks = firstFiniteRuntime(previous.runtimeTicks, current.runtimeTicks);
      return {
        lastPositionTicks: previous.lastPositionTicks === undefined ? null : previous.lastPositionTicks,
        lastSeenAt: previous.lastSeenAt === undefined ? null : previous.lastSeenAt,
        wasPresent: false,
        completed: previous.wasPresent
          ? hasReachedRuntime(previous.lastPositionTicks, runtimeTicks)
          : Boolean(previous.completed),
        runtimeTicks
      };
    }

    const rawPosition = matching.PlayState ? matching.PlayState.PositionTicks : null;
    const positionTicks = Number.isFinite(Number(rawPosition)) ? Number(rawPosition) : null;
    const runtimeTicks = firstFiniteRuntime(matching.NowPlayingItem && matching.NowPlayingItem.RunTimeTicks, current.runtimeTicks);

    return {
      lastPositionTicks: positionTicks,
      lastSeenAt: matchingCheckIn,
      wasPresent: true,
      completed: false,
      runtimeTicks
    };
  }

  function isNaturalCompletion(state) {
    return Boolean(state && state.completed === true);
  }

  function selectNextEpisode(nextUpResponse) {
    const items = Array.isArray(nextUpResponse)
      ? nextUpResponse
      : nextUpResponse && Array.isArray(nextUpResponse.Items) ? nextUpResponse.Items : [];
    return items.find((item) => item && item.Type === 'Episode') || null;
  }

  function findAuxiliaryUserData(message, context) {
    if (!message || message.Type !== 'UserDataChanged') {
      return null;
    }

    const current = context || {};
    const data = message.Data || message;
    if (!data || typeof data !== 'object' || data.UserId !== current.userId) {
      return null;
    }

    const list = Array.isArray(data.UserDataList) ? data.UserDataList : [];
    const startedAt = Number(current.startedAt);
    const referenceTime = current.nowMs;

    return list.find((entry) => {
      if (!entry || entry.ItemId !== current.itemId) {
        return false;
      }
      const playedAt = toTimestamp(entry.LastPlayedDate);
      if (!Number.isFinite(playedAt) || !Number.isFinite(startedAt) || playedAt < startedAt - CLOCK_SKEW_MS) {
        return false;
      }
      if (Number.isFinite(referenceTime) && playedAt > referenceTime + CLOCK_SKEW_MS) {
        return false;
      }
      return true;
    }) || null;
  }

  function ticksToSeconds(ticks) {
    const numeric = toFiniteNumber(ticks);
    return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric / TICKS_PER_SECOND) : 0;
  }

  function messageType(message) {
    if (!message || typeof message !== 'object') {
      return '';
    }
    return String(message.MessageType || message.Type || '');
  }

  function socketIsOpen(socket) {
    if (!socket || typeof socket !== 'object') {
      return false;
    }
    if (socket.opened === false) {
      return false;
    }
    if (socket.readyState !== undefined && socket.readyState !== 1) {
      return false;
    }
    return true;
  }

  // Official jellyfin-apiclient's ensureWebSocket() returns void; liveness is
  // exposed by the client itself. Test doubles may still return a socket.
  function clientSocketOpen(client, fallbackSocket) {
    if (client && typeof client.isWebSocketOpen === 'function') {
      try {
        return client.isWebSocketOpen() === true;
      } catch (error) {
        return socketIsOpen(fallbackSocket);
      }
    }
    return socketIsOpen(fallbackSocket);
  }

  function initialTrackingState(runtimeTicks) {
    return {
      lastPositionTicks: null,
      lastSeenAt: null,
      wasPresent: false,
      completed: false,
      runtimeTicks: Number.isFinite(runtimeTicks) ? runtimeTicks : null
    };
  }

  function hasObservableSession(sessions, deviceId, itemId) {
    const list = Array.isArray(sessions) ? sessions : [];
    return list.some((session) => session && session.DeviceId === deviceId
      && session.NowPlayingItem && session.NowPlayingItem.Id === itemId);
  }

  function install(options) {
    const settings = options || {};
    const document = settings.document;
    const location = settings.location;
    const chromeApi = settings.chrome || host.chrome;
    const WebSocketCtor = settings.WebSocket || (document === host.document && host.WebSocket);
    const playSelector = '.btnPlay, .button-flat.btnPlay, .cardOverlayFab-primary, [data-action="play"], [data-action="resume"], .itemAction[data-action="play"]';

    function getApiClient() {
      return settings.apiClient || host.ApiClient;
    }

    if (!document || document.__jellyfinPotPlayerBridgeInstalled) {
      return;
    }
    document.__jellyfinPotPlayerBridgeInstalled = true;

    const generateId = typeof settings.generateId === 'function'
      ? settings.generateId
      : function () {
        if (host.crypto && typeof host.crypto.randomUUID === 'function') {
          return host.crypto.randomUUID();
        }
        return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      };
    const now = typeof settings.now === 'function' ? settings.now : () => Date.now();
    const setIntervalFn = typeof settings.setInterval === 'function'
      ? settings.setInterval
      : (fn, ms) => host.setInterval(fn, ms);
    const clearIntervalFn = typeof settings.clearInterval === 'function'
      ? settings.clearInterval
      : (id) => host.clearInterval(id);
    const setTimeoutFn = typeof settings.setTimeout === 'function'
      ? settings.setTimeout
      : (fn, ms) => host.setTimeout(fn, ms);
    const clearTimeoutFn = typeof settings.clearTimeout === 'function'
      ? settings.clearTimeout
      : (id) => host.clearTimeout(id);

    const reportStatus = settings.reportStatus || function (message) {
      if (!document.body) return;
      const status = document.createElement('div');
      status.textContent = message;
      status.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;padding:10px 14px;border-radius:6px;background:#20242b;color:#fff;box-shadow:0 2px 12px #0008;font:14px sans-serif;';
      document.body.appendChild(status);
      setTimeoutFn(() => status.remove(), 3500);
    };

    let active = null;
    let trackingState = initialTrackingState(null);
    let sessionObserved = false;
    const listenedClients = new WeakSet();
    let webSocketStarted = false;
    let webSocketConnecting = false;
    let webSocketConnectTicks = 0;
    let webSocketKnown = false;
    let webSocketOpen = false;
    let webSocketRef = null;
    let socketKeepAliveTimer = null;
    let sessionsStartSent = false;
    let pollTimer = null;
    let pollInFlight = false;
    let socketWatchTimer = null;
    let diagnosticTimer = null;
    let playbackGeneration = 0;

    function isSocketOpen(client) {
      return WebSocketCtor ? socketIsOpen(webSocketRef) : clientSocketOpen(client, webSocketRef);
    }

    function stopSocketKeepAlive() {
      if (socketKeepAliveTimer !== null) {
        clearIntervalFn(socketKeepAliveTimer);
        socketKeepAliveTimer = null;
      }
    }

    function closeOwnedSocket() {
      if (!WebSocketCtor || !webSocketRef) return;
      const socket = webSocketRef;
      webSocketRef = null;
      webSocketStarted = false;
      webSocketOpen = false;
      sessionsStartSent = false;
      stopSocketKeepAlive();
      if (socket.readyState < 2) socket.close();
    }

    function sendOwnedMessage(socket, type, data) {
      if (socket.readyState !== 1) return;
      const message = { MessageType: type };
      if (data !== undefined) message.Data = data;
      socket.send(JSON.stringify(message));
    }

    function beginOwnedSocket(client) {
      if (!active) return;
      webSocketKnown = true;
      if (webSocketRef && webSocketRef.readyState === 0) {
        webSocketConnectTicks += 1;
        if (webSocketConnectTicks < SOCKET_CONNECT_RETRY_TICKS) return;
        closeOwnedSocket();
      } else if (isSocketOpen(client)) {
        return;
      }
      if (!client || typeof client.accessToken !== 'function' || typeof client.serverAddress !== 'function') return;
      const token = client.accessToken();
      if (!token) return;
      webSocketConnectTicks = 0;
      try {
        const url = new URL(`${normalizeServerUrl(client.serverAddress())}/socket`);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.searchParams.set('ApiKey', token);
        url.searchParams.set('deviceId', active.session.deviceId);
        const socket = new WebSocketCtor(url.href);
        webSocketRef = socket;
        socket.onopen = () => {
          if (webSocketRef === socket && active) markSocketOpen();
        };
        socket.onclose = () => {
          if (webSocketRef !== socket) return;
          closeOwnedSocket();
          startPollingIfNeeded();
        };
        socket.onmessage = (event) => {
          if (webSocketRef !== socket) return;
          let message;
          try { message = JSON.parse(event.data); } catch (error) { return; }
          if (messageType(message) === 'ForceKeepAlive') {
            stopSocketKeepAlive();
            const timeout = Number(message.Data);
            sendOwnedMessage(socket, 'KeepAlive');
            if (Number.isFinite(timeout) && timeout >= 1 && timeout <= 3600) {
              socketKeepAliveTimer = setIntervalFn(() => sendOwnedMessage(socket, 'KeepAlive'), timeout * 500);
            }
            return;
          }
          return handleMessage(message);
        };
      } catch (error) {
        // Do not log WebSocket construction errors: they can include the URL.
      }
    }

    function stopPolling() {
      if (pollTimer !== null) {
        clearIntervalFn(pollTimer);
        pollTimer = null;
      }
    }

    function stopSocketWatch() {
      if (socketWatchTimer !== null) {
        clearIntervalFn(socketWatchTimer);
        socketWatchTimer = null;
      }
    }

    // Polling is stopped while the WebSocket is healthy, so a watchdog is
    // needed to notice a later close. It only reconnects; it never polls
    // NowPlaying while the socket is open.
    function startSocketWatch() {
      if (socketWatchTimer !== null) {
        return;
      }
      if (!active || (!WebSocketCtor && active.session.type !== 'Episode')) {
        return;
      }
      socketWatchTimer = setIntervalFn(() => socketWatchTick(), SESSION_POLL_MS);
      if (socketWatchTimer && typeof socketWatchTimer.unref === 'function') {
        socketWatchTimer.unref();
      }
    }

    function subscribeSessionsIfOpen() {
      if (!webSocketOpen) {
        return;
      }
      if (!sessionsStartSent) {
        sendSessionsStart();
      }
      startSocketWatch();
    }

    function markSocketOpen() {
      const wasOpen = webSocketOpen && webSocketStarted;
      webSocketOpen = true;
      webSocketStarted = true;
      stopPolling();
      if (!wasOpen) {
        // The server forgets the previous subscription when the socket drops.
        sessionsStartSent = false;
      }
      subscribeSessionsIfOpen();
    }

    function socketWatchTick() {
      if (!active || (!WebSocketCtor && active.session.type !== 'Episode')) {
        stopSocketWatch();
        stopPolling();
        return;
      }
      const client = getApiClient();
      if (isSocketOpen(client)) {
        markSocketOpen();
        return;
      }
      webSocketOpen = false;
      webSocketStarted = false;
      startPollingIfNeeded();
      beginWebSocket();
    }

    function clearDiagnostic() {
      if (diagnosticTimer !== null) {
        clearTimeoutFn(diagnosticTimer);
        diagnosticTimer = null;
      }
    }

    function startDiagnostic() {
      clearDiagnostic();
      const timer = setTimeoutFn(() => {
        diagnosticTimer = null;
        if (active && !sessionObserved) {
          reportStatus('暂未收到 Jellyfin 播放进度确认。');
        }
      }, DIAGNOSTIC_MS);
      diagnosticTimer = timer;
      if (timer && typeof timer.unref === 'function') {
        timer.unref();
      }
    }

    function ensureMessageListener(client) {
      if (WebSocketCtor || !client || listenedClients.has(client)) {
        return;
      }
      const events = settings.events || host.Events;
      const receive = (message) => {
        if (getApiClient() === client) return handleMessage(message);
      };
      if (events && typeof events.on === 'function') {
        events.on(client, 'message', (_event, message) => receive(message));
      } else if (typeof client.on === 'function') {
        client.on('message', receive);
      } else {
        return;
      }
      listenedClients.add(client);
    }

    function sendSessionsStart() {
      if (WebSocketCtor) {
        if (!sessionsStartSent && isSocketOpen()) {
          try {
            sendOwnedMessage(webSocketRef, 'SessionsStart', '0,1500');
            sessionsStartSent = true;
          } catch (error) { /* a close can race subscription */ }
        }
        return;
      }
      const client = getApiClient();
      if (sessionsStartSent || !client || typeof client.sendMessage !== 'function') {
        return;
      }
      sessionsStartSent = true;
      try {
        client.sendMessage('SessionsStart', '0,1500');
      } catch (error) {
        sessionsStartSent = false;
      }
    }

    function startPollingIfNeeded() {
      if (!webSocketKnown || webSocketOpen || pollTimer !== null) {
        return;
      }
      if (!active || (!WebSocketCtor && active.session.type !== 'Episode')) {
        return;
      }
      pollTimer = setIntervalFn(() => pollNowPlaying(), SESSION_POLL_MS);
      if (pollTimer && typeof pollTimer.unref === 'function') {
        pollTimer.unref();
      }
    }

    function beginWebSocket() {
      const client = getApiClient();
      if (WebSocketCtor) {
        beginOwnedSocket(client);
        return;
      }
      ensureMessageListener(client);
      if (!client || typeof client.ensureWebSocket !== 'function') {
        webSocketKnown = true;
        webSocketOpen = false;
        return;
      }
      if (webSocketStarted) {
        return;
      }
      if (webSocketConnecting) {
        // Never call ensureWebSocket() again on every tick. After a bounded
        // number of supervisor ticks, abandon a hung attempt and allow a retry.
        webSocketConnectTicks += 1;
        if (webSocketConnectTicks < SOCKET_CONNECT_RETRY_TICKS) {
          return;
        }
        webSocketConnecting = false;
        webSocketConnectTicks = 0;
      }
      webSocketConnecting = true;
      webSocketConnectTicks = 0;
      // Known is set before connecting so polling can start immediately and
      // keeps working even if ensureWebSocket() never settles.
      webSocketKnown = true;
      Promise.resolve()
        .then(() => client.ensureWebSocket())
        .then((socket) => {
          // The return value is only a test-double hint; real ApiClient
          // returns void and exposes liveness via isWebSocketOpen().
          if (socket) {
            webSocketRef = socket;
          }
          webSocketConnecting = false;
          webSocketConnectTicks = 0;
          webSocketKnown = true;
          if (isSocketOpen(client)) {
            markSocketOpen();
          } else {
            webSocketStarted = false;
            webSocketOpen = false;
            startPollingIfNeeded();
          }
        })
        .catch(() => {
          webSocketStarted = false;
          webSocketConnecting = false;
          webSocketConnectTicks = 0;
          webSocketKnown = true;
          webSocketOpen = false;
          startPollingIfNeeded();
        });
    }

    function pollNowPlaying() {
      if (!active || (!WebSocketCtor && active.session.type !== 'Episode')) {
        stopPolling();
        return Promise.resolve();
      }

      const client = getApiClient();
      // Liveness comes from the client, never from ensureWebSocket()'s return.
      if (isSocketOpen(client)) {
        markSocketOpen();
        return Promise.resolve();
      }

      webSocketOpen = false;
      webSocketStarted = false;
      beginWebSocket();
      if (pollInFlight) {
        return Promise.resolve();
      }
      if (!client || (typeof client.getSessions !== 'function'
        && !(typeof client.getJSON === 'function' && typeof client.getUrl === 'function'))) {
        return Promise.resolve();
      }
      const current = active;
      pollInFlight = true;
      return Promise.resolve()
        .then(() => typeof client.getSessions === 'function'
          ? client.getSessions({ deviceId: current.session.deviceId })
          : client.getJSON(client.getUrl('Sessions', { deviceId: current.session.deviceId })))
        .then((sessions) => {
          if (active === current && !isSocketOpen(client)) return handleSessions(sessions);
        })
        .catch(() => {})
        .then(() => { pollInFlight = false; });
    }

    function handleSessions(sessions) {
      const current = active;
      if (!current) {
        return Promise.resolve();
      }

      const context = Object.assign({}, current.session, { nowMs: now() });
      const wasPresent = trackingState.wasPresent;
      trackingState = updateSessionTracking(trackingState, sessions, context, now());
      if (trackingState.wasPresent || hasObservableSession(sessions, current.session.deviceId, current.session.itemId)) {
        sessionObserved = true;
      }
      if (!isNaturalCompletion(trackingState)
        && !(current.session.type !== 'Episode' && wasPresent && !trackingState.wasPresent)) {
        return Promise.resolve();
      }

      active = null;
      stopPolling();
      stopSocketWatch();
      closeOwnedSocket();
      clearDiagnostic();
      const generation = playbackGeneration;

      if (!current.session.autoNextArmed || current.session.type !== 'Episode') {
        return Promise.resolve();
      }
      const client = getApiClient();
      if (!client || typeof client.getNextUpEpisodes !== 'function') {
        return Promise.resolve();
      }

      const query = {
        UserId: current.session.userId,
        SeriesId: current.session.seriesId,
        Limit: 1
      };
      return Promise.resolve()
        .then(() => client.getNextUpEpisodes(query))
        .then((response) => selectNextEpisode(response))
        .then((next) => {
          // A late NextUp response must not replace a newer user-initiated
          // playback, and a series must never replay the episode that just
          // completed.
          if (generation !== playbackGeneration) {
            return null;
          }
          if (!next || !next.Id || next.Id === current.session.itemId) {
            return null;
          }
          return openInPotPlayer(next.Id, client, settings, { resume: false });
        })
        .catch(() => {
          reportStatus('无法继续播放下一集。');
        });
    }

    function handleMessage(message) {
      const type = messageType(message);
      if (type === 'Sessions') {
        return handleSessions(message && message.Data);
      }
      if (type === 'UserDataChanged' && active) {
        const context = Object.assign({}, active.session, { nowMs: now() });
        if (findAuxiliaryUserData({ Type: 'UserDataChanged', Data: message.Data }, context)) {
          // Auxiliary confirmation suppresses the false "statistics extension
          // not enabled" hint, but never triggers auto-next on its own.
          sessionObserved = true;
        }
      }
      return Promise.resolve();
    }

    async function openInPotPlayer(itemId, client, config, intent) {
      // Every open gets a generation token. A slower earlier request (double
      // click) or a stale NextUp completion must never overwrite a newer one.
      const generation = ++playbackGeneration;
      const userId = typeof client.getCurrentUserId === 'function' ? client.getCurrentUserId() : null;
      const token = typeof client.accessToken === 'function' ? client.accessToken() : null;
      const deviceId = typeof client.deviceId === 'function' ? client.deviceId() : null;
      if (!userId || !token || !deviceId) {
        throw new Error('Jellyfin authentication is missing');
      }

      const item = typeof client.getItem === 'function'
        ? await client.getItem(userId, itemId)
        : { Id: itemId };
      if (generation !== playbackGeneration) {
        return;
      }
      if (!item) {
        throw new Error('Jellyfin item is unavailable');
      }

      const playbackInfo = await client.getPlaybackInfo(itemId, {
        UserId: userId,
        EnableDirectPlay: true,
        EnableDirectStream: false,
        EnableTranscoding: false
      }, null);
      if (generation !== playbackGeneration) {
        return;
      }
      const source = selectMediaSource(playbackInfo);
      if (!source || !source.Id) {
        throw new Error('No direct-play media source');
      }

      const storedTicks = intent && intent.resume ? item.UserData && item.UserData.PlaybackPositionTicks : 0;
      const requestedSeconds = intent && Number.isFinite(intent.resumeSeconds)
        ? intent.resumeSeconds
        : ticksToSeconds(storedTicks);
      const resumeSeconds = Math.max(0, requestedSeconds);

      const startedAt = now();
      const session = createPlaybackSession({
        deviceId,
        playSessionId: playbackInfo && playbackInfo.PlaySessionId,
        itemId,
        seriesId: item.SeriesId,
        type: item.Type,
        userId,
        startedAt,
        runtimeTicks: item.RunTimeTicks,
        resumeSeconds,
        nowMs: startedAt
      }, generateId);

      const container = source.Container && !source.Container.includes(',') ? source.Container : '';
      const extension = container ? `.${encodeURIComponent(container)}` : '';
      const path = `Videos/${encodeURIComponent(itemId)}/stream${extension}`;
      const query = {
        Static: true,
        mediaSourceId: source.Id,
        ApiKey: token
      };
      if (session.playSessionId) {
        query.PlaySessionId = session.playSessionId;
      }
      query.jfDeviceId = deviceId;
      query.jfSession = session.sessionId;
      if (source.ETag) {
        query.Tag = source.ETag;
      }
      if (resumeSeconds > 0) {
        query.jfSeek = String(resumeSeconds);
      }

      const url = typeof client.getUrl === 'function'
        ? client.getUrl(path, query)
        : buildDirectStreamUrl({
          serverUrl: client.serverAddress(),
          itemId,
          mediaSourceId: source.Id,
          container,
          accessToken: token,
          etag: source.ETag,
          playSessionId: session.playSessionId,
          deviceId,
          sessionId: session.sessionId,
          seekSeconds: resumeSeconds
        });

      const webview = (config && config.chrome && config.chrome.webview)
        || (chromeApi && chromeApi.webview);
      if (!webview || typeof webview.postMessage !== 'function') {
        throw new Error('PotPlayer WebView bridge is unavailable');
      }

      active = { session };
      trackingState = initialTrackingState(session.runtimeTicks);
      sessionObserved = false;
      stopPolling();
      stopSocketWatch();
      clearDiagnostic();
      webSocketOpen = isSocketOpen(getApiClient());
      if (!webSocketOpen) {
        webSocketStarted = false;
      }
      beginWebSocket();
      if (webSocketOpen) {
        markSocketOpen();
      }
      startPollingIfNeeded();
      startDiagnostic();

      webview.postMessage(createPlayMessage(url));
    }

    function onPlayClick(event) {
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

      const client = getApiClient();
      if (!client) {
        reportStatus('Jellyfin 尚未登录或仍在加载。');
        return;
      }

      ensureMessageListener(client);
      return openInPotPlayer(itemId, client, settings, { resume: isResumeAction(playControl) })
        .then(() => reportStatus('已交给 PotPlayer。'))
        .catch(() => reportStatus('无法交给 PotPlayer，请检查登录或直连权限。'));
    }

    ensureMessageListener(getApiClient());
    beginWebSocket();
    document.addEventListener('click', onPlayClick, true);
  }

  const api = {
    version: BRIDGE_VERSION,
    normalizeServerUrl,
    buildDirectStreamUrl,
    createPlayMessage,
    selectMediaSource,
    extractItemId,
    isResumeAction,
    createPlaybackSession,
    updateSessionTracking,
    isNaturalCompletion,
    selectNextEpisode,
    findAuxiliaryUserData,
    CLOCK_SKEW_MS,
    COMPLETION_TOLERANCE_TICKS,
    install
  };

  if (typeof document !== 'undefined' && typeof location !== 'undefined' && host.chrome && host.chrome.webview) {
    install({ document, location });
  }

  return api;
});
