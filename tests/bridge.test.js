const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  normalizeServerUrl,
  buildDirectStreamUrl,
  createPlayMessage,
  selectMediaSource,
  extractItemId,
  install,
  version,
  CLOCK_SKEW_MS
} = require('../src/Jellyfin_BroadcastListScript.js');

const PACKAGE = require('../package.json');

const STARTED_AT = Date.UTC(2026, 0, 2);
const RUNTIME_TICKS = 160000000; // 16 s at 10,000,000 ticks/second

test('the bridge exports the package version for upgrade diagnostics', () => {
  assert.equal(PACKAGE.version, '0.2.0');
  assert.equal(version, PACKAGE.version);
  assert.equal(version, '0.2.0');
});

test('normalizeServerUrl removes trailing slashes and preserves a reverse-proxy base path', () => {
  assert.equal(
    normalizeServerUrl('https://example.com/jellyfin/'),
    'https://example.com/jellyfin'
  );
});

test('buildDirectStreamUrl retains the base path and encodes authentication query values', () => {
  const url = new URL(buildDirectStreamUrl({
    serverUrl: 'https://example.com/jellyfin/',
    itemId: 'item-1',
    mediaSourceId: 'source-1',
    accessToken: 'token+/=',
    etag: '"etag value"'
  }));

  assert.equal(url.origin, 'https://example.com');
  assert.equal(url.pathname, '/jellyfin/Videos/item-1/stream');
  assert.equal(url.searchParams.get('Static'), 'true');
  assert.equal(url.searchParams.get('mediaSourceId'), 'source-1');
  assert.equal(url.searchParams.get('ApiKey'), 'token+/=');
  assert.equal(url.searchParams.get('Tag'), '"etag value"');
});

test('buildDirectStreamUrl adds a container extension only when provided', () => {
  const url = new URL(buildDirectStreamUrl({
    serverUrl: 'http://127.0.0.1:8096',
    itemId: 'item-2',
    mediaSourceId: 'source-2',
    container: 'mkv',
    accessToken: 'token'
  }));

  assert.equal(url.pathname, '/Videos/item-2/stream.mkv');
});

test('buildDirectStreamUrl carries playback context parameters', () => {
  const url = new URL(buildDirectStreamUrl({
    serverUrl: 'https://example.com/jellyfin/',
    itemId: 'item-1',
    mediaSourceId: 'source-1',
    accessToken: 'token',
    playSessionId: 'play-1',
    deviceId: 'device-1',
    sessionId: 'session-1',
    seekSeconds: 12
  }));
  assert.equal(url.searchParams.get('PlaySessionId'), 'play-1');
  assert.equal(url.searchParams.get('jfDeviceId'), 'device-1');
  assert.equal(url.searchParams.get('jfSession'), 'session-1');
  assert.equal(url.searchParams.get('jfSeek'), '12');
});

test('createPlayMessage returns only the PotPlayer WebView message contract', () => {
  assert.deepEqual(
    createPlayMessage('http://127.0.0.1:8096/Videos/item-1/stream?ApiKey=token'),
    {
      type: 'potPlayer.video-click',
      url: 'http://127.0.0.1:8096/Videos/item-1/stream?ApiKey=token'
    }
  );
});

test('selectMediaSource chooses a direct-play source and rejects a server path-only source', () => {
  const direct = { Id: 'source-direct', SupportsDirectPlay: true, Container: 'mkv' };
  const pathOnly = { Id: 'source-path', Path: '/server/movies/file.mkv' };

  assert.equal(selectMediaSource({ MediaSources: [pathOnly, direct] }), direct);
  assert.equal(selectMediaSource({ MediaSources: [pathOnly] }), null);
  assert.equal(selectMediaSource({ MediaSources: [] }), null);
});

test('extractItemId reads the closest card data id', () => {
  const target = {
    closest(selector) {
      assert.equal(selector, '[data-id]');
      return { getAttribute: () => 'item-card' };
    }
  };

  assert.equal(extractItemId(target, { href: 'https://example.com/web/' }), 'item-card');
});

test('extractItemId reads a Jellyfin details route and ignores ordinary links', () => {
  assert.equal(
    extractItemId({ closest: () => null }, {
      href: 'https://example.com/web/index.html#!/details?id=item-details'
    }),
    'item-details'
  );
  assert.equal(
    extractItemId({ closest: () => null }, {
      href: 'https://example.com/web/index.html#!/movies'
    }),
    null
  );
});

function createDocumentDouble() {
  const listeners = new Map();

  return {
    listeners,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(listener);
    },
    async dispatch(event) {
      const handlers = listeners.get(event.type) || [];
      await Promise.all(handlers.map((handler) => handler(event)));
    }
  };
}

function createPlayTarget(itemId = 'item-play', resume = false) {
  const resumeControl = {
    className: 'btnPlay resume-button',
    classList: { contains: (name) => name === 'resume' },
    getAttribute(name) {
      return name === 'data-action' ? 'resume' : null;
    }
  };

  return {
    closest(selector) {
      if (selector === '[data-id]') {
        return { getAttribute: () => itemId };
      }
      if (resume && selector.includes('[data-action="resume"]')) {
        return resumeControl;
      }
      if (!resume && selector.includes('.btnPlay')) {
        return this;
      }
      return null;
    }
  };
}

function createClick(target) {
  return {
    type: 'click',
    target,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopImmediatePropagation() {}
  };
}

function createApiClientDouble(overrides = {}) {
  const sentMessages = [];
  const listeners = new Map();
  const client = {
    getCurrentUserId: () => 'user-1',
    accessToken: () => 'token-secret',
    deviceId: () => 'device-1',
    serverAddress: () => 'https://example.com/jellyfin',
    getItem: async (userId, itemId) => ({
      Id: itemId,
      Type: 'Episode',
      SeriesId: 'series-1',
      RunTimeTicks: RUNTIME_TICKS,
      UserData: { PlaybackPositionTicks: 0 }
    }),
    getPlaybackInfo: async () => ({
      PlaySessionId: 'play-1',
      MediaSources: [
        { Id: 'source-1', SupportsDirectPlay: true, Container: 'mkv' }
      ]
    }),
    getUrl: (path, query) => {
      const url = new URL(path, 'https://example.com/jellyfin/');
      Object.entries(query).forEach(([key, value]) => {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      });
      return url.href;
    },
    getJSON: async () => [],
    getNextUpEpisodes: async () => ({ Items: [] }),
    ensureWebSocket: async () => ({ opened: true }),
    sendMessage: (type, data) => { sentMessages.push({ type, data }); },
    on(type, handler) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(handler);
    },
    off(type, handler) {
      const handlers = listeners.get(type) || [];
      const index = handlers.indexOf(handler);
      if (index >= 0) handlers.splice(index, 1);
    },
    ...overrides
  };

  client.__sentMessages = sentMessages;
  client.__listeners = listeners;
  client.__emit = async (message) => {
    const handlers = listeners.get('message') || [];
    for (const handler of handlers) {
      await handler(message);
    }
  };
  return client;
}

function makeSession(positionTicks, checkIn = STARTED_AT + 1000, overrides = {}) {
  return {
    DeviceId: 'device-1',
    UserId: 'user-1',
    NowPlayingItem: { Id: 'item-play', RunTimeTicks: RUNTIME_TICKS },
    LastPlaybackCheckIn: checkIn,
    PlayState: { PositionTicks: positionTicks },
    ...overrides
  };
}

function createInstallHarness(apiClient, overrides = {}) {
  const document = createDocumentDouble();
  const messages = [];
  const statuses = [];
  const options = {
    apiClient,
    document,
    chrome: { webview: { postMessage: (message) => messages.push(message) } },
    location: { href: 'https://example.com/web/index.html#!/movies' },
    generateId: () => 'session-fixed',
    now: () => STARTED_AT,
    reportStatus: (message) => statuses.push(message),
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    ...overrides
  };
  return { document, messages, statuses, options };
}

function createTimerDouble() {
  const intervals = [];
  const cleared = [];
  let nextId = 1;
  return {
    intervals,
    cleared,
    setInterval(fn, ms) {
      const id = nextId++;
      intervals.push({ id, fn, ms });
      return id;
    },
    clearInterval(id) { cleared.push(id); },
    async tick(index = 0) { await intervals[index].fn(); }
  };
}

function createTimeoutDouble() {
  const timeouts = [];
  const cleared = [];
  return {
    timeouts,
    cleared,
    setTimeout(fn, ms) {
      timeouts.push({ fn, ms });
      return timeouts.length;
    },
    clearTimeout(id) { cleared.push(id); },
    async fire(index = 0) { await timeouts[index].fn(); }
  };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('install is idempotent and sends one delegated play click to PotPlayer', async () => {
  const document = createDocumentDouble();
  const messages = [];
  const options = {
    apiClient: createApiClientDouble(),
    document,
    chrome: { webview: { postMessage: (message) => messages.push(message) } },
    location: { href: 'https://example.com/web/index.html#!/movies' }
  };

  install(options);
  install(options);

  const event = createClick(createPlayTarget());
  await document.dispatch(event);

  assert.equal(document.listeners.get('click').length, 1);
  assert.equal(event.defaultPrevented, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'potPlayer.video-click');
  const url = new URL(messages[0].url);
  assert.equal(url.pathname, '/jellyfin/Videos/item-play/stream.mkv');
  assert.equal(url.searchParams.get('Static'), 'true');
  assert.equal(url.searchParams.get('ApiKey'), 'token-secret');
});

test('install reports a token-free failure and does not post a message', async () => {
  const document = createDocumentDouble();
  const messages = [];
  const statuses = [];
  const options = {
    apiClient: createApiClientDouble({
      getPlaybackInfo: async () => {
        throw new Error('failed https://example.com/stream?ApiKey=token-secret');
      }
    }),
    document,
    chrome: { webview: { postMessage: (message) => messages.push(message) } },
    location: { href: 'https://example.com/web/index.html#!/movies' },
    reportStatus: (message) => statuses.push(message)
  };

  install(options);
  await document.dispatch(createClick(createPlayTarget()));

  assert.equal(messages.length, 0);
  assert.ok(statuses.length >= 1);
  assert.doesNotMatch(statuses.at(-1), /ApiKey|token-secret|https:\/\//i);
});

test('install recognizes Jellyfin resume buttons on media cards', async () => {
  const document = createDocumentDouble();
  const messages = [];
  const target = {
    closest(selector) {
      if (selector === '[data-id]') {
        return { getAttribute: () => 'item-resume' };
      }
      if (selector.includes('.cardOverlayFab-primary')) {
        return this;
      }
      return null;
    }
  };

  install({
    apiClient: createApiClientDouble(),
    document,
    chrome: { webview: { postMessage: (message) => messages.push(message) } },
    location: { href: 'https://example.com/web/index.html#/home' }
  });

  const event = createClick(target);
  await document.dispatch(event);

  assert.equal(event.defaultPrevented, true);
  assert.equal(messages.length, 1);
  assert.match(messages[0].url, /item-resume/);
});

test('browser bootstrap does not attach playback interception outside WebView2', () => {
  const listeners = [];
  const apiListeners = [];
  const context = {
    document: {
      addEventListener: (type, listener) => listeners.push({ type, listener })
    },
    location: { href: 'https://example.com/web/index.html#/home' },
    ApiClient: {
      on: (type, handler) => apiListeners.push({ type, handler })
    }
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/Jellyfin_BroadcastListScript.js'), 'utf8');

  vm.runInNewContext(source, context);

  assert.equal(listeners.length, 0);
  assert.equal(apiListeners.length, 0);
});

test('install omits the stream extension when Jellyfin returns a container list', async () => {
  const document = createDocumentDouble();
  const messages = [];
  const apiClient = createApiClientDouble({
    getPlaybackInfo: async () => ({
      PlaySessionId: 'play-1',
      MediaSources: [
        { Id: 'source-multi', SupportsDirectPlay: true, Container: 'mov,mp4,m4a,3gp,3g2,mj2' }
      ]
    })
  });

  install({
    apiClient,
    document,
    chrome: { webview: { postMessage: (message) => messages.push(message) } },
    location: { href: 'https://example.com/web/index.html#/home' }
  });

  await document.dispatch(createClick(createPlayTarget('item-multi')));

  assert.equal(messages.length, 1);
  assert.equal(new URL(messages[0].url).pathname, '/jellyfin/Videos/item-multi/stream');
});

test('WebView2 bootstrap uses the Jellyfin page ApiClient', async () => {
  let clickHandler;
  let playbackCalls = 0;
  const messages = [];
  const document = {
    body: { appendChild() {} },
    createElement() {
      return { style: {}, remove() {} };
    },
    addEventListener(type, handler) {
      if (type === 'click') clickHandler = handler;
    }
  };
  const context = {
    document,
    location: { href: 'https://example.com/web/index.html#/home' },
    chrome: { webview: { postMessage: (message) => messages.push(message) } },
    ApiClient: createApiClientDouble({
      getPlaybackInfo: async () => {
        playbackCalls += 1;
        return {
          PlaySessionId: 'play-1',
          MediaSources: [{ Id: 'source-1', SupportsDirectPlay: true, Container: 'mkv' }]
        };
      }
    }),
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout() {}
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/Jellyfin_BroadcastListScript.js'), 'utf8');

  vm.runInNewContext(source, context);
  const event = createClick(createPlayTarget('item-webview'));
  await clickHandler(event);
  await flush();

  assert.equal(document.__jellyfinPotPlayerBridgeInstalled, true);
  assert.equal(event.defaultPrevented, true);
  assert.equal(playbackCalls, 1);
  assert.equal(messages.length, 1);
});

test('install fails closed before API calls when the access token is missing', async () => {
  const document = createDocumentDouble();
  const messages = [];
  const statuses = [];
  let playbackCalls = 0;

  install({
    apiClient: createApiClientDouble({
      accessToken: () => '',
      getPlaybackInfo: async () => {
        playbackCalls += 1;
        return {
          PlaySessionId: 'play-1',
          MediaSources: [{ Id: 'source-1', SupportsDirectPlay: true, Container: 'mkv' }]
        };
      }
    }),
    document,
    chrome: { webview: { postMessage: (message) => messages.push(message) } },
    location: { href: 'https://example.com/web/index.html#/home' },
    reportStatus: (message) => statuses.push(message)
  });

  await document.dispatch(createClick(createPlayTarget()));

  assert.equal(playbackCalls, 0);
  assert.equal(messages.length, 0);
  assert.ok(statuses.length >= 1);
  assert.doesNotMatch(statuses.at(-1), /ApiKey|token-secret|https:\/\//i);
});

test('delegated dispatch waits for asynchronous playback work', async () => {
  const document = createDocumentDouble();
  const messages = [];
  let resolvePlayback;
  const apiClient = createApiClientDouble({
    getPlaybackInfo: () => new Promise((resolve) => { resolvePlayback = resolve; })
  });

  install({
    apiClient,
    document,
    chrome: { webview: { postMessage: (message) => messages.push(message) } },
    location: { href: 'https://example.com/web/index.html#/home' }
  });

  let settled = false;
  const pending = document.dispatch(createClick(createPlayTarget())).then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);

  resolvePlayback({
    PlaySessionId: 'play-1',
    MediaSources: [{ Id: 'source-1', SupportsDirectPlay: true, Container: 'mkv' }]
  });
  await pending;

  assert.equal(messages.length, 1);
});

test('ordinary playback ignores stored PlaybackPositionTicks while resume carries jfSeek', async () => {
  const apiClient = createApiClientDouble({
    getItem: async (userId, itemId) => ({
      Id: itemId,
      Type: 'Episode',
      SeriesId: 'series-1',
      RunTimeTicks: RUNTIME_TICKS,
      UserData: { PlaybackPositionTicks: 12 * 10000000 }
    })
  });
  const { document, messages, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-normal')));
  await document.dispatch(createClick(createPlayTarget('item-resume', true)));

  assert.equal(messages.length, 2);
  const ordinary = new URL(messages[0].url);
  assert.match(ordinary.pathname, /item-normal/);
  assert.equal(ordinary.searchParams.has('jfSeek'), false);
  const resumed = new URL(messages[1].url);
  assert.match(resumed.pathname, /item-resume/);
  assert.equal(resumed.searchParams.get('jfSeek'), '12');
});

test('direct link carries playback context and fails closed without a DirectPlay source', async () => {
  const apiClient = createApiClientDouble();
  const { document, messages, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-context')));
  await flush();

  assert.equal(messages.length, 1);
  const url = new URL(messages[0].url);
  assert.equal(url.searchParams.get('PlaySessionId'), 'play-1');
  assert.equal(url.searchParams.get('jfDeviceId'), 'device-1');
  assert.equal(url.searchParams.get('jfSession'), 'session-fixed');

  const noDirect = createApiClientDouble({
    getPlaybackInfo: async () => ({ PlaySessionId: 'play-2', MediaSources: [] })
  });
  const blocked = createInstallHarness(noDirect);
  install(blocked.options);
  await blocked.document.dispatch(createClick(createPlayTarget('item-nodirect')));

  assert.equal(blocked.messages.length, 0);
  assert.ok(blocked.statuses.length >= 1);
  assert.doesNotMatch(blocked.statuses.at(-1), /ApiKey|token-secret|https:\/\//i);
});

test('SessionsStart is sent once when the WebSocket opens and one message listener is installed', async () => {
  const apiClient = createApiClientDouble();
  const { document, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-first')));
  await document.dispatch(createClick(createPlayTarget('item-second')));
  await flush();

  assert.deepEqual(apiClient.__sentMessages, [{ type: 'SessionsStart', data: '0,1500' }]);
  assert.equal(apiClient.__listeners.get('message').length, 1);
});

test('an ApiClient that appears after install is used on the first playback', async () => {
  const apiClient = createApiClientDouble();
  const { document, messages, options: baseOptions } = createInstallHarness(apiClient);
  const options = { ...baseOptions, apiClient: undefined };

  install(options);
  options.apiClient = apiClient;
  await document.dispatch(createClick(createPlayTarget('item-late-login')));
  await flush();

  assert.equal(messages.length, 1);
  assert.match(messages[0].url, /item-late-login/);
  assert.equal(apiClient.__listeners.get('message').length, 1);
});

test('a final runtime position triggers exactly one NextUp playback', async () => {
  const nextUpCalls = [];
  const apiClient = createApiClientDouble({
    getNextUpEpisodes: async (query) => {
      nextUpCalls.push(query);
      return { Items: [{ Id: 'item-next', Type: 'Episode' }] };
    }
  });
  const { document, messages, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await apiClient.__emit({ MessageType: 'Sessions', Data: [makeSession(RUNTIME_TICKS)] });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await flush();

  assert.deepEqual(nextUpCalls, [{ UserId: 'user-1', SeriesId: 'series-1', Limit: 1 }]);
  assert.equal(messages.length, 2);
  assert.match(messages[1].url, /item-next/);
});

test('a 99% final position never triggers NextUp', async () => {
  const nextUpCalls = [];
  const apiClient = createApiClientDouble({
    getNextUpEpisodes: async (query) => { nextUpCalls.push(query); return { Items: [] }; }
  });
  const { document, messages, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await apiClient.__emit({ MessageType: 'Sessions', Data: [makeSession(Math.floor(RUNTIME_TICKS * 0.99))] });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await flush();

  assert.equal(nextUpCalls.length, 0);
  assert.equal(messages.length, 1);
});

test('duplicate completion snapshots only play the next episode once', async () => {
  const nextUpCalls = [];
  const apiClient = createApiClientDouble({
    getNextUpEpisodes: async (query) => {
      nextUpCalls.push(query);
      return { Items: [{ Id: 'item-next', Type: 'Episode' }] };
    }
  });
  const { document, messages, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await apiClient.__emit({ MessageType: 'Sessions', Data: [makeSession(RUNTIME_TICKS)] });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await flush();

  assert.equal(nextUpCalls.length, 1);
  assert.equal(messages.length, 2);
});

test('movies never query NextUp after natural completion', async () => {
  const nextUpCalls = [];
  const apiClient = createApiClientDouble({
    getItem: async (userId, itemId) => ({
      Id: itemId,
      Type: 'Movie',
      SeriesId: null,
      RunTimeTicks: RUNTIME_TICKS,
      UserData: { PlaybackPositionTicks: 0 }
    }),
    getNextUpEpisodes: async (query) => { nextUpCalls.push(query); return { Items: [] }; }
  });
  const { document, messages, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-movie')));
  await apiClient.__emit({
    MessageType: 'Sessions',
    Data: [makeSession(RUNTIME_TICKS, STARTED_AT + 1000, {
      NowPlayingItem: { Id: 'item-movie', RunTimeTicks: RUNTIME_TICKS }
    })]
  });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await flush();

  assert.equal(nextUpCalls.length, 0);
  assert.equal(messages.length, 1);
});

test('stale snapshots from an old time window do not change the current completion state', async () => {
  const nextUpCalls = [];
  let currentNow = STARTED_AT;
  const apiClient = createApiClientDouble({
    getNextUpEpisodes: async (query) => { nextUpCalls.push(query); return { Items: [] }; }
  });
  const { document, messages, options } = createInstallHarness(apiClient, {
    now: () => currentNow
  });

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await apiClient.__emit({ MessageType: 'Sessions', Data: [makeSession(RUNTIME_TICKS)] });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await flush();
  assert.equal(nextUpCalls.length, 1);

  // A replay of the same item opens a new time window. The old window's final
  // position must not leak into the new playback.
  currentNow = STARTED_AT + 60000;
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await apiClient.__emit({
    MessageType: 'Sessions',
    Data: [makeSession(RUNTIME_TICKS, STARTED_AT + 1000)]
  });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await flush();
  assert.equal(nextUpCalls.length, 1);
  assert.equal(messages.length, 2);

  // A near-end snapshot followed by an ignored stale snapshot is still not natural completion.
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await apiClient.__emit({
    MessageType: 'Sessions',
    Data: [makeSession(Math.floor(RUNTIME_TICKS * 0.99), currentNow + 1000)]
  });
  await apiClient.__emit({
    MessageType: 'Sessions',
    Data: [makeSession(RUNTIME_TICKS, currentNow - 60000 + 1000)]
  });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await flush();

  assert.equal(nextUpCalls.length, 1);
  assert.equal(messages.length, 3);
  assert.ok(STARTED_AT + 1000 < currentNow - CLOCK_SKEW_MS);
});

test('UserDataChanged Played=true alone never triggers NextUp', async () => {
  const nextUpCalls = [];
  const apiClient = createApiClientDouble({
    getNextUpEpisodes: async (query) => { nextUpCalls.push(query); return { Items: [] }; }
  });
  const { document, messages, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await apiClient.__emit({
    MessageType: 'UserDataChanged',
    Data: {
      UserId: 'user-1',
      UserDataList: [{
        ItemId: 'item-play',
        Played: true,
        LastPlayedDate: new Date(STARTED_AT + 1000).toISOString()
      }]
    }
  });
  await flush();

  assert.equal(nextUpCalls.length, 0);
  assert.equal(messages.length, 1);
});

test('a new playback replaces the active context and ignores stale completions', async () => {
  const nextUpCalls = [];
  const apiClient = createApiClientDouble({
    getItem: async (userId, itemId) => ({
      Id: itemId,
      Type: itemId === 'item-movie' ? 'Movie' : 'Episode',
      SeriesId: 'series-1',
      RunTimeTicks: RUNTIME_TICKS,
      UserData: { PlaybackPositionTicks: 0 }
    }),
    getNextUpEpisodes: async (query) => { nextUpCalls.push(query); return { Items: [] }; }
  });
  const { document, messages, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await document.dispatch(createClick(createPlayTarget('item-movie')));
  await apiClient.__emit({ MessageType: 'Sessions', Data: [makeSession(RUNTIME_TICKS)] });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await flush();

  assert.equal(nextUpCalls.length, 0);
  assert.equal(messages.length, 2);
});

test('Jellyfin Web Events.on delivers session confirmation without ApiClient.on', async () => {
  const timers = createTimeoutDouble();
  const client = createApiClientDouble({ on: undefined });
  const handlers = [];
  const { document, options, statuses } = createInstallHarness(client, {
    events: {
      on(target, name, handler) {
        if (target === client && name === 'message') handlers.push(handler);
      }
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout
  });
  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  assert.equal(handlers.length, 1);
  await handlers[0]({ type: 'message', target: client }, {
    MessageType: 'Sessions',
    Data: [makeSession(0)]
  });
  await timers.fire(0);
  assert.equal(statuses.at(-1), '已交给 PotPlayer。');
});

test('the five-second diagnostic checks deviceId + ItemId and reports a generic message', async () => {
  const timers = createTimeoutDouble();
  const apiClient = createApiClientDouble();
  const { document, options, statuses } = createInstallHarness(apiClient, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout
  });

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-diagnostic')));

  assert.equal(timers.timeouts.length, 1);
  assert.equal(timers.timeouts[0].ms, 5000);
  await timers.fire(0);
  assert.equal(statuses.at(-1), '暂未收到 Jellyfin 播放进度确认。');
  assert.doesNotMatch(statuses.at(-1), /ApiKey|token-secret|https:\/\//i);

  const observedTimers = createTimeoutDouble();
  const observedClient = createApiClientDouble();
  const observed = createInstallHarness(observedClient, {
    setTimeout: observedTimers.setTimeout,
    clearTimeout: observedTimers.clearTimeout
  });
  install(observed.options);
  await observed.document.dispatch(createClick(createPlayTarget('item-diagnostic')));
  await observedClient.__emit({
    MessageType: 'Sessions',
    Data: [makeSession(0, STARTED_AT + 1000, {
      UserId: 'other-user',
      NowPlayingItem: { Id: 'item-diagnostic', RunTimeTicks: RUNTIME_TICKS }
    })]
  });
  await observedTimers.fire(0);

  assert.equal(observed.statuses.at(-1), '已交给 PotPlayer。');
});

test('an unavailable WebSocket polls NowPlaying with the same strict completion rule', async () => {
  const nextUpCalls = [];
  const timers = createTimerDouble();
  const apiClient = createApiClientDouble({
    ensureWebSocket: async () => ({ opened: false }),
    getNextUpEpisodes: async (query) => {
      nextUpCalls.push(query);
      return { Items: [{ Id: 'item-next', Type: 'Episode' }] };
    }
  });
  const { document, messages, options } = createInstallHarness(apiClient, {
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval
  });

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await flush();

  assert.equal(timers.intervals.length, 1);
  assert.equal(timers.intervals[0].ms, 2000);

  apiClient.getJSON = async () => [makeSession(Math.floor(RUNTIME_TICKS * 0.99))];
  await timers.tick(0);
  assert.equal(nextUpCalls.length, 0);

  apiClient.getJSON = async () => [makeSession(RUNTIME_TICKS)];
  await timers.tick(0);
  assert.equal(nextUpCalls.length, 0);

  apiClient.getJSON = async () => [];
  await timers.tick(0);
  await flush();

  assert.equal(nextUpCalls.length, 1);
  assert.equal(messages.length, 2);
  assert.ok(timers.cleared.length >= 1);
});

test('UserDataChanged auxiliary confirmation suppresses the missing-extension hint', async () => {
  const timers = createTimeoutDouble();
  const apiClient = createApiClientDouble();
  const { document, options, statuses } = createInstallHarness(apiClient, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout
  });

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await apiClient.__emit({
    MessageType: 'UserDataChanged',
    Data: {
      UserId: 'user-1',
      UserDataList: [{
        ItemId: 'item-play',
        Played: true,
        LastPlayedDate: new Date(STARTED_AT + 1000).toISOString()
      }]
    }
  });
  await timers.fire(0);

  assert.equal(statuses.at(-1), '已交给 PotPlayer。');
});

test('a failed WebSocket connect falls back to polling and retries on the next tick', async () => {
  const timers = createTimerDouble();
  let attempts = 0;
  const apiClient = createApiClientDouble({
    ensureWebSocket: async () => {
      attempts += 1;
      if (attempts <= 2) throw new Error('offline');
      return { opened: true };
    }
  });
  const { document, options } = createInstallHarness(apiClient, {
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval
  });

  install(options);
  await flush();
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await flush();

  // Install and the first playback attempt failed: polling is the fallback.
  assert.equal(attempts, 2);
  assert.equal(timers.intervals.length, 1);
  assert.equal(timers.intervals[0].ms, 2000);

  await timers.tick(0);
  await flush();

  // The next tick retries, reconnects, stops polling and subscribes.
  assert.equal(attempts, 3);
  assert.deepEqual(apiClient.__sentMessages, [{ type: 'SessionsStart', data: '0,1500' }]);
  assert.ok(timers.cleared.length >= 1);
});

test('a closed WebSocket starts NowPlaying polling again', async () => {
  const timers = createTimerDouble();
  const socket = { opened: true };
  let jsonCalls = 0;
  const apiClient = createApiClientDouble({
    ensureWebSocket: async () => socket,
    getJSON: async () => {
      jsonCalls += 1;
      return [];
    }
  });
  const { document, options } = createInstallHarness(apiClient, {
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval
  });

  install(options);
  await flush();
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await flush();

  assert.equal(timers.intervals.length, 1);
  const watch = timers.intervals[0];

  socket.opened = false;
  await watch.fn();
  await flush();

  const poll = timers.intervals.at(-1);
  assert.notEqual(poll.id, watch.id);
  await poll.fn();

  assert.ok(jsonCalls >= 1, 'a closed socket must fall back to NowPlaying polling');
});

test('a reconnect re-sends SessionsStart and stops NowPlaying polling', async () => {
  const timers = createTimerDouble();
  let attempts = 0;
  const firstSocket = { opened: true };
  const secondSocket = { opened: true };
  let jsonCalls = 0;
  const apiClient = createApiClientDouble({
    ensureWebSocket: async () => {
      attempts += 1;
      return attempts === 1 ? firstSocket : secondSocket;
    },
    getJSON: async () => {
      jsonCalls += 1;
      return [];
    }
  });
  const { document, options } = createInstallHarness(apiClient, {
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval
  });

  install(options);
  await flush();
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await flush();

  assert.deepEqual(apiClient.__sentMessages, [{ type: 'SessionsStart', data: '0,1500' }]);
  const watch = timers.intervals[0];

  firstSocket.opened = false;
  await watch.fn();
  await flush();

  assert.equal(attempts, 2);
  assert.deepEqual(apiClient.__sentMessages, [
    { type: 'SessionsStart', data: '0,1500' },
    { type: 'SessionsStart', data: '0,1500' }
  ]);
  assert.equal(jsonCalls, 0, 'a healthy reconnected socket must stop NowPlaying polling');
});

test('the official ApiClient void WebSocket contract subscribes through client liveness', async () => {
  const timers = createTimerDouble();
  let socketOpen = false;
  let connectCalls = 0;
  const apiClient = createApiClientDouble({
    ensureWebSocket: () => {
      connectCalls += 1;
      socketOpen = true;
    },
    isWebSocketOpen: () => socketOpen
  });
  const { document, options } = createInstallHarness(apiClient, {
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval
  });

  install(options);
  await flush();
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await flush();

  assert.equal(connectCalls, 1);
  assert.deepEqual(apiClient.__sentMessages, [{ type: 'SessionsStart', data: '0,1500' }]);
  assert.equal(timers.intervals.length, 1, 'only the socket watch should remain; NowPlaying polling stops');
  assert.equal(timers.intervals[0].ms, 2000);

  socketOpen = false;
  await timers.intervals[0].fn();
  await flush();

  assert.equal(connectCalls, 2, 'a closed official client socket should reconnect');
  assert.deepEqual(apiClient.__sentMessages, [
    { type: 'SessionsStart', data: '0,1500' },
    { type: 'SessionsStart', data: '0,1500' }
  ]);
});

test('a hung WebSocket connect eventually retries while NowPlaying polling continues', async () => {
  const timers = createTimerDouble();
  let attempts = 0;
  let pollCalls = 0;
  const apiClient = createApiClientDouble({
    ensureWebSocket: () => {
      attempts += 1;
      return new Promise(() => {});
    },
    getJSON: async () => {
      pollCalls += 1;
      return [];
    }
  });
  const { document, options } = createInstallHarness(apiClient, {
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval
  });

  install(options);
  await flush();
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await flush();

  const polling = timers.intervals.find((interval) => interval.ms === 2000);
  assert.ok(polling, 'a pending socket attempt must not prevent polling');
  for (let index = 0; index < 4; index += 1) {
    await polling.fn();
    await flush();
  }

  assert.equal(attempts, 2, 'the supervisor retries after five 2s ticks');
  assert.equal(pollCalls, 4, 'NowPlaying polling continues during the hung connect');
});

test('auto-next never replays the item that just completed', async () => {
  const nextUpCalls = [];
  const apiClient = createApiClientDouble({
    getNextUpEpisodes: async (query) => {
      nextUpCalls.push(query);
      return { Items: [{ Id: 'item-play', Type: 'Episode' }] };
    }
  });
  const { document, messages, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await apiClient.__emit({ MessageType: 'Sessions', Data: [makeSession(RUNTIME_TICKS)] });
  await apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await flush();

  assert.equal(nextUpCalls.length, 1);
  assert.equal(messages.length, 1, 'the completing item must not be replayed');
});

test('a second click supersedes a slower earlier open', async () => {
  const document = createDocumentDouble();
  const messages = [];
  const resolvers = [];
  const apiClient = createApiClientDouble({
    getPlaybackInfo: () => new Promise((resolve) => { resolvers.push(resolve); })
  });

  install({
    apiClient,
    document,
    chrome: { webview: { postMessage: (message) => messages.push(message) } },
    location: { href: 'https://example.com/web/index.html#/home' }
  });

  const first = document.dispatch(createClick(createPlayTarget('item-slow')));
  await flush();
  const second = document.dispatch(createClick(createPlayTarget('item-fast')));
  await flush();
  assert.equal(resolvers.length, 2);

  resolvers[1]({
    PlaySessionId: 'play-fast',
    MediaSources: [{ Id: 'source-fast', SupportsDirectPlay: true, Container: 'mkv' }]
  });
  await second;
  resolvers[0]({
    PlaySessionId: 'play-slow',
    MediaSources: [{ Id: 'source-slow', SupportsDirectPlay: true, Container: 'mkv' }]
  });
  await first;
  await flush();

  assert.equal(messages.length, 1);
  assert.match(messages[0].url, /item-fast/);
});

test('a user click during the NextUp await is not overwritten by the stale completion', async () => {
  let resolveNextUp;
  const apiClient = createApiClientDouble({
    getNextUpEpisodes: () => new Promise((resolve) => { resolveNextUp = resolve; })
  });
  const { document, messages, options } = createInstallHarness(apiClient);

  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await apiClient.__emit({ MessageType: 'Sessions', Data: [makeSession(RUNTIME_TICKS)] });
  const completion = apiClient.__emit({ MessageType: 'Sessions', Data: [] });
  await flush();

  await document.dispatch(createClick(createPlayTarget('item-user')));
  await flush();
  resolveNextUp({ Items: [{ Id: 'item-next', Type: 'Episode' }] });
  await completion;
  await flush();

  assert.equal(messages.length, 2);
  assert.match(messages[1].url, /item-user/);
  assert.equal(messages.some((message) => /item-next/.test(message.url)), false);
});


test('the bridge uses an authenticated socket with the Jellyfin base path, not the legacy ApiClient socket', async () => {
  const sockets = [];
  let legacyCalls = 0;
  const diagnostics = createTimeoutDouble();
  class Socket {
    constructor(url) { this.url = new URL(url); this.readyState = 0; this.sent = []; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    open() { this.readyState = 1; this.onopen(); }
  }
  const client = createApiClientDouble({
    accessToken: () => 'fixture+token&',
    ensureWebSocket: () => { legacyCalls++; }
  });
  const { document, options, statuses } = createInstallHarness(client, { WebSocket: Socket,
    setTimeout: diagnostics.setTimeout, clearTimeout: diagnostics.clearTimeout });
  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await flush();
  assert.equal(legacyCalls, 0);
  assert.equal(sockets.length, 1);
  const [socket] = sockets;
  assert.equal(socket.url.protocol, 'wss:');
  assert.equal(socket.url.pathname, '/jellyfin/socket');
  assert.ok(socket.url.searchParams.get('ApiKey') === 'fixture+token&');
  assert.equal(socket.url.searchParams.has('api_key'), false);
  socket.open();
  assert.deepEqual(socket.sent[0], { MessageType: 'SessionsStart', Data: '0,1500' });
  socket.onmessage({ data: JSON.stringify({ MessageType: 'ForceKeepAlive', Data: 60 }) });
  assert.ok(socket.sent.some(({ MessageType }) => MessageType === 'KeepAlive'));
  socket.onmessage({ data: JSON.stringify({ MessageType: 'Sessions', Data: [makeSession(10000000)] }) });
  diagnostics.timeouts[0].fn();
  assert.ok(!statuses.some((status) => status.includes('暂未收到')));
});

test('a failed modern socket polls the authenticated Sessions route even for a movie', async () => {
  const timers = createTimerDouble();
  const requested = [];
  const client = createApiClientDouble({
    getItem: async (_user, id) => ({ Id: id, Type: 'Movie', RunTimeTicks: RUNTIME_TICKS }),
    getJSON: async (url) => { requested.push(new URL(url)); return [makeSession(10000000)]; }
  });
  class UnavailableSocket { constructor() { throw new Error('connection failed'); } }
  const { document, options } = createInstallHarness(client, { WebSocket: UnavailableSocket,
    setInterval: timers.setInterval, clearInterval: timers.clearInterval });
  install(options);
  await document.dispatch(createClick(createPlayTarget('item-play')));
  await flush();
  await timers.tick(0);
  assert.equal(requested[0]?.pathname, '/jellyfin/Sessions');
  assert.equal(requested[0].searchParams.get('deviceId'), 'device-1');
});
