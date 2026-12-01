import assert from "node:assert/strict";
import test from "node:test";

globalThis.__DEV__ = false;

const {
  clearUnavailableRoomFromLookupError,
  getLobbyRecoveryNotice,
  navigateHomeFromRecoveryNotice,
  resolveReconnectFailure,
} = await import("../src/services/unavailable-room-session.ts");
const { RoomLookupError } = await import("../src/services/room-rest.ts");
const { useClassicGameStore } = await import(
  "../src/store/classic-game-store.ts"
);
const { useManhuntGameStore } = await import(
  "../src/store/manhunt-game-store.ts"
);
const { useRoomStore } = await import("../src/store/room-store.ts");
const { useWordGameStore } = await import("../src/store/word-game-store.ts");
const {
  clearStoredReconnectSessionIfMatches,
  RECONNECT_SESSION_KEY,
} = await import("../src/services/reconnect-session-storage.ts");

const expected = {
  roomCode: "ABCD",
  playerId: "player-a",
  reconnectToken: "token-a",
};

function resetStores() {
  useRoomStore.getState().clearSession();
  useClassicGameStore.getState().reset();
  useWordGameStore.getState().reset();
  useManhuntGameStore.getState().reset();
}

function setMatchingSessions() {
  useRoomStore.setState({
    room: { code: expected.roomCode },
    playerId: expected.playerId,
  });
  useClassicGameStore.setState({
    session: { roomCode: expected.roomCode },
    role: { sessionId: "classic-game" },
  });
  useWordGameStore.setState({
    session: { roomCode: expected.roomCode },
    role: { sessionId: "word-game" },
  });
  useManhuntGameStore.setState({
    session: { roomCode: expected.roomCode },
    gameState: { phase: "active" },
  });
}

async function withMockedFetch(responseOrError, run) {
  const originalFetch = globalThis.fetch;
  const originalApiUrl = process.env.EXPO_PUBLIC_API_URL;
  process.env.EXPO_PUBLIC_API_URL = "http://localhost:3000";
  globalThis.fetch = async () => {
    if (responseOrError instanceof Error) {
      throw responseOrError;
    }
    return responseOrError;
  };

  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiUrl === undefined) {
      delete process.env.EXPO_PUBLIC_API_URL;
    } else {
      process.env.EXPO_PUBLIC_API_URL = originalApiUrl;
    }
  }
}

function publicRoomResponse(status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () =>
      status === 200
        ? {
            code: expected.roomCode,
            hostId: expected.playerId,
            players: [],
            settings: {
              gameMode: "impostor-classic",
              maxPlayers: 8,
              isPrivate: false,
            },
            gameStatus: "in_progress",
            createdAt: "2026-01-01T00:00:00.000Z",
          }
        : {
            error: {
              code: status === 404 ? "ROOM_NOT_FOUND" : "UNKNOWN",
              message: "Room lookup failed.",
            },
          },
  };
}

test("confirmed room 404 clears only matching room and game sessions", async () => {
  resetStores();
  setMatchingSessions();
  let credentialClears = 0;

  const result = await clearUnavailableRoomFromLookupError(
    new RoomLookupError(404, "Room does not exist."),
    expected,
    async () => {
      credentialClears += 1;
      return true;
    },
  );

  assert.equal(result, "cleared");
  assert.equal(credentialClears, 1);
  assert.equal(useRoomStore.getState().room, null);
  assert.equal(useClassicGameStore.getState().session, null);
  assert.equal(useClassicGameStore.getState().role, null);
  assert.equal(useWordGameStore.getState().session, null);
  assert.equal(useWordGameStore.getState().role, null);
  assert.equal(useManhuntGameStore.getState().session, null);
  assert.equal(useManhuntGameStore.getState().gameState, null);
  resetStores();
});

test("confirmed 404 does not clear a different active room or game", async () => {
  resetStores();
  const activeRoom = { code: "WXYZ" };
  const activeClassicSession = { roomCode: "WXYZ" };
  const activeWordSession = { roomCode: "WXYZ" };
  const activeManhuntSession = { roomCode: "WXYZ" };
  useRoomStore.setState({ room: activeRoom, playerId: "player-b" });
  useClassicGameStore.setState({ session: activeClassicSession });
  useWordGameStore.setState({ session: activeWordSession });
  useManhuntGameStore.setState({ session: activeManhuntSession });

  let credentialClears = 0;
  const result = await clearUnavailableRoomFromLookupError(
    new RoomLookupError(404, "Room does not exist."),
    expected,
    async () => {
      credentialClears += 1;
      return true;
    },
  );

  assert.equal(result, "superseded");
  assert.equal(credentialClears, 0);
  assert.equal(useRoomStore.getState().room, activeRoom);
  assert.equal(useRoomStore.getState().playerId, "player-b");
  assert.equal(useClassicGameStore.getState().session, activeClassicSession);
  assert.equal(useWordGameStore.getState().session, activeWordSession);
  assert.equal(useManhuntGameStore.getState().session, activeManhuntSession);
  resetStores();
});

test("a session switch during credential cleanup preserves the new active state", async () => {
  resetStores();
  setMatchingSessions();
  let releaseCredentialClear;
  const cleanup = clearUnavailableRoomFromLookupError(
    new RoomLookupError(404, "Room does not exist."),
    expected,
    () =>
      new Promise((resolve) => {
        releaseCredentialClear = resolve;
      }),
  );
  await Promise.resolve();

  const activeRoom = { code: "WXYZ" };
  const activeClassicSession = { roomCode: "WXYZ" };
  useRoomStore.setState({ room: activeRoom, playerId: "player-b" });
  useClassicGameStore.setState({ session: activeClassicSession });
  releaseCredentialClear(true);

  assert.equal(await cleanup, "superseded");
  assert.equal(useRoomStore.getState().room, activeRoom);
  assert.equal(useRoomStore.getState().playerId, "player-b");
  assert.equal(useClassicGameStore.getState().session, activeClassicSession);
  resetStores();
});

test("503 and network failures preserve credentials and in-memory game state", async () => {
  for (const [responseOrError, expectedOutcome] of [
    [publicRoomResponse(503), "unconfirmed"],
    [new Error("Network timeout"), "unconfirmed"],
  ]) {
    resetStores();
    setMatchingSessions();
    let credentialClears = 0;

    await withMockedFetch(responseOrError, async () => {
      const result = await resolveReconnectFailure(
        expected,
        "UNKNOWN",
        async () => {
          credentialClears += 1;
          return true;
        },
      );
      assert.equal(result, expectedOutcome);
    });

    assert.equal(credentialClears, 0);
    assert.equal(useRoomStore.getState().room.code, expected.roomCode);
    assert.equal(useClassicGameStore.getState().session.roomCode, expected.roomCode);
    assert.equal(useWordGameStore.getState().session.roomCode, expected.roomCode);
    assert.equal(useManhuntGameStore.getState().session.roomCode, expected.roomCode);
  }
  resetStores();
});

test("invalid credentials for an active room stay distinct from unavailable", async () => {
  resetStores();
  setMatchingSessions();
  let credentialClears = 0;

  await withMockedFetch(publicRoomResponse(), async () => {
    const result = await resolveReconnectFailure(
      expected,
      "NOT_AUTHORIZED",
      async () => {
        credentialClears += 1;
        return true;
      },
    );
    assert.equal(result, "invalid_credentials");
  });

  assert.equal(credentialClears, 0);
  assert.equal(useRoomStore.getState().room.code, expected.roomCode);
  assert.equal(useClassicGameStore.getState().session.roomCode, expected.roomCode);
  resetStores();
});

test("NOT_AUTHORIZED remains a credential error when room lookup is transient", async () => {
  resetStores();
  setMatchingSessions();
  let credentialClears = 0;

  await withMockedFetch(publicRoomResponse(503), async () => {
    const result = await resolveReconnectFailure(
      expected,
      "NOT_AUTHORIZED",
      async () => {
        credentialClears += 1;
        return true;
      },
    );
    assert.equal(result, "invalid_credentials");
  });

  assert.equal(credentialClears, 0);
  assert.equal(useRoomStore.getState().room.code, expected.roomCode);
  assert.equal(useClassicGameStore.getState().session.roomCode, expected.roomCode);
  assert.equal(useWordGameStore.getState().session.roomCode, expected.roomCode);
  assert.equal(useManhuntGameStore.getState().session.roomCode, expected.roomCode);
  resetStores();
});

test("stored reconnect credentials clear only when all session fields match", async () => {
  let value = JSON.stringify(expected);
  const storage = {
    getItemAsync: async (key) => {
      assert.equal(key, RECONNECT_SESSION_KEY);
      return value;
    },
    deleteItemAsync: async (key) => {
      assert.equal(key, RECONNECT_SESSION_KEY);
      value = null;
    },
  };

  assert.equal(
    await clearStoredReconnectSessionIfMatches(storage, {
      ...expected,
      reconnectToken: "different-token",
    }),
    false,
  );
  assert.notEqual(value, null);
  assert.equal(await clearStoredReconnectSessionIfMatches(storage, expected), true);
  assert.equal(value, null);
});

test("unavailable route parameter only selects a notice and does not clear state", () => {
  resetStores();
  setMatchingSessions();

  assert.equal(
    getLobbyRecoveryNotice({ unavailable: "1" }),
    "unavailable",
  );
  assert.equal(useRoomStore.getState().room.code, expected.roomCode);
  assert.equal(useClassicGameStore.getState().session.roomCode, expected.roomCode);
  assert.equal(useWordGameStore.getState().session.roomCode, expected.roomCode);
  assert.equal(useManhuntGameStore.getState().session.roomCode, expected.roomCode);
  resetStores();
});

test("confirmed 404 recovery can return home after cleanup", async () => {
  resetStores();
  setMatchingSessions();
  let navigatedHome = false;

  await withMockedFetch(publicRoomResponse(404), async () => {
    const result = await resolveReconnectFailure(
      expected,
      "UNKNOWN",
      async () => true,
    );
    assert.equal(result, "cleared");
  });

  navigateHomeFromRecoveryNotice(() => {
    navigatedHome = true;
  });

  assert.equal(navigatedHome, true);
  assert.equal(useRoomStore.getState().room, null);
  assert.equal(useClassicGameStore.getState().session, null);
  assert.equal(useWordGameStore.getState().session, null);
  assert.equal(useManhuntGameStore.getState().session, null);
  resetStores();
});

test("recovery Home action preserves active game state", () => {
  resetStores();
  const activeRoom = { code: "WXYZ" };
  const activeClassicSession = { roomCode: "WXYZ" };
  useRoomStore.setState({ room: activeRoom, playerId: "player-b" });
  useClassicGameStore.setState({ session: activeClassicSession });
  let navigatedHome = false;

  navigateHomeFromRecoveryNotice(() => {
    navigatedHome = true;
  });

  assert.equal(navigatedHome, true);
  assert.equal(useRoomStore.getState().room, activeRoom);
  assert.equal(useRoomStore.getState().playerId, "player-b");
  assert.equal(useClassicGameStore.getState().session, activeClassicSession);
  resetStores();
});
