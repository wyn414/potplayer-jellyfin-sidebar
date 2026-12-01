'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { createMockServer } = require('./mock-jellyfin-server');

const FIXTURE = path.join(__dirname, 'fixtures', 'synthetic.mp4');
const MEDIA_PATH = '/Videos/probe-item/stream.mp4';
const TOKEN = 'super-secret-token-DO-NOT-LOG';
const DEVICE_ID = 'integration-device-id';

function httpRequest(port, method, requestPath, options = {}) {
  const { headers = {}, body = null } = options;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: requestPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks)
      }));
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function playbackBody(overrides = {}) {
  return JSON.stringify(Object.assign({
    ItemId: 'probe-item',
    SessionId: 'probe-session',
    MediaSourceId: 'probe-source',
    CanSeek: true,
    IsPaused: false,
    PositionTicks: 20000,
    PlayMethod: 'DirectPlay',
    PlaySessionId: 'probe-play-session',
    RepeatMode: 'RepeatNone',
    PlaybackOrder: 'Default'
  }, overrides));
}

async function withServer(t) {
  const mock = createMockServer();
  const { port } = await mock.start();
  t.after(async () => { await mock.close(); });
  return { mock, port };
}

test('health endpoint reports readiness on a random loopback port', async (t) => {
  const { port } = await withServer(t);

  assert.ok(port > 0, 'server must bind an OS-assigned port');

  const res = await httpRequest(port, 'GET', '/health');
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body.toString()), { status: 'ok' });
});

test('playback POSTs return 204 and only redacted fields are recorded', async (t) => {
  const { mock, port } = await withServer(t);
  const fullHeaders = {
    'Content-Type': 'application/json',
    Authorization: `MediaBrowser Client="PotPlayer%20Jellyfin%20Sidebar", DeviceId="${encodeURIComponent(DEVICE_ID)}", Token="${encodeURIComponent(TOKEN)}"`
  };
  const directUrl = `http://127.0.0.1:${port}/Videos/probe-item/stream.mp4?ApiKey=${TOKEN}&jfSeek=2`;

  const requests = [
    httpRequest(port, 'POST', '/Sessions/Playing', {
      headers: fullHeaders,
      body: playbackBody({
        PositionTicks: 20000,
        Token: TOKEN,
        ApiKey: TOKEN,
        secretUrl: directUrl
      })
    }),
    httpRequest(port, 'POST', '/Sessions/Playing/Progress', {
      headers: fullHeaders,
      body: playbackBody({ PositionTicks: 5000000, ApiKey: TOKEN })
    }),
    httpRequest(port, 'POST', '/Sessions/Playing/Stopped', {
      headers: fullHeaders,
      body: playbackBody({ PositionTicks: 160000000, IsPaused: undefined, Token: TOKEN })
    })
  ];

  for (const response of await Promise.all(requests)) {
    assert.equal(response.status, 204);
    assert.equal(response.body.length, 0);
  }

  const recordsResponse = await httpRequest(port, 'GET', '/__requests');
  assert.equal(recordsResponse.status, 200);
  const records = JSON.parse(recordsResponse.body.toString());
  assert.equal(records.length, 3);
  assert.deepEqual(records.map((record) => record.event), ['Playing', 'Progress', 'Stopped']);

  assert.equal(records[0].ItemId, 'probe-item');
  assert.equal(records[0].PlayMethod, 'DirectPlay');
  assert.equal(records[0].PositionTicks, 20000);
  assert.equal(records[0].IsPaused, false);
  assert.equal(records[0].deviceId, DEVICE_ID);
  assert.equal(records[0].hasTokenHeader, true);
  assert.equal(records[0].hasDeviceIdHeader, true);
  assert.equal(typeof records[0].timestamp, 'string');
  assert.ok(!Number.isNaN(Date.parse(records[0].timestamp)), 'timestamp must be a date');

  assert.equal(records[1].PositionTicks, 5000000);
  assert.equal(records[2].PositionTicks, 160000000);
  assert.equal(records[2].IsPaused, null, 'Stopped has no IsPaused field');

  const serialized = JSON.stringify(records);
  const forbidden = [
    TOKEN,
    'ApiKey',
    'secretUrl',
    'Authorization',
    'Bearer',
    'X-Emby-Token',
    directUrl,
    '/Videos/',
    'http://'
  ];
  for (const [index, needle] of forbidden.entries()) {
    // The failure message must never interpolate the forbidden value itself:
    // printing the token or the full URL on failure would defeat redaction.
    assert.equal(serialized.includes(needle), false, `redacted record leaked forbidden value #${index + 1}`);
  }

  // The in-memory copy exposed by the module must be redacted too.
  assert.equal(JSON.stringify(mock.requests).includes(TOKEN), false);
});

test('synthetic media is served with basic Range support and is never recorded', async (t) => {
  const { mock, port } = await withServer(t);
  const fixture = fs.readFileSync(FIXTURE);
  assert.ok(fixture.length > 0, 'fixture must be generated before the test run');

  const full = await httpRequest(port, 'GET', MEDIA_PATH);
  assert.equal(full.status, 200);
  assert.match(String(full.headers['content-type']), /video\/mp4/);
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.equal(full.body.length, fixture.length);
  assert.equal(full.body.subarray(4, 8).toString(), 'ftyp', 'body must be an MP4');

  const ranged = await httpRequest(port, 'GET', MEDIA_PATH, { headers: { Range: 'bytes=0-99' } });
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers['content-range'], `bytes 0-99/${fixture.length}`);
  assert.equal(ranged.headers['content-length'], '100');
  assert.deepEqual(ranged.body, fixture.subarray(0, 100));

  const openEnded = await httpRequest(port, 'GET', MEDIA_PATH, { headers: { Range: 'bytes=100-' } });
  assert.equal(openEnded.status, 206);
  assert.equal(openEnded.headers['content-range'], `bytes 100-${fixture.length - 1}/${fixture.length}`);
  assert.equal(openEnded.body.length, fixture.length - 100);

  const invalid = await httpRequest(port, 'GET', MEDIA_PATH, { headers: { Range: 'bytes=not-a-range' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers['content-range'], `bytes */${fixture.length}`);

  const withQuery = await httpRequest(port, 'GET', `${MEDIA_PATH}?ApiKey=${TOKEN}&jfSeek=2`);
  assert.equal(withQuery.status, 200);
  assert.equal(withQuery.body.length, fixture.length);

  assert.deepEqual(mock.requests, [], 'media GETs must not be recorded');
});

test('CLI publishes only the port and shuts down cleanly', async (t) => {
  const child = spawn(process.execPath, [path.join(__dirname, 'mock-jellyfin-server.js')], {
    cwd: __dirname,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        once(child, 'exit'),
        new Promise((resolve) => setTimeout(resolve, 3000))
      ]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  });

  const line = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('mock server CLI did not become ready')), 5000);
    const check = () => {
      const ready = stdout.split(/\r?\n/).find((value) => value.trim().startsWith('{'));
      if (ready) {
        clearTimeout(timer);
        resolve(ready);
      }
    };
    child.stdout.on('data', check);
    child.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('mock server CLI exited before publishing a port'));
    });
  });

  const payload = JSON.parse(line);
  assert.deepEqual(Object.keys(payload), ['port'], 'CLI output must contain only the port');
  assert.ok(payload.port > 0);

  const health = await httpRequest(payload.port, 'GET', '/health');
  assert.equal(health.status, 200);

  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.ok(code === 0 || code === null, `unexpected CLI exit code: ${code}`);
  assert.equal(stderr.includes('http://'), false, 'CLI must not print URLs');
});


test('legacy-only or missing playback authentication is rejected and not recorded', async (t) => {
  const { mock, port } = await withServer(t);
  for (const headers of [{ 'X-Emby-Token': TOKEN, 'X-Emby-Device-Id': DEVICE_ID }, {}, { Authorization: `Bearer ${TOKEN}` }]) {
    const res = await httpRequest(port, 'POST', '/Sessions/Playing', { headers, body: playbackBody() });
    assert.equal(res.status, 401);
  }
  assert.equal(mock.requests.length, 0);
});
