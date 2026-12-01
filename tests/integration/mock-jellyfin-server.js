'use strict';

// Minimal, redaction-first Jellyfin stand-in for the PotPlayer integration harness.
// It never stores or prints tokens, full URLs, or arbitrary request bodies: only an
// explicit allow-list of playback fields is kept for /__requests.

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const DEFAULT_FIXTURE = path.join(__dirname, 'fixtures', 'synthetic.mp4');
const MAX_BODY_BYTES = 64 * 1024;

const MEDIA_PATHS = new Set([
  '/Videos/probe-item/stream.mp4',
  '/Videos/probe-item/stream'
]);

const PLAYBACK_EVENTS = new Map([
  ['/Sessions/Playing', 'Playing'],
  ['/Sessions/Playing/Progress', 'Progress'],
  ['/Sessions/Playing/Stopped', 'Stopped']
]);

function sendJson(res, status, value) {
  const text = JSON.stringify(value);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text)
  });
  res.end(text);
}

// Return the requested Range as an inclusive byte pair, or null when invalid.
function parseRangeHeader(headerValue, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(headerValue || '').trim());
  if (!match || (!match[1] && !match[2])) return null;

  let start;
  let end;
  if (match[1] === '') {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === '' ? size - 1 : Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
    if (start < 0 || start >= size || end < start) return null;
    end = Math.min(end, size - 1);
  }
  return { start, end };
}

function serveMedia(req, res, fixturePath) {
  let size;
  try {
    size = fs.statSync(fixturePath).size;
  } catch {
    // Never echo the path: it is a machine-local detail.
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('fixture unavailable');
    return;
  }

  const hasRange = req.headers.range !== undefined;
  const range = hasRange ? parseRangeHeader(req.headers.range, size) : null;
  if (hasRange && !range) {
    res.writeHead(416, {
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes */${size}`
    });
    res.end();
    return;
  }

  const start = range ? range.start : 0;
  const end = range ? range.end : size - 1;
  const headers = {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1
  };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${size}`;

  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(fixturePath, { start, end });
  stream.on('error', () => {
    if (!res.writableEnded) res.end();
  });
  stream.pipe(res);
}

function readJsonBody(req, callback) {
  const chunks = [];
  let length = 0;
  let finished = false;

  function finish(text) {
    if (finished) return;
    finished = true;
    callback(text);
  }

  req.on('data', (chunk) => {
    length += chunk.length;
    if (length <= MAX_BODY_BYTES) chunks.push(chunk);
  });
  req.on('end', () => finish(length <= MAX_BODY_BYTES ? Buffer.concat(chunks).toString('utf8') : ''));
  req.on('error', () => finish(''));
}

function mediaBrowserAuthorization(header) {
  if (typeof header !== 'string' || !/^MediaBrowser /i.test(header)) return null;
  const parts = new Map();
  for (const part of header.slice('MediaBrowser '.length).split(',')) {
    const match = /^\s*(\w+)="([^"\r\n]*)"\s*$/.exec(part);
    if (!match || parts.has(match[1])) return null;
    try { parts.set(match[1], decodeURIComponent(match[2].replace(/\+/g, ' '))); }
    catch { return null; }
  }
  if (!parts.get('Token') || !parts.get('DeviceId') || !parts.get('Client')) return null;
  return { deviceId: parts.get('DeviceId') };
}

// Never record the Authorization header or token itself.
function buildRecord(event, authorization, body) {
  const ticks = Number(body.PositionTicks);

  return {
    event,
    hasTokenHeader: true,
    hasDeviceIdHeader: true,
    deviceId: authorization.deviceId,
    ItemId: typeof body.ItemId === 'string' ? body.ItemId : null,
    PlayMethod: typeof body.PlayMethod === 'string' ? body.PlayMethod : null,
    PositionTicks: Number.isFinite(ticks) ? ticks : null,
    IsPaused: typeof body.IsPaused === 'boolean' ? body.IsPaused : null,
    timestamp: new Date().toISOString()
  };
}

function createRequestHandler(requests, fixturePath) {
  return function handler(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }

    if (pathname === '/health' && req.method === 'GET') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (pathname === '/__requests' && req.method === 'GET') {
      sendJson(res, 200, requests);
      return;
    }

    const event = PLAYBACK_EVENTS.get(pathname);
    if (event && req.method === 'POST') {
      const authorization = mediaBrowserAuthorization(req.headers.authorization);
      if (!authorization) {
        req.resume();
        res.writeHead(401);
        res.end();
        return;
      }
      readJsonBody(req, (text) => {
        let body = {};
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed;
        } catch {
          // Malformed bodies are ignored; the response stays deterministic.
        }
        requests.push(buildRecord(event, authorization, body));
        res.writeHead(204);
        res.end();
      });
      return;
    }

    if (MEDIA_PATHS.has(pathname) && (req.method === 'GET' || req.method === 'HEAD')) {
      serveMedia(req, res, fixturePath);
      return;
    }

    // The sidebar points at /web/; a harmless stub keeps WebView2 quiet.
    if (pathname === '/web' || pathname === '/web/' || pathname === '/web/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Mock Jellyfin</title></head><body>Mock Jellyfin</body></html>');
      return;
    }

    res.writeHead(404);
    res.end();
  };
}

function createMockServer(options = {}) {
  const fixturePath = options.fixturePath || DEFAULT_FIXTURE;
  const requests = [];
  let server = null;
  let port = 0;

  async function start() {
    if (server) return { port };

    const instance = http.createServer(createRequestHandler(requests, fixturePath));
    await new Promise((resolve, reject) => {
      instance.once('error', reject);
      instance.listen(0, '127.0.0.1', () => {
        instance.removeListener('error', reject);
        resolve();
      });
    });

    server = instance;
    port = instance.address().port;
    return { port };
  }

  async function close() {
    if (!server) return;
    const instance = server;
    server = null;
    await new Promise((resolve, reject) => {
      instance.once('error', reject);
      instance.close((error) => {
        instance.removeListener('error', reject);
        if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
        else resolve();
      });
      if (typeof instance.closeAllConnections === 'function') instance.closeAllConnections();
    });
  }

  function reset() {
    requests.length = 0;
  }

  return {
    start,
    close,
    reset,
    requests,
    get port() { return port; },
    get server() { return server; }
  };
}

async function main() {
  const args = process.argv.slice(2);
  let fixturePath = DEFAULT_FIXTURE;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--fixture' && args[index + 1]) {
      fixturePath = path.resolve(args[++index]);
    }
  }

  const mock = createMockServer({ fixturePath });
  const { port } = await mock.start();
  // Only the port crosses the process boundary; never a token or a full URL.
  process.stdout.write(`${JSON.stringify({ port })}\n`);

  let stopping = false;
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    try {
      await mock.close();
    } catch {
      // Best-effort shutdown; the OS closes sockets on exit regardless.
    }
    process.exit(0);
  }

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    const code = error && typeof error.code === 'string' ? error.code : 'unknown';
    process.stderr.write(`mock server failed to start: ${code}\n`);
    process.exit(1);
  });
}

module.exports = { createMockServer };
