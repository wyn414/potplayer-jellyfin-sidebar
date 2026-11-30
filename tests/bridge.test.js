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
  install
} = require('../src/Jellyfin_BroadcastListScript.js');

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

function createPlayTarget(itemId = 'item-play') {
  return {
    closest(selector) {
      if (selector === '[data-id]') {
        return { getAttribute: () => itemId };
      }
      if (selector.includes('.btnPlay')) {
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
  return {
    getCurrentUserId: () => 'user-1',
    accessToken: () => 'token-secret',
    serverAddress: () => 'https://example.com/jellyfin',
    getPlaybackInfo: async () => ({
      MediaSources: [
        { Id: 'source-1', SupportsDirectPlay: true, Container: 'mkv' }
      ]
    }),
    getUrl: (path, query) => {
      const url = new URL(path, 'https://example.com/jellyfin/');
      Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value));
      return url.href;
    },
    ...overrides
  };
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
  const context = {
    document: {
      addEventListener: (type, listener) => listeners.push({ type, listener })
    },
    location: { href: 'https://example.com/web/index.html#/home' }
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/Jellyfin_BroadcastListScript.js'), 'utf8');

  vm.runInNewContext(source, context);

  assert.equal(listeners.length, 0);
});

test('install omits the stream extension when Jellyfin returns a container list', async () => {
  const document = createDocumentDouble();
  const messages = [];
  const apiClient = createApiClientDouble({
    getPlaybackInfo: async () => ({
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
        return { MediaSources: [{ Id: 'source-1', SupportsDirectPlay: true, Container: 'mkv' }] };
      }
    }),
    setTimeout() {}
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/Jellyfin_BroadcastListScript.js'), 'utf8');

  vm.runInNewContext(source, context);
  const event = createClick(createPlayTarget('item-webview'));
  await clickHandler(event);
  await new Promise((resolve) => setImmediate(resolve));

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
        return { MediaSources: [{ Id: 'source-1', SupportsDirectPlay: true, Container: 'mkv' }] };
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

  resolvePlayback({ MediaSources: [{ Id: 'source-1', SupportsDirectPlay: true, Container: 'mkv' }] });
  await pending;

  assert.equal(messages.length, 1);
});
