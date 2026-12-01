const test = require('node:test');
const assert = require('node:assert/strict');

const {
  buildDirectStreamUrl,
  isResumeAction,
  createPlaybackSession,
  updateSessionTracking,
  isNaturalCompletion,
  selectNextEpisode,
  findAuxiliaryUserData,
  CLOCK_SKEW_MS,
  COMPLETION_TOLERANCE_TICKS
} = require('../src/Jellyfin_BroadcastListScript.js');

const STARTED_AT = Date.UTC(2026, 0, 1);
const RUNTIME_TICKS = 160000000; // 16 s at 10,000,000 ticks/second

function makeInput(overrides = {}) {
  return {
    deviceId: 'device-1',
    playSessionId: 'play-1',
    itemId: 'item-1',
    seriesId: 'series-1',
    type: 'Episode',
    userId: 'user-1',
    startedAt: STARTED_AT,
    runtimeTicks: RUNTIME_TICKS,
    resumeSeconds: 0,
    nowMs: STARTED_AT + 60000,
    ...overrides
  };
}

function makeState() {
  return {
    lastPositionTicks: null,
    lastSeenAt: null,
    wasPresent: false,
    completed: false,
    runtimeTicks: RUNTIME_TICKS
  };
}

function makeSession(positionTicks, checkIn = STARTED_AT + 1000, overrides = {}) {
  return {
    DeviceId: 'device-1',
    UserId: 'user-1',
    NowPlayingItem: { Id: 'item-1', RunTimeTicks: RUNTIME_TICKS },
    LastPlaybackCheckIn: checkIn,
    PlayState: { PositionTicks: positionTicks },
    ...overrides
  };
}

function makeControl(attributes = {}) {
  const classNames = String(attributes.className || '').split(/\s+/).filter(Boolean);
  return {
    className: classNames.join(' '),
    classList: { contains: (name) => classNames.includes(name) },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null;
    }
  };
}

test('exports strict completion and clock skew constants', () => {
  assert.equal(CLOCK_SKEW_MS, 5000);
  // Zero tolerance: only the exact runtime position counts as natural completion.
  assert.equal(COMPLETION_TOLERANCE_TICKS, 0);
});

test('buildDirectStreamUrl omits jfSeek for ordinary playback and adds it for resume', () => {
  const base = {
    serverUrl: 'https://example.com/jellyfin/',
    itemId: 'item-1',
    mediaSourceId: 'source-1',
    accessToken: 'token',
    playSessionId: 'play-1',
    deviceId: 'device-1',
    sessionId: 'session-1'
  };

  const ordinary = new URL(buildDirectStreamUrl({ ...base, seekSeconds: 0 }));
  assert.equal(ordinary.searchParams.has('jfSeek'), false);
  assert.equal(new URL(buildDirectStreamUrl(base)).searchParams.has('jfSeek'), false);

  const resumed = new URL(buildDirectStreamUrl({ ...base, seekSeconds: 12 }));
  assert.equal(resumed.searchParams.get('jfSeek'), '12');
});

test('isResumeAction recognizes resume controls but not ordinary play buttons', () => {
  assert.equal(isResumeAction(makeControl({ 'data-action': 'resume' })), true);
  assert.equal(isResumeAction(makeControl({ className: 'btnPlay resume-button' })), true);
  assert.equal(isResumeAction(makeControl({ title: 'Resume playback' })), true);
  assert.equal(isResumeAction(makeControl({ 'aria-label': '继续观看' })), true);
  assert.equal(isResumeAction(makeControl({ className: 'btnPlay' })), false);
  assert.equal(isResumeAction(null), false);
});

test('createPlaybackSession stores the injected id and playback context', () => {
  let calls = 0;
  const session = createPlaybackSession(makeInput(), () => {
    calls += 1;
    return 'fixed-session-id';
  });

  assert.equal(calls, 1);
  assert.deepEqual(session, {
    sessionId: 'fixed-session-id',
    deviceId: 'device-1',
    playSessionId: 'play-1',
    itemId: 'item-1',
    seriesId: 'series-1',
    type: 'Episode',
    userId: 'user-1',
    startedAt: STARTED_AT,
    runtimeTicks: RUNTIME_TICKS,
    resumeSeconds: 0,
    autoNextArmed: true
  });
});

test('createPlaybackSession does not arm auto-next for movies', () => {
  const session = createPlaybackSession(makeInput({ type: 'Movie', resumeSeconds: 42 }), () => 'fixed-id');
  assert.equal(session.autoNextArmed, false);
  assert.equal(session.resumeSeconds, 42);
});

test('updateSessionTracking marks completion only at full runtime', () => {
  const boundaries = [
    { ticks: Math.floor(RUNTIME_TICKS * 0.99), expected: false },
    { ticks: Math.floor(RUNTIME_TICKS * 0.999), expected: false },
    { ticks: RUNTIME_TICKS - 1, expected: false },
    { ticks: RUNTIME_TICKS, expected: true }
  ];

  for (const { ticks, expected } of boundaries) {
    const present = updateSessionTracking(
      makeState(),
      [makeSession(ticks)],
      makeInput(),
      STARTED_AT + 5000
    );
    const gone = updateSessionTracking(present, [], makeInput(), STARTED_AT + 6000);
    assert.equal(gone.completed, expected, `position ${ticks}`);
    assert.equal(isNaturalCompletion(gone), expected, `position ${ticks}`);
  }
});

test('isNaturalCompletion is false before a session disappears', () => {
  const present = updateSessionTracking(
    makeState(),
    [makeSession(RUNTIME_TICKS)],
    makeInput(),
    STARTED_AT + 5000
  );
  assert.equal(present.wasPresent, true);
  assert.equal(isNaturalCompletion(present), false);
});

test('updateSessionTracking ignores snapshots before startedAt minus clock skew', () => {
  const state = makeState();
  const tooOld = updateSessionTracking(
    state,
    [makeSession(RUNTIME_TICKS, STARTED_AT - CLOCK_SKEW_MS - 1)],
    makeInput(),
    STARTED_AT + 10000
  );
  assert.deepEqual(tooOld, state);
  assert.equal(tooOld.wasPresent, false);

  const edge = updateSessionTracking(
    state,
    [makeSession(RUNTIME_TICKS, STARTED_AT - CLOCK_SKEW_MS)],
    makeInput(),
    STARTED_AT + 10000
  );
  assert.equal(edge.wasPresent, true);
  assert.equal(edge.lastPositionTicks, RUNTIME_TICKS);
  const gone = updateSessionTracking(edge, [], makeInput(), STARTED_AT + 11000);
  assert.equal(gone.completed, true);
});

test('updateSessionTracking selects the newest in-window match regardless of array order', () => {
  const stale = makeSession(Math.floor(RUNTIME_TICKS * 0.1), STARTED_AT + 1000);
  const newest = makeSession(RUNTIME_TICKS, STARTED_AT + 4000);
  const context = makeInput();
  const nowMs = STARTED_AT + 5000;

  const forward = updateSessionTracking(makeState(), [stale, newest], context, nowMs);
  const reverse = updateSessionTracking(makeState(), [newest, stale], context, nowMs);

  assert.equal(forward.lastSeenAt, STARTED_AT + 4000);
  assert.equal(forward.lastPositionTicks, RUNTIME_TICKS);
  assert.deepEqual(reverse, forward);

  const gone = updateSessionTracking(forward, [], context, nowMs + 1000);
  assert.equal(gone.completed, true);
});

test('updateSessionTracking stores snapshot runtime and uses it after the session disappears', () => {
  const snapshotRuntime = RUNTIME_TICKS + 10000000;
  const nearEnd = makeSession(RUNTIME_TICKS, STARTED_AT + 1000, {
    NowPlayingItem: { Id: 'item-1', RunTimeTicks: snapshotRuntime }
  });

  let state = updateSessionTracking(
    makeState(),
    [nearEnd],
    makeInput({ runtimeTicks: 1 }),
    STARTED_AT + 5000
  );
  assert.equal(state.runtimeTicks, snapshotRuntime);
  state = updateSessionTracking(state, [], {}, STARTED_AT + 6000);
  assert.equal(state.runtimeTicks, snapshotRuntime);
  assert.equal(state.completed, false);

  const atEnd = makeSession(snapshotRuntime, STARTED_AT + 7000, {
    NowPlayingItem: { Id: 'item-1', RunTimeTicks: snapshotRuntime }
  });
  state = updateSessionTracking(makeState(), [atEnd], makeInput({ runtimeTicks: 1 }), STARTED_AT + 8000);
  state = updateSessionTracking(state, [], {}, STARTED_AT + 9000);
  assert.equal(state.completed, true);
});

test('updateSessionTracking falls back to context runtime when the snapshot omits RunTimeTicks', () => {
  const withoutRuntime = (position, checkIn) => makeSession(position, checkIn, {
    NowPlayingItem: { Id: 'item-1' }
  });

  let state = updateSessionTracking(
    makeState(),
    [withoutRuntime(RUNTIME_TICKS - 1, STARTED_AT + 1000)],
    makeInput(),
    STARTED_AT + 5000
  );
  assert.equal(state.runtimeTicks, RUNTIME_TICKS);
  state = updateSessionTracking(state, [], {}, STARTED_AT + 6000);
  assert.equal(state.completed, false);

  state = updateSessionTracking(
    makeState(),
    [withoutRuntime(RUNTIME_TICKS, STARTED_AT + 7000)],
    makeInput(),
    STARTED_AT + 8000
  );
  state = updateSessionTracking(state, [], {}, STARTED_AT + 9000);
  assert.equal(state.completed, true);
});

test('a zero snapshot runtime falls back to the positive context runtime', () => {
  const zeroSnapshot = makeSession(RUNTIME_TICKS, STARTED_AT + 1000, {
    NowPlayingItem: { Id: 'item-1', RunTimeTicks: 0 }
  });

  let state = updateSessionTracking(makeState(), [zeroSnapshot], makeInput(), STARTED_AT + 5000);
  assert.equal(state.runtimeTicks, RUNTIME_TICKS, 'RunTimeTicks: 0 must not shadow a valid context runtime');

  state = updateSessionTracking(state, [], makeInput(), STARTED_AT + 6000);
  assert.equal(state.completed, true);
  assert.equal(isNaturalCompletion(state), true);
});

test('a zero runtime everywhere keeps completion false instead of failing open', () => {
  const zeroSnapshot = makeSession(0, STARTED_AT + 1000, {
    NowPlayingItem: { Id: 'item-1', RunTimeTicks: 0 }
  });
  const zeroState = { ...makeState(), runtimeTicks: 0 };

  let state = updateSessionTracking(
    zeroState,
    [zeroSnapshot],
    makeInput({ runtimeTicks: 0 }),
    STARTED_AT + 5000
  );
  assert.equal(state.runtimeTicks, null);

  state = updateSessionTracking(state, [], makeInput({ runtimeTicks: 0 }), STARTED_AT + 6000);
  assert.equal(state.completed, false);
  assert.equal(isNaturalCompletion(state), false);
});

test('updateSessionTracking resets a stale final position in a new time window', () => {
  let state = updateSessionTracking(
    makeState(),
    [makeSession(RUNTIME_TICKS, STARTED_AT + 1000)],
    makeInput(),
    STARTED_AT + 2000
  );
  state = updateSessionTracking(state, [], makeInput(), STARTED_AT + 3000);
  assert.equal(state.completed, true);

  const newStartedAt = STARTED_AT + 60000;
  const lowPosition = Math.floor(RUNTIME_TICKS * 0.1);
  state = updateSessionTracking(
    state,
    [makeSession(lowPosition, newStartedAt + 1000)],
    makeInput({ startedAt: newStartedAt }),
    newStartedAt + 2000
  );

  assert.equal(state.lastPositionTicks, lowPosition);
  assert.equal(state.completed, false);
  assert.equal(isNaturalCompletion(state), false);
});

test('updateSessionTracking ignores mismatched sessions and does not mutate inputs', () => {
  const state = makeState();
  const originalState = { ...state };
  const sessions = [
    makeSession(RUNTIME_TICKS, STARTED_AT + 1000, { DeviceId: 'other-device' }),
    makeSession(RUNTIME_TICKS, STARTED_AT + 1000, { UserId: 'other-user' }),
    makeSession(RUNTIME_TICKS, STARTED_AT + 1000, { NowPlayingItem: { Id: 'other-item' } })
  ];

  const result = updateSessionTracking(state, sessions, makeInput(), STARTED_AT + 2000);

  assert.deepEqual(result, state);
  assert.deepEqual(state, originalState);
  assert.equal(sessions[0].DeviceId, 'other-device');
});

test('selectNextEpisode returns only an Episode', () => {
  const movie = { Id: 'movie-1', Type: 'Movie' };
  const episode = { Id: 'episode-2', Type: 'Episode' };

  assert.equal(selectNextEpisode({ Items: [movie, episode] }), episode);
  assert.equal(selectNextEpisode({ Items: [movie] }), null);
  assert.equal(selectNextEpisode({}), null);
  assert.equal(selectNextEpisode(null), null);
});

test('createPlaybackSession keeps the series and user context required by NextUp', () => {
  const session = createPlaybackSession(
    makeInput({ type: 'Episode', seriesId: 'series-9', userId: 'user-9' }),
    () => 'session-9'
  );

  assert.equal(session.sessionId, 'session-9');
  assert.equal(session.seriesId, 'series-9');
  assert.equal(session.userId, 'user-9');
  assert.equal(session.runtimeTicks, RUNTIME_TICKS);
  assert.equal(session.autoNextArmed, true);
});

test('natural completion requires a present session to disappear at full runtime', () => {
  let state = updateSessionTracking(
    makeState(),
    [makeSession(RUNTIME_TICKS)],
    makeInput(),
    STARTED_AT + 1000
  );
  assert.equal(isNaturalCompletion(state), false);

  state = updateSessionTracking(state, [], makeInput(), STARTED_AT + 2000);
  assert.equal(isNaturalCompletion(state), true);

  const repeated = updateSessionTracking(state, [], makeInput(), STARTED_AT + 3000);
  assert.equal(isNaturalCompletion(repeated), true);
});

test('an auxiliary Played=true flag alone never satisfies natural completion', () => {
  const context = makeInput();
  const playedMessage = {
    Type: 'UserDataChanged',
    Data: {
      UserId: 'user-1',
      UserDataList: [{
        ItemId: 'item-1',
        Played: true,
        LastPlayedDate: new Date(STARTED_AT + 1000).toISOString()
      }]
    }
  };

  assert.ok(findAuxiliaryUserData(playedMessage, context));
  const state = updateSessionTracking(makeState(), [], context, STARTED_AT + 2000);
  assert.equal(state.wasPresent, false);
  assert.equal(isNaturalCompletion(state), false);
  assert.equal(selectNextEpisode({ Items: [{ Id: 'movie-1', Type: 'Movie' }] }), null);
});

test('findAuxiliaryUserData validates user, item and time window', () => {
  const context = makeInput();
  const userData = (overrides = {}) => ({
    ItemId: overrides.itemId || 'item-1',
    Played: overrides.played === undefined ? true : overrides.played,
    LastPlayedDate: new Date(overrides.lastPlayedDate === undefined
      ? STARTED_AT + 1000
      : overrides.lastPlayedDate).toISOString()
  });
  const message = (overrides = {}) => ({
    Type: 'UserDataChanged',
    Data: {
      UserId: overrides.userId || 'user-1',
      UserDataList: [userData(overrides)]
    }
  });

  assert.deepEqual(findAuxiliaryUserData(message(), context), {
    ItemId: 'item-1',
    Played: true,
    LastPlayedDate: new Date(STARTED_AT + 1000).toISOString()
  });
  assert.equal(findAuxiliaryUserData(message({ userId: 'other-user' }), context), null);
  assert.equal(findAuxiliaryUserData(message({ itemId: 'other-item' }), context), null);
  assert.equal(
    findAuxiliaryUserData(message({ lastPlayedDate: STARTED_AT - CLOCK_SKEW_MS - 1 }), context),
    null
  );
  assert.equal(findAuxiliaryUserData({ Type: 'Sessions', Data: {} }, context), null);
  assert.equal(findAuxiliaryUserData(null, context), null);
});
