# PotPlayer / Jellyfin playback integration harness

This directory contains a **manual** end-to-end harness that proves the real
PotPlayer callbacks drive `Playing`, `Progress` and `Stopped` reporting against a
synthetic Jellyfin-shaped endpoint — without contacting a real Jellyfin server
or exposing real media, tokens, server names or local paths.

It is deliberately split into two layers:

| Layer | Automated? | What it proves |
| --- | --- | --- |
| `mock-jellyfin-server.js` + `mock-server.test.js` | Yes (`node --test`) | Endpoint contract, redaction, media serving, Range support, CLI readiness protocol |
| `run-potplayer-integration.ps1` | **No — manual, `-Confirm` gated** | Real PotPlayer extension load, DirectPlay callbacks, resume ticks, completion ticks, cleanup |

The real PotPlayer run is a controller/user-confirmed acceptance step. It is
**not** part of `npm test` and is not run by CI.

## Files

- `fixtures/synthetic.mp4` — 16-second, 320x180, H.264/AAC synthetic clip. No
  real media, titles or metadata. Generated locally with:

  ```
  ffmpeg -hide_banner -loglevel error -y ^
    -f lavfi -i "testsrc2=size=320x180:rate=15:duration=16" ^
    -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=16" ^
    -map_metadata -1 -c:v libx264 -preset veryfast -crf 30 -pix_fmt yuv420p ^
    -c:a aac -b:a 64k -shortest -movflags +faststart fixtures/synthetic.mp4
  ```

  The fixture is committed, so building or running the tests needs no ffmpeg.
  If you ever regenerate it, locate any `ffmpeg` build (for example the one
  bundled with a Jellyfin server install), add its directory to `PATH`, or call
  that binary directly with the command above.

- `mock-jellyfin-server.js` — zero-dependency Node HTTP server. When required,
  `createMockServer()` returns `{ start(), close(), reset(), requests }`.
  When launched as a CLI it binds `127.0.0.1:0`, prints a single JSON line
  containing **only** `{"port":N}`, and exits cleanly on SIGTERM/SIGINT.

- `mock-server.test.js` — focused tests for the server contract and redaction.

- `run-potplayer-integration.ps1` — the manual, safety-gated PotPlayer runner.

## Automated check

From `potplayer-jellyfin-sidebar/`:

```
node --test tests/integration/*.test.js
```

Expected: exit 0, eleven passing tests. `mock-server.test.js` binds a random
loopback port, posts all three playback endpoints with deliberately
secret-looking headers and body fields, checks the 204 responses and the
recorded fields, verifies that tokens/full URLs/extra body fields never appear
in `/__requests`, checks media delivery with and without `Range`, and verifies
the CLI readiness protocol. `runner-contract.test.js` statically pins the
runner's registry-kind, PID-identity, repeated-gate and redaction guarantees.

`npm test` runs the top-level `tests/*.test.js` suite only; it does not launch
PotPlayer or the mock server CLI.

## Mock server API

| Method | Path | Response |
| --- | --- | --- |
| `GET` | `/health` | 200 `{"status":"ok"}` |
| `GET` | `/Videos/probe-item/stream.mp4` | 200 (or 206 for a valid `Range`), `video/mp4`, `Accept-Ranges: bytes` |
| `GET` | `/web/`, `/web/index.html` | 200 harmless HTML stub for the sidebar panel |
| `POST` | `/Sessions/Playing` | 204, records a `Playing` event |
| `POST` | `/Sessions/Playing/Progress` | 204, records a `Progress` event |
| `POST` | `/Sessions/Playing/Stopped` | 204, records a `Stopped` event |
| `GET` | `/__requests` | 200 JSON array of redacted records |

Only inclusive single ranges are supported (`bytes=0-99`, `bytes=100-`,
`bytes=-200`); malformed ranges get 416. Query strings on the media URL are
ignored, so the synthetic DirectPlay URL may carry any context parameters.

### Redaction contract

Each `/__requests` record contains **only** these fields:

- `event` — `Playing`, `Progress` or `Stopped` (derived from the path)
- `hasTokenHeader` / `hasDeviceIdHeader` — boolean presence flags
- `deviceId` — decoded `DeviceId` from the `Authorization: MediaBrowser` header
- `ItemId`, `PlayMethod`, `PositionTicks`, `IsPaused` — allow-listed body fields
- `timestamp` — ISO timestamp

Playback POSTs with missing or legacy-only authentication return 401 and are not recorded. The mock checks header shape, not live token validity. Tokens are stored as a presence flag only. The raw header values, request URL,
request body, `ApiKey`, and any unknown fields are discarded. Media GETs are
never recorded. Neither the module nor the CLI prints tokens, full URLs,
request bodies or machine-local paths.

## Manual runner

Prerequisites: Windows, PowerShell 7, Node.js on `PATH`, a readable PotPlayer
installation directory, and no running PotPlayer process. ffmpeg is **not**
needed at runtime.

```
pwsh -NoProfile -File .\tests\integration\run-potplayer-integration.ps1 `
  -PotPlayerPath "C:\Program Files\DAUM\PotPlayer" -Confirm
```

Without `-Confirm` the script exits 2 immediately and touches nothing. With
`-Confirm` it:

1. Refuses to continue if any PotPlayer process is already running — at startup,
   immediately before the registry snapshot/enable (the copy phase can be long),
   and again before every scenario.
2. Copies the PotPlayer directory into a unique `%TEMP%` portable folder. All
   plugin files and the mock `Jellyfin.ini` are written **only** into that copy.
   The source installation is read-only throughout.
3. Starts the mock server, writes `ServerUrl=http://127.0.0.1:<port>/web/`,
   installs the four extension files, and enables the playback statistics
   extension through the repository's registry helper.
4. Snapshots the exact values (name, raw datum and `RegistryValueKind`) of every
   registry value it may touch — including root values and both
   `ExtensionInfoList` and `ExtensionSection` — before enabling anything, and
   aborts without enabling if any existing value has a kind that cannot be
   written back exactly (`None`/`Unknown`).
5. Runs two natural EOF scenarios, `seekSeconds=0` and `seekSeconds=2`, and
   one early close scenario using synthetic DirectPlay URLs with a mock token.
   The early case asks the identity-checked PotPlayer process to close its main
   window three seconds after `Playing`. Each scenario waits for `Stopped`
   and reads `/__requests`.
6. For each natural EOF scenario, asserts: exactly one `Playing`, at least one `Progress`,
   exactly one `Stopped`; a consistent device ID on every callback; explicit
   `PlayMethod=DirectPlay` on Playing/Progress (only Stopped may omit the field);
   for `seekSeconds=2`, `Playing.PositionTicks` within 0.1 s of 20,000,000; and
   `Stopped.PositionTicks` within 1 s of the 16-second fixture. The 10-second
   throttle is verified from recorded timestamps: the first `Progress` must be
   9000–12000 ms after `Playing` (tolerance for HTTP/timer jitter) and later
   `Progress` callbacks at least 9000 ms apart. The one exception is the final
   completion flush — the last `Progress` whose `PositionTicks` is within 1 s of
   the runtime — which must exist and precede `Stopped`; only that gap is
   exempt from the 9000 ms rule. A first `Progress` at 2 s would fail. Early
   close must report exactly one `Stopped` with a positive position under six
   seconds and must not report the full runtime.
7. In `finally`: stops the mock server, closes tracked PotPlayer processes and
   their descendants, sweeps processes running from the temp folder, removes
   the temp copy, restores every snapshotted registry value with its original
   kind (including deleting keys/values that did not exist before), and verifies
   the post-run snapshot matches the pre-run snapshot. Every stop targets a
   PID+start-time+executable-path identity; confirmed-exited PIDs are pruned so
   a reused PID is never signaled.

All console output passes through a redactor that removes tokens, `ApiKey=`
fragments, URLs and every supplied or derived local root (case-insensitively),
and the runner asserts its own log contains none of them.

### Interpreting a failure

- Exit 2 — `-Confirm` missing; nothing ran.
- Exit 1 — a gate, callback or assertion failed, or cleanup could not complete.
  The message identifies the scenario and the expected value. Logs never include
  the token or full URL.
- Exit 0 — all three scenarios passed and cleanup verified.

If cleanup reports a leftover process or registry mismatch, investigate before
rerunning; the runner deliberately does not kill PotPlayer processes it did not
start.

## Safety notes

- The mock server listens on loopback only and uses an ephemeral port.
- The synthetic media is generated from `testsrc2`/`sine`; no real library item,
  token, server hostname or user path is embedded in any committed file.
- The runner never writes to `HKCU\Software\DAUM\PotPlayerMini64` values without
  an exact snapshot first, and it restores them even when an assertion fails.
- Windows registry restore uses the explicit 64-bit HKCU view and disposes every
  opened key.
